// Authoritative ProductProjection store per session + conflated workspace topics.
// Reuses @openzcode/shared v2.0 snapshot/delta contracts and maintains bounded
// per-session replay ring buffers for gap-safe delta continuation or snapshot resync.
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const {
  TOPICS,
  createEmptySnapshot,
  applyDeltaOps,
  createSnapshotFrame,
  createDeltaFrame,
  validateSubscribeParams,
  createLocalScope,
  workspaceKey,
  normalizeMode,
  normalizeEffort,
} = require("../shared-ref");

const DEFAULT_MAX_HISTORY = 500;

function extractTextFromParts(parts) {
  if (!Array.isArray(parts)) return "";
  return parts
    .filter((p) => p && p.type === "text" && typeof p.text === "string")
    .map((p) => p.text)
    .join("");
}

function messagesToProjectionItems(messages) {
  if (!Array.isArray(messages)) return [];
  return messages.map((m) => ({
    id: m.id,
    kind: m.role === "user" ? "user" : m.role === "assistant" ? "assistant" : "tool",
    role: m.role,
    parts: Array.isArray(m.parts) ? m.parts : [],
    text: extractTextFromParts(m.parts),
    createdAt: m.created_at || m.createdAt || null,
  }));
}

function cloneData(value) {
  if (typeof structuredClone === "function") {
    return structuredClone(value);
  }
  return JSON.parse(JSON.stringify(value));
}

function readRuntimeMeta(baseDir) {
  if (!baseDir) return { logEpoch: 0, sessions: {} };
  const file = path.join(baseDir, "runtime-meta.json");
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    if (raw && typeof raw === "object") {
      return {
        logEpoch: Number.isInteger(raw.logEpoch) && raw.logEpoch >= 0 ? raw.logEpoch : 0,
        sessions: raw.sessions && typeof raw.sessions === "object" && !Array.isArray(raw.sessions) ? raw.sessions : {},
      };
    }
  } catch {}
  return { logEpoch: 0, sessions: {} };
}

function writeRuntimeMeta(baseDir, meta) {
  if (!baseDir) return;
  const file = path.join(baseDir, "runtime-meta.json");
  try {
    fs.mkdirSync(baseDir, { recursive: true });
    fs.writeFileSync(file, JSON.stringify(meta, null, 2));
  } catch {}
}

/**
 * Load and monotonically bump the persisted server logEpoch on startup.
 */
function bumpPersistedLogEpoch(baseDir) {
  const meta = readRuntimeMeta(baseDir);
  meta.logEpoch += 1;
  writeRuntimeMeta(baseDir, meta);
  return meta;
}

function parseTopic(rawTopic) {
  if (typeof rawTopic !== "string" || !rawTopic.trim()) {
    throw new TypeError("topic must be a non-empty string");
  }
  const trimmed = rawTopic.trim();
  if (trimmed.startsWith("conversation:")) {
    const sessionId = trimmed.slice("conversation:".length).trim();
    if (!sessionId) throw new TypeError("conversation topic requires a sessionId");
    return { kind: "conversation", sessionId, topic: TOPICS.conversationTopic(sessionId) };
  }
  if (trimmed.startsWith("sessions-index:")) {
    const rawKey = trimmed.slice("sessions-index:".length).trim();
    const key = workspaceKey(rawKey);
    if (!key) throw new TypeError("sessions-index topic requires a workspace key");
    return { kind: "sessions-index", wsKey: key, topic: TOPICS.sessionsIndexTopic(key) };
  }
  if (trimmed.startsWith("workspace-config:")) {
    const rawKey = trimmed.slice("workspace-config:".length).trim();
    const key = workspaceKey(rawKey);
    if (!key) throw new TypeError("workspace-config topic requires a workspace key");
    return { kind: "workspace-config", wsKey: key, topic: TOPICS.workspaceConfigTopic(key) };
  }
  throw new TypeError(`Unknown topic format: ${trimmed}`);
}

class ProjectionStore {
  constructor({
    initialLogEpoch = 1,
    maxHistory = DEFAULT_MAX_HISTORY,
    onFrame = null,
    resolveSession = null,
    getSessionsForWorkspace = null,
    getWorkspaceConfig = null,
    defaultWorkspace = "",
  } = {}) {
    this.baseLogEpoch = Number.isInteger(initialLogEpoch) && initialLogEpoch >= 0 ? initialLogEpoch : 1;
    this.maxHistory = Math.max(1, Number(maxHistory) || DEFAULT_MAX_HISTORY);
    this.onFrame = typeof onFrame === "function" ? onFrame : null;
    this.resolveSession = typeof resolveSession === "function" ? resolveSession : null;
    this.getSessionsForWorkspace = typeof getSessionsForWorkspace === "function" ? getSessionsForWorkspace : null;
    this.getWorkspaceConfig = typeof getWorkspaceConfig === "function" ? getWorkspaceConfig : null;
    this.defaultWorkspace = defaultWorkspace || "";

    // sessionId -> { sessionId, topic, wsKey, snapshot, ring: [{fromSeq,toSeq,frame}], subs: Map<subId, sub> }
    this.sessions = new Map();
    // canonical topic -> { topic, kind, wsKey, logEpoch, seq, revision, snapshot, subs: Map<subId, sub> }
    this.conflated = new Map();
    this._subCounter = 0;
  }

  _nextSubId() {
    this._subCounter += 1;
    return `sub_${this._subCounter}_${crypto.randomBytes(3).toString("hex")}`;
  }

  _emitToSubs(subs, frame, explicitSubFn) {
    if (explicitSubFn) {
      explicitSubFn(frame);
      return;
    }
    for (const sub of subs.values()) {
      try {
        if (typeof sub.onFrame === "function") sub.onFrame(frame);
        else if (this.onFrame) this.onFrame(frame);
      } catch {}
    }
  }

  hasSession(sessionId) {
    return this.sessions.has(sessionId);
  }

  initSession({
    sessionId,
    workspace = this.defaultWorkspace,
    title = "新会话",
    model = null,
    providerId = null,
    mode = "ask",
    effort = "high",
    goal = null,
    autoDrain = true,
    items = [],
    todos = [],
    queue = [],
    pendingInteractions = [],
    updatedAt = Date.now(),
    logEpoch = this.baseLogEpoch,
  }) {
    const existing = this.sessions.get(sessionId);
    if (existing) return existing;
    const scope = createLocalScope(workspace);
    const wsKey = workspaceKey(scope);
    const snapshot = createEmptySnapshot({
      sessionId,
      workspaceScope: scope,
      title,
      model,
      providerId,
      mode: normalizeMode(mode) || "ask",
      effort: normalizeEffort(effort) || "high",
      updatedAt,
    });
    snapshot.logEpoch = logEpoch;
    snapshot.seq = 0;
    snapshot.revision = 0;
    snapshot.goal = goal ?? null;
    snapshot.autoDrain = autoDrain !== false;
    snapshot.items = Array.isArray(items) ? cloneData(items) : [];
    snapshot.todos = Array.isArray(todos) ? cloneData(todos) : [];
    snapshot.queue = Array.isArray(queue) ? cloneData(queue) : [];
    snapshot.pendingInteractions = Array.isArray(pendingInteractions) ? cloneData(pendingInteractions) : [];

    const entry = {
      sessionId,
      topic: TOPICS.conversationTopic(sessionId),
      wsKey,
      snapshot,
      ring: [],
      subs: new Map(),
    };
    this.sessions.set(sessionId, entry);
    return entry;
  }

  ensureSession(sessionId) {
    let entry = this.sessions.get(sessionId);
    if (entry) return entry;
    if (!this.resolveSession) return null;
    const resolved = this.resolveSession(sessionId);
    if (!resolved) return null;
    entry = this.initSession(resolved);
    return entry;
  }

  getSessionSnapshot(sessionId) {
    const entry = this.ensureSession(sessionId);
    return entry ? cloneData(entry.snapshot) : null;
  }

  getSessionMeta(sessionId) {
    const entry = this.ensureSession(sessionId);
    if (!entry) return null;
    return {
      sessionId: entry.sessionId,
      wsKey: entry.wsKey,
      logEpoch: entry.snapshot.logEpoch,
      seq: entry.snapshot.seq,
      revision: entry.snapshot.revision,
    };
  }

  commitDelta(sessionId, ops, { sourceCommandId, bumpRevision = true } = {}) {
    if (!Array.isArray(ops) || ops.length === 0) return null;
    const entry = this.ensureSession(sessionId);
    if (!entry) return null;

    const fromSeq = entry.snapshot.seq;
    const toSeq = fromSeq + 1;
    const revision = entry.snapshot.revision + (bumpRevision ? 1 : 0);
    const logEpoch = entry.snapshot.logEpoch;

    const updated = applyDeltaOps(entry.snapshot, ops);
    const next = updated === entry.snapshot ? { ...entry.snapshot } : updated;
    next.logEpoch = logEpoch;
    next.seq = toSeq;
    next.revision = revision;
    next.updatedAt = Date.now();
    entry.snapshot = next;

    const frame = createDeltaFrame({
      topic: entry.topic,
      logEpoch,
      fromSeq,
      toSeq,
      revision,
      ops: cloneData(ops),
      sourceCommandId,
    });

    entry.ring.push({ fromSeq, toSeq, frame });
    while (entry.ring.length > this.maxHistory) {
      entry.ring.shift();
    }

    this._emitToSubs(entry.subs, frame);
    return frame;
  }

  /**
   * History rewrite (e.g. compact / editUserQuery / retryTurn):
   * bumps logEpoch, clears the old-epoch ring buffer, resets seq to 0,
   * increments revision, and pushes a fresh full snapshot frame to subscribers.
   */
  rewriteSession(sessionId, { items, todos, sessionMeta, phase, sourceCommandId } = {}) {
    const entry = this.ensureSession(sessionId);
    if (!entry) return null;

    const next = cloneData(entry.snapshot);
    next.logEpoch += 1;
    next.seq = 0;
    next.revision += 1;
    next.liveText = "";
    next.updatedAt = Date.now();
    if (Array.isArray(items)) next.items = cloneData(items);
    if (Array.isArray(todos)) next.todos = cloneData(todos);
    if (phase) next.phase = phase;
    if (sessionMeta && typeof sessionMeta === "object") {
      if (sessionMeta.title !== undefined) next.title = String(sessionMeta.title);
      if (sessionMeta.model !== undefined) next.model = sessionMeta.model;
      if (sessionMeta.providerId !== undefined) next.providerId = sessionMeta.providerId;
    }

    entry.snapshot = next;
    entry.ring = [];

    const frame = createSnapshotFrame({
      topic: entry.topic,
      logEpoch: next.logEpoch,
      seq: next.seq,
      revision: next.revision,
      snapshot: cloneData(next),
      sourceCommandId,
    });
    this._emitToSubs(entry.subs, frame);
    return frame;
  }

  _ensureConflated(kind, wsKey) {
    const key = workspaceKey(wsKey || this.defaultWorkspace) || workspaceKey(this.defaultWorkspace);
    const topic = kind === "sessions-index" ? TOPICS.sessionsIndexTopic(key) : TOPICS.workspaceConfigTopic(key);
    let entry = this.conflated.get(topic);
    if (!entry) {
      entry = {
        topic,
        kind,
        wsKey: key,
        logEpoch: this.baseLogEpoch,
        seq: 0,
        revision: 0,
        snapshot: null,
        subs: new Map(),
      };
      this.conflated.set(topic, entry);
    }
    return entry;
  }

  _buildConflatedPayload(kind, wsKey) {
    const scope = createLocalScope(wsKey);
    if (kind === "sessions-index") {
      const sessions = this.getSessionsForWorkspace ? this.getSessionsForWorkspace(wsKey) : [];
      return {
        workspaceScope: scope,
        workspaceKey: wsKey,
        sessions: cloneData(sessions),
        updatedAt: Date.now(),
      };
    }
    const cfg = this.getWorkspaceConfig ? this.getWorkspaceConfig(wsKey) : {};
    return {
      workspaceScope: scope,
      workspaceKey: wsKey,
      ...cloneData(cfg || {}),
      updatedAt: Date.now(),
    };
  }

  publishSessionsIndex(wsKey, { sourceCommandId } = {}) {
    const key = workspaceKey(wsKey || this.defaultWorkspace);
    if (!key) return null;
    const entry = this._ensureConflated("sessions-index", key);
    entry.seq += 1;
    entry.revision += 1;
    entry.snapshot = this._buildConflatedPayload("sessions-index", key);
    const frame = createSnapshotFrame({
      topic: entry.topic,
      logEpoch: entry.logEpoch,
      seq: entry.seq,
      revision: entry.revision,
      snapshot: cloneData(entry.snapshot),
      sourceCommandId,
    });
    this._emitToSubs(entry.subs, frame);
    return frame;
  }

  publishWorkspaceConfig(wsKey, { sourceCommandId } = {}) {
    const key = workspaceKey(wsKey || this.defaultWorkspace);
    if (!key) return null;
    const entry = this._ensureConflated("workspace-config", key);
    entry.seq += 1;
    entry.revision += 1;
    entry.snapshot = this._buildConflatedPayload("workspace-config", key);
    const frame = createSnapshotFrame({
      topic: entry.topic,
      logEpoch: entry.logEpoch,
      seq: entry.seq,
      revision: entry.revision,
      snapshot: cloneData(entry.snapshot),
      sourceCommandId,
    });
    this._emitToSubs(entry.subs, frame);
    return frame;
  }

  getSnapshot(rawTopic) {
    const parsed = parseTopic(rawTopic);
    if (parsed.kind === "conversation") {
      const entry = this.ensureSession(parsed.sessionId);
      if (!entry) {
        const err = new Error(`会话不存在: ${parsed.sessionId}`);
        err.code = -32004;
        throw err;
      }
      return createSnapshotFrame({
        topic: entry.topic,
        logEpoch: entry.snapshot.logEpoch,
        seq: entry.snapshot.seq,
        revision: entry.snapshot.revision,
        snapshot: cloneData(entry.snapshot),
      });
    }

    const entry = this._ensureConflated(parsed.kind, parsed.wsKey);
    if (!entry.snapshot) {
      entry.snapshot = this._buildConflatedPayload(parsed.kind, entry.wsKey);
    }
    return createSnapshotFrame({
      topic: entry.topic,
      logEpoch: entry.logEpoch,
      seq: entry.seq,
      revision: entry.revision,
      snapshot: cloneData(entry.snapshot),
    });
  }

  subscribe(rawParams, subOnFrame) {
    const validated = validateSubscribeParams(rawParams);
    if (!validated.ok) {
      const err = new Error(validated.error);
      err.code = -32602;
      throw err;
    }
    const { topic: rawTopic, baseSeq, baseLogEpoch, profile } = validated.value;
    let parsed;
    try {
      parsed = parseTopic(rawTopic);
    } catch (e) {
      const err = new Error(e.message);
      err.code = -32602;
      throw err;
    }

    const subId = this._nextSubId();
    const deliver = (frame) => {
      if (typeof subOnFrame === "function") subOnFrame(frame);
      else if (this.onFrame) this.onFrame(frame);
    };

    if (parsed.kind === "sessions-index" || parsed.kind === "workspace-config") {
      const entry = this._ensureConflated(parsed.kind, parsed.wsKey);
      entry.snapshot = this._buildConflatedPayload(parsed.kind, entry.wsKey);
      entry.subs.set(subId, { id: subId, profile, onFrame: subOnFrame || null });
      const snapFrame = createSnapshotFrame({
        topic: entry.topic,
        logEpoch: entry.logEpoch,
        seq: entry.seq,
        revision: entry.revision,
        snapshot: cloneData(entry.snapshot),
      });
      deliver(snapFrame);
      return {
        ok: true,
        subscriptionId: subId,
        topic: entry.topic,
        profile,
        mode: "snapshot",
        logEpoch: entry.logEpoch,
        seq: entry.seq,
        revision: entry.revision,
        replayed: 0,
      };
    }

    const entry = this.ensureSession(parsed.sessionId);
    if (!entry) {
      const err = new Error(`会话不存在: ${parsed.sessionId}`);
      err.code = -32004;
      throw err;
    }
    entry.subs.set(subId, { id: subId, profile, onFrame: subOnFrame || null });

    const curEpoch = entry.snapshot.logEpoch;
    const curSeq = entry.snapshot.seq;
    const curRev = entry.snapshot.revision;

    if (baseSeq !== undefined && baseLogEpoch !== undefined && baseLogEpoch === curEpoch) {
      if (baseSeq === curSeq) {
        return {
          ok: true,
          subscriptionId: subId,
          topic: entry.topic,
          profile,
          mode: "up_to_date",
          logEpoch: curEpoch,
          seq: curSeq,
          revision: curRev,
          replayed: 0,
        };
      }
      if (baseSeq < curSeq && entry.ring.length > 0 && baseSeq >= entry.ring[0].fromSeq) {
        const replay = entry.ring.filter((r) => r.toSeq > baseSeq);
        if (replay.length > 0 && replay[0].fromSeq === baseSeq) {
          for (const r of replay) {
            deliver(r.frame);
          }
          return {
            ok: true,
            subscriptionId: subId,
            topic: entry.topic,
            profile,
            mode: "delta",
            logEpoch: curEpoch,
            seq: curSeq,
            revision: curRev,
            replayed: replay.length,
          };
        }
      }
    }

    const snapFrame = createSnapshotFrame({
      topic: entry.topic,
      logEpoch: curEpoch,
      seq: curSeq,
      revision: curRev,
      snapshot: cloneData(entry.snapshot),
    });
    deliver(snapFrame);
    return {
      ok: true,
      subscriptionId: subId,
      topic: entry.topic,
      profile,
      mode: "snapshot",
      logEpoch: curEpoch,
      seq: curSeq,
      revision: curRev,
      replayed: 0,
    };
  }

  unsubscribe(rawTopic, subId) {
    let parsed;
    try {
      parsed = parseTopic(rawTopic);
    } catch {
      return 0;
    }
    const target = parsed.kind === "conversation"
      ? this.sessions.get(parsed.sessionId)
      : this.conflated.get(parsed.topic);
    if (!target) return 0;
    if (subId) {
      return target.subs.delete(subId) ? 1 : 0;
    }
    const count = target.subs.size;
    target.subs.clear();
    return count;
  }

  unsubscribeAll() {
    for (const entry of this.sessions.values()) entry.subs.clear();
    for (const entry of this.conflated.values()) entry.subs.clear();
  }

  deleteSession(sessionId) {
    const entry = this.sessions.get(sessionId);
    const wsKey = entry ? entry.wsKey : null;
    if (entry) {
      entry.subs.clear();
      entry.ring = [];
      this.sessions.delete(sessionId);
    }
    if (wsKey) {
      this.publishSessionsIndex(wsKey);
    }
    return !!entry;
  }
}

module.exports = {
  ProjectionStore,
  DEFAULT_MAX_HISTORY,
  extractTextFromParts,
  messagesToProjectionItems,
  parseTopic,
  readRuntimeMeta,
  writeRuntimeMeta,
  bumpPersistedLogEpoch,
};
