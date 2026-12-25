"use strict";

const crypto = require("node:crypto");
const { safeEqualString } = require("../auth");
const { CHANNEL_MAX_LENGTHS, splitMessage } = require("../formatter");

const DEFAULT_MAX_TIMESTAMP_SKEW_MS = 5 * 60 * 1000;

function getHeader(headers, name) {
  if (!headers || typeof headers !== "object") return "";
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) {
      return Array.isArray(v) ? String(v[0] ?? "") : String(v ?? "");
    }
  }
  return "";
}

function normalizeTimestampMs(raw) {
  if (typeof raw !== "string" && typeof raw !== "number") return NaN;
  const s = String(raw).trim();
  if (!/^\d+$/.test(s)) return NaN;
  const n = Number(s);
  if (!Number.isFinite(n) || n <= 0) return NaN;
  return n < 1e12 ? n * 1000 : n;
}

/**
 * Generic WeCom / enterprise webhook adapter with HMAC-SHA256 request signing,
 * replay-window timestamp enforcement (default 5 min), and `timingSafeEqual` verification.
 */
class WeChatWebhookAdapter {
  constructor(options = {}) {
    this.channel = options.channelName || "wechat";
    this.signingSecret =
      typeof options.signingSecret === "string" && options.signingSecret.trim()
        ? options.signingSecret.trim()
        : null;
    this.webhookUrl =
      typeof options.webhookUrl === "string" && options.webhookUrl.trim()
        ? options.webhookUrl.trim()
        : null;
    this.sendUrl =
      typeof options.sendUrl === "string" && options.sendUrl.trim()
        ? options.sendUrl.trim()
        : null;
    this.signatureHeader = (options.signatureHeader || "x-openzcode-signature").toLowerCase();
    this.timestampHeader = (options.timestampHeader || "x-openzcode-timestamp").toLowerCase();
    this.maxTimestampSkewMs =
      typeof options.maxTimestampSkewMs === "number" && options.maxTimestampSkewMs > 0
        ? options.maxTimestampSkewMs
        : DEFAULT_MAX_TIMESTAMP_SKEW_MS;
    this.allowInsecureWebhook = Boolean(options.allowInsecureWebhook);
    this.now = typeof options.now === "function" ? options.now : () => Date.now();
    this.fetchImpl = options.fetchImpl || globalThis.fetch;
    this.onMessage = typeof options.onMessage === "function" ? options.onMessage : null;
  }

  signPayload(rawBody, timestamp = String(Math.floor(this.now() / 1000))) {
    if (!this.signingSecret) {
      throw new Error("WeChatWebhookAdapter signingSecret is not configured");
    }
    const bodyStr = Buffer.isBuffer(rawBody) ? rawBody.toString("utf8") : String(rawBody ?? "");
    const sig = crypto
      .createHmac("sha256", this.signingSecret)
      .update(`${timestamp}.${bodyStr}`, "utf8")
      .digest("hex");
    return { timestamp: String(timestamp), signature: sig };
  }

  verifySignature(headers, rawBody) {
    if (!this.signingSecret) {
      return this.allowInsecureWebhook
        ? { ok: true }
        : { ok: false, error: "signing_secret_not_configured" };
    }
    const rawTs = getHeader(headers, this.timestampHeader);
    let rawSig = getHeader(headers, this.signatureHeader).trim();
    if (!rawTs || !rawSig) {
      return { ok: false, error: "missing_signature_headers" };
    }

    const tsMs = normalizeTimestampMs(rawTs);
    if (!Number.isFinite(tsMs)) {
      return { ok: false, error: "invalid_timestamp" };
    }
    if (Math.abs(this.now() - tsMs) > this.maxTimestampSkewMs) {
      return { ok: false, error: "timestamp_expired" };
    }

    if (rawSig.toLowerCase().startsWith("sha256=")) {
      rawSig = rawSig.slice("sha256=".length).trim();
    }
    const { signature: expected } = this.signPayload(rawBody, rawTs);
    if (!safeEqualString(rawSig.toLowerCase(), expected.toLowerCase())) {
      return { ok: false, error: "invalid_signature" };
    }
    return { ok: true };
  }

  parsePayload(body) {
    if (!body || typeof body !== "object") return null;

    // Normalized OpenZCode webhook shape.
    if (body.chatId !== undefined || body.userId !== undefined) {
      const chatId = body.chatId !== undefined ? String(body.chatId).trim() : "";
      const userId = body.userId !== undefined ? String(body.userId).trim() : "";
      const msgId = body.msgId !== undefined ? String(body.msgId).trim() : "";
      const text = typeof body.text === "string" ? body.text : "";
      if (!chatId || !userId) return null;
      return {
        channel: this.channel,
        msgId,
        userId,
        chatId,
        text,
        ...(body.interactionAction ? { interactionAction: body.interactionAction } : {}),
      };
    }

    // WeCom robot / callback shape.
    const msgId = String(body.msgid || body.MsgId || "").trim();
    const userId = String(
      (body.from && body.from.userid) || body.FromUserName || ""
    ).trim();
    const chatId = String(body.chatid || body.ChatId || userId).trim();
    const text = String(
      (body.text && body.text.content) || body.Content || ""
    );
    if (!chatId || !userId || !text) return null;
    return {
      channel: this.channel,
      msgId,
      userId,
      chatId,
      text,
    };
  }

  async handleWebhook({ headers, rawBody, body }) {
    const rawStr =
      rawBody !== undefined
        ? Buffer.isBuffer(rawBody)
          ? rawBody.toString("utf8")
          : String(rawBody)
        : body !== undefined
          ? JSON.stringify(body)
          : "";

    const verified = this.verifySignature(headers, rawStr);
    if (!verified.ok) {
      return { ok: false, status: 401, error: verified.error };
    }

    let payload = body;
    if (!payload && rawStr) {
      try {
        payload = JSON.parse(rawStr);
      } catch {
        return { ok: false, status: 400, error: "invalid_json" };
      }
    }

    const msg = this.parsePayload(payload);
    if (!msg) {
      return { ok: true, status: 200, ignored: true, response: { ok: true } };
    }

    if (this.onMessage) {
      const result = await this.onMessage(msg);
      return { ok: true, status: 200, message: msg, result, response: { ok: true } };
    }
    return { ok: true, status: 200, message: msg, response: { ok: true } };
  }

  async sendMessage(chatId, text, options = {}) {
    const targetUrl = this.sendUrl || this.webhookUrl;
    if (!targetUrl) {
      throw new Error("WeChatWebhookAdapter has neither sendUrl nor webhookUrl configured");
    }

    const chunks = splitMessage(text, CHANNEL_MAX_LENGTHS.wechat);
    let lastResult = null;
    for (const chunk of chunks) {
      const bodyObj = this.sendUrl
        ? {
            chatId,
            msgtype: "text",
            text: { content: chunk },
            ...(options.buttons && options.buttons.length > 0 ? { buttons: options.buttons } : {}),
          }
        : {
            msgtype: "text",
            text: { content: chunk },
          };
      const rawBody = JSON.stringify(bodyObj);
      const headers = { "Content-Type": "application/json" };
      if (this.signingSecret && this.sendUrl) {
        const { timestamp, signature } = this.signPayload(rawBody);
        headers[this.timestampHeader] = timestamp;
        headers[this.signatureHeader] = `sha256=${signature}`;
      }
      const res = await this.fetchImpl(targetUrl, {
        method: "POST",
        headers,
        body: rawBody,
      });
      if (!res.ok) {
        throw new Error(`WeChat webhook send failed: HTTP ${res.status}`);
      }
      try {
        lastResult = await res.json();
      } catch {
        lastResult = { ok: true };
      }
    }
    return lastResult;
  }
}

module.exports = {
  DEFAULT_MAX_TIMESTAMP_SKEW_MS,
  WeChatWebhookAdapter,
};
