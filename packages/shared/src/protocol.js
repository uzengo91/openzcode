"use strict";

const { workspaceKey } = require("./workspace");

const UNIFIED_PROTOCOL_VERSION = "2.0";

const MODES = Object.freeze(["plan", "ask", "auto", "full"]);
const MODE_SET = new Set(MODES);

const EFFORTS = Object.freeze(["low", "medium", "high"]);
const EFFORT_SET = new Set(EFFORTS);

const ACK_STATUSES = Object.freeze([
  "accepted",
  "rejected",
  "stale",
  "duplicate",
  "noop",
  "failed",
]);
const ACK_STATUS_SET = new Set(ACK_STATUSES);

const INTERACTION_KINDS = Object.freeze(["permission", "question", "plan"]);
const INTERACTION_KIND_SET = new Set(INTERACTION_KINDS);

const SUBSCRIBE_PROFILES = Object.freeze([
  "desktop-continuous",
  "web-remote-replayable",
]);
const SUBSCRIBE_PROFILE_SET = new Set(SUBSCRIBE_PROFILES);

const COMMAND_TYPES = Object.freeze({
  // Session & input
  CREATE_SESSION: "createSession",
  SEND_TEXT: "sendText",
  RENAME_SESSION: "renameSession",
  DELETE_SESSION: "deleteSession",
  FORK_SESSION: "forkSession",
  // Generation control
  STOP: "stop",
  COMPACT: "compact",
  RETRY_TURN: "retryTurn",
  EDIT_USER_QUERY: "editUserQuery",
  // Queue management
  SEND_QUEUED_NOW: "sendQueuedNow",
  EDIT_QUEUE_ITEM: "editQueueItem",
  REORDER_QUEUE_ITEM: "reorderQueueItem",
  DELETE_QUEUE_ITEM: "deleteQueueItem",
  SET_AUTO_DRAIN: "setAutoDrain",
  // Config
  SWITCH_MODEL_CONFIG: "switchModelConfig",
  SWITCH_MODE: "switchMode",
  SET_EFFORT: "setEffort",
  // Blocking interactions (permission / question / plan)
  RESOLVE_INTERACTION: "resolveInteraction",
  // Reserved extensions
  SET_GOAL: "setGoal",
  APPLY_FILE_REWIND: "applyFileRewind",
});

const COMMAND_TYPE_LIST = Object.freeze(Object.values(COMMAND_TYPES));
const COMMAND_TYPE_SET = new Set(COMMAND_TYPE_LIST);

const TOPICS = Object.freeze({
  conversationTopic(sessionId) {
    if (typeof sessionId !== "string" || !sessionId.trim()) {
      throw new TypeError("conversationTopic requires a non-empty sessionId");
    }
    return `conversation:${sessionId.trim()}`;
  },
  sessionsIndexTopic(wsKey) {
    const key = workspaceKey(wsKey);
    if (!key) {
      throw new TypeError("sessionsIndexTopic requires a non-empty workspace key or scope");
    }
    return `sessions-index:${key}`;
  },
  workspaceConfigTopic(wsKey) {
    const key = workspaceKey(wsKey);
    if (!key) {
      throw new TypeError("workspaceConfigTopic requires a non-empty workspace key or scope");
    }
    return `workspace-config:${key}`;
  },
});

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isNonNegativeInt(value) {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function isNonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

let fallbackCounter = 0;

function generateCommandId() {
  if (globalThis.crypto && typeof globalThis.crypto.randomUUID === "function") {
    return `cmd_${globalThis.crypto.randomUUID()}`;
  }
  fallbackCounter += 1;
  const rand = Math.random().toString(36).slice(2, 10);
  return `cmd_${Date.now().toString(36)}_${fallbackCounter.toString(36)}_${rand}`;
}

/**
 * Normalize an execution mode string. Maps legacy `"yolo"` to `"full"`.
 * Returns `null` for unrecognized values.
 */
function normalizeMode(mode) {
  if (typeof mode !== "string") return null;
  const lowered = mode.trim().toLowerCase();
  if (lowered === "yolo") return "full";
  return MODE_SET.has(lowered) ? lowered : null;
}

/**
 * Normalize a reasoning effort string.
 * Returns `null` for unrecognized values.
 */
function normalizeEffort(effort) {
  if (typeof effort !== "string") return null;
  const lowered = effort.trim().toLowerCase();
  return EFFORT_SET.has(lowered) ? lowered : null;
}

/**
 * Build a unified v2.0 command envelope.
 */
function createCommandEnvelope({
  commandId,
  clientId,
  sessionId,
  type,
  payload = {},
  baseRevision,
  baseLogEpoch,
} = {}) {
  const resolvedCommandId = isNonEmptyString(commandId) ? commandId.trim() : generateCommandId();
  const envelope = {
    protocolVersion: UNIFIED_PROTOCOL_VERSION,
    commandId: resolvedCommandId,
    clientId,
    sessionId: sessionId === undefined && type === COMMAND_TYPES.CREATE_SESSION ? "" : sessionId,
    type,
    payload: payload === undefined ? {} : payload,
  };
  if (baseRevision !== undefined) envelope.baseRevision = baseRevision;
  if (baseLogEpoch !== undefined) envelope.baseLogEpoch = baseLogEpoch;
  return envelope;
}

function validatePayload(type, rawPayload) {
  if (rawPayload === undefined) return { ok: true, value: {} };
  if (!isPlainObject(rawPayload)) {
    return { ok: false, error: "payload must be a plain object" };
  }
  const payload = { ...rawPayload };

  switch (type) {
    case COMMAND_TYPES.CREATE_SESSION: {
      if (payload.title !== undefined && typeof payload.title !== "string") {
        return { ok: false, error: "createSession payload.title must be a string" };
      }
      if (payload.model !== undefined && payload.model !== null && typeof payload.model !== "string") {
        return { ok: false, error: "createSession payload.model must be a string or null" };
      }
      if (payload.providerId !== undefined && payload.providerId !== null && typeof payload.providerId !== "string") {
        return { ok: false, error: "createSession payload.providerId must be a string or null" };
      }
      if (payload.mode !== undefined) {
        const mode = normalizeMode(payload.mode);
        if (!mode) return { ok: false, error: `Invalid mode: ${String(payload.mode)}` };
        payload.mode = mode;
      }
      if (payload.effort !== undefined) {
        const effort = normalizeEffort(payload.effort);
        if (!effort) return { ok: false, error: `Invalid effort: ${String(payload.effort)}` };
        payload.effort = effort;
      }
      return { ok: true, value: payload };
    }

    case COMMAND_TYPES.SEND_TEXT: {
      if (typeof payload.text !== "string") {
        return { ok: false, error: "sendText payload.text must be a string" };
      }
      const hasAttachments = Array.isArray(payload.attachments) && payload.attachments.length > 0;
      if (payload.text.trim().length === 0 && !hasAttachments) {
        return { ok: false, error: "sendText payload.text cannot be empty" };
      }
      if (payload.mode !== undefined) {
        const mode = normalizeMode(payload.mode);
        if (!mode) return { ok: false, error: `Invalid mode: ${String(payload.mode)}` };
        payload.mode = mode;
      }
      if (payload.effort !== undefined) {
        const effort = normalizeEffort(payload.effort);
        if (!effort) return { ok: false, error: `Invalid effort: ${String(payload.effort)}` };
        payload.effort = effort;
      }
      return { ok: true, value: payload };
    }

    case COMMAND_TYPES.RENAME_SESSION: {
      if (!isNonEmptyString(payload.title)) {
        return { ok: false, error: "renameSession payload.title must be a non-empty string" };
      }
      payload.title = payload.title.trim();
      return { ok: true, value: payload };
    }

    case COMMAND_TYPES.FORK_SESSION: {
      if (payload.title !== undefined && typeof payload.title !== "string") {
        return { ok: false, error: "forkSession payload.title must be a string" };
      }
      if (payload.fromItemId !== undefined && !isNonEmptyString(payload.fromItemId)) {
        return { ok: false, error: "forkSession payload.fromItemId must be a non-empty string" };
      }
      return { ok: true, value: payload };
    }

    case COMMAND_TYPES.COMPACT: {
      if (payload.keepRecent !== undefined && !isNonNegativeInt(payload.keepRecent)) {
        return { ok: false, error: "compact payload.keepRecent must be a non-negative integer" };
      }
      if (payload.force !== undefined && typeof payload.force !== "boolean") {
        return { ok: false, error: "compact payload.force must be a boolean" };
      }
      return { ok: true, value: payload };
    }

    case COMMAND_TYPES.EDIT_USER_QUERY: {
      if (!isNonEmptyString(payload.itemId)) {
        return { ok: false, error: "editUserQuery payload.itemId must be a non-empty string" };
      }
      if (!isNonEmptyString(payload.text)) {
        return { ok: false, error: "editUserQuery payload.text must be a non-empty string" };
      }
      return { ok: true, value: payload };
    }

    case COMMAND_TYPES.SEND_QUEUED_NOW:
    case COMMAND_TYPES.DELETE_QUEUE_ITEM: {
      if (!isNonEmptyString(payload.itemId)) {
        return { ok: false, error: `${type} payload.itemId must be a non-empty string` };
      }
      return { ok: true, value: payload };
    }

    case COMMAND_TYPES.EDIT_QUEUE_ITEM: {
      if (!isNonEmptyString(payload.itemId)) {
        return { ok: false, error: "editQueueItem payload.itemId must be a non-empty string" };
      }
      if (!isNonEmptyString(payload.text)) {
        return { ok: false, error: "editQueueItem payload.text must be a non-empty string" };
      }
      return { ok: true, value: payload };
    }

    case COMMAND_TYPES.REORDER_QUEUE_ITEM: {
      if (!isNonEmptyString(payload.itemId)) {
        return { ok: false, error: "reorderQueueItem payload.itemId must be a non-empty string" };
      }
      if (!isNonNegativeInt(payload.toIndex)) {
        return { ok: false, error: "reorderQueueItem payload.toIndex must be a non-negative integer" };
      }
      return { ok: true, value: payload };
    }

    case COMMAND_TYPES.SET_AUTO_DRAIN: {
      if (typeof payload.enabled !== "boolean") {
        return { ok: false, error: "setAutoDrain payload.enabled must be a boolean" };
      }
      return { ok: true, value: payload };
    }

    case COMMAND_TYPES.SWITCH_MODEL_CONFIG: {
      if (payload.providerId !== undefined && typeof payload.providerId !== "string") {
        return { ok: false, error: "switchModelConfig payload.providerId must be a string" };
      }
      if (payload.model !== undefined && typeof payload.model !== "string") {
        return { ok: false, error: "switchModelConfig payload.model must be a string" };
      }
      if (!isNonEmptyString(payload.providerId) && !isNonEmptyString(payload.model)) {
        return { ok: false, error: "switchModelConfig requires providerId or model" };
      }
      return { ok: true, value: payload };
    }

    case COMMAND_TYPES.SWITCH_MODE: {
      const mode = normalizeMode(payload.mode);
      if (!mode) {
        return { ok: false, error: `Invalid mode: ${String(payload.mode)}` };
      }
      payload.mode = mode;
      return { ok: true, value: payload };
    }

    case COMMAND_TYPES.SET_EFFORT: {
      const effort = normalizeEffort(payload.effort);
      if (!effort) {
        return { ok: false, error: `Invalid effort: ${String(payload.effort)}` };
      }
      payload.effort = effort;
      return { ok: true, value: payload };
    }

    case COMMAND_TYPES.RESOLVE_INTERACTION: {
      if (!isNonEmptyString(payload.interactionId)) {
        return { ok: false, error: "resolveInteraction payload.interactionId must be a non-empty string" };
      }
      if (!INTERACTION_KIND_SET.has(payload.kind)) {
        return { ok: false, error: `Invalid interaction kind: ${String(payload.kind)}` };
      }
      if (payload.allow !== undefined && typeof payload.allow !== "boolean") {
        return { ok: false, error: "resolveInteraction payload.allow must be a boolean" };
      }
      if (payload.always !== undefined && typeof payload.always !== "boolean") {
        return { ok: false, error: "resolveInteraction payload.always must be a boolean" };
      }
      if (payload.answer !== undefined && typeof payload.answer !== "string") {
        return { ok: false, error: "resolveInteraction payload.answer must be a string" };
      }
      if (payload.answers !== undefined && (!Array.isArray(payload.answers) || !payload.answers.every((a) => typeof a === "string"))) {
        return { ok: false, error: "resolveInteraction payload.answers must be an array of strings" };
      }
      if (payload.cancelled !== undefined && typeof payload.cancelled !== "boolean") {
        return { ok: false, error: "resolveInteraction payload.cancelled must be a boolean" };
      }
      return { ok: true, value: payload };
    }

    case COMMAND_TYPES.SET_GOAL: {
      if (payload.goal !== null && typeof payload.goal !== "string" && !isPlainObject(payload.goal)) {
        return { ok: false, error: "setGoal payload.goal must be a string, plain object, or null" };
      }
      return { ok: true, value: payload };
    }

    case COMMAND_TYPES.APPLY_FILE_REWIND: {
      if (!isNonEmptyString(payload.checkpointId)) {
        return { ok: false, error: "applyFileRewind payload.checkpointId must be a non-empty string" };
      }
      if (payload.files !== undefined && (!Array.isArray(payload.files) || !payload.files.every((f) => typeof f === "string"))) {
        return { ok: false, error: "applyFileRewind payload.files must be an array of strings" };
      }
      return { ok: true, value: payload };
    }

    default:
      return { ok: true, value: payload };
  }
}

/**
 * Strictly validate a command envelope and normalize compatible fields (e.g. `yolo` -> `full`).
 */
function validateCommandEnvelope(env) {
  if (!isPlainObject(env)) {
    return { ok: false, error: "command envelope must be a plain object" };
  }

  if (env.protocolVersion !== undefined && env.protocolVersion !== UNIFIED_PROTOCOL_VERSION) {
    return {
      ok: false,
      error: `Unsupported protocolVersion: ${String(env.protocolVersion)} (expected ${UNIFIED_PROTOCOL_VERSION})`,
    };
  }

  if (!isNonEmptyString(env.commandId)) {
    return { ok: false, error: "commandId must be a non-empty string" };
  }
  if (!isNonEmptyString(env.clientId)) {
    return { ok: false, error: "clientId must be a non-empty string" };
  }
  if (typeof env.type !== "string" || !COMMAND_TYPE_SET.has(env.type)) {
    return { ok: false, error: `Unknown command type: ${String(env.type)}` };
  }

  if (env.type === COMMAND_TYPES.CREATE_SESSION) {
    if (env.sessionId !== undefined && env.sessionId !== null && typeof env.sessionId !== "string") {
      return { ok: false, error: "sessionId must be a string" };
    }
  } else if (!isNonEmptyString(env.sessionId)) {
    return { ok: false, error: "sessionId must be a non-empty string" };
  }

  if (env.baseRevision !== undefined && env.baseRevision !== null && !isNonNegativeInt(env.baseRevision)) {
    return { ok: false, error: "baseRevision must be a non-negative integer" };
  }
  if (env.baseLogEpoch !== undefined && env.baseLogEpoch !== null && !isNonNegativeInt(env.baseLogEpoch)) {
    return { ok: false, error: "baseLogEpoch must be a non-negative integer" };
  }

  const payloadResult = validatePayload(env.type, env.payload);
  if (!payloadResult.ok) {
    return payloadResult;
  }

  const value = {
    protocolVersion: UNIFIED_PROTOCOL_VERSION,
    commandId: env.commandId.trim(),
    clientId: env.clientId.trim(),
    sessionId: typeof env.sessionId === "string" ? env.sessionId.trim() : "",
    type: env.type,
    payload: payloadResult.value,
  };
  if (env.baseRevision !== undefined && env.baseRevision !== null) {
    value.baseRevision = env.baseRevision;
  }
  if (env.baseLogEpoch !== undefined && env.baseLogEpoch !== null) {
    value.baseLogEpoch = env.baseLogEpoch;
  }

  return { ok: true, value };
}

/**
 * Validate subscribe parameters for projection streams.
 */
function validateSubscribeParams(params) {
  if (!isPlainObject(params)) {
    return { ok: false, error: "subscribe params must be a plain object" };
  }
  if (!isNonEmptyString(params.topic)) {
    return { ok: false, error: "topic must be a non-empty string" };
  }
  if (params.baseSeq !== undefined && params.baseSeq !== null && !isNonNegativeInt(params.baseSeq)) {
    return { ok: false, error: "baseSeq must be a non-negative integer" };
  }
  if (params.baseLogEpoch !== undefined && params.baseLogEpoch !== null && !isNonNegativeInt(params.baseLogEpoch)) {
    return { ok: false, error: "baseLogEpoch must be a non-negative integer" };
  }
  const profile = params.profile === undefined ? "desktop-continuous" : params.profile;
  if (typeof profile !== "string" || !SUBSCRIBE_PROFILE_SET.has(profile)) {
    return { ok: false, error: `Invalid subscribe profile: ${String(profile)}` };
  }

  const value = {
    topic: params.topic.trim(),
    profile,
  };
  if (params.baseSeq !== undefined && params.baseSeq !== null) {
    value.baseSeq = params.baseSeq;
  }
  if (params.baseLogEpoch !== undefined && params.baseLogEpoch !== null) {
    value.baseLogEpoch = params.baseLogEpoch;
  }
  return { ok: true, value };
}

/**
 * Build a command acknowledgement frame.
 */
function createAck({ commandId, status, reason, revision, logEpoch, sessionId }) {
  if (!isNonEmptyString(commandId)) {
    throw new TypeError("createAck requires a non-empty commandId");
  }
  if (typeof status !== "string" || !ACK_STATUS_SET.has(status)) {
    throw new TypeError(`Invalid ack status: ${String(status)}`);
  }
  if (revision !== undefined && !isNonNegativeInt(revision)) {
    throw new TypeError("createAck revision must be a non-negative integer");
  }
  if (logEpoch !== undefined && !isNonNegativeInt(logEpoch)) {
    throw new TypeError("createAck logEpoch must be a non-negative integer");
  }

  const ack = {
    type: "ack",
    protocolVersion: UNIFIED_PROTOCOL_VERSION,
    commandId: commandId.trim(),
    status,
  };
  if (reason !== undefined) ack.reason = String(reason);
  if (revision !== undefined) ack.revision = revision;
  if (logEpoch !== undefined) ack.logEpoch = logEpoch;
  if (sessionId !== undefined) ack.sessionId = sessionId;
  return ack;
}

/**
 * Build a full projection snapshot frame.
 */
function createSnapshotFrame({ topic, logEpoch, seq, revision, snapshot, sourceCommandId }) {
  if (!isNonEmptyString(topic)) {
    throw new TypeError("createSnapshotFrame requires a non-empty topic");
  }
  if (!isNonNegativeInt(logEpoch)) {
    throw new TypeError("createSnapshotFrame logEpoch must be a non-negative integer");
  }
  if (!isNonNegativeInt(seq)) {
    throw new TypeError("createSnapshotFrame seq must be a non-negative integer");
  }
  if (!isNonNegativeInt(revision)) {
    throw new TypeError("createSnapshotFrame revision must be a non-negative integer");
  }
  if (!isPlainObject(snapshot)) {
    throw new TypeError("createSnapshotFrame snapshot must be a plain object");
  }

  const frame = {
    type: "snapshot",
    protocolVersion: UNIFIED_PROTOCOL_VERSION,
    topic: topic.trim(),
    logEpoch,
    seq,
    revision,
    snapshot,
  };
  if (sourceCommandId !== undefined) frame.sourceCommandId = sourceCommandId;
  return frame;
}

/**
 * Build an incremental projection delta frame.
 */
function createDeltaFrame({ topic, logEpoch, fromSeq, toSeq, revision, ops, sourceCommandId }) {
  if (!isNonEmptyString(topic)) {
    throw new TypeError("createDeltaFrame requires a non-empty topic");
  }
  if (!isNonNegativeInt(logEpoch)) {
    throw new TypeError("createDeltaFrame logEpoch must be a non-negative integer");
  }
  if (!isNonNegativeInt(fromSeq)) {
    throw new TypeError("createDeltaFrame fromSeq must be a non-negative integer");
  }
  if (!isNonNegativeInt(toSeq) || toSeq < fromSeq) {
    throw new TypeError("createDeltaFrame toSeq must be a non-negative integer >= fromSeq");
  }
  if (!isNonNegativeInt(revision)) {
    throw new TypeError("createDeltaFrame revision must be a non-negative integer");
  }
  if (!Array.isArray(ops)) {
    throw new TypeError("createDeltaFrame ops must be an array");
  }

  const frame = {
    type: "delta",
    protocolVersion: UNIFIED_PROTOCOL_VERSION,
    topic: topic.trim(),
    logEpoch,
    fromSeq,
    toSeq,
    revision,
    ops,
  };
  if (sourceCommandId !== undefined) frame.sourceCommandId = sourceCommandId;
  return frame;
}

module.exports = {
  UNIFIED_PROTOCOL_VERSION,
  MODES,
  EFFORTS,
  ACK_STATUSES,
  INTERACTION_KINDS,
  SUBSCRIBE_PROFILES,
  COMMAND_TYPES,
  COMMAND_TYPE_LIST,
  COMMAND_TYPE_SET,
  TOPICS,
  normalizeMode,
  normalizeEffort,
  createCommandEnvelope,
  validateCommandEnvelope,
  validateSubscribeParams,
  createAck,
  createSnapshotFrame,
  createDeltaFrame,
};
