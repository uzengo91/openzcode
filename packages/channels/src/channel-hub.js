"use strict";

const { shared } = require("./shared-ref");
const {
  CHANNEL_MAX_LENGTHS,
  DEFAULT_THROTTLE_MS,
  splitMessage,
  formatProjectionCard,
  formatInteractionCard,
  ProjectionThrottler,
} = require("./formatter");

const { MODES, normalizeMode } = shared;

const DEFAULT_DEDUP_SIZE = 2000;
const DEFAULT_DEDUP_TTL_MS = 10 * 60 * 1000;

const HELP_TEXT = [
  "OpenZCode 远控指令：",
  "/help - 显示帮助",
  "/pair <code> - 绑定当前会话用户",
  "/new [标题] - 新建会话并切换",
  "/sessions - 查看会话列表",
  "/switch <sessionId> - 切换当前会话",
  "/status - 查看当前会话状态",
  "/stop - 停止当前运行",
  `/mode <${MODES.join("|")}> - 切换执行模式`,
  "/goal <文本|pause|resume|clear> - 管理会话目标",
  "/approve <interactionId> <yes|no> - 审批权限或计划",
  "/answer <interactionId> <回答> - 回复提问",
  "直接发送文本将转发给当前会话（运行中自动排队）。",
].join("\n");

function routeKey(channel, chatId) {
  return `${String(channel || "").trim().toLowerCase()}:${String(chatId || "").trim()}`;
}

function parseRouteKey(key) {
  const idx = key.indexOf(":");
  if (idx <= 0) return null;
  return { channel: key.slice(0, idx), chatId: key.slice(idx + 1) };
}

/**
 * Bounded LRU + TTL deduplication cache preventing webhook retries from
 * dispatching duplicate turns or commands.
 */
class MessageDeduper {
  constructor({ maxSize = DEFAULT_DEDUP_SIZE, ttlMs = DEFAULT_DEDUP_TTL_MS, now = () => Date.now() } = {}) {
    this.maxSize = maxSize;
    this.ttlMs = ttlMs;
    this.now = now;
    /** @type {Map<string, number>} */
    this._map = new Map();
  }

  seenOrRecord(key) {
    if (!key) return false;
    const ts = this.now();
    const prev = this._map.get(key);
    if (prev !== undefined) {
      if (ts - prev < this.ttlMs) {
        // Refresh LRU recency.
        this._map.delete(key);
        this._map.set(key, ts);
        return true;
      }
      this._map.delete(key);
    }
    this._map.set(key, ts);
    while (this._map.size > this.maxSize) {
      const oldest = this._map.keys().next().value;
      this._map.delete(oldest);
    }
    return false;
  }

  clear() {
    this._map.clear();
  }
}

/**
 * Central router connecting multiple IM adapters to a single `ServerChannelBridge`
 * and `ChannelAuthStore` with strict default-deny authorization and LRU `msgId` dedup.
 */
class ChannelHub {
  constructor(options = {}) {
    if (!options.authStore) {
      throw new TypeError("ChannelHub requires authStore");
    }
    if (!options.bridge) {
      throw new TypeError("ChannelHub requires bridge");
    }

    this.authStore = options.authStore;
    this.bridge = options.bridge;
    this.adapters = new Map();
    this.replyUnauthorized = options.replyUnauthorized !== false;
    this.now = typeof options.now === "function" ? options.now : () => Date.now();
    this.onError = typeof options.onError === "function" ? options.onError : () => {};

    this._deduper = new MessageDeduper({
      maxSize: options.dedupMaxSize || DEFAULT_DEDUP_SIZE,
      ttlMs: options.dedupTtlMs || DEFAULT_DEDUP_TTL_MS,
      now: this.now,
    });

    /** @type {Map<string, Set<string>>} sessionId -> Set<"channel:chatId"> */
    this._sessionRoutes = new Map();
    /** @type {Map<string, string>} interactionId -> sessionId */
    this._interactionOwners = new Map();
    /** @type {Map<string, Set<string>>} sessionId -> Set<interactionId> */
    this._sessionInteractions = new Map();
    /** @type {Set<string>} bounded LRU set of removed/cleared interactionIds */
    this._staleInteractions = new Set();
    this._staleInteractionsMax =
      Number.isInteger(options.staleInteractionsMax) && options.staleInteractionsMax > 0
        ? options.staleInteractionsMax
        : DEFAULT_DEDUP_SIZE;
    /** @type {Map<string, { messageId: any, phase: string, lastText: string }>} */
    this._cardStates = new Map();

    this.throttler = new ProjectionThrottler({
      throttleMs: options.throttleMs !== undefined ? options.throttleMs : DEFAULT_THROTTLE_MS,
      now: this.now,
      onFlush: (sessionId, snapshot) => {
        this._pushProjection(sessionId, snapshot).catch((err) => this._emitError(err));
      },
    });

    // Attach hub callbacks to bridge when not overridden.
    const prevOnProjection = this.bridge.onProjection;
    const prevOnInteraction = this.bridge.onInteraction;
    this.bridge.onProjection = (sessionId, snapshot, frame) => {
      if (typeof prevOnProjection === "function") prevOnProjection(sessionId, snapshot, frame);
      this.handleProjection(sessionId, snapshot, frame);
    };
    this.bridge.onInteraction = (sessionId, interaction, snapshot) => {
      if (typeof prevOnInteraction === "function") prevOnInteraction(sessionId, interaction, snapshot);
      this.handleInteraction(sessionId, interaction, snapshot).catch((err) => this._emitError(err));
    };

    if (options.adapters && typeof options.adapters === "object") {
      for (const [name, adapter] of Object.entries(options.adapters)) {
        this.registerAdapter(name, adapter);
      }
    }

    // Restore persisted active session routes.
    if (typeof this.authStore.getSessionRoutes === "function") {
      for (const route of this.authStore.getSessionRoutes()) {
        this._addRoute(route.sessionId, route.channel, route.chatId);
      }
    }
  }

  _emitError(err) {
    try {
      this.onError(err);
    } catch {}
  }

  registerAdapter(name, adapter) {
    const ch = String(name || "").trim().toLowerCase();
    if (!ch || !adapter) {
      throw new TypeError("registerAdapter requires channel name and adapter");
    }
    this.adapters.set(ch, adapter);
    return this;
  }

  getAdapter(name) {
    return this.adapters.get(String(name || "").trim().toLowerCase()) || null;
  }

  _addRoute(sessionId, channel, chatId) {
    const rk = routeKey(channel, chatId);
    // Remove this chat from any other session routes so switched chats don't receive stale pushes.
    for (const [sid, set] of this._sessionRoutes.entries()) {
      if (sid !== sessionId && set.has(rk)) {
        set.delete(rk);
        if (set.size === 0) this._sessionRoutes.delete(sid);
      }
    }
    let set = this._sessionRoutes.get(sessionId);
    if (!set) {
      set = new Set();
      this._sessionRoutes.set(sessionId, set);
    }
    set.add(rk);
  }

  _isSessionRoutedToChat(sessionId, channel, chatId) {
    const set = this._sessionRoutes.get(sessionId);
    return Boolean(set && set.has(routeKey(channel, chatId)));
  }

  async _bindActiveSession(channel, chatId, sessionId) {
    this.authStore.setActiveSession(channel, chatId, sessionId);
    this._addRoute(sessionId, channel, chatId);
    try {
      await this.bridge.subscribeSession(sessionId);
    } catch (err) {
      this._emitError(err);
    }
  }

  async _sendReply(channel, chatId, text, options = {}) {
    const adapter = this.getAdapter(channel);
    if (!adapter || typeof adapter.sendMessage !== "function" || !text) {
      return;
    }
    const maxLen = CHANNEL_MAX_LENGTHS[channel] || CHANNEL_MAX_LENGTHS.default;
    const chunks = splitMessage(text, maxLen);
    if (chunks.length === 0) return;
    for (let i = 0; i < chunks.length; i += 1) {
      const sendOpts = i === chunks.length - 1 ? options : {};
      await adapter.sendMessage(chatId, chunks[i], sendOpts);
    }
  }

  _markInteractionStale(interactionId) {
    const id = String(interactionId || "").trim();
    if (!id) return;
    this._staleInteractions.delete(id);
    this._staleInteractions.add(id);
    while (this._staleInteractions.size > this._staleInteractionsMax) {
      const oldest = this._staleInteractions.values().next().value;
      this._staleInteractions.delete(oldest);
    }
  }

  _recordInteractionOwner(sessionId, interactionId) {
    const sid = String(sessionId || "").trim();
    const id = String(interactionId || "").trim();
    if (!sid || !id) return;
    const prevOwner = this._interactionOwners.get(id);
    if (prevOwner && prevOwner !== sid) {
      const prevSet = this._sessionInteractions.get(prevOwner);
      if (prevSet) {
        prevSet.delete(id);
        if (prevSet.size === 0) this._sessionInteractions.delete(prevOwner);
      }
    }
    this._interactionOwners.set(id, sid);
    this._staleInteractions.delete(id);
    let set = this._sessionInteractions.get(sid);
    if (!set) {
      set = new Set();
      this._sessionInteractions.set(sid, set);
    }
    set.add(id);
  }

  clearSessionInteractions(sessionId, { markStale = true } = {}) {
    const sid = String(sessionId || "").trim();
    if (!sid) return;
    const set = this._sessionInteractions.get(sid);
    if (!set) return;
    for (const id of set) {
      if (this._interactionOwners.get(id) === sid) {
        this._interactionOwners.delete(id);
      }
      if (markStale) {
        this._markInteractionStale(id);
      }
    }
    this._sessionInteractions.delete(sid);
  }

  _syncInteractionOwners(sessionId, snapshot) {
    const sid = String(sessionId || "").trim();
    if (!sid || !snapshot || typeof snapshot !== "object") return;
    if (snapshot.deleted === true) {
      this.clearSessionInteractions(sid);
      return;
    }
    if (!Array.isArray(snapshot.pendingInteractions)) {
      return;
    }
    const activeIds = new Set();
    for (const item of snapshot.pendingInteractions) {
      if (!item || typeof item !== "object" || item.id === undefined || item.id === null) continue;
      const id = String(item.id).trim();
      if (!id) continue;
      activeIds.add(id);
      this._recordInteractionOwner(sid, id);
    }
    const prevSet = this._sessionInteractions.get(sid);
    if (prevSet) {
      for (const prevId of Array.from(prevSet)) {
        if (!activeIds.has(prevId)) {
          prevSet.delete(prevId);
          if (this._interactionOwners.get(prevId) === sid) {
            this._interactionOwners.delete(prevId);
          }
          this._markInteractionStale(prevId);
        }
      }
      if (prevSet.size === 0) {
        this._sessionInteractions.delete(sid);
      }
    }
  }

  handleProjection(sessionId, snapshot, frame) {
    if (!sessionId) return;
    if (!snapshot || snapshot.deleted === true || (frame && frame.type === "session_deleted")) {
      this.clearSessionInteractions(sessionId);
      return;
    }
    // Sync ownership before checking routes so background/unrouted sessions remain isolated.
    this._syncInteractionOwners(sessionId, snapshot);
    const routes = this._sessionRoutes.get(sessionId);
    if (!routes || routes.size === 0) return;
    this.throttler.push(sessionId, snapshot);
  }

  async _pushProjection(sessionId, snapshot) {
    const routes = this._sessionRoutes.get(sessionId);
    if (!routes || routes.size === 0) return;

    const cardText = formatProjectionCard(snapshot);
    const phase = snapshot.phase || "idle";

    for (const rk of Array.from(routes)) {
      const target = parseRouteKey(rk);
      if (!target) continue;
      const adapter = this.getAdapter(target.channel);
      if (!adapter) continue;

      const stateKey = `${rk}:${sessionId}`;
      const prevState = this._cardStates.get(stateKey) || { messageId: null, phase: "idle", lastText: "" };
      if (prevState.lastText === cardText) continue;

      const startingNewTurn =
        phase === "running" &&
        (prevState.phase === "idle" || prevState.phase === "error");
      const currentMessageId = startingNewTurn ? null : prevState.messageId;

      try {
        if (typeof adapter.sendOrEditCard === "function") {
          const updated = await adapter.sendOrEditCard(target.chatId, cardText, {
            messageId: currentMessageId,
          });
          this._cardStates.set(stateKey, {
            messageId: updated && updated.messageId !== undefined ? updated.messageId : currentMessageId,
            phase,
            lastText: cardText,
          });
        } else {
          await this._sendReply(target.channel, target.chatId, cardText);
          this._cardStates.set(stateKey, { messageId: null, phase, lastText: cardText });
        }
      } catch (err) {
        this._emitError(err);
      }
    }
  }

  async handleInteraction(sessionId, interaction) {
    if (!sessionId || !interaction || !interaction.id) return;
    this._recordInteractionOwner(sessionId, interaction.id);
    const routes = this._sessionRoutes.get(sessionId);
    if (!routes || routes.size === 0) return;

    const card = formatInteractionCard(interaction, { sessionId });
    for (const rk of Array.from(routes)) {
      const target = parseRouteKey(rk);
      if (!target) continue;
      try {
        await this._sendReply(target.channel, target.chatId, card.text, {
          buttons: card.buttons,
          interactionId: card.interactionId,
          kind: card.kind,
        });
      } catch (err) {
        this._emitError(err);
      }
    }
  }

  _resolveInteractionTarget(channel, chatId, interactionId, hintSessionId = "") {
    const activeSid = this.authStore.getActiveSession(channel, chatId);
    const id = String(interactionId || "").trim();

    // 1. Check authoritative local ownership table first (zero bridge calls on reject).
    if (this._interactionOwners.has(id)) {
      const ownerSid = this._interactionOwners.get(id);
      if (ownerSid !== activeSid) {
        return {
          sessionId: null,
          interaction: null,
          ownerSessionId: ownerSid,
          error: "cross_session_interaction",
        };
      }
      const snap = this.bridge.getCachedSnapshot(activeSid);
      const found =
        snap && Array.isArray(snap.pendingInteractions)
          ? snap.pendingInteractions.find((x) => x && String(x.id).trim() === id)
          : null;
      return { sessionId: activeSid, interaction: found || null };
    }

    // 2. Reject interactions already observed as removed/cleared in prior projections.
    if (this._staleInteractions.has(id)) {
      return {
        sessionId: null,
        interaction: null,
        error: "interaction_expired",
      };
    }

    // 3. Respect an explicit sessionId hint on button callbacks when it differs from activeSid.
    const hint = typeof hintSessionId === "string" ? hintSessionId.trim() : "";
    if (hint && hint !== activeSid) {
      return {
        sessionId: null,
        interaction: null,
        ownerSessionId: hint,
        error: "cross_session_interaction",
      };
    }

    // 4. Cold-start / unrecorded ownership fallback: check active session snapshot first.
    if (activeSid) {
      const snap = this.bridge.getCachedSnapshot(activeSid);
      const found =
        snap && Array.isArray(snap.pendingInteractions)
          ? snap.pendingInteractions.find((x) => x && String(x.id).trim() === id)
          : null;
      if (found) {
        return { sessionId: activeSid, interaction: found };
      }
    }

    // 5. Cold-start cross-session guard via bridge snapshot cache.
    const cachedOwnerSid =
      typeof this.bridge.findSessionByInteractionId === "function"
        ? this.bridge.findSessionByInteractionId(id)
        : null;
    if (cachedOwnerSid && cachedOwnerSid !== activeSid) {
      return {
        sessionId: null,
        interaction: null,
        ownerSessionId: cachedOwnerSid,
        error: "cross_session_interaction",
      };
    }

    if (activeSid) {
      return { sessionId: activeSid, interaction: null };
    }
    return { sessionId: null, interaction: null, error: "no_session" };
  }

  async _handleInteractionAction(channel, chatId, action, sendReply) {
    const interactionId = action && action.interactionId ? String(action.interactionId).trim() : "";
    if (!interactionId) {
      const reply = "无效的交互操作：缺少 interactionId。";
      await sendReply(reply);
      return { ok: false, authorized: true, error: "missing_interaction_id", reply };
    }

    const hintSessionId =
      action && typeof action.sessionId === "string" ? action.sessionId.trim() : "";
    const resolved = this._resolveInteractionTarget(channel, chatId, interactionId, hintSessionId);
    if (resolved.error === "cross_session_interaction" && resolved.ownerSessionId) {
      const shortOwner = resolved.ownerSessionId.slice(0, 8);
      const reply = `该审批/交互 (${interactionId}) 属于另一个会话 (${shortOwner})，请先发送 /switch ${resolved.ownerSessionId} 切换后再操作。`;
      await sendReply(reply);
      return {
        ok: false,
        authorized: true,
        error: "cross_session_interaction",
        ownerSessionId: resolved.ownerSessionId,
        reply,
      };
    }
    if (resolved.error === "interaction_expired") {
      const reply = `该审批/交互 (${interactionId}) 已失效或已处理，请勿重复操作。`;
      await sendReply(reply);
      return { ok: false, authorized: true, error: "interaction_expired", reply };
    }
    if (!resolved.sessionId) {
      const reply = "未找到关联的会话，请先 /switch <sessionId>。";
      await sendReply(reply);
      return { ok: false, authorized: true, error: "no_session", reply };
    }

    const kind =
      action.kind ||
      (resolved.interaction && resolved.interaction.kind) ||
      "permission";
    const payload = { interactionId, kind };
    if (action.allow !== undefined) payload.allow = Boolean(action.allow);
    if (action.always !== undefined) payload.always = Boolean(action.always);
    if (action.answer !== undefined) {
      payload.answer = String(action.answer);
      payload.answers = Array.isArray(action.answers) ? action.answers : [String(action.answer)];
    }
    if (action.cancelled !== undefined) payload.cancelled = Boolean(action.cancelled);

    await this.bridge.resolveInteraction(resolved.sessionId, payload);
    const reply =
      kind === "question"
        ? `已提交回答 (${interactionId})。`
        : `已${payload.allow ? "允许" : "拒绝"} (${interactionId})。`;
    await sendReply(reply);
    return { ok: true, authorized: true, action: "interactionAction", sessionId: resolved.sessionId, reply };
  }

  async handleInbound(msg) {
    if (!msg || typeof msg !== "object") {
      return { ok: false, authorized: false, error: "invalid_message" };
    }
    const channel = String(msg.channel || "").trim().toLowerCase();
    const userId = msg.userId !== undefined && msg.userId !== null ? String(msg.userId).trim() : "";
    const chatId = msg.chatId !== undefined && msg.chatId !== null ? String(msg.chatId).trim() : "";
    const msgId = msg.msgId !== undefined && msg.msgId !== null ? String(msg.msgId).trim() : "";
    const text = typeof msg.text === "string" ? msg.text.trim() : "";
    const interactionAction = msg.interactionAction || null;

    if (!channel || !chatId) {
      return { ok: false, authorized: false, error: "invalid_message" };
    }

    // 1. LRU msgId dedup to block webhook retries from re-executing commands/turns.
    if (msgId && this._deduper.seenOrRecord(`${channel}:${msgId}`)) {
      return { ok: true, deduped: true };
    }

    const sendReply = async (replyText) => {
      if (msg.sendReplies === false) return;
      await this._sendReply(channel, chatId, replyText);
    };

    // 2. Allow unpaired users to execute `/pair <code>` before default-deny rejection.
    const pairMatch = text.match(/^\/pair(?:\s+(.*))?$/i);
    if (pairMatch && !interactionAction) {
      const code = (pairMatch[1] || "").trim();
      const result = this.authStore.pair({ code, channel, userId, chatId });
      if (result.ok) {
        const reply = "配对成功！当前账号和会话已绑定。发送 /help 查看可用指令。";
        await sendReply(reply);
        return { ok: true, authorized: true, command: "pair", reply };
      }
      const reasonMap = {
        expired: "配对码已过期，请联系管理员重新生成。",
        max_attempts_exceeded: "配对失败次数过多，配对码已作废。",
        rate_limited: "尝试过于频繁，请稍后再试。",
        channel_mismatch: "该配对码不适用于当前渠道。",
        invalid_identity: "无法识别用户身份，配对失败。",
      };
      const reply = reasonMap[result.reason] || "配对码无效，请核对后重试。";
      await sendReply(reply);
      return { ok: false, authorized: false, command: "pair", error: result.reason, reply };
    }

    // 3. Strict default-deny authorization check.
    if (!this.authStore.isAuthorized({ channel, userId, chatId })) {
      const reply = "未授权访问。请联系管理员获取配对码后发送 /pair <配对码>。";
      if (this.replyUnauthorized) {
        await sendReply(reply);
      }
      return { ok: false, authorized: false, error: "unauthorized", reply };
    }

    // 4. Structured interaction action (e.g. Telegram callback_query button tap).
    if (interactionAction) {
      return this._handleInteractionAction(channel, chatId, interactionAction, sendReply);
    }

    if (!text) {
      return { ok: true, authorized: true, ignored: true };
    }

    // 5. Slash command dispatch.
    if (text.startsWith("/")) {
      return this._handleCommand({ channel, chatId, text, sendReply });
    }

    // 6. Plain text forwarded to active session (auto-queues while running).
    let sessionId = this.authStore.getActiveSession(channel, chatId);
    if (!sessionId) {
      const created = await this.bridge.createSession({ title: text.slice(0, 40) || "IM 会话" });
      sessionId = created.sessionId;
      if (!sessionId) {
        const reply = "创建会话失败，请稍后重试。";
        await sendReply(reply);
        return { ok: false, authorized: true, error: "create_session_failed", reply };
      }
      await this._bindActiveSession(channel, chatId, sessionId);
    } else if (!this._isSessionRoutedToChat(sessionId, channel, chatId)) {
      this._addRoute(sessionId, channel, chatId);
    }

    const snap = this.bridge.getCachedSnapshot(sessionId);
    const wasRunning = Boolean(snap && (snap.phase === "running" || snap.phase === "compacting"));
    await this.bridge.sendText(sessionId, text);
    const reply = wasRunning
      ? `会话运行中，消息已加入队列 (${sessionId.slice(0, 12)})。`
      : `已发送至会话 (${sessionId.slice(0, 12)})。`;
    await sendReply(reply);
    return { ok: true, authorized: true, sessionId, queued: wasRunning, reply };
  }

  async _handleCommand({ channel, chatId, text, sendReply }) {
    const match = text.match(/^\/([a-zA-Z0-9_-]+)(?:\s+([\s\S]*))?$/);
    if (!match) {
      const reply = "无法解析指令，发送 /help 查看可用命令。";
      await sendReply(reply);
      return { ok: false, authorized: true, error: "invalid_command", reply };
    }
    const cmd = match[1].toLowerCase();
    const arg = (match[2] || "").trim();

    if (cmd === "help") {
      await sendReply(HELP_TEXT);
      return { ok: true, authorized: true, command: "help", reply: HELP_TEXT };
    }

    if (cmd === "new") {
      const title = arg || "IM 会话";
      const created = await this.bridge.createSession({ title });
      if (!created.sessionId) {
        const reply = "创建会话失败，服务端未返回 sessionId。";
        await sendReply(reply);
        return { ok: false, authorized: true, command: "new", error: "create_session_failed", reply };
      }
      await this._bindActiveSession(channel, chatId, created.sessionId);
      const reply = `已创建并切换至新会话: ${created.sessionId}\n标题: ${title}`;
      await sendReply(reply);
      return { ok: true, authorized: true, command: "new", sessionId: created.sessionId, reply };
    }

    if (cmd === "sessions") {
      const list = await this.bridge.listSessions();
      const activeId = this.authStore.getActiveSession(channel, chatId);
      if (!list || list.length === 0) {
        const reply = "暂无会话，发送 /new 创建新会话。";
        await sendReply(reply);
        return { ok: true, authorized: true, command: "sessions", sessions: [], reply };
      }
      const lines = ["会话列表："];
      for (const s of list.slice(0, 20)) {
        const mark = s.id === activeId ? "* " : "- ";
        const title = s.title ? String(s.title).trim() : "未命名";
        lines.push(`${mark}${s.id} | ${title}`);
      }
      if (list.length > 20) lines.push(`... 共 ${list.length} 个会话`);
      const reply = lines.join("\n");
      await sendReply(reply);
      return { ok: true, authorized: true, command: "sessions", sessions: list, reply };
    }

    if (cmd === "switch") {
      if (!arg) {
        const reply = "用法: /switch <sessionId>";
        await sendReply(reply);
        return { ok: false, authorized: true, command: "switch", error: "missing_session_id", reply };
      }
      const targetId = arg.split(/\s+/)[0];
      const list = await this.bridge.listSessions();
      const exists = Array.isArray(list) && list.some((s) => s && s.id === targetId);
      if (!exists) {
        const reply = `未找到会话: ${targetId}`;
        await sendReply(reply);
        return { ok: false, authorized: true, command: "switch", error: "session_not_found", reply };
      }
      await this._bindActiveSession(channel, chatId, targetId);
      const reply = `已切换至会话: ${targetId}`;
      await sendReply(reply);
      return { ok: true, authorized: true, command: "switch", sessionId: targetId, reply };
    }

    if (cmd === "approve") {
      const parts = arg.split(/\s+/).filter(Boolean);
      const interactionId = parts[0] || "";
      const verdict = (parts[1] || "").toLowerCase();
      if (!interactionId || (verdict !== "yes" && verdict !== "no")) {
        const reply = "用法: /approve <interactionId> <yes|no>";
        await sendReply(reply);
        return { ok: false, authorized: true, command: "approve", error: "invalid_args", reply };
      }
      return this._handleInteractionAction(
        channel,
        chatId,
        { interactionId, allow: verdict === "yes" },
        sendReply
      );
    }

    if (cmd === "answer") {
      const sp = arg.search(/\s/);
      if (sp <= 0) {
        const reply = "用法: /answer <interactionId> <回答文本>";
        await sendReply(reply);
        return { ok: false, authorized: true, command: "answer", error: "invalid_args", reply };
      }
      const interactionId = arg.slice(0, sp).trim();
      const answerText = arg.slice(sp + 1).trim();
      if (!interactionId || !answerText) {
        const reply = "用法: /answer <interactionId> <回答文本>";
        await sendReply(reply);
        return { ok: false, authorized: true, command: "answer", error: "invalid_args", reply };
      }
      return this._handleInteractionAction(
        channel,
        chatId,
        { interactionId, kind: "question", answer: answerText },
        sendReply
      );
    }

    // Commands below require an active session.
    const sessionId = this.authStore.getActiveSession(channel, chatId);
    if (!sessionId) {
      const reply = "当前未绑定会话，请先发送 /new 或 /switch <sessionId>。";
      await sendReply(reply);
      return { ok: false, authorized: true, command: cmd, error: "no_active_session", reply };
    }

    if (cmd === "status") {
      let snap = this.bridge.getCachedSnapshot(sessionId);
      if (!snap) {
        snap = await this.bridge.pollSnapshot(sessionId);
      }
      const reply = snap ? formatProjectionCard(snap) : `当前会话: ${sessionId}（暂无投影状态）`;
      await sendReply(reply);
      return { ok: true, authorized: true, command: "status", sessionId, reply };
    }

    if (cmd === "stop") {
      await this.bridge.stop(sessionId);
      const reply = `已发送停止指令 (${sessionId.slice(0, 12)})。`;
      await sendReply(reply);
      return { ok: true, authorized: true, command: "stop", sessionId, reply };
    }

    if (cmd === "mode") {
      const mode = normalizeMode(arg);
      if (!mode) {
        const reply = `无效模式。用法: /mode <${MODES.join("|")}>`;
        await sendReply(reply);
        return { ok: false, authorized: true, command: "mode", error: "invalid_mode", reply };
      }
      await this.bridge.switchMode(sessionId, mode);
      const reply = `已切换模式为: ${mode}`;
      await sendReply(reply);
      return { ok: true, authorized: true, command: "mode", sessionId, mode, reply };
    }

    if (cmd === "goal") {
      if (!arg) {
        const snap = this.bridge.getCachedSnapshot(sessionId);
        const reply = snap && snap.goal ? formatProjectionCard({ ...snap, items: [], liveText: "" }) : "用法: /goal <目标文本|pause|resume|clear>";
        await sendReply(reply);
        return { ok: false, authorized: true, command: "goal", error: "missing_goal", reply };
      }
      const lowered = arg.toLowerCase();
      if (lowered === "clear") {
        await this.bridge.setGoal(sessionId, null);
        const reply = "已清除会话目标。";
        await sendReply(reply);
        return { ok: true, authorized: true, command: "goal", sessionId, action: "clear", reply };
      }
      if (lowered === "pause") {
        await this.bridge.setGoal(sessionId, { active: false, status: "paused" });
        const reply = "已暂停会话目标。";
        await sendReply(reply);
        return { ok: true, authorized: true, command: "goal", sessionId, action: "pause", reply };
      }
      if (lowered === "resume") {
        const snap = this.bridge.getCachedSnapshot(sessionId);
        if (!snap || !snap.goal) {
          const reply = "当前会话没有可恢复的目标。";
          await sendReply(reply);
          return { ok: false, authorized: true, command: "goal", sessionId, error: "no_goal", reply };
        }
        await this.bridge.setGoal(sessionId, { active: true, status: "active" });
        const reply = "已恢复会话目标。";
        await sendReply(reply);
        return { ok: true, authorized: true, command: "goal", sessionId, action: "resume", reply };
      }
      await this.bridge.setGoal(sessionId, { text: arg, active: true, status: "active" });
      const reply = `已设置目标: ${arg}`;
      await sendReply(reply);
      return { ok: true, authorized: true, command: "goal", sessionId, action: "set", reply };
    }

    const reply = `未知指令 /${cmd}。发送 /help 查看可用命令。`;
    await sendReply(reply);
    return { ok: false, authorized: true, command: cmd, error: "unknown_command", reply };
  }

  dispose() {
    this.throttler.dispose();
    this._deduper.clear();
    this._interactionOwners.clear();
    this._sessionInteractions.clear();
    this._staleInteractions.clear();
  }
}

module.exports = {
  HELP_TEXT,
  MessageDeduper,
  ChannelHub,
};
