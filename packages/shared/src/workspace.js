"use strict";

function getHomeDir(explicitHome) {
  if (typeof explicitHome === "string" && explicitHome.trim()) {
    return explicitHome.trim();
  }
  if (typeof process !== "undefined" && process && process.env) {
    const env = process.env;
    if (env.HOME) return env.HOME;
    if (env.USERPROFILE) return env.USERPROFILE;
    if (env.HOMEDRIVE && env.HOMEPATH) return env.HOMEDRIVE + env.HOMEPATH;
  }
  return "";
}

function stripTrailingSlashes(p) {
  if (p === "/" || p === "//") return p;
  if (/^[A-Za-z]:\/$/.test(p)) return p;
  return p.replace(/\/+$/, "");
}

function resolveDotSegments(p) {
  let prefix = "";
  let rest = p;

  if (/^[A-Za-z]:\//.test(rest)) {
    prefix = rest.slice(0, 3); // e.g. "C:/"
    rest = rest.slice(3);
  } else if (/^\/\/[^/]/.test(rest)) {
    // UNC path: //server/share/...
    const m = rest.match(/^\/\/[^/]+\/[^/]+\/?/);
    if (m) {
      prefix = m[0].endsWith("/") ? m[0] : m[0] + "/";
      rest = rest.slice(m[0].length);
    } else {
      prefix = "//";
      rest = rest.slice(2);
    }
  } else if (rest.startsWith("/")) {
    prefix = "/";
    rest = rest.slice(1);
  }

  const isAbsolute = prefix.length > 0;
  const parts = rest.split("/");
  const stack = [];

  for (const part of parts) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (stack.length > 0 && stack[stack.length - 1] !== "..") {
        stack.pop();
      } else if (!isAbsolute) {
        stack.push("..");
      }
      continue;
    }
    stack.push(part);
  }

  if (isAbsolute) {
    if (stack.length === 0) {
      return prefix === "//" ? "//" : stripTrailingSlashes(prefix);
    }
    return stripTrailingSlashes(prefix + stack.join("/"));
  }

  return stack.length === 0 ? "." : stack.join("/");
}

/**
 * Normalize a local workspace path across POSIX and Windows formats without Node built-ins.
 * Handles empty/nullish values, backslashes, leading `~`, repeated slashes, dot segments,
 * and trailing slashes (while preserving `/`, `C:/`, and UNC root prefixes).
 */
function normalizeWorkspacePath(input, homeDir) {
  if (typeof input !== "string") return "";
  const trimmed = input.trim();
  if (!trimmed) return "";

  let p = trimmed.replace(/\\/g, "/");

  if (/^~(?=$|\/)/.test(p)) {
    const home = getHomeDir(homeDir);
    if (home) {
      const normalizedHome = stripTrailingSlashes(home.replace(/\\/g, "/").replace(/\/+/g, "/"));
      p = normalizedHome === "/" ? p.slice(1) || "/" : normalizedHome + p.slice(1);
    }
  }

  // Collapse duplicate slashes while keeping a valid leading UNC "//server".
  if (/^\/\/[^/]/.test(p)) {
    p = "//" + p.slice(2).replace(/\/+/g, "/");
  } else {
    p = p.replace(/\/+/g, "/");
  }

  // Preserve bare Windows drive like "C:" -> "C:/"
  if (/^[A-Za-z]:$/.test(p)) {
    return p + "/";
  }

  // Preserve single "~" or "~/..." when no home dir is available (e.g. browser runtime).
  if (p === "~") return "~";
  if (p.startsWith("~/")) {
    const tail = resolveDotSegments(p.slice(2));
    return tail === "." ? "~" : stripTrailingSlashes(`~/${tail}`);
  }

  return stripTrailingSlashes(resolveDotSegments(p));
}

/**
 * Derive a stable workspace key from a string path/key or a WorkspaceScope object.
 * Rule: `workspaceIdentity?.trim() || normalizeWorkspacePath(workspacePath)`.
 */
function workspaceKey(scope) {
  if (typeof scope === "string") {
    return normalizeWorkspacePath(scope);
  }
  if (!scope || typeof scope !== "object") {
    return "";
  }
  const identity = typeof scope.workspaceIdentity === "string" ? scope.workspaceIdentity.trim() : "";
  if (identity) return identity;
  return normalizeWorkspacePath(scope.workspacePath);
}

/**
 * Create a normalized local WorkspaceScope.
 */
function createLocalScope(workspacePath) {
  return {
    kind: "local",
    workspacePath: normalizeWorkspacePath(workspacePath),
  };
}

/**
 * Compare two workspace scopes (or strings) by canonical workspaceKey.
 * Empty/invalid scopes never match.
 */
function isSameScope(a, b) {
  const ka = workspaceKey(a);
  const kb = workspaceKey(b);
  return ka.length > 0 && ka === kb;
}

module.exports = {
  normalizeWorkspacePath,
  workspaceKey,
  createLocalScope,
  isSameScope,
};
