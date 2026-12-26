"use strict";

function loadWorkspacePackage(packageName, fallbackRelativePath) {
  try {
    return require(packageName);
  } catch (err) {
    if (err && err.code === "MODULE_NOT_FOUND") {
      return require(fallbackRelativePath);
    }
    throw err;
  }
}

const shared = loadWorkspacePackage("@openzcode/shared", "../../shared");
const host = loadWorkspacePackage("@openzcode/host", "../../host");

let cachedChannels;
function loadChannels() {
  if (cachedChannels !== undefined) return cachedChannels;
  try {
    cachedChannels = loadWorkspacePackage("@openzcode/channels", "../../channels");
  } catch (err) {
    if (err && err.code === "MODULE_NOT_FOUND") {
      cachedChannels = null;
      return null;
    }
    throw err;
  }
  return cachedChannels;
}

module.exports = {
  shared,
  host,
  loadChannels,
};
