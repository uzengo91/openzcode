"use strict";

const { spawn, execFile } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { resolveSafeWorkspacePath } = require("./platform-service");

const DEFAULT_COLS = 80;
const DEFAULT_ROWS = 24;
const MAX_COLS = 1000;
const MAX_ROWS = 500;
const DEFAULT_KILL_GRACE_MS = 500;
const MAX_TERMINALS_DEFAULT = 32;

let cachedPtyProbe = false;
let cachedPtyModule = null;

function makeCodedError(message, code, extra = {}) {
  const err = new Error(message);
  err.code = code;
  Object.assign(err, extra);
  return err;
}

function tryLoadNodePty() {
  if (cachedPtyProbe) return cachedPtyModule;
  cachedPtyProbe = true;
  try {
    // Optional dependency: zero mandatory native build requirement.
    // eslint-disable-next-line global-require, import/no-extraneous-dependencies
    const mod = require("node-pty");
    if (mod && typeof mod.spawn === "function") {
      cachedPtyModule = mod;
    }
  } catch {
    cachedPtyModule = null;
  }
  return cachedPtyModule;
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
    throw makeCodedError("Terminal dimension must be a finite number", "INVALID_DIMENSIONS");
  }
  const n = Math.floor(value);
  if (n < 1) {
    throw makeCodedError("Terminal dimension must be >= 1", "INVALID_DIMENSIONS");
  }
  return Math.min(n, max);
}

function resolveDefaultShell(explicitShell, explicitArgs, defaultShell) {
  const raw =
    typeof explicitShell === "string" && explicitShell.trim()
      ? explicitShell.trim()
      : typeof defaultShell === "string" && defaultShell.trim()
        ? defaultShell.trim()
        : "";

  if (process.platform === "win32") {
    const shell = raw || process.env.ComSpec || "cmd.exe";
    const base = path.basename(shell).toLowerCase();
    let args = [];
    if (Array.isArray(explicitArgs)) {
      args = explicitArgs.map(String);
    } else if (base.includes("powershell") || base === "pwsh.exe" || base === "pwsh") {
      args = ["-NoLogo"];
    }
    return { shell, args };
  }

  let shell = raw;
  if (!shell) {
    const envShell = process.env.SHELL;
    if (typeof envShell === "string" && envShell.trim() && fs.existsSync(envShell.trim())) {
      shell = envShell.trim();
    } else {
      shell = "/bin/sh";
    }
  }
  let args = [];
  if (Array.isArray(explicitArgs)) {
    args = explicitArgs.map(String);
  } else {
    const base = path.basename(shell).toLowerCase();
    if (base === "sh" || base === "bash" || base === "zsh" || base === "dash" || base === "ksh" || base === "fish") {
      args = ["-i"];
    }
  }
  return { shell, args };
}

function resolveSafeTerminalCwd(rootWorkspace, cwd) {
  if (typeof rootWorkspace !== "string" || !rootWorkspace.trim()) {
    throw makeCodedError("workspacePath must be a non-empty string", "INVALID_WORKSPACE");
  }
  const rootReal = resolveSafeWorkspacePath(rootWorkspace, ".");
  let safeCwd;
  if (cwd === undefined || cwd === null || cwd === "" || cwd === ".") {
    safeCwd = rootReal;
  } else {
    if (typeof cwd !== "string") {
      throw makeCodedError("cwd must be a string", "INVALID_PATH");
    }
    try {
      safeCwd = resolveSafeWorkspacePath(rootWorkspace, cwd);
    } catch (err) {
      // Allow an absolute cwd that already resolved symlinks inside rootReal (e.g. macOS /private/var).
      if (path.isAbsolute(cwd) && rootReal !== path.resolve(rootWorkspace)) {
        safeCwd = resolveSafeWorkspacePath(rootReal, cwd);
      } else {
        throw err;
      }
    }
  }
  let stat;
  try {
    stat = fs.statSync(safeCwd);
  } catch (err) {
    if (err && err.code === "ENOENT") {
      throw makeCodedError(`Terminal cwd does not exist: ${cwd || "."}`, "ENOENT");
    }
    throw err;
  }
  if (!stat.isDirectory()) {
    throw makeCodedError(`Terminal cwd is not a directory: ${cwd || "."}`, "ENOTDIR");
  }
  return { rootReal, safeCwd };
}

function buildTerminalEnv(extraEnv) {
  const env = { ...process.env };
  if (extraEnv && typeof extraEnv === "object" && !Array.isArray(extraEnv)) {
    for (const [key, value] of Object.entries(extraEnv)) {
      if (typeof value === "string") {
        env[key] = value;
      }
    }
  }
  if (!env.TERM) {
    env.TERM = "xterm-256color";
  }
  return env;
}

function sendSignalToEntry(entry, signal) {
  if (entry.mode === "pty") {
    try {
      entry.proc.kill(signal);
    } catch {
      try {
        entry.proc.kill();
      } catch {}
    }
    return;
  }
  const child = entry.proc;
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === "win32") {
    if (signal === "SIGKILL" && child.pid) {
      try {
        execFile("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true }, () => {});
        return;
      } catch {
        // Fallback to child.kill below.
      }
    }
    try {
      child.kill(signal);
    } catch {}
    return;
  }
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
 * Built-in terminal manager with zero mandatory native dependencies.
 * - Uses optional `node-pty` (`mode: "pty"`) when installed and usable.
 * - Gracefully falls back to `child_process.spawn` (`mode: "pipe"`) otherwise.
 * - Enforces workspace containment on `cwd`, per-workspace/owner `terminalId` isolation,
 *   and process-group teardown on `kill` / `killAll`.
 */
class TerminalManager {
  constructor(options = {}) {
    this.workspacePath =
      typeof options.workspacePath === "string" && options.workspacePath.trim()
        ? path.resolve(options.workspacePath)
        : null;
    this._ptyModuleOption = options.ptyModule;
    this._defaultShell = options.defaultShell || null;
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

  _getPtyModule() {
    if (this._ptyModuleOption !== undefined) {
      return this._ptyModuleOption && typeof this._ptyModuleOption.spawn === "function"
        ? this._ptyModuleOption
        : null;
    }
    return tryLoadNodePty();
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

  _resolveOwnedEntry(terminalId, { ownerId, workspacePath } = {}) {
    if (typeof terminalId !== "string" || !terminalId.trim()) {
      throw makeCodedError("terminalId must be a non-empty string", "INVALID_TERMINAL_ID");
    }
    const id = terminalId.trim();
    const entry = this._terminals.get(id);
    if (!entry) {
      throw makeCodedError(`Terminal not found: ${id}`, "TERMINAL_NOT_FOUND");
    }
    if (ownerId !== undefined && ownerId !== null && entry.ownerId !== ownerId) {
      throw makeCodedError(`Terminal not found: ${id}`, "TERMINAL_NOT_FOUND");
    }
    if (workspacePath !== undefined && workspacePath !== null) {
      const expectedRoot = resolveSafeWorkspacePath(String(workspacePath), ".");
      if (entry.workspacePath !== expectedRoot) {
        throw makeCodedError(`Terminal not found: ${id}`, "TERMINAL_NOT_FOUND");
      }
    } else if (this.workspacePath !== null) {
      const boundRoot = resolveSafeWorkspacePath(this.workspacePath, ".");
      if (entry.workspacePath !== boundRoot) {
        throw makeCodedError(`Terminal not found: ${id}`, "TERMINAL_NOT_FOUND");
      }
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
      if (entry.mode === "pipe" && entry.proc && entry.proc.stdin && !entry.proc.stdin.destroyed) {
        try {
          entry.proc.stdin.end();
        } catch {}
      }
      // Interactive POSIX shells (bash/sh -i) ignore SIGTERM by default; SIGHUP exits them cleanly.
      const firstSignal = process.platform === "win32" ? "SIGTERM" : "SIGHUP";
      sendSignalToEntry(entry, firstSignal);
      if (process.platform !== "win32" && entry.mode === "pipe" && !entry.exited) {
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

  create({ cwd, cols, rows, shell, args, env, workspacePath, ownerId } = {}) {
    if (this._terminals.size >= this._maxTerminals) {
      throw makeCodedError(`Maximum terminal limit (${this._maxTerminals}) reached`, "TERMINAL_LIMIT_REACHED");
    }

    // Authoritative workspacePath configured on the manager cannot be overridden by callers.
    const rootWorkspace =
      this.workspacePath || (typeof workspacePath === "string" && workspacePath.trim() ? path.resolve(workspacePath) : null);
    const { rootReal, safeCwd } = resolveSafeTerminalCwd(rootWorkspace, cwd);
    const resolvedCols = clampDim(cols, DEFAULT_COLS, MAX_COLS);
    const resolvedRows = clampDim(rows, DEFAULT_ROWS, MAX_ROWS);
    const { shell: shellBin, args: shellArgs } = resolveDefaultShell(shell, args, this._defaultShell);
    const childEnv = buildTerminalEnv(env);
    const terminalId = generateTerminalId();
    const resolvedOwnerId = typeof ownerId === "string" && ownerId.trim() ? ownerId.trim() : null;

    const pty = this._getPtyModule();
    if (pty) {
      try {
        const proc = pty.spawn(shellBin, shellArgs, {
          name: childEnv.TERM || "xterm-256color",
          cols: resolvedCols,
          rows: resolvedRows,
          cwd: safeCwd,
          env: childEnv,
        });
        const entry = {
          terminalId,
          pid: proc.pid ?? null,
          cwd: safeCwd,
          workspacePath: rootReal,
          ownerId: resolvedOwnerId,
          mode: "pty",
          cols: resolvedCols,
          rows: resolvedRows,
          proc,
          detached: false,
          createdAt: Date.now(),
          killing: false,
          exited: false,
          killTimer: null,
          exitWaiters: [],
        };
        this._terminals.set(terminalId, entry);

        if (typeof proc.onData === "function") {
          proc.onData((data) => {
            if (!entry.exited) this._emitData(terminalId, data);
          });
        }
        if (typeof proc.onExit === "function") {
          proc.onExit((ev) => {
            const code = ev && typeof ev === "object" ? ev.exitCode : null;
            const signal = ev && typeof ev === "object" && ev.signal ? String(ev.signal) : null;
            this._finalizeEntry(entry, code ?? null, signal);
          });
        }

        return {
          terminalId,
          pid: entry.pid,
          cwd: safeCwd,
          mode: "pty",
          cols: resolvedCols,
          rows: resolvedRows,
        };
      } catch {
        // Fall through to child_process.spawn pipe mode.
      }
    }

    const detached = process.platform !== "win32";
    const child = spawn(shellBin, shellArgs, {
      cwd: safeCwd,
      env: childEnv,
      stdio: ["pipe", "pipe", "pipe"],
      detached,
      windowsHide: true,
    });

    const entry = {
      terminalId,
      pid: child.pid ?? null,
      cwd: safeCwd,
      workspacePath: rootReal,
      ownerId: resolvedOwnerId,
      mode: "pipe",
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
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk) => {
        if (!entry.exited) this._emitData(terminalId, chunk);
      });
      child.stdout.on("error", () => {});
    }
    if (child.stderr) {
      child.stderr.setEncoding("utf8");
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
      cwd: safeCwd,
      mode: "pipe",
      cols: resolvedCols,
      rows: resolvedRows,
    };
  }

  write({ terminalId, data, ownerId, workspacePath } = {}) {
    const entry = this._resolveOwnedEntry(terminalId, { ownerId, workspacePath });
    if (typeof data !== "string") {
      throw makeCodedError("terminal/write requires data to be a string", "INVALID_INPUT");
    }
    if (entry.exited) {
      throw makeCodedError(`Terminal is closed: ${entry.terminalId}`, "TERMINAL_CLOSED");
    }
    if (entry.mode === "pty") {
      entry.proc.write(data);
    } else {
      if (!entry.proc.stdin || entry.proc.stdin.destroyed || !entry.proc.stdin.writable) {
        throw makeCodedError(`Terminal stdin is closed: ${entry.terminalId}`, "TERMINAL_CLOSED");
      }
      entry.proc.stdin.write(data, "utf8");
    }
    return { ok: true, terminalId: entry.terminalId };
  }

  resize({ terminalId, cols, rows, ownerId, workspacePath } = {}) {
    const entry = this._resolveOwnedEntry(terminalId, { ownerId, workspacePath });
    const nextCols = clampDim(cols, entry.cols, MAX_COLS);
    const nextRows = clampDim(rows, entry.rows, MAX_ROWS);
    entry.cols = nextCols;
    entry.rows = nextRows;

    let resized = false;
    if (entry.mode === "pty" && typeof entry.proc.resize === "function") {
      try {
        entry.proc.resize(nextCols, nextRows);
        resized = true;
      } catch {
        resized = false;
      }
    }
    return {
      ok: true,
      terminalId: entry.terminalId,
      cols: nextCols,
      rows: nextRows,
      mode: entry.mode,
      resized,
    };
  }

  kill({ terminalId, ownerId, workspacePath } = {}) {
    const entry = this._resolveOwnedEntry(terminalId, { ownerId, workspacePath });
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
      workspacePath: entry.workspacePath,
      ownerId: entry.ownerId,
      mode: entry.mode,
      cols: entry.cols,
      rows: entry.rows,
      createdAt: entry.createdAt,
    };
  }

  list({ ownerId, workspacePath } = {}) {
    let expectedRoot = null;
    if (workspacePath !== undefined && workspacePath !== null) {
      expectedRoot = resolveSafeWorkspacePath(String(workspacePath), ".");
    } else if (this.workspacePath !== null) {
      expectedRoot = resolveSafeWorkspacePath(this.workspacePath, ".");
    }

    const out = [];
    for (const entry of this._terminals.values()) {
      if (ownerId !== undefined && ownerId !== null && entry.ownerId !== ownerId) continue;
      if (expectedRoot !== null && entry.workspacePath !== expectedRoot) continue;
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
  TerminalManager,
  tryLoadNodePty,
  DEFAULT_COLS,
  DEFAULT_ROWS,
  DEFAULT_KILL_GRACE_MS,
};
