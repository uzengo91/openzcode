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

module.exports = {
  shared,
};
