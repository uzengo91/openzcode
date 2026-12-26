// Thin desktop host adapter built on @openzcode/host and @openzcode/shared v2.0.
// Manages workspace-scoped CLI app-server processes via WorkspaceProcessPool
// (reference-counted keep-warm leases so switching directories does not kill
// the previous engine), dispatches platform/v2/legacy RPCs, and forwards
// runtime notifications to the Electron main process.
"use strict";

function loadHost() {
  try {
    return require("@openzcode/host");
  } catch (err) {
    if (err && err.code === "MODULE_NOT_FOUND") {
      return require("../../host");
    }
    throw err;
  }
}

function loadShared() {
  try {
    return require("@openzcode/shared");
  } catch (err) {
    if (err && err.code === "MODULE_NOT_FOUND") {
      return require("../../shared");
    }
    throw err;
  }
}

const { WorkspaceProcessPool, TerminalManager, createPlatformService } = loadHost();
const {
  UNIFIED_PROTOCOL_VERSION,
  ENGINE_EXTENSION_METHOD_SET,
  APP_CONTROL_METHOD_SET,
  TOPICS,
  createLocalScope,
  workspaceKey: computeWorkspaceKey,
  normalizeMode,
  normalizeEffort,
  isLocalPlatformMethod,
  isRemoteControlMethod,
  isChannelsControlMethod,
} = loadShared();

const FORWARDED_NOTIFICATIONS = Object.freeze([
  "v2/projection",
  "session/event",
  "mcp/status",
  "automation/status",
  "checkpoint/rewound",
  "terminal/data",
  "terminal/exit",
  "engine/log",
]);
const FORWARDED_NOTIFICATION_SET = new Set(FORWARDED_NOTIFICATIONS);

const DEFAULT_RPC_TIMEOUT_MS = 120_000;

class AgentProcessManager {
  constructor({ onEvent, onStatus, onProjection, poolOptions, terminalManager } = {}) {
    this.onEvent = typeof onEvent === "function" ? onEvent : () => {};
    this.onStatus = typeof onStatus === "function" ? onStatus : () => {};
    this.onProjection = typeof onProjection === "function" ? onProjection : null;

    this.protocolVersion = UNIFIED_PROTOCOL_VERSION;
    this.workspace = null;
    this.workspaceKey = "";
    this.ready = false;
    this.stopping = false;
    this.currentLease = null;
    this.platformService = null;
    this._switchSeq = 0;
    this._shutdownPromise = null;
    this._terminalWorkspaceKeys = new Map();

    this.terminalManager =
      terminalManager && typeof terminalManager === "object"
        ? terminalManager
        : new TerminalManager();
    this._offTerminalData = this.terminalManager.onData((ev) => {
      this._handleTerminalEvent("terminal/data", ev);
    });
    this._offTerminalExit = this.terminalManager.onExit((ev) => {
      this._handleTerminalEvent("terminal/exit", ev);
    });

    const opts = poolOptions && typeof poolOptions === "object" ? poolOptions : {};
    const {
      handleOptions = {},
      onEvent: poolOnEvent,
      onStatus: poolOnStatus,
      ...restPoolOptions
    } = opts;

    const mergedHandleOptions = {
      requestTimeoutMs: DEFAULT_RPC_TIMEOUT_MS,
      ...handleOptions,
      forwardStderrAsEngineLog:
        handleOptions.forwardStderrAsEngineLog !== undefined
          ? handleOptions.forwardStderrAsEngineLog
          : true,
      onStderr:
        typeof handleOptions.onStderr === "function"
          ? handleOptions.onStderr
          : (text) => console.error(`[openzcode-cli] ${text}`),
    };

    this.pool = new WorkspaceProcessPool({
      ...restPoolOptions,
      handleOptions: mergedHandleOptions,
      onEvent: (wsKey, method, params) => {
        if (typeof poolOnEvent === "function") poolOnEvent(wsKey, method, params);
        this._handlePoolEvent(wsKey, method, params);
      },
      onStatus: (wsKey, status) => {
        if (typeof poolOnStatus === "function") poolOnStatus(wsKey, status);
        this._handlePoolStatus(wsKey, status);
      },
    });
  }

  get proc() {
    return this.currentLease?.handle?.proc || null;
  }

  get rpc() {
    return this.currentLease?.handle?.rpc || null;
  }

  _handlePoolEvent(wsKey, method, params) {
    if (!FORWARDED_NOTIFICATION_SET.has(method)) return;
    if (!this.workspaceKey || wsKey !== this.workspaceKey) return;
    if (method === "v2/projection" && this.onProjection) {
      this.onProjection(params);
    }
    this.onEvent(method, params);
  }

  _handleTerminalEvent(method, ev) {
    const id = ev && typeof ev.terminalId === "string" ? ev.terminalId : "";
    let wsKey = id ? this._terminalWorkspaceKeys.get(id) : "";
    if (!wsKey && id && method === "terminal/data") {
      const info = typeof this.terminalManager.get === "function" ? this.terminalManager.get(id) : null;
      if (info && info.workspacePath) {
        wsKey = computeWorkspaceKey(createLocalScope(info.workspacePath));
        if (wsKey) this._terminalWorkspaceKeys.set(id, wsKey);
      }
    }
    if (id && method === "terminal/exit") {
      this._terminalWorkspaceKeys.delete(id);
    }
    if (wsKey && this.workspaceKey && wsKey !== this.workspaceKey) return;
    this.onEvent(method, ev);
  }

  _handlePoolStatus(wsKey, status) {
    if (!this.workspaceKey || wsKey !== this.workspaceKey) return;
    this.ready = status?.state === "ready";
    this.onStatus(status);
  }

  _getPlatformService() {
    if (!this.workspace) {
      throw new Error("工作目录尚未就绪");
    }
    if (!this.platformService || this._platformWorkspace !== this.workspace) {
      this.platformService = createPlatformService({
        workspacePath: this.workspace,
        terminalManager: this.terminalManager,
      });
      this._platformWorkspace = this.workspace;
    }
    return this.platformService;
  }

  _requireLease() {
    const lease = this.currentLease;
    if (!lease || !lease.handle || !lease.handle.isReady) {
      throw new Error("CLI 引擎尚未就绪，请稍候");
    }
    return lease;
  }

  async _acquireWorkspace(workspace) {
    const scope = createLocalScope(workspace);
    const key = computeWorkspaceKey(scope);
    if (!key) {
      throw new TypeError("workspace must be a non-empty path");
    }

    if (
      this.currentLease &&
      this.currentLease.workspaceKey === key &&
      this.currentLease.handle &&
      this.currentLease.handle.isReady
    ) {
      this.stopping = false;
      this.ready = true;
      return this.currentLease.handle.initializeResult;
    }

    const seq = ++this._switchSeq;
    const prevLease = this.currentLease;
    const prevWorkspace = this.workspace;
    const prevWorkspaceKey = this.workspaceKey;
    const prevReady = this.ready;
    const wasWarm = this.pool.has(scope);

    this.stopping = false;
    this.workspace = scope.workspacePath;
    this.workspaceKey = key;
    this.ready = false;

    let lease;
    try {
      lease = await this.pool.acquire(scope);
    } catch (err) {
      if (seq === this._switchSeq && prevLease) {
        this.workspace = prevWorkspace;
        this.workspaceKey = prevWorkspaceKey;
        this.ready = prevReady;
      }
      throw err;
    }

    if (seq !== this._switchSeq || this.stopping) {
      lease.release();
      return null;
    }

    this.currentLease = lease;
    this.workspace = lease.scope.workspacePath;
    this.workspaceKey = lease.workspaceKey;
    this.ready = Boolean(lease.handle && lease.handle.isReady);
    this.platformService = createPlatformService({
      workspacePath: this.workspace,
      terminalManager: this.terminalManager,
    });
    this._platformWorkspace = this.workspace;

    if (prevLease && prevLease !== lease) {
      // Release old lease so WorkspaceProcessPool keeps it warm for keepWarmMs.
      prevLease.release();
    }

    if (wasWarm && this.ready) {
      this.onStatus({
        state: "ready",
        pid: lease.handle.pid,
        workspaceKey: this.workspaceKey,
        reused: true,
      });
    }

    return lease.handle.initializeResult;
  }

  async start(workspace) {
    return this._acquireWorkspace(workspace);
  }

  async setWorkspace(workspace) {
    return this._acquireWorkspace(workspace);
  }

  rpcCall(method, params = {}) {
    const safeParams = params && typeof params === "object" ? params : {};

    if (isLocalPlatformMethod(method)) {
      try {
        const wsKey = this.workspaceKey;
        // Always pin platform calls to the active workspace to block workspacePath overrides.
        const promise = this._getPlatformService().call(method, {
          ...safeParams,
          workspacePath: this.workspace,
        });
        if (method === "terminal/create") {
          return promise.then((res) => {
            if (res && typeof res.terminalId === "string" && wsKey) {
              this._terminalWorkspaceKeys.set(res.terminalId, wsKey);
            }
            return res;
          });
        }
        return promise;
      } catch (err) {
        return Promise.reject(err);
      }
    }

    if (APP_CONTROL_METHOD_SET.has(method)) {
      const err = new Error(`App control method "${method}" must be handled by the Electron main process`);
      err.code = "METHOD_NOT_FOUND";
      err.rpcCode = -32601;
      return Promise.reject(err);
    }

    if (isRemoteControlMethod(method) || isChannelsControlMethod(method)) {
      const err = new Error(`Server control method "${method}" is not supported in the desktop host`);
      err.code = "METHOD_NOT_FOUND";
      err.rpcCode = -32601;
      return Promise.reject(err);
    }

    let lease;
    try {
      lease = this._requireLease();
    } catch (err) {
      return Promise.reject(err);
    }

    if (ENGINE_EXTENSION_METHOD_SET.has(method)) {
      return lease.handle.request(method, safeParams);
    }

    if (method === "v2/command") {
      return lease.sessionLayer.sendCommand(safeParams);
    }
    if (method === "v2/subscribe") {
      return lease.sessionLayer.subscribe(params);
    }
    if (method === "v2/unsubscribe") {
      const topic =
        typeof params === "string"
          ? params
          : safeParams.topic || (safeParams.sessionId ? TOPICS.conversationTopic(safeParams.sessionId) : "");
      return lease.sessionLayer.unsubscribe(topic);
    }
    if (method === "v2/snapshot") {
      const target = typeof params === "string" ? params : safeParams.topic || safeParams.sessionId;
      return lease.handle.snapshot(target);
    }

    let nextParams = safeParams;
    if (method === "config/setOptions") {
      nextParams = { ...safeParams };
      if (nextParams.permissionMode !== undefined) {
        const normalized = normalizeMode(nextParams.permissionMode);
        if (normalized) nextParams.permissionMode = normalized;
      }
      if (nextParams.effort !== undefined) {
        const normalized = normalizeEffort(nextParams.effort);
        if (normalized) nextParams.effort = normalized;
      }
    }

    return lease.handle.request(method, nextParams);
  }

  shutdown() {
    if (this._shutdownPromise) return this._shutdownPromise;
    this.stopping = true;
    this._switchSeq += 1;
    this.ready = false;

    const lease = this.currentLease;
    this.currentLease = null;

    // Trigger shutdownAll() first so _shuttingDown is set before lease.release()
    // and no transient keep-warm timer is scheduled; also tear down terminals.
    const promise = Promise.allSettled([
      this.pool.shutdownAll(),
      this.terminalManager.killAll(),
    ])
      .then((results) => {
        const rejected = results.find((r) => r.status === "rejected");
        if (rejected) throw rejected.reason;
      })
      .finally(() => {
        this._terminalWorkspaceKeys.clear();
        this._shutdownPromise = null;
      });
    if (lease) {
      try {
        lease.release();
      } catch {}
    }

    this._shutdownPromise = promise;
    return promise;
  }
}

module.exports = { AgentProcessManager, FORWARDED_NOTIFICATIONS };
