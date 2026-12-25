// Local-only content-addressed file checkpoint store & safe rewind engine.
// Storage layout:
//   <configDir>/checkpoints/<sha256(workspaceKey).slice(0,16)>/<sessionId>/
//     ├── blobs/<sha256>
//     └── manifests/<checkpointId>.json
// Never writes into the user's git working tree and never performs network I/O.
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { execFile } = require("node:child_process");
const { baseDir: defaultConfigDir } = require("../paths");
const { workspaceKey } = require("../shared-ref");

const DEFAULT_MAX_FILE_BYTES = 2 * 1024 * 1024; // 2 MB
const DEFAULT_MAX_FILES = 200;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const SAFE_ID_RE = /^[A-Za-z0-9._-]+$/;

function isSafeId(id) {
  return typeof id === "string" && SAFE_ID_RE.test(id) && id !== "." && id !== "..";
}

function workspaceHash(workspace) {
  const key = workspaceKey(workspace || "");
  return crypto.createHash("sha256").update(key).digest("hex").slice(0, 16);
}

function sha256Hex(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function isInsideDir(base, target) {
  const rel = path.relative(base, target);
  return rel === "" || (rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel));
}

function isStrictlyInsideDir(base, target) {
  const rel = path.relative(base, target);
  return rel !== "" && rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel);
}

/**
 * Validate a relative file path against workspace root:
 * rejects absolute paths, null bytes, `.` / `..` segments, and symlinks anywhere
 * along the relative path inside the workspace.
 */
function validateRelativePath(workspace, rawPath) {
  if (typeof rawPath !== "string" || !rawPath.trim()) {
    throw new Error("文件路径不能为空");
  }
  if (rawPath.includes("\0")) {
    throw new Error("非法文件路径（包含空字节）");
  }

  const normalizedInput = rawPath.replace(/\\/g, "/");
  if (
    normalizedInput.startsWith("/") ||
    /^[A-Za-z]:/.test(normalizedInput) ||
    path.isAbsolute(rawPath)
  ) {
    throw new Error(`不允许绝对路径: ${rawPath}`);
  }

  const segments = normalizedInput.split("/");
  if (segments.some((s) => !s || s === "." || s === "..")) {
    throw new Error(`非法相对路径（禁止 .. 或空段）: ${rawPath}`);
  }

  const wsRoot = path.resolve(workspace);
  let wsReal;
  try {
    wsReal = fs.realpathSync(wsRoot);
  } catch {
    throw new Error(`工作区不存在: ${workspace}`);
  }

  const abs = path.resolve(wsRoot, segments.join(path.sep));
  if (!isStrictlyInsideDir(wsRoot, abs)) {
    throw new Error(`路径越界: ${rawPath}`);
  }

  // Walk each component strictly inside wsRoot to block symlink escapes.
  let cur = wsRoot;
  let lastExisting = wsReal;
  for (const seg of segments) {
    cur = path.join(cur, seg);
    let st;
    try {
      st = fs.lstatSync(cur);
    } catch (err) {
      if (err && err.code === "ENOENT") break;
      throw new Error(`无法检查路径 ${rawPath}: ${err.message}`);
    }
    if (st.isSymbolicLink()) {
      throw new Error(`拒绝访问符号链接路径: ${rawPath}`);
    }
    lastExisting = fs.realpathSync(cur);
    if (!isInsideDir(wsReal, lastExisting)) {
      throw new Error(`检测到路径符号链接逃逸: ${rawPath}`);
    }
  }

  return {
    relPosix: segments.join("/"),
    abs,
    wsRoot,
    wsReal,
  };
}

function toRelPosixFromInput(workspace, relOrAbsPath) {
  if (typeof relOrAbsPath !== "string" || !relOrAbsPath.trim()) {
    throw new Error("文件路径不能为空");
  }
  const wsRoot = path.resolve(workspace);
  const raw = relOrAbsPath.trim();
  if (raw.includes("\0")) throw new Error("非法文件路径（包含空字节）");

  let relCandidate = raw;
  if (path.isAbsolute(raw) || /^[A-Za-z]:[\\/]/.test(raw)) {
    const abs = path.resolve(raw);
    if (!isStrictlyInsideDir(wsRoot, abs)) {
      throw new Error(`路径超出工作区: ${raw}`);
    }
    relCandidate = path.relative(wsRoot, abs).split(path.sep).join("/");
  }
  return validateRelativePath(wsRoot, relCandidate);
}

function writeAtomic(filePath, content) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.tmp_${process.pid}_${crypto.randomBytes(6).toString("hex")}`);
  fs.writeFileSync(tmp, content);
  fs.renameSync(tmp, filePath);
}

function execGitList(cwd, args, timeoutMs = 2500) {
  return new Promise((resolve) => {
    execFile(
      "git",
      args,
      {
        cwd,
        timeout: timeoutMs,
        maxBuffer: 4 * 1024 * 1024,
        windowsHide: true,
        encoding: "utf8",
      },
      (err, stdout) => {
        if (err) return resolve(null);
        if (!stdout) return resolve([]);
        resolve(stdout.split("\0").filter(Boolean));
      }
    );
  });
}

function toPublicSummary(manifest) {
  return {
    id: manifest.id,
    sessionId: manifest.sessionId,
    turnId: manifest.turnId || null,
    label: manifest.label || "",
    files: Object.keys(manifest.entries || {}).sort(),
    createdAt: manifest.createdAt,
    ...(Array.isArray(manifest.warnings) && manifest.warnings.length ? { warnings: manifest.warnings } : {}),
  };
}

class FileCheckpointStore {
  constructor({
    configDir = null,
    checkpointsDir = null,
    maxFileBytes = DEFAULT_MAX_FILE_BYTES,
    maxFiles = DEFAULT_MAX_FILES,
  } = {}) {
    this.configDir = configDir;
    this.checkpointsDir = checkpointsDir;
    this.maxFileBytes = Math.max(1, Number(maxFileBytes) || DEFAULT_MAX_FILE_BYTES);
    this.maxFiles = Math.max(1, Number(maxFiles) || DEFAULT_MAX_FILES);
  }

  _rootDir() {
    return this.checkpointsDir || path.join(this.configDir || defaultConfigDir(), "checkpoints");
  }

  getWorkspaceDir(workspace) {
    return path.join(this._rootDir(), workspaceHash(workspace));
  }

  getSessionDir(workspace, sessionId) {
    if (!isSafeId(sessionId)) {
      throw new Error(`非法 sessionId: ${String(sessionId)}`);
    }
    return path.join(this.getWorkspaceDir(workspace), sessionId);
  }

  _blobsDir(workspace, sessionId) {
    return path.join(this.getSessionDir(workspace, sessionId), "blobs");
  }

  _manifestsDir(workspace, sessionId) {
    return path.join(this.getSessionDir(workspace, sessionId), "manifests");
  }

  _writeBlob(blobsDir, buf) {
    const hash = sha256Hex(buf);
    const blobPath = path.join(blobsDir, hash);
    if (!fs.existsSync(blobPath)) {
      writeAtomic(blobPath, buf);
    }
    return { hash, size: buf.length };
  }

  _captureOne({ workspace, blobsDir, entries, warnings, rawPath }) {
    let validated;
    try {
      validated = toRelPosixFromInput(workspace, rawPath);
    } catch (err) {
      warnings.push(`跳过不安全路径 ${rawPath}: ${err.message}`);
      return false;
    }

    const { relPosix, abs } = validated;
    if (entries.has(relPosix)) return true; // Keep earliest pre-edit state.

    if (entries.size >= this.maxFiles) {
      const marker = `已达到单次快照文件上限 (${this.maxFiles})，跳过其余文件`;
      if (!warnings.includes(marker)) warnings.push(marker);
      return false;
    }

    let st;
    try {
      st = fs.lstatSync(abs);
    } catch (err) {
      if (err && err.code === "ENOENT") {
        entries.set(relPosix, { existed: false });
        return true;
      }
      warnings.push(`跳过不可读取路径 ${relPosix}: ${err.message}`);
      return false;
    }

    if (st.isSymbolicLink()) {
      warnings.push(`跳过符号链接: ${relPosix}`);
      return false;
    }
    if (!st.isFile()) return false;

    if (st.size > this.maxFileBytes) {
      warnings.push(`跳过超大文件 (${st.size} 字节 > ${this.maxFileBytes}): ${relPosix}`);
      return false;
    }

    let buf;
    try {
      buf = fs.readFileSync(abs);
    } catch (err) {
      warnings.push(`读取失败，跳过 ${relPosix}: ${err.message}`);
      return false;
    }
    if (buf.length > this.maxFileBytes) {
      warnings.push(`跳过超大文件 (${buf.length} 字节 > ${this.maxFileBytes}): ${relPosix}`);
      return false;
    }

    const { hash, size } = this._writeBlob(blobsDir, buf);
    entries.set(relPosix, {
      existed: true,
      hash,
      size,
      mode: st.mode & 0o7777,
    });
    return true;
  }

  _writeManifest(workspace, sessionId, { id, turnId, label, entries, warnings }) {
    const manifestsDir = this._manifestsDir(workspace, sessionId);
    const cpId = id || `cp_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const manifest = {
      id: cpId,
      sessionId,
      turnId: turnId || null,
      label: String(label || "").slice(0, 160),
      createdAt: Date.now(),
      entries: Object.fromEntries(entries.entries()),
      ...(warnings.length ? { warnings } : {}),
    };
    writeAtomic(path.join(manifestsDir, `${cpId}.json`), JSON.stringify(manifest, null, 2));
    return manifest;
  }

  createTurnRecorder({ sessionId, workspace, turnId = null, label = "" }) {
    if (!isSafeId(sessionId)) {
      throw new Error(`非法 sessionId: ${String(sessionId)}`);
    }
    const blobsDir = this._blobsDir(workspace, sessionId);
    const entries = new Map();
    const warnings = [];
    let gitCaptured = false;
    let committed = null;

    const capturePreEdit = (relOrAbsPath) =>
      this._captureOne({ workspace, blobsDir, entries, warnings, rawPath: relOrAbsPath });

    const captureGitTrackedChanges = async () => {
      if (gitCaptured) return;
      gitCaptured = true;
      // Prioritize currently dirty tracked files, then remaining tracked files up to maxFiles.
      const unstaged = await execGitList(workspace, ["diff", "--name-only", "-z"]);
      if (unstaged === null) return; // Not a git repo or git unavailable.
      const staged = (await execGitList(workspace, ["diff", "--cached", "--name-only", "-z"])) || [];
      const tracked = (await execGitList(workspace, ["ls-files", "-z"])) || [];

      const seen = new Set();
      const ordered = [];
      for (const rel of [...unstaged, ...staged, ...tracked]) {
        if (!seen.has(rel)) {
          seen.add(rel);
          ordered.push(rel);
        }
      }

      for (const rel of ordered) {
        if (entries.size >= this.maxFiles) {
          const marker = `已达到单次快照文件上限 (${this.maxFiles})，跳过其余文件`;
          if (!warnings.includes(marker)) warnings.push(marker);
          break;
        }
        this._captureOne({ workspace, blobsDir, entries, warnings, rawPath: rel });
      }
    };

    const commit = () => {
      if (committed) return committed;
      if (entries.size === 0) return null;
      const manifest = this._writeManifest(workspace, sessionId, {
        turnId,
        label,
        entries,
        warnings,
      });
      committed = toPublicSummary(manifest);
      return committed;
    };

    return {
      capturePreEdit,
      captureGitTrackedChanges,
      commit,
      get committed() { return !!committed; },
      getWarnings: () => warnings.slice(),
      getEntriesCount: () => entries.size,
    };
  }

  recordTurnCheckpoint({ sessionId, workspace, turnId = null, label = "", touchedPaths = [] }) {
    const recorder = this.createTurnRecorder({ sessionId, workspace, turnId, label });
    for (const p of touchedPaths) {
      recorder.capturePreEdit(p);
    }
    return recorder.commit();
  }

  getCheckpoint({ workspace, sessionId, checkpointId }) {
    if (!isSafeId(sessionId) || !isSafeId(checkpointId)) return null;
    const manifestPath = path.join(this._manifestsDir(workspace, sessionId), `${checkpointId}.json`);
    try {
      const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
      if (!manifest || typeof manifest !== "object") return null;
      if (manifest.sessionId !== sessionId || manifest.id !== checkpointId) return null;
      return manifest;
    } catch {
      return null;
    }
  }

  listCheckpoints({ workspace, sessionId }) {
    if (!isSafeId(sessionId)) return [];
    const manifestsDir = this._manifestsDir(workspace, sessionId);
    let names;
    try {
      names = fs.readdirSync(manifestsDir);
    } catch {
      return [];
    }
    const items = [];
    for (const name of names) {
      if (!name.endsWith(".json")) continue;
      const id = name.slice(0, -5);
      const manifest = this.getCheckpoint({ workspace, sessionId, checkpointId: id });
      if (manifest) items.push(toPublicSummary(manifest));
    }
    items.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    return items;
  }

  listWorkspaceCheckpoints({ workspace }) {
    const wsDir = this.getWorkspaceDir(workspace);
    let sessionNames;
    try {
      sessionNames = fs.readdirSync(wsDir);
    } catch {
      return [];
    }
    const all = [];
    for (const sessionId of sessionNames) {
      if (!isSafeId(sessionId)) continue;
      all.push(...this.listCheckpoints({ workspace, sessionId }));
    }
    all.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    return all;
  }

  deleteSessionCheckpoints({ workspace, sessionId }) {
    if (!isSafeId(sessionId)) return false;
    try {
      fs.rmSync(this.getSessionDir(workspace, sessionId), { recursive: true, force: true });
      return true;
    } catch {
      return false;
    }
  }

  applyRewind({ workspace, sessionId, checkpointId, files, dryRun = false }) {
    if (!isSafeId(sessionId)) {
      return { ok: false, error: `非法 sessionId: ${String(sessionId)}` };
    }
    if (!isSafeId(checkpointId)) {
      return { ok: false, error: `非法 checkpointId: ${String(checkpointId)}` };
    }

    const manifest = this.getCheckpoint({ workspace, sessionId, checkpointId });
    if (!manifest || !manifest.entries || typeof manifest.entries !== "object" || Array.isArray(manifest.entries)) {
      return { ok: false, error: `未找到属于当前会话的快照: ${checkpointId}` };
    }

    const allEntries = manifest.entries;
    let targetKeys;
    if (files !== undefined) {
      if (!Array.isArray(files)) {
        return { ok: false, error: "files 必须是字符串数组" };
      }
      targetKeys = [];
      for (const raw of files) {
        let v;
        try {
          v = validateRelativePath(workspace, raw);
        } catch (err) {
          return { ok: false, error: `拒绝回滚路径: ${err.message}` };
        }
        if (!Object.prototype.hasOwnProperty.call(allEntries, v.relPosix)) {
          return { ok: false, error: `快照中不包含文件: ${v.relPosix}` };
        }
        targetKeys.push(v.relPosix);
      }
    } else {
      targetKeys = Object.keys(allEntries).sort();
    }

    const blobsDir = this._blobsDir(workspace, sessionId);
    const restorePlan = [];
    const deletePlan = [];

    // Phase 1: strictly validate ALL entries before mutating any file on disk.
    for (const relPath of targetKeys) {
      let validated;
      try {
        validated = validateRelativePath(workspace, relPath);
      } catch (err) {
        return { ok: false, error: `拒绝回滚路径: ${err.message}` };
      }

      const entry = allEntries[relPath];
      if (!entry || typeof entry !== "object") {
        return { ok: false, error: `快照条目无效: ${relPath}` };
      }

      const { abs, relPosix } = validated;

      if (entry.existed === true) {
        if (typeof entry.hash !== "string" || !SHA256_HEX_RE.test(entry.hash)) {
          return { ok: false, error: `快照哈希无效: ${relPosix}` };
        }
        const blobPath = path.join(blobsDir, entry.hash);
        let blobBuf;
        try {
          blobBuf = fs.readFileSync(blobPath);
        } catch {
          return { ok: false, error: `快照内容块缺失: ${relPosix}` };
        }
        if (sha256Hex(blobBuf) !== entry.hash) {
          return { ok: false, error: `快照内容块校验失败: ${relPosix}` };
        }

        let needsRestore = true;
        try {
          const curStat = fs.lstatSync(abs);
          if (curStat.isSymbolicLink()) {
            return { ok: false, error: `拒绝覆盖符号链接: ${relPosix}` };
          }
          if (!curStat.isFile()) {
            return { ok: false, error: `目标不是普通文件: ${relPosix}` };
          }
          const curBuf = fs.readFileSync(abs);
          const bytesMatch = curBuf.length === blobBuf.length && curBuf.equals(blobBuf);
          const modeMatch =
            process.platform === "win32" ||
            entry.mode === undefined ||
            (curStat.mode & 0o7777) === (entry.mode & 0o7777);
          if (bytesMatch && modeMatch) needsRestore = false;
        } catch (err) {
          if (!err || err.code !== "ENOENT") {
            return { ok: false, error: `无法读取当前文件 ${relPosix}: ${err.message}` };
          }
        }

        if (needsRestore) {
          restorePlan.push({ relPosix, abs, blobBuf, mode: entry.mode });
        }
      } else if (entry.existed === false) {
        try {
          const curStat = fs.lstatSync(abs);
          if (curStat.isSymbolicLink()) {
            return { ok: false, error: `拒绝删除符号链接: ${relPosix}` };
          }
          if (!curStat.isFile()) {
            return { ok: false, error: `目标不是普通文件，拒绝删除: ${relPosix}` };
          }
          deletePlan.push({ relPosix, abs });
        } catch (err) {
          if (!err || err.code !== "ENOENT") {
            return { ok: false, error: `无法检查待删除文件 ${relPosix}: ${err.message}` };
          }
        }
      } else {
        return { ok: false, error: `快照条目缺少 existed 状态: ${relPosix}` };
      }
    }

    const wouldRestore = restorePlan.map((x) => x.relPosix);
    const wouldDelete = deletePlan.map((x) => x.relPosix);

    if (dryRun) {
      return {
        ok: true,
        dryRun: true,
        checkpointId,
        sessionId,
        label: manifest.label || "",
        wouldRestore,
        wouldDelete,
        restored: [],
        deleted: [],
      };
    }

    // Phase 2: apply validated restore/delete operations.
    const restored = [];
    const deleted = [];
    try {
      for (const item of restorePlan) {
        // Re-verify path and parent dir symlink integrity before write.
        const check = validateRelativePath(workspace, item.relPosix);
        fs.mkdirSync(path.dirname(check.abs), { recursive: true });
        const parentReal = fs.realpathSync(path.dirname(check.abs));
        if (!isInsideDir(check.wsReal, parentReal)) {
          throw new Error(`父目录符号链接逃逸: ${item.relPosix}`);
        }
        const tmpPath = path.join(
          path.dirname(check.abs),
          `.openzcode_rewind_${process.pid}_${crypto.randomBytes(6).toString("hex")}`
        );
        try {
          fs.writeFileSync(tmpPath, item.blobBuf);
          if (item.mode !== undefined && Number.isInteger(item.mode)) {
            try { fs.chmodSync(tmpPath, item.mode & 0o7777); } catch {}
          }
          fs.renameSync(tmpPath, check.abs);
        } catch (writeErr) {
          try { fs.unlinkSync(tmpPath); } catch {}
          throw writeErr;
        }
        if (item.mode !== undefined && Number.isInteger(item.mode)) {
          try { fs.chmodSync(check.abs, item.mode & 0o7777); } catch {}
        }
        restored.push(item.relPosix);
      }

      for (const item of deletePlan) {
        const check = validateRelativePath(workspace, item.relPosix);
        const st = fs.lstatSync(check.abs);
        if (st.isSymbolicLink() || !st.isFile()) {
          throw new Error(`目标类型异常，拒绝删除: ${item.relPosix}`);
        }
        fs.unlinkSync(check.abs);
        deleted.push(item.relPosix);
      }
    } catch (err) {
      return {
        ok: false,
        error: `回滚执行失败: ${err.message}`,
        wouldRestore,
        wouldDelete,
        restored,
        deleted,
      };
    }

    return {
      ok: true,
      dryRun: false,
      checkpointId,
      sessionId,
      label: manifest.label || "",
      wouldRestore,
      wouldDelete,
      restored,
      deleted,
    };
  }
}

module.exports = {
  FileCheckpointStore,
  DEFAULT_MAX_FILE_BYTES,
  DEFAULT_MAX_FILES,
  workspaceHash,
  validateRelativePath,
  isSafeId,
};
