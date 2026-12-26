import { describe, it } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import Module from "node:module";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_DIR = path.resolve(__dirname, "..");
const ROOT_DIR = path.resolve(APP_DIR, "..", "..");
const BUILD_DESKTOP_SCRIPT = path.join(ROOT_DIR, "scripts", "build-desktop.mjs");

const {
  DEFAULT_REPO,
  compareSemver,
  parseSemver,
  isAllowedGitHubHost,
  validateGitHubUrl,
  verifySha256,
  checkForUpdates,
} = require("../host/updater");

function makeJsonResponse(body, { status = 200, headers = {} } = {}) {
  const hdrs = new Headers({ "content-type": "application/json", ...headers });
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: hdrs,
    async json() {
      return body;
    },
  };
}

describe("packages/app updater & desktop packaging", () => {
  it("compareSemver parses versions strictly including multi-digit and prerelease ordering", () => {
    assert.equal(compareSemver("0.10.0", "0.2.0"), 1);
    assert.equal(compareSemver("0.2.0", "0.10.0"), -1);
    assert.equal(compareSemver("v1.2.3", "1.2.3"), 0);
    assert.equal(compareSemver("1.2.3+build.1", "1.2.3+build.99"), 0);
    assert.equal(parseSemver("v0.6.0-beta.2+sha.abc").normalized, "0.6.0-beta.2");

    // SemVer 2.0.0 §11 precedence chain.
    const ordered = [
      "1.0.0-1",
      "1.0.0-alpha",
      "1.0.0-alpha.1",
      "1.0.0-alpha.2",
      "1.0.0-alpha.10",
      "1.0.0-alpha.beta",
      "1.0.0-beta",
      "1.0.0-beta.2",
      "1.0.0-beta.11",
      "1.0.0-rc.1",
      "1.0.0",
    ];
    for (let i = 0; i < ordered.length - 1; i += 1) {
      assert.equal(
        compareSemver(ordered[i], ordered[i + 1]),
        -1,
        `expected ${ordered[i]} < ${ordered[i + 1]}`
      );
      assert.equal(
        compareSemver(ordered[i + 1], ordered[i]),
        1,
        `expected ${ordered[i + 1]} > ${ordered[i]}`
      );
    }

    assert.throws(() => compareSemver("0.6", "0.6.0"));
    assert.throws(() => compareSemver("not-a-version", "1.0.0"));
    assert.throws(() => compareSemver("01.2.3", "1.2.3"));
  });

  it("checkForUpdates parses GitHub release response, extracts sha256 digest, and handles prerelease channel", async () => {
    const sampleSha = "a".repeat(64);
    const seenUrls = [];
    const fetchMock = async (url) => {
      seenUrls.push(String(url));
      if (String(url).includes("/releases/latest")) {
        return makeJsonResponse({
          tag_name: "v0.10.0",
          html_url: "https://github.com/uzengo91/openzcode/releases/tag/v0.10.0",
          body: "Release notes here",
          prerelease: false,
          draft: false,
          assets: [
            {
              name: "openzcode-v0.10.0-bundle.zip",
              browser_download_url: "https://objects.githubusercontent.com/github-production-release-asset/1/bundle.zip",
              size: 123456,
              digest: `sha256:${sampleSha.toUpperCase()}`,
            },
            {
              name: "OpenZCode-0.10.0-arm64.dmg",
              browser_download_url: "https://release-assets.githubusercontent.com/assets/OpenZCode.dmg",
              size: 9876543,
            },
          ],
        });
      }
      return makeJsonResponse([
        {
          tag_name: "v0.12.0-rc.1",
          html_url: "https://github.com/uzengo91/openzcode/releases/tag/v0.12.0-rc.1",
          body: "Draft ignored",
          draft: true,
          prerelease: true,
          assets: [],
        },
        {
          tag_name: "v0.11.0-beta.2",
          html_url: "https://github.com/uzengo91/openzcode/releases/tag/v0.11.0-beta.2",
          body: "Beta 2",
          draft: false,
          prerelease: true,
          assets: [],
        },
        {
          tag_name: "v0.11.0-beta.1",
          html_url: "https://github.com/uzengo91/openzcode/releases/tag/v0.11.0-beta.1",
          body: "Beta 1",
          draft: false,
          prerelease: true,
          assets: [],
        },
      ]);
    };

    const res = await checkForUpdates({ currentVersion: "0.2.0", fetchImpl: fetchMock });
    assert.equal(seenUrls[0], `https://api.github.com/repos/${DEFAULT_REPO}/releases/latest`);
    assert.equal(res.updateAvailable, true);
    assert.equal(res.currentVersion, "0.2.0");
    assert.equal(res.latestVersion, "0.10.0");
    assert.equal(res.tagName, "v0.10.0");
    assert.equal(res.releaseUrl, "https://github.com/uzengo91/openzcode/releases/tag/v0.10.0");
    assert.equal(res.notes, "Release notes here");
    assert.equal(res.assets.length, 2);
    assert.equal(res.assets[0].sha256, sampleSha);
    assert.equal(res.assets[1].sha256, undefined);

    const upToDate = await checkForUpdates({ currentVersion: "0.10.0", fetchImpl: fetchMock });
    assert.equal(upToDate.updateAvailable, false);
    assert.equal(upToDate.latestVersion, "0.10.0");

    const betaRes = await checkForUpdates({
      currentVersion: "0.10.0",
      channel: "beta",
      fetchImpl: fetchMock,
    });
    assert.equal(seenUrls[2], `https://api.github.com/repos/${DEFAULT_REPO}/releases?per_page=20`);
    assert.equal(betaRes.updateAvailable, true);
    assert.equal(betaRes.latestVersion, "0.11.0-beta.2");
  });

  it("blocks non-HTTPS and non-GitHub phishing URLs strictly", async () => {
    assert.equal(isAllowedGitHubHost("github.com"), true);
    assert.equal(isAllowedGitHubHost("api.github.com"), true);
    assert.equal(isAllowedGitHubHost("objects.githubusercontent.com"), true);
    assert.equal(isAllowedGitHubHost("release-assets.githubusercontent.com"), true);
    assert.equal(isAllowedGitHubHost("evil-github.com"), false);
    assert.equal(isAllowedGitHubHost("github.com.evil.example"), false);
    assert.equal(isAllowedGitHubHost("evilgithubusercontent.com"), false);
    assert.throws(() => validateGitHubUrl("http://github.com/uzengo91/openzcode"));
    assert.throws(() => validateGitHubUrl("https://user:pass@github.com/uzengo91/openzcode"));
    assert.throws(() => validateGitHubUrl("https://github.com:8443/uzengo91/openzcode"));

    // Spoofed releaseUrl rejected.
    const badRelease = await checkForUpdates({
      currentVersion: "0.6.0",
      fetchImpl: async () =>
        makeJsonResponse({
          tag_name: "v0.7.0",
          html_url: "http://github.com/uzengo91/openzcode/releases/tag/v0.7.0",
          assets: [],
        }),
    });
    assert.equal(badRelease.updateAvailable, false);
    assert.match(badRelease.error, /https:/i);

    // Spoofed phishing asset URL rejected.
    const badAsset = await checkForUpdates({
      currentVersion: "0.6.0",
      fetchImpl: async () =>
        makeJsonResponse({
          tag_name: "v0.7.0",
          html_url: "https://github.com/uzengo91/openzcode/releases/tag/v0.7.0",
          assets: [
            {
              name: "malware.dmg",
              browser_download_url: "https://evil.githubusercontent.com.attacker.test/malware.dmg",
              size: 100,
            },
          ],
        }),
    });
    assert.equal(badAsset.updateAvailable, false);
    assert.match(badAsset.error, /not an allowed GitHub domain/i);

    // Off-domain HTTP redirect target rejected.
    const badRedirect = await checkForUpdates({
      currentVersion: "0.6.0",
      fetchImpl: async () => ({
        ...makeJsonResponse({
          tag_name: "v0.7.0",
          html_url: "https://github.com/uzengo91/openzcode/releases/tag/v0.7.0",
          assets: [],
        }),
        url: "https://evil.example/api/releases/latest",
      }),
    });
    assert.equal(badRedirect.updateAvailable, false);
    assert.match(badRedirect.error, /redirected GitHub API URL.*not an allowed GitHub domain/i);

    // Path traversal in repo slug rejected without calling fetch.
    let called = false;
    const badRepo = await checkForUpdates({
      currentVersion: "0.6.0",
      repo: "../evil",
      fetchImpl: async () => {
        called = true;
        return makeJsonResponse({});
      },
    });
    assert.equal(called, false);
    assert.equal(badRepo.updateAvailable, false);
    assert.match(badRepo.error, /Invalid GitHub repository/i);
  });

  it("verifySha256 validates matching buffers/files and rejects tampered or malformed digests", () => {
    const payload = Buffer.from("OpenZCode release payload v0.6.0\n", "utf8");
    const expected = crypto.createHash("sha256").update(payload).digest("hex");

    assert.equal(verifySha256(payload, expected), true);
    assert.equal(verifySha256(payload, expected.toUpperCase()), true);

    const tampered = Buffer.from(payload);
    tampered[0] ^= 0x01;
    assert.equal(verifySha256(tampered, expected), false);

    assert.equal(verifySha256(payload, "deadbeef"), false);
    assert.equal(verifySha256(payload, "g".repeat(64)), false);
    assert.equal(verifySha256(payload, ""), false);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "openzcode-sha-"));
    try {
      const filePath = path.join(tmpDir, "artifact.bin");
      fs.writeFileSync(filePath, payload);
      assert.equal(verifySha256(filePath, expected), true);
      fs.writeFileSync(filePath, tampered);
      assert.equal(verifySha256(filePath, expected), false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("checkForUpdates degrades gracefully on 403 rate-limit, 404, and offline network errors", async () => {
    const rateLimited = await checkForUpdates({
      currentVersion: "0.6.0",
      fetchImpl: async () =>
        makeJsonResponse(
          { message: "API rate limit exceeded" },
          { status: 403, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1790000000" } }
        ),
    });
    assert.equal(rateLimited.updateAvailable, false);
    assert.match(rateLimited.error, /rate limit/i);

    const notFound = await checkForUpdates({
      currentVersion: "0.6.0",
      fetchImpl: async () => makeJsonResponse({ message: "Not Found" }, { status: 404 }),
    });
    assert.equal(notFound.updateAvailable, false);
    assert.match(notFound.error, /404/);

    const offline = await checkForUpdates({
      currentVersion: "0.6.0",
      fetchImpl: async () => {
        throw new Error("ENOTFOUND api.github.com");
      },
    });
    assert.equal(offline.updateAvailable, false);
    assert.match(offline.error, /ENOTFOUND/);
  });

  it("main.js exposes app/checkUpdate IPC and loads static error page when ui/dist is missing (no legacy fallback)", async () => {
    const origLoad = Module._load;
    const origFetch = globalThis.fetch;
    const origLegacyEnv = process.env.OPENZCODE_LEGACY_UI;
    const origConsoleError = console.error;
    const mainPath = path.join(APP_DIR, "main.js");
    const managerPath = path.join(APP_DIR, "host", "agent-process-manager.js");
    const cachedMain = require.cache[mainPath];
    const cachedManager = require.cache[managerPath];

    let rpcHandler = null;
    let readyCallback = null;
    let managerRpcCalls = 0;
    const loadedFiles = [];
    const loadedUrls = [];
    const errorLogs = [];

    const fakeElectron = {
      app: {
        whenReady: () => ({
          then(fn) {
            readyCallback = fn;
            return Promise.resolve();
          },
        }),
        setAccessibilitySupportEnabled() {},
        getVersion: () => "0.6.0",
        on() {},
        quit() {},
      },
      BrowserWindow: class {
        constructor() {}
        loadFile(filePath) {
          loadedFiles.push(filePath);
        }
        loadURL(url) {
          loadedUrls.push(url);
        }
        on() {}
        isDestroyed() {
          return false;
        }
        webContents = { send() {} };
      },
      ipcMain: {
        handle(channel, fn) {
          if (channel === "rpc") rpcHandler = fn;
        },
      },
      dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
    };

    class FakeAgentProcessManager {
      constructor() {
        this.workspace = "/tmp/fake";
        this.workspaceKey = "fake";
        this.ready = false;
        this.protocolVersion = "2.0";
      }
      async start() {}
      async shutdown() {}
      async rpcCall() {
        managerRpcCalls += 1;
        return {};
      }
    }

    globalThis.fetch = async () =>
      makeJsonResponse({
        tag_name: "v0.7.0",
        html_url: "https://github.com/uzengo91/openzcode/releases/tag/v0.7.0",
        body: "New release",
        assets: [],
      });
    process.env.OPENZCODE_LEGACY_UI = "1";
    console.error = (...args) => {
      errorLogs.push(args.join(" "));
    };

    Module._load = function (request, parent, isMain) {
      if (request === "electron") return fakeElectron;
      return origLoad.call(this, request, parent, isMain);
    };
    delete require.cache[mainPath];
    require.cache[managerPath] = {
      id: managerPath,
      filename: managerPath,
      loaded: true,
      exports: { AgentProcessManager: FakeAgentProcessManager },
    };

    try {
      require(mainPath);
      assert.equal(typeof readyCallback, "function");
      await readyCallback();
      assert.equal(typeof rpcHandler, "function");

      const uiDistIndex = path.resolve(APP_DIR, "..", "ui", "dist", "index.html");
      if (fs.existsSync(uiDistIndex)) {
        assert.deepEqual(loadedFiles, [uiDistIndex]);
        assert.equal(loadedUrls.length, 0);
      } else {
        assert.equal(loadedFiles.length, 0, "must never fall back to legacy renderer/index.html");
        assert.equal(loadedUrls.length, 1);
        assert.ok(loadedUrls[0].startsWith("data:text/html;charset=utf-8,"));
        const decoded = decodeURIComponent(loadedUrls[0].slice("data:text/html;charset=utf-8,".length));
        assert.match(decoded, /npm run build:ui/);
        assert.match(decoded, /default-src 'none'/);
        assert.ok(errorLogs.some((line) => line.includes("npm run build:ui")));
      }

      const res = await rpcHandler({}, { method: "app/checkUpdate", params: {} });
      assert.equal(res.updateAvailable, true);
      assert.equal(res.currentVersion, "0.6.0");
      assert.equal(res.latestVersion, "0.7.0");
      assert.equal(res.releaseUrl, "https://github.com/uzengo91/openzcode/releases/tag/v0.7.0");
      assert.equal(managerRpcCalls, 0, "app/checkUpdate must be handled directly in main IPC");
    } finally {
      Module._load = origLoad;
      globalThis.fetch = origFetch;
      console.error = origConsoleError;
      if (origLegacyEnv === undefined) delete process.env.OPENZCODE_LEGACY_UI;
      else process.env.OPENZCODE_LEGACY_UI = origLegacyEnv;
      if (cachedMain) require.cache[mainPath] = cachedMain;
      else delete require.cache[mainPath];
      if (cachedManager) require.cache[managerPath] = cachedManager;
      else delete require.cache[managerPath];
    }
  });

  it("build-desktop.mjs --dry-run stages required resources, prints manifest JSON, and cleans up stage dir", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "openzcode-desktop-dry-"));
    try {
      const fakeBundle = path.join(tmpDir, "openzcode.cjs");
      fs.writeFileSync(fakeBundle, "// stub cli bundle\n", "utf8");
      const stageDir = path.join(tmpDir, "stage");

      const stdout = execFileSync(
        process.execPath,
        [BUILD_DESKTOP_SCRIPT, "--dry-run", "--cli-bundle", fakeBundle, "--stage-dir", stageDir],
        { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }
      );
      const manifest = JSON.parse(stdout);

      assert.equal(manifest.name, "openzcode-desktop");
      assert.equal(manifest.dryRun, true);
      assert.equal(manifest.config, "packages/app/electron-builder.yml");
      assert.ok(manifest.totalFiles > 0);
      assert.ok(manifest.totalBytes > 0);

      const byName = new Map(manifest.entries.map((e) => [e.name, e]));
      for (const reqName of ["openzcode.cjs", "shared", "host", "server", "bin"]) {
        const entry = byName.get(reqName);
        assert.ok(entry && entry.present === true, `expected ${reqName} to be staged`);
        assert.ok(entry.bytes > 0, `expected ${reqName} to have non-zero size`);
      }
      assert.match(byName.get("openzcode.cjs").sha256, /^[0-9a-f]{64}$/);
      assert.equal(fs.existsSync(stageDir), false, "dry-run must clean up temporary stageDir");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
