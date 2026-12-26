#!/usr/bin/env node
// Stage + zip the release bundle:
//   openzcode-v{ver}-bundle.zip
//   └── openzcode/
//       ├── openzcode.cjs          single-file CLI/app-server artifact (@openzcode/shared inlined)
//       ├── bin/openzcode          POSIX launcher (copied from repo bin/, mode 0755)
//       ├── bin/openzcode.cmd      Windows launcher (copied from repo bin/)
//       ├── shared/                @openzcode/shared runtime modules (package.json + src)
//       ├── host/                  @openzcode/host runtime modules (package.json + src, if present)
//       ├── server/                @openzcode/server HTTP+WS gateway (package.json + src)
//       ├── channels/              @openzcode/channels bot adapters & bridge (package.json + src)
//       ├── ui/dist/               @openzcode/ui static bundle (when built)
//       ├── app/                   Electron GUI (run: cd app && npm i && npx electron .)
//       ├── examples/              user-facing extension examples
//       ├── marketplace/           official marketplace (offline localPath installs)
//       └── README.md / README.en.md / LICENSE
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const versionSrc = fs.readFileSync(path.join(ROOT, "packages/cli/src/version.js"), "utf8");
const VERSION = (process.env.OPENZCODE_RELEASE_TAG || "").replace(/^v/, "")
  || versionSrc.match(/VERSION\s*=\s*"([^"]+)"/)?.[1];
if (!VERSION) { console.error("✗ 无法解析版本号"); process.exit(1); }

const stageDir = path.join(ROOT, "release", "openzcode");
const outZip = path.join(ROOT, "release", `openzcode-v${VERSION}-bundle.zip`);

fs.rmSync(path.join(ROOT, "release"), { recursive: true, force: true });
fs.mkdirSync(stageDir, { recursive: true });

const cp = (src, dest) => {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(src, dest);
};

const SKIP_DIR_NAMES = new Set(["node_modules", "test", "__tests__"]);
const shouldCopyEntry = (srcPath) => {
  const base = path.basename(srcPath);
  if (base === ".DS_Store") return false;
  let stat;
  try {
    stat = fs.lstatSync(srcPath);
  } catch {
    return false;
  }
  if (stat.isDirectory() && SKIP_DIR_NAMES.has(base)) return false;
  if (stat.isFile() && /\.test\.(?:[cm]?js|tsx?)$/.test(base)) return false;
  return true;
};

const copyRuntimePkg = (pkgName) => {
  const pkgRoot = path.join(ROOT, "packages", pkgName);
  if (!fs.existsSync(pkgRoot)) return false;
  const destRoot = path.join(stageDir, pkgName);
  cp(path.join(pkgRoot, "package.json"), path.join(destRoot, "package.json"));
  const srcDir = path.join(pkgRoot, "src");
  if (fs.existsSync(srcDir)) {
    fs.cpSync(srcDir, path.join(destRoot, "src"), { recursive: true, filter: shouldCopyEntry });
  }
  return true;
};

cp(path.join(ROOT, "packages/cli/dist/openzcode.cjs"), path.join(stageDir, "openzcode.cjs"));
for (const f of ["README.md", "README.en.md", "LICENSE"]) cp(path.join(ROOT, f), path.join(stageDir, f));
// user-facing extension examples (skills / commands / plugin)
fs.cpSync(path.join(ROOT, "examples"), path.join(stageDir, "examples"), { recursive: true });
// official marketplace (localPath installs work offline within the bundle)
fs.cpSync(path.join(ROOT, "marketplace"), path.join(stageDir, "marketplace"), { recursive: true });

// Runtime workspace packages placed alongside app/ so relative requires
// (../../shared and ../../host from app/host/ and server/src/, ../../shared from host/src/,
// ../../ui/dist from server/src/, and ../../openzcode.cjs from host/src/) match the monorepo layout.
copyRuntimePkg("shared");
copyRuntimePkg("host");
copyRuntimePkg("server");
copyRuntimePkg("channels");

const uiDistSrc = path.join(ROOT, "packages/ui/dist");
if (fs.existsSync(uiDistSrc) && fs.statSync(uiDistSrc).isDirectory()) {
  fs.cpSync(uiDistSrc, path.join(stageDir, "ui", "dist"), { recursive: true, filter: shouldCopyEntry });
}

// Electron app source
const appFiles = ["main.js", "preload.js", "package.json"];
for (const f of appFiles) cp(path.join(ROOT, "packages/app", f), path.join(stageDir, "app", f));
fs.cpSync(path.join(ROOT, "packages/app/host"), path.join(stageDir, "app", "host"), {
  recursive: true,
  filter: shouldCopyEntry,
});

// Compatibility bridge for app/host/jsonrpc.js (which requires "../shared-ref"):
// copy jsonrpc.js from CLI src and forward app/shared-ref.js to ../shared.
const legacyJsonRpc = path.join(ROOT, "packages/cli/src/rpc/jsonrpc.js");
if (fs.existsSync(legacyJsonRpc)) {
  cp(legacyJsonRpc, path.join(stageDir, "app", "host", "jsonrpc.js"));
  fs.writeFileSync(
    path.join(stageDir, "app", "shared-ref.js"),
    '"use strict";\n\nmodule.exports = require("../shared");\n'
  );
}

// Launchers copied verbatim from repository bin/ (preserving POSIX executable bit)
const binPosixDest = path.join(stageDir, "bin", "openzcode");
cp(path.join(ROOT, "bin/openzcode"), binPosixDest);
fs.chmodSync(binPosixDest, 0o755);
cp(path.join(ROOT, "bin/openzcode.cmd"), path.join(stageDir, "bin", "openzcode.cmd"));

const releaseDir = path.join(ROOT, "release");
if (process.platform === "win32") {
  const psQuote = (s) => `'${String(s).replace(/'/g, "''")}'`;
  const psCmd = `Compress-Archive -Path ${psQuote(stageDir)} -DestinationPath ${psQuote(outZip)} -Force`;
  execFileSync("powershell.exe", ["-NoProfile", "-Command", psCmd], { stdio: "inherit" });
} else {
  execFileSync("zip", ["-qr", path.basename(outZip), "openzcode"], {
    cwd: releaseDir,
    stdio: "inherit",
  });
}
const size = fs.statSync(outZip).size;
console.log(`✓ ${path.basename(outZip)} (${(size / 1024).toFixed(1)} KB)`);
