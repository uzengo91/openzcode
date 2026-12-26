"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const PAIRING_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // 32 unambiguous chars (5 bits/char)
const DEFAULT_PAIRING_TTL_MS = 10 * 60 * 1000;
const DEFAULT_PAIRING_MAX_ATTEMPTS = 5;
const DEFAULT_PAIRING_LENGTH = 8;
const DEFAULT_USER_MAX_FAILED_ATTEMPTS = 10;
const DEFAULT_USER_WINDOW_MS = 10 * 60 * 1000;
const BINDINGS_FILENAME = "channels-bindings.json";
const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

const PAIRING_DIGEST_HEX_RE = /^[0-9a-f]{64}$/;
const PAIRING_SALT_HEX_RE = /^[0-9a-f]{16,128}$/;

function sha256Buffer(value) {
  return crypto.createHash("sha256").update(String(value), "utf8").digest();
}

function hashPairingCode(normalizedCode, saltHex) {
  return crypto
    .createHmac("sha256", Buffer.from(saltHex, "hex"))
    .update(String(normalizedCode), "utf8")
    .digest();
}

/**
 * Constant-time string comparison via SHA-256 digests + `crypto.timingSafeEqual`
 * so neither content nor length leaks via timing side-channels.
 */
function safeEqualString(provided, expected) {
  if (typeof provided !== "string" || typeof expected !== "string") return false;
  if (!provided || !expected) return false;
  return crypto.timingSafeEqual(sha256Buffer(provided), sha256Buffer(expected));
}

/**
 * Constant-time comparison between a precomputed SHA-256 digest and a candidate string.
 */
function safeEqualDigest(candidate, expectedDigest) {
  if (typeof candidate !== "string" || !candidate) return false;
  if (!Buffer.isBuffer(expectedDigest) || expectedDigest.length !== 32) return false;
  return crypto.timingSafeEqual(sha256Buffer(candidate), expectedDigest);
}

/**
 * Constant-time comparison between a normalized pairing code and a salted HMAC-SHA256 digest.
 */
function safeEqualPairingDigest(normalizedCode, saltHex, expectedDigest) {
  if (typeof normalizedCode !== "string" || !normalizedCode) return false;
  if (typeof saltHex !== "string" || !PAIRING_SALT_HEX_RE.test(saltHex)) return false;
  if (!Buffer.isBuffer(expectedDigest) || expectedDigest.length !== 32) return false;
  return crypto.timingSafeEqual(hashPairingCode(normalizedCode, saltHex), expectedDigest);
}

function normalizeId(value) {
  if (value === null || value === undefined) return "";
  const s = String(value).trim();
  if (!s || UNSAFE_KEYS.has(s)) return "";
  return s;
}

function normalizeChannel(channel) {
  return normalizeId(channel).toLowerCase();
}

function normalizePairingCode(code) {
  if (typeof code !== "string") return "";
  return code.trim().toUpperCase().replace(/\s+/g, "");
}

function bindingKey(channel, userId, chatId) {
  return `${normalizeChannel(channel)}\0${normalizeId(userId)}\0${normalizeId(chatId)}`;
}

function chatKey(channel, chatId) {
  return `${normalizeChannel(channel)}:${normalizeId(chatId)}`;
}

/**
 * Generate a cryptographically random one-time pairing code string.
 */
function generatePairingCode(length = DEFAULT_PAIRING_LENGTH) {
  const len = Number.isInteger(length) && length >= 6 && length <= 64 ? length : DEFAULT_PAIRING_LENGTH;
  let out = "";
  for (let i = 0; i < len; i += 1) {
    out += PAIRING_ALPHABET[crypto.randomInt(0, PAIRING_ALPHABET.length)];
  }
  return out;
}

function normalizeAllowSet(list) {
  const set = new Set();
  if (!list) return set;
  const iterable = list instanceof Set || Array.isArray(list) ? list : [];
  for (const raw of iterable) {
    const entry = normalizeId(raw);
    if (!entry) continue;
    const colonIdx = entry.indexOf(":");
    if (colonIdx > 0) {
      const ch = entry.slice(0, colonIdx).trim().toLowerCase();
      const id = entry.slice(colonIdx + 1).trim();
      if (ch && id) set.add(`${ch}:${id}`);
    } else {
      set.add(entry);
    }
  }
  return set;
}

function matchesAllowSet(set, channel, id) {
  if (!set || set.size === 0 || !id) return false;
  const ch = normalizeChannel(channel);
  const normId = normalizeId(id);
  if (!normId) return false;
  if (ch && set.has(`${ch}:${normId}`)) return true;
  return set.has(normId);
}

function atomicWriteJson0600(filePath, data) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const suffix = `${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  const tmpPath = `${filePath}.${suffix}`;
  const serialized = JSON.stringify(data, null, 2) + "\n";
  try {
    fs.writeFileSync(tmpPath, serialized, { encoding: "utf8", mode: 0o600 });
    try {
      fs.chmodSync(tmpPath, 0o600);
    } catch {
      // Non-POSIX filesystems (e.g. Windows) may ignore chmod.
    }
    fs.renameSync(tmpPath, filePath);
    try {
      fs.chmodSync(filePath, 0o600);
    } catch {
      // Best-effort on non-POSIX filesystems.
    }
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {}
    throw err;
  }
}

/**
 * Default-deny channel authorization store supporting explicit allowlists,
 * single-use expiring rate-limited pairing codes verified with `timingSafeEqual`
 * (persisted only as salted HMAC-SHA256 digests so `--web` and `--channels` share
 * pairing state without storing plaintext codes), and `0600` atomic persistence.
 */
class ChannelAuthStore {
  constructor(options = {}) {
    this.configDir = typeof options.configDir === "string" && options.configDir.trim()
      ? path.resolve(options.configDir.trim())
      : null;
    this.filePath = typeof options.filePath === "string" && options.filePath.trim()
      ? path.resolve(options.filePath.trim())
      : this.configDir
        ? path.join(this.configDir, BINDINGS_FILENAME)
        : null;
    this.allowedUsers = normalizeAllowSet(options.allowedUsers);
    this.allowedChats = normalizeAllowSet(options.allowedChats);
    this.defaultTtlMs =
      typeof options.pairingTtlMs === "number" && options.pairingTtlMs > 0
        ? options.pairingTtlMs
        : DEFAULT_PAIRING_TTL_MS;
    this.defaultMaxAttempts =
      Number.isInteger(options.pairingMaxAttempts) && options.pairingMaxAttempts >= 1
        ? options.pairingMaxAttempts
        : DEFAULT_PAIRING_MAX_ATTEMPTS;
    this.userMaxFailedAttempts =
      Number.isInteger(options.userMaxFailedAttempts) && options.userMaxFailedAttempts >= 1
        ? options.userMaxFailedAttempts
        : DEFAULT_USER_MAX_FAILED_ATTEMPTS;
    this.userWindowMs =
      typeof options.userWindowMs === "number" && options.userWindowMs > 0
        ? options.userWindowMs
        : DEFAULT_USER_WINDOW_MS;
    this.now = typeof options.now === "function" ? options.now : () => Date.now();

    /** @type {Map<string, { channel: string, userId: string, chatId: string, pairedAt: number }>} */
    this.bindings = new Map();
    /** @type {Map<string, string>} chatKey -> sessionId */
    this.sessions = new Map();
    /** @type {Array<{ id: string, salt: string, digest: Buffer, createdAt: number, expiresAt: number, maxAttempts: number, attempts: number, channel: string | null }>} */
    this._pairingCodes = [];
    /** @type {Map<string, number[]>} */
    this._userFailures = new Map();

    if (this.filePath) {
      this.load();
    }
  }

  _reloadFromDisk() {
    if (!this.filePath) return;
    this.load();
  }

  load() {
    this.bindings.clear();
    this.sessions.clear();
    this._pairingCodes = [];

    if (!this.filePath || !fs.existsSync(this.filePath)) return;
    let raw;
    try {
      raw = JSON.parse(fs.readFileSync(this.filePath, "utf8"));
    } catch {
      // Corrupt state fails closed with empty bindings/pairing codes.
      return;
    }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;

    if (Array.isArray(raw.bindings)) {
      for (const item of raw.bindings) {
        if (!item || typeof item !== "object") continue;
        const channel = normalizeChannel(item.channel);
        const userId = normalizeId(item.userId);
        const chatId = normalizeId(item.chatId);
        if (!channel || !userId || !chatId) continue;
        const key = bindingKey(channel, userId, chatId);
        this.bindings.set(key, {
          channel,
          userId,
          chatId,
          pairedAt: typeof item.pairedAt === "number" && Number.isFinite(item.pairedAt) ? item.pairedAt : 0,
        });
      }
    }

    if (raw.sessions && typeof raw.sessions === "object" && !Array.isArray(raw.sessions)) {
      for (const [key, sessionId] of Object.entries(raw.sessions)) {
        if (UNSAFE_KEYS.has(key)) continue;
        const sid = normalizeId(sessionId);
        if (!sid) continue;
        this.sessions.set(key, sid);
      }
    }

    // Legacy files without `pairingCodes` stay backward compatible as empty array.
    if (Array.isArray(raw.pairingCodes)) {
      for (const item of raw.pairingCodes) {
        if (!item || typeof item !== "object") continue;
        const salt = typeof item.salt === "string" ? item.salt.toLowerCase() : "";
        const digestHex = typeof item.digest === "string" ? item.digest.toLowerCase() : "";
        if (!PAIRING_SALT_HEX_RE.test(salt) || !PAIRING_DIGEST_HEX_RE.test(digestHex)) continue;
        const expiresAt = typeof item.expiresAt === "number" && Number.isFinite(item.expiresAt) ? item.expiresAt : 0;
        if (expiresAt <= 0) continue;
        const maxAttempts =
          Number.isInteger(item.maxAttempts) && item.maxAttempts >= 1
            ? item.maxAttempts
            : this.defaultMaxAttempts;
        const attempts = Number.isInteger(item.attempts) && item.attempts >= 0 ? item.attempts : 0;
        if (attempts >= maxAttempts) continue;
        const createdAt =
          typeof item.createdAt === "number" && Number.isFinite(item.createdAt) ? item.createdAt : 0;
        const channel = item.channel ? normalizeChannel(item.channel) : null;
        this._pairingCodes.push({
          id: typeof item.id === "string" && item.id.trim() ? item.id.trim() : crypto.randomBytes(6).toString("hex"),
          salt,
          digest: Buffer.from(digestHex, "hex"),
          createdAt,
          expiresAt,
          maxAttempts,
          attempts,
          channel: channel || null,
        });
      }
    }
  }

  save() {
    if (!this.filePath) return;
    const sessionsObj = Object.create(null);
    for (const [k, v] of this.sessions.entries()) {
      if (!UNSAFE_KEYS.has(k) && v) {
        sessionsObj[k] = v;
      }
    }
    const ts = this.now();
    this._pruneExpired(ts);
    const pairingCodes = this._pairingCodes
      .filter((rec) => rec.attempts < rec.maxAttempts && ts < rec.expiresAt)
      .map((rec) => ({
        id: rec.id,
        salt: rec.salt,
        digest: rec.digest.toString("hex"),
        channel: rec.channel || null,
        createdAt: rec.createdAt,
        expiresAt: rec.expiresAt,
        attempts: rec.attempts,
        maxAttempts: rec.maxAttempts,
      }));
    const payload = {
      version: 1,
      bindings: Array.from(this.bindings.values()),
      sessions: sessionsObj,
      pairingCodes,
    };
    atomicWriteJson0600(this.filePath, payload);
  }

  _pruneExpired(ts = this.now()) {
    const expired = [];
    const active = [];
    for (const rec of this._pairingCodes) {
      if (ts >= rec.expiresAt || rec.attempts >= rec.maxAttempts) {
        expired.push(rec);
      } else {
        active.push(rec);
      }
    }
    this._pairingCodes = active;
    return expired;
  }

  _recordUserFailure(uKey, ts) {
    const prev = this._userFailures.get(uKey) || [];
    const cutoff = ts - this.userWindowMs;
    const kept = prev.filter((t) => t > cutoff);
    kept.push(ts);
    this._userFailures.set(uKey, kept);
    return kept.length;
  }

  _isUserRateLimited(uKey, ts) {
    const prev = this._userFailures.get(uKey);
    if (!prev || prev.length === 0) return false;
    const cutoff = ts - this.userWindowMs;
    const kept = prev.filter((t) => t > cutoff);
    if (kept.length === 0) {
      this._userFailures.delete(uKey);
      return false;
    }
    this._userFailures.set(uKey, kept);
    return kept.length >= this.userMaxFailedAttempts;
  }

  /**
   * Issue a new single-use pairing code persisted only as a salted HMAC-SHA256 digest
   * in `channels-bindings.json` (never plaintext).
   */
  generatePairingCode(options = {}) {
    this._reloadFromDisk();
    const ts = this.now();
    this._pruneExpired(ts);
    const ttlMs = typeof options.ttlMs === "number" && options.ttlMs > 0 ? options.ttlMs : this.defaultTtlMs;
    const maxAttempts =
      Number.isInteger(options.maxAttempts) && options.maxAttempts >= 1
        ? options.maxAttempts
        : this.defaultMaxAttempts;
    const channel = options.channel ? normalizeChannel(options.channel) : null;
    const code = generatePairingCode(options.length || DEFAULT_PAIRING_LENGTH);
    const salt = crypto.randomBytes(16).toString("hex");
    const record = {
      id: crypto.randomBytes(6).toString("hex"),
      salt,
      digest: hashPairingCode(normalizePairingCode(code), salt),
      createdAt: ts,
      expiresAt: ts + ttlMs,
      maxAttempts,
      attempts: 0,
      channel: channel || null,
    };
    this._pairingCodes.push(record);
    this.save();
    return {
      code,
      expiresAt: record.expiresAt,
      ttlMs,
      maxAttempts,
      channel: record.channel,
    };
  }

  /**
   * Verify a pairing code in constant time and atomically consume it while binding
   * `(channel, userId, chatId)` on success.
   */
  pair({ code, channel, userId, chatId }) {
    const ch = normalizeChannel(channel);
    const uid = normalizeId(userId);
    const cid = normalizeId(chatId);
    if (!ch || !uid || !cid) {
      return { ok: false, reason: "invalid_identity" };
    }

    const ts = this.now();
    const uKey = `${ch}\0${uid}`;
    if (this._isUserRateLimited(uKey, ts)) {
      return { ok: false, reason: "rate_limited" };
    }

    const normalizedCode = normalizePairingCode(code);
    if (!normalizedCode) {
      this._recordUserFailure(uKey, ts);
      return { ok: false, reason: "invalid_code" };
    }

    this._reloadFromDisk();
    const expiredRecords = this._pruneExpired(ts);

    // Check active records without short-circuiting so timing does not leak which code matched.
    let matchedIndex = -1;
    let channelMismatch = false;
    for (let i = 0; i < this._pairingCodes.length; i += 1) {
      const rec = this._pairingCodes[i];
      const eq = safeEqualPairingDigest(normalizedCode, rec.salt, rec.digest);
      if (eq) {
        if (rec.channel && rec.channel !== ch) {
          channelMismatch = true;
        } else if (matchedIndex === -1) {
          matchedIndex = i;
        }
      }
    }

    if (matchedIndex >= 0) {
      this._pairingCodes.splice(matchedIndex, 1);
      this._userFailures.delete(uKey);
      const entry = { channel: ch, userId: uid, chatId: cid, pairedAt: ts };
      this.bindings.set(bindingKey(ch, uid, cid), entry);
      // Persist consumed code removal + new binding in a single atomic write (no reload).
      this.save();
      return { ok: true, binding: entry };
    }

    let matchedExpired = false;
    for (const rec of expiredRecords) {
      if (safeEqualPairingDigest(normalizedCode, rec.salt, rec.digest)) {
        matchedExpired = true;
      }
    }

    // Penalize attempt counters on active candidate codes to prevent brute-force guessing.
    let exhausted = false;
    let attemptsChanged = false;
    const remaining = [];
    for (const rec of this._pairingCodes) {
      if (!rec.channel || rec.channel === ch) {
        rec.attempts += 1;
        attemptsChanged = true;
        if (rec.attempts >= rec.maxAttempts) {
          exhausted = true;
          continue;
        }
      }
      remaining.push(rec);
    }
    this._pairingCodes = remaining;

    if (expiredRecords.length > 0 || attemptsChanged) {
      this.save();
    }

    this._recordUserFailure(uKey, ts);

    if (channelMismatch) {
      return { ok: false, reason: "channel_mismatch" };
    }
    if (matchedExpired) {
      return { ok: false, reason: "expired" };
    }
    if (exhausted) {
      return { ok: false, reason: "max_attempts_exceeded" };
    }
    return { ok: false, reason: "invalid_code" };
  }

  bind({ channel, userId, chatId, pairedAt = this.now() }) {
    const ch = normalizeChannel(channel);
    const uid = normalizeId(userId);
    const cid = normalizeId(chatId);
    if (!ch || !uid || !cid) {
      throw new TypeError("bind requires non-empty channel, userId, and chatId");
    }
    this._reloadFromDisk();
    const entry = { channel: ch, userId: uid, chatId: cid, pairedAt };
    this.bindings.set(bindingKey(ch, uid, cid), entry);
    this.save();
    return entry;
  }

  unbind({ channel, userId, chatId }) {
    this._reloadFromDisk();
    const removed = this.bindings.delete(bindingKey(channel, userId, chatId));
    if (removed) this.save();
    return removed;
  }

  /**
   * Default-deny authorization check: only allowlisted users/chats or explicitly paired
   * `(channel, userId, chatId)` tuples are permitted.
   */
  isAuthorized({ channel, userId, chatId } = {}) {
    const ch = normalizeChannel(channel);
    const uid = normalizeId(userId);
    const cid = normalizeId(chatId);
    if (!ch || (!uid && !cid)) return false;

    if (uid && matchesAllowSet(this.allowedUsers, ch, uid)) return true;
    if (cid && matchesAllowSet(this.allowedChats, ch, cid)) return true;
    if (uid && cid) {
      this._reloadFromDisk();
      if (this.bindings.has(bindingKey(ch, uid, cid))) return true;
    }
    return false;
  }

  getActiveSession(channel, chatId) {
    const ch = normalizeChannel(channel);
    const cid = normalizeId(chatId);
    if (!ch || !cid) return null;
    this._reloadFromDisk();
    return this.sessions.get(chatKey(ch, cid)) || null;
  }

  setActiveSession(channel, chatId, sessionId) {
    const ch = normalizeChannel(channel);
    const cid = normalizeId(chatId);
    const sid = normalizeId(sessionId);
    if (!ch || !cid) {
      throw new TypeError("setActiveSession requires non-empty channel and chatId");
    }
    this._reloadFromDisk();
    const key = chatKey(ch, cid);
    if (!sid) {
      this.sessions.delete(key);
    } else {
      this.sessions.set(key, sid);
    }
    this.save();
  }

  listBindings() {
    this._reloadFromDisk();
    return Array.from(this.bindings.values()).map((b) => ({ ...b }));
  }

  /**
   * Return a sanitized status summary suitable for admin/UI inspection.
   * Never exposes pairing code plaintext, salt, or digest.
   */
  getStatus() {
    this._reloadFromDisk();
    const expired = this._pruneExpired(this.now());
    if (expired.length > 0 && this.filePath) {
      this.save();
    }
    const bindings = Array.from(this.bindings.values()).map((b) => {
      const sessionId = this.sessions.get(chatKey(b.channel, b.chatId));
      const entry = {
        channel: b.channel,
        userId: b.userId,
        chatId: b.chatId,
        boundAt: typeof b.pairedAt === "number" && Number.isFinite(b.pairedAt) ? b.pairedAt : 0,
      };
      if (sessionId) {
        entry.sessionId = sessionId;
      }
      return entry;
    });
    return {
      bindingCount: bindings.length,
      bindings,
      activePairingCount: this._pairingCodes.length,
    };
  }

  getSessionRoutes() {
    this._reloadFromDisk();
    const routes = [];
    for (const [k, sessionId] of this.sessions.entries()) {
      const idx = k.indexOf(":");
      if (idx <= 0) continue;
      routes.push({
        channel: k.slice(0, idx),
        chatId: k.slice(idx + 1),
        sessionId,
      });
    }
    return routes;
  }
}

module.exports = {
  BINDINGS_FILENAME,
  DEFAULT_PAIRING_TTL_MS,
  DEFAULT_PAIRING_MAX_ATTEMPTS,
  DEFAULT_PAIRING_LENGTH,
  sha256Buffer,
  safeEqualString,
  safeEqualDigest,
  generatePairingCode,
  normalizePairingCode,
  ChannelAuthStore,
};
