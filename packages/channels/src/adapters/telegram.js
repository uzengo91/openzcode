"use strict";

const { safeEqualString } = require("../auth");
const { CHANNEL_MAX_LENGTHS, splitMessage } = require("../formatter");

const DEFAULT_API_BASE = "https://api.telegram.org";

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

function parseCallbackData(rawData) {
  if (typeof rawData !== "string") return null;
  const trimmed = rawData.trim();
  // Format: approve:<interactionId>:yes|no (split on first and last colon to preserve colons in IDs).
  if (!trimmed.startsWith("approve:")) return null;
  const lastColon = trimmed.lastIndexOf(":");
  const firstColon = trimmed.indexOf(":");
  if (lastColon <= firstColon) return null;
  const interactionId = trimmed.slice(firstColon + 1, lastColon).trim();
  const decision = trimmed.slice(lastColon + 1).trim().toLowerCase();
  if (!interactionId || (decision !== "yes" && decision !== "no")) return null;
  return {
    interactionId,
    allow: decision === "yes",
  };
}

function buildInlineKeyboard(buttons) {
  if (!Array.isArray(buttons) || buttons.length === 0) return undefined;
  const row = [];
  for (const btn of buttons) {
    if (!btn || !btn.label || !btn.callbackData) continue;
    const cb = String(btn.callbackData);
    // Telegram enforces a strict 64-byte limit on callback_data.
    if (Buffer.byteLength(cb, "utf8") > 64) continue;
    row.push({ text: String(btn.label), callback_data: cb });
  }
  if (row.length === 0) return undefined;
  return { inline_keyboard: [row] };
}

/**
 * Zero-dependency Telegram Bot API adapter supporting long polling (`getUpdates`),
 * secret-verified webhooks (`X-Telegram-Bot-Api-Secret-Token` with `timingSafeEqual`),
 * `sendMessage`, `editMessageText`, and `callback_query` approval buttons.
 */
class TelegramAdapter {
  constructor(options = {}) {
    if (typeof options.botToken !== "string" || !options.botToken.trim()) {
      throw new TypeError("TelegramAdapter requires a non-empty botToken");
    }
    this.channel = "telegram";
    this.botToken = options.botToken.trim();
    this.secretToken =
      typeof options.secretToken === "string" && options.secretToken.trim()
        ? options.secretToken.trim()
        : null;
    this.allowInsecureWebhook = Boolean(options.allowInsecureWebhook);
    this.apiBase = (options.apiBase || DEFAULT_API_BASE).replace(/\/+$/, "");
    this.fetchImpl = options.fetchImpl || globalThis.fetch;
    this.pollTimeoutSec = Number.isInteger(options.pollTimeoutSec) && options.pollTimeoutSec >= 0
      ? options.pollTimeoutSec
      : 25;
    this.pollIntervalMs =
      typeof options.pollIntervalMs === "number" && options.pollIntervalMs >= 0
        ? options.pollIntervalMs
        : 500;
    this.onMessage = typeof options.onMessage === "function" ? options.onMessage : null;

    this._polling = false;
    this._pollAbort = null;
    this._pollLoopPromise = null;
    this._lastUpdateId = 0;
  }

  _apiUrl(method) {
    return `${this.apiBase}/bot${this.botToken}/${method}`;
  }

  async _callApi(method, payload, { signal } = {}) {
    const res = await this.fetchImpl(this._apiUrl(method), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload || {}),
      signal,
    });
    const data = await res.json();
    if (!res.ok || !data || data.ok !== true) {
      const desc = data && data.description ? data.description : `HTTP ${res.status}`;
      const err = new Error(`Telegram API ${method} failed: ${desc}`);
      err.status = res.status;
      err.description = desc;
      throw err;
    }
    return data.result;
  }

  verifyWebhookSecret(headers) {
    if (!this.secretToken) {
      return this.allowInsecureWebhook;
    }
    const provided = getHeader(headers, "x-telegram-bot-api-secret-token");
    if (!provided) return false;
    return safeEqualString(provided, this.secretToken);
  }

  parseUpdate(update) {
    if (!update || typeof update !== "object") return null;

    if (update.callback_query && typeof update.callback_query === "object") {
      const cq = update.callback_query;
      const action = parseCallbackData(cq.data);
      const chatId =
        cq.message && cq.message.chat && cq.message.chat.id !== undefined
          ? String(cq.message.chat.id)
          : "";
      const userId = cq.from && cq.from.id !== undefined ? String(cq.from.id) : "";
      if (!action || !chatId || !userId) return null;
      return {
        channel: this.channel,
        msgId: `cb:${String(cq.id || update.update_id || "")}`,
        userId,
        chatId,
        text: "",
        interactionAction: action,
        callbackQueryId: cq.id ? String(cq.id) : null,
      };
    }

    const message = update.message || update.edited_message;
    if (!message || typeof message !== "object") return null;
    if (typeof message.text !== "string") return null;
    const chatId = message.chat && message.chat.id !== undefined ? String(message.chat.id) : "";
    const userId = message.from && message.from.id !== undefined ? String(message.from.id) : "";
    if (!chatId || !userId) return null;
    return {
      channel: this.channel,
      msgId: String(
        update.update_id !== undefined ? `upd:${update.update_id}` : message.message_id || ""
      ),
      userId,
      chatId,
      text: message.text,
    };
  }

  async handleWebhook({ headers, body, rawBody }) {
    if (!this.verifyWebhookSecret(headers)) {
      return { ok: false, status: 401, error: "invalid_secret_token" };
    }

    let payload = body;
    if (!payload && rawBody) {
      try {
        payload = JSON.parse(Buffer.isBuffer(rawBody) ? rawBody.toString("utf8") : String(rawBody));
      } catch {
        return { ok: false, status: 400, error: "invalid_json" };
      }
    }

    const msg = this.parseUpdate(payload);
    if (!msg) {
      return { ok: true, status: 200, ignored: true };
    }

    if (msg.callbackQueryId) {
      this.answerCallbackQuery(msg.callbackQueryId).catch(() => {});
    }

    if (this.onMessage) {
      const result = await this.onMessage(msg);
      return { ok: true, status: 200, message: msg, result };
    }
    return { ok: true, status: 200, message: msg };
  }

  async sendMessage(chatId, text, options = {}) {
    const chunks = splitMessage(text, CHANNEL_MAX_LENGTHS.telegram);
    let lastResult = null;
    for (let i = 0; i < chunks.length; i += 1) {
      const payload = {
        chat_id: chatId,
        text: chunks[i],
      };
      if (i === chunks.length - 1) {
        const replyMarkup = buildInlineKeyboard(options.buttons);
        if (replyMarkup) payload.reply_markup = replyMarkup;
      }
      lastResult = await this._callApi("sendMessage", payload);
    }
    return lastResult;
  }

  async editMessageText(chatId, messageId, text, options = {}) {
    const payload = {
      chat_id: chatId,
      message_id: messageId,
      text: String(text).slice(0, CHANNEL_MAX_LENGTHS.telegram),
    };
    const replyMarkup = buildInlineKeyboard(options.buttons);
    if (replyMarkup) payload.reply_markup = replyMarkup;
    try {
      return await this._callApi("editMessageText", payload);
    } catch (err) {
      if (err && /message is not modified/i.test(String(err.description || err.message))) {
        return { noop: true, message_id: messageId };
      }
      throw err;
    }
  }

  async sendOrEditCard(chatId, text, state = {}, options = {}) {
    const maxLen = CHANNEL_MAX_LENGTHS.telegram;
    if (state && state.messageId && String(text).length <= maxLen) {
      try {
        await this.editMessageText(chatId, state.messageId, text, options);
        return { messageId: state.messageId };
      } catch {
        // Fall through to sending a new message if edit failed (e.g. message deleted).
      }
    }
    const res = await this.sendMessage(chatId, text, options);
    return { messageId: res && res.message_id !== undefined ? res.message_id : null };
  }

  async answerCallbackQuery(callbackQueryId, text) {
    const payload = { callback_query_id: callbackQueryId };
    if (text) payload.text = String(text);
    return this._callApi("answerCallbackQuery", payload);
  }

  async pollOnce(onMessage = this.onMessage) {
    const res = await this._callApi(
      "getUpdates",
      {
        offset: this._lastUpdateId ? this._lastUpdateId + 1 : undefined,
        timeout: this.pollTimeoutSec,
      },
      { signal: this._pollAbort ? this._pollAbort.signal : undefined }
    );
    const updates = Array.isArray(res) ? res : [];
    const results = [];
    for (const upd of updates) {
      if (upd && typeof upd.update_id === "number" && upd.update_id >= this._lastUpdateId) {
        this._lastUpdateId = upd.update_id;
      }
      const msg = this.parseUpdate(upd);
      if (!msg) continue;
      if (msg.callbackQueryId) {
        this.answerCallbackQuery(msg.callbackQueryId).catch(() => {});
      }
      if (typeof onMessage === "function") {
        results.push(await onMessage(msg));
      }
    }
    return results;
  }

  startPolling(onMessage = this.onMessage) {
    if (this._polling) return;
    this._polling = true;
    this._pollAbort = new AbortController();

    this._pollLoopPromise = (async () => {
      while (this._polling) {
        try {
          await this.pollOnce(onMessage);
        } catch (err) {
          if (!this._polling) break;
          if (this.pollIntervalMs > 0) {
            await new Promise((resolve) => {
              const t = setTimeout(resolve, this.pollIntervalMs);
              if (t && typeof t.unref === "function") t.unref();
            });
          }
        }
      }
    })();
  }

  async stopPolling() {
    this._polling = false;
    if (this._pollAbort) {
      this._pollAbort.abort();
      this._pollAbort = null;
    }
    if (this._pollLoopPromise) {
      await this._pollLoopPromise.catch(() => {});
      this._pollLoopPromise = null;
    }
  }
}

module.exports = {
  DEFAULT_API_BASE,
  parseCallbackData,
  TelegramAdapter,
};
