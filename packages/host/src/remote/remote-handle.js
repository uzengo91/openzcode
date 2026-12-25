"use strict";

const { UNIFIED_PROTOCOL_VERSION } = require("../shared-ref");
const { createRpcClient } = require("../rpc-client");
const { RuntimeHandle } = require("../runtime-handle");
const {
  DEFAULT_REMOTE_CLI,
  parseWorkspaceScope,
  validateRemoteCli,
  buildRemoteSpawnSpec,
} = require("./remote-scope");

/**
 * RuntimeHandle variant that drives a remote `openzcode app-server --stdio`
 * over SSH, WSL, or Docker using argv-only spawning (`buildRemoteSpawnSpec`).
 *
 * Reuses all lifecycle, listener, notification forwarding, exponential backoff
 * reconnect, and SIGTERM -> SIGKILL shutdown semantics from `RuntimeHandle`.
 */
class RemoteRuntimeHandle extends RuntimeHandle {
  constructor(options = {}) {
    const rawScope = options.scope !== undefined ? options.scope : options.workspacePath;
    const parsedScope = parseWorkspaceScope(rawScope);
    if (parsedScope.kind === "local") {
      throw new TypeError("RemoteRuntimeHandle requires a remote scope (ssh, wsl, or docker)");
    }

    const spawnImpl =
      typeof options.spawnImpl === "function"
        ? options.spawnImpl
        : typeof options.spawn === "function"
          ? options.spawn
          : undefined;

    super({
      ...options,
      scope: parsedScope,
      useElectronAsNode: false,
      ...(spawnImpl ? { spawn: spawnImpl } : {}),
    });

    this.scope = parsedScope;
    this.workspacePath = parsedScope.workspacePath;
    this.workspaceKey = parsedScope.workspaceIdentity;

    this._remoteCli = validateRemoteCli(options.remoteCli || DEFAULT_REMOTE_CLI);
    this._sshBin = options.sshBin;
    this._wslBin = options.wslBin;
    this._dockerBin = options.dockerBin;
    this._extraArgs = Array.isArray(options.extraArgs) ? options.extraArgs.slice() : [];
  }

  async _spawnEngine({ isReconnect, attempt }) {
    this._clearRestartTimer();
    this._clearHealthyTimer();
    this.killChild();

    const gen = ++this._generation;

    let spec;
    try {
      spec = buildRemoteSpawnSpec(this.scope, {
        remoteCli: this._remoteCli,
        sshBin: this._sshBin,
        wslBin: this._wslBin,
        dockerBin: this._dockerBin,
        extraArgs: this._extraArgs,
      });
    } catch (err) {
      this.ready = false;
      this._emitStatus({ state: "error", message: `Remote spawn spec error: ${err.message}` });
      throw err;
    }

    const childEnv = {
      ...process.env,
      ...(this._env || {}),
    };

    let child;
    try {
      child = this._spawn(spec.cmd, spec.args, {
        env: childEnv,
        stdio: ["pipe", "pipe", "pipe"],
        shell: false,
      });
    } catch (err) {
      this.ready = false;
      this._emitStatus({ state: "error", message: `Remote engine spawn failed: ${err.message}` });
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
        err || new Error(`Remote CLI engine exited (code=${code}, signal=${signal})`)
      );

      if (err) {
        this._emitStatus({ state: "error", message: `Remote engine spawn error: ${err.message}` });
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
      throw new Error("RemoteRuntimeHandle stopped during initialize");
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
}

module.exports = {
  RemoteRuntimeHandle,
};
