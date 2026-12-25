// Session-level GoalRunner for long-running /goal tasks with automatic
// verification (sandboxed verifyCommand or explicit <goal_complete/> marker)
// and bounded auto-continuation rounds.
"use strict";

const { execFile } = require("node:child_process");
const { detectSandbox, wrapCommand } = require("../sandbox");

const DEFAULT_MAX_ROUNDS = 5;
const MAX_ALLOWED_ROUNDS = 50;
const MAX_VERIFY_OUTPUT = 2000;

const GOAL_STATUSES = Object.freeze(["active", "paused", "completed", "failed", "cancelled"]);
const GOAL_STATUS_SET = new Set(GOAL_STATUSES);

const COMPLETION_MARKER_RE = /<goal_complete\s*\/>|<goal_complete>\s*<\/goal_complete>/i;

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function truncateText(text, max = MAX_VERIFY_OUTPUT) {
  const s = typeof text === "string" ? text : String(text ?? "");
  if (s.length <= max) return s;
  return s.slice(0, max) + `\n[... truncated, total ${s.length} chars]`;
}

function isGoalActive(goal) {
  return Boolean(goal && typeof goal === "object" && goal.active === true && goal.status === "active");
}

function hasCompletionMarker(text) {
  return typeof text === "string" && COMPLETION_MARKER_RE.test(text);
}

function normalizeGoal(rawGoal, prevGoal = null, { defaultMaxRounds = DEFAULT_MAX_ROUNDS } = {}) {
  if (rawGoal === null || rawGoal === undefined) {
    return { ok: true, goal: null };
  }

  const now = Date.now();
  const prevObj = isPlainObject(prevGoal) ? prevGoal : null;

  if (typeof rawGoal === "string") {
    const trimmed = rawGoal.trim();
    if (!trimmed) return { ok: true, goal: null };
    return {
      ok: true,
      goal: {
        text: trimmed,
        active: true,
        status: "active",
        maxRounds: Math.min(Math.max(Number(defaultMaxRounds) || DEFAULT_MAX_ROUNDS, 1), MAX_ALLOWED_ROUNDS),
        currentRound: 0,
        lastVerification: null,
        updatedAt: now,
      },
    };
  }

  if (!isPlainObject(rawGoal)) {
    return { ok: false, error: "goal must be a string, plain object, or null" };
  }

  if (rawGoal.status !== undefined && (typeof rawGoal.status !== "string" || !GOAL_STATUS_SET.has(rawGoal.status))) {
    return { ok: false, error: `Invalid goal status: ${String(rawGoal.status)}` };
  }

  const rawText = rawGoal.text !== undefined
    ? String(rawGoal.text).trim()
    : rawGoal.summary !== undefined
      ? String(rawGoal.summary).trim()
      : undefined;

  const text = rawText !== undefined ? rawText : (prevObj?.text || "");
  if (!text) {
    if (rawGoal.status === "cancelled" || rawGoal.active === false) {
      return { ok: true, goal: null };
    }
    return { ok: false, error: "goal text must be a non-empty string" };
  }

  const isNewText = !prevObj || (rawText !== undefined && rawText !== prevObj.text);

  let status;
  if (rawGoal.status !== undefined) {
    status = rawGoal.status;
  } else if (rawGoal.active === false) {
    status = "paused";
  } else if (rawGoal.active === true) {
    status = "active";
  } else if (isNewText) {
    status = "active";
  } else {
    status = prevObj?.status && GOAL_STATUS_SET.has(prevObj.status) ? prevObj.status : "active";
  }

  // Keep `active` and `status` strictly consistent.
  if (status === "active" && rawGoal.active === false) {
    status = "paused";
  }
  const active = status === "active";

  let maxRounds;
  if (rawGoal.maxRounds !== undefined) {
    const n = Number(rawGoal.maxRounds);
    if (!Number.isFinite(n) || n < 1) {
      return { ok: false, error: "goal maxRounds must be a positive integer" };
    }
    maxRounds = Math.min(Math.round(n), MAX_ALLOWED_ROUNDS);
  } else {
    const fallback = isNewText ? defaultMaxRounds : (prevObj?.maxRounds || defaultMaxRounds);
    maxRounds = Math.min(Math.max(Math.round(Number(fallback) || DEFAULT_MAX_ROUNDS), 1), MAX_ALLOWED_ROUNDS);
  }

  let verifyCommand;
  if (rawGoal.verifyCommand === null || rawGoal.verifyCommand === "") {
    verifyCommand = undefined;
  } else if (typeof rawGoal.verifyCommand === "string") {
    const trimmedCmd = rawGoal.verifyCommand.trim();
    verifyCommand = trimmedCmd || undefined;
  } else if (!isNewText && typeof prevObj?.verifyCommand === "string" && prevObj.verifyCommand.trim()) {
    verifyCommand = prevObj.verifyCommand.trim();
  }

  let currentRound;
  if (rawGoal.currentRound !== undefined) {
    if (!Number.isInteger(rawGoal.currentRound) || rawGoal.currentRound < 0) {
      return { ok: false, error: "goal currentRound must be a non-negative integer" };
    }
    currentRound = rawGoal.currentRound;
  } else if (isNewText) {
    currentRound = 0;
  } else if (active && prevObj && (prevObj.status === "failed" || prevObj.status === "completed")) {
    currentRound = 0;
  } else {
    currentRound = Number.isInteger(prevObj?.currentRound) && prevObj.currentRound >= 0 ? prevObj.currentRound : 0;
  }

  const lastVerification = rawGoal.lastVerification !== undefined
    ? rawGoal.lastVerification
    : isNewText
      ? null
      : (prevObj?.lastVerification ?? null);

  const goal = {
    text,
    active,
    status,
    maxRounds,
    currentRound,
    lastVerification,
    updatedAt: now,
  };
  if (verifyCommand) goal.verifyCommand = verifyCommand;

  return { ok: true, goal };
}

function readQuotedArg(str, startIdx) {
  let i = startIdx;
  while (i < str.length && /\s/.test(str[i])) i++;
  if (i >= str.length) return { value: "", nextIdx: i };
  const quote = str[i];
  if (quote === '"' || quote === "'") {
    let val = "";
    i++;
    while (i < str.length && str[i] !== quote) {
      if (quote === '"' && str[i] === "\\" && i + 1 < str.length) {
        val += str[i + 1];
        i += 2;
      } else {
        val += str[i++];
      }
    }
    if (i < str.length && str[i] === quote) i++;
    return { value: val, nextIdx: i };
  }
  let val = "";
  while (i < str.length && !/\s/.test(str[i])) {
    val += str[i++];
  }
  return { value: val, nextIdx: i };
}

/**
 * Parse /goal slash commands:
 *   /goal                 -> { action: "status" }
 *   /goal pause           -> { action: "pause", goalPayload: { status: "paused", active: false } }
 *   /goal resume          -> { action: "resume", goalPayload: { status: "active", active: true } }
 *   /goal clear | cancel  -> { action: "clear", goalPayload: null }
 *   /goal <text> [--verify "<cmd>"] [--max-rounds N] -> { action: "set", goalPayload }
 */
function parseGoalCommand(inputText) {
  if (typeof inputText !== "string") return null;
  const trimmed = inputText.trim();
  if (!/^\/goal(?:\s|$)/i.test(trimmed)) return null;

  const rest = trimmed.slice(5).trim();
  if (!rest) return { action: "status" };

  const lower = rest.toLowerCase();
  if (lower === "pause") {
    return { action: "pause", goalPayload: { status: "paused", active: false } };
  }
  if (lower === "resume") {
    return { action: "resume", goalPayload: { status: "active", active: true } };
  }
  if (lower === "clear" || lower === "cancel") {
    return { action: "clear", goalPayload: null };
  }

  let verifyCommand;
  let maxRounds;
  const textParts = [];
  let i = 0;
  while (i < rest.length) {
    while (i < rest.length && /\s/.test(rest[i])) i++;
    if (i >= rest.length) break;

    if (rest.startsWith("--verify=", i)) {
      const parsed = readQuotedArg(rest, i + "--verify=".length);
      verifyCommand = parsed.value;
      i = parsed.nextIdx;
      continue;
    }
    if (rest.startsWith("--verify", i) && (i + 8 === rest.length || /\s/.test(rest[i + 8]))) {
      const parsed = readQuotedArg(rest, i + 8);
      verifyCommand = parsed.value;
      i = parsed.nextIdx;
      continue;
    }
    if (rest.startsWith("--max-rounds=", i)) {
      const parsed = readQuotedArg(rest, i + "--max-rounds=".length);
      const n = Number(parsed.value);
      if (Number.isFinite(n) && n >= 1) maxRounds = Math.round(n);
      i = parsed.nextIdx;
      continue;
    }
    if (rest.startsWith("--max-rounds", i) && (i + 12 === rest.length || /\s/.test(rest[i + 12]))) {
      const parsed = readQuotedArg(rest, i + 12);
      const n = Number(parsed.value);
      if (Number.isFinite(n) && n >= 1) maxRounds = Math.round(n);
      i = parsed.nextIdx;
      continue;
    }

    let j = i;
    while (j < rest.length && !/\s/.test(rest[j])) j++;
    textParts.push(rest.slice(i, j));
    i = j;
  }

  const text = textParts.join(" ").trim();
  if (!text) return { action: "status" };

  const goalPayload = { text, active: true, status: "active" };
  if (verifyCommand) goalPayload.verifyCommand = verifyCommand;
  if (maxRounds !== undefined) goalPayload.maxRounds = maxRounds;

  return { action: "set", goalPayload };
}

function defaultRunCommand({ file, args, cwd, timeoutMs, signal, env }) {
  return new Promise((resolve) => {
    const child = execFile(
      file,
      args,
      {
        cwd,
        timeout: timeoutMs,
        maxBuffer: 4 * 1024 * 1024,
        killSignal: "SIGTERM",
        windowsHide: true,
        env: env || process.env,
      },
      (err, stdout, stderr) => {
        let output = "";
        if (stdout) output += stdout;
        if (stderr) output += (output ? "\n--- stderr ---\n" : "") + stderr;
        let exitCode = 0;
        if (err) {
          if (typeof err.code === "number") exitCode = err.code;
          else if (err.killed || signal?.aborted) exitCode = null;
          else exitCode = 1;
          if (!output.trim()) output = err.message || String(err);
        }
        resolve({ exitCode, output: truncateText(output) });
      }
    );

    if (signal) {
      if (signal.aborted) {
        try { child.kill("SIGTERM"); } catch {}
        return;
      }
      const onAbort = () => {
        try { child.kill("SIGTERM"); } catch {}
      };
      signal.addEventListener("abort", onAbort, { once: true });
      child.once("exit", () => {
        try { signal.removeEventListener("abort", onAbort); } catch {}
      });
    }
  });
}

function buildContinuationPrompt({ goal, round, verification }) {
  const lines = [
    `[Goal 自动续跑 · 第 ${round}/${goal.maxRounds} 轮校验未通过]`,
    `目标: ${goal.text}`,
  ];
  if (verification.method === "command") {
    lines.push(`校验命令: ${goal.verifyCommand}`);
    lines.push(`退出码: ${verification.exitCode === null ? "被终止/超时" : verification.exitCode}`);
    if (verification.output) {
      lines.push(`校验输出摘要:\n${verification.output}`);
    }
    lines.push("请根据上述校验失败信息继续修复并推进，直到校验命令退出码为 0。");
  } else {
    lines.push("上一轮响应未包含显式完成标记 `<goal_complete/>`。");
    lines.push("请检查目标是否已全部完成；若仍有未完成项请继续执行，确认全部达成后请在回复中输出 `<goal_complete/>`。");
  }
  return lines.join("\n");
}

class GoalRunner {
  constructor({
    defaultMaxRounds = DEFAULT_MAX_ROUNDS,
    verifyTimeoutMs = 60000,
    runCommand = null,
    detectSandboxFn = detectSandbox,
    wrapCommandFn = wrapCommand,
  } = {}) {
    this.defaultMaxRounds = Math.min(Math.max(Number(defaultMaxRounds) || DEFAULT_MAX_ROUNDS, 1), MAX_ALLOWED_ROUNDS);
    this.verifyTimeoutMs = Math.max(1000, Number(verifyTimeoutMs) || 60000);
    this.runCommand = typeof runCommand === "function" ? runCommand : defaultRunCommand;
    this.detectSandboxFn = detectSandboxFn;
    this.wrapCommandFn = wrapCommandFn;
  }

  normalizeGoal(rawGoal, prevGoal = null) {
    return normalizeGoal(rawGoal, prevGoal, { defaultMaxRounds: this.defaultMaxRounds });
  }

  parseCommand(inputText) {
    return parseGoalCommand(inputText);
  }

  async verify({ goal, workspace, mode = "ask", sandboxConfig = {}, assistantText = "", signal, round = 1 }) {
    if (goal.verifyCommand) {
      const sb = this.detectSandboxFn();
      const wrapped = this.wrapCommandFn({
        command: goal.verifyCommand,
        workspace,
        mode,
        sandbox: sb,
        config: sandboxConfig,
      });
      const res = await this.runCommand({
        file: wrapped.file,
        args: wrapped.args,
        cwd: workspace,
        timeoutMs: this.verifyTimeoutMs,
        signal,
        env: {
          ...process.env,
          OPENZCODE_WORKSPACE: workspace,
          TERM: "dumb",
          NO_COLOR: "1",
        },
      });
      const exitCode = res?.exitCode ?? 1;
      return {
        ok: exitCode === 0,
        exitCode,
        output: truncateText(res?.output ?? ""),
        method: "command",
        sandboxBackend: wrapped.backend,
        round,
        at: Date.now(),
      };
    }

    const matched = hasCompletionMarker(assistantText);
    return {
      ok: matched,
      exitCode: matched ? 0 : 1,
      output: matched ? "检测到目标达成标记 <goal_complete/>" : "未检测到目标达成标记 <goal_complete/>",
      method: "marker",
      round,
      at: Date.now(),
    };
  }

  async evaluateAfterTurn({ goal, turnResult, assistantText = "", workspace, mode = "ask", sandboxConfig = {}, signal }) {
    if (!isGoalActive(goal)) {
      return { action: "none", goal };
    }
    if (!turnResult || !turnResult.ok || turnResult.aborted || signal?.aborted) {
      return { action: "none", goal };
    }

    const nextRound = (Number(goal.currentRound) || 0) + 1;
    const verification = await this.verify({
      goal,
      workspace,
      mode,
      sandboxConfig,
      assistantText,
      signal,
      round: nextRound,
    });

    if (signal?.aborted) {
      return { action: "none", goal };
    }

    const now = Date.now();
    if (verification.ok) {
      return {
        action: "completed",
        verification,
        goal: {
          ...goal,
          active: false,
          status: "completed",
          currentRound: nextRound,
          lastVerification: verification,
          updatedAt: now,
        },
      };
    }

    if (nextRound >= goal.maxRounds) {
      return {
        action: "failed",
        verification,
        goal: {
          ...goal,
          active: false,
          status: "failed",
          currentRound: nextRound,
          lastVerification: verification,
          updatedAt: now,
        },
      };
    }

    const nextGoal = {
      ...goal,
      active: true,
      status: "active",
      currentRound: nextRound,
      lastVerification: verification,
      updatedAt: now,
    };
    return {
      action: "continue",
      verification,
      goal: nextGoal,
      nextPrompt: buildContinuationPrompt({ goal: nextGoal, round: nextRound, verification }),
    };
  }
}

module.exports = {
  GoalRunner,
  DEFAULT_MAX_ROUNDS,
  GOAL_STATUSES,
  isGoalActive,
  hasCompletionMarker,
  normalizeGoal,
  parseGoalCommand,
  buildContinuationPrompt,
};
