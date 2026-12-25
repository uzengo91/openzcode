"use strict";

const { shared } = require("./shared-ref");

const {
  TOPICS,
  COMMAND_TYPES,
  createCommandEnvelope,
  applyProjectionFrame,
  normalizeMode,
} = shared;

const SUBSCRIBE_PROFILE = "web-remote-replayable";
const DEFAULT_RECONNECT_BASE_MS = 500;
const DEFAULT_RECONNECT_MAX_MS = 15000;
const DEFAULT_RPC_TIMEOUT_MS = 30000;

function normalizeServerUrl(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) {
    throw new TypeError("ServerChannelBridge requires a non-empty serverUrl");
  }
  const parsed = new URL(rawUrl.trim());
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new TypeError(`Unsupported serverUrl protocol: ${parsed.protocol}`);
  }
  parsed.hash = "";
  parsed.search = "";
  // Strip trailing slash while keeping optional base path intact.
  const basePath = parsed.pathname.replace(/\/+$/, "");
  return `${parsed.origin}${basePath}`;
}

function buildWsUrl(serverUrl, { token, workspace, workspaceKey } = {}) {
  const parsed = new URL(serverUrl);
  parsed.protocol = parsed.protocol === "https:" ? "wss:" : "ws:";
  const basePath = parsed.pathname.replace(/\/+$/, "");
  parsed.pathname = `${basePath}/ws`;
  parsed.search = "";
  if (token) parsed.searchParams.set("token", token);
  if (workspace) parsed.searchParams.set("workspace", workspace);
  if (workspaceKey) parsed.searchParams.set("workspaceKey", workspaceKey);
  return parsed.toString();
}

function extractMessageText(event) {
  if (typeof event === "string") return event;
  if (event && typeof event.data === "string") return event.data;
  if (event && Buffer.isBuffer(event.data)) return event.data.toString("utf8");
  if (event && event.data instanceof ArrayBuffer) {
    return Buffer.from(event.data).toString("utf8");
  }
  return "";
}

function attachWsListener(ws, eventName, handler) {
  if (typeof ws.addEventListener === "function") {
    ws.addEventListener(eventName, handler);
    return;
  }
  ws[`on${eventName}`] = handler;
}

/**
 * Remote bridge attaching to an existing `@openzcode/server` instance over
 * WebSocket (`/ws`, profile `web-remote-replayable`) with automatic reconnect,
 * `applyProjectionFrame` gap resync, and HTTP `/api/rpc` fallback.
 * Never spawns a duplicate agent runtime process.
 */
class ServerChannelBridge {
  constructor(options = {}) {
    this.serverUrl = normalizeServerUrl(options.serverUrl);
    this.token = typeof options.token === "string" && options.token.trim() ? options.token.trim() : null;
    this.clientId =
      typeof options.clientId === "string" && options.clientId.trim()
        ? options.clientId.trim()
        : "openzcode-channels";
    this.workspace =
      typeof options.workspace === "string" && options.workspace.trim() ? options.workspace.trim() : null;
    this.workspaceKey =
      typeof options.workspaceKey === "string" && options.workspaceKey.trim()
        ? options.workspaceKey.trim()
        : null;

    this.useWebSocket = options.useWebSocket !== false;
    this.fetchImpl = options.fetchImpl || globalThis.fetch;
    this.WebSocketImpl =
      options.WebSocketImpl !== undefined ? options.WebSocketImpl : globalThis.WebSocket;
    this.reconnectBaseMs =
      typeof options.reconnectBaseMs === "number" && options.reconnectBaseMs > 0
        ? options.reconnectBaseMs
        : DEFAULT_RECONNECT_BASE_MS;
    this.reconnectMaxMs =
      typeof options.reconnectMaxMs === "number" && options.reconnectMaxMs >= this.reconnectBaseMs
        ? options.reconnectMaxMs
        : DEFAULT_RECONNECT_MAX_MS;
    this.jitter = options.jitter !== false;
    this.rpcTimeoutMs =
      typeof options.rpcTimeoutMs === "number" && options.rpcTimeoutMs > 0
        ? options.rpcTimeoutMs
        : DEFAULT_RPC_TIMEOUT_MS;

    this.onProjection = typeof options.onProjection === "function" ? options.onProjection : () => {};
    this.onInteraction = typeof options.onInteraction === "function" ? options.onInteraction : () => {};
    this.onStatus = typeof options.onStatus === "function" ? options.onStatus : () => {};
    this.onError = typeof options.onError === "function" ? options.onError : () => {};

    /** @type {Map<string, any>} topic -> latest snapshot */
    this.snapshots = new Map();
    /** @type {Map<string, { sessionId: string, topic: string, subscriptionId: string | null }>} */
    this._subscriptions = new Map();
    /** @type {Map<string, Set<string>>} sessionId -> notified interaction IDs */
    this._notifiedInteractions = new Map();
    /** @type {Set<string>} topics currently resyncing */
    this._resyncing = new Set();

    /** @type {Map<number, { resolve: Function, reject: Function, timer: any }>} */
    this._pending = new Map();
    this._nextId = 1;
    this._ws = null;
    this._wsOpen = false;
    this._connectPromise = null;
    this._reconnectAttempt = 0;
    this._reconnectTimer = null;
    this._closed = false;
  }

  get isWebSocketConnected() {
    return Boolean(this._ws && this._wsOpen);
  }

  get transportMode() {
    if (this.isWebSocketConnected) return "ws";
    return "http";
  }

  _emitError(err) {
    try {
      this.onError(err);
    } catch {}
  }

  _clearReconnectTimer() {
    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }
  }

  _rejectAllPending(reason) {
    const err = reason instanceof Error ? reason : new Error(String(reason || "WebSocket closed"));
    for (const [id, entry] of this._pending.entries()) {
      this._pending.delete(id);
      clearTimeout(entry.timer);
      entry.reject(err);
    }
  }

  _scheduleReconnect() {
    if (this._closed || !this.useWebSocket || typeof this.WebSocketImpl !== "function") return;
    if (this._reconnectTimer) return;
    const base = Math.min(this.reconnectMaxMs, this.reconnectBaseMs * Math.pow(2, this._reconnectAttempt));
    this._reconnectAttempt += 1;
    const delay = this.jitter ? Math.round(base * (0.8 + Math.random() * 0.2)) : base;
    this._reconnectTimer = setTimeout(() => {
      this._reconnectTimer = null;
      if (this._closed) return;
      this.connect().catch((err) => {
        this._emitError(err);
        this._scheduleReconnect();
      });
    }, delay);
    if (this._reconnectTimer && typeof this._reconnectTimer.unref === "function") {
      this._reconnectTimer.unref();
    }
  }

  async connect() {
    if (this._closed) {
      throw new Error("ServerChannelBridge is closed");
    }
    if (!this.useWebSocket || typeof this.WebSocketImpl !== "function") {
      return { mode: "http" };
    }
    if (this._wsOpen) {
      return { mode: "ws" };
    }
    if (this._connectPromise) {
      return this._connectPromise;
    }

    this._clearReconnectTimer();
    const wsUrl = buildWsUrl(this.serverUrl, {
      token: this.token,
      workspace: this.workspace,
      workspaceKey: this.workspaceKey,
    });

    this._connectPromise = new Promise((resolve, reject) => {
      let settled = false;
      let ws;
      try {
        ws = new this.WebSocketImpl(wsUrl);
      } catch (err) {
        const rawMsg = err && err.message ? err.message : String(err);
        const safeMsg = this.token ? rawMsg.split(this.token).join("[REDACTED]") : rawMsg;
        reject(new Error(`Failed to open WebSocket: ${safeMsg}`));
        return;
      }
      this._ws = ws;

      const onOpen = () => {
        if (this._ws !== ws) return;
        this._wsOpen = true;
        this._reconnectAttempt = 0;
        if (!settled) {
          settled = true;
          resolve({ mode: "ws" });
        }
        // Re-subscribe all tracked session topics using web-remote-replayable profile.
        this._resubscribeAll().catch((err) => this._emitError(err));
      };

      const onMessage = (event) => {
        if (this._ws !== ws) return;
        const text = extractMessageText(event);
        if (!text) return;
        let msg;
        try {
          msg = JSON.parse(text);
        } catch {
          return;
        }
        this._handleWsMessage(msg);
      };

      const onError = (event) => {
        if (this._ws !== ws) return;
        const detail = event && event.error && event.error.message
          ? event.error.message
          : event && event.message
            ? event.message
            : "WebSocket connection error";
        const err = new Error(detail);
        if (!settled) {
          settled = true;
          reject(err);
        } else {
          this._emitError(err);
        }
      };

      const onClose = () => {
        if (this._ws !== ws) return;
        this._ws = null;
        this._wsOpen = false;
        this._rejectAllPending(new Error("WebSocket disconnected"));
        if (!settled) {
          settled = true;
          reject(new Error("WebSocket closed before opening"));
        }
        if (!this._closed) {
          this._scheduleReconnect();
        }
      };

      attachWsListener(ws, "open", onOpen);
      attachWsListener(ws, "message", onMessage);
      attachWsListener(ws, "error", onError);
      attachWsListener(ws, "close", onClose);
    }).finally(() => {
      this._connectPromise = null;
    });

    return this._connectPromise;
  }

  _handleWsMessage(msg) {
    if (!msg || typeof msg !== "object") return;
    if (msg.id !== undefined && msg.id !== null && this._pending.has(msg.id)) {
      const pending = this._pending.get(msg.id);
      this._pending.delete(msg.id);
      clearTimeout(pending.timer);
      if (msg.error) {
        const err = new Error(msg.error.message || "RPC error");
        err.code = (msg.error.data && msg.error.data.code) || msg.error.code || "RPC_ERROR";
        pending.reject(err);
      } else {
        pending.resolve(msg.result);
      }
      return;
    }

    if (msg.method === "v2/projection" && msg.params) {
      this._handleProjectionFrame(msg.params);
      return;
    }

    if (msg.method === "engine/status") {
      try {
        this.onStatus(msg.params);
      } catch (err) {
        this._emitError(err);
      }
    }
  }

  _sessionIdFromTopic(topic) {
    const sub = this._subscriptions.get(topic);
    if (sub) return sub.sessionId;
    if (typeof topic === "string" && topic.startsWith("conversation:")) {
      return topic.slice("conversation:".length);
    }
    return "";
  }

  _handleProjectionFrame(frame) {
    if (!frame || typeof frame !== "object" || typeof frame.topic !== "string") return;
    const topic = frame.topic.trim();
    if (!topic) return;

    const current = this.snapshots.get(topic) || null;
    const applied = applyProjectionFrame(current, frame);

    if (applied.status === "ignored_stale") {
      return;
    }

    if (applied.status === "need_resync") {
      this._triggerResync(topic);
      return;
    }

    if (applied.status === "applied" && applied.snapshot) {
      this.snapshots.set(topic, applied.snapshot);
      const sessionId = applied.snapshot.sessionId || this._sessionIdFromTopic(topic);
      this._dispatchSnapshotUpdates(sessionId, applied.snapshot, frame);
    }
  }

  _dispatchSnapshotUpdates(sessionId, snapshot, frame) {
    try {
      const maybePromise = this.onProjection(sessionId, snapshot, frame);
      if (maybePromise && typeof maybePromise.catch === "function") {
        maybePromise.catch((err) => this._emitError(err));
      }
    } catch (err) {
      this._emitError(err);
    }

    // Track pending interactions so each newly surfaced interaction fires once.
    const currentList = Array.isArray(snapshot.pendingInteractions)
      ? snapshot.pendingInteractions
      : [];
    const seen = this._notifiedInteractions.get(sessionId) || new Set();
    const activeIds = new Set();

    for (const inter of currentList) {
      if (!inter || typeof inter !== "object" || !inter.id) continue;
      const id = String(inter.id);
      activeIds.add(id);
      if (!seen.has(id)) {
        seen.add(id);
        try {
          const maybePromise = this.onInteraction(sessionId, inter, snapshot);
          if (maybePromise && typeof maybePromise.catch === "function") {
            maybePromise.catch((err) => this._emitError(err));
          }
        } catch (err) {
          this._emitError(err);
        }
      }
    }

    for (const prevId of Array.from(seen)) {
      if (!activeIds.has(prevId)) seen.delete(prevId);
    }
    this._notifiedInteractions.set(sessionId, seen);
  }

  _triggerResync(topic) {
    if (this._closed || this._resyncing.has(topic)) return;
    const sessionId = this._sessionIdFromTopic(topic);
    if (!sessionId) return;
    this._resyncing.add(topic);

    const doResync = this.isWebSocketConnected
      ? this._rpcWs("v2/subscribe", { topic, profile: SUBSCRIBE_PROFILE }).then((res) => {
          const sub = this._subscriptions.get(topic);
          if (sub && res && typeof res.subscriptionId === "string") {
            sub.subscriptionId = res.subscriptionId;
          }
        })
      : this.pollSnapshot(sessionId);

    Promise.resolve(doResync)
      .catch((err) => this._emitError(err))
      .finally(() => {
        this._resyncing.delete(topic);
      });
  }

  async _resubscribeAll() {
    const entries = Array.from(this._subscriptions.values());
    for (const sub of entries) {
      if (!this.isWebSocketConnected) break;
      const existing = this.snapshots.get(sub.topic);
      const params = { topic: sub.topic, profile: SUBSCRIBE_PROFILE };
      if (existing && Number.isInteger(existing.seq) && Number.isInteger(existing.logEpoch)) {
        params.baseSeq = existing.seq;
        params.baseLogEpoch = existing.logEpoch;
      }
      try {
        const res = await this._rpcWs("v2/subscribe", params);
        if (res && typeof res.subscriptionId === "string") {
          sub.subscriptionId = res.subscriptionId;
        }
      } catch (err) {
        this._emitError(err);
      }
    }
  }

  _rpcWs(method, params) {
    if (!this.isWebSocketConnected) {
      return Promise.reject(new Error("WebSocket is not connected"));
    }
    const id = this._nextId++;
    const payload = {
      jsonrpc: "2.0",
      id,
      method,
      params: params === undefined ? {} : params,
    };
    if (this.workspace) payload.workspace = this.workspace;
    if (this.workspaceKey) payload.workspaceKey = this.workspaceKey;

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this._pending.delete(id)) {
          reject(new Error(`RPC timeout for ${method}`));
        }
      }, this.rpcTimeoutMs);
      if (timer && typeof timer.unref === "function") timer.unref();

      this._pending.set(id, { resolve, reject, timer });
      try {
        this._ws.send(JSON.stringify(payload));
      } catch (err) {
        this._pending.delete(id);
        clearTimeout(timer);
        reject(err);
      }
    });
  }

  async _rpcHttp(method, params) {
    if (typeof this.fetchImpl !== "function") {
      throw new Error("fetch implementation is unavailable");
    }
    const headers = { "Content-Type": "application/json" };
    if (this.token) {
      headers.Authorization = `Bearer ${this.token}`;
    }
    const body = { method, params: params === undefined ? {} : params };
    if (this.workspace) body.workspace = this.workspace;
    if (this.workspaceKey) body.workspaceKey = this.workspaceKey;

    const res = await this.fetchImpl(`${this.serverUrl}/api/rpc`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    });

    let data;
    try {
      data = await res.json();
    } catch {
      throw new Error(`Invalid JSON response from server (HTTP ${res.status})`);
    }
    if (!res.ok) {
      const msg = data && data.error && data.error.message ? data.error.message : `HTTP ${res.status}`;
      const err = new Error(`Server RPC failed: ${msg}`);
      err.status = res.status;
      err.code = data && data.error && data.error.code ? data.error.code : "HTTP_ERROR";
      throw err;
    }
    if (!data || data.ok !== true) {
      const msg = data && data.error && data.error.message ? data.error.message : "Unknown RPC error";
      const err = new Error(msg);
      err.code = data && data.error && data.error.code ? data.error.code : "RPC_ERROR";
      throw err;
    }
    return data.result;
  }

  async rpc(method, params) {
    if (this.isWebSocketConnected) {
      return this._rpcWs(method, params);
    }
    return this._rpcHttp(method, params);
  }

  async subscribeSession(sessionId) {
    const topic = TOPICS.conversationTopic(sessionId);
    const sid = topic.slice("conversation:".length);
    let sub = this._subscriptions.get(topic);
    if (!sub) {
      sub = { sessionId: sid, topic, subscriptionId: null };
      this._subscriptions.set(topic, sub);
    }

    if (this.isWebSocketConnected) {
      const existing = this.snapshots.get(topic);
      const params = { topic, profile: SUBSCRIBE_PROFILE };
      if (existing && Number.isInteger(existing.seq) && Number.isInteger(existing.logEpoch)) {
        params.baseSeq = existing.seq;
        params.baseLogEpoch = existing.logEpoch;
      }
      const res = await this._rpcWs("v2/subscribe", params);
      if (res && typeof res.subscriptionId === "string") {
        sub.subscriptionId = res.subscriptionId;
      }
      return res;
    }

    // HTTP fallback: fetch current snapshot so state stays usable without WS.
    return this.pollSnapshot(sid);
  }

  async unsubscribeSession(sessionId) {
    const topic = TOPICS.conversationTopic(sessionId);
    const sub = this._subscriptions.get(topic);
    this._subscriptions.delete(topic);
    if (!sub) return { ok: true, removed: 0 };
    if (this.isWebSocketConnected) {
      const params = sub.subscriptionId ? { topic, subscriptionId: sub.subscriptionId } : { topic };
      return this._rpcWs("v2/unsubscribe", params);
    }
    return { ok: true, removed: 1 };
  }

  async pollSnapshot(sessionId) {
    const topic = TOPICS.conversationTopic(sessionId);
    const res = await this.rpc("v2/snapshot", { topic });
    if (!res || typeof res !== "object") return null;
    if (res.type === "snapshot" || res.type === "delta") {
      this._handleProjectionFrame(res);
      return this.snapshots.get(topic) || null;
    }
    // Raw snapshot object returned by v2/snapshot RPC.
    const logEpoch = Number.isInteger(res.logEpoch) ? res.logEpoch : 0;
    const seq = Number.isInteger(res.seq) ? res.seq : 0;
    const revision = Number.isInteger(res.revision) ? res.revision : 0;
    this._handleProjectionFrame({
      type: "snapshot",
      topic,
      logEpoch,
      seq,
      revision,
      snapshot: res,
    });
    return this.snapshots.get(topic) || null;
  }

  getCachedSnapshot(sessionId) {
    if (!sessionId) return null;
    try {
      return this.snapshots.get(TOPICS.conversationTopic(sessionId)) || null;
    } catch {
      return null;
    }
  }

  findSessionByInteractionId(interactionId) {
    if (!interactionId) return null;
    const target = String(interactionId);
    for (const [topic, snap] of this.snapshots.entries()) {
      if (!snap || !Array.isArray(snap.pendingInteractions)) continue;
      if (snap.pendingInteractions.some((x) => x && String(x.id) === target)) {
        return snap.sessionId || this._sessionIdFromTopic(topic);
      }
    }
    return null;
  }

  async sendCommand(type, sessionId, payload = {}) {
    const env = createCommandEnvelope({
      clientId: this.clientId,
      sessionId,
      type,
      payload,
    });
    return this.rpc("v2/command", env);
  }

  async createSession(options = {}) {
    const payload = {};
    if (options.title !== undefined) payload.title = String(options.title);
    if (options.mode !== undefined) {
      const m = normalizeMode(options.mode);
      if (!m) throw new Error(`Invalid mode: ${options.mode}`);
      payload.mode = m;
    }
    if (options.effort !== undefined) payload.effort = options.effort;
    if (options.model !== undefined) payload.model = options.model;
    if (options.providerId !== undefined) payload.providerId = options.providerId;
    const ack = await this.sendCommand(COMMAND_TYPES.CREATE_SESSION, "", payload);
    const sessionId =
      (ack && typeof ack.sessionId === "string" && ack.sessionId) ||
      (ack && ack.data && ack.data.session && ack.data.session.id) ||
      "";
    return { ack, sessionId };
  }

  async listSessions() {
    const res = await this.rpc("session/list", {});
    if (Array.isArray(res)) return res;
    if (res && Array.isArray(res.sessions)) return res.sessions;
    return [];
  }

  async sendText(sessionId, text, options = {}) {
    const payload = { text: String(text) };
    if (options.mode) {
      const m = normalizeMode(options.mode);
      if (m) payload.mode = m;
    }
    if (options.effort) payload.effort = options.effort;
    return this.sendCommand(COMMAND_TYPES.SEND_TEXT, sessionId, payload);
  }

  async stop(sessionId) {
    return this.sendCommand(COMMAND_TYPES.STOP, sessionId, {});
  }

  async switchMode(sessionId, mode) {
    const normalized = normalizeMode(mode);
    if (!normalized) {
      throw new Error(`Invalid mode: ${String(mode)} (expected plan|ask|auto|full)`);
    }
    return this.sendCommand(COMMAND_TYPES.SWITCH_MODE, sessionId, { mode: normalized });
  }

  async setGoal(sessionId, goal) {
    return this.sendCommand(COMMAND_TYPES.SET_GOAL, sessionId, { goal });
  }

  async resolveInteraction(sessionId, payload) {
    return this.sendCommand(COMMAND_TYPES.RESOLVE_INTERACTION, sessionId, payload);
  }

  disconnect() {
    this._clearReconnectTimer();
    this._wsOpen = false;
    const ws = this._ws;
    this._ws = null;
    if (ws) {
      try {
        ws.close();
      } catch {}
    }
    this._rejectAllPending(new Error("Bridge disconnected"));
  }

  close() {
    this._closed = true;
    this.disconnect();
    this._resyncing.clear();
  }
}

module.exports = {
  SUBSCRIBE_PROFILE,
  normalizeServerUrl,
  buildWsUrl,
  ServerChannelBridge,
};
