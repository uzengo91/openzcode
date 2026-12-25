// Zero-dependency desktop auto-updater helper for OpenZCode.
// Queries GitHub Releases API, enforces strict HTTPS + GitHub domain allowlist,
// parses SemVer safely (including prereleases), verifies SHA-256 digests with
// crypto.timingSafeEqual, and degrades gracefully on offline/rate-limit errors.
"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");

const DEFAULT_REPO = "uzengo91/openzcode";
const DEFAULT_TIMEOUT_MS = 10_000;
const REPO_PATTERN = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
const SEMVER_PATTERN =
  /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/;
const SHA256_HEX_PATTERN = /^[0-9a-fA-F]{64}$/;
const SHA256_DIGEST_PATTERN = /^sha256:([0-9a-fA-F]{64})$/;
const ALLOWED_EXACT_HOSTS = new Set([
  "github.com",
  "api.github.com",
  "objects.githubusercontent.com",
]);
const GITHUB_USERCONTENT_SUBDOMAIN_PATTERN =
  /^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.githubusercontent\.com$/;
const HASH_CHUNK_BYTES = 64 * 1024;

function parseSemver(input) {
  if (typeof input !== "string") {
    throw new TypeError(`Invalid semver value: expected string, got ${typeof input}`);
  }
  const trimmed = input.trim();
  const match = SEMVER_PATTERN.exec(trimmed);
  if (!match) {
    throw new TypeError(`Invalid semver string: "${input}"`);
  }
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  const prerelease = match[4] ? match[4].split(".") : [];
  const build = match[5] ? match[5].split(".") : [];
  const normalized = `${major}.${minor}.${patch}${match[4] ? `-${match[4]}` : ""}`;
  return { major, minor, patch, prerelease, build, normalized };
}

function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);

  if (pa.major !== pb.major) return pa.major < pb.major ? -1 : 1;
  if (pa.minor !== pb.minor) return pa.minor < pb.minor ? -1 : 1;
  if (pa.patch !== pb.patch) return pa.patch < pb.patch ? -1 : 1;

  const preA = pa.prerelease;
  const preB = pb.prerelease;
  if (preA.length === 0 && preB.length === 0) return 0;
  if (preA.length === 0) return 1;
  if (preB.length === 0) return -1;

  const len = Math.min(preA.length, preB.length);
  for (let i = 0; i < len; i += 1) {
    const idA = preA[i];
    const idB = preB[i];
    if (idA === idB) continue;

    const numA = /^\d+$/.test(idA);
    const numB = /^\d+$/.test(idB);
    if (numA && numB) {
      const nA = BigInt(idA);
      const nB = BigInt(idB);
      return nA < nB ? -1 : 1;
    }
    if (numA !== numB) {
      return numA ? -1 : 1;
    }
    return idA < idB ? -1 : 1;
  }

  if (preA.length === preB.length) return 0;
  return preA.length < preB.length ? -1 : 1;
}

function isAllowedGitHubHost(hostname) {
  const host = String(hostname || "").toLowerCase();
  if (!host || host.endsWith(".")) return false;
  if (ALLOWED_EXACT_HOSTS.has(host)) return true;
  return GITHUB_USERCONTENT_SUBDOMAIN_PATTERN.test(host);
}

function validateGitHubUrl(rawUrl, label = "URL") {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) {
    throw new Error(`Untrusted ${label}: missing URL`);
  }
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error(`Untrusted ${label}: invalid URL "${rawUrl}"`);
  }
  if (parsed.protocol !== "https:") {
    throw new Error(`Untrusted ${label}: protocol must be https: (got ${parsed.protocol})`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(`Untrusted ${label}: credentials in URL are forbidden`);
  }
  if (parsed.port && parsed.port !== "443") {
    throw new Error(`Untrusted ${label}: non-default HTTPS port is forbidden`);
  }
  if (!isAllowedGitHubHost(parsed.hostname)) {
    throw new Error(`Untrusted ${label}: host "${parsed.hostname}" is not an allowed GitHub domain`);
  }
  return parsed.toString();
}

function validateRepo(repo) {
  const value = String(repo || "").trim();
  if (!REPO_PATTERN.test(value)) {
    throw new Error(`Invalid GitHub repository slug: "${repo}"`);
  }
  const [owner, name] = value.split("/");
  if (
    owner === "." ||
    owner === ".." ||
    name === "." ||
    name === ".." ||
    owner.startsWith("-") ||
    name.startsWith("-")
  ) {
    throw new Error(`Invalid GitHub repository slug: "${repo}"`);
  }
  return `${owner}/${name}`;
}

function hashFileSync(filePath) {
  const hash = crypto.createHash("sha256");
  const fd = fs.openSync(filePath, "r");
  try {
    const buffer = Buffer.allocUnsafe(HASH_CHUNK_BYTES);
    let bytesRead = 0;
    while ((bytesRead = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) {
      hash.update(buffer.subarray(0, bytesRead));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest();
}

function verifySha256(filePathOrBuffer, expectedHex) {
  if (typeof expectedHex !== "string") return false;
  const trimmedHex = expectedHex.trim();
  if (!SHA256_HEX_PATTERN.test(trimmedHex)) return false;

  let actualDigest;
  if (Buffer.isBuffer(filePathOrBuffer) || filePathOrBuffer instanceof Uint8Array) {
    actualDigest = crypto.createHash("sha256").update(filePathOrBuffer).digest();
  } else if (typeof filePathOrBuffer === "string" && filePathOrBuffer.length > 0) {
    actualDigest = hashFileSync(filePathOrBuffer);
  } else {
    return false;
  }

  const expectedDigest = Buffer.from(trimmedHex.toLowerCase(), "hex");
  if (actualDigest.length !== expectedDigest.length) return false;
  return crypto.timingSafeEqual(actualDigest, expectedDigest);
}

function formatHttpError(response) {
  const status = Number(response?.status) || 0;
  if (status === 403 || status === 429) {
    const remaining = response?.headers?.get?.("x-ratelimit-remaining");
    const reset = response?.headers?.get?.("x-ratelimit-reset");
    if (status === 429 || remaining === "0") {
      const resetSuffix = reset ? ` (reset: ${reset})` : "";
      return `GitHub API rate limit exceeded (HTTP ${status})${resetSuffix}`;
    }
    return `GitHub API access forbidden (HTTP ${status})`;
  }
  if (status === 404) {
    return "No published GitHub release found (HTTP 404)";
  }
  return `GitHub API request failed (HTTP ${status})`;
}

function selectRelease(payload, includePrerelease) {
  if (Array.isArray(payload)) {
    let best = null;
    let bestParsed = null;
    for (const item of payload) {
      if (!item || typeof item !== "object" || item.draft) continue;
      if (!includePrerelease && item.prerelease) continue;
      let parsed;
      try {
        parsed = parseSemver(String(item.tag_name || ""));
      } catch {
        continue;
      }
      if (!bestParsed || compareSemver(parsed.normalized, bestParsed.normalized) > 0) {
        best = item;
        bestParsed = parsed;
      }
    }
    return best;
  }
  if (payload && typeof payload === "object") {
    if (payload.draft) return null;
    if (!includePrerelease && payload.prerelease) return null;
    return payload;
  }
  return null;
}

function extractAssetSha256(asset) {
  if (typeof asset?.digest === "string") {
    const match = SHA256_DIGEST_PATTERN.exec(asset.digest.trim());
    if (match) return match[1].toLowerCase();
  }
  return undefined;
}

async function checkForUpdates({
  currentVersion,
  repo = DEFAULT_REPO,
  fetchImpl = globalThis.fetch,
  channel = "stable",
  allowPrerelease = false,
  timeoutMs = DEFAULT_TIMEOUT_MS,
} = {}) {
  let currentParsed;
  try {
    currentParsed = parseSemver(currentVersion);
  } catch (err) {
    return {
      updateAvailable: false,
      currentVersion: currentVersion ?? null,
      latestVersion: null,
      error: err.message,
    };
  }

  const normalizedCurrent = currentParsed.normalized;

  let safeRepo;
  try {
    safeRepo = validateRepo(repo);
  } catch (err) {
    return {
      updateAvailable: false,
      currentVersion: normalizedCurrent,
      latestVersion: null,
      error: err.message,
    };
  }

  if (typeof fetchImpl !== "function") {
    return {
      updateAvailable: false,
      currentVersion: normalizedCurrent,
      latestVersion: null,
      error: "fetch implementation unavailable",
    };
  }

  const normalizedChannel = String(channel || "stable").trim().toLowerCase();
  const includePrerelease = Boolean(
    allowPrerelease ||
    normalizedChannel === "beta" ||
    normalizedChannel === "alpha" ||
    normalizedChannel === "next" ||
    normalizedChannel === "prerelease"
  );

  const rawEndpoint = includePrerelease
    ? `https://api.github.com/repos/${safeRepo}/releases?per_page=20`
    : `https://api.github.com/repos/${safeRepo}/releases/latest`;
  const endpoint = validateGitHubUrl(rawEndpoint, "GitHub API endpoint");

  const controller = typeof AbortController === "function" ? new AbortController() : null;
  const timer =
    controller && timeoutMs > 0
      ? setTimeout(() => controller.abort(new Error(`Update check timed out after ${timeoutMs}ms`)), timeoutMs)
      : null;
  if (timer && typeof timer.unref === "function") timer.unref();

  let response;
  let payload;
  try {
    response = await fetchImpl(endpoint, {
      method: "GET",
      headers: {
        Accept: "application/vnd.github+json",
        "User-Agent": "OpenZCode-Desktop-Updater",
      },
      ...(controller ? { signal: controller.signal } : {}),
    });
    if (!response || !response.ok) {
      return {
        updateAvailable: false,
        currentVersion: normalizedCurrent,
        latestVersion: null,
        error: formatHttpError(response),
      };
    }
    if (typeof response.url === "string" && response.url.trim()) {
      validateGitHubUrl(response.url, "redirected GitHub API URL");
    }
    payload = await response.json();
  } catch (err) {
    return {
      updateAvailable: false,
      currentVersion: normalizedCurrent,
      latestVersion: null,
      error: err && err.message ? err.message : String(err),
    };
  } finally {
    if (timer) clearTimeout(timer);
  }

  const release = selectRelease(payload, includePrerelease);
  if (!release) {
    return {
      updateAvailable: false,
      currentVersion: normalizedCurrent,
      latestVersion: null,
      error: "No matching published release found",
    };
  }

  const tagName = String(release.tag_name || "").trim();
  let latestParsed;
  try {
    latestParsed = parseSemver(tagName);
  } catch (err) {
    return {
      updateAvailable: false,
      currentVersion: normalizedCurrent,
      latestVersion: null,
      error: `Invalid release tag "${tagName}": ${err.message}`,
    };
  }

  let releaseUrl;
  try {
    releaseUrl = validateGitHubUrl(release.html_url, "releaseUrl");
  } catch (err) {
    return {
      updateAvailable: false,
      currentVersion: normalizedCurrent,
      latestVersion: null,
      error: err.message,
    };
  }

  const rawAssets = Array.isArray(release.assets) ? release.assets : [];
  const assets = [];
  for (const item of rawAssets) {
    if (!item || typeof item !== "object") continue;
    let url;
    try {
      url = validateGitHubUrl(item.browser_download_url, `asset.url (${item.name || "unknown"})`);
    } catch (err) {
      return {
        updateAvailable: false,
        currentVersion: normalizedCurrent,
        latestVersion: null,
        error: err.message,
      };
    }
    const sha256 = extractAssetSha256(item);
    const entry = {
      name: String(item.name || ""),
      url,
      size: Number.isFinite(Number(item.size)) ? Number(item.size) : 0,
    };
    if (sha256) entry.sha256 = sha256;
    assets.push(entry);
  }

  const latestVersion = latestParsed.normalized;
  const updateAvailable = compareSemver(latestVersion, normalizedCurrent) > 0;

  return {
    updateAvailable,
    currentVersion: normalizedCurrent,
    latestVersion,
    tagName,
    releaseUrl,
    notes: typeof release.body === "string" ? release.body : "",
    assets,
  };
}

module.exports = {
  DEFAULT_REPO,
  parseSemver,
  compareSemver,
  isAllowedGitHubHost,
  validateGitHubUrl,
  verifySha256,
  checkForUpdates,
};
