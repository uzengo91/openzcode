"use strict";

try {
  module.exports = require("@openzcode/shared");
} catch (err) {
  if (err && err.code === "MODULE_NOT_FOUND") {
    module.exports = require("../../shared");
  } else {
    throw err;
  }
}
