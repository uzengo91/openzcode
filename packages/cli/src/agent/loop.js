// The agent loop: user text → LLM (stream) → tool calls → tool results → repeat.
// Every model request/response is double-written: structured storage + rollout jsonl.
// All mutable session state (plan mode, alwaysAllowed, pendingInteractions) is
// injected per session via runtimeState — no module-level singletons.
"use strict";

const { chatStream } = require("../llm/client");
const { buildSystemPrompt } = require("./system");
const { toolDefinitions, getTool, resolveInWorkspace } = require("./tools");
const { appendRollout } = require("../rollout");
const { normalizeMode, normalizeEffort } = require("../shared-ref");

function truncateForEvent(text, n = 4000) {
  if (typeof text !== "string") text = String(text ?? "");
  return text.length > n ? text.slice(0, n) + `…[截断,共${text.length}字符]` : text;
}

const WRITE_CLASS_TOOLS = new Set([
  "bash",
  "write_file",
  "edit_file",
  "todo_write",
  "computer_click",
  "computer_type",
  "computer_key",
  "computer_scroll",
  "computer_click_ref",
  "computer_set_value",
  "browser_click",
  "browser_type",
  "browser_evaluate",
  "Agent",
  "CronCreate",
  "CronUpdate",
  "CronDelete",
]);

const WORKSPACE_AUTO_ALLOW_FILE_TOOLS = new Set(["write_file", "edit_file"]);

function createRuntimeState({ mode = "ask", alwaysAllowed } = {}) {
  const normalized = normalizeMode(mode) || "ask";
  return {
    plan: { active: normalized === "plan", text: "", pendingApproval: null },
    alwaysAllowed: alwaysAllowed instanceof Set ? alwaysAllowed : new Set(),
    pendingInteractions: new Map(),
  };
}

/**
 * Determine whether a tool invocation requires interactive user approval under
 * the 4-tier execution mode:
 *   - plan: write-class tools are denied outright before approval check
 *   - ask:  all danger tools require approval (unless alwaysAllowed)
 *   - auto: file writes strictly inside workspace (and todo_write) auto-allow;
 *           bash, out-of-workspace writes, and other danger tools require approval
 *   - full: allow all (legacy "yolo" normalizes to "full")
 */
function needsApproval(tool, input, mode, workspace, alwaysAllowed) {
  const normalized = normalizeMode(mode) || "ask";
  if (normalized === "full") return false;
  if (!tool || !tool.danger) return false;
  if (alwaysAllowed && alwaysAllowed.has(tool.name)) return false;

  if (normalized === "auto") {
    if (tool.name === "todo_write") return false;
    if (WORKSPACE_AUTO_ALLOW_FILE_TOOLS.has(tool.name)) {
      const targetPath = input && typeof input.path === "string" ? input.path.trim() : "";
      if (targetPath && workspace) {
        return !resolveInWorkspace(workspace, targetPath).inside;
      }
      return true;
    }
    return true;
  }

  return true;
}

/**
 * Per-session plan-mode controller backed by injected runtimeState (no globals).
 * Accepts either a runtimeState object, a `(sessionId) => runtimeState` getter,
 * or nothing (in which case a local per-instance Map is used — never module-global).
 */
function createPlanMode(runtimeStateOrGetter) {
  const localStates = new Map();

  function getState(sessionId) {
    if (typeof runtimeStateOrGetter === "function") {
      return runtimeStateOrGetter(sessionId);
    }
    if (runtimeStateOrGetter && typeof runtimeStateOrGetter === "object" && runtimeStateOrGetter.plan) {
      return runtimeStateOrGetter;
    }
    if (!localStates.has(sessionId)) {
      localStates.set(sessionId, createRuntimeState());
    }
    return localStates.get(sessionId);
  }

  return {
    forSession(sessionId, { signal: defaultSignal, registerInteraction, emit: defaultEmit } = {}) {
      const rt = getState(sessionId);
      const st = rt.plan || (rt.plan = { active: false, text: "", pendingApproval: null });

      return {
        isActive: () => !!st.active,
        async enter() {
          st.active = true;
          st.text = "";
          return {
            ok: true,
            output: "已进入计划模式(plan): 只能读取/搜索/产出计划, 写类工具被拒绝。调研充分后用 ExitPlanMode 提交计划。",
          };
        },
        async exit(planText, { signal: callSignal } = {}) {
          const signal = callSignal || defaultSignal;
          st.text = planText;
          if (signal?.aborted) {
            return { ok: false, output: "已停止，取消计划审批。" };
          }
          const emitFn = defaultEmit || st.emit;
          if (!emitFn && !registerInteraction) {
            return { ok: false, output: "当前环境不支持计划审批(非交互模式), 请直接执行或切换权限模式。" };
          }

          const id = "plan_" + Math.random().toString(36).slice(2, 10);

          if (typeof registerInteraction === "function") {
            return new Promise((resolve) => {
              const entry = registerInteraction(sessionId, {
                id,
                kind: "plan",
                payload: { plan: planText },
                signal,
                onResolve: (resolution) => {
                  const cancelled = !!resolution?.cancelled;
                  const allow = !cancelled && !!resolution?.allow;
                  if (!cancelled) st.active = !allow;
                  if (emitFn) emitFn({ type: "plan_resolved", id, allow, cancelled });
                  resolve({
                    ok: !cancelled,
                    output: cancelled
                      ? "用户取消了计划审批, 仍处于计划模式。"
                      : allow
                        ? "用户已批准计划。已退出计划模式, 现在开始按计划执行。"
                        : "用户拒绝了该计划。仍处于计划模式, 请根据反馈调整计划后重新 ExitPlanMode。",
                  });
                },
                onTimeout: () => {
                  resolve({ ok: false, output: "计划审批超时未响应, 仍处于计划模式。" });
                },
                onAbort: () => {
                  resolve({ ok: false, output: "已停止，取消计划审批。" });
                },
              });
              if (entry && emitFn) {
                emitFn({ type: "plan_request", id, plan: planText });
              }
            });
          }

          // Fallback path for standalone callers without CommandInbox registerInteraction.
          return new Promise((resolve) => {
            let settled = false;
            let timer = null;
            const onAbort = () => {
              if (settled) return;
              settled = true;
              if (timer) clearTimeout(timer);
              if (st.pendingApproval?.id === id) st.pendingApproval = null;
              resolve({ ok: false, output: "已停止，取消计划审批。" });
            };
            const finish = (res) => {
              if (settled) return;
              settled = true;
              if (timer) clearTimeout(timer);
              if (signal) signal.removeEventListener("abort", onAbort);
              if (st.pendingApproval?.id === id) st.pendingApproval = null;
              resolve(res);
            };
            st.pendingApproval = { id, planText, resolve: finish };
            if (signal) signal.addEventListener("abort", onAbort, { once: true });
            timer = setTimeout(() => {
              if (st.pendingApproval?.id === id) {
                finish({ ok: false, output: "计划审批超时未响应, 仍处于计划模式。" });
              }
            }, 600000);
            if (timer && typeof timer.unref === "function") timer.unref();
            emitFn({ type: "plan_request", id, plan: planText });
          });
        },
        approve(id, allow) {
          const p = st.pendingApproval;
          if (!p || p.id !== id || typeof p.resolve !== "function") return false;
          st.pendingApproval = null;
          st.active = !allow;
          p.resolve({
            ok: true,
            output: allow
              ? "用户已批准计划。已退出计划模式, 现在开始按计划执行。"
              : "用户拒绝了该计划。仍处于计划模式, 请根据反馈调整计划后重新 ExitPlanMode。",
          });
          return true;
        },
        setEmit(fn) { st.emit = fn; },
      };
    },
  };
}

const ALLOWED_IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
const MAX_ATTACHED_IMAGES = 4;
const MAX_IMAGE_BASE64_LEN = Math.ceil((5 * 1024 * 1024 * 4) / 3);

function sanitizeImageAttachments(rawAttachments) {
  if (!Array.isArray(rawAttachments) || rawAttachments.length === 0) return [];
  const out = [];
  for (const att of rawAttachments) {
    if (out.length >= MAX_ATTACHED_IMAGES) break;
    if (!att || typeof att !== "object") continue;
    const type = att.type || "image";
    if (type !== "image") continue;
    const mime = String(att.mime || att.mimeType || "").trim().toLowerCase();
    if (!ALLOWED_IMAGE_MIMES.has(mime)) continue;
    let data = typeof att.data === "string" ? att.data.trim() : "";
    const dataUrlPrefix = data.match(/^data:(image\/[a-z0-9.+-]+);base64,/i);
    if (dataUrlPrefix) data = data.slice(dataUrlPrefix[0].length);
    if (!data || data.length > MAX_IMAGE_BASE64_LEN) continue;
    if (!/^[A-Za-z0-9+/=\r\n]+$/.test(data)) continue;
    out.push({
      type: "image",
      mime,
      data: data.replace(/\s+/g, ""),
      ...(typeof att.name === "string" && att.name.trim() ? { name: att.name.trim().slice(0, 120) } : {}),
    });
  }
  return out;
}

async function runAgentTurn({
  session,
  userText,
  attachments,
  provider,
  config = {},
  storage,
  emit = () => {},
  permissionHandler,
  signal,
  runtimeState,
  extensions = {}, // { mcpManager, skills, memory, hooks, planMode, askUser, subagents, onHistoryRewrite }
}) {
  const sessionId = session.id;
  const workspace = session.workspace;
  const maxIterations = config.maxIterations || 40;
  const mode = normalizeMode(config.permissionMode) || "ask";
  const effort = normalizeEffort(config.effort) || "high";

  const rt = runtimeState || createRuntimeState({ mode });
  const planBlock = rt.plan || (rt.plan = { active: mode === "plan", text: "", pendingApproval: null });
  if (mode === "plan") planBlock.active = true;
  const alwaysAllowed = rt.alwaysAllowed || (rt.alwaysAllowed = new Set());

  emit({ type: "turn_started" });

  if (signal?.aborted) {
    emit({ type: "turn_done", ok: false, aborted: true, error: "已停止" });
    return { ok: false, aborted: true, error: "已停止" };
  }

  // auto-compact when context is over budget (before building the request)
  try {
    const { maybeAutoCompact } = require("../compact");
    const compactRes = await maybeAutoCompact({ storage, sessionId, provider, config, emit });
    if (compactRes && compactRes.compacted && typeof extensions.onHistoryRewrite === "function") {
      extensions.onHistoryRewrite(compactRes);
    }
  } catch (err) {
    emit({ type: "compact_error", error: err?.message || String(err) });
  }

  if (signal?.aborted) {
    emit({ type: "turn_done", ok: false, aborted: true, error: "已停止" });
    return { ok: false, aborted: true, error: "已停止" };
  }

  // 1. persist user message (text + validated multimodal image parts) + auto title
  const imageParts = sanitizeImageAttachments(attachments);
  const userParts = [];
  if (userText) userParts.push({ type: "text", text: userText });
  for (const img of imageParts) userParts.push(img);
  if (userParts.length === 0) userParts.push({ type: "text", text: "" });
  const userMsg = storage.appendMessage(sessionId, "user", userParts);
  emit({ type: "message", message: userMsg });
  if (session.title === "新会话" && userText) {
    const title = userText.replace(/\s+/g, " ").trim().slice(0, 30) || "新会话";
    storage.touchSession(sessionId, { title, model: provider?.model });
    emit({ type: "session_updated", title });
  }

  // 2. tools = builtin (+ skill) + MCP namespaced tools; system prompt reflects both
  const builtinDefs = toolDefinitions();
  const mcpDefs = extensions.mcpManager ? await extensions.mcpManager.toolDefinitions() : [];
  const tools = [...builtinDefs, ...mcpDefs];
  const system = buildSystemPrompt({
    workspace,
    toolNames: tools.map((t) => t.name),
    skillsSection: extensions.skills ? extensions.skills.promptSection() : "",
    memorySection: extensions.memory ? extensions.memory.promptSection(workspace) : "",
    hasMcp: mcpDefs.length > 0,
  });
  const history = storage.getMessages(sessionId).map((m) => ({ role: m.role, parts: m.parts }));

  const totalUsage = {
    promptTokens: 0,
    completionTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    totalTokens: 0,
  };
  let iterations = 0;
  let assistantText = "";
  const turnStartedAt = Date.now();
  const turnId = config.turnId || `turn_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  let checkpointRecorder = null;
  if (extensions.checkpointStore && typeof extensions.checkpointStore.createTurnRecorder === "function") {
    try {
      checkpointRecorder = extensions.checkpointStore.createTurnRecorder({
        sessionId,
        workspace,
        turnId,
        label: truncateForEvent(userText, 80),
      });
    } catch {}
  }

  try {
    for (let iter = 0; iter < maxIterations; iter++) {
      if (signal?.aborted) {
        throw Object.assign(new Error("已停止"), { name: "AbortError" });
      }
      iterations = iter + 1;
      // 3. stream one model response
      const requestAt = Date.now();
      appendRollout(sessionId, {
        type: "model_request",
        iteration: iter,
        model: provider?.model,
        effort,
        provider: provider ? { baseUrl: provider.baseUrl, protocol: provider.protocol } : null,
        request: { system: system.slice(0, 500) + "…", messageCount: history.length, tools: tools.map((t) => t.name) },
      });

      let partialText = "";
      let response;
      try {
        // one automatic retry for transient stream failures (idle timeout,
        // reset sockets); aborts propagate immediately
        for (let attempt = 0; ; attempt++) {
          try {
            response = await chatStream({
              provider,
              system,
              messages: history,
              tools,
              signal,
              effort,
              thinking: config.thinking,
              cacheControl: config.cacheControl,
              onDelta: (d) => {
                if (d.type === "text") {
                  partialText += d.text;
                  emit({ type: "text_delta", text: d.text });
                } else if (d.type === "reasoning") {
                  emit({ type: "reasoning_delta", text: d.text });
                }
              },
            });
            break;
          } catch (err) {
            if (signal?.aborted) throw err;
            const retryable = /空闲超时|流中断|fetch failed|ECONNRESET|socket hang up|network/i.test(err.message || "");
            if (attempt === 0 && retryable && !partialText) {
              appendRollout(sessionId, { type: "model_retry", iteration: iter, error: err.message });
              continue;
            }
            throw err;
          }
        }
      } catch (err) {
        if (signal?.aborted) {
          if (partialText) {
            const m = storage.appendMessage(sessionId, "assistant", [{ type: "text", text: partialText + "\n\n[已停止]" }]);
            emit({ type: "message", message: m });
          }
          throw Object.assign(new Error("已停止"), { name: "AbortError" });
        }
        throw err;
      }

      const durationMs = Date.now() - requestAt;
      const u = response.usage || {};
      const promptTokens = u.promptTokens ?? 0;
      const completionTokens = u.completionTokens ?? 0;
      const cacheReadTokens = u.cacheReadTokens ?? 0;
      const cacheWriteTokens = u.cacheWriteTokens ?? 0;
      const reasoningTokens = u.reasoningTokens ?? 0;
      const totalTokens = u.totalTokens ?? (promptTokens + completionTokens);

      totalUsage.promptTokens += promptTokens;
      totalUsage.completionTokens += completionTokens;
      totalUsage.cacheReadTokens += cacheReadTokens;
      totalUsage.cacheWriteTokens += cacheWriteTokens;
      totalUsage.reasoningTokens += reasoningTokens;
      totalUsage.totalTokens += totalTokens;

      storage.recordModelUsage({
        sessionId,
        model: provider?.model,
        promptTokens,
        completionTokens,
        durationMs,
      });
      emit({
        type: "usage",
        promptTokens,
        completionTokens,
        cacheReadTokens,
        cacheWriteTokens,
        reasoningTokens,
        totalTokens,
        durationMs,
      });
      appendRollout(sessionId, {
        type: "model_response",
        iteration: iter,
        durationMs,
        response: {
          text: response.text,
          reasoning: response.reasoning || undefined,
          toolCalls: response.toolCalls,
          usage: response.usage,
          finishReason: response.finishReason,
        },
      });

      // 4. persist assistant message (signed thinking blocks + text + tool_use parts)
      const parts = [];
      if (Array.isArray(response.thinkingBlocks)) {
        for (const tb of response.thinkingBlocks) {
          if (tb && typeof tb === "object") parts.push(tb);
        }
      }
      if (response.text) {
        assistantText = response.text;
        parts.push({ type: "text", text: response.text });
      }
      for (const tc of response.toolCalls) parts.push({ type: "tool_use", id: tc.id, name: tc.name, input: tc.input });
      if (!parts.length) parts.push({ type: "text", text: "(空响应)" });
      const assistantMsg = storage.appendMessage(sessionId, "assistant", parts);
      emit({ type: "message", message: assistantMsg });

      if (!response.toolCalls.length) break; // final answer

      history.push({ role: "assistant", parts });

      // 5. execute tool calls sequentially
      const loopMcpDefs = extensions.mcpManager ? await extensions.mcpManager.toolDefinitions() : [];
      for (const tc of response.toolCalls) {
        if (signal?.aborted) {
          throw Object.assign(new Error("已停止"), { name: "AbortError" });
        }

        let tool = getTool(tc.name);
        if (!tool && tc.name.startsWith("mcp__")) {
          const def = loopMcpDefs.find((d) => d.name === tc.name);
          if (def && extensions.mcpManager) {
            tool = {
              name: tc.name,
              danger: !!def.danger,
              run: (input) => extensions.mcpManager.call(tc.name, input),
            };
          }
        }
        let result;
        let denied = false;

        /* ---- plan mode: deny write-class tools until plan approved ---- */
        if ((planBlock.active || mode === "plan") && WRITE_CLASS_TOOLS.has(tc.name)) {
          result = {
            ok: false,
            output: "当前处于计划模式(plan): 只能读取和产出计划, 不能执行写操作。请用 ExitPlanMode 提交计划等待用户批准, 或提示用户切换权限模式。",
          };
          denied = true;
        }

        // hooks PreToolUse: allow deny / input rewrite (never fails the turn)
        if (!denied && extensions.hooks) {
          try {
            const hookResult = await extensions.hooks.preToolUse(tc.name, tc.input ?? {});
            if (hookResult.deny) {
              denied = true;
              result = { ok: false, output: `被 hook 拦截: ${hookResult.reason || "(无理由)"}` };
            } else if (hookResult.input !== (tc.input ?? {})) {
              tc.input = hookResult.input;
            }
          } catch {}
        }

        emit({ type: "tool_start", id: tc.id, name: tc.name, input: tc.input });

        if (denied) {
          emit({
            type: "tool_end", id: tc.id, name: tc.name, ok: false, ms: 0,
            output: truncateForEvent(result.output, 2500),
          });
        } else if (!tool) {
          result = { ok: false, output: `未知工具: ${tc.name}` };
          emit({
            type: "tool_end", id: tc.id, name: tc.name, ok: false, ms: 0,
            output: truncateForEvent(result.output, 2500),
          });
        } else {
          const wantsApproval = needsApproval(tool, tc.input, mode, workspace, alwaysAllowed);
          if (wantsApproval && !permissionHandler) {
            result = { ok: false, output: "非交互模式下拒绝执行危险操作 — 请切换为 full/yolo 模式，或在交互界面中批准。" };
            denied = true;
          } else if (wantsApproval) {
            const permId = "perm_" + Math.random().toString(36).slice(2, 10);
            emit({ type: "permission_request", id: permId, tool: tc.name, input: tc.input });
            let decision;
            try {
              decision = await permissionHandler({ id: permId, sessionId, tool: tc.name, input: tc.input, signal });
            } catch (err) {
              if (signal?.aborted || err?.name === "AbortError") {
                throw Object.assign(new Error("已停止"), { name: "AbortError" });
              }
              decision = { allow: false, always: false };
            }
            if (signal?.aborted) {
              throw Object.assign(new Error("已停止"), { name: "AbortError" });
            }
            const allow = !!decision?.allow;
            const always = !!decision?.always;
            storage.recordPermission({ permId, sessionId, tool: tc.name, input: tc.input, allowed: allow });
            emit({ type: "permission_resolved", id: permId, allow, always });
            if (always && allow) alwaysAllowed.add(tc.name);
            if (!allow) denied = true;
          }

          if (denied && !result) {
            result = { ok: false, output: "用户拒绝了此操作。请调整方案或向用户解释后重试。" };
          }
          if (denied) {
            emit({
              type: "tool_end", id: tc.id, name: tc.name, ok: false, ms: 0,
              output: truncateForEvent(result.output, 2500),
            });
          } else {
            const t0 = Date.now();
            if (checkpointRecorder) {
              try {
                if (tc.name === "write_file" || tc.name === "edit_file") {
                  if (tc.input && typeof tc.input.path === "string" && tc.input.path.trim()) {
                    checkpointRecorder.capturePreEdit(tc.input.path);
                  }
                } else if (tc.name === "bash") {
                  await checkpointRecorder.captureGitTrackedChanges();
                }
              } catch {}
            }
            try {
              const pm = extensions.planMode
                ? extensions.planMode.forSession(sessionId, { signal, emit })
                : null;
              result = await tool.run(tc.input ?? {}, {
                workspace,
                sessionId,
                storage,
                config: { ...config, permissionMode: mode, effort, turnId },
                emit,
                signal,
                skills: extensions.skills,
                automations: extensions.automations,
                memory: extensions.memory,
                hooks: extensions.hooks,
                planMode: pm,
                askUser: extensions.askUser ? (q) => extensions.askUser(sessionId, q, { signal }) : null,
                subagents: extensions.subagents,
              });
            } catch (err) {
              if (signal?.aborted || err?.name === "AbortError") {
                throw Object.assign(new Error("已停止"), { name: "AbortError" });
              }
              result = { ok: false, output: `工具执行异常: ${err.message}` };
            }
            const ms = Date.now() - t0;
            storage.recordToolUse({ sessionId, tool: tc.name, ok: result.ok, durationMs: ms });
            emit({
              type: "tool_end", id: tc.id, name: tc.name, ok: result.ok, ms,
              output: truncateForEvent(result.output, 2500),
              hasImage: !!result.image,
            });
            if (extensions.hooks) {
              try { await extensions.hooks.postToolUse(tc.name, tc.input, result); } catch {}
            }
          }
        }

        const resultParts = [{ type: "tool_result", tool_use_id: tc.id, content: result.output, is_error: !result.ok }];
        if (result.image) resultParts.push({ type: "image", mime: result.image.mime, data: result.image.data });
        const resultMsg = storage.appendMessage(sessionId, "tool", resultParts);
        history.push({ role: "tool", parts: resultMsg.parts });
      }
    }

    if (checkpointRecorder) {
      try {
        const cp = checkpointRecorder.commit();
        if (cp) emit({ type: "checkpoint_created", checkpoint: cp });
      } catch {}
    }
    emit({ type: "turn_done", ok: true, iterations, usage: totalUsage, ms: Date.now() - turnStartedAt });
    return { ok: true, iterations, usage: totalUsage, assistantText, turnId };
  } catch (err) {
    if (checkpointRecorder) {
      try {
        const cp = checkpointRecorder.commit();
        if (cp) emit({ type: "checkpoint_created", checkpoint: cp });
      } catch {}
    }
    const aborted = err?.name === "AbortError" || signal?.aborted;
    emit({ type: "turn_done", ok: false, aborted, error: aborted ? "已停止" : (err.message || String(err)) });
    return { ok: false, aborted, error: aborted ? "已停止" : (err.message || String(err)), assistantText, turnId };
  } finally {
    if (checkpointRecorder && !checkpointRecorder.committed) {
      try {
        checkpointRecorder.commit();
      } catch {}
    }
  }
}

module.exports = {
  runAgentTurn,
  sanitizeImageAttachments,
  createPlanMode,
  createRuntimeState,
  needsApproval,
  WRITE_CLASS_TOOLS,
};
