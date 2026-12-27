"use strict";

const { execFile } = require("node:child_process");
const path = require("node:path");
const { promisify } = require("node:util");
const { LOCAL_PLATFORM_METHODS, PLATFORM_METHODS } = require("../shared-ref");
const {
  DEFAULT_EXCLUDE_DIRS,
  DEFAULT_FS_LIST_DEPTH,
  DEFAULT_FS_LIST_MAX_ENTRIES,
  DEFAULT_MAX_BYTES,
} = require("../platform-service");
const {
  parseWorkspaceScope,
  normalizeRemotePath,
  quotePosixArg,
  buildRemoteExecSpec,
} = require("./remote-scope");
const { RemoteTerminalManager } = require("./remote-terminal");

const execFileAsync = promisify(execFile);

const MAX_FS_LIST_ENTRIES = 5_000;
const MAX_FS_LIST_DEPTH = 10;
const MAX_READ_BYTES = 16 * 1024 * 1024;
const DEFAULT_REMOTE_TIMEOUT_MS = 15_000;
const EXCLUDE_NAME_RE = /^[A-Za-z0-9._-]+$/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

const REMOTE_ERR_PREFIX = "OPENZCODE_ERR:";
const REMOTE_META_PREFIX = "OPENZCODE_META:";

const FS_READ_SCRIPT =
  'root="$1"; target="$2"; limit="$3"; ' +
  'if [ ! -e "$target" ]; then printf "OPENZCODE_ERR:ENOENT\\n"; exit 0; fi; ' +
  'if [ -d "$target" ]; then printf "OPENZCODE_ERR:EISDIR\\n"; exit 0; fi; ' +
  'if command -v realpath >/dev/null 2>&1; then ' +
  'rroot=$(realpath "$root" 2>/dev/null) || rroot="$root"; ' +
  'rtarget=$(realpath "$target" 2>/dev/null) || rtarget="$target"; ' +
  'if [ "$rroot" != "/" ]; then case "$rtarget" in "$rroot"|"$rroot"/*) ;; *) printf "OPENZCODE_ERR:PATH_OUTSIDE_WORKSPACE\\n"; exit 0 ;; esac; fi; ' +
  'elif command -v readlink >/dev/null 2>&1; then ' +
  'rroot=$(readlink -f "$root" 2>/dev/null) || rroot="$root"; ' +
  'rtarget=$(readlink -f "$target" 2>/dev/null) || rtarget="$target"; ' +
  'if [ "$rroot" != "/" ]; then case "$rtarget" in "$rroot"|"$rroot"/*) ;; *) printf "OPENZCODE_ERR:PATH_OUTSIDE_WORKSPACE\\n"; exit 0 ;; esac; fi; ' +
  'fi; ' +
  'size=$(wc -c < "$target" | tr -d "[:space:]"); ' +
  'printf "OPENZCODE_META:%s\\n" "$size"; ' +
  'head -c "$limit" -- "$target"';

function makeCodedError(message, code, extra = {}) {
  const err = new Error(message);
  err.code = code;
  Object.assign(err, extra);
  return err;
}

function buildFsListScript(excludeNames, includeHidden) {
  const pruneTerms = [];
  if (!includeHidden) {
    pruneTerms.push("-name", "'.*'");
  }
  for (const name of excludeNames) {
    if (!EXCLUDE_NAME_RE.test(name)) {
      throw makeCodedError(`Invalid exclude directory name: ${name}`, "INVALID_PARAMS", { rpcCode: -32602 });
    }
    pruneTerms.push("-name", quotePosixArg(name));
  }
  const pruneExpr =
    pruneTerms.length > 0
      ? `\\( ${pruneTerms.reduce((acc, item, idx) => {
          if (idx > 0 && idx % 2 === 0) acc.push("-o");
          acc.push(item);
          return acc;
        }, []).join(" ")} \\) -prune -o -print0`
      : "-print0";

  const itemScript =
    'root="$1"; rroot="$2"; limit="$3"; shift 3; ' +
    'count=0; ' +
    'for p do ' +
    '[ -e "$p" ] || continue; ' +
    'if [ "$rroot" != "/" ]; then ' +
    'if command -v realpath >/dev/null 2>&1; then ' +
    'if ! rp=$(realpath -- "$p" 2>/dev/null; s=$?; printf x; exit "$s"); then continue; fi; ' +
    'rp="${rp%x}"; rp="${rp%?}"; ' +
    'case "$rp" in "$rroot"|"$rroot"/*) ;; *) continue ;; esac; ' +
    'elif command -v readlink >/dev/null 2>&1; then ' +
    'if ! rp=$(readlink -f -- "$p" 2>/dev/null; s=$?; printf x; exit "$s"); then continue; fi; ' +
    'rp="${rp%x}"; rp="${rp%?}"; ' +
    'case "$rp" in "$rroot"|"$rroot"/*) ;; *) continue ;; esac; ' +
    'fi; fi; ' +
    'if [ "$count" -ge "$limit" ]; then printf "T\\0%s\\0%s\\0" "1" ""; exit 255; fi; ' +
    'if [ "$root" = "/" ]; then rel="${p#/}"; else rel="${p#"$root"/}"; fi; ' +
    'if [ -d "$p" ]; then printf "D\\0%s\\0%s\\0" "0" "$rel"; count=$((count + 1)); ' +
    'elif [ -f "$p" ]; then sz=$(wc -c < "$p" 2>/dev/null | tr -d "[:space:]"); [ -n "$sz" ] || sz=0; printf "F\\0%s\\0%s\\0" "$sz" "$rel"; count=$((count + 1)); ' +
    'fi; done';

  return (
    'root="$1"; start="$2"; max_depth="$3"; limit="$4"; ' +
    'if [ ! -e "$start" ]; then printf "OPENZCODE_ERR:ENOENT\\n"; exit 0; fi; ' +
    'if [ ! -d "$start" ]; then printf "OPENZCODE_ERR:ENOTDIR\\n"; exit 0; fi; ' +
    'rroot="$root"; ' +
    'if command -v realpath >/dev/null 2>&1; then ' +
    'if ! rroot=$(realpath "$root" 2>/dev/null; s=$?; printf x; exit "$s"); then rroot="$root"; else rroot="${rroot%x}"; rroot="${rroot%?}"; fi; ' +
    'if ! rstart=$(realpath "$start" 2>/dev/null; s=$?; printf x; exit "$s"); then rstart="$start"; else rstart="${rstart%x}"; rstart="${rstart%?}"; fi; ' +
    'if [ "$rroot" != "/" ]; then case "$rstart" in "$rroot"|"$rroot"/*) ;; *) printf "OPENZCODE_ERR:PATH_OUTSIDE_WORKSPACE\\n"; exit 0 ;; esac; fi; ' +
    'elif command -v readlink >/dev/null 2>&1; then ' +
    'if ! rroot=$(readlink -f "$root" 2>/dev/null; s=$?; printf x; exit "$s"); then rroot="$root"; else rroot="${rroot%x}"; rroot="${rroot%?}"; fi; ' +
    'if ! rstart=$(readlink -f "$start" 2>/dev/null; s=$?; printf x; exit "$s"); then rstart="$start"; else rstart="${rstart%x}"; rstart="${rstart%?}"; fi; ' +
    'if [ "$rroot" != "/" ]; then case "$rstart" in "$rroot"|"$rroot"/*) ;; *) printf "OPENZCODE_ERR:PATH_OUTSIDE_WORKSPACE\\n"; exit 0 ;; esac; fi; ' +
    'fi; ' +
    `find "$start" -mindepth 1 -maxdepth "$max_depth" ${pruneExpr} | ` +
    `xargs -0 sh -c ${quotePosixArg(itemScript)} openzcode-fs-item "$root" "$rroot" "$limit" || true`
  );
}

function resolveRemoteRelPath(workspacePath, relPath = ".") {
  const root = normalizeRemotePath(workspacePath);
  if (relPath === undefined || relPath === null || relPath === "" || relPath === ".") {
    return { absPath: root, relPosix: "." };
  }
  if (typeof relPath !== "string") {
    throw makeCodedError("path must be a string", "INVALID_PATH", { rpcCode: -32602 });
  }
  if (CONTROL_CHAR_RE.test(relPath)) {
    throw makeCodedError("path cannot contain control characters or null bytes", "INVALID_PATH", { rpcCode: -32602 });
  }
  if (relPath.includes("\\")) {
    throw makeCodedError("path cannot contain backslashes", "INVALID_PATH", { rpcCode: -32602 });
  }
  if (relPath.split("/").includes("..")) {
    throw makeCodedError(`Path escapes workspace root: ${relPath}`, "PATH_OUTSIDE_WORKSPACE");
  }
  const targetAbs = relPath.startsWith("/")
    ? path.posix.resolve(relPath)
    : path.posix.resolve(root, relPath);
  const rel = path.posix.relative(root, targetAbs);
  if (rel.startsWith("..") || path.posix.isAbsolute(rel)) {
    throw makeCodedError(`Path escapes workspace root: ${relPath}`, "PATH_OUTSIDE_WORKSPACE");
  }
  return {
    absPath: targetAbs,
    relPosix: rel === "" ? "." : rel,
  };
}

function sliceUtf8Safe(buf, maxBytes) {
  if (buf.length <= maxBytes) {
    return { text: buf.toString("utf8"), truncated: false };
  }
  let end = maxBytes;
  if (end > 0 && (buf[end] & 0xc0) === 0x80) {
    let lead = end - 1;
    while (lead >= 0 && lead >= end - 4 && (buf[lead] & 0xc0) === 0x80) {
      lead -= 1;
    }
    if (lead >= 0) {
      const first = buf[lead];
      let seqLen = 1;
      if ((first & 0xe0) === 0xc0) seqLen = 2;
      else if ((first & 0xf0) === 0xe0) seqLen = 3;
      else if ((first & 0xf8) === 0xf0) seqLen = 4;
      if (lead + seqLen > end) {
        end = lead;
      }
    }
  }
  return { text: buf.subarray(0, end).toString("utf8"), truncated: true };
}

function isNotGitRepoError(err) {
  const stderr = err && err.stderr ? String(err.stderr) : "";
  const message = err && err.message ? String(err.message) : "";
  return /not a git repository/i.test(stderr) || /not a git repository/i.test(message);
}

function unquoteGitPath(raw) {
  if (!raw.startsWith('"') || !raw.endsWith('"')) return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return raw.slice(1, -1);
  }
}

function parseGitStatusPorcelain(output) {
  const lines = String(output || "").split(/\r?\n/);
  let branch = null;
  let ahead = 0;
  let behind = 0;
  const files = [];

  for (const line of lines) {
    if (!line) continue;
    if (line.startsWith("## ")) {
      const header = line.slice(3).trim();
      const noCommitsMatch = header.match(/^No commits yet on (.+)$/);
      if (noCommitsMatch) {
        branch = noCommitsMatch[1].trim();
        continue;
      }
      if (header.startsWith("HEAD (no branch)")) {
        branch = "HEAD";
        continue;
      }
      const bracketMatch = header.match(/\s+\[([^\]]+)\]$/);
      const refPart = bracketMatch ? header.slice(0, bracketMatch.index).trim() : header;
      const dotsIdx = refPart.indexOf("...");
      branch = dotsIdx >= 0 ? refPart.slice(0, dotsIdx) : refPart;
      if (bracketMatch) {
        const info = bracketMatch[1];
        const aheadMatch = info.match(/ahead (\d+)/);
        const behindMatch = info.match(/behind (\d+)/);
        if (aheadMatch) ahead = Number(aheadMatch[1]);
        if (behindMatch) behind = Number(behindMatch[1]);
      }
      continue;
    }

    if (line.length < 4) continue;
    const status = line.slice(0, 2);
    const index = status[0];
    const workingTree = status[1];
    const rest = line.slice(3);
    const renameIdx = rest.indexOf(" -> ");
    if (renameIdx >= 0 && (index === "R" || index === "C")) {
      files.push({
        path: unquoteGitPath(rest.slice(renameIdx + 4)),
        origPath: unquoteGitPath(rest.slice(0, renameIdx)),
        status,
        index,
        workingTree,
        untracked: false,
      });
    } else {
      files.push({
        path: unquoteGitPath(rest),
        status,
        index,
        workingTree,
        untracked: status === "??",
      });
    }
  }

  return { isRepo: true, branch, ahead, behind, files };
}

function runExecFile(execFileImpl, cmd, args, opts) {
  if (typeof execFileImpl !== "function") {
    return execFileAsync(cmd, args, opts);
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const cb = (err, stdout, stderr) => {
      if (settled) return;
      settled = true;
      if (err) {
        if (stdout !== undefined && err.stdout === undefined) err.stdout = stdout;
        if (stderr !== undefined && err.stderr === undefined) err.stderr = stderr;
        reject(err);
      } else {
        resolve({ stdout, stderr });
      }
    };
    let ret;
    try {
      ret = execFileImpl(cmd, args, opts, cb);
    } catch (err) {
      if (!settled) {
        settled = true;
        reject(err);
      }
      return;
    }
    if (ret && typeof ret.then === "function") {
      ret.then(
        (res) => {
          if (settled) return;
          settled = true;
          if (res && typeof res === "object" && "stdout" in res) resolve(res);
          else resolve({ stdout: res, stderr: "" });
        },
        (err) => {
          if (settled) return;
          settled = true;
          reject(err);
        }
      );
    }
  });
}

function toBuffer(value) {
  if (Buffer.isBuffer(value)) return value;
  if (value === undefined || value === null) return Buffer.alloc(0);
  if (value instanceof Uint8Array) return Buffer.from(value);
  return Buffer.from(String(value), "utf8");
}

function throwRemoteMarkerError(code, relPath) {
  if (code === "PATH_OUTSIDE_WORKSPACE") {
    throw makeCodedError(`Path escapes workspace root: ${relPath}`, "PATH_OUTSIDE_WORKSPACE");
  }
  if (code === "ENOTDIR") {
    throw makeCodedError(`Path is not a directory: ${relPath}`, "ENOTDIR");
  }
  if (code === "EISDIR") {
    throw makeCodedError(`Cannot read directory: ${relPath}`, "EISDIR");
  }
  if (code === "ENOENT") {
    throw makeCodedError(`Path does not exist: ${relPath}`, "ENOENT");
  }
  throw makeCodedError(`Remote filesystem error (${code}): ${relPath}`, code || "REMOTE_FS_ERROR");
}

function parseRemoteListOutput(buf, relPosix, maxEntries = Infinity) {
  if (buf.subarray(0, REMOTE_ERR_PREFIX.length).toString("utf8") === REMOTE_ERR_PREFIX) {
    const code = buf.toString("utf8").trim().slice(REMOTE_ERR_PREFIX.length).trim();
    throwRemoteMarkerError(code, relPosix);
  }
  const tokens = [];
  let offset = 0;
  while (offset <= buf.length) {
    const nulIdx = buf.indexOf(0, offset);
    if (nulIdx === -1) {
      if (offset < buf.length) {
        tokens.push(buf.subarray(offset));
      }
      break;
    }
    tokens.push(buf.subarray(offset, nulIdx));
    offset = nulIdx + 1;
  }
  const entries = [];
  let truncated = false;

  for (let i = 0; i + 2 < tokens.length; i += 3) {
    const kind = tokens[i].toString("utf8");
    const numStr = tokens[i + 1].toString("utf8");
    const entryRel = tokens[i + 2].toString("utf8");
    if (kind === "T") {
      truncated = true;
      break;
    }
    if (!entryRel) continue;
    if (entries.length >= maxEntries) {
      truncated = true;
      break;
    }
    if (kind === "D") {
      entries.push({
        name: path.posix.basename(entryRel),
        path: entryRel,
        type: "dir",
        size: 0,
      });
    } else if (kind === "F") {
      entries.push({
        name: path.posix.basename(entryRel),
        path: entryRel,
        type: "file",
        size: Number(numStr) || 0,
      });
    }
  }

  entries.sort((a, b) => {
    if (a.type !== b.type) return a.type === "dir" ? -1 : 1;
    return a.path.localeCompare(b.path);
  });

  return { path: relPosix, entries, truncated };
}

/**
 * Create a remote ADE platform service (`fs/list`, `fs/read`, `git/status`, `git/diff`,
 * and interactive `terminal/*` over pipe I/O) over SSH, WSL, or Docker using argv-only
 * `execFile`/`spawn` invocations and `quotePosixArg` escaping.
 */
function createRemotePlatformService({
  scope,
  sshBin,
  wslBin,
  dockerBin,
  execFileImpl,
  spawnImpl,
  terminalManager,
  defaultShell,
  killGraceMs,
  maxTerminals,
  excludeDirs = DEFAULT_EXCLUDE_DIRS,
  getAppState,
  timeoutMs = DEFAULT_REMOTE_TIMEOUT_MS,
} = {}) {
  const parsedScope = parseWorkspaceScope(scope);
  if (parsedScope.kind === "local") {
    throw new TypeError("createRemotePlatformService requires a remote scope (ssh, wsl, or docker)");
  }
  const rootPath = parsedScope.workspacePath;
  const defaultExcludes = Array.from(
    Array.isArray(excludeDirs) || excludeDirs instanceof Set ? excludeDirs : DEFAULT_EXCLUDE_DIRS
  );
  let activeTerminalManager =
    terminalManager && typeof terminalManager === "object" ? terminalManager : null;
  const ownsTerminalManager = !activeTerminalManager;

  function getTerminalManager() {
    if (activeTerminalManager) return activeTerminalManager;
    activeTerminalManager = new RemoteTerminalManager({
      scope: parsedScope,
      sshBin,
      wslBin,
      dockerBin,
      spawnImpl,
      defaultShell,
      killGraceMs,
      maxTerminals,
    });
    return activeTerminalManager;
  }

  async function execRemote(remoteArgv, { encoding = "utf8", maxBuffer = 4 * 1024 * 1024, reqTimeoutMs } = {}) {
    const spec = buildRemoteExecSpec(parsedScope, remoteArgv, {
      sshBin,
      wslBin,
      dockerBin,
      cwd: rootPath,
      dockerInteractive: false,
    });
    return runExecFile(execFileImpl, spec.cmd, spec.args, {
      encoding,
      maxBuffer,
      timeout:
        typeof reqTimeoutMs === "number" && Number.isFinite(reqTimeoutMs) && reqTimeoutMs > 0
          ? reqTimeoutMs
          : timeoutMs,
      shell: false,
    });
  }

  async function fsList(params = {}) {
    const { absPath, relPosix } = resolveRemoteRelPath(rootPath, params.path);
    const maxDepth =
      typeof params.depth === "number" && Number.isFinite(params.depth)
        ? Math.max(1, Math.min(Math.floor(params.depth), MAX_FS_LIST_DEPTH))
        : DEFAULT_FS_LIST_DEPTH;
    const limit =
      typeof params.maxEntries === "number" && Number.isFinite(params.maxEntries)
        ? Math.max(1, Math.min(Math.floor(params.maxEntries), MAX_FS_LIST_ENTRIES))
        : DEFAULT_FS_LIST_MAX_ENTRIES;
    const includeHidden = Boolean(params.includeHidden);
    const excludes = Array.from(
      Array.isArray(params.exclude) || params.exclude instanceof Set ? params.exclude : defaultExcludes
    );
    const script = buildFsListScript(excludes, includeHidden);
    const maxBuffer = Math.max(limit * 1024, 2 * 1024 * 1024);

    try {
      const { stdout } = await execRemote(
        ["sh", "-c", script, "openzcode-fs-list", rootPath, absPath, String(maxDepth), String(limit)],
        { encoding: "buffer", maxBuffer, reqTimeoutMs: params.timeoutMs }
      );
      return parseRemoteListOutput(toBuffer(stdout), relPosix, limit);
    } catch (err) {
      if (err && err.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" && err.stdout) {
        const parsed = parseRemoteListOutput(toBuffer(err.stdout), relPosix, limit);
        return { ...parsed, truncated: true };
      }
      throw err;
    }
  }

  async function fsRead(params = {}) {
    if (typeof params.path !== "string" || !params.path.trim()) {
      throw makeCodedError("fs/read requires a non-empty path", "INVALID_PATH", { rpcCode: -32602 });
    }
    const { absPath, relPosix } = resolveRemoteRelPath(rootPath, params.path);
    const limit =
      typeof params.maxBytes === "number" && Number.isFinite(params.maxBytes) && params.maxBytes > 0
        ? Math.min(Math.floor(params.maxBytes), MAX_READ_BYTES)
        : DEFAULT_MAX_BYTES;
    const maxBuffer = Math.max(limit + 64 * 1024, 512 * 1024);

    const { stdout } = await execRemote(
      ["sh", "-c", FS_READ_SCRIPT, "openzcode-fs-read", rootPath, absPath, String(limit)],
      { encoding: "buffer", maxBuffer, reqTimeoutMs: params.timeoutMs }
    );
    const buf = toBuffer(stdout);
    const nlIdx = buf.indexOf(0x0a);
    const header = (nlIdx >= 0 ? buf.subarray(0, nlIdx) : buf).toString("utf8").replace(/\r$/, "");

    if (header.startsWith(REMOTE_ERR_PREFIX)) {
      throwRemoteMarkerError(header.slice(REMOTE_ERR_PREFIX.length).trim(), relPosix);
    }

    let size = 0;
    let bodyBuf = buf;
    if (header.startsWith(REMOTE_META_PREFIX)) {
      const parsedSize = Number(header.slice(REMOTE_META_PREFIX.length).trim());
      size = Number.isFinite(parsedSize) && parsedSize >= 0 ? parsedSize : 0;
      bodyBuf = nlIdx >= 0 ? buf.subarray(nlIdx + 1) : Buffer.alloc(0);
    } else {
      size = buf.length;
    }

    const isTruncated = size > limit || bodyBuf.length > limit;
    const slice = bodyBuf.subarray(0, limit);

    if (slice.includes(0)) {
      return {
        path: relPosix,
        content: "",
        size,
        truncated: isTruncated,
        isBinary: true,
      };
    }

    const { text, truncated } = sliceUtf8Safe(slice, limit);
    return {
      path: relPosix,
      content: text,
      size,
      truncated: isTruncated || truncated,
      isBinary: false,
    };
  }

  async function gitStatus(params = {}) {
    try {
      const { stdout } = await execRemote(
        ["git", "-c", "core.quotepath=false", "status", "--porcelain=v1", "-b", "-uall"],
        { encoding: "utf8", maxBuffer: 4 * 1024 * 1024, reqTimeoutMs: params.timeoutMs }
      );
      return parseGitStatusPorcelain(stdout);
    } catch (err) {
      if (isNotGitRepoError(err)) {
        return { isRepo: false, branch: null, ahead: 0, behind: 0, files: [] };
      }
      throw err;
    }
  }

  async function gitDiff(params = {}) {
    let gitRelPath = null;
    if (params.path !== undefined && params.path !== null && String(params.path).trim() !== "") {
      const { relPosix } = resolveRemoteRelPath(rootPath, params.path);
      gitRelPath = relPosix === "." ? null : relPosix;
    }
    const staged = Boolean(params.staged);
    const limit =
      typeof params.maxBytes === "number" && Number.isFinite(params.maxBytes) && params.maxBytes > 0
        ? Math.min(Math.floor(params.maxBytes), MAX_READ_BYTES)
        : DEFAULT_MAX_BYTES;

    const argv = ["-c", "core.quotepath=false", "diff", "--no-color", "--no-ext-diff"];
    if (staged) argv.push("--cached");
    if (gitRelPath) argv.push("--", gitRelPath);

    try {
      const { stdout } = await execRemote(["git", ...argv], {
        encoding: "buffer",
        maxBuffer: Math.max(limit * 4, 8 * 1024 * 1024),
        reqTimeoutMs: params.timeoutMs,
      });
      const buf = toBuffer(stdout);
      const { text, truncated } = sliceUtf8Safe(buf, limit);
      return {
        isRepo: true,
        staged,
        path: gitRelPath,
        diff: text,
        truncated,
      };
    } catch (err) {
      if (isNotGitRepoError(err)) {
        return {
          isRepo: false,
          staged,
          path: gitRelPath,
          diff: "",
          truncated: false,
        };
      }
      if (err && err.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" && err.stdout) {
        const { text } = sliceUtf8Safe(toBuffer(err.stdout), limit);
        return {
          isRepo: true,
          staged,
          path: gitRelPath,
          diff: text,
          truncated: true,
        };
      }
      throw err;
    }
  }

  async function call(method, params = {}) {
    switch (method) {
      case PLATFORM_METHODS.FS_LIST:
        return fsList(params);
      case PLATFORM_METHODS.FS_READ:
        return fsRead(params);
      case PLATFORM_METHODS.GIT_STATUS:
        return gitStatus(params);
      case PLATFORM_METHODS.GIT_DIFF:
        return gitDiff(params);
      case PLATFORM_METHODS.APP_STATE:
        if (typeof getAppState === "function") {
          return getAppState(params);
        }
        return {
          workspacePath: parsedScope.workspacePath,
          workspaceIdentity: parsedScope.workspaceIdentity,
          kind: parsedScope.kind,
          remote: parsedScope.remote,
          platform: "remote",
        };
      case PLATFORM_METHODS.WORKSPACE_PICK:
      case LOCAL_PLATFORM_METHODS.FS_WRITE:
      case LOCAL_PLATFORM_METHODS.FS_MKDIR:
      case LOCAL_PLATFORM_METHODS.FS_RENAME:
      case LOCAL_PLATFORM_METHODS.FS_DELETE:
      case LOCAL_PLATFORM_METHODS.FS_SEARCH:
      case LOCAL_PLATFORM_METHODS.GIT_BRANCHES:
      case LOCAL_PLATFORM_METHODS.GIT_CHECKOUT:
      case LOCAL_PLATFORM_METHODS.GIT_STAGE:
      case LOCAL_PLATFORM_METHODS.GIT_UNSTAGE:
      case LOCAL_PLATFORM_METHODS.GIT_COMMIT:
      case LOCAL_PLATFORM_METHODS.GIT_LOG:
        throw makeCodedError(`Remote platform method not supported: ${method}`, "NOT_SUPPORTED");
      case PLATFORM_METHODS.TERMINAL_CREATE:
        return getTerminalManager().create(params);
      case PLATFORM_METHODS.TERMINAL_WRITE:
        return getTerminalManager().write(params);
      case PLATFORM_METHODS.TERMINAL_RESIZE:
        return getTerminalManager().resize(params);
      case PLATFORM_METHODS.TERMINAL_KILL:
        return getTerminalManager().kill(params);
      case LOCAL_PLATFORM_METHODS.TERMINAL_LIST:
        return {
          terminals: getTerminalManager().list(),
        };
      case PLATFORM_METHODS.TERMINAL_DATA:
        throw makeCodedError(`Platform method not implemented: ${method}`, "NOT_IMPLEMENTED");
      default:
        throw makeCodedError(`Unknown platform method: ${String(method)}`, "METHOD_NOT_FOUND", {
          rpcCode: -32601,
        });
    }
  }

  async function dispose() {
    if (ownsTerminalManager && activeTerminalManager) {
      const tm = activeTerminalManager;
      activeTerminalManager = null;
      await tm.killAll();
    }
  }

  return {
    scope: parsedScope,
    methods: PLATFORM_METHODS,
    call,
    fsList,
    fsRead,
    gitStatus,
    gitDiff,
    onTerminalData: (cb) => getTerminalManager().onData(cb),
    onTerminalExit: (cb) => getTerminalManager().onExit(cb),
    dispose,
  };
}

module.exports = {
  createRemotePlatformService,
  resolveRemoteRelPath,
};
