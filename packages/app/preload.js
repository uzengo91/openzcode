// Preload: minimal, explicit bridge between the sandboxed renderer and main.
"use strict";

const { contextBridge, ipcRenderer } = require("electron");

function subscribeChannel(channel, cb) {
  const listener = (_ev, payload) => cb(payload);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

contextBridge.exposeInMainWorld("openzcode", {
  // JSON-RPC style request to the host/CLI: invoke(method, params) → Promise
  invoke: (method, params) => ipcRenderer.invoke("rpc", { method, params: params ?? {} }),
  // Unified v2 projection stream: snapshot / delta frames
  onProjection: (cb) => subscribeChannel("v2/projection", cb),
  // Live agent-loop events: {sessionId, event}
  onEvent: (cb) => subscribeChannel("session/event", cb),
  // Engine lifecycle status from the host layer
  onStatus: (cb) => subscribeChannel("engine/status", cb),
  // MCP server state changes from the engine
  onMcpStatus: (cb) => subscribeChannel("mcp/status", cb),
  // Automation scheduler state changes from the engine
  onAutomationStatus: (cb) => subscribeChannel("automation/status", cb),
  // Engine stdout/stderr log notifications
  onLog: (cb) => subscribeChannel("engine/log", cb),
  // Terminal stream output from @openzcode/host TerminalManager
  onTerminalData: (cb) => subscribeChannel("terminal/data", cb),
  // Terminal exit events from @openzcode/host TerminalManager
  onTerminalExit: (cb) => subscribeChannel("terminal/exit", cb),
  // File checkpoint rewind notifications from the engine
  onCheckpointRewound: (cb) => subscribeChannel("checkpoint/rewound", cb),
});
