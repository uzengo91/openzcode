"use strict";

const CHANNEL_MAX_LENGTHS = Object.freeze({
  telegram: 4096,
  feishu: 3000,
  wechat: 3000,
  default: 3000,
});

const DEFAULT_THROTTLE_MS = 800;

const PHASE_LABELS = Object.freeze({
  idle: "空闲",
  running: "运行中",
  waiting_interaction: "等待交互",
  compacting: "压缩上下文中",
  error: "错误",
});

/**
 * Avoid splitting UTF-16 surrogate pairs when slicing at arbitrary index boundaries.
 */
function safeSliceEnd(text, start, limit) {
  let end = Math.min(text.length, start + limit);
  if (end < text.length && end > start) {
    const code = text.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) {
      // High surrogate at cut boundary: step back by 1 so the pair stays together.
      if (end - 1 > start) {
        end -= 1;
      } else if (end + 1 <= text.length) {
        end += 1;
      }
    }
  }
  return end;
}

/**
 * Split text safely into chunks no longer than `maxLen`, preferring paragraph breaks,
 * then line breaks, then whitespace, then code-point-safe hard slices.
 */
function splitMessage(text, maxLen = CHANNEL_MAX_LENGTHS.default) {
  if (text === null || text === undefined) return [];
  const str = String(text);
  if (str.length === 0) return [];
  const limit = Number.isInteger(maxLen) && maxLen >= 2 ? maxLen : CHANNEL_MAX_LENGTHS.default;
  if (str.length <= limit) return [str];

  const chunks = [];
  let offset = 0;

  while (offset < str.length) {
    if (str.length - offset <= limit) {
      const tail = str.slice(offset).trimStart();
      if (tail.length > 0) chunks.push(tail);
      break;
    }

    const hardEnd = safeSliceEnd(str, offset, limit);
    const window = str.slice(offset, hardEnd);

    // Search for the best natural break in the latter portion to avoid tiny fragments.
    const minBreak = Math.floor(window.length * 0.35);
    let cut = -1;

    const paraIdx = window.lastIndexOf("\n\n");
    if (paraIdx >= minBreak) {
      cut = paraIdx;
    } else {
      const lineIdx = window.lastIndexOf("\n");
      if (lineIdx >= minBreak) {
        cut = lineIdx;
      } else {
        const spaceIdx = window.lastIndexOf(" ");
        if (spaceIdx >= minBreak) {
          cut = spaceIdx;
        }
      }
    }

    let end = cut > 0 ? offset + cut : hardEnd;
    if (end <= offset) {
      end = hardEnd;
    }

    const chunk = str.slice(offset, end).trimEnd();
    if (chunk.length > 0) {
      chunks.push(chunk);
    }

    offset = end;
    while (offset < str.length && (str[offset] === "\n" || str[offset] === "\r" || str[offset] === " ")) {
      offset += 1;
    }
  }

  return chunks;
}

function truncateInline(text, maxLen = 1200) {
  const s = typeof text === "string" ? text.trim() : String(text ?? "").trim();
  if (!s) return "";
  if (s.length <= maxLen) return s;
  const end = safeSliceEnd(s, 0, Math.max(2, maxLen - 16));
  return `${s.slice(0, end).trimEnd()}\n…(已截断，共 ${s.length} 字)`;
}

function extractItemText(item) {
  if (!item || typeof item !== "object") return "";
  if (typeof item.text === "string" && item.text.trim()) return item.text;
  if (typeof item.content === "string" && item.content.trim()) return item.content;
  if (Array.isArray(item.content)) {
    const parts = [];
    for (const part of item.content) {
      if (typeof part === "string") parts.push(part);
      else if (part && typeof part.text === "string") parts.push(part.text);
    }
    return parts.join("\n").trim();
  }
  return "";
}

function findLatestAssistantText(items) {
  if (!Array.isArray(items)) return "";
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const it = items[i];
    if (!it || typeof it !== "object") continue;
    const role = String(it.role || it.kind || it.type || "").toLowerCase();
    if (role === "assistant" || role === "message" && it.role === "assistant") {
      const txt = extractItemText(it);
      if (txt) return txt;
    }
  }
  return "";
}

function describeInteractionSummary(interaction) {
  if (!interaction || typeof interaction !== "object") return "";
  if (typeof interaction.summary === "string" && interaction.summary.trim()) return interaction.summary.trim();
  if (typeof interaction.question === "string" && interaction.question.trim()) return interaction.question.trim();
  if (typeof interaction.title === "string" && interaction.title.trim()) return interaction.title.trim();
  if (typeof interaction.command === "string" && interaction.command.trim()) return interaction.command.trim();
  if (typeof interaction.message === "string" && interaction.message.trim()) return interaction.message.trim();
  if (typeof interaction.toolName === "string" && interaction.toolName.trim()) {
    const detail = interaction.args || interaction.input;
    if (detail && typeof detail === "object" && typeof detail.command === "string") {
      return `${interaction.toolName}: ${detail.command}`;
    }
    return `工具: ${interaction.toolName}`;
  }
  return "";
}

function buildInteractionButtons(interaction) {
  const id = String(interaction.id || "");
  const kind = String(interaction.kind || "permission");
  if (!id) return [];
  if (kind === "permission" || kind === "plan") {
    return [
      {
        label: kind === "plan" ? "批准计划" : "允许",
        action: "approve",
        interactionId: id,
        kind,
        allow: true,
        callbackData: `approve:${id}:yes`,
      },
      {
        label: kind === "plan" ? "拒绝计划" : "拒绝",
        action: "approve",
        interactionId: id,
        kind,
        allow: false,
        callbackData: `approve:${id}:no`,
      },
    ];
  }
  return [];
}

/**
 * Format a single pending interaction (permission / question / plan) as an IM push card
 * plus structured button metadata suitable for Telegram inline keyboards or Feishu cards.
 */
function formatInteractionCard(interaction, options = {}) {
  const id = interaction && interaction.id ? String(interaction.id) : "";
  const kind = interaction && interaction.kind ? String(interaction.kind) : "permission";
  const kindLabel = kind === "plan" ? "计划审批" : kind === "question" ? "需要回答" : "权限审批";
  const sessionId = options.sessionId ? ` (${String(options.sessionId).slice(0, 12)})` : "";
  const lines = [`[${kindLabel}]${sessionId} id: ${id}`];

  const summary = describeInteractionSummary(interaction);
  if (summary) {
    lines.push(truncateInline(summary, 600));
  }

  if (kind === "question") {
    if (Array.isArray(interaction.options) && interaction.options.length > 0) {
      lines.push("选项: " + interaction.options.map((o, idx) => `${idx + 1}. ${typeof o === "string" ? o : (o && o.label) || String(o)}`).join(" | "));
    }
    lines.push(`回复: /answer ${id} <你的回答>`);
  } else {
    lines.push(`回复: /approve ${id} yes  或  /approve ${id} no`);
  }

  return {
    text: lines.join("\n"),
    buttons: buildInteractionButtons(interaction || {}),
    interactionId: id,
    kind,
  };
}

/**
 * Condense a `v2/projection` snapshot into a concise IM status/streaming text card.
 */
function formatProjectionCard(snapshot, options = {}) {
  if (!snapshot || typeof snapshot !== "object") {
    return "暂无会话状态。";
  }

  const maxBodyLen =
    typeof options.maxBodyLen === "number" && options.maxBodyLen >= 100
      ? options.maxBodyLen
      : 1800;

  const title = snapshot.title ? String(snapshot.title).trim() : "未命名会话";
  const shortId = snapshot.sessionId ? String(snapshot.sessionId).slice(0, 12) : "";
  const phase = snapshot.phase ? String(snapshot.phase) : "idle";
  const phaseLabel = PHASE_LABELS[phase] || phase;
  const mode = snapshot.mode ? String(snapshot.mode) : "ask";

  const headerParts = [`[${phaseLabel}] ${title}`];
  if (shortId) headerParts.push(`(${shortId})`);
  headerParts.push(`· 模式: ${mode}`);
  const lines = [headerParts.join(" ")];

  if (snapshot.goal && typeof snapshot.goal === "object") {
    const g = snapshot.goal;
    const status = g.status || (g.active ? "active" : "paused");
    const roundInfo = Number.isInteger(g.maxRounds) ? ` [${g.currentRound || 0}/${g.maxRounds}]` : "";
    if (g.text) {
      lines.push(`目标(${status}${roundInfo}): ${truncateInline(g.text, 200)}`);
    }
  } else if (typeof snapshot.goal === "string" && snapshot.goal.trim()) {
    lines.push(`目标: ${truncateInline(snapshot.goal, 200)}`);
  }

  const liveText = typeof snapshot.liveText === "string" ? snapshot.liveText.trim() : "";
  const body = liveText || findLatestAssistantText(snapshot.items);
  if (body) {
    lines.push("");
    lines.push(truncateInline(body, maxBodyLen));
  }

  if (Array.isArray(snapshot.pendingInteractions) && snapshot.pendingInteractions.length > 0) {
    lines.push("");
    lines.push(`待处理交互 (${snapshot.pendingInteractions.length}):`);
    for (const inter of snapshot.pendingInteractions.slice(0, 3)) {
      const id = inter && inter.id ? String(inter.id) : "";
      const kind = inter && inter.kind ? String(inter.kind) : "permission";
      const hint = kind === "question" ? `/answer ${id} <回答>` : `/approve ${id} yes|no`;
      const summary = describeInteractionSummary(inter);
      lines.push(`- [${kind}] ${id}${summary ? `: ${truncateInline(summary, 120)}` : ""} (${hint})`);
    }
  }

  if (Array.isArray(snapshot.queue) && snapshot.queue.length > 0) {
    lines.push(`排队消息: ${snapshot.queue.length}`);
  }

  if (snapshot.lastError) {
    const errText =
      typeof snapshot.lastError === "string"
        ? snapshot.lastError
        : snapshot.lastError.message || JSON.stringify(snapshot.lastError);
    if (errText) {
      lines.push(`错误: ${truncateInline(errText, 400)}`);
    }
  }

  return lines.join("\n");
}

function isImmediatePhase(phase) {
  return phase === "idle" || phase === "waiting_interaction" || phase === "error";
}

/**
 * Per-key throttler that coalesces high-frequency streaming projection updates
 * while flushing terminal/interaction phase transitions immediately.
 */
class ProjectionThrottler {
  constructor(options = {}) {
    this.throttleMs =
      typeof options.throttleMs === "number" && options.throttleMs >= 0
        ? options.throttleMs
        : DEFAULT_THROTTLE_MS;
    this.now = typeof options.now === "function" ? options.now : () => Date.now();
    this.onFlush = typeof options.onFlush === "function" ? options.onFlush : () => {};
    /** @type {Map<string, { lastEmitAt: number, pending: any, timer: any }>} */
    this._entries = new Map();
  }

  push(key, snapshot, options = {}) {
    const immediate = Boolean(
      options.immediate || (snapshot && isImmediatePhase(snapshot.phase))
    );
    const ts = this.now();
    let entry = this._entries.get(key);
    if (!entry) {
      entry = { lastEmitAt: 0, pending: null, timer: null };
      this._entries.set(key, entry);
    }

    if (immediate || this.throttleMs === 0 || ts - entry.lastEmitAt >= this.throttleMs) {
      if (entry.timer) {
        clearTimeout(entry.timer);
        entry.timer = null;
      }
      entry.pending = null;
      entry.lastEmitAt = ts;
      this.onFlush(key, snapshot);
      return true;
    }

    entry.pending = snapshot;
    if (!entry.timer) {
      const delay = Math.max(0, this.throttleMs - (ts - entry.lastEmitAt));
      entry.timer = setTimeout(() => {
        entry.timer = null;
        if (entry.pending !== null) {
          const snap = entry.pending;
          entry.pending = null;
          entry.lastEmitAt = this.now();
          this.onFlush(key, snap);
        }
      }, delay);
      if (entry.timer && typeof entry.timer.unref === "function") {
        entry.timer.unref();
      }
    }
    return false;
  }

  flush(key) {
    if (key !== undefined) {
      const entry = this._entries.get(key);
      if (!entry) return;
      if (entry.timer) {
        clearTimeout(entry.timer);
        entry.timer = null;
      }
      if (entry.pending !== null) {
        const snap = entry.pending;
        entry.pending = null;
        entry.lastEmitAt = this.now();
        this.onFlush(key, snap);
      }
      return;
    }
    for (const k of Array.from(this._entries.keys())) {
      this.flush(k);
    }
  }

  clear(key) {
    if (key !== undefined) {
      const entry = this._entries.get(key);
      if (entry && entry.timer) clearTimeout(entry.timer);
      this._entries.delete(key);
      return;
    }
    for (const entry of this._entries.values()) {
      if (entry.timer) clearTimeout(entry.timer);
    }
    this._entries.clear();
  }

  dispose() {
    this.clear();
  }
}

module.exports = {
  CHANNEL_MAX_LENGTHS,
  DEFAULT_THROTTLE_MS,
  splitMessage,
  formatProjectionCard,
  formatInteractionCard,
  buildInteractionButtons,
  ProjectionThrottler,
};
