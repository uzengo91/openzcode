"use strict";

const { spawn } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const {
  UNIFIED_PROTOCOL_VERSION,
  TOPICS,
  createLocalScope,
  normalizeWorkspacePath,
  workspaceKey: computeWorkspaceKey,
} = require("./shared-ref");
const { createRpcClient } = require("./rpc-client");

const DEFAULT_FORWARDED_NOTIFICATIONS = Object.freeze([
  "v2/projection",
  "session/event",
  "mcp/status",
  "automation/status",
  "checkpoint/rewound",
  "engine/log",
]);

const DEFAULT_INIT_TIMEOUT_MS = 15_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 120_000;
const DEFAULT_KILL_GRACE_MS = 1_500;
const DEFAULT_MAX_RESTART_ATTEMPTS = 5;
const DEFAULT_RESTART_BASE_DELAY_MS = 1_000;
const DEFAULT_RESTART_MAX_DELAY_MS = 10_000;
const DEFAULT_HEALTHY_RESET_MS = 10_000;

function normalizeScopeInput(scope, workspacePath) {
  if (scope && typeof scope === "object") {
    const rawPath = scope.workspacePath || workspacePath || "";
    const normalized = {
      ...scope,
      kind: typeof scope.kind === "string" && scope.kind.trim() ? scope.kind.trim() : "local",
      workspacePath: normalizeWorkspacePath(rawPath),
    };
    if (typeof normalized.workspaceIdentity === "string") {
      const trimmed = normalized.workspaceIdentity.trim();
      if (trimmed) normalized.workspaceIdentity = trimmed;
      else delete normalized.workspaceIdentity;
    }
    return normalized;
  }
  if (typeof scope === "string" && scope.trim()) {
    return createLocalScope(scope);
  }
  return createLocalScope(workspacePath || "");
}

/**
 * Resolve the CLI app-server entry point following priority order:
 * 1) explicit `cliPath`
 * 2) `env.OPENZCODE_CLI_PATH`
 * 3) repo `packages/cli/dist/openzcode.cjs`
 * 4) release `openzcode.cjs`
 * 5) `resourcesPath/openzcode.cjs` (`process.resourcesPath`)
 * 6) fallback `packages/cli/src/index.js`
 */
function resolveCliPath({
  cliPath,
  env = process.env,
  resourcesPath = process.resourcesPath,
  existsSync = fs.existsSync,
} = {}) {
  if (typeof cliPath === "string" && cliPath.trim()) {
    return cliPath.trim();
  }
  if (env && typeof env.OPENZCODE_CLI_PATH === "string" && env.OPENZCODE_CLI_PATH.trim()) {
    return env.OPENZCODE_CLI_PATH.trim();
  }

  const repoBundle = path.resolve(__dirname, "..", "..", "cli", "dist", "openzcode.cjs");
  const releaseBundle = path.resolve(__dirname, "..", "..", "openzcode.cjs");
  const packagedBundle =
    typeof resourcesPath === "string" && resourcesPath.trim()
      ? path.join(resourcesPath.trim(), "openzcode.cjs")
      : "";
  const repoSourceFallback = path.resolve(__dirname, "..", "..", "cli", "src", "index.js");

  const candidates = [repoBundle, releaseBundle, packagedBundle];
  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      if (existsSync(candidate)) return candidate;
    } catch {
      // Ignore probe failures and continue down candidate list.
    }
  }
  return repoSourceFallback;
}

/**
 * Handle managing a single workspace CLI `app-server --stdio` subprocess.
 * - Sends `initialize` exactly once per spawn.
 * - Saves `child` to a local variable before clearing `this.proc` so the SIGKILL fallback works.
 * - Reconnects with exponential backoff on unexpected crashes.
 * - Forwards v2/projection, session/event, mcp/status, automation/status, engine/log notifications.
 */
class RuntimeHandle {
  constructor(options = {}) {
    const scope = normalizeScopeInput(options.scope, options.workspacePath);
    if (!scope.workspacePath) {
      throw new TypeError("RuntimeHandle requires a non-empty workspacePath or scope.workspacePath");
    }

    this.scope = scope;
    this.workspacePath = scope.workspacePath;
    this.workspaceKey = computeWorkspaceKey(scope);

    this._cliPathOption = options.cliPath;
    this._execPath = options.execPath || process.execPath;
    this._useElectronAsNode =
      options.useElectronAsNode !== undefined
        ? Boolean(options.useElectronAsNode)
        : Boolean(process.versions && process.versions.electron);
    this._env = options.env && typeof options.env === "object" ? options.env : null;
    this._spawn = typeof options.spawn === "function" ? options.spawn : spawn;
    this._spawnArgs = Array.isArray(options.spawnArgs) ? options.spawnArgs.slice() : null;

    this._initTimeoutMs = options.initTimeoutMs ?? DEFAULT_INIT_TIMEOUT_MS;
    this._requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this._killGraceMs = options.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
    this._maxRestartAttempts = options.maxRestartAttempts ?? DEFAULT_MAX_RESTART_ATTEMPTS;
    this._restartBaseDelayMs = options.restartBaseDelayMs ?? DEFAULT_RESTART_BASE_DELAY_MS;
    this._restartMaxDelayMs = options.restartMaxDelayMs ?? DEFAULT_RESTART_MAX_DELAY_MS;
    this._healthyResetMs = options.healthyResetMs ?? DEFAULT_HEALTHY_RESET_MS;
    this._forwardStderrAsEngineLog = Boolean(options.forwardStderrAsEngineLog);

    this._onEvent = typeof options.onEvent === "function" ? options.onEvent : null;
    this._onStatus = typeof options.onStatus === "function" ? options.onStatus : null;
    this._onStderr = typeof options.onStderr === "function" ? options.onStderr : null;
    this._onError = typeof options.onError === "function" ? options.onError : null;

    this._notificationListeners = new Set();
    this._methodListeners = new Map();
    this._statusListeners = new Set();
    this._reconnectListeners = new Set();

    this.proc = null;
    this.rpc = null;
    this.ready = false;
    this.stopping = false;
    this.restartAttempts = 0;
    this.initializeResult = null;

    this._generation = 0;
    this._hasInitializedOnce = false;
    this._startPromise = null;
    this._restartTimer = null;
    this._healthyTimer = null;
    this._killTimers = new Set();
    this._childListeners = new WeakMap();
  }

  get isReady() {
    return this.ready;
  }

  get isStopping() {
    return this.stopping;
  }

  get isRunning() {
    return Boolean(this.proc && this.proc.exitCode === null && this.proc.signalCode === null);
  }

  get pid() {
    return this.proc ? this.proc.pid : null;
  }

  resolveCliPath() {
    return resolveCliPath({
      cliPath: this._cliPathOption,
      env: this._env ? { ...process.env, ...this._env } : process.env,
    });
  }

  /**
   * Subscribe to all `(method, params)` RPC notifications.
   */
  onNotification(listener) {
    if (typeof listener !== "function") {
      throw new TypeError("onNotification requires a function");
    }
    this._notificationListeners.add(listener);
    return () => {
      this._notificationListeners.delete(listener);
    };
  }

  /**
   * Subscribe to a specific RPC notification method.
   */
  on(method, listener) {
    if (typeof method !== "string" || !method) {
      throw new TypeError("on requires a non-empty method string");
    }
    if (typeof listener !== "function") {
      throw new TypeError("on requires a listener function");
    }
    let set = this._methodListeners.get(method);
    if (!set) {
      set = new Set();
      this._methodListeners.set(method, set);
    }
    set.add(listener);
    return () => {
      const current = this._methodListeners.get(method);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) this._methodListeners.delete(method);
    };
  }

  /**
   * Subscribe to runtime lifecycle status updates.
   */
  onStatus(listener) {
    if (typeof listener !== "function") {
      throw new TypeError("onStatus requires a function");
    }
    this._statusListeners.add(listener);
    return () => {
      this._statusListeners.delete(listener);
    };
  }

  /**
   * Subscribe to reconnect completion notifications (used by SessionDataLayer for snapshot resync).
   */
  onReconnect(listener) {
    if (typeof listener !== "function") {
      throw new TypeError("onReconnect requires a function");
    }
    this._reconnectListeners.add(listener);
    return () => {
      this._reconnectListeners.delete(listener);
    };
  }

  _emitStatus(status) {
    const payload = { ...status, workspaceKey: this.workspaceKey };
    if (this._onStatus) {
      try {
        this._onStatus(payload);
      } catch (err) {
        this._emitError(err, { stage: "status_callback" });
      }
    }
    for (const listener of Array.from(this._statusListeners)) {
      try {
        listener(payload);
      } catch (err) {
        this._emitError(err, { stage: "status_listener" });
      }
    }
  }

  _emitNotification(method, params) {
    if (this._onEvent) {
      try {
        this._onEvent(method, params);
      } catch (err) {
        this._emitError(err, { stage: "event_callback", method });
      }
    }
    const methodSet = this._methodListeners.get(method);
    if (methodSet && methodSet.size > 0) {
      for (const listener of Array.from(methodSet)) {
        try {
          listener(params);
        } catch (err) {
          this._emitError(err, { stage: "method_listener", method });
        }
      }
    }
    if (this._notificationListeners.size > 0) {
      for (const listener of Array.from(this._notificationListeners)) {
        try {
          listener(method, params);
        } catch (err) {
          this._emitError(err, { stage: "notification_listener", method });
        }
      }
    }
  }

  _emitReconnect(info) {
    for (const listener of Array.from(this._reconnectListeners)) {
      try {
        listener(info);
      } catch (err) {
        this._emitError(err, { stage: "reconnect_listener" });
      }
    }
  }

  _emitError(err, meta) {
    if (this._onError) {
      try {
        this._onError(err, meta);
      } catch {
        // Ignore handler errors.
      }
    }
  }

  _clearRestartTimer() {
    if (this._restartTimer !== null) {
      clearTimeout(this._restartTimer);
      this._restartTimer = null;
    }
  }

  _clearHealthyTimer() {
    if (this._healthyTimer !== null) {
      clearTimeout(this._healthyTimer);
      this._healthyTimer = null;
    }
  }

  _scheduleRestart(gen) {
    if (this.stopping || gen !== this._generation) return;
    if (this.restartAttempts >= this._maxRestartAttempts) {
      this._emitStatus({
        state: "restart_exhausted",
        attempts: this.restartAttempts,
      });
      return;
    }
    const attemptIndex = this.restartAttempts;
    const delay = Math.min(
      this._restartBaseDelayMs * 2 ** attemptIndex,
      this._restartMaxDelayMs
    );
    this.restartAttempts += 1;
    const attempt = this.restartAttempts;
    this._emitStatus({ state: "restarting", attempt, delay });
    this._clearRestartTimer();
    this._restartTimer = setTimeout(() => {
      this._restartTimer = null;
      if (this.stopping || gen !== this._generation) return;
      this._spawnEngine({ isReconnect: true, attempt }).catch((err) => {
        this._emitError(err, { stage: "reconnect", attempt });
      });
    }, delay);
  }

  /**
   * Start the CLI subprocess and perform exactly one `initialize` handshake.
   * Concurrent calls share the same in-flight start promise.
   */
  async start() {
    if (this.ready && this.rpc && !this.rpc.isClosed) {
      return this.initializeResult;
    }
    if (this._startPromise) {
      return this._startPromise;
    }
    this.stopping = false;
    this._clearRestartTimer();
    this._startPromise = this._spawnEngine({ isReconnect: false, attempt: 0 }).finally(() => {
      this._startPromise = null;
    });
    return this._startPromise;
  }

  async _spawnEngine({ isReconnect, attempt }) {
    this._clearRestartTimer();
    this._clearHealthyTimer();
    this.killChild();

    const gen = ++this._generation;
    fs.mkdirSync(this.workspacePath, { recursive: true });

    const entry = this.resolveCliPath();
    const args = this._spawnArgs ? this._spawnArgs.slice() : [entry, "app-server", "--stdio"];
    const childEnv = {
      ...process.env,
      ...(this._env || {}),
      OPENZCODE_WORKSPACE: this.workspacePath,
    };
    if (this._useElectronAsNode) {
      childEnv.ELECTRON_RUN_AS_NODE = "1";
    }

    let child;
    try {
      child = this._spawn(this._execPath, args, {
        cwd: this.workspacePath,
        env: childEnv,
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (err) {
      this.ready = false;
      this._emitStatus({ state: "error", message: `Engine spawn failed: ${err.message}` });
      throw err;
    }

    this.proc = child;
    this.ready = false;
    this._emitStatus({ state: "starting", pid: child.pid, attempt });

    const rpc = createRpcClient({
      input: child.stdout,
      output: child.stdin,
      defaultTimeoutMs: this._requestTimeoutMs,
      onError: (err, meta) => this._emitError(err, meta),
    });
    this.rpc = rpc;

    rpc.onAny((method, params) => {
      if (gen !== this._generation) return;
      this._emitNotification(method, params);
    });

    if (child.stderr) {
      child.stderr.on("data", (chunk) => {
        if (gen !== this._generation) return;
        const text = String(chunk).trimEnd();
        if (!text) return;
        if (this._onStderr) {
          try {
            this._onStderr(text);
          } catch {
            // Ignore stderr listener failures.
          }
        }
        if (this._forwardStderrAsEngineLog) {
          this._emitNotification("engine/log", {
            level: "stderr",
            stream: "stderr",
            text,
            ts: Date.now(),
            workspaceKey: this.workspaceKey,
          });
        }
      });
      child.stderr.on("error", () => {});
    }

    let exitHandled = false;
    const handleTermination = (err, code, signal) => {
      if (exitHandled || gen !== this._generation) return;
      exitHandled = true;
      this._clearHealthyTimer();
      this.ready = false;
      if (this.proc === child) this.proc = null;
      if (this.rpc === rpc) this.rpc = null;
      rpc.close(
        err || new Error(`CLI engine exited (code=${code}, signal=${signal})`)
      );

      if (err) {
        this._emitStatus({ state: "error", message: `Engine spawn error: ${err.message}` });
      } else {
        this._emitStatus({
          state: this.stopping ? "stopped" : "crashed",
          code,
          signal,
        });
      }

      if (!this.stopping) {
        this._scheduleRestart(gen);
      }
    };

    const onError = (err) => {
      handleTermination(err, null, null);
    };
    const onExit = (code, signal) => {
      handleTermination(null, code, signal);
    };
    this._childListeners.set(child, { onError, onExit });
    child.on("error", onError);
    child.on("exit", onExit);

    const initParams = {
      workspace: this.workspacePath,
      workspaceScope: this.scope,
      workspaceKey: this.workspaceKey,
      protocolVersion: UNIFIED_PROTOCOL_VERSION,
    };

    let initResult;
    try {
      initResult = await rpc.request("initialize", initParams, {
        timeoutMs: this._initTimeoutMs,
      });
    } catch (err) {
      if (gen === this._generation) {
        this.ready = false;
        const shouldScheduleRetry = !this.stopping && !exitHandled;
        this.killChild();
        if (shouldScheduleRetry) {
          this._scheduleRestart(gen);
        }
      }
      throw err;
    }

    if (gen !== this._generation || this.stopping) {
      throw new Error("RuntimeHandle stopped during initialize");
    }

    const wasReconnect = isReconnect || this._hasInitializedOnce;
    this._hasInitializedOnce = true;
    this.initializeResult = initResult;
    this.ready = true;

    if (this._healthyResetMs > 0) {
      this._healthyTimer = setTimeout(() => {
        this._healthyTimer = null;
        if (gen === this._generation && this.ready && !this.stopping) {
          this.restartAttempts = 0;
        }
      }, this._healthyResetMs);
      if (typeof this._healthyTimer.unref === "function") {
        this._healthyTimer.unref();
      }
    }

    this._emitStatus({
      state: "ready",
      pid: child.pid,
      reconnected: wasReconnect,
      attempt,
    });

    if (wasReconnect) {
      this._emitReconnect({
        reconnected: true,
        attempt,
        pid: child.pid,
        workspaceKey: this.workspaceKey,
      });
    }

    return initResult;
  }

  /**
   * Terminate the current child process cleanly:
   * saves `child` to a local variable before clearing `this.proc`, sends SIGTERM,
   * and escalates to SIGKILL after `killGraceMs` (default 1500ms) if still alive.
   */
  killChild() {
    const rpc = this.rpc;
    this.rpc = null;
    if (rpc) {
      rpc.close(new Error("CLI engine process terminated"));
    }

    const child = this.proc;
    this.proc = null;
    this.ready = false;
    if (!child) return;

    const listeners = this._childListeners.get(child);
    if (listeners) {
      this._childListeners.delete(child);
      try {
        child.removeListener("exit", listeners.onExit);
      } catch {}
      try {
        child.removeListener("error", listeners.onError);
      } catch {}
    }

    if (child.exitCode !== null || child.signalCode !== null) {
      return;
    }

    let forceKillTimer = null;
    const clearForceKill = () => {
      if (forceKillTimer !== null) {
        clearTimeout(forceKillTimer);
        this._killTimers.delete(forceKillTimer);
        forceKillTimer = null;
      }
    };

    child.once("exit", clearForceKill);
    child.on("error", clearForceKill);

    try {
      child.kill("SIGTERM");
    } catch {
      clearForceKill();
      return;
    }

    forceKillTimer = setTimeout(() => {
      this._killTimers.delete(forceKillTimer);
      forceKillTimer = null;
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.kill("SIGKILL");
        } catch {}
      }
    }, this._killGraceMs);
    this._killTimers.add(forceKillTimer);
    if (typeof forceKillTimer.unref === "function") {
      forceKillTimer.unref();
    }
  }

  /**
   * Send a JSON-RPC request to the running CLI engine.
   */
  request(method, params = {}, opts = {}) {
    if (!this.rpc || !this.ready) {
      return Promise.reject(new Error("CLI engine is not ready"));
    }
    const timeoutMs =
      opts && opts.timeoutMs !== undefined ? opts.timeoutMs : this._requestTimeoutMs;
    return this.rpc.request(method, params, { ...opts, timeoutMs });
  }

  /**
   * Send a v2 command envelope via `v2/command`.
   */
  sendCommand(envelope, opts = {}) {
    return this.request("v2/command", envelope, opts);
  }

  /**
   * Subscribe to a v2 projection topic via `v2/subscribe`.
   */
  subscribe(params, opts = {}) {
    return this.request("v2/subscribe", params, opts);
  }

  /**
   * Unsubscribe from a v2 projection topic via `v2/unsubscribe`.
   */
  unsubscribe(params, opts = {}) {
    return this.request("v2/unsubscribe", params, opts);
  }

  /**
   * Fetch a full v2 projection snapshot via `v2/snapshot`.
   * Accepts either a full colon-delimited topic (e.g. `sessions-index:<wsKey>`) or a raw sessionId.
   */
  snapshot(sessionIdOrTopic, opts = {}) {
    if (typeof sessionIdOrTopic !== "string" || !sessionIdOrTopic.trim()) {
      return Promise.reject(new TypeError("snapshot requires a non-empty sessionId or topic"));
    }
    const trimmed = sessionIdOrTopic.trim();
    const topic = trimmed.includes(":") ? trimmed : TOPICS.conversationTopic(trimmed);
    return this.request("v2/snapshot", { topic }, opts);
  }

  /**
   * Stop the runtime handle and prevent automatic restarts.
   */
  async shutdown() {
    this.stopping = true;
    this._generation += 1;
    this._clearRestartTimer();
    this._clearHealthyTimer();
    const hadChild = Boolean(this.proc);
    const child = this.proc;
    this.killChild();
    if (hadChild && child && child.exitCode === null && child.signalCode === null) {
      await new Promise((resolve) => {
        const done = () => {
          clearTimeout(waitTimer);
          resolve();
        };
        const waitTimer = setTimeout(() => {
          child.removeListener("exit", done);
          resolve();
        }, this._killGraceMs + 250);
        if (typeof waitTimer.unref === "function") waitTimer.unref();
        child.once("exit", done);
      });
    }
    this._emitStatus({ state: "stopped" });
  }

  stop() {
    return this.shutdown();
  }
}

module.exports = {
  RuntimeHandle,
  resolveCliPath,
  DEFAULT_FORWARDED_NOTIFICATIONS,
  DEFAULT_INIT_TIMEOUT_MS,
  DEFAULT_REQUEST_TIMEOUT_MS,
  DEFAULT_KILL_GRACE_MS,
  DEFAULT_MAX_RESTART_ATTEMPTS,
  DEFAULT_RESTART_BASE_DELAY_MS,
  DEFAULT_RESTART_MAX_DELAY_MS,
  DEFAULT_HEALTHY_RESET_MS,
};
