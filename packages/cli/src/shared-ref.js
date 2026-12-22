// Single internal entry point to @openzcode/shared v2.0 contracts.
// Uses a relative path so runtime works with zero node_modules and esbuild
// inlines @openzcode/shared directly into dist/openzcode.cjs.
"use strict";

module.exports = require("../../shared");
