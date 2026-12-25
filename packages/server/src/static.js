"use strict";

const fs = require("node:fs");
const path = require("node:path");

const MIME_TYPES = Object.freeze({
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".cjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".txt": "text/plain; charset=utf-8",
  ".wasm": "application/wasm",
  ".xml": "application/xml; charset=utf-8",
});

function isInsideRoot(rootReal, candidateReal) {
  const rel = path.relative(rootReal, candidateReal);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function getMimeType(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  return MIME_TYPES[ext] || "application/octet-stream";
}

function resolveDefaultStaticDir() {
  const candidate = path.resolve(__dirname, "..", "..", "ui", "dist");
  try {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) {
      return candidate;
    }
  } catch {}
  return null;
}

function sendText(res, status, message) {
  const body = Buffer.from(message, "utf8");
  res.writeHead(status, {
    "Content-Type": "text/plain; charset=utf-8",
    "Content-Length": body.length,
    "X-Content-Type-Options": "nosniff",
  });
  res.end(body);
}

function sendFile(req, res, filePath, rootReal) {
  let realFile;
  let stat;
  try {
    realFile = fs.realpathSync(filePath);
    if (!isInsideRoot(rootReal, realFile)) {
      sendText(res, 403, "Forbidden");
      return true;
    }
    stat = fs.statSync(realFile);
    if (!stat.isFile()) return false;
  } catch {
    return false;
  }

  const ext = path.extname(realFile).toLowerCase();
  const isHtml = ext === ".html" || ext === ".htm";
  res.writeHead(200, {
    "Content-Type": getMimeType(realFile),
    "Content-Length": stat.size,
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": isHtml ? "no-cache" : "public, max-age=3600",
  });
  if (req.method === "HEAD") {
    res.end();
    return true;
  }
  const stream = fs.createReadStream(realFile);
  stream.on("error", () => {
    if (!res.headersSent) sendText(res, 500, "Internal Server Error");
    else res.destroy();
  });
  stream.pipe(res);
  return true;
}

/**
 * Create a safe static asset handler with strict traversal/symlink escape protection
 * and SPA HTML fallback for non-`/api/*` extensionless GET/HEAD routes.
 */
function createStaticHandler(staticDir) {
  if (!staticDir || typeof staticDir !== "string") {
    return () => false;
  }

  let rootReal = null;
  try {
    const resolved = path.resolve(staticDir);
    if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) {
      rootReal = fs.realpathSync(resolved);
    }
  } catch {
    rootReal = null;
  }

  if (!rootReal) {
    return () => false;
  }

  const indexPath = path.join(rootReal, "index.html");

  return function serveStatic(req, res, pathname) {
    if (req.method !== "GET" && req.method !== "HEAD") return false;
    if (pathname === "/api" || pathname.startsWith("/api/") || pathname === "/ws") {
      return false;
    }

    let decoded;
    try {
      decoded = decodeURIComponent(pathname || "/");
    } catch {
      sendText(res, 400, "Bad Request");
      return true;
    }

    if (decoded.includes("\0") || decoded.includes("\\")) {
      sendText(res, 403, "Forbidden");
      return true;
    }

    const segments = decoded.split("/");
    if (segments.some((seg) => seg === "..")) {
      sendText(res, 403, "Forbidden");
      return true;
    }

    const rel = decoded.replace(/^\/+/, "");
    const candidate = path.resolve(rootReal, rel || ".");
    if (!isInsideRoot(rootReal, candidate)) {
      sendText(res, 403, "Forbidden");
      return true;
    }

    let stat = null;
    try {
      // Check lstat/realpath before serving to block symlink escapes.
      const realCandidate = fs.realpathSync(candidate);
      if (!isInsideRoot(rootReal, realCandidate)) {
        sendText(res, 403, "Forbidden");
        return true;
      }
      stat = fs.statSync(realCandidate);
      if (stat.isFile()) {
        return sendFile(req, res, realCandidate, rootReal);
      }
      if (stat.isDirectory()) {
        const dirIndex = path.join(realCandidate, "index.html");
        if (sendFile(req, res, dirIndex, rootReal)) {
          return true;
        }
      }
    } catch (err) {
      if (err && err.code !== "ENOENT" && err.code !== "ENOTDIR") {
        sendText(res, 403, "Forbidden");
        return true;
      }
      // If a symlink exists at candidate and points outside/dangles, deny it instead of SPA fallback.
      try {
        if (fs.lstatSync(candidate).isSymbolicLink()) {
          sendText(res, 403, "Forbidden");
          return true;
        }
      } catch {}
    }

    // SPA HTML fallback only for non-API routes without a file extension.
    const baseName = path.posix.basename(decoded);
    const hasExtension = baseName.includes(".") && !baseName.startsWith(".");
    if (!hasExtension && sendFile(req, res, indexPath, rootReal)) {
      return true;
    }

    sendText(res, 404, "Not Found");
    return true;
  };
}

module.exports = {
  MIME_TYPES,
  getMimeType,
  resolveDefaultStaticDir,
  createStaticHandler,
};
