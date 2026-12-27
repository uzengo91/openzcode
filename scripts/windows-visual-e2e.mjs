#!/usr/bin/env node
// Windows Visual E2E Verification Script (runs on GitHub Actions windows-latest).
//
// Tests BOTH installed forms of OpenZCode on a real Windows machine:
//   1) Installed Web ADE (`openzcode.cmd --web --no-open`) opened in real Chromium (1440x900)
//      with step-by-step screenshots across Files, Git Diff, live Windows Terminal,
//      Settings modal (including Bot Channels & Update Check), Remote Workspaces,
//      Task session creation, mode/effort switching, and Light theme.
//   2) Real Windows Electron Desktop window (`electron.exe packages/app`), verifying
//      Electron IPC (`app/state`, `fs/list`, `git/status`, `sandbox/status`,
//      `app/checkUpdate`), ADE UI rendering, and a best-effort OS-level desktop screenshot.
//
// Produces PNG screenshots + `visual-report.json` + `visual-summary.md` under OUT_DIR.

import { spawn, execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "..");

const OUT_DIR = path.resolve(process.env.OPENZCODE_OUT_DIR || path.join(ROOT, "artifacts", "windows-visual"));
const DEMO_REPO = path.resolve(process.env.OPENZCODE_DEMO_REPO || path.join(os.tmpdir(), "openzcode-demo-repo"));
const INSTALLED_DIR = path.resolve(process.env.OPENZCODE_INSTALLED_DIR || path.join(os.tmpdir(), "openzcode-installed", "openzcode"));
const CONFIG_DIR = path.resolve(process.env.OPENZCODE_VISUAL_CONFIG_DIR || path.join(os.tmpdir(), "openzcode-visual-cfg"));

fs.mkdirSync(OUT_DIR, { recursive: true });
fs.mkdirSync(CONFIG_DIR, { recursive: true });

function loadPlaywright() {
  const candidates = [
    path.join(ROOT, "node_modules", "playwright-core"),
    path.join(ROOT, "packages", "cli", "node_modules", "playwright-core"),
    "playwright-core",
  ];
  for (const c of candidates) {
    try {
      return require(c);
    } catch {}
  }
  throw new Error("playwright-core not found. Run npm install first.");
}

const { chromium, _electron: electron } = loadPlaywright();

const report = {
  timestamp: new Date().toISOString(),
  platform: process.platform,
  arch: process.arch,
  osRelease: os.release(),
  nodeVersion: process.version,
  installedDir: INSTALLED_DIR,
  demoRepo: DEMO_REPO,
  checks: [],
  screenshots: [],
  consoleErrors: [],
  pageErrors: [],
  failedRequests: [],
  electronIpc: null,
  osScreenshotStatus: null,
};

function recordCheck(name, ok, detail = "") {
  report.checks.push({ name, ok: Boolean(ok), detail: String(detail || "") });
  console.log(`${ok ? "✓" : "✗"} ${name}${detail ? ` — ${detail}` : ""}`);
}

async function saveShot(page, fileName, label) {
  const fullPath = path.join(OUT_DIR, fileName);
  await page.screenshot({ path: fullPath, fullPage: false, animations: "disabled" });
  const size = fs.statSync(fullPath).size;
  report.screenshots.push({ file: fileName, label, bytes: size });
  console.log(`  [shot] ${fileName} (${(size / 1024).toFixed(1)} KB) — ${label}`);
  return fullPath;
}

function captureWindowsDesktop(fileName) {
  if (process.platform !== "win32") {
    report.osScreenshotStatus = "skipped (non-win32)";
    return;
  }
  const dest = path.join(OUT_DIR, fileName);
  const psScript = [
    "Add-Type -AssemblyName System.Windows.Forms;",
    "Add-Type -AssemblyName System.Drawing;",
    "$bounds = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds;",
    "$bmp = New-Object System.Drawing.Bitmap($bounds.Width, $bounds.Height);",
    "$gfx = [System.Drawing.Graphics]::FromImage($bmp);",
    "$gfx.CopyFromScreen($bounds.Location, [System.Drawing.Point]::Empty, $bounds.Size);",
    `$bmp.Save('${dest.replace(/'/g, "''")}', [System.Drawing.Imaging.ImageFormat]::Png);`,
    "$gfx.Dispose(); $bmp.Dispose();",
    "Write-Output \"$($bounds.Width)x$($bounds.Height)\"",
  ].join(" ");
  try {
    const dims = execFileSync("powershell.exe", ["-NoProfile", "-Command", psScript], {
      encoding: "utf8",
      timeout: 15000,
    }).trim();
    const size = fs.statSync(dest).size;
    report.screenshots.push({ file: fileName, label: `OS Desktop Screenshot (${dims})`, bytes: size });
    report.osScreenshotStatus = `ok (${dims}, ${(size / 1024).toFixed(1)} KB)`;
    console.log(`  [shot] ${fileName} (${dims}, ${(size / 1024).toFixed(1)} KB) — OS Desktop`);
  } catch (err) {
    report.osScreenshotStatus = `unavailable: ${err.message.split("\n")[0]}`;
    console.log(`  [warn] OS desktop screenshot skipped: ${report.osScreenshotStatus}`);
  }
}

function ensureDemoRepo() {
  fs.mkdirSync(path.join(DEMO_REPO, "src"), { recursive: true });
  fs.writeFileSync(
    path.join(DEMO_REPO, "README.md"),
    "# OpenZCode Windows Visual Demo\n\nDemo repository used for automated visual testing on GitHub Actions Windows runners.\n",
    "utf8"
  );
  fs.writeFileSync(
    path.join(DEMO_REPO, "src", "app.ts"),
    [
      'export interface TaskSummary {',
      "  id: string;",
      "  title: string;",
      '  status: "idle" | "running" | "done";',
      "}",
      "",
      "export function formatTask(task: TaskSummary): string {",
      "  return `[${task.status.toUpperCase()}] ${task.title} (${task.id})`;",
      "}",
      "",
      "export function greetWindows(): string {",
      '  return "Hello from OpenZCode ADE on Windows!";',
      "}",
      "",
    ].join("\n"),
    "utf8"
  );
  fs.writeFileSync(
    path.join(DEMO_REPO, "src", "utils.js"),
    "export const add = (a, b) => a + b;\n",
    "utf8"
  );
  const git = (args) =>
    execFileSync("git", args, { cwd: DEMO_REPO, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  if (!fs.existsSync(path.join(DEMO_REPO, ".git"))) {
    git(["init", "-b", "main"]);
    git(["config", "user.name", "OpenZCode CI"]);
    git(["config", "user.email", "ci@openzcode.local"]);
    git(["add", "."]);
    git(["commit", "-m", "chore: initial demo repo"]);
  }
  // Create a visible modified file + untracked file for Git Diff verification
  fs.writeFileSync(
    path.join(DEMO_REPO, "src", "app.ts"),
    [
      'export interface TaskSummary {',
      "  id: string;",
      "  title: string;",
      '  status: "idle" | "running" | "waiting" | "done";',
      "}",
      "",
      "export function formatTask(task: TaskSummary): string {",
      "  return `[${task.status.toUpperCase()}] ${task.title} (${task.id})`;",
      "}",
      "",
      "export function greetWindows(): string {",
      '  return "Hello from OpenZCode ADE on Windows (Visual E2E)!";',
      "}",
      "",
      "export function platformBadge(): string {",
      '  return "win32-x64";',
      "}",
      "",
    ].join("\n"),
    "utf8"
  );
  fs.writeFileSync(
    path.join(DEMO_REPO, "notes.txt"),
    "Untracked note created for Windows Git status visual test.\n",
    "utf8"
  );
  recordCheck("Demo Git repository prepared", true, DEMO_REPO);
}

function attachPageDiagnostics(page, prefix) {
  page.on("console", (msg) => {
    if (msg.type() === "error") {
      const text = msg.text();
      report.consoleErrors.push(`[${prefix}] ${text}`);
    }
  });
  page.on("pageerror", (err) => {
    report.pageErrors.push(`[${prefix}] ${err.message}`);
  });
  page.on("requestfailed", (req) => {
    const url = req.url();
    if (!url.includes("favicon.ico")) {
      report.failedRequests.push(`[${prefix}] ${req.method()} ${url} — ${req.failure()?.errorText || "failed"}`);
    }
  });
}

function startInstalledWebServer() {
  return new Promise((resolve, reject) => {
    const binCmd = path.join(INSTALLED_DIR, "bin", "openzcode.cmd");
    const serverCli = path.join(INSTALLED_DIR, "server", "src", "cli.js");
    const useCmd = process.platform === "win32" && fs.existsSync(binCmd);
    const cmd = useCmd ? binCmd : process.execPath;
    const args = useCmd
      ? ["--web", "--no-open", "--workspace", DEMO_REPO, "--host", "127.0.0.1", "--port", "0"]
      : [serverCli, "--no-open", "--workspace", DEMO_REPO, "--host", "127.0.0.1", "--port", "0"];

    const proc = spawn(cmd, args, {
      cwd: INSTALLED_DIR,
      shell: useCmd,
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        OPENZCODE_CONFIG_DIR: CONFIG_DIR,
        OPENZCODE_WORKSPACE: DEMO_REPO,
      },
    });

    let stdout = "";
    let stderr = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        try { proc.kill(); } catch {}
        reject(new Error(`Web server startup timeout.\nstdout:\n${stdout}\nstderr:\n${stderr}`));
      }
    }, 25000);

    const checkUrl = () => {
      const m = stdout.match(/http:\/\/127\.0\.0\.1:(\d+)[^\s]*/);
      if (m && !settled) {
        settled = true;
        clearTimeout(timer);
        resolve({ proc, url: m[0], getLogs: () => ({ stdout, stderr }) });
      }
    };

    proc.stdout.on("data", (d) => {
      stdout += String(d);
      checkUrl();
    });
    proc.stderr.on("data", (d) => {
      stderr += String(d);
      checkUrl();
    });
    proc.on("error", (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(err);
      }
    });
    proc.on("exit", (code) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(new Error(`Web server exited early with code ${code}.\nstdout:\n${stdout}\nstderr:\n${stderr}`));
      }
    });
  });
}

function killTree(proc) {
  if (!proc || proc.killed) return;
  try {
    if (process.platform === "win32" && proc.pid) {
      execFileSync("taskkill", ["/PID", String(proc.pid), "/T", "/F"], { stdio: "ignore" });
    } else {
      proc.kill("SIGTERM");
    }
  } catch {}
}

async function testInstalledCli() {
  const binCmd = path.join(INSTALLED_DIR, "bin", "openzcode.cmd");
  if (process.platform === "win32" && fs.existsSync(binCmd)) {
    const ver = execFileSync(binCmd, ["--version"], { shell: true, encoding: "utf8", timeout: 15000 }).trim();
    recordCheck("Installed bin/openzcode.cmd --version", ver.includes("OpenZCode"), ver);
    const help = execFileSync(binCmd, ["--web", "--help"], { shell: true, encoding: "utf8", timeout: 15000 });
    recordCheck("Installed bin/openzcode.cmd --web --help", help.includes("--workspace"), "help printed");
  } else {
    const cli = path.join(INSTALLED_DIR, "openzcode.cjs");
    const ver = execFileSync(process.execPath, [cli, "--version"], { encoding: "utf8", timeout: 15000 }).trim();
    recordCheck("Installed openzcode.cjs --version", ver.includes("OpenZCode"), ver);
  }
}

async function testWebAde() {
  console.log("\n=== Part 1: Installed Web ADE (`openzcode --web`) in Chromium ===");
  const srv = await startInstalledWebServer();
  recordCheck("Installed Web ADE server started", true, srv.url);

  let browser;
  try {
    browser = await chromium.launch({
      headless: true,
      args: ["--disable-gpu", "--no-sandbox"],
    });
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    attachPageDiagnostics(page, "web");

    await page.goto(srv.url, { waitUntil: "networkidle", timeout: 25000 });
    await page.waitForSelector("#root", { timeout: 15000 });
    await page.waitForSelector(".side-pane", { timeout: 15000 });
    await page.waitForTimeout(1500);

    const bodyText = await page.textContent("body");
    recordCheck("Web ADE root mounted", Boolean(bodyText && bodyText.includes("OpenZCode")), "3-pane UI rendered");
    await saveShot(page, "01-web-workbench-dark.png", "Web ADE initial 3-pane workbench (dark theme)");

    // Files tab: expand src/ and open src/app.ts
    await page.getByRole("tab", { name: /Files/i }).click();
    await page.waitForTimeout(800);
    const srcBtn = page.locator(".tree-row", { hasText: "src" }).first();
    if (await srcBtn.count()) {
      await srcBtn.click();
      await page.waitForTimeout(700);
    }
    const appTsBtn = page.locator(".tree-row", { hasText: "app.ts" }).first();
    let fileOpened = false;
    if (await appTsBtn.count()) {
      await appTsBtn.click();
      await page.waitForTimeout(900);
      const viewerText = (await page.locator(".side-tab-body").textContent()) || "";
      fileOpened = viewerText.includes("greetWindows");
    }
    recordCheck("Web ADE Files tab reads src/app.ts", fileOpened, fileOpened ? "content displayed" : "missing greetWindows");
    await saveShot(page, "02-web-files-viewer.png", "Web ADE Files tab tree + src/app.ts code viewer");

    // Git Diff tab
    await page.getByRole("tab", { name: /Diff/i }).click();
    await page.waitForTimeout(1200);
    const diffText = (await page.locator(".side-tab-body").textContent()) || "";
    const diffOk = diffText.includes("main") && diffText.includes("app.ts");
    recordCheck("Web ADE Git Diff tab shows repo changes", diffOk, diffOk ? "branch main + app.ts visible" : diffText.slice(0, 120));
    await saveShot(page, "03-web-git-diff.png", "Web ADE Git Diff tab (branch switcher, stage/commit, modified app.ts, untracked notes.txt)");

    // Git Graph sub-tab
    const graphTabBtn = page.locator('[data-testid="git-graph-tab-btn"]').first();
    let graphOk = false;
    if (await graphTabBtn.count()) {
      await graphTabBtn.click();
      await page.waitForTimeout(800);
      const graphText = (await page.locator('[data-testid="git-graph-view"]').textContent().catch(() => "")) || "";
      graphOk = graphText.includes("initial demo repo");
    }
    recordCheck("Web ADE Git Graph view renders commits", graphOk, graphOk ? "DAG commit visible" : "missing commit");
    await saveShot(page, "03b-web-git-graph.png", "Web ADE SVG Git Graph commit history");

    // Terminal tab: spawn live Windows shell and run echo command
    await page.getByRole("tab", { name: /Terminal/i }).click();
    await page.waitForTimeout(800);
    const newTermBtn = page.locator(".side-tab-body button", { hasText: /新建终端会话|新建/ }).first();
    if (await newTermBtn.count()) {
      await newTermBtn.click();
      await page.waitForTimeout(1500);
    }
    const termInput = page.locator(".term-input").first();
    let termOk = false;
    if (await termInput.count()) {
      await termInput.fill("echo OPENZCODE_WINDOWS_VISUAL_OK");
      await termInput.press("Enter");
      // Wait up to 8s for Windows shell output
      for (let i = 0; i < 16; i++) {
        await page.waitForTimeout(500);
        const out = (await page.locator(".term-output").textContent()) || "";
        if (out.includes("OPENZCODE_WINDOWS_VISUAL_OK")) {
          termOk = true;
          break;
        }
      }
      if (!termOk) {
        // Retry with CRLF via raw button check or record actual output
        const actualOut = ((await page.locator(".term-output").textContent()) || "").slice(0, 200);
        recordCheck("Web ADE Terminal live shell output", false, `output=${JSON.stringify(actualOut)}`);
      } else {
        recordCheck("Web ADE Terminal live shell output", true, "OPENZCODE_WINDOWS_VISUAL_OK received");
      }
    } else {
      recordCheck("Web ADE Terminal live shell output", false, "term-input missing");
    }
    await saveShot(page, "04-web-terminal-win.png", "Web ADE live Windows terminal output");

    // Two-column ZCode Settings modal (left nav across Appearance, Shortcuts, Usage, Remote, Channels, Updates)
    const remoteBeforeModal = await page.locator('[data-testid="remote-workspaces-btn"]').count();

    const settingsBtn = page.locator('button[title="设置"], .sidebar button:has-text("设置")').first();
    if (await settingsBtn.count()) {
      await settingsBtn.click();
      await page.waitForTimeout(900);
    }
    const modalRoot = page.locator('[data-testid="settings-modal"], .modal-dialog').first();
    const modalVisible = (await modalRoot.count()) > 0;
    recordCheck("Web ADE Settings modal opens", modalVisible, modalVisible ? "two-column nav visible" : "not found");
    await saveShot(page, "05-web-settings-modal.png", "Web ADE ZCode two-column Settings modal (left nav + Appearance/Providers)");

    if (modalVisible) {
      // Usage Stats section
      const usageNav = modalRoot.locator('[data-testid="settings-nav-usage"]').first();
      let hasUsage = false;
      if (await usageNav.count()) {
        await usageNav.click();
        await page.waitForTimeout(700);
        hasUsage = (await modalRoot.locator('[data-testid="settings-usage-section"]').count()) > 0;
      }
      recordCheck("Web ADE Settings Usage Stats dashboard visible", hasUsage, hasUsage ? "visible" : "not found");
      await saveShot(page, "05c-web-usage-stats.png", "Web ADE Usage Stats KPI & 28-day heatmap dashboard");

      // Shortcuts section
      const shortcutsNav = modalRoot.locator('[data-testid="settings-nav-shortcuts"]').first();
      let hasShortcuts = false;
      if (await shortcutsNav.count()) {
        await shortcutsNav.click();
        await page.waitForTimeout(300);
        hasShortcuts = (await modalRoot.locator('[data-testid="settings-shortcuts-section"]').count()) > 0;
      }
      recordCheck("Web ADE Settings Shortcuts section visible", hasShortcuts, hasShortcuts ? "visible" : "not found");

      // Remote section
      const remoteNav = modalRoot.locator('[data-testid="settings-nav-remote"]').first();
      if (await remoteNav.count()) {
        await remoteNav.click();
        await page.waitForTimeout(300);
      }
      const remoteInModal = await modalRoot.locator('[data-testid="settings-remote-section"]').count();
      const hasRemote = remoteBeforeModal > 0 && remoteInModal > 0;
      recordCheck(
        "Web ADE Remote Workspaces entry visible",
        hasRemote,
        `sidebar=${remoteBeforeModal}, settings=${remoteInModal}`
      );

      // Channels section
      const channelsNav = modalRoot.locator('[data-testid="settings-nav-channels"]').first();
      if (await channelsNav.count()) {
        await channelsNav.click();
        await page.waitForTimeout(600);
      }
      const channelsSection = modalRoot.locator('[data-testid="settings-channels-section"]').first();
      const hasChannels = (await channelsSection.count()) > 0;
      recordCheck(
        "Web ADE Settings Bot Channels section visible",
        hasChannels,
        hasChannels ? "visible" : "not found"
      );

      await saveShot(
        page,
        "05b-web-settings-channels-update.png",
        "Web ADE Settings modal (Bot Channels left-nav view)"
      );

      // Updates section
      const updatesNav = modalRoot.locator('[data-testid="settings-nav-updates"]').first();
      if (await updatesNav.count()) {
        await updatesNav.click();
        await page.waitForTimeout(400);
      }
      const updateBtn = modalRoot.locator('[data-testid="check-update-btn"]').first();
      const hasUpdateBtn = (await updateBtn.count()) > 0;
      recordCheck(
        "Web ADE Settings Check Update button visible",
        hasUpdateBtn,
        hasUpdateBtn ? "visible" : "not found"
      );
    }

    await page.keyboard.press("Escape");
    const closeBtn = page.locator(".modal-head button").last();
    if (await closeBtn.count()) await closeBtn.click().catch(() => {});
    await page.waitForTimeout(400);

    // Command Center (Cmd/Ctrl+K)
    const cmdTrigger = page.locator('[data-testid="command-center-trigger"]').first();
    let cmdVisible = false;
    if (await cmdTrigger.count()) {
      await cmdTrigger.click();
      await page.waitForTimeout(500);
      cmdVisible = (await page.locator('[data-testid="command-center-modal"]').count()) > 0;
    }
    recordCheck("Web ADE Command Center opens", cmdVisible, cmdVisible ? "visible" : "not found");
    if (cmdVisible) {
      await saveShot(page, "05d-web-command-center.png", "Web ADE Command Center (Ctrl/Cmd+K)");
      await page.keyboard.press("Escape");
      await page.waitForTimeout(300);
    }

    // New session + mode switch + effort switch + Light theme
    const newTaskBtn = page.locator("button", { hasText: "新建任务" }).first();
    let sessionCreated = false;
    if (await newTaskBtn.count()) {
      await newTaskBtn.click();
      await page.waitForTimeout(1000);
      sessionCreated = true;
    }
    recordCheck("Web ADE creates new session", sessionCreated);

    const modeSel = page.locator('select[title*="权限模式"]').first();
    if (await modeSel.count()) {
      await modeSel.selectOption("auto");
      await page.waitForTimeout(500);
    }
    const effortSel = page.locator('select[title="推理强度"]').first();
    if (await effortSel.count()) {
      await effortSel.selectOption("medium");
      await page.waitForTimeout(500);
    }
    const modeVal = (await modeSel.count()) ? await modeSel.inputValue() : "";
    const effortVal = (await effortSel.count()) ? await effortSel.inputValue() : "";
    recordCheck("Web ADE mode/effort switch works", modeVal === "auto" && effortVal === "medium", `mode=${modeVal}, effort=${effortVal}`);

    const themeBtn = page.locator('button[title*="切换到亮色主题"]').first();
    if (await themeBtn.count()) {
      await themeBtn.click();
      await page.waitForTimeout(600);
    }
    await saveShot(page, "06-web-session-light-mode.png", "Web ADE new task + mode=auto + effort=medium + light theme");
  } finally {
    if (browser) await browser.close().catch(() => {});
    killTree(srv.proc);
  }
}

async function testElectronDesktop() {
  const label = "Electron ADE UI";
  const shotName = "07-desktop-electron-ade.png";
  console.log(`\n=== Part 2: Real Windows ${label} ===`);

  const appEntry = path.join(ROOT, "packages", "app");
  const electronArgs = [appEntry];
  if (process.platform === "win32") {
    electronArgs.unshift("--disable-gpu-sandbox");
  }

  let electronApp;
  try {
    electronApp = await electron.launch({
      args: electronArgs,
      env: {
        ...process.env,
        OPENZCODE_WORKSPACE: DEMO_REPO,
        OPENZCODE_CONFIG_DIR: CONFIG_DIR,
      },
      timeout: 30000,
    });

    const window = await electronApp.firstWindow({ timeout: 25000 });
    attachPageDiagnostics(window, "electron-ade");
    await window.waitForLoadState("domcontentloaded", { timeout: 20000 });
    await window.waitForTimeout(3500);

    const title = await window.title();
    const hasBridge = await window.evaluate(() => typeof window.openzcode === "object" && typeof window.openzcode.invoke === "function");
    recordCheck(`${label} launched & preload bridge ready`, hasBridge, `title=${title}`);

    // Test real Electron IPC end-to-end
    const ipcResults = await window.evaluate(async () => {
      const out = {};
      for (let i = 0; i < 20; i++) {
        const st = await window.openzcode.invoke("app/state");
        out.appState = st;
        if (st && st.engineReady) break;
        await new Promise((r) => setTimeout(r, 500));
      }
      try { out.fsListCount = (await window.openzcode.invoke("fs/list", { path: "." })).entries?.length ?? 0; } catch (e) { out.fsListErr = String(e); }
      try { out.gitStatus = await window.openzcode.invoke("git/status"); } catch (e) { out.gitStatusErr = String(e); }
      try { out.gitBranches = await window.openzcode.invoke("git/branches"); } catch (e) { out.gitBranchesErr = String(e); }
      try { out.gitLog = await window.openzcode.invoke("git/log", { limit: 10 }); } catch (e) { out.gitLogErr = String(e); }
      try { out.sandboxStatus = await window.openzcode.invoke("sandbox/status"); } catch (e) { out.sandboxErr = String(e); }
      try { out.checkUpdate = await window.openzcode.invoke("app/checkUpdate"); } catch (e) { out.updateErr = String(e); }
      return out;
    });
    report.electronIpc = ipcResults;
    recordCheck("Electron IPC app/state engineReady", Boolean(ipcResults.appState?.engineReady), JSON.stringify(ipcResults.appState));
    recordCheck("Electron IPC fs/list", (ipcResults.fsListCount || 0) >= 3, `entries=${ipcResults.fsListCount}`);
    recordCheck("Electron IPC git/status", Boolean(ipcResults.gitStatus?.isRepo), `branch=${ipcResults.gitStatus?.branch}`);
    recordCheck("Electron IPC git/branches", Boolean(ipcResults.gitBranches?.isRepo && ipcResults.gitBranches?.current), `current=${ipcResults.gitBranches?.current}`);
    recordCheck("Electron IPC git/log", Boolean(ipcResults.gitLog?.isRepo && (ipcResults.gitLog?.commits?.length || 0) >= 1), `commits=${ipcResults.gitLog?.commits?.length ?? 0}`);
    recordCheck("Electron IPC sandbox/status", Boolean(ipcResults.sandboxStatus?.platform), JSON.stringify(ipcResults.sandboxStatus));
    recordCheck("Electron IPC app/checkUpdate", typeof ipcResults.checkUpdate?.updateAvailable === "boolean", `latest=${ipcResults.checkUpdate?.latestVersion || ipcResults.checkUpdate?.error || "n/a"}`);

    await window.waitForTimeout(800);
    await saveShot(window, shotName, "Real Windows Electron Desktop App (React 3-pane ADE)");
    captureWindowsDesktop("09-windows-os-screen.png");
  } finally {
    if (electronApp) {
      await electronApp.close().catch(() => {});
    }
  }
}

function writeSummary() {
  const passed = report.checks.filter((c) => c.ok).length;
  const failed = report.checks.filter((c) => !c.ok).length;
  report.summary = { passed, failed, total: report.checks.length };

  fs.writeFileSync(path.join(OUT_DIR, "visual-report.json"), JSON.stringify(report, null, 2), "utf8");

  const lines = [
    "# OpenZCode Windows Visual E2E Report",
    "",
    `- **Platform**: \`${report.platform} ${report.arch}\` (Windows release \`${report.osRelease}\`, Node \`${report.nodeVersion}\`)`,
    `- **Timestamp**: \`${report.timestamp}\``,
    `- **Checks**: **${passed} / ${report.checks.length} passed** (${failed} failed)`,
    `- **Console Errors**: ${report.consoleErrors.length}`,
    `- **Page Errors**: ${report.pageErrors.length}`,
    `- **Failed Requests**: ${report.failedRequests.length}`,
    `- **OS Screen Capture**: \`${report.osScreenshotStatus || "n/a"}\``,
    "",
    "## Check Results",
    "",
    "| Status | Check | Detail |",
    "|---|---|---|",
    ...report.checks.map((c) => `| ${c.ok ? "✅" : "❌"} | ${c.name} | \`${(c.detail || "").replace(/\|/g, "\\|").slice(0, 140)}\` |`),
    "",
    "## Captured Screenshots",
    "",
    "| File | Size | Description |",
    "|---|---|---|",
    ...report.screenshots.map((s) => `| \`${s.file}\` | ${(s.bytes / 1024).toFixed(1)} KB | ${s.label} |`),
  ];

  if (report.consoleErrors.length || report.pageErrors.length || report.failedRequests.length) {
    lines.push("", "## Diagnostics", "");
    for (const e of report.consoleErrors) lines.push(`- ConsoleError: \`${e}\``);
    for (const e of report.pageErrors) lines.push(`- PageError: \`${e}\``);
    for (const e of report.failedRequests) lines.push(`- RequestFailed: \`${e}\``);
  }

  const md = lines.join("\n") + "\n";
  fs.writeFileSync(path.join(OUT_DIR, "visual-summary.md"), md, "utf8");
  if (process.env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, md, "utf8");
  }
  console.log(`\nSummary: ${passed}/${report.checks.length} checks passed, ${report.screenshots.length} screenshots saved to ${OUT_DIR}`);
}

async function main() {
  ensureDemoRepo();
  await testInstalledCli();
  try {
    await testWebAde();
  } catch (err) {
    recordCheck("Web ADE visual flow", false, err.message);
  }
  try {
    await testElectronDesktop();
  } catch (err) {
    recordCheck("Electron ADE desktop flow", false, err.message);
  }

  writeSummary();
  const hardFails = report.checks.filter((c) => !c.ok).length + report.pageErrors.length;
  if (hardFails > 0) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error("FATAL:", err);
  writeSummary();
  process.exit(1);
});
