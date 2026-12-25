// OpenZCode desktop App — thin Electron main process.
// Owns only window lifecycle, native directory picker dialog, IPC forwarding,
// and graceful host shutdown; all session/workspace engine logic lives in
// @openzcode/host and the CLI app-server.
"use strict";

process.title = "openzcode-app";

const { app, BrowserWindow, ipcMain, dialog, screen } = require("electron");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { AgentProcessManager } = require("./host/agent-process-manager");
const { checkForUpdates } = require("./host/updater");

function loadShared() {
  try {
    return require("@openzcode/shared");
  } catch (err) {
    if (err && err.code === "MODULE_NOT_FOUND") {
      return require("../shared");
    }
    throw err;
  }
}

const { UNIFIED_PROTOCOL_VERSION, workspaceKey: computeWorkspaceKey } = loadShared();

const DEFAULT_WORKSPACE = process.env.OPENZCODE_WORKSPACE || path.join(os.homedir(), ".openzcode", "workspace", "default");

let win = null;
let manager = null;
let currentWorkspace = DEFAULT_WORKSPACE;
let quitting = false;

function createWindow() {
  const workArea =
    screen && typeof screen.getPrimaryDisplay === "function"
      ? screen.getPrimaryDisplay().workAreaSize
      : { width: 1360, height: 860 };
  const width = Math.min(1360, workArea.width);
  const height = Math.min(860, workArea.height);
  win = new BrowserWindow({
    width,
    height,
    minWidth: Math.min(940, workArea.width),
    minHeight: Math.min(600, workArea.height),
    backgroundColor: "#0d1117",
    title: "OpenZCode",
    autoHideMenuBar: process.platform !== "darwin",
    titleBarStyle: "hiddenInset",
    trafficLightPosition: { x: 14, y: 16 },
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false,
    },
  });
  const uiDistIndex = path.join(__dirname, "..", "ui", "dist", "index.html");
  const legacyIndex = path.join(__dirname, "renderer", "index.html");
  const entryHtml =
    process.env.OPENZCODE_LEGACY_UI !== "1" && fs.existsSync(uiDistIndex)
      ? uiDistIndex
      : legacyIndex;
  win.loadFile(entryHtml);
  win.on("closed", () => { win = null; });
}

function broadcast(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

app.whenReady().then(async () => {
  app.setAccessibilitySupportEnabled(true); // expose AX tree for automation/testing

  manager = new AgentProcessManager({
    // Forwards v2/projection, session/event, mcp/status, automation/status,
    // checkpoint/rewound, terminal/data, terminal/exit, engine/log.
    onEvent: (method, params) => broadcast(method, params),
    onStatus: (status) => broadcast("engine/status", status),
  });

  /* ---------------- IPC: renderer → host → CLI ---------------- */

  ipcMain.handle("rpc", async (_ev, { method, params }) => {
    if (method === "app/state") {
      const activeWorkspace = (manager && manager.workspace) || currentWorkspace;
      return {
        workspace: activeWorkspace,
        workspaceKey: (manager && manager.workspaceKey) || computeWorkspaceKey(activeWorkspace),
        version: app.getVersion(),
        platform: process.platform,
        engineReady: !!(manager && manager.ready),
        protocolVersion: (manager && manager.protocolVersion) || UNIFIED_PROTOCOL_VERSION,
      };
    }
    if (method === "app/checkUpdate") {
      const req = params && typeof params === "object" ? params : {};
      return checkForUpdates({
        currentVersion: app.getVersion(),
        repo: typeof req.repo === "string" ? req.repo : undefined,
        channel: typeof req.channel === "string" ? req.channel : undefined,
        allowPrerelease: Boolean(req.allowPrerelease),
      });
    }
    if (method === "workspace/pick") {
      const r = await dialog.showOpenDialog(win, { properties: ["openDirectory", "createDirectory"] });
      if (r.canceled || !r.filePaths[0]) {
        return {
          picked: currentWorkspace,
          workspaceKey: computeWorkspaceKey(currentWorkspace),
        };
      }
      const picked = r.filePaths[0];
      if (computeWorkspaceKey(picked) !== computeWorkspaceKey(currentWorkspace)) {
        const prevWorkspace = currentWorkspace;
        currentWorkspace = picked;
        try {
          await manager.setWorkspace(picked);
          currentWorkspace = manager.workspace || picked;
        } catch (err) {
          currentWorkspace = manager.workspace || prevWorkspace;
          throw err;
        }
      }
      return {
        picked: currentWorkspace,
        workspaceKey: computeWorkspaceKey(currentWorkspace),
      };
    }
    return manager.rpcCall(method, params);
  });

  createWindow();

  // boot the engine for the default workspace
  manager.start(currentWorkspace).catch((e) => {
    console.error("engine start failed:", e.message);
    broadcast("engine/status", { state: "error", message: e.message });
  });

  app.on("activate", () => { if (!win) createWindow(); });
});

app.on("window-all-closed", () => {
  app.quit();
});

app.on("before-quit", (ev) => {
  if (quitting || !manager) return;
  quitting = true;
  ev.preventDefault();
  Promise.resolve(manager.shutdown())
    .catch((e) => console.error("engine shutdown failed:", e?.message || e))
    .finally(() => {
      app.quit();
    });
});
