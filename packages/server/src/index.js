"use strict";

const { createOpenZCodeServer, DEFAULT_MAX_HTTP_BODY_BYTES } = require("./server");
const {
  startServerFromArgs,
  parseArgs,
  buildBrowserOpenCommand,
  openBrowser,
  DEFAULT_CLI_PORT,
} = require("./cli");
const {
  isLoopbackHost,
  generateToken,
  resolveAuthConfig,
  safeTokenEqual,
  extractToken,
  isOriginAllowed,
  authorizeRequest,
} = require("./auth");
const {
  WS_GUID,
  OPCODES,
  DEFAULT_MAX_PAYLOAD_BYTES,
  computeAcceptKey,
  encodeFrame,
  handleUpgrade,
  WebSocketConnection,
} = require("./websocket");
const {
  MIME_TYPES,
  getMimeType,
  resolveDefaultStaticDir,
  createStaticHandler,
} = require("./static");

module.exports = {
  createOpenZCodeServer,
  DEFAULT_MAX_HTTP_BODY_BYTES,
  startServerFromArgs,
  parseArgs,
  buildBrowserOpenCommand,
  openBrowser,
  DEFAULT_CLI_PORT,
  isLoopbackHost,
  generateToken,
  resolveAuthConfig,
  safeTokenEqual,
  extractToken,
  isOriginAllowed,
  authorizeRequest,
  WS_GUID,
  OPCODES,
  DEFAULT_MAX_PAYLOAD_BYTES,
  computeAcceptKey,
  encodeFrame,
  handleUpgrade,
  WebSocketConnection,
  MIME_TYPES,
  getMimeType,
  resolveDefaultStaticDir,
  createStaticHandler,
};
