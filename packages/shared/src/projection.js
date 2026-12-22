"use strict";

const { createLocalScope, normalizeWorkspacePath } = require("./workspace");
const { normalizeMode, normalizeEffort } = require("./protocol");

const PHASES = Object.freeze([
  "idle",
  "running",
  "waiting_interaction",
  "compacting",
  "error",
]);
const PHASE_SET = new Set(PHASES);

const DELTA_OP_TYPES = Object.freeze([
  "session_meta",
  "phase",
  "item_upsert",
  "item_patch",
  "items_replace",
  "live_text_append",
  "live_text_reset",
  "queue_set",
  "auto_drain_set",
  "interaction_upsert",
  "interaction_remove",
  "todos_set",
  "usage_add",
  "goal_set",
  "error_set",
  "config_set",
]);

function normalizeScope(workspaceScope) {
  if (typeof workspaceScope === "string") {
    return createLocalScope(workspaceScope);
  }
  if (workspaceScope && typeof workspaceScope === "object") {
    const scope = {
      ...workspaceScope,
      workspacePath: normalizeWorkspacePath(workspaceScope.workspacePath),
    };
    if (typeof scope.workspaceIdentity === "string") {
      const trimmed = scope.workspaceIdentity.trim();
      if (trimmed) scope.workspaceIdentity = trimmed;
      else delete scope.workspaceIdentity;
    }
    return scope;
  }
  return createLocalScope("");
}

function emptyUsage() {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    totalTokens: 0,
    costUsd: 0,
  };
}

function cloneSnapshot(snapshot) {
  return {
    ...snapshot,
    workspaceScope: normalizeScope(snapshot.workspaceScope),
    items: Array.isArray(snapshot.items) ? snapshot.items.map((it) => ({ ...it })) : [],
    queue: Array.isArray(snapshot.queue) ? snapshot.queue.map((q) => ({ ...q })) : [],
    pendingInteractions: Array.isArray(snapshot.pendingInteractions)
      ? snapshot.pendingInteractions.map((x) => ({ ...x }))
      : [],
    todos: Array.isArray(snapshot.todos) ? snapshot.todos.map((t) => ({ ...t })) : [],
    usage: snapshot.usage && typeof snapshot.usage === "object"
      ? { ...emptyUsage(), ...snapshot.usage }
      : emptyUsage(),
  };
}

function finiteOrZero(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/**
 * Create an empty conversation projection snapshot shared by CLI producer and Host/UI consumers.
 */
function createEmptySnapshot({
  sessionId,
  workspaceScope,
  title = "新会话",
  model = null,
  providerId = null,
  mode = "ask",
  effort = "medium",
  updatedAt = null,
} = {}) {
  return {
    sessionId: typeof sessionId === "string" ? sessionId : "",
    workspaceScope: normalizeScope(workspaceScope),
    title: typeof title === "string" ? title : "新会话",
    phase: "idle",
    revision: 0,
    logEpoch: 0,
    seq: 0,
    model: typeof model === "string" ? model : null,
    providerId: typeof providerId === "string" ? providerId : null,
    mode: normalizeMode(mode) || "ask",
    effort: normalizeEffort(effort) || "medium",
    items: [],
    liveText: "",
    queue: [],
    autoDrain: true,
    pendingInteractions: [],
    todos: [],
    usage: emptyUsage(),
    goal: null,
    lastError: null,
    updatedAt: typeof updatedAt === "number" && Number.isFinite(updatedAt) ? updatedAt : null,
  };
}

function applyOneOp(state, op) {
  if (!op || typeof op !== "object" || typeof op.op !== "string") {
    return state;
  }

  let next = state;
  const ensureMutable = () => {
    if (next === state) next = { ...state };
    return next;
  };

  switch (op.op) {
    case "session_meta": {
      if (op.title !== undefined) ensureMutable().title = String(op.title);
      if (op.workspaceScope !== undefined) ensureMutable().workspaceScope = normalizeScope(op.workspaceScope);
      break;
    }

    case "phase": {
      if (typeof op.phase === "string" && PHASE_SET.has(op.phase)) {
        ensureMutable().phase = op.phase;
      }
      break;
    }

    case "item_upsert": {
      if (!op.item || typeof op.item !== "object" || typeof op.item.id !== "string" || !op.item.id) {
        break;
      }
      const target = ensureMutable();
      const items = Array.isArray(target.items) ? target.items.slice() : [];
      const itemCopy = { ...op.item };
      const idx = items.findIndex((it) => it && it.id === itemCopy.id);
      if (idx >= 0) {
        items[idx] = itemCopy;
      } else if (typeof op.index === "number" && Number.isInteger(op.index) && op.index >= 0 && op.index <= items.length) {
        items.splice(op.index, 0, itemCopy);
      } else {
        items.push(itemCopy);
      }
      target.items = items;
      break;
    }

    case "item_patch": {
      if (typeof op.id !== "string" || !op.patch || typeof op.patch !== "object") {
        break;
      }
      const items = Array.isArray(state.items) ? state.items : [];
      const idx = items.findIndex((it) => it && it.id === op.id);
      if (idx < 0) break;
      const target = ensureMutable();
      const nextItems = items.slice();
      nextItems[idx] = { ...items[idx], ...op.patch, id: items[idx].id };
      target.items = nextItems;
      break;
    }

    case "items_replace": {
      if (!Array.isArray(op.items)) break;
      ensureMutable().items = op.items.map((it) => (it && typeof it === "object" ? { ...it } : it));
      break;
    }

    case "live_text_append": {
      if (typeof op.text !== "string" || op.text.length === 0) break;
      ensureMutable().liveText = (typeof state.liveText === "string" ? state.liveText : "") + op.text;
      break;
    }

    case "live_text_reset": {
      ensureMutable().liveText = typeof op.text === "string" ? op.text : "";
      break;
    }

    case "queue_set": {
      if (!Array.isArray(op.queue)) break;
      ensureMutable().queue = op.queue.map((q) => (q && typeof q === "object" ? { ...q } : q));
      break;
    }

    case "auto_drain_set": {
      ensureMutable().autoDrain = Boolean(op.enabled);
      break;
    }

    case "interaction_upsert": {
      if (!op.interaction || typeof op.interaction !== "object" || typeof op.interaction.id !== "string" || !op.interaction.id) {
        break;
      }
      const target = ensureMutable();
      const list = Array.isArray(target.pendingInteractions) ? target.pendingInteractions.slice() : [];
      const entry = { ...op.interaction };
      const idx = list.findIndex((x) => x && x.id === entry.id);
      if (idx >= 0) list[idx] = entry;
      else list.push(entry);
      target.pendingInteractions = list;
      break;
    }

    case "interaction_remove": {
      if (typeof op.id !== "string") break;
      const list = Array.isArray(state.pendingInteractions) ? state.pendingInteractions : [];
      const filtered = list.filter((x) => !x || x.id !== op.id);
      if (filtered.length !== list.length) {
        ensureMutable().pendingInteractions = filtered;
      }
      break;
    }

    case "todos_set": {
      if (!Array.isArray(op.todos)) break;
      ensureMutable().todos = op.todos.map((t) => (t && typeof t === "object" ? { ...t } : t));
      break;
    }

    case "usage_add": {
      if (!op.usage || typeof op.usage !== "object") break;
      const base = state.usage && typeof state.usage === "object"
        ? { ...emptyUsage(), ...state.usage }
        : emptyUsage();
      const addIn = finiteOrZero(op.usage.inputTokens);
      const addOut = finiteOrZero(op.usage.outputTokens);
      const addCacheRead = finiteOrZero(op.usage.cacheReadTokens);
      const addCacheWrite = finiteOrZero(op.usage.cacheWriteTokens);
      const addTotal =
        op.usage.totalTokens !== undefined
          ? finiteOrZero(op.usage.totalTokens)
          : addIn + addOut;
      const addCost = finiteOrZero(op.usage.costUsd);

      ensureMutable().usage = {
        inputTokens: finiteOrZero(base.inputTokens) + addIn,
        outputTokens: finiteOrZero(base.outputTokens) + addOut,
        cacheReadTokens: finiteOrZero(base.cacheReadTokens) + addCacheRead,
        cacheWriteTokens: finiteOrZero(base.cacheWriteTokens) + addCacheWrite,
        totalTokens: finiteOrZero(base.totalTokens) + addTotal,
        costUsd: finiteOrZero(base.costUsd) + addCost,
      };
      break;
    }

    case "goal_set": {
      const value =
        op.goal === undefined || op.goal === null
          ? null
          : typeof op.goal === "object"
            ? { ...op.goal }
            : op.goal;
      ensureMutable().goal = value;
      break;
    }

    case "error_set": {
      const value =
        op.error === undefined || op.error === null
          ? null
          : typeof op.error === "object"
            ? { ...op.error }
            : op.error;
      ensureMutable().lastError = value;
      break;
    }

    case "config_set": {
      if (op.model !== undefined) ensureMutable().model = op.model;
      if (op.providerId !== undefined) ensureMutable().providerId = op.providerId;
      if (op.mode !== undefined) {
        const mode = normalizeMode(op.mode);
        if (mode) ensureMutable().mode = mode;
      }
      if (op.effort !== undefined) {
        const effort = normalizeEffort(op.effort);
        if (effort) ensureMutable().effort = effort;
      }
      break;
    }

    default:
      // Unknown ops are ignored for forward compatibility.
      break;
  }

  if (typeof op.updatedAt === "number" && Number.isFinite(op.updatedAt)) {
    ensureMutable().updatedAt = op.updatedAt;
  }

  return next;
}

/**
 * Pure immutable reducer applying a list of delta operations onto a projection snapshot.
 */
function applyDeltaOps(snapshot, ops) {
  if (!snapshot || typeof snapshot !== "object") {
    throw new TypeError("applyDeltaOps requires a snapshot object");
  }
  if (!Array.isArray(ops) || ops.length === 0) {
    return snapshot;
  }
  let next = snapshot;
  for (const op of ops) {
    next = applyOneOp(next, op);
  }
  return next;
}

function isNonNegativeInt(value) {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

/**
 * Apply a `snapshot` or `delta` projection frame with strict `logEpoch` and `seq` checks.
 * Returns `{ status: "applied" | "ignored_stale" | "need_resync", snapshot }`.
 */
function applyProjectionFrame(currentSnapshot, frame) {
  if (!frame || typeof frame !== "object") {
    return { status: "ignored_stale", snapshot: currentSnapshot };
  }

  if (frame.type === "snapshot") {
    if (
      !frame.snapshot ||
      typeof frame.snapshot !== "object" ||
      !isNonNegativeInt(frame.logEpoch) ||
      !isNonNegativeInt(frame.seq) ||
      !isNonNegativeInt(frame.revision)
    ) {
      return { status: "need_resync", snapshot: currentSnapshot };
    }
    if (currentSnapshot && typeof currentSnapshot === "object") {
      if (frame.logEpoch < currentSnapshot.logEpoch) {
        return { status: "ignored_stale", snapshot: currentSnapshot };
      }
      if (frame.logEpoch === currentSnapshot.logEpoch && frame.seq < currentSnapshot.seq) {
        return { status: "ignored_stale", snapshot: currentSnapshot };
      }
      if (
        frame.logEpoch === currentSnapshot.logEpoch &&
        frame.seq === currentSnapshot.seq &&
        frame.revision < currentSnapshot.revision
      ) {
        return { status: "ignored_stale", snapshot: currentSnapshot };
      }
    }
    const next = cloneSnapshot(frame.snapshot);
    next.logEpoch = frame.logEpoch;
    next.seq = frame.seq;
    next.revision = frame.revision;
    return { status: "applied", snapshot: next };
  }

  if (frame.type === "delta") {
    if (
      !currentSnapshot ||
      typeof currentSnapshot !== "object" ||
      !isNonNegativeInt(frame.logEpoch) ||
      !isNonNegativeInt(frame.fromSeq) ||
      !isNonNegativeInt(frame.toSeq) ||
      !isNonNegativeInt(frame.revision) ||
      frame.toSeq < frame.fromSeq ||
      !Array.isArray(frame.ops)
    ) {
      return { status: "need_resync", snapshot: currentSnapshot };
    }
    if (frame.logEpoch < currentSnapshot.logEpoch) {
      return { status: "ignored_stale", snapshot: currentSnapshot };
    }
    if (frame.logEpoch > currentSnapshot.logEpoch) {
      return { status: "need_resync", snapshot: currentSnapshot };
    }
    if (frame.toSeq <= currentSnapshot.seq) {
      return { status: "ignored_stale", snapshot: currentSnapshot };
    }
    if (frame.fromSeq !== currentSnapshot.seq) {
      return { status: "need_resync", snapshot: currentSnapshot };
    }

    const updated = applyDeltaOps(currentSnapshot, frame.ops);
    const next = updated === currentSnapshot ? { ...currentSnapshot } : updated;
    next.logEpoch = frame.logEpoch;
    next.seq = frame.toSeq;
    next.revision = frame.revision;
    return { status: "applied", snapshot: next };
  }

  return { status: "ignored_stale", snapshot: currentSnapshot };
}

module.exports = {
  PHASES,
  DELTA_OP_TYPES,
  createEmptySnapshot,
  applyDeltaOps,
  applyProjectionFrame,
};
