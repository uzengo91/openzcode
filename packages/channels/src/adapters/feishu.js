"use strict";

const crypto = require("node:crypto");
const { safeEqualString } = require("../auth");
const { CHANNEL_MAX_LENGTHS, splitMessage } = require("../formatter");

const DEFAULT_API_BASE = "https://open.feishu.cn";
const DEFAULT_TOKEN_MARGIN_MS = 60 * 1000;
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

function stripFeishuMentions(text) {
  return String(text || "")
    .replace(/@_user_\d+\s*/g, "")
    .trim();
}

/**
 * Zero-dependency Feishu / Lark event callback adapter supporting
 * `url_verification` challenges, SHA-256 signature verification (`timingSafeEqual`),
 * cached `tenant_access_token` management, and message sending.
 */
class FeishuAdapter {
  constructor(options = {}) {
    if (typeof options.appId !== "string" || !options.appId.trim()) {
      throw new TypeError("FeishuAdapter requires a non-empty appId");
    }
    if (typeof options.appSecret !== "string" || !options.appSecret.trim()) {
      throw new TypeError("FeishuAdapter requires a non-empty appSecret");
    }
    this.channel = "feishu";
    this.appId = options.appId.trim();
    this.appSecret = options.appSecret.trim();
    this.encryptKey =
      typeof options.encryptKey === "string" && options.encryptKey.trim()
        ? options.encryptKey.trim()
        : null;
    this.verificationToken =
      typeof options.verificationToken === "string" && options.verificationToken.trim()
        ? options.verificationToken.trim()
        : null;
    this.allowInsecureWebhook = Boolean(options.allowInsecureWebhook);
    this.apiBase = (options.apiBase || DEFAULT_API_BASE).replace(/\/+$/, "");
    this.receiveIdType = options.receiveIdType || "chat_id";
    this.fetchImpl = options.fetchImpl || globalThis.fetch;
    this.now = typeof options.now === "function" ? options.now : () => Date.now();
    this.maxTimestampSkewMs =
      typeof options.maxTimestampSkewMs === "number" && options.maxTimestampSkewMs > 0
        ? options.maxTimestampSkewMs
        : DEFAULT_MAX_TIMESTAMP_SKEW_MS;
    this.enforceReplayWindow = options.enforceReplayWindow !== false;
    this.onMessage = typeof options.onMessage === "function" ? options.onMessage : null;

    this._cachedToken = null;
    this._tokenExpiresAt = 0;
    this._inflightTokenPromise = null;
  }

  computeSignature(timestamp, nonce, rawBody) {
    const bodyStr = Buffer.isBuffer(rawBody) ? rawBody.toString("utf8") : String(rawBody ?? "");
    return crypto
      .createHash("sha256")
      .update(`${timestamp}${nonce}${this.encryptKey}${bodyStr}`, "utf8")
      .digest("hex");
  }

  verifySignature(headers, rawBody) {
    if (!this.encryptKey) {
      return false;
    }
    const timestamp = getHeader(headers, "x-lark-request-timestamp");
    const nonce = getHeader(headers, "x-lark-request-nonce");
    const signature = getHeader(headers, "x-lark-signature");
    if (!timestamp || !nonce || !signature) return false;

    if (this.enforceReplayWindow) {
      const tsNum = Number(timestamp);
      if (!Number.isFinite(tsNum) || tsNum <= 0) return false;
      const tsMs = tsNum < 1e12 ? tsNum * 1000 : tsNum;
      if (Math.abs(this.now() - tsMs) > this.maxTimestampSkewMs) {
        return false;
      }
    }

    const expected = this.computeSignature(timestamp, nonce, rawBody);
    return safeEqualString(signature.toLowerCase(), expected.toLowerCase());
  }

  _verifyRequest(headers, rawBody, body) {
    if (this.encryptKey) {
      return this.verifySignature(headers, rawBody);
    }
    if (this.verificationToken) {
      const token =
        (body && typeof body.token === "string" && body.token) ||
        (body && body.header && typeof body.header.token === "string" && body.header.token) ||
        "";
      return safeEqualString(token, this.verificationToken);
    }
    return this.allowInsecureWebhook;
  }

  parseEvent(body) {
    if (!body || typeof body !== "object") return null;

    // Interactive card action approval callback.
    if (body.action && body.action.value && typeof body.action.value === "object") {
      const val = body.action.value;
      if (val.interactionId) {
        const chatId = String(body.open_chat_id || val.chatId || "");
        const userId = String(body.open_id || (body.operator && body.operator.open_id) || "");
        if (!chatId || !userId) return null;
        return {
          channel: this.channel,
          msgId: String(
            (body.header && body.header.event_id) ||
              body.uuid ||
              `card:${val.interactionId}:${val.allow}`
          ),
          userId,
          chatId,
          text: "",
          interactionAction: {
            interactionId: String(val.interactionId),
            kind: val.kind || undefined,
            allow: val.allow !== undefined ? Boolean(val.allow) : undefined,
          },
        };
      }
    }

    const header = body.header || {};
    const event = body.event;
    if (!event || typeof event !== "object") return null;
    if (header.event_type && header.event_type !== "im.message.receive_v1") {
      return null;
    }

    const message = event.message;
    if (!message || typeof message !== "object") return null;
    const chatId = message.chat_id ? String(message.chat_id) : "";
    const senderIds = (event.sender && event.sender.sender_id) || {};
    const userId = String(senderIds.open_id || senderIds.user_id || senderIds.union_id || "");
    const msgId = String(message.message_id || header.event_id || "");
    if (!chatId || !userId) return null;

    let text = "";
    if (typeof message.content === "string") {
      try {
        const parsed = JSON.parse(message.content);
        if (parsed && typeof parsed.text === "string") {
          text = stripFeishuMentions(parsed.text);
        }
      } catch {
        text = stripFeishuMentions(message.content);
      }
    }

    if (!text) return null;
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

    let payload = body;
    if (!payload && rawStr) {
      try {
        payload = JSON.parse(rawStr);
      } catch {
        return { ok: false, status: 400, error: "invalid_json" };
      }
    }

    if (!this._verifyRequest(headers, rawStr, payload)) {
      return { ok: false, status: 401, error: "invalid_signature" };
    }

    if (payload && payload.type === "url_verification") {
      return {
        ok: true,
        status: 200,
        response: { challenge: payload.challenge },
      };
    }

    const msg = this.parseEvent(payload);
    if (!msg) {
      return { ok: true, status: 200, ignored: true, response: { ok: true } };
    }

    if (this.onMessage) {
      const result = await this.onMessage(msg);
      return { ok: true, status: 200, message: msg, result, response: { ok: true } };
    }
    return { ok: true, status: 200, message: msg, response: { ok: true } };
  }

  async getTenantAccessToken({ forceRefresh = false } = {}) {
    const ts = this.now();
    if (!forceRefresh && this._cachedToken && ts < this._tokenExpiresAt) {
      return this._cachedToken;
    }
    if (this._inflightTokenPromise) {
      return this._inflightTokenPromise;
    }

    this._inflightTokenPromise = (async () => {
      const res = await this.fetchImpl(
        `${this.apiBase}/open-apis/auth/v3/tenant_access_token/internal`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            app_id: this.appId,
            app_secret: this.appSecret,
          }),
        }
      );
      const data = await res.json();
      if (!res.ok || !data || data.code !== 0 || !data.tenant_access_token) {
        const msg = data && data.msg ? data.msg : `HTTP ${res.status}`;
        throw new Error(`Feishu token fetch failed: ${msg}`);
      }
      const expireSec = typeof data.expire === "number" && data.expire > 0 ? data.expire : 7200;
      const ttlMs = Math.max(1000, expireSec * 1000 - DEFAULT_TOKEN_MARGIN_MS);
      this._cachedToken = data.tenant_access_token;
      this._tokenExpiresAt = this.now() + ttlMs;
      return this._cachedToken;
    })().finally(() => {
      this._inflightTokenPromise = null;
    });

    return this._inflightTokenPromise;
  }

  async sendMessage(chatId, text) {
    const chunks = splitMessage(text, CHANNEL_MAX_LENGTHS.feishu);
    let lastResult = null;
    for (const chunk of chunks) {
      lastResult = await this._sendChunk(chatId, chunk, false);
    }
    return lastResult;
  }

  async _sendChunk(chatId, chunk, retried) {
    const token = await this.getTenantAccessToken({ forceRefresh: retried });
    const url = `${this.apiBase}/open-apis/im/v1/messages?receive_id_type=${encodeURIComponent(this.receiveIdType)}`;
    const res = await this.fetchImpl(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        receive_id: chatId,
        msg_type: "text",
        content: JSON.stringify({ text: chunk }),
      }),
    });
    const data = await res.json();
    if (!retried && (res.status === 401 || (data && data.code === 99991663))) {
      this._cachedToken = null;
      this._tokenExpiresAt = 0;
      return this._sendChunk(chatId, chunk, true);
    }
    if (!res.ok || !data || data.code !== 0) {
      const msg = data && data.msg ? data.msg : `HTTP ${res.status}`;
      throw new Error(`Feishu sendMessage failed: ${msg}`);
    }
    return data.data || data;
  }
}

module.exports = {
  DEFAULT_API_BASE,
  FeishuAdapter,
};
