"use strict";

const crypto = require("node:crypto");
const {
  TOPICS,
  createCommandEnvelope,
  validateCommandEnvelope,
  validateSubscribeParams,
  createSnapshotFrame,
  applyProjectionFrame,
} = require("./shared-ref");

const DEFAULT_PROFILE = "desktop-continuous";
const DEFAULT_RESYNC_DEBOUNCE_MS = 50;

function generateClientId() {
  if (typeof crypto.randomUUID === "function") {
    return `host_${crypto.randomUUID()}`;
  }
  return `host_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

function isNonNegativeInt(value) {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function normalizeSubscribeInput(topicOrParams, defaultProfile) {
  if (typeof topicOrParams === "string") {
    return { topic: topicOrParams.trim(), profile: defaultProfile, forceSnapshot: false };
  }
  if (!topicOrParams || typeof topicOrParams !== "object") {
    throw new TypeError("subscribe requires a topic string or subscribe params object");
  }
  const topic =
    typeof topicOrParams.topic === "string" && topicOrParams.topic.trim()
      ? topicOrParams.topic.trim()
      : typeof topicOrParams.sessionId === "string" && topicOrParams.sessionId.trim()
        ? TOPICS.conversationTopic(topicOrParams.sessionId)
        : "";
  if (!topic) {
    throw new TypeError("subscribe requires a non-empty topic or sessionId");
  }
  const raw = {
    topic,
    profile: topicOrParams.profile === undefined ? defaultProfile : topicOrParams.profile,
  };
  if (topicOrParams.baseSeq !== undefined && topicOrParams.baseSeq !== null) {
    raw.baseSeq = topicOrParams.baseSeq;
  }
  if (topicOrParams.baseLogEpoch !== undefined && topicOrParams.baseLogEpoch !== null) {
    raw.baseLogEpoch = topicOrParams.baseLogEpoch;
  }
  const validated = validateSubscribeParams(raw);
  if (!validated.ok) {
    throw new TypeError(validated.error);
  }
  return {
    ...validated.value,
    forceSnapshot: Boolean(topicOrParams.forceSnapshot),
  };
}

/**
 * Consumer-side projection state layer for a single workspace runtime handle.
 * - Strictly validates incoming `v2/projection` frames via `@openzcode/shared` `applyProjectionFrame`.
 * - Silently drops `ignored_stale` frames.
 * - Debounces/deduplicates automatic snapshot resubscribe on `need_resync` (seq gap / logEpoch jump).
 * - Automatically resyncs all active subscriptions after runtime reconnect.
 * - Populates `clientId` and `commandId` on outgoing commands and preserves `commandId` across retries.
 */
class SessionDataLayer {
  constructor({
    handle,
    clientId,
    defaultProfile = DEFAULT_PROFILE,
    resyncDebounceMs = DEFAULT_RESYNC_DEBOUNCE_MS,
    onError,
  } = {}) {
    if (!handle || typeof handle.subscribe !== "function") {
      throw new TypeError("SessionDataLayer requires a RuntimeHandle");
    }

    this.handle = handle;
    this.clientId = typeof clientId === "string" && clientId.trim() ? clientId.trim() : generateClientId();
    this.defaultProfile = defaultProfile;
    this.resyncDebounceMs = resyncDebounceMs;
    this._onError = typeof onError === "function" ? onError : null;

    this._topics = new Map();
    this._globalListeners = new Set();
    this._disposed = false;

    this._offNotification =
      typeof handle.onNotification === "function"
        ? handle.onNotification((method, params) => {
            if (method === "v2/projection") {
              this._handleProjectionFrame(params);
            }
          })
        : null;

    this._offReconnect =
      typeof handle.onReconnect === "function"
        ? handle.onReconnect(() => {
            this._handleReconnect();
          })
        : null;
  }

  _emitError(err, meta) {
    if (this._onError) {
      try {
        this._onError(err, meta);
      } catch {
        // Ignore error callback failures.
      }
    }
  }

  _getOrCreateTopicState(topic, profile) {
    let state = this._topics.get(topic);
    if (!state) {
      state = {
        topic,
        profile: profile || this.defaultProfile,
        subscriptionId: null,
        snapshot: null,
        active: false,
        listeners: new Set(),
        resyncTimer: null,
        resyncInFlight: null,
        resyncQueued: false,
      };
      this._topics.set(topic, state);
    } else if (profile) {
      state.profile = profile;
    }
    return state;
  }

  _notifyListeners(state, event) {
    if (state && state.listeners.size > 0) {
      for (const listener of Array.from(state.listeners)) {
        try {
          listener(event);
        } catch (err) {
          this._emitError(err, { stage: "projection_listener", topic: event.topic });
        }
      }
    }
    if (this._globalListeners.size > 0) {
      for (const listener of Array.from(this._globalListeners)) {
        try {
          listener(event);
        } catch (err) {
          this._emitError(err, { stage: "global_projection_listener", topic: event.topic });
        }
      }
    }
  }

  _applySubscribeResponse(topic, res) {
    if (!res || typeof res !== "object") return;
    if (typeof res.subscriptionId === "string" && res.subscriptionId.trim()) {
      const state = this._topics.get(topic);
      if (state) state.subscriptionId = res.subscriptionId.trim();
    }
    if (res.type === "snapshot" || res.type === "delta") {
      this._handleProjectionFrame(res);
      return;
    }
    if (res.frame && typeof res.frame === "object") {
      this._handleProjectionFrame(res.frame);
      return;
    }
    if (Array.isArray(res.frames)) {
      for (const frame of res.frames) {
        this._handleProjectionFrame(frame);
      }
      return;
    }
    if (res.snapshot && typeof res.snapshot === "object") {
      const logEpoch = isNonNegativeInt(res.logEpoch) ? res.logEpoch : res.snapshot.logEpoch;
      const seq = isNonNegativeInt(res.seq) ? res.seq : res.snapshot.seq;
      const revision = isNonNegativeInt(res.revision) ? res.revision : res.snapshot.revision;
      if (isNonNegativeInt(logEpoch) && isNonNegativeInt(seq) && isNonNegativeInt(revision)) {
        const frame = createSnapshotFrame({
          topic: typeof res.topic === "string" && res.topic.trim() ? res.topic.trim() : topic,
          logEpoch,
          seq,
          revision,
          snapshot: res.snapshot,
          ...(res.sourceCommandId !== undefined ? { sourceCommandId: res.sourceCommandId } : {}),
        });
        this._handleProjectionFrame(frame);
      }
    }
  }

  _handleProjectionFrame(frame) {
    if (this._disposed || !frame || typeof frame !== "object") return;
    const topic = typeof frame.topic === "string" ? frame.topic.trim() : "";
    if (!topic) return;

    const state = this._topics.get(topic);
    if (!state || (!state.active && state.listeners.size === 0 && this._globalListeners.size === 0)) {
      if (this._globalListeners.size === 0) return;
    }
    const targetState = state || this._getOrCreateTopicState(topic, this.defaultProfile);

    const result = applyProjectionFrame(targetState.snapshot, frame);
    if (result.status === "ignored_stale") {
      return;
    }
    if (result.status === "applied") {
      targetState.snapshot = result.snapshot;
      this._notifyListeners(targetState, {
        status: "applied",
        topic,
        frame,
        snapshot: result.snapshot,
      });
      return;
    }
    if (result.status === "need_resync") {
      this._notifyListeners(targetState, {
        status: "need_resync",
        topic,
        frame,
        snapshot: targetState.snapshot,
      });
      if (targetState.active) {
        this._scheduleResync(targetState);
      }
    }
  }

  _scheduleResync(state) {
    if (this._disposed || !state.active) return;
    if (state.resyncInFlight) {
      state.resyncQueued = true;
      return;
    }
    if (state.resyncTimer !== null) {
      return;
    }
    const delay = Math.max(0, Number(this.resyncDebounceMs) || 0);
    state.resyncTimer = setTimeout(() => {
      state.resyncTimer = null;
      if (this._disposed || !state.active) return;
      this._runResync(state);
    }, delay);
  }

  _runResync(state, { isReconnect = false } = {}) {
    if (this._disposed || !state.active) return Promise.resolve();
    if (state.resyncInFlight) {
      state.resyncQueued = true;
      return state.resyncInFlight;
    }

    const prevSubId = state.subscriptionId;
    // Omit baseSeq / baseLogEpoch to request a full snapshot for guaranteed convergence.
    const params = {
      topic: state.topic,
      profile: state.profile || this.defaultProfile,
    };

    const promise = Promise.resolve()
      .then(() => this.handle.subscribe(params))
      .then((res) => {
        if (!this._disposed && state.active) {
          this._applySubscribeResponse(state.topic, res);
          const nextSubId = state.subscriptionId;
          if (
            !isReconnect &&
            prevSubId &&
            nextSubId &&
            nextSubId !== prevSubId &&
            this.handle &&
            this.handle.isReady &&
            typeof this.handle.unsubscribe === "function"
          ) {
            Promise.resolve(
              this.handle.unsubscribe({ topic: state.topic, subscriptionId: prevSubId })
            ).catch(() => {});
          }
        }
      })
      .catch((err) => {
        this._emitError(err, { stage: "resync", topic: state.topic });
        if (!this._disposed && state.active) {
          this._notifyListeners(state, {
            status: "resync_error",
            topic: state.topic,
            error: err,
            snapshot: state.snapshot,
          });
        }
      })
      .finally(() => {
        state.resyncInFlight = null;
        if (state.resyncQueued && state.active && !this._disposed) {
          state.resyncQueued = false;
          this._scheduleResync(state);
        }
      });

    state.resyncInFlight = promise;
    return promise;
  }

  _handleReconnect() {
    if (this._disposed) return;
    for (const state of this._topics.values()) {
      if (!state.active) continue;
      if (state.resyncTimer !== null) {
        clearTimeout(state.resyncTimer);
        state.resyncTimer = null;
      }
      this._runResync(state, { isReconnect: true });
    }
  }

  /**
   * Subscribe to a projection topic (e.g. `TOPICS.conversationTopic(sessionId)` or `{ sessionId }`).
   */
  async subscribe(topicOrParams, listener) {
    if (this._disposed) {
      throw new Error("SessionDataLayer has been disposed");
    }
    const { topic, profile, baseSeq, baseLogEpoch, forceSnapshot } = normalizeSubscribeInput(
      topicOrParams,
      this.defaultProfile
    );
    const state = this._getOrCreateTopicState(topic, profile);
    state.active = true;
    if (typeof listener === "function") {
      state.listeners.add(listener);
    }

    const params = { topic, profile };
    if (!forceSnapshot) {
      if (baseSeq !== undefined) params.baseSeq = baseSeq;
      else if (state.snapshot && isNonNegativeInt(state.snapshot.seq)) params.baseSeq = state.snapshot.seq;

      if (baseLogEpoch !== undefined) params.baseLogEpoch = baseLogEpoch;
      else if (state.snapshot && isNonNegativeInt(state.snapshot.logEpoch)) {
        params.baseLogEpoch = state.snapshot.logEpoch;
      }
    }

    const result = await this.handle.subscribe(params);
    if (!this._disposed) {
      this._applySubscribeResponse(topic, result);
    }
    return {
      topic,
      snapshot: state.snapshot,
      result,
    };
  }

  /**
   * Register a projection listener for a specific topic (or `"*"` for all topics).
   * Returns an unsubscribe function.
   */
  onProjection(topic, listener) {
    if (typeof topic !== "string" || !topic.trim()) {
      throw new TypeError("onProjection requires a non-empty topic string");
    }
    if (typeof listener !== "function") {
      throw new TypeError("onProjection requires a listener function");
    }
    const normalizedTopic = topic.trim();
    if (normalizedTopic === "*") {
      this._globalListeners.add(listener);
      return () => {
        this._globalListeners.delete(listener);
      };
    }
    const state = this._getOrCreateTopicState(normalizedTopic, this.defaultProfile);
    state.listeners.add(listener);
    return () => {
      const current = this._topics.get(normalizedTopic);
      if (!current) return;
      current.listeners.delete(listener);
      if (!current.active && current.listeners.size === 0) {
        if (current.resyncTimer !== null) clearTimeout(current.resyncTimer);
        this._topics.delete(normalizedTopic);
      }
    };
  }

  /**
   * Build, validate, and send a v2 command envelope via the runtime handle.
   * Automatically fills `clientId` and `commandId`, and reuses `commandId` when retrying.
   */
  async sendCommand(command, opts = {}) {
    if (this._disposed) {
      throw new Error("SessionDataLayer has been disposed");
    }
    if (!command || typeof command !== "object") {
      throw new TypeError("sendCommand requires a command object");
    }
    const envelope = createCommandEnvelope({
      ...command,
      clientId:
        typeof command.clientId === "string" && command.clientId.trim()
          ? command.clientId
          : this.clientId,
      commandId: command.commandId !== undefined ? command.commandId : opts.commandId,
    });
    const validation = validateCommandEnvelope(envelope);
    if (!validation.ok) {
      throw new TypeError(validation.error);
    }

    const retries =
      typeof opts.retries === "number" && Number.isInteger(opts.retries) && opts.retries > 0
        ? opts.retries
        : 0;
    const retryDelayMs =
      typeof opts.retryDelayMs === "number" && opts.retryDelayMs >= 0 ? opts.retryDelayMs : 0;

    let lastErr;
    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        return await this.handle.sendCommand(validation.value, opts);
      } catch (err) {
        lastErr = err;
        if (attempt >= retries || this._disposed) break;
        if (retryDelayMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
        }
      }
    }
    throw lastErr;
  }

  /**
   * Get the latest cached projection snapshot for a sessionId or topic string.
   */
  getSnapshot(sessionIdOrTopic) {
    if (typeof sessionIdOrTopic !== "string" || !sessionIdOrTopic.trim()) {
      return null;
    }
    const key = sessionIdOrTopic.trim();
    const direct = this._topics.get(key);
    if (direct) return direct.snapshot;
    if (!key.includes(":")) {
      const conv = this._topics.get(TOPICS.conversationTopic(key));
      if (conv) return conv.snapshot;
    }
    return null;
  }

  /**
   * Unsubscribe from a topic and clear its pending resync timer.
   */
  async unsubscribe(topic) {
    if (typeof topic !== "string" || !topic.trim()) return;
    const normalizedTopic = topic.trim();
    const state = this._topics.get(normalizedTopic);
    if (!state) return;

    state.active = false;
    state.resyncQueued = false;
    if (state.resyncTimer !== null) {
      clearTimeout(state.resyncTimer);
      state.resyncTimer = null;
    }
    if (state.listeners.size === 0) {
      this._topics.delete(normalizedTopic);
    }

    const subscriptionId = state.subscriptionId;
    state.subscriptionId = null;
    if (this.handle && this.handle.isReady && typeof this.handle.unsubscribe === "function") {
      const payload = subscriptionId
        ? { topic: normalizedTopic, subscriptionId }
        : { topic: normalizedTopic };
      await this.handle.unsubscribe(payload);
    }
  }

  /**
   * Dispose listeners and clear all timers and cached topic state.
   */
  dispose() {
    if (this._disposed) return;
    this._disposed = true;
    if (typeof this._offNotification === "function") {
      this._offNotification();
      this._offNotification = null;
    }
    if (typeof this._offReconnect === "function") {
      this._offReconnect();
      this._offReconnect = null;
    }
    for (const state of this._topics.values()) {
      state.active = false;
      state.resyncQueued = false;
      if (state.resyncTimer !== null) {
        clearTimeout(state.resyncTimer);
        state.resyncTimer = null;
      }
      state.listeners.clear();
    }
    this._topics.clear();
    this._globalListeners.clear();
  }
}

module.exports = {
  SessionDataLayer,
  DEFAULT_PROFILE,
  DEFAULT_RESYNC_DEBOUNCE_MS,
};
