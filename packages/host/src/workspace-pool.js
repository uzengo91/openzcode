"use strict";

const {
  createLocalScope,
  normalizeWorkspacePath,
  workspaceKey: computeWorkspaceKey,
} = require("./shared-ref");
const { RuntimeHandle } = require("./runtime-handle");
const { SessionDataLayer } = require("./session-layer");

const DEFAULT_KEEP_WARM_MS = 30_000;

function normalizeScope(scope) {
  if (typeof scope === "string") {
    const normalized = createLocalScope(scope);
    if (!normalized.workspacePath) {
      throw new TypeError("Workspace scope requires a non-empty workspacePath");
    }
    return normalized;
  }
  if (!scope || typeof scope !== "object") {
    throw new TypeError("Workspace scope must be a path string or WorkspaceScope object");
  }
  const normalized = {
    ...scope,
    kind: typeof scope.kind === "string" && scope.kind.trim() ? scope.kind.trim() : "local",
    workspacePath: normalizeWorkspacePath(scope.workspacePath),
  };
  if (typeof normalized.workspaceIdentity === "string") {
    const trimmed = normalized.workspaceIdentity.trim();
    if (trimmed) normalized.workspaceIdentity = trimmed;
    else delete normalized.workspaceIdentity;
  }
  if (!computeWorkspaceKey(normalized)) {
    throw new TypeError("Workspace scope requires a non-empty workspacePath or workspaceIdentity");
  }
  return normalized;
}

/**
 * Multi-workspace process pool keyed by `@openzcode/shared` `workspaceKey(scope)`.
 * - Switching workspaces never kills active runtimes.
 * - Reference-counted `acquire(scope)` / `release()`.
 * - Keeps idle workspaces warm for `keepWarmMs` (default 30s) before graceful shutdown.
 * - Supports custom `createHandle` / `createSessionLayer` factories for testing and remote transports (SSH/WSL).
 */
class WorkspaceProcessPool {
  constructor(options = {}) {
    this.keepWarmMs =
      options.keepWarmMs !== undefined ? options.keepWarmMs : DEFAULT_KEEP_WARM_MS;
    this._handleOptions = options.handleOptions || {};
    this._sessionLayerOptions = options.sessionLayerOptions || {};
    this._onEvent = typeof options.onEvent === "function" ? options.onEvent : null;
    this._onStatus = typeof options.onStatus === "function" ? options.onStatus : null;

    this._createHandle =
      typeof options.createHandle === "function"
        ? options.createHandle
        : (scope, ctx) =>
            new RuntimeHandle({
              ...this._handleOptions,
              scope,
              onEvent: (method, params) => {
                if (this._handleOptions.onEvent) this._handleOptions.onEvent(method, params);
                if (this._onEvent) this._onEvent(ctx.workspaceKey, method, params);
              },
              onStatus: (status) => {
                if (this._handleOptions.onStatus) this._handleOptions.onStatus(status);
                if (this._onStatus) this._onStatus(ctx.workspaceKey, status);
              },
            });

    this._createSessionLayer =
      typeof options.createSessionLayer === "function"
        ? options.createSessionLayer
        : (handle) =>
            new SessionDataLayer({
              ...this._sessionLayerOptions,
              handle,
            });

    this._entries = new Map();
    this._shuttingDown = false;
  }

  _clearKeepWarm(entry) {
    if (entry.keepWarmTimer !== null) {
      clearTimeout(entry.keepWarmTimer);
      entry.keepWarmTimer = null;
    }
  }

  _closeEntry(entry) {
    if (entry.closePromise) {
      return entry.closePromise;
    }
    entry.closing = true;
    this._clearKeepWarm(entry);
    if (this._entries.get(entry.workspaceKey) === entry) {
      this._entries.delete(entry.workspaceKey);
    }

    entry.closePromise = (async () => {
      try {
        if (entry.sessionLayer && typeof entry.sessionLayer.dispose === "function") {
          entry.sessionLayer.dispose();
        }
      } catch {
        // Continue shutting down handle even if sessionLayer dispose fails.
      }
      try {
        if (entry.handle && typeof entry.handle.shutdown === "function") {
          await entry.handle.shutdown();
        } else if (entry.handle && typeof entry.handle.stop === "function") {
          await entry.handle.stop();
        }
      } catch {
        // Swallow shutdown errors so pool teardown always settles.
      }
    })();

    return entry.closePromise;
  }

  /**
   * Acquire a reference-counted lease for `scope`.
   * Concurrent acquires for the same workspace key share a single spawn/start.
   */
  async acquire(scope) {
    const normalizedScope = normalizeScope(scope);
    const key = computeWorkspaceKey(normalizedScope);

    let entry;
    while (true) {
      const existing = this._entries.get(key);
      if (!existing) break;
      if (existing.closing) {
        await existing.closePromise;
        continue;
      }
      entry = existing;
      break;
    }

    if (!entry) {
      const handle = this._createHandle(normalizedScope, { workspaceKey: key });
      const sessionLayer = this._createSessionLayer(handle, {
        workspaceKey: key,
        scope: normalizedScope,
      });
      entry = {
        workspaceKey: key,
        scope: normalizedScope,
        handle,
        sessionLayer,
        refCount: 0,
        keepWarmTimer: null,
        startPromise: null,
        closing: false,
        closePromise: null,
        lastUsedAt: Date.now(),
      };
      // Register synchronously before any await so concurrent acquires coalesce.
      this._entries.set(key, entry);
      try {
        entry.startPromise = Promise.resolve(handle.start());
      } catch (err) {
        entry.startPromise = Promise.reject(err);
      }
    }

    this._clearKeepWarm(entry);
    entry.refCount += 1;
    entry.lastUsedAt = Date.now();

    try {
      await entry.startPromise;
    } catch (err) {
      entry.refCount = Math.max(0, entry.refCount - 1);
      if (entry.refCount === 0 && !entry.closing) {
        await this._closeEntry(entry);
      }
      throw err;
    }

    if (entry.closing) {
      // Closed while waiting to start; retry once for a clean handle if not shutting down.
      if (!this._shuttingDown) {
        return this.acquire(normalizedScope);
      }
      throw new Error(`Workspace runtime closed while acquiring: ${key}`);
    }

    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      if (entry.closing || this._entries.get(key) !== entry) {
        return;
      }
      entry.refCount = Math.max(0, entry.refCount - 1);
      entry.lastUsedAt = Date.now();
      if (entry.refCount === 0) {
        if (this._shuttingDown || this.keepWarmMs <= 0) {
          this._closeEntry(entry);
        } else {
          this._clearKeepWarm(entry);
          entry.keepWarmTimer = setTimeout(() => {
            entry.keepWarmTimer = null;
            if (entry.refCount === 0 && !entry.closing && this._entries.get(key) === entry) {
              this._closeEntry(entry);
            }
          }, this.keepWarmMs);
          if (typeof entry.keepWarmTimer.unref === "function") {
            entry.keepWarmTimer.unref();
          }
        }
      }
    };

    return {
      workspaceKey: key,
      scope: entry.scope,
      handle: entry.handle,
      sessionLayer: entry.sessionLayer,
      release,
    };
  }

  has(scope) {
    const key = computeWorkspaceKey(scope);
    return Boolean(key && this._entries.has(key));
  }

  get(scope) {
    const key = computeWorkspaceKey(scope);
    if (!key) return undefined;
    const entry = this._entries.get(key);
    if (!entry) return undefined;
    return {
      workspaceKey: entry.workspaceKey,
      scope: entry.scope,
      handle: entry.handle,
      sessionLayer: entry.sessionLayer,
      refCount: entry.refCount,
      keepingWarm: entry.keepWarmTimer !== null,
      lastUsedAt: entry.lastUsedAt,
    };
  }

  listWorkspaces() {
    const out = [];
    for (const entry of this._entries.values()) {
      out.push({
        workspaceKey: entry.workspaceKey,
        scope: entry.scope,
        refCount: entry.refCount,
        ready: Boolean(entry.handle && entry.handle.isReady),
        keepingWarm: entry.keepWarmTimer !== null,
        lastUsedAt: entry.lastUsedAt,
      });
    }
    return out;
  }

  async closeWorkspace(scope) {
    const key = computeWorkspaceKey(scope);
    if (!key) return false;
    const entry = this._entries.get(key);
    if (!entry) return false;
    await this._closeEntry(entry);
    return true;
  }

  async shutdownAll() {
    this._shuttingDown = true;
    try {
      const entries = Array.from(this._entries.values());
      await Promise.allSettled(entries.map((entry) => this._closeEntry(entry)));
    } finally {
      this._shuttingDown = false;
    }
  }
}

module.exports = {
  WorkspaceProcessPool,
  DEFAULT_KEEP_WARM_MS,
};
