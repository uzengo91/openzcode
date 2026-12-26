#!/usr/bin/env node
// Stage desktop extraResources into .desktop-stage/ and optionally invoke electron-builder.
// Supports --dry-run (validates layout, skips Electron binary download & electron-builder requirement,
// prints manifest JSON to stdout, and cleans up the staging directory unless --keep-stage is passed).
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const APP_DIR = path.join(ROOT, "packages", "app");
const DEFAULT_STAGE_DIR = path.join(APP_DIR, ".desktop-stage");
const DEFAULT_CLI_BUNDLE = path.join(ROOT, "packages", "cli", "dist", "openzcode.cjs");

const SKIP_DIR_NAMES = new Set(["node_modules", "test", "__tests__"]);

function parseArgs(argv) {
  const opts = {
    dryRun: false,
    keepStage: false,
    cleanOnly: false,
    platform: null,
    stageDir: DEFAULT_STAGE_DIR,
    cliBundle: DEFAULT_CLI_BUNDLE,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--dry-run") {
      opts.dryRun = true;
    } else if (arg === "--keep-stage") {
      opts.keepStage = true;
    } else if (arg === "--clean") {
      opts.cleanOnly = true;
    } else if (arg === "--stage-dir") {
      const val = argv[++i];
      if (!val) throw new Error("Missing value for --stage-dir");
      opts.stageDir = path.resolve(val);
    } else if (arg === "--cli-bundle") {
      const val = argv[++i];
      if (!val) throw new Error("Missing value for --cli-bundle");
      opts.cliBundle = path.resolve(val);
    } else if (arg === "--platform") {
      const val = argv[++i];
      if (!val || !["mac", "win", "linux"].includes(val)) {
        throw new Error(`Invalid --platform value "${val || ""}" (expected mac, win, or linux)`);
      }
      opts.platform = val;
    } else if (arg === "--help" || arg === "-h") {
      console.log(
        [
          "Usage: node scripts/build-desktop.mjs [options]",
          "  --dry-run            Stage + validate + print manifest JSON (no Electron download or electron-builder required)",
          "  --keep-stage         Keep staged .desktop-stage directory after completion",
          "  --clean              Remove staging directory and exit",
          "  --platform <p>       Target platform for electron-builder (mac | win | linux)",
          "  --stage-dir <dir>    Override staging directory path",
          "  --cli-bundle <file>  Override path to built openzcode.cjs",
        ].join("\n")
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

function readVersion() {
  const fromTag = String(process.env.OPENZCODE_RELEASE_TAG || "").replace(/^v/, "").trim();
  if (fromTag) return fromTag;
  const versionSrc = fs.readFileSync(path.join(ROOT, "packages", "cli", "src", "version.js"), "utf8");
  const match = versionSrc.match(/VERSION\s*=\s*"([^"]+)"/);
  if (!match) throw new Error("Unable to parse VERSION from packages/cli/src/version.js");
  return match[1];
}

function shouldCopyEntry(srcPath) {
  const base = path.basename(srcPath);
  if (base === ".DS_Store") return false;
  let stat;
  try {
    stat = fs.lstatSync(srcPath);
  } catch {
    return false;
  }
  if (stat.isDirectory() && SKIP_DIR_NAMES.has(base)) {
    return false;
  }
  if (stat.isFile() && /\.test\.(?:[cm]?js|tsx?)$/.test(base)) {
    return false;
  }
  return true;
}

function measurePath(targetPath) {
  let files = 0;
  let bytes = 0;
  const walk = (cur) => {
    const stat = fs.lstatSync(cur);
    if (stat.isFile()) {
      files += 1;
      bytes += stat.size;
      return;
    }
    if (stat.isDirectory()) {
      for (const name of fs.readdirSync(cur)) {
        walk(path.join(cur, name));
      }
    }
  };
  if (fs.existsSync(targetPath)) {
    walk(targetPath);
  }
  return { files, bytes };
}

function findForbiddenDirs(rootDir) {
  const hits = [];
  const walk = (cur) => {
    for (const entry of fs.readdirSync(cur, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const full = path.join(cur, entry.name);
      if (SKIP_DIR_NAMES.has(entry.name)) {
        hits.push(path.relative(rootDir, full));
      } else {
        walk(full);
      }
    }
  };
  if (fs.existsSync(rootDir)) walk(rootDir);
  return hits;
}

function sha256File(filePath) {
  const hash = crypto.createHash("sha256");
  hash.update(fs.readFileSync(filePath));
  return hash.digest("hex");
}

function copyFile(src, dest) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(src, dest);
}

function stageRuntimePackage(pkgName, stageDir) {
  const pkgRoot = path.join(ROOT, "packages", pkgName);
  const pkgJson = path.join(pkgRoot, "package.json");
  if (!fs.existsSync(pkgJson)) {
    throw new Error(`Required runtime package missing: ${pkgJson}`);
  }
  const destRoot = path.join(stageDir, pkgName);
  copyFile(pkgJson, path.join(destRoot, "package.json"));
  const srcDir = path.join(pkgRoot, "src");
  if (fs.existsSync(srcDir) && fs.statSync(srcDir).isDirectory()) {
    fs.cpSync(srcDir, path.join(destRoot, "src"), {
      recursive: true,
      filter: shouldCopyEntry,
    });
  }
  return destRoot;
}

function validateAppShellFiles() {
  const required = [
    "electron-builder.yml",
    "package.json",
    "main.js",
    "preload.js",
    path.join("host", "agent-process-manager.js"),
    path.join("host", "updater.js"),
  ];
  const missing = required
    .map((rel) => path.join(APP_DIR, rel))
    .filter((full) => !fs.existsSync(full));
  if (missing.length > 0) {
    throw new Error(`Missing required packages/app files:\n${missing.map((m) => `  - ${m}`).join("\n")}`);
  }
}

function detectSigningConfig(env = process.env) {
  const hasAppleIdNotarize = Boolean(env.APPLE_ID && env.APPLE_APP_SPECIFIC_PASSWORD && env.APPLE_TEAM_ID);
  const hasAppleApiKeyNotarize = Boolean(env.APPLE_API_KEY && env.APPLE_API_KEY_ID && env.APPLE_API_ISSUER);
  return {
    cscLink: Boolean(env.CSC_LINK),
    winCscLink: Boolean(env.WIN_CSC_LINK),
    appleNotarize: hasAppleIdNotarize || hasAppleApiKeyNotarize,
  };
}

function findElectronBuilderRunner() {
  // Prefer executing electron-builder's JS entry directly via Node (shell-free on all platforms,
  // avoiding Windows Node 22 CVE-2024-27980 EINVAL on spawning .cmd without shell).
  const cliJsCandidates = [
    path.join(APP_DIR, "node_modules", "electron-builder", "cli.js"),
    path.join(ROOT, "node_modules", "electron-builder", "cli.js"),
  ];
  for (const cliJs of cliJsCandidates) {
    if (fs.existsSync(cliJs)) {
      return { command: process.execPath, prefixArgs: [cliJs], shell: false };
    }
  }

  const exe = process.platform === "win32" ? "electron-builder.cmd" : "electron-builder";
  const binCandidates = [
    path.join(APP_DIR, "node_modules", ".bin", exe),
    path.join(ROOT, "node_modules", ".bin", exe),
  ];
  const useShell = process.platform === "win32";
  for (const candidate of binCandidates) {
    if (fs.existsSync(candidate)) {
      return { command: candidate, prefixArgs: [], shell: useShell };
    }
  }
  const probe = spawnSync(exe, ["--version"], {
    stdio: "ignore",
    shell: useShell,
    windowsHide: true,
  });
  if (!probe.error && probe.status === 0) {
    return { command: exe, prefixArgs: [], shell: useShell };
  }
  return null;
}

function stageDesktopResources(opts) {
  validateAppShellFiles();

  if (!fs.existsSync(opts.cliBundle)) {
    throw new Error(
      `Missing CLI bundle at ${opts.cliBundle}. Run "node scripts/build-cli.mjs" first.`
    );
  }

  fs.rmSync(opts.stageDir, { recursive: true, force: true });
  fs.mkdirSync(opts.stageDir, { recursive: true });

  const entries = [];

  // 1. openzcode.cjs
  const cliDest = path.join(opts.stageDir, "openzcode.cjs");
  copyFile(opts.cliBundle, cliDest);
  const cliStats = measurePath(cliDest);
  entries.push({
    name: "openzcode.cjs",
    present: true,
    optional: false,
    ...cliStats,
    sha256: sha256File(cliDest),
  });

  // 2. Runtime workspace packages (skipping test/ and node_modules/)
  for (const pkgName of ["shared", "host", "server", "channels"]) {
    const dest = stageRuntimePackage(pkgName, opts.stageDir);
    entries.push({
      name: pkgName,
      present: true,
      optional: false,
      ...measurePath(dest),
    });
  }

  // 3. @openzcode/ui static bundle (optional when UI build job runs separately)
  const uiDistSrc = path.join(ROOT, "packages", "ui", "dist");
  if (fs.existsSync(uiDistSrc) && fs.statSync(uiDistSrc).isDirectory()) {
    const uiDistDest = path.join(opts.stageDir, "ui", "dist");
    fs.cpSync(uiDistSrc, uiDistDest, { recursive: true, filter: shouldCopyEntry });
    entries.push({
      name: "ui/dist",
      present: true,
      optional: true,
      ...measurePath(uiDistDest),
    });
  } else {
    console.error(
      '[build-desktop] warning: packages/ui/dist not found; staging without ui/dist (run "npm run build:ui" before packaging a release)'
    );
    entries.push({
      name: "ui/dist",
      present: false,
      optional: true,
      files: 0,
      bytes: 0,
    });
  }

  // 4. POSIX + Windows launchers
  const binSrc = path.join(ROOT, "bin");
  const binDest = path.join(opts.stageDir, "bin");
  for (const name of ["openzcode", "openzcode.cmd"]) {
    const src = path.join(binSrc, name);
    if (!fs.existsSync(src)) {
      throw new Error(`Required launcher missing: ${src}`);
    }
    copyFile(src, path.join(binDest, name));
  }
  fs.chmodSync(path.join(binDest, "openzcode"), 0o755);
  entries.push({
    name: "bin",
    present: true,
    optional: false,
    ...measurePath(binDest),
  });

  const forbidden = findForbiddenDirs(opts.stageDir);
  if (forbidden.length > 0) {
    throw new Error(`Staging check failed: forbidden directories present: ${forbidden.join(", ")}`);
  }

  const totalFiles = entries.reduce((sum, e) => sum + e.files, 0);
  const totalBytes = entries.reduce((sum, e) => sum + e.bytes, 0);
  const version = readVersion();

  return {
    name: "openzcode-desktop",
    version,
    platform: opts.platform || process.platform,
    dryRun: opts.dryRun,
    config: path.relative(ROOT, path.join(APP_DIR, "electron-builder.yml")).replace(/\\/g, "/"),
    stageDir: path.relative(ROOT, opts.stageDir).replace(/\\/g, "/"),
    signingConfigured: detectSigningConfig(),
    totalFiles,
    totalBytes,
    entries,
  };
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.cleanOnly) {
    fs.rmSync(opts.stageDir, { recursive: true, force: true });
    console.error(`[build-desktop] cleaned ${opts.stageDir}`);
    return;
  }

  try {
    const manifest = stageDesktopResources(opts);

    if (opts.dryRun) {
      console.log(JSON.stringify(manifest, null, 2));
      return;
    }

    const runner = findElectronBuilderRunner();
    if (!runner) {
      console.error(
        [
          "[build-desktop] error: electron-builder is not installed.",
          "Install it locally to build native installers:",
          "  npm install -D electron-builder --workspace packages/app",
          "Or run validation only without installing Electron binaries:",
          "  node scripts/build-desktop.mjs --dry-run",
        ].join("\n")
      );
      process.exitCode = 1;
      return;
    }

    const builderArgs = [...runner.prefixArgs, "--config", "electron-builder.yml"];
    if (opts.platform === "mac") builderArgs.push("--mac");
    else if (opts.platform === "win") builderArgs.push("--win");
    else if (opts.platform === "linux") builderArgs.push("--linux");

    if (manifest.signingConfigured.appleNotarize) {
      builderArgs.push("-c.mac.notarize=true");
    }

    const result = spawnSync(runner.command, builderArgs, {
      cwd: APP_DIR,
      stdio: "inherit",
      env: process.env,
      shell: runner.shell,
      windowsHide: true,
    });
    if (result.error) {
      throw result.error;
    }
    if (result.status !== 0) {
      process.exitCode = result.status || 1;
    }
  } finally {
    if (!opts.keepStage) {
      fs.rmSync(opts.stageDir, { recursive: true, force: true });
    }
  }
}

try {
  main();
} catch (err) {
  console.error(`[build-desktop] error: ${err && err.message ? err.message : err}`);
  process.exit(1);
}
