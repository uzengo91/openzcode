"use strict";

const rpcClient = require("./rpc-client");
const runtimeHandle = require("./runtime-handle");
const workspacePool = require("./workspace-pool");
const sessionLayer = require("./session-layer");
const platformService = require("./platform-service");
const terminalService = require("./terminal-service");
const remoteScope = require("./remote/remote-scope");
const remoteHandle = require("./remote/remote-handle");
const remotePlatform = require("./remote/remote-platform");
const remoteTerminal = require("./remote/remote-terminal");

module.exports = {
  ...rpcClient,
  ...runtimeHandle,
  ...workspacePool,
  ...sessionLayer,
  ...platformService,
  ...terminalService,
  parseWorkspaceScope: remoteScope.parseWorkspaceScope,
  formatWorkspaceScope: remoteScope.formatWorkspaceScope,
  quotePosixArg: remoteScope.quotePosixArg,
  buildRemoteSpawnSpec: remoteScope.buildRemoteSpawnSpec,
  RemoteRuntimeHandle: remoteHandle.RemoteRuntimeHandle,
  createRemotePlatformService: remotePlatform.createRemotePlatformService,
  RemoteTerminalManager: remoteTerminal.RemoteTerminalManager,
};
