"use strict";

const { spawn } = require("node:child_process");
const crypto = require("node:crypto");
const path = require("node:path");
const {
  parseWorkspaceScope,
  normalizeRemotePath,
  buildRemoteExecSpec,
} = require("./remote-scope");

const DEFAULT_COLS = 80;
const DEFAULT_ROWS = 24;
const MAX_COLS = 1000;
const MAX_ROWS = 500;
const DEFAULT_KILL_GRACE_MS = 500;
const MAX_TERMINALS_DEFAULT = 32;
const DEFAULT_TERM = "xterm-256color";
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const WHITESPACE_RE = /\s/;

const REMOTE_TERMINAL_SCRIPT =
  'root="$1"; target="$2"; shell_override="$3"; term_val="$4"; ' +
  'if [ ! -e "$target" ]; then printf "OPENZCODE_ERR:ENOENT\\n" >&2; exit 1; fi; ' +
  'if [ ! -d "$target" ]; then printf "OPENZCODE_ERR:ENOTDIR\\n" >&2; exit 1; fi; ' +
  'if command -v realpath >/dev/null 2>&1; then ' +
  'if ! rroot=$(realpath "$root" 2>/dev/null; s=$?; printf x; exit "$s"); then rroot="$root"; else rroot="${rroot%x}"; rroot="${rroot%?}"; fi; ' +
  'if ! rtarget=$(realpath "$target" 2>/dev/null; s=$?; printf x; exit "$s"); then rtarget="$target"; else rtarget="${rtarget%x}"; rtarget="${rtarget%?}"; fi; ' +
  'if [ "$rroot" != "/" ]; then case "$rtarget" in "$rroot"|"$rroot"/*) ;; *) printf "OPENZCODE_ERR:PATH_OUTSIDE_WORKSPACE\\n" >&2; exit 1 ;; esac; fi; ' +
  'elif command -v readlink >/dev/null 2>&1; then ' +
  'if ! rroot=$(readlink -f "$root" 2>/dev/null; s=$?; printf x; exit "$s"); then rroot="$root"; else rroot="${rroot%x}"; rroot="${rroot%?}"; fi; ' +
  'if ! rtarget=$(readlink -f "$target" 2>/dev/null; s=$?; printf x; exit "$s"); then rtarget="$target"; else rtarget="${rtarget%x}"; rtarget="${rtarget%?}"; fi; ' +
  'if [ "$rroot" != "/" ]; then case "$rtarget" in "$rroot"|"$rroot"/*) ;; *) printf "OPENZCODE_ERR:PATH_OUTSIDE_WORKSPACE\\n" >&2; exit 1 ;; esac; fi; ' +
  'fi; ' +
  'cd -- "$target" || exit 1; ' +
  'TERM="$term_val"; export TERM; ' +
  'if [ -n "$shell_override" ]; then exec "$shell_override" -i; fi; ' +
  'exec "${SHELL:-/bin/sh}" -i';

function makeCodedError(message, code, extra = {}) {
  const err = new Error(message);
  err.code = code;
  Object.assign(err, extra);
  return err;
}

function generateTerminalId() {
  if (typeof crypto.randomUUID === "function") {
    return `term_${crypto.randomUUID()}`;
  }
  return `term_${Date.now().toString(36)}_${crypto.randomBytes(6).toString("hex")}`;
}

function clampDim(value, fallback, max) {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw makeCodedError("Terminal dimension must be a finite number", "INVALID_DIMENSIONS", { rpcCode: -32602 });
  }
  const n = Math.floor(value);
  if (n < 1) {
    throw makeCodedError("Terminal dimension must be >= 1", "INVALID_DIMENSIONS", { rpcCode: -32602 });
  }
  return Math.min(n, max);
}

function resolveSafeRemoteCwd(workspacePath, cwd) {
  const root = normalizeRemotePath(workspacePath);
  if (cwd === undefined || cwd === null || cwd === "" || cwd === ".") {
    return root;
  }
  if (typeof cwd !== "string") {
    throw makeCodedError("cwd must be a string", "INVALID_PATH", { rpcCode: -32602 });
  }
  if (CONTROL_CHAR_RE.test(cwd)) {
    throw makeCodedError("cwd cannot contain control characters or null bytes", "INVALID_PATH", { rpcCode: -32602 });
  }
  if (cwd.includes("\\")) {
    throw makeCodedError("cwd cannot contain backslashes", "INVALID_PATH", { rpcCode: -32602 });
  }
  if (cwd.split("/").includes("..")) {
    throw makeCodedError(`Terminal cwd escapes workspace root: ${cwd}`, "PATH_OUTSIDE_WORKSPACE");
  }
  const targetAbs = cwd.startsWith("/") ? path.posix.resolve(cwd) : path.posix.resolve(root, cwd);
  const rel = path.posix.relative(root, targetAbs);
  if (rel.startsWith("..") || path.posix.isAbsolute(rel)) {
    throw makeCodedError(`Terminal cwd escapes workspace root: ${cwd}`, "PATH_OUTSIDE_WORKSPACE");
  }
  return targetAbs;
}

function validateRemoteShell(rawShell, defaultShell) {
  const candidate =
    rawShell !== undefined && rawShell !== null && rawShell !== ""
      ? rawShell
      : defaultShell !== undefined && defaultShell !== null && defaultShell !== ""
        ? defaultShell
        : "";
  if (candidate === "") return "";
  if (typeof candidate !== "string") {
    throw makeCodedError("shell must be a string", "INVALID_REMOTE_ARG", { rpcCode: -32602 });
  }
  if (CONTROL_CHAR_RE.test(candidate)) {
    throw makeCodedError("shell cannot contain control characters or null bytes", "INVALID_REMOTE_ARG", {
      rpcCode: -32602,
    });
  }
  const trimmed = candidate.trim();
  if (!trimmed) return "";
  if (trimmed.startsWith("-")) {
    throw makeCodedError("shell cannot start with '-'", "INVALID_REMOTE_ARG", { rpcCode: -32602 });
  }
  if (WHITESPACE_RE.test(trimmed)) {
    throw makeCodedError("shell cannot contain whitespace", "INVALID_REMOTE_ARG", { rpcCode: -32602 });
  }
  return trimmed;
}

function buildRemoteTerminalEnv(rootPath, extraEnv) {
  const env = {};
  if (extraEnv && typeof extraEnv === "object" && !Array.isArray(extraEnv)) {
    for (const [key, value] of Object.entries(extraEnv)) {
      if (typeof value === "string") {
        env[key] = value;
      }
    }
  }
  if (!env.TERM) {
    env.TERM = DEFAULT_TERM;
  }
  if (env.OPENZCODE_WORKSPACE === undefined) {
    env.OPENZCODE_WORKSPACE = rootPath;
  }
  return env;
}

function sendSignalToEntry(entry, signal) {
  const child = entry.proc;
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  if (entry.detached && child.pid) {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch (err) {
      if (err && err.code === "ESRCH") return;
    }
  }
  try {
    child.kill(signal);
  } catch {}
}

/**
 * Interactive remote terminal manager over SSH, WSL, or Docker using pipe I/O
 * (`mode: "remote-pipe"`).
 *
 * Security invariants:
 * - Reuses `buildRemoteExecSpec` and spawns transport binaries with `shell: false`.
 * - Validates `cwd` containment within the remote `workspacePath` both locally
 *   (rejecting `..`, backslashes, control chars, and out-of-root paths) and
 *   remotely (via `realpath` / `readlink -f` before `cd`).
 * - Tracks process groups on POSIX for reliable teardown on `kill` / `killAll`.
 */
class RemoteTerminalManager {
  constructor(options = {}) {
    const parsedScope = parseWorkspaceScope(options.scope);
    if (parsedScope.kind === "local") {
      throw new TypeError("RemoteTerminalManager requires a remote scope (ssh, wsl, or docker)");
    }

    this.scope = parsedScope;
    this.workspacePath = parsedScope.workspacePath;
    this.workspaceKey = parsedScope.workspaceIdentity;

    this._sshBin = options.sshBin;
    this._wslBin = options.wslBin;
    this._dockerBin = options.dockerBin;
    const customSpawn =
      typeof options.spawnImpl === "function"
        ? options.spawnImpl
        : typeof options.spawn === "function"
          ? options.spawn
          : null;
    this._hasCustomSpawn = Boolean(customSpawn);
    this._spawn = customSpawn || spawn;
    this._defaultShell =
      typeof options.defaultShell === "string" && options.defaultShell.trim()
        ? validateRemoteShell(options.defaultShell)
        : "";
    this._killGraceMs =
      typeof options.killGraceMs === "number" && Number.isFinite(options.killGraceMs) && options.killGraceMs >= 0
        ? options.killGraceMs
        : DEFAULT_KILL_GRACE_MS;
    this._maxTerminals =
      typeof options.maxTerminals === "number" && Number.isInteger(options.maxTerminals) && options.maxTerminals > 0
        ? options.maxTerminals
        : MAX_TERMINALS_DEFAULT;

    this._terminals = new Map();
    this._dataListeners = new Set();
    this._exitListeners = new Set();
  }

  _emitData(terminalId, data) {
    if (!data) return;
    const event = { terminalId, data: typeof data === "string" ? data : String(data) };
    for (const listener of Array.from(this._dataListeners)) {
      try {
        listener(event);
      } catch {
        // Isolate listener failures.
      }
    }
  }

  _emitExit(terminalId, code, signal) {
    const event = {
      terminalId,
      code: code === undefined ? null : code,
      signal: signal === undefined ? null : signal,
    };
    for (const listener of Array.from(this._exitListeners)) {
      try {
        listener(event);
      } catch {
        // Isolate listener failures.
      }
    }
  }

  _resolveEntry(terminalId) {
    if (typeof terminalId !== "string" || !terminalId.trim()) {
      throw makeCodedError("terminalId must be a non-empty string", "INVALID_TERMINAL_ID", { rpcCode: -32602 });
    }
    const id = terminalId.trim();
    const entry = this._terminals.get(id);
    if (!entry) {
      throw makeCodedError(`Terminal not found: ${id}`, "TERMINAL_NOT_FOUND");
    }
    return entry;
  }

  _finalizeEntry(entry, code, signal) {
    if (entry.exited) return;
    entry.exited = true;
    if (entry.killTimer !== null) {
      clearTimeout(entry.killTimer);
      entry.killTimer = null;
    }
    if (this._terminals.get(entry.terminalId) === entry) {
      this._terminals.delete(entry.terminalId);
    }
    for (const resolve of entry.exitWaiters) {
      resolve({ code, signal });
    }
    entry.exitWaiters.length = 0;
    this._emitExit(entry.terminalId, code, signal);
  }

  _scheduleForceKill(entry) {
    if (entry.exited || entry.killTimer !== null) return;
    entry.killTimer = setTimeout(() => {
      entry.killTimer = null;
      if (!entry.exited) {
        sendSignalToEntry(entry, "SIGKILL");
      }
    }, this._killGraceMs);
    if (typeof entry.killTimer.unref === "function") {
      entry.killTimer.unref();
    }
  }

  _terminateEntry(entry) {
    if (entry.exited) return;
    if (!entry.killing) {
      entry.killing = true;
      if (entry.proc && entry.proc.stdin && !entry.proc.stdin.destroyed) {
        try {
          entry.proc.stdin.end();
        } catch {}
      }
      // Interactive POSIX shells ignore SIGTERM by default; SIGHUP closes them cleanly.
      const firstSignal = process.platform === "win32" ? "SIGTERM" : "SIGHUP";
      sendSignalToEntry(entry, firstSignal);
      if (process.platform !== "win32" && !entry.exited) {
        sendSignalToEntry(entry, "SIGTERM");
      }
      this._scheduleForceKill(entry);
    }
  }

  onData(cb) {
    if (typeof cb !== "function") {
      throw new TypeError("onData requires a function");
    }
    this._dataListeners.add(cb);
    return () => {
      this._dataListeners.delete(cb);
    };
  }

  onExit(cb) {
    if (typeof cb !== "function") {
      throw new TypeError("onExit requires a function");
    }
    this._exitListeners.add(cb);
    return () => {
      this._exitListeners.delete(cb);
    };
  }

  create({ cwd, cols, rows, shell, env } = {}) {
    if (this._terminals.size >= this._maxTerminals) {
      throw makeCodedError(`Maximum terminal limit (${this._maxTerminals}) reached`, "TERMINAL_LIMIT_REACHED");
    }

    const targetCwd = resolveSafeRemoteCwd(this.workspacePath, cwd);
    const resolvedCols = clampDim(cols, DEFAULT_COLS, MAX_COLS);
    const resolvedRows = clampDim(rows, DEFAULT_ROWS, MAX_ROWS);
    const shellOverride = validateRemoteShell(shell, this._defaultShell);
    const remoteEnv = buildRemoteTerminalEnv(this.workspacePath, env);

    const spec = buildRemoteExecSpec(
      this.scope,
      [
        "sh",
        "-c",
        REMOTE_TERMINAL_SCRIPT,
        "openzcode-remote-term",
        this.workspacePath,
        targetCwd,
        shellOverride,
        remoteEnv.TERM,
      ],
      {
        sshBin: this._sshBin,
        wslBin: this._wslBin,
        dockerBin: this._dockerBin,
        cwd: this.workspacePath,
        env: remoteEnv,
        dockerInteractive: true,
      }
    );

    const detached = !this._hasCustomSpawn && process.platform !== "win32";
    const child = this._spawn(spec.cmd, spec.args, {
      env: process.env,
      stdio: ["pipe", "pipe", "pipe"],
      detached,
      shell: false,
      windowsHide: true,
    });

    const terminalId = generateTerminalId();
    const entry = {
      terminalId,
      pid: child && child.pid !== undefined ? child.pid : null,
      cwd: targetCwd,
      mode: "remote-pipe",
      cols: resolvedCols,
      rows: resolvedRows,
      proc: child,
      detached,
      createdAt: Date.now(),
      killing: false,
      exited: false,
      killTimer: null,
      exitWaiters: [],
    };
    this._terminals.set(terminalId, entry);

    if (child.stdout) {
      if (typeof child.stdout.setEncoding === "function") child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk) => {
        if (!entry.exited) this._emitData(terminalId, chunk);
      });
      child.stdout.on("error", () => {});
    }
    if (child.stderr) {
      if (typeof child.stderr.setEncoding === "function") child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk) => {
        if (!entry.exited) this._emitData(terminalId, chunk);
      });
      child.stderr.on("error", () => {});
    }
    if (child.stdin) {
      child.stdin.on("error", () => {});
    }
    child.on("error", (err) => {
      if (!entry.exited) {
        this._emitData(terminalId, `\r\n[terminal error] ${err && err.message ? err.message : String(err)}\r\n`);
      }
      this._finalizeEntry(entry, null, null);
    });
    child.on("exit", (code, signal) => {
      this._finalizeEntry(entry, code, signal);
    });

    return {
      terminalId,
      pid: entry.pid,
      cwd: targetCwd,
      mode: "remote-pipe",
      cols: resolvedCols,
      rows: resolvedRows,
    };
  }

  write({ terminalId, data } = {}) {
    const entry = this._resolveEntry(terminalId);
    if (typeof data !== "string") {
      throw makeCodedError("terminal/write requires data to be a string", "INVALID_INPUT", { rpcCode: -32602 });
    }
    if (entry.exited || !entry.proc.stdin || entry.proc.stdin.destroyed || !entry.proc.stdin.writable) {
      throw makeCodedError(`Terminal is closed: ${entry.terminalId}`, "TERMINAL_CLOSED");
    }
    entry.proc.stdin.write(data, "utf8");
    return { ok: true, terminalId: entry.terminalId };
  }

  resize({ terminalId, cols, rows } = {}) {
    const entry = this._resolveEntry(terminalId);
    const nextCols = clampDim(cols, entry.cols, MAX_COLS);
    const nextRows = clampDim(rows, entry.rows, MAX_ROWS);
    entry.cols = nextCols;
    entry.rows = nextRows;
    return {
      ok: true,
      terminalId: entry.terminalId,
      cols: nextCols,
      rows: nextRows,
      mode: "remote-pipe",
      resized: false,
    };
  }

  kill({ terminalId } = {}) {
    const entry = this._resolveEntry(terminalId);
    this._terminateEntry(entry);
    return { ok: true, terminalId: entry.terminalId };
  }

  get(terminalId) {
    if (typeof terminalId !== "string" || !terminalId.trim()) return undefined;
    const entry = this._terminals.get(terminalId.trim());
    if (!entry) return undefined;
    return {
      terminalId: entry.terminalId,
      pid: entry.pid,
      cwd: entry.cwd,
      mode: entry.mode,
      cols: entry.cols,
      rows: entry.rows,
      createdAt: entry.createdAt,
    };
  }

  list() {
    const out = [];
    for (const entry of this._terminals.values()) {
      out.push({
        terminalId: entry.terminalId,
        pid: entry.pid,
        cwd: entry.cwd,
        mode: entry.mode,
        cols: entry.cols,
        rows: entry.rows,
        createdAt: entry.createdAt,
      });
    }
    return out;
  }

  killAll() {
    const entries = Array.from(this._terminals.values());
    if (entries.length === 0) {
      return Promise.resolve();
    }
    const waitPromises = entries.map((entry) => {
      if (entry.exited) return Promise.resolve();
      const promise = new Promise((resolve) => {
        const timer = setTimeout(() => {
          resolve();
        }, this._killGraceMs + 400);
        if (typeof timer.unref === "function") timer.unref();
        entry.exitWaiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
      this._terminateEntry(entry);
      return promise;
    });
    return Promise.all(waitPromises).then(() => undefined);
  }
}

module.exports = {
  RemoteTerminalManager,
  resolveSafeRemoteCwd,
  DEFAULT_COLS,
  DEFAULT_ROWS,
  DEFAULT_KILL_GRACE_MS,
  DEFAULT_TERM,
};
