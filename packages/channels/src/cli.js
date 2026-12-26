#!/usr/bin/env node
"use strict";

const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { ChannelAuthStore, safeEqualString } = require("./auth");
const { ServerChannelBridge } = require("./bridge");
const { ChannelHub } = require("./channel-hub");
const { TelegramAdapter } = require("./adapters/telegram");
const { FeishuAdapter } = require("./adapters/feishu");
const { WeChatWebhookAdapter } = require("./adapters/wechat");

const DEFAULT_MAX_WEBHOOK_BODY_BYTES = 1024 * 1024; // 1 MiB
const DEFAULT_SERVER_URL = "http://127.0.0.1:3800";
const DEFAULT_CONFIG_DIR = path.join(os.homedir(), ".openzcode");

const HELP_TEXT = `Usage: openzcode-channels [options]

Attach IM bot adapters (Telegram / Feishu / WeChat webhook) to an existing @openzcode/server.

Options:
      --server <url>             Existing @openzcode/server URL (default: ${DEFAULT_SERVER_URL})
      --token <token>            Server Bearer/query auth token (or env OPENZCODE_SERVER_TOKEN)
      --admin-token <token>      Bearer token enabling GET /admin/status and POST /admin/pair (default: disabled)
      --config <dir>             Directory for channels-bindings.json (default: ~/.openzcode)
      --webhook-port <port>      Listen port for /webhook/{telegram,feishu,wechat} (0 = ephemeral)
      --webhook-host <host>      Host/interface for webhook listener (default: 127.0.0.1)
      --client-id <id>           Command clientId sent to server (default: openzcode-channels)
      --no-ws                    Use HTTP /api/rpc polling fallback instead of WebSocket /ws
      --generate-pairing-code    Print a one-time pairing code on startup
  -h, --help                     Show this help message

Environment variables:
  OPENZCODE_SERVER_TOKEN
  OPENZCODE_CHANNELS_ADMIN_TOKEN
  OPENZCODE_CHANNELS_ALLOWED_USERS   Comma-separated allowlist (prefer channel:userId)
  OPENZCODE_CHANNELS_ALLOWED_CHATS   Comma-separated allowlist (prefer channel:chatId)
  TELEGRAM_BOT_TOKEN, TELEGRAM_WEBHOOK_SECRET, TELEGRAM_POLLING (1/0)
  FEISHU_APP_ID, FEISHU_APP_SECRET, FEISHU_ENCRYPT_KEY, FEISHU_VERIFICATION_TOKEN
  WECHAT_SIGNING_SECRET, WECHAT_WEBHOOK_URL, WECHAT_SEND_URL
`;

function parsePort(raw, flag) {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0 || n > 65535) {
    throw new Error(`Invalid port for ${flag}: ${raw}`);
  }
  return n;
}

function parseCsvEnv(value) {
  if (typeof value !== "string" || !value.trim()) return [];
  return value
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function parseArgs(argv = []) {
  const opts = {
    server: DEFAULT_SERVER_URL,
    token: undefined,
    adminToken: undefined,
    config: DEFAULT_CONFIG_DIR,
    webhookPort: null,
    webhookHost: "127.0.0.1",
    clientId: "openzcode-channels",
    useWebSocket: true,
    generatePairingCode: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const nextValue = (flag) => {
      if (i + 1 >= argv.length) {
        throw new Error(`Missing value for ${flag}`);
      }
      i += 1;
      return argv[i];
    };

    if (arg === "-h" || arg === "--help") {
      opts.help = true;
    } else if (arg === "--server") {
      opts.server = nextValue(arg);
    } else if (arg.startsWith("--server=")) {
      opts.server = arg.slice("--server=".length);
    } else if (arg === "--token") {
      opts.token = nextValue(arg);
    } else if (arg.startsWith("--token=")) {
      opts.token = arg.slice("--token=".length);
    } else if (arg === "--admin-token") {
      opts.adminToken = nextValue(arg);
    } else if (arg.startsWith("--admin-token=")) {
      opts.adminToken = arg.slice("--admin-token=".length);
    } else if (arg === "--config") {
      opts.config = nextValue(arg);
    } else if (arg.startsWith("--config=")) {
      opts.config = arg.slice("--config=".length);
    } else if (arg === "--webhook-port") {
      opts.webhookPort = parsePort(nextValue(arg), arg);
    } else if (arg.startsWith("--webhook-port=")) {
      opts.webhookPort = parsePort(arg.slice("--webhook-port=".length), "--webhook-port");
    } else if (arg === "--webhook-host") {
      opts.webhookHost = nextValue(arg);
    } else if (arg.startsWith("--webhook-host=")) {
      opts.webhookHost = arg.slice("--webhook-host=".length);
    } else if (arg === "--client-id") {
      opts.clientId = nextValue(arg);
    } else if (arg.startsWith("--client-id=")) {
      opts.clientId = arg.slice("--client-id=".length);
    } else if (arg === "--no-ws") {
      opts.useWebSocket = false;
    } else if (arg === "--generate-pairing-code") {
      opts.generatePairingCode = true;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  return opts;
}

function sendJson(res, status, payload, extraHeaders = {}) {
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": body.length,
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": "no-store",
    ...extraHeaders,
  });
  res.end(body);
}

function extractBearerToken(headers) {
  const raw = headers && typeof headers.authorization === "string" ? headers.authorization : "";
  if (!raw) return "";
  const sp = raw.indexOf(" ");
  if (sp <= 0) return "";
  const scheme = raw.slice(0, sp);
  if (scheme.toLowerCase() !== "bearer") return "";
  return raw.slice(sp + 1).trim();
}

function readRawBody(req, maxBytes = DEFAULT_MAX_WEBHOOK_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;

    const fail = (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    req.on("data", (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        const err = new Error(`Webhook body exceeds ${maxBytes} bytes`);
        err.code = "PAYLOAD_TOO_LARGE";
        err.status = 413;
        fail(err);
        return;
      }
      chunks.push(chunk);
    });
    req.on("error", (err) => fail(err));
    req.on("end", () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks, total));
    });
  });
}

async function readBoundedBodyOrReply(req, res, maxBodyBytes) {
  try {
    return await readRawBody(req, maxBodyBytes);
  } catch (err) {
    const status = err && typeof err.status === "number" ? err.status : 400;
    if (status === 413) {
      req.pause();
      res.once("finish", () => {
        req.destroy();
      });
    }
    sendJson(res, status, {
      ok: false,
      error: status === 413 ? "payload_too_large" : "read_error",
    });
    return null;
  }
}

function parsePairingOptions(rawBody) {
  if (!rawBody || rawBody.length === 0) return { ok: true, options: {} };
  const text = rawBody.toString("utf8").trim();
  if (!text) return { ok: true, options: {} };
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    return { ok: false, error: "invalid_json" };
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { ok: false, error: "invalid_body" };
  }
  const options = {};
  if (body.channel !== undefined && body.channel !== null) {
    if (typeof body.channel !== "string") {
      return { ok: false, error: "invalid_options" };
    }
    const ch = body.channel.trim();
    if (ch) options.channel = ch;
  }
  if (body.ttlMs !== undefined) {
    if (typeof body.ttlMs !== "number" || !Number.isFinite(body.ttlMs) || body.ttlMs <= 0) {
      return { ok: false, error: "invalid_options" };
    }
    options.ttlMs = body.ttlMs;
  }
  if (body.maxAttempts !== undefined) {
    if (!Number.isInteger(body.maxAttempts) || body.maxAttempts < 1) {
      return { ok: false, error: "invalid_options" };
    }
    options.maxAttempts = body.maxAttempts;
  }
  if (body.length !== undefined) {
    if (!Number.isInteger(body.length) || body.length < 6 || body.length > 64) {
      return { ok: false, error: "invalid_options" };
    }
    options.length = body.length;
  }
  return { ok: true, options };
}

/**
 * Create a lightweight HTTP webhook server routing `/webhook/telegram`,
 * `/webhook/feishu`, and `/webhook/wechat` with a strict body size cap (default 1 MiB),
 * plus optional Bearer-protected `/admin/status` (GET) and `/admin/pair` (POST)
 * endpoints that stay disabled (404) when `adminToken` is not configured.
 */
function createWebhookServer({
  adapters = {},
  authStore = null,
  adminToken = undefined,
  maxBodyBytes = DEFAULT_MAX_WEBHOOK_BODY_BYTES,
} = {}) {
  const routes = new Map([
    ["/webhook/telegram", "telegram"],
    ["/webhook/feishu", "feishu"],
    ["/webhook/wechat", "wechat"],
  ]);
  const normalizedAdminToken =
    typeof adminToken === "string" && adminToken.trim() ? adminToken.trim() : null;

  return http.createServer(async (req, res) => {
    let pathname = "/";
    try {
      pathname = new URL(req.url || "/", "http://127.0.0.1").pathname;
    } catch {
      sendJson(res, 400, { ok: false, error: "invalid_url" });
      return;
    }

    const method = String(req.method || "GET").toUpperCase();
    if (method === "GET" && pathname === "/health") {
      sendJson(res, 200, { ok: true });
      return;
    }

    if (pathname === "/admin/status" || pathname === "/admin/pair") {
      if (!normalizedAdminToken) {
        sendJson(res, 404, { ok: false, error: "not_found" });
        return;
      }
      const provided = extractBearerToken(req.headers);
      if (!provided || !safeEqualString(provided, normalizedAdminToken)) {
        sendJson(res, 401, { ok: false, error: "unauthorized" }, { "WWW-Authenticate": "Bearer" });
        return;
      }
      if (!authStore) {
        sendJson(res, 503, { ok: false, error: "auth_store_not_configured" });
        return;
      }
      if (pathname === "/admin/status") {
        if (method !== "GET") {
          sendJson(res, 405, { ok: false, error: "method_not_allowed" });
          return;
        }
        sendJson(res, 200, { ok: true, ...authStore.getStatus() });
        return;
      }
      if (method !== "POST") {
        sendJson(res, 405, { ok: false, error: "method_not_allowed" });
        return;
      }
      const rawBody = await readBoundedBodyOrReply(req, res, maxBodyBytes);
      if (rawBody === null) return;
      const parsedBody = parsePairingOptions(rawBody);
      if (!parsedBody.ok) {
        sendJson(res, 400, { ok: false, error: parsedBody.error });
        return;
      }
      const pairing = authStore.generatePairingCode(parsedBody.options);
      sendJson(res, 200, { ok: true, ...pairing });
      return;
    }

    const channelName = routes.get(pathname);
    if (!channelName) {
      sendJson(res, 404, { ok: false, error: "not_found" });
      return;
    }
    if (method !== "POST") {
      sendJson(res, 405, { ok: false, error: "method_not_allowed" });
      return;
    }

    const adapter =
      adapters instanceof Map ? adapters.get(channelName) : adapters[channelName];
    if (!adapter || typeof adapter.handleWebhook !== "function") {
      sendJson(res, 404, { ok: false, error: "channel_not_configured" });
      return;
    }

    const rawBody = await readBoundedBodyOrReply(req, res, maxBodyBytes);
    if (rawBody === null) return;

    try {
      const result = await adapter.handleWebhook({
        headers: req.headers,
        rawBody,
      });
      const status = result && typeof result.status === "number" ? result.status : result && result.ok ? 200 : 400;
      const responseBody =
        result && result.response !== undefined
          ? result.response
          : { ok: Boolean(result && result.ok), ...(result && result.error ? { error: result.error } : {}) };
      sendJson(res, status, responseBody);
    } catch (err) {
      sendJson(res, 500, { ok: false, error: "internal_error" });
    }
  });
}

function buildAdaptersFromEnv(env, onMessage) {
  const adapters = {};
  if (env.TELEGRAM_BOT_TOKEN) {
    adapters.telegram = new TelegramAdapter({
      botToken: env.TELEGRAM_BOT_TOKEN,
      secretToken: env.TELEGRAM_WEBHOOK_SECRET || undefined,
      onMessage,
    });
  }
  if (env.FEISHU_APP_ID && env.FEISHU_APP_SECRET) {
    adapters.feishu = new FeishuAdapter({
      appId: env.FEISHU_APP_ID,
      appSecret: env.FEISHU_APP_SECRET,
      encryptKey: env.FEISHU_ENCRYPT_KEY || undefined,
      verificationToken: env.FEISHU_VERIFICATION_TOKEN || undefined,
      onMessage,
    });
  }
  if (env.WECHAT_SIGNING_SECRET || env.WECHAT_WEBHOOK_URL || env.WECHAT_SEND_URL) {
    adapters.wechat = new WeChatWebhookAdapter({
      signingSecret: env.WECHAT_SIGNING_SECRET || undefined,
      webhookUrl: env.WECHAT_WEBHOOK_URL || undefined,
      sendUrl: env.WECHAT_SEND_URL || undefined,
      onMessage,
    });
  }
  return adapters;
}

async function startChannelsFromArgs(
  argv = [],
  { env = process.env, log = console.log, registerSignals = true } = {}
) {
  const parsed = parseArgs(argv);
  if (parsed.help) {
    log(HELP_TEXT.trimEnd());
    return { help: true };
  }

  const authStore = new ChannelAuthStore({
    configDir: parsed.config,
    allowedUsers: parseCsvEnv(env.OPENZCODE_CHANNELS_ALLOWED_USERS),
    allowedChats: parseCsvEnv(env.OPENZCODE_CHANNELS_ALLOWED_CHATS),
  });

  const bridge = new ServerChannelBridge({
    serverUrl: parsed.server,
    token: parsed.token || env.OPENZCODE_SERVER_TOKEN || undefined,
    clientId: parsed.clientId,
    useWebSocket: parsed.useWebSocket,
    onError: (err) => {
      log(`[openzcode-channels] bridge error: ${err && err.message ? err.message : String(err)}`);
    },
  });

  const hub = new ChannelHub({
    authStore,
    bridge,
    onError: (err) => {
      log(`[openzcode-channels] hub error: ${err && err.message ? err.message : String(err)}`);
    },
  });

  const adapters = buildAdaptersFromEnv(env, (msg) => hub.handleInbound(msg));
  for (const [name, adapter] of Object.entries(adapters)) {
    hub.registerAdapter(name, adapter);
  }

  if (parsed.generatePairingCode) {
    const pairing = authStore.generatePairingCode();
    log(`Pairing code (valid 10m, single-use): ${pairing.code}`);
  }

  if (parsed.useWebSocket) {
    try {
      await bridge.connect();
      log(`Connected to server WebSocket (${bridge.serverUrl})`);
    } catch (err) {
      log(
        `[openzcode-channels] WebSocket unavailable, using HTTP fallback: ${err && err.message ? err.message : String(err)}`
      );
    }
  }

  if (adapters.telegram && env.TELEGRAM_POLLING !== "0" && parsed.webhookPort === null) {
    adapters.telegram.startPolling((msg) => hub.handleInbound(msg));
    log("Telegram long polling started");
  }

  const rawAdminToken =
    parsed.adminToken !== undefined ? parsed.adminToken : env.OPENZCODE_CHANNELS_ADMIN_TOKEN;
  const adminToken =
    typeof rawAdminToken === "string" && rawAdminToken.trim() ? rawAdminToken.trim() : undefined;

  let webhookServer = null;
  let webhookAddress = null;
  if (parsed.webhookPort !== null) {
    webhookServer = createWebhookServer({ adapters, authStore, adminToken });
    await new Promise((resolve, reject) => {
      const onError = (err) => {
        webhookServer.removeListener("listening", onListening);
        reject(err);
      };
      const onListening = () => {
        webhookServer.removeListener("error", onError);
        resolve();
      };
      webhookServer.once("error", onError);
      webhookServer.once("listening", onListening);
      webhookServer.listen(parsed.webhookPort, parsed.webhookHost);
    });
    const addr = webhookServer.address();
    const port = typeof addr === "object" && addr ? addr.port : parsed.webhookPort;
    webhookAddress = { host: parsed.webhookHost, port };
    log(`Webhook server listening on http://${parsed.webhookHost}:${port}`);
    if (adminToken) {
      log("Admin endpoints enabled (/admin/status, /admin/pair)");
    }
  }

  const stop = async () => {
    if (adapters.telegram) {
      await adapters.telegram.stopPolling();
    }
    hub.dispose();
    bridge.close();
    if (webhookServer) {
      const s = webhookServer;
      webhookServer = null;
      await new Promise((resolve) => {
        if (!s.listening) {
          resolve();
          return;
        }
        s.close(() => resolve());
        if (typeof s.closeAllConnections === "function") s.closeAllConnections();
      });
    }
  };

  if (registerSignals) {
    const shutdown = () => {
      stop().catch(() => {}).finally(() => process.exit(0));
    };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
  }

  return {
    help: false,
    authStore,
    bridge,
    hub,
    adapters,
    webhookServer,
    webhookAddress,
    stop,
  };
}

if (require.main === module) {
  startChannelsFromArgs(process.argv.slice(2)).catch((err) => {
    console.error(`[openzcode-channels] ${err && err.message ? err.message : String(err)}`);
    process.exit(1);
  });
}

module.exports = {
  DEFAULT_MAX_WEBHOOK_BODY_BYTES,
  DEFAULT_SERVER_URL,
  DEFAULT_CONFIG_DIR,
  HELP_TEXT,
  parseArgs,
  createWebhookServer,
  startChannelsFromArgs,
};
