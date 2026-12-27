"use strict";

const { execFile } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { promisify } = require("node:util");
const { LOCAL_PLATFORM_METHODS, PLATFORM_METHODS } = require("./shared-ref");

const execFileAsync = promisify(execFile);

const DEFAULT_EXCLUDE_DIRS = Object.freeze([".git", "node_modules"]);
const DEFAULT_FS_LIST_DEPTH = 2;
const DEFAULT_FS_LIST_MAX_ENTRIES = 500;
const MAX_FS_LIST_ENTRIES = 5_000;
const DEFAULT_MAX_BYTES = 256 * 1024;
const DEFAULT_GIT_TIMEOUT_MS = 10_000;
const MAX_SYMLINK_HOPS = 32;

function makeCodedError(message, code, extra = {}) {
  const err = new Error(message);
  err.code = code;
  Object.assign(err, extra);
  return err;
}

function isInsideRoot(root, candidate) {
  const rel = path.relative(root, candidate);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function toPosixRelPath(root, target) {
  const rel = path.relative(root, target);
  if (!rel || rel === ".") return ".";
  return rel.split(path.sep).join("/");
}

function realpathNearestAncestor(absPath) {
  let probe = path.resolve(absPath);
  const tail = [];
  while (true) {
    try {
      const real = fs.realpathSync(probe);
      return tail.length > 0 ? path.resolve(real, ...tail) : real;
    } catch (err) {
      if (!err || (err.code !== "ENOENT" && err.code !== "ENOTDIR")) {
        throw err;
      }
      const parent = path.dirname(probe);
      if (parent === probe) {
        return path.resolve(absPath);
      }
      tail.unshift(path.basename(probe));
      probe = parent;
    }
  }
}

function resolveDanglingLink(linkPath, tailSegments, rootReal, hops = 0) {
  if (hops > MAX_SYMLINK_HOPS) {
    throw makeCodedError(`Too many symlink levels resolving path: ${linkPath}`, "ELOOP");
  }
  const linkTarget = fs.readlinkSync(linkPath);
  const resolvedTarget = path.resolve(path.dirname(linkPath), linkTarget);
  return resolveWithSymlinkCheck(resolvedTarget, tailSegments, rootReal, hops + 1);
}

function resolveWithSymlinkCheck(candidatePath, extraTail, rootReal, hops) {
  let probe = path.resolve(candidatePath);
  const tail = extraTail.slice();

  while (true) {
    let stat;
    try {
      stat = fs.lstatSync(probe);
    } catch (err) {
      if (err && err.code === "ENOENT") {
        const parent = path.dirname(probe);
        if (parent === probe) {
          const finalPath = tail.length > 0 ? path.resolve(probe, ...tail) : probe;
          if (!isInsideRoot(rootReal, finalPath)) {
            throw makeCodedError(`Path escapes workspace root: ${candidatePath}`, "PATH_OUTSIDE_WORKSPACE");
          }
          return finalPath;
        }
        tail.unshift(path.basename(probe));
        probe = parent;
        continue;
      }
      throw err;
    }

    if (stat.isSymbolicLink()) {
      try {
        const real = fs.realpathSync(probe);
        const finalPath = tail.length > 0 ? path.resolve(real, ...tail) : real;
        if (!isInsideRoot(rootReal, finalPath)) {
          throw makeCodedError(`Symlink escapes workspace root: ${candidatePath}`, "PATH_OUTSIDE_WORKSPACE");
        }
        return finalPath;
      } catch (err) {
        if (err && err.code === "ENOENT") {
          return resolveDanglingLink(probe, tail, rootReal, hops);
        }
        throw err;
      }
    }

    const realAncestor = fs.realpathSync(probe);
    const finalPath = tail.length > 0 ? path.resolve(realAncestor, ...tail) : realAncestor;
    if (!isInsideRoot(rootReal, finalPath)) {
      throw makeCodedError(`Path escapes workspace root: ${candidatePath}`, "PATH_OUTSIDE_WORKSPACE");
    }
    return finalPath;
  }
}

/**
 * Safely resolve `relPath` inside `workspacePath`:
 * 1) Lexical `path.resolve` containment check blocks `..` traversal and external absolute paths.
 * 2) `fs.realpathSync` (on the target or nearest existing ancestor, plus dangling symlink inspection)
 *    blocks symlink escapes outside the workspace root.
 */
function resolveSafeWorkspacePath(workspacePath, relPath = ".") {
  if (typeof workspacePath !== "string" || !workspacePath.trim()) {
    throw makeCodedError("workspacePath must be a non-empty string", "INVALID_WORKSPACE");
  }
  const rootResolved = path.resolve(workspacePath);
  const rootReal = realpathNearestAncestor(rootResolved);

  if (relPath === undefined || relPath === null || relPath === "" || relPath === ".") {
    return rootReal;
  }
  if (typeof relPath !== "string") {
    throw makeCodedError("path must be a string", "INVALID_PATH");
  }
  if (relPath.includes("\0")) {
    throw makeCodedError("path cannot contain null bytes", "INVALID_PATH");
  }

  const targetResolved = path.resolve(rootResolved, relPath);
  if (!isInsideRoot(rootResolved, targetResolved)) {
    throw makeCodedError(`Path escapes workspace root: ${relPath}`, "PATH_OUTSIDE_WORKSPACE");
  }

  const finalPath = resolveWithSymlinkCheck(targetResolved, [], rootReal, 0);
  if (!isInsideRoot(rootReal, finalPath)) {
    throw makeCodedError(`Path escapes workspace root: ${relPath}`, "PATH_OUTSIDE_WORKSPACE");
  }
  return finalPath;
}

function sliceUtf8Safe(buf, maxBytes) {
  if (buf.length <= maxBytes) {
    return { text: buf.toString("utf8"), truncated: false };
  }
  let end = maxBytes;
  // Walk back over UTF-8 continuation bytes (10xxxxxx) if we cut inside a multi-byte sequence.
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

/**
 * List files and directories inside `workspacePath` as structured POSIX-relative entries.
 * Skips `.git` and `node_modules` by default, and guards against escaping symlinks and cycles.
 */
async function fsList({
  workspacePath,
  path: relPath = ".",
  depth = DEFAULT_FS_LIST_DEPTH,
  includeHidden = false,
  maxEntries = DEFAULT_FS_LIST_MAX_ENTRIES,
  exclude = DEFAULT_EXCLUDE_DIRS,
} = {}) {
  const rootReal = realpathNearestAncestor(path.resolve(workspacePath || ""));
  const startDir = resolveSafeWorkspacePath(workspacePath, relPath);
  const startStat = fs.statSync(startDir);
  if (!startStat.isDirectory()) {
    throw makeCodedError(`Path is not a directory: ${relPath}`, "ENOTDIR");
  }

  const maxDepth =
    typeof depth === "number" && Number.isFinite(depth) ? Math.max(1, Math.floor(depth)) : DEFAULT_FS_LIST_DEPTH;
  const limit =
    typeof maxEntries === "number" && Number.isFinite(maxEntries)
      ? Math.max(1, Math.min(Math.floor(maxEntries), MAX_FS_LIST_ENTRIES))
      : DEFAULT_FS_LIST_MAX_ENTRIES;
  const excludeSet = new Set(Array.isArray(exclude) || exclude instanceof Set ? exclude : DEFAULT_EXCLUDE_DIRS);

  const entries = [];
  const visitedDirs = new Set([startDir]);
  let truncated = false;

  const walk = (dirPath, currentDepth) => {
    if (truncated || currentDepth > maxDepth) return;
    let dirents;
    try {
      dirents = fs.readdirSync(dirPath, { withFileTypes: true });
    } catch {
      return;
    }

    dirents.sort((a, b) => {
      const aDir = a.isDirectory();
      const bDir = b.isDirectory();
      if (aDir !== bDir) return aDir ? -1 : 1;
      return a.name.localeCompare(b.name);
    });

    for (const dirent of dirents) {
      if (entries.length >= limit) {
        truncated = true;
        return;
      }
      const name = dirent.name;
      if (excludeSet.has(name)) continue;
      if (!includeHidden && name.startsWith(".")) continue;

      const absEntry = path.join(dirPath, name);
      let realEntry;
      let stat;
      try {
        realEntry = fs.realpathSync(absEntry);
        if (!isInsideRoot(rootReal, realEntry)) {
          continue;
        }
        stat = fs.statSync(realEntry);
      } catch {
        continue;
      }

      const isDir = stat.isDirectory();
      const isFile = stat.isFile();
      if (!isDir && !isFile) continue;

      const relEntry = toPosixRelPath(rootReal, absEntry);
      entries.push({
        name,
        path: relEntry,
        type: isDir ? "dir" : "file",
        size: isDir ? 0 : stat.size,
      });

      if (isDir && currentDepth < maxDepth && !visitedDirs.has(realEntry)) {
        visitedDirs.add(realEntry);
        walk(absEntry, currentDepth + 1);
      }
    }
  };

  walk(startDir, 1);

  return {
    path: toPosixRelPath(rootReal, startDir),
    entries,
    truncated,
  };
}

/**
 * Safely read a UTF-8 file inside `workspacePath` with byte limit and binary detection.
 */
async function fsRead({ workspacePath, path: relPath, maxBytes = DEFAULT_MAX_BYTES } = {}) {
  if (typeof relPath !== "string" || !relPath.trim()) {
    throw makeCodedError("fs/read requires a non-empty path", "INVALID_PATH");
  }
  const rootReal = realpathNearestAncestor(path.resolve(workspacePath || ""));
  const filePath = resolveSafeWorkspacePath(workspacePath, relPath);
  const stat = fs.statSync(filePath);
  if (stat.isDirectory()) {
    throw makeCodedError(`Cannot read directory: ${relPath}`, "EISDIR");
  }

  const limit =
    typeof maxBytes === "number" && Number.isFinite(maxBytes) && maxBytes > 0
      ? Math.floor(maxBytes)
      : DEFAULT_MAX_BYTES;

  const probeLen = Math.min(stat.size, limit + 1);
  const buffer = Buffer.allocUnsafe(probeLen);
  let bytesRead = 0;
  const fd = fs.openSync(filePath, "r");
  try {
    while (bytesRead < probeLen) {
      const n = fs.readSync(fd, buffer, bytesRead, probeLen - bytesRead, bytesRead);
      if (n === 0) break;
      bytesRead += n;
    }
  } finally {
    fs.closeSync(fd);
  }

  const readSlice = buffer.subarray(0, bytesRead);
  const isTruncated = bytesRead > limit || stat.size > limit;
  const probeForBinary = isTruncated ? readSlice.subarray(0, limit) : readSlice;
  const relPosix = toPosixRelPath(rootReal, filePath);

  if (probeForBinary.includes(0)) {
    return {
      path: relPosix,
      content: "",
      size: stat.size,
      truncated: isTruncated,
      isBinary: true,
    };
  }

  const { text, truncated } = sliceUtf8Safe(readSlice, limit);
  return {
    path: relPosix,
    content: text,
    size: stat.size,
    truncated: isTruncated || truncated,
    isBinary: false,
  };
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
  const lines = output.split(/\r?\n/);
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

/**
 * Inspect git branch, ahead/behind counts, and changed files without invoking a shell.
 * Gracefully degrades for non-git directories (`{ isRepo: false, branch: null, ahead: 0, behind: 0, files: [] }`).
 */
async function gitStatus({ workspacePath, timeoutMs = DEFAULT_GIT_TIMEOUT_MS } = {}) {
  if (typeof workspacePath !== "string" || !workspacePath.trim()) {
    throw makeCodedError("workspacePath must be a non-empty string", "INVALID_WORKSPACE");
  }
  const rootReal = realpathNearestAncestor(path.resolve(workspacePath));
  try {
    const { stdout } = await execFileAsync(
      "git",
      ["-c", "core.quotepath=false", "status", "--porcelain=v1", "-b", "-uall"],
      {
        cwd: rootReal,
        encoding: "utf8",
        maxBuffer: 4 * 1024 * 1024,
        timeout: timeoutMs,
      }
    );
    return parseGitStatusPorcelain(stdout);
  } catch (err) {
    if (isNotGitRepoError(err)) {
      return { isRepo: false, branch: null, ahead: 0, behind: 0, files: [] };
    }
    throw err;
  }
}

/**
 * Return git diff (unstaged or staged, optionally scoped to a safe relative file path).
 */
async function gitDiff({
  workspacePath,
  path: relPath,
  staged = false,
  maxBytes = DEFAULT_MAX_BYTES,
  timeoutMs = DEFAULT_GIT_TIMEOUT_MS,
} = {}) {
  if (typeof workspacePath !== "string" || !workspacePath.trim()) {
    throw makeCodedError("workspacePath must be a non-empty string", "INVALID_WORKSPACE");
  }
  const rootReal = realpathNearestAncestor(path.resolve(workspacePath));
  let gitRelPath = null;
  if (relPath !== undefined && relPath !== null && String(relPath).trim() !== "") {
    const safeTarget = resolveSafeWorkspacePath(rootReal, relPath);
    const rel = toPosixRelPath(rootReal, safeTarget);
    gitRelPath = rel === "." ? null : rel;
  }

  const limit =
    typeof maxBytes === "number" && Number.isFinite(maxBytes) && maxBytes > 0
      ? Math.floor(maxBytes)
      : DEFAULT_MAX_BYTES;
  const args = ["-c", "core.quotepath=false", "diff", "--no-color", "--no-ext-diff"];
  if (staged) args.push("--cached");
  if (gitRelPath) args.push("--", gitRelPath);

  try {
    const { stdout } = await execFileAsync("git", args, {
      cwd: rootReal,
      encoding: "buffer",
      maxBuffer: Math.max(limit * 4, 8 * 1024 * 1024),
      timeout: timeoutMs,
    });
    const buf = Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout || "");
    const { text, truncated } = sliceUtf8Safe(buf, limit);
    return {
      isRepo: true,
      staged: Boolean(staged),
      path: gitRelPath,
      diff: text,
      truncated,
    };
  } catch (err) {
    if (isNotGitRepoError(err)) {
      return {
        isRepo: false,
        staged: Boolean(staged),
        path: gitRelPath,
        diff: "",
        truncated: false,
      };
    }
    if (err && err.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" && err.stdout) {
      const buf = Buffer.isBuffer(err.stdout) ? err.stdout : Buffer.from(err.stdout);
      const { text } = sliceUtf8Safe(buf, limit);
      return {
        isRepo: true,
        staged: Boolean(staged),
        path: gitRelPath,
        diff: text,
        truncated: true,
      };
    }
    throw err;
  }
}

const MAX_FS_WRITE_BYTES = 1024 * 1024;
const MAX_COMMIT_MSG_LEN = 8192;

function validateRelativeTarget(rootReal, relPath, label = "path") {
  if (typeof relPath !== "string" || !relPath.trim()) {
    throw makeCodedError(`${label} must be a non-empty string`, "INVALID_PATH");
  }
  const resolved = resolveSafeWorkspacePath(rootReal, relPath);
  if (toPosixRelPath(rootReal, resolved) === ".") {
    throw makeCodedError(`Cannot operate on workspace root directly: ${relPath}`, "INVALID_PATH");
  }
  return resolved;
}

function validateGitBranchName(name) {
  if (typeof name !== "string") {
    throw makeCodedError("branch name must be a string", "INVALID_BRANCH");
  }
  const trimmed = name.trim();
  if (!trimmed || trimmed.length > 200) {
    throw makeCodedError("branch name must be 1-200 characters", "INVALID_BRANCH");
  }
  if (
    trimmed.startsWith("-") ||
    trimmed.startsWith(".") ||
    trimmed.endsWith(".") ||
    trimmed.endsWith("/") ||
    trimmed.endsWith(".lock") ||
    trimmed.includes("..") ||
    trimmed.includes("@{") ||
    /[\s\x00-\x1f\x7f~^:?*[\\]/.test(trimmed)
  ) {
    throw makeCodedError(`Invalid git branch name: ${trimmed}`, "INVALID_BRANCH");
  }
  return trimmed;
}

/** Write UTF-8 text file safely inside workspace (atomic temp+rename, max 1 MB). */
async function fsWrite({ workspacePath, path: relPath, content = "", overwrite = true } = {}) {
  const rootReal = realpathNearestAncestor(path.resolve(workspacePath || ""));
  const target = validateRelativeTarget(rootReal, relPath);
  if (typeof content !== "string") {
    throw makeCodedError("content must be a string", "INVALID_CONTENT");
  }
  const buf = Buffer.from(content, "utf8");
  if (buf.length > MAX_FS_WRITE_BYTES) {
    throw makeCodedError(`File exceeds ${MAX_FS_WRITE_BYTES} bytes limit`, "FILE_TOO_LARGE");
  }
  if (!overwrite && fs.existsSync(target)) {
    throw makeCodedError(`File already exists: ${relPath}`, "EEXIST");
  }
  const parentDir = path.dirname(target);
  fs.mkdirSync(parentDir, { recursive: true });
  const tmpFile = path.join(parentDir, `.openzcode-tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  try {
    fs.writeFileSync(tmpFile, buf);
    fs.renameSync(tmpFile, target);
  } catch (err) {
    try { fs.unlinkSync(tmpFile); } catch {}
    throw err;
  }
  return { path: toPosixRelPath(rootReal, target), size: buf.length, ok: true };
}

/** Create directory safely inside workspace. */
async function fsMkdir({ workspacePath, path: relPath } = {}) {
  const rootReal = realpathNearestAncestor(path.resolve(workspacePath || ""));
  const target = validateRelativeTarget(rootReal, relPath);
  fs.mkdirSync(target, { recursive: true });
  return { path: toPosixRelPath(rootReal, target), ok: true };
}

/** Rename/move file or directory safely within workspace bounds. */
async function fsRename({ workspacePath, from, to } = {}) {
  const rootReal = realpathNearestAncestor(path.resolve(workspacePath || ""));
  const src = validateRelativeTarget(rootReal, from, "from");
  const dst = validateRelativeTarget(rootReal, to, "to");
  if (!fs.existsSync(src)) {
    throw makeCodedError(`Source path does not exist: ${from}`, "ENOENT");
  }
  if (fs.existsSync(dst)) {
    throw makeCodedError(`Destination path already exists: ${to}`, "EEXIST");
  }
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.renameSync(src, dst);
  return { from: toPosixRelPath(rootReal, src), to: toPosixRelPath(rootReal, dst), ok: true };
}

/** Delete file, symlink, or directory safely inside workspace (never deletes workspace root). */
async function fsDelete({ workspacePath, path: relPath } = {}) {
  const rootReal = realpathNearestAncestor(path.resolve(workspacePath || ""));
  const target = validateRelativeTarget(rootReal, relPath);
  let stat;
  try {
    stat = fs.lstatSync(target);
  } catch (err) {
    if (err && err.code === "ENOENT") {
      throw makeCodedError(`Path does not exist: ${relPath}`, "ENOENT");
    }
    throw err;
  }
  if (stat.isSymbolicLink()) {
    fs.unlinkSync(target);
  } else {
    fs.rmSync(target, { recursive: true, force: false });
  }
  return { path: toPosixRelPath(rootReal, target), ok: true };
}

/** Fast recursive filename search inside workspace respecting exclude dirs and limits. */
async function fsSearch({
  workspacePath,
  query = "",
  maxResults = 80,
  exclude = DEFAULT_EXCLUDE_DIRS,
  includeHidden = false,
} = {}) {
  const rootReal = realpathNearestAncestor(path.resolve(workspacePath || ""));
  const needle = typeof query === "string" ? query.trim().toLowerCase() : "";
  const limit = Math.max(1, Math.min(Math.floor(Number(maxResults) || 80), 300));
  const excludeSet = new Set(Array.isArray(exclude) || exclude instanceof Set ? exclude : DEFAULT_EXCLUDE_DIRS);
  const results = [];
  const visited = new Set([rootReal]);
  let scanned = 0;
  const maxScan = 8_000;

  const walk = (dirPath, depth) => {
    if (results.length >= limit || scanned >= maxScan || depth > 12) return;
    let dirents;
    try { dirents = fs.readdirSync(dirPath, { withFileTypes: true }); } catch { return; }
    for (const d of dirents) {
      if (results.length >= limit || scanned >= maxScan) return;
      if (excludeSet.has(d.name)) continue;
      if (!includeHidden && d.name.startsWith(".")) continue;
      const abs = path.join(dirPath, d.name);
      let real;
      let stat;
      try {
        real = fs.realpathSync(abs);
        if (!isInsideRoot(rootReal, real)) continue;
        stat = fs.statSync(real);
      } catch {
        continue;
      }
      scanned += 1;
      const rel = toPosixRelPath(rootReal, abs);
      if (stat.isDirectory()) {
        if (!visited.has(real)) {
          visited.add(real);
          walk(abs, depth + 1);
        }
      } else if (stat.isFile()) {
        if (!needle || rel.toLowerCase().includes(needle)) {
          results.push({ name: d.name, path: rel, type: "file", size: stat.size });
        }
      }
    }
  };
  walk(rootReal, 0);
  return { query: needle, entries: results, truncated: scanned >= maxScan || results.length >= limit };
}

/** List local git branches and current active branch. */
async function gitBranches({ workspacePath, timeoutMs = DEFAULT_GIT_TIMEOUT_MS } = {}) {
  const rootReal = realpathNearestAncestor(path.resolve(workspacePath || ""));
  try {
    const { stdout } = await execFileAsync(
      "git",
      ["for-each-ref", "--format=%(HEAD)\x1f%(refname:short)\x1f%(objectname:short)\x1f%(upstream:short)", "refs/heads"],
      { cwd: rootReal, encoding: "utf8", timeout: timeoutMs }
    );
    const branches = [];
    let current = null;
    for (const line of String(stdout || "").split(/\r?\n/)) {
      if (!line) continue;
      const [head, name, shortHash, upstream] = line.split("\x1f");
      const isCurrent = head === "*";
      if (isCurrent) current = name;
      branches.push({ name, shortHash: shortHash || "", upstream: upstream || null, current: isCurrent });
    }
    if (!current) {
      try {
        const res = await execFileAsync("git", ["symbolic-ref", "--short", "HEAD"], {
          cwd: rootReal, encoding: "utf8", timeout: timeoutMs,
        });
        current = res.stdout.trim() || null;
      } catch {
        current = "HEAD";
      }
    }
    return { isRepo: true, current, branches };
  } catch (err) {
    if (isNotGitRepoError(err)) {
      return { isRepo: false, current: null, branches: [] };
    }
    throw err;
  }
}

/** Checkout an existing local branch or create and switch to a new branch. */
async function gitCheckout({ workspacePath, branch, create = false, timeoutMs = DEFAULT_GIT_TIMEOUT_MS } = {}) {
  const rootReal = realpathNearestAncestor(path.resolve(workspacePath || ""));
  const safeBranch = validateGitBranchName(branch);
  const args = create ? ["checkout", "-b", safeBranch] : ["checkout", safeBranch, "--"];
  await execFileAsync("git", args, { cwd: rootReal, encoding: "utf8", timeout: timeoutMs });
  return { branch: safeBranch, created: Boolean(create), ok: true };
}

function resolveGitPaths(rootReal, paths) {
  if (!Array.isArray(paths) || paths.length === 0) {
    throw makeCodedError("paths must be a non-empty array", "INVALID_PATH");
  }
  return paths.map((p) => {
    const safe = validateRelativeTarget(rootReal, String(p));
    return toPosixRelPath(rootReal, safe);
  });
}

/** Stage selected workspace files or all changes (`all: true`). */
async function gitStage({ workspacePath, paths, all = false, timeoutMs = DEFAULT_GIT_TIMEOUT_MS } = {}) {
  const rootReal = realpathNearestAncestor(path.resolve(workspacePath || ""));
  const args = all ? ["add", "-A"] : ["add", "--", ...resolveGitPaths(rootReal, paths)];
  await execFileAsync("git", args, { cwd: rootReal, encoding: "utf8", timeout: timeoutMs });
  return { ok: true, all: Boolean(all) };
}

/** Unstage selected files or all staged files (handles unborn HEAD safely). */
async function gitUnstage({ workspacePath, paths, all = false, timeoutMs = DEFAULT_GIT_TIMEOUT_MS } = {}) {
  const rootReal = realpathNearestAncestor(path.resolve(workspacePath || ""));
  let hasHead = true;
  try {
    await execFileAsync("git", ["rev-parse", "--verify", "HEAD"], {
      cwd: rootReal, encoding: "utf8", timeout: timeoutMs,
    });
  } catch {
    hasHead = false;
  }
  let args;
  if (all) {
    args = hasHead ? ["reset", "HEAD"] : ["rm", "-r", "--cached", "--", "."];
  } else {
    const safePaths = resolveGitPaths(rootReal, paths);
    args = hasHead ? ["reset", "HEAD", "--", ...safePaths] : ["rm", "-r", "--cached", "--", ...safePaths];
  }
  await execFileAsync("git", args, { cwd: rootReal, encoding: "utf8", timeout: timeoutMs });
  return { ok: true, all: Boolean(all) };
}

/** Create a git commit using argv-safe `execFile` (never invokes a shell). */
async function gitCommit({ workspacePath, message, timeoutMs = DEFAULT_GIT_TIMEOUT_MS } = {}) {
  const rootReal = realpathNearestAncestor(path.resolve(workspacePath || ""));
  const msg = typeof message === "string" ? message.trim() : "";
  if (!msg) throw makeCodedError("Commit message cannot be empty", "INVALID_MESSAGE");
  if (msg.includes("\0")) throw makeCodedError("Commit message cannot contain null bytes", "INVALID_MESSAGE");
  if (msg.length > MAX_COMMIT_MSG_LEN) {
    throw makeCodedError(`Commit message exceeds ${MAX_COMMIT_MSG_LEN} characters`, "INVALID_MESSAGE");
  }
  const { stdout } = await execFileAsync("git", ["commit", "-m", msg], {
    cwd: rootReal, encoding: "utf8", timeout: timeoutMs,
  });
  let shortHash = null;
  try {
    const rev = await execFileAsync("git", ["rev-parse", "--short", "HEAD"], {
      cwd: rootReal, encoding: "utf8", timeout: timeoutMs,
    });
    shortHash = rev.stdout.trim() || null;
  } catch {}
  return { ok: true, hash: shortHash, summary: String(stdout || "").trim().slice(0, 400) };
}

/** Fetch recent git commit DAG entries for lightweight Git Graph rendering. */
async function gitLog({ workspacePath, limit = 40, timeoutMs = DEFAULT_GIT_TIMEOUT_MS } = {}) {
  const rootReal = realpathNearestAncestor(path.resolve(workspacePath || ""));
  const maxCount = Math.max(1, Math.min(Math.floor(Number(limit) || 40), 100));
  try {
    const { stdout } = await execFileAsync(
      "git",
      ["log", "-n", String(maxCount), "--all", "--decorate=short", "--format=%H\x1f%h\x1f%P\x1f%an\x1f%ar\x1f%D\x1f%s\x1e"],
      { cwd: rootReal, encoding: "utf8", maxBuffer: 4 * 1024 * 1024, timeout: timeoutMs }
    );
    const commits = [];
    for (const rawRec of String(stdout || "").split("\x1e")) {
      const rec = rawRec.replace(/^\r?\n+/, "");
      if (!rec) continue;
      const [hash, shortHash, parentsRaw, author, relativeDate, refsRaw, subject] = rec.split("\x1f");
      if (!hash) continue;
      commits.push({
        hash,
        shortHash: shortHash || hash.slice(0, 7),
        parents: parentsRaw ? parentsRaw.trim().split(/\s+/).filter(Boolean) : [],
        author: author || "",
        relativeDate: relativeDate || "",
        refs: refsRaw ? refsRaw.split(",").map((r) => r.trim()).filter(Boolean) : [],
        subject: subject || "",
      });
    }
    return { isRepo: true, commits };
  } catch (err) {
    if (isNotGitRepoError(err) || /does not have any commits yet/i.test(String(err?.stderr || err?.message || ""))) {
      return { isRepo: !isNotGitRepoError(err), commits: [] };
    }
    throw err;
  }
}

/**
 * Create a local ADE IPlatformService dispatcher adhering to `@openzcode/shared` `PLATFORM_METHODS`.
 * When `workspacePath` is provided, it is authoritative and cannot be overridden by request params.
 * Pass `terminalManager` (an instance of `TerminalManager`) or `true` to lazily create an owned
 * instance; when omitted, `terminal/*` RPC methods throw `NOT_IMPLEMENTED`.
 */
function createPlatformService({
  workspacePath,
  terminalManager,
  terminalOwnerId,
  pickWorkspace,
  getAppState,
  excludeDirs = DEFAULT_EXCLUDE_DIRS,
} = {}) {
  let boundWorkspace =
    typeof workspacePath === "string" && workspacePath.trim() ? path.resolve(workspacePath) : null;
  let activeTerminalManager =
    terminalManager && typeof terminalManager === "object" ? terminalManager : null;
  const ownsTerminalManager = terminalManager === true;
  const ownerId =
    typeof terminalOwnerId === "string" && terminalOwnerId.trim() ? terminalOwnerId.trim() : undefined;

  const resolveWs = (params) => {
    if (boundWorkspace) return boundWorkspace;
    if (params && typeof params.workspacePath === "string" && params.workspacePath.trim()) {
      return path.resolve(params.workspacePath);
    }
    throw makeCodedError("No workspacePath configured for platform service", "INVALID_WORKSPACE");
  };

  const getTerminalManager = (method) => {
    if (activeTerminalManager) return activeTerminalManager;
    if (ownsTerminalManager) {
      const { TerminalManager } = require("./terminal-service");
      activeTerminalManager = new TerminalManager({
        workspacePath: boundWorkspace || undefined,
      });
      return activeTerminalManager;
    }
    throw makeCodedError(`Platform method not implemented: ${method}`, "NOT_IMPLEMENTED");
  };

  const resolveTerminalScope = (params) => {
    const scope = {};
    if (boundWorkspace) {
      scope.workspacePath = boundWorkspace;
    } else if (params && typeof params.workspacePath === "string" && params.workspacePath.trim()) {
      scope.workspacePath = path.resolve(params.workspacePath);
    }
    if (ownerId !== undefined) scope.ownerId = ownerId;
    return scope;
  };

  async function call(method, params = {}) {
    switch (method) {
      case PLATFORM_METHODS.FS_LIST:
        return fsList({
          exclude: excludeDirs,
          ...params,
          workspacePath: resolveWs(params),
        });

      case PLATFORM_METHODS.FS_READ:
        return fsRead({
          ...params,
          workspacePath: resolveWs(params),
        });

      case LOCAL_PLATFORM_METHODS.FS_WRITE:
        return fsWrite({
          ...params,
          workspacePath: resolveWs(params),
        });

      case LOCAL_PLATFORM_METHODS.FS_MKDIR:
        return fsMkdir({
          ...params,
          workspacePath: resolveWs(params),
        });

      case LOCAL_PLATFORM_METHODS.FS_RENAME:
        return fsRename({
          ...params,
          workspacePath: resolveWs(params),
        });

      case LOCAL_PLATFORM_METHODS.FS_DELETE:
        return fsDelete({
          ...params,
          workspacePath: resolveWs(params),
        });

      case LOCAL_PLATFORM_METHODS.FS_SEARCH:
        return fsSearch({
          exclude: excludeDirs,
          ...params,
          workspacePath: resolveWs(params),
        });

      case PLATFORM_METHODS.GIT_STATUS:
        return gitStatus({
          ...params,
          workspacePath: resolveWs(params),
        });

      case PLATFORM_METHODS.GIT_DIFF:
        return gitDiff({
          ...params,
          workspacePath: resolveWs(params),
        });

      case LOCAL_PLATFORM_METHODS.GIT_BRANCHES:
        return gitBranches({
          ...params,
          workspacePath: resolveWs(params),
        });

      case LOCAL_PLATFORM_METHODS.GIT_CHECKOUT:
        return gitCheckout({
          ...params,
          workspacePath: resolveWs(params),
        });

      case LOCAL_PLATFORM_METHODS.GIT_STAGE:
        return gitStage({
          ...params,
          workspacePath: resolveWs(params),
        });

      case LOCAL_PLATFORM_METHODS.GIT_UNSTAGE:
        return gitUnstage({
          ...params,
          workspacePath: resolveWs(params),
        });

      case LOCAL_PLATFORM_METHODS.GIT_COMMIT:
        return gitCommit({
          ...params,
          workspacePath: resolveWs(params),
        });

      case LOCAL_PLATFORM_METHODS.GIT_LOG:
        return gitLog({
          ...params,
          workspacePath: resolveWs(params),
        });

      case PLATFORM_METHODS.WORKSPACE_PICK: {
        if (typeof pickWorkspace !== "function") {
          throw makeCodedError("workspace/pick handler is not configured", "NOT_SUPPORTED");
        }
        const picked = await pickWorkspace(params);
        if (picked && typeof picked === "string" && picked.trim() && boundWorkspace !== null) {
          boundWorkspace = path.resolve(picked);
        }
        return picked;
      }

      case PLATFORM_METHODS.APP_STATE: {
        if (typeof getAppState === "function") {
          return getAppState(params);
        }
        return {
          workspacePath: boundWorkspace,
          platform: process.platform,
        };
      }

      case PLATFORM_METHODS.TERMINAL_CREATE: {
        const tm = getTerminalManager(method);
        const ws = resolveWs(params);
        return tm.create({
          ...params,
          workspacePath: ws,
          ownerId,
        });
      }

      case PLATFORM_METHODS.TERMINAL_WRITE: {
        const tm = getTerminalManager(method);
        return tm.write({
          ...params,
          ...resolveTerminalScope(params),
        });
      }

      case PLATFORM_METHODS.TERMINAL_RESIZE: {
        const tm = getTerminalManager(method);
        return tm.resize({
          ...params,
          ...resolveTerminalScope(params),
        });
      }

      case PLATFORM_METHODS.TERMINAL_KILL: {
        const tm = getTerminalManager(method);
        return tm.kill({
          ...params,
          ...resolveTerminalScope(params),
        });
      }

      case LOCAL_PLATFORM_METHODS.TERMINAL_LIST: {
        const tm = getTerminalManager(method);
        return {
          terminals: tm.list(resolveTerminalScope(params)),
        };
      }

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
    methods: PLATFORM_METHODS,
    call,
    fsList: (params = {}) => call(PLATFORM_METHODS.FS_LIST, params),
    fsRead: (params = {}) => call(PLATFORM_METHODS.FS_READ, params),
    fsWrite: (params = {}) => call(LOCAL_PLATFORM_METHODS.FS_WRITE, params),
    fsMkdir: (params = {}) => call(LOCAL_PLATFORM_METHODS.FS_MKDIR, params),
    fsRename: (params = {}) => call(LOCAL_PLATFORM_METHODS.FS_RENAME, params),
    fsDelete: (params = {}) => call(LOCAL_PLATFORM_METHODS.FS_DELETE, params),
    fsSearch: (params = {}) => call(LOCAL_PLATFORM_METHODS.FS_SEARCH, params),
    gitStatus: (params = {}) => call(PLATFORM_METHODS.GIT_STATUS, params),
    gitDiff: (params = {}) => call(PLATFORM_METHODS.GIT_DIFF, params),
    gitBranches: (params = {}) => call(LOCAL_PLATFORM_METHODS.GIT_BRANCHES, params),
    gitCheckout: (params = {}) => call(LOCAL_PLATFORM_METHODS.GIT_CHECKOUT, params),
    gitStage: (params = {}) => call(LOCAL_PLATFORM_METHODS.GIT_STAGE, params),
    gitUnstage: (params = {}) => call(LOCAL_PLATFORM_METHODS.GIT_UNSTAGE, params),
    gitCommit: (params = {}) => call(LOCAL_PLATFORM_METHODS.GIT_COMMIT, params),
    gitLog: (params = {}) => call(LOCAL_PLATFORM_METHODS.GIT_LOG, params),
    resolveSafeWorkspacePath: (relPath) => resolveSafeWorkspacePath(resolveWs({}), relPath),
    dispose,
  };
}

module.exports = {
  DEFAULT_EXCLUDE_DIRS,
  DEFAULT_FS_LIST_DEPTH,
  DEFAULT_FS_LIST_MAX_ENTRIES,
  DEFAULT_MAX_BYTES,
  resolveSafeWorkspacePath,
  validateGitBranchName,
  fsList,
  fsRead,
  fsWrite,
  fsMkdir,
  fsRename,
  fsDelete,
  fsSearch,
  gitStatus,
  gitDiff,
  gitBranches,
  gitCheckout,
  gitStage,
  gitUnstage,
  gitCommit,
  gitLog,
  createPlatformService,
};
