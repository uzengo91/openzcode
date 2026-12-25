// OS-level command sandbox abstraction for bash execution and goal verification.
// Probes platform sandbox backends (Linux bwrap, macOS sandbox-exec) with real
// execution checks and caches the result. Degrades gracefully to "restricted"
// (cwd restriction + interactive approval gates) when unavailable.
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { normalizeMode } = require("./shared-ref");

let cachedSandbox = null;

function isSandboxEnabled(config = {}, env = process.env) {
  if (config && config.sandboxEnabled === false) return false;
  const raw = String(env?.OPENZCODE_DISABLE_SANDBOX ?? "").trim().toLowerCase();
  if (raw === "1" || raw === "true" || raw === "yes") return false;
  return true;
}

function defaultProbe(binary, args) {
  execFileSync(binary, args, {
    stdio: "ignore",
    timeout: 3000,
    windowsHide: true,
  });
}

function safeRealpath(targetPath) {
  const resolved = path.resolve(targetPath);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function escapeSbplString(value) {
  return String(value)
    .replace(/\0/g, "")
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\r/g, "")
    .replace(/\n/g, "");
}

function detectSandbox({
  forceRefresh = false,
  platform = process.platform,
  env = process.env,
  probeFn = null,
} = {}) {
  const useCache = !forceRefresh && platform === process.platform && env === process.env && !probeFn;
  if (useCache && cachedSandbox) return cachedSandbox;

  const probe = probeFn || defaultProbe;
  let result;

  if (platform === "linux") {
    const testArgs = ["--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--", "/bin/true"];
    try {
      probe("bwrap", testArgs);
      result = {
        platform: "linux",
        backend: "bwrap",
        available: true,
        binary: "bwrap",
      };
    } catch (err) {
      const code = err?.code || "";
      const detail = code === "ENOENT"
        ? "bwrap not installed"
        : `bwrap unavailable (${err?.message || "probe failed"})`;
      result = {
        platform: "linux",
        backend: "restricted",
        available: false,
        reason: detail,
      };
    }
  } else if (platform === "darwin") {
    const testArgs = ["-p", "(version 1)(allow default)", "/usr/bin/true"];
    try {
      probe("sandbox-exec", testArgs);
      result = {
        platform: "darwin",
        backend: "sandbox-exec",
        available: true,
        binary: "sandbox-exec",
      };
    } catch (err) {
      const code = err?.code || "";
      const detail = code === "ENOENT"
        ? "sandbox-exec not found"
        : `sandbox-exec unavailable (${err?.message || "probe failed"})`;
      result = {
        platform: "darwin",
        backend: "restricted",
        available: false,
        reason: detail,
      };
    }
  } else {
    result = {
      platform,
      backend: "restricted",
      available: false,
      reason: `OS sandbox not available on ${platform}; using cwd restriction and approval gates`,
    };
  }

  if (useCache) cachedSandbox = result;
  return result;
}

function resetSandboxCache() {
  cachedSandbox = null;
}

function uniquePaths(items) {
  const seen = new Set();
  const out = [];
  for (const raw of items) {
    if (typeof raw !== "string" || !raw.trim()) continue;
    const p = raw.trim();
    if (!seen.has(p)) {
      seen.add(p);
      out.push(p);
    }
  }
  return out;
}

function collectWritableDirs({ workspace, tmpDirs, cacheDirs = [], env = process.env, platform = process.platform }) {
  const defaultTmp = platform === "darwin" ? ["/tmp", "/private/tmp"] : ["/tmp"];
  const extraTmp = Array.isArray(tmpDirs) ? tmpDirs : [];
  const envTmp = typeof env?.TMPDIR === "string" && env.TMPDIR.trim() ? [env.TMPDIR.trim()] : [];
  const resolvedTmp = [];
  for (const dir of uniquePaths([...defaultTmp, ...extraTmp, ...envTmp])) {
    resolvedTmp.push(dir);
    if (platform === "darwin" || fs.existsSync(dir)) {
      const real = safeRealpath(dir);
      if (real !== dir) resolvedTmp.push(real);
    }
  }
  const wsResolved = safeRealpath(workspace);
  const wsRaw = path.resolve(workspace);
  const resolvedCaches = uniquePaths(cacheDirs).map((d) => safeRealpath(d));
  return {
    wsResolved,
    wsRaw,
    tmpList: uniquePaths(resolvedTmp),
    cacheList: uniquePaths(resolvedCaches),
  };
}

function buildSeatbeltProfile({
  workspace,
  mode = "ask",
  tmpDirs,
  cacheDirs = [],
  env = process.env,
} = {}) {
  const normalizedMode = normalizeMode(mode) || "ask";
  const { wsResolved, wsRaw, tmpList, cacheList } = collectWritableDirs({
    workspace: workspace || ".",
    tmpDirs,
    cacheDirs,
    env,
    platform: "darwin",
  });

  const lines = [
    "(version 1)",
    "(allow default)",
    "(deny file-write*)",
    '(allow file-write* (literal "/dev/null") (literal "/dev/stdout") (literal "/dev/stderr") (literal "/dev/tty") (regex #"^/dev/fd/"))',
  ];

  // Grant tmp and cache dirs first.
  for (const dir of uniquePaths([...tmpList, ...cacheList])) {
    lines.push(`(allow file-write* (subpath "${escapeSbplString(dir)}"))`);
  }

  // Last-rule-wins in SBPL: place workspace rule AFTER tmp rules so a workspace
  // located under /tmp stays strictly read-only in plan mode.
  const wsVariants = uniquePaths([wsRaw, wsResolved]);
  if (normalizedMode === "plan") {
    for (const ws of wsVariants) {
      lines.push(`(deny file-write* (subpath "${escapeSbplString(ws)}"))`);
    }
  } else {
    for (const ws of wsVariants) {
      lines.push(`(allow file-write* (subpath "${escapeSbplString(ws)}"))`);
    }
  }

  return lines.join("\n");
}

function buildBwrapArgs({
  workspace,
  mode = "ask",
  tmpDirs,
  cacheDirs = [],
  shell = "/bin/bash",
  command = "",
  env = process.env,
  skipExistsCheck = false,
} = {}) {
  const normalizedMode = normalizeMode(mode) || "ask";
  const ws = safeRealpath(workspace || ".");
  const baseTmp = Array.isArray(tmpDirs) ? tmpDirs : ["/tmp"];
  const envTmp = typeof env?.TMPDIR === "string" && env.TMPDIR.trim() ? [env.TMPDIR.trim()] : [];
  const bindCandidates = uniquePaths([...baseTmp, ...envTmp, ...cacheDirs]);

  const args = [
    "--ro-bind", "/", "/",
    "--dev", "/dev",
    "--proc", "/proc",
    "--die-with-parent",
  ];

  for (const dir of bindCandidates) {
    const resolved = skipExistsCheck ? path.resolve(dir) : safeRealpath(dir);
    if (!skipExistsCheck && !fs.existsSync(resolved)) continue;
    args.push("--bind", resolved, resolved);
  }

  // Mount workspace AFTER tmp binds so plan mode keeps workspace read-only even
  // when workspace lives under /tmp or $TMPDIR.
  if (normalizedMode === "plan") {
    args.push("--ro-bind", ws, ws);
  } else {
    args.push("--bind", ws, ws);
  }

  args.push("--", shell, "-c", String(command));
  return args;
}

function wrapCommand({
  command,
  workspace,
  mode = "ask",
  sandbox = null,
  config = null,
  env = process.env,
  tmpDirs,
  cacheDirs = [],
  shell,
  skipExistsCheck = false,
} = {}) {
  const cmdStr = String(command ?? "");
  const normalizedMode = normalizeMode(mode) || "ask";
  const effectivePlatform = sandbox?.platform || process.platform;
  const isWin = effectivePlatform === "win32";
  const defaultShell = shell || (isWin ? "cmd.exe" : "/bin/bash");
  const rawArgs = isWin ? ["/d", "/s", "/c", cmdStr] : ["-c", cmdStr];

  if (normalizedMode === "full") {
    return {
      wrapped: false,
      backend: "none",
      mode: normalizedMode,
      file: defaultShell,
      args: rawArgs,
      command: cmdStr,
    };
  }

  if (config !== null && !isSandboxEnabled(config, env)) {
    return {
      wrapped: false,
      backend: "disabled",
      mode: normalizedMode,
      reason: "sandbox disabled by config or environment",
      file: defaultShell,
      args: rawArgs,
      command: cmdStr,
    };
  }

  if (config === null && !isSandboxEnabled({}, env)) {
    return {
      wrapped: false,
      backend: "disabled",
      mode: normalizedMode,
      reason: "sandbox disabled by environment",
      file: defaultShell,
      args: rawArgs,
      command: cmdStr,
    };
  }

  const sb = sandbox || detectSandbox({ env });
  if (!sb || !sb.available || sb.backend === "restricted") {
    return {
      wrapped: false,
      backend: "restricted",
      mode: normalizedMode,
      reason: sb?.reason || "sandbox unavailable",
      file: defaultShell,
      args: rawArgs,
      command: cmdStr,
    };
  }

  if (sb.backend === "bwrap") {
    const args = buildBwrapArgs({
      workspace,
      mode: normalizedMode,
      tmpDirs,
      cacheDirs,
      shell: defaultShell,
      command: cmdStr,
      env,
      skipExistsCheck,
    });
    return {
      wrapped: true,
      backend: "bwrap",
      mode: normalizedMode,
      file: sb.binary || "bwrap",
      args,
      command: cmdStr,
    };
  }

  if (sb.backend === "sandbox-exec") {
    const profile = buildSeatbeltProfile({
      workspace,
      mode: normalizedMode,
      tmpDirs,
      cacheDirs,
      env,
    });
    return {
      wrapped: true,
      backend: "sandbox-exec",
      mode: normalizedMode,
      file: sb.binary || "sandbox-exec",
      args: ["-p", profile, defaultShell, "-c", cmdStr],
      profile,
      command: cmdStr,
    };
  }

  return {
    wrapped: false,
    backend: "restricted",
    mode: normalizedMode,
    reason: `unknown sandbox backend: ${String(sb.backend)}`,
    file: defaultShell,
    args: rawArgs,
    command: cmdStr,
  };
}

function getSandboxStatus({ config = {}, env = process.env, forceRefresh = false } = {}) {
  const sb = detectSandbox({ forceRefresh, env });
  const status = {
    platform: sb.platform,
    backend: sb.backend,
    available: !!sb.available,
    enabled: isSandboxEnabled(config, env),
  };
  if (sb.reason) status.reason = sb.reason;
  return status;
}

module.exports = {
  detectSandbox,
  resetSandboxCache,
  isSandboxEnabled,
  buildSeatbeltProfile,
  buildBwrapArgs,
  wrapCommand,
  getSandboxStatus,
  escapeSbplString,
};
