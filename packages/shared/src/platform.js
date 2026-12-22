"use strict";

/**
 * ADE IPlatformService RPC method contract constants.
 * `terminal/*` methods are reserved for interactive terminal integration.
 */
const PLATFORM_METHODS = Object.freeze({
  FS_LIST: "fs/list",
  FS_READ: "fs/read",
  GIT_STATUS: "git/status",
  GIT_DIFF: "git/diff",
  TERMINAL_CREATE: "terminal/create",
  TERMINAL_WRITE: "terminal/write",
  TERMINAL_RESIZE: "terminal/resize",
  TERMINAL_KILL: "terminal/kill",
  TERMINAL_DATA: "terminal/data",
  WORKSPACE_PICK: "workspace/pick",
  APP_STATE: "app/state",
});

const PLATFORM_METHOD_LIST = Object.freeze(Object.values(PLATFORM_METHODS));
const PLATFORM_METHOD_SET = new Set(PLATFORM_METHOD_LIST);

function isPlatformMethod(method) {
  return typeof method === "string" && PLATFORM_METHOD_SET.has(method);
}

module.exports = {
  PLATFORM_METHODS,
  PLATFORM_METHOD_LIST,
  PLATFORM_METHOD_SET,
  isPlatformMethod,
};
