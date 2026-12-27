"use strict";

/**
 * ADE IPlatformService RPC method contract constants grouped by routing ownership
 * so callers avoid hardcoded strings and prevent cross-router misrouting.
 */

const LOCAL_PLATFORM_METHODS = Object.freeze({
  FS_LIST: "fs/list",
  FS_READ: "fs/read",
  FS_WRITE: "fs/write",
  FS_MKDIR: "fs/mkdir",
  FS_RENAME: "fs/rename",
  FS_DELETE: "fs/delete",
  FS_SEARCH: "fs/search",
  GIT_STATUS: "git/status",
  GIT_DIFF: "git/diff",
  GIT_BRANCHES: "git/branches",
  GIT_CHECKOUT: "git/checkout",
  GIT_STAGE: "git/stage",
  GIT_UNSTAGE: "git/unstage",
  GIT_COMMIT: "git/commit",
  GIT_LOG: "git/log",
  TERMINAL_CREATE: "terminal/create",
  TERMINAL_WRITE: "terminal/write",
  TERMINAL_RESIZE: "terminal/resize",
  TERMINAL_KILL: "terminal/kill",
  TERMINAL_LIST: "terminal/list",
  TERMINAL_DATA: "terminal/data",
  TERMINAL_EXIT: "terminal/exit",
  WORKSPACE_PICK: "workspace/pick",
  APP_STATE: "app/state",
});

const ENGINE_EXTENSION_METHODS = Object.freeze({
  CHECKPOINT_LIST: "checkpoint/list",
  CHECKPOINT_REWOUND: "checkpoint/rewound",
  SANDBOX_STATUS: "sandbox/status",
});

const REMOTE_CONTROL_METHODS = Object.freeze({
  REMOTE_LIST: "remote/list",
  REMOTE_CONNECT: "remote/connect",
  REMOTE_DISCONNECT: "remote/disconnect",
});

const CHANNELS_CONTROL_METHODS = Object.freeze({
  CHANNELS_STATUS: "channels/status",
  CHANNELS_PAIR: "channels/pair",
});

const APP_CONTROL_METHODS = Object.freeze({
  APP_CHECK_UPDATE: "app/checkUpdate",
});

const PLATFORM_METHODS = Object.freeze({
  ...LOCAL_PLATFORM_METHODS,
  ...ENGINE_EXTENSION_METHODS,
  ...REMOTE_CONTROL_METHODS,
  ...CHANNELS_CONTROL_METHODS,
  ...APP_CONTROL_METHODS,
});

const LOCAL_PLATFORM_METHOD_LIST = Object.freeze(Object.values(LOCAL_PLATFORM_METHODS));
const LOCAL_PLATFORM_METHOD_SET = new Set(LOCAL_PLATFORM_METHOD_LIST);

const ENGINE_EXTENSION_METHOD_SET = new Set(Object.values(ENGINE_EXTENSION_METHODS));
const REMOTE_CONTROL_METHOD_SET = new Set(Object.values(REMOTE_CONTROL_METHODS));
const CHANNELS_CONTROL_METHOD_SET = new Set(Object.values(CHANNELS_CONTROL_METHODS));
const APP_CONTROL_METHOD_SET = new Set(Object.values(APP_CONTROL_METHODS));

const PLATFORM_METHOD_LIST = Object.freeze(Object.values(PLATFORM_METHODS));
const PLATFORM_METHOD_SET = new Set(PLATFORM_METHOD_LIST);

function isLocalPlatformMethod(method) {
  return typeof method === "string" && LOCAL_PLATFORM_METHOD_SET.has(method);
}

function isRemoteControlMethod(method) {
  return typeof method === "string" && REMOTE_CONTROL_METHOD_SET.has(method);
}

function isChannelsControlMethod(method) {
  return typeof method === "string" && CHANNELS_CONTROL_METHOD_SET.has(method);
}

function isPlatformMethod(method) {
  return typeof method === "string" && PLATFORM_METHOD_SET.has(method);
}

module.exports = {
  LOCAL_PLATFORM_METHODS,
  LOCAL_PLATFORM_METHOD_LIST,
  LOCAL_PLATFORM_METHOD_SET,
  ENGINE_EXTENSION_METHODS,
  ENGINE_EXTENSION_METHOD_SET,
  REMOTE_CONTROL_METHODS,
  REMOTE_CONTROL_METHOD_SET,
  CHANNELS_CONTROL_METHODS,
  CHANNELS_CONTROL_METHOD_SET,
  APP_CONTROL_METHODS,
  APP_CONTROL_METHOD_SET,
  PLATFORM_METHODS,
  PLATFORM_METHOD_LIST,
  PLATFORM_METHOD_SET,
  isLocalPlatformMethod,
  isRemoteControlMethod,
  isChannelsControlMethod,
  isPlatformMethod,
};
