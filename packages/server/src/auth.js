"use strict";

const crypto = require("node:crypto");

function normalizeHostName(host) {
  if (typeof host !== "string") return "";
  let h = host.trim().toLowerCase();
  if (h.startsWith("[") && h.endsWith("]")) {
    h = h.slice(1, -1);
  }
  return h;
}

function isLoopbackHost(host) {
  const h = normalizeHostName(host);
  if (!h) return false;
  if (h === "localhost" || h === "::1" || h === "::ffff:127.0.0.1") return true;
  if (h === "127.0.0.1") return true;
  const ipv4Match = h.match(/^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4Match) {
    return ipv4Match.slice(1).every((oct) => Number(oct) <= 255);
  }
  return false;
}

function generateToken() {
  return crypto.randomBytes(24).toString("base64url");
}

function resolveAuthConfig({ host = "127.0.0.1", token, noToken = false } = {}) {
  if (typeof token === "string" && token.trim()) {
    return {
      authRequired: true,
      token: token.trim(),
      generated: false,
    };
  }
  if (noToken === true) {
    return {
      authRequired: false,
      token: null,
      generated: false,
    };
  }
  if (isLoopbackHost(host)) {
    return {
      authRequired: false,
      token: null,
      generated: false,
    };
  }
  return {
    authRequired: true,
    token: generateToken(),
    generated: true,
  };
}

function sha256Buffer(value) {
  return crypto.createHash("sha256").update(value, "utf8").digest();
}

/**
 * Constant-time token equality check using SHA-256 digests + `crypto.timingSafeEqual`
 * so neither token content nor token length leaks via timing side-channels.
 */
function safeTokenEqual(provided, expected) {
  if (typeof provided !== "string" || typeof expected !== "string") return false;
  if (!provided || !expected) return false;
  const digestA = sha256Buffer(provided);
  const digestB = sha256Buffer(expected);
  return crypto.timingSafeEqual(digestA, digestB);
}

function extractToken(req, parsedUrl) {
  const authHeader = req && req.headers ? req.headers.authorization : undefined;
  if (typeof authHeader === "string") {
    const match = authHeader.match(/^\s*Bearer\s+(.+?)\s*$/i);
    if (match && match[1]) {
      return match[1];
    }
  }
  if (parsedUrl && parsedUrl.searchParams) {
    const qToken = parsedUrl.searchParams.get("token");
    if (typeof qToken === "string" && qToken.trim()) {
      return qToken.trim();
    }
  }
  return null;
}

function isOriginAllowed(req, { authRequired = false } = {}) {
  const origin = req && req.headers ? req.headers.origin : undefined;
  if (origin === undefined || origin === null || origin === "") {
    return true;
  }
  let originUrl;
  try {
    originUrl = new URL(String(origin));
  } catch {
    return false;
  }
  if (originUrl.protocol !== "http:" && originUrl.protocol !== "https:") {
    return false;
  }

  const hostHeader = String((req.headers && req.headers.host) || "").trim().toLowerCase();
  if (hostHeader && originUrl.host.toLowerCase() === hostHeader) {
    return true;
  }

  // On loopback without a token, allow other loopback origins only when host itself is loopback
  // to block cross-site browser CSRF/CSWSH from remote web pages.
  if (!authRequired) {
    const hostOnly = hostHeader.startsWith("[")
      ? hostHeader.slice(0, hostHeader.indexOf("]") + 1)
      : hostHeader.split(":")[0];
    if (isLoopbackHost(originUrl.hostname) && isLoopbackHost(hostOnly)) {
      return true;
    }
    return false;
  }

  // When token auth is required, allow cross-origin API/WS clients that also present a valid token.
  return true;
}

function authorizeRequest(req, parsedUrl, authConfig) {
  const authRequired = Boolean(authConfig && authConfig.authRequired);
  if (!isOriginAllowed(req, { authRequired })) {
    return {
      ok: false,
      status: 403,
      code: "ORIGIN_FORBIDDEN",
      message: "Cross-origin request denied",
    };
  }
  if (!authRequired) {
    return { ok: true };
  }
  const provided = extractToken(req, parsedUrl);
  if (!provided || !safeTokenEqual(provided, authConfig.token)) {
    return {
      ok: false,
      status: 401,
      code: "UNAUTHORIZED",
      message: "Valid Bearer or ?token authentication is required",
    };
  }
  return { ok: true };
}

module.exports = {
  isLoopbackHost,
  generateToken,
  resolveAuthConfig,
  safeTokenEqual,
  extractToken,
  isOriginAllowed,
  authorizeRequest,
};
