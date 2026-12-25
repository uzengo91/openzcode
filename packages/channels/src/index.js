"use strict";

const auth = require("./auth");
const formatter = require("./formatter");
const bridge = require("./bridge");
const channelHub = require("./channel-hub");
const telegram = require("./adapters/telegram");
const feishu = require("./adapters/feishu");
const wechat = require("./adapters/wechat");
const cli = require("./cli");

module.exports = {
  // Auth & pairing
  BINDINGS_FILENAME: auth.BINDINGS_FILENAME,
  DEFAULT_PAIRING_TTL_MS: auth.DEFAULT_PAIRING_TTL_MS,
  DEFAULT_PAIRING_MAX_ATTEMPTS: auth.DEFAULT_PAIRING_MAX_ATTEMPTS,
  DEFAULT_PAIRING_LENGTH: auth.DEFAULT_PAIRING_LENGTH,
  sha256Buffer: auth.sha256Buffer,
  safeEqualString: auth.safeEqualString,
  safeEqualDigest: auth.safeEqualDigest,
  generatePairingCode: auth.generatePairingCode,
  normalizePairingCode: auth.normalizePairingCode,
  ChannelAuthStore: auth.ChannelAuthStore,

  // Formatting & throttling
  CHANNEL_MAX_LENGTHS: formatter.CHANNEL_MAX_LENGTHS,
  DEFAULT_THROTTLE_MS: formatter.DEFAULT_THROTTLE_MS,
  splitMessage: formatter.splitMessage,
  formatProjectionCard: formatter.formatProjectionCard,
  formatInteractionCard: formatter.formatInteractionCard,
  buildInteractionButtons: formatter.buildInteractionButtons,
  ProjectionThrottler: formatter.ProjectionThrottler,

  // Bridge to existing @openzcode/server
  SUBSCRIBE_PROFILE: bridge.SUBSCRIBE_PROFILE,
  normalizeServerUrl: bridge.normalizeServerUrl,
  buildWsUrl: bridge.buildWsUrl,
  ServerChannelBridge: bridge.ServerChannelBridge,

  // Hub & routing
  HELP_TEXT: channelHub.HELP_TEXT,
  MessageDeduper: channelHub.MessageDeduper,
  ChannelHub: channelHub.ChannelHub,

  // Adapters
  parseCallbackData: telegram.parseCallbackData,
  TelegramAdapter: telegram.TelegramAdapter,
  FeishuAdapter: feishu.FeishuAdapter,
  WeChatWebhookAdapter: wechat.WeChatWebhookAdapter,

  // CLI & webhook server
  DEFAULT_MAX_WEBHOOK_BODY_BYTES: cli.DEFAULT_MAX_WEBHOOK_BODY_BYTES,
  DEFAULT_SERVER_URL: cli.DEFAULT_SERVER_URL,
  DEFAULT_CONFIG_DIR: cli.DEFAULT_CONFIG_DIR,
  CLI_HELP_TEXT: cli.HELP_TEXT,
  parseArgs: cli.parseArgs,
  createWebhookServer: cli.createWebhookServer,
  startChannelsFromArgs: cli.startChannelsFromArgs,
};
