import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const channels = require("../src/index.js");
const shared = require("../../shared");
const serverWs = require("../../server/src/websocket.js");

const {
  BINDINGS_FILENAME,
  CHANNEL_MAX_LENGTHS,
  ChannelAuthStore,
  ChannelHub,
  FeishuAdapter,
  MessageDeduper,
  ProjectionThrottler,
  SUBSCRIBE_PROFILE,
  ServerChannelBridge,
  TelegramAdapter,
  WeChatWebhookAdapter,
  createWebhookServer,
  formatInteractionCard,
  formatProjectionCard,
  generatePairingCode,
  parseArgs,
  parseCallbackData,
  splitMessage,
  startChannelsFromArgs,
} = channels;

function makeTempDir(prefix = "openzcode-channels-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeMockResponse(data, { status = 200 } = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() {
      return data;
    },
    async text() {
      return JSON.stringify(data);
    },
  };
}

function makeFakeAdapter(channel) {
  const sent = [];
  const edits = [];
  return {
    channel,
    sent,
    edits,
    async sendMessage(chatId, text, options = {}) {
      const id = sent.length + 1;
      sent.push({ chatId, text, options, id });
      return { message_id: id };
    },
    async sendOrEditCard(chatId, text, state = {}, options = {}) {
      if (state && state.messageId) {
        edits.push({ chatId, messageId: state.messageId, text, options });
        return { messageId: state.messageId };
      }
      const res = await this.sendMessage(chatId, text, options);
      return { messageId: res.message_id };
    },
  };
}

function makeFakeBridge() {
  const calls = [];
  const sessions = new Map();
  const snapshots = new Map();
  let seqCounter = 1;

  const bridge = {
    calls,
    snapshots,
    onProjection: () => {},
    onInteraction: () => {},
    async subscribeSession(sessionId) {
      calls.push({ op: "subscribe", sessionId });
      return { subscriptionId: `sub-${sessionId}` };
    },
    async createSession(opts = {}) {
      const id = `sess_${seqCounter++}`;
      sessions.set(id, { id, title: opts.title || "新会话" });
      snapshots.set(
        id,
        shared.createEmptySnapshot({ sessionId: id, title: opts.title || "新会话" })
      );
      calls.push({ op: "createSession", opts, sessionId: id });
      return { ack: { status: "accepted", sessionId: id }, sessionId: id };
    },
    async listSessions() {
      calls.push({ op: "listSessions" });
      return Array.from(sessions.values());
    },
    async sendText(sessionId, text, opts = {}) {
      calls.push({ op: "sendText", sessionId, text, opts });
      return { status: "accepted", sessionId };
    },
    async stop(sessionId) {
      calls.push({ op: "stop", sessionId });
      return { status: "accepted", sessionId };
    },
    async switchMode(sessionId, mode) {
      const norm = shared.normalizeMode(mode);
      calls.push({ op: "switchMode", sessionId, mode: norm });
      const snap = snapshots.get(sessionId);
      if (snap) snap.mode = norm;
      return { status: "accepted", sessionId };
    },
    async setGoal(sessionId, goal) {
      calls.push({ op: "setGoal", sessionId, goal });
      const snap = snapshots.get(sessionId);
      if (snap) {
        snap.goal = goal && typeof goal === "object" ? { ...(snap.goal || {}), ...goal } : goal;
      }
      return { status: "accepted", sessionId };
    },
    async resolveInteraction(sessionId, payload) {
      calls.push({ op: "resolveInteraction", sessionId, payload });
      return { status: "accepted", sessionId };
    },
    async pollSnapshot(sessionId) {
      calls.push({ op: "pollSnapshot", sessionId });
      return snapshots.get(sessionId) || null;
    },
    getCachedSnapshot(sessionId) {
      return snapshots.get(sessionId) || null;
    },
    findSessionByInteractionId(interactionId) {
      for (const [sid, snap] of snapshots.entries()) {
        if (
          Array.isArray(snap.pendingInteractions) &&
          snap.pendingInteractions.some((x) => x.id === interactionId)
        ) {
          return sid;
        }
      }
      return null;
    },
  };
  return bridge;
}

// ---------------------------------------------------------------------------
// 1. Auth: default-deny, pairing code expiry/attempts/timingSafeEqual, 0600
// ---------------------------------------------------------------------------

test("ChannelAuthStore enforces default-deny, allowlists, single-use pairing, expiry, attempts limit, and 0600 persistence", () => {
  const dir = makeTempDir();
  let nowMs = 1_700_000_000_000;
  try {
    const store = new ChannelAuthStore({
      configDir: dir,
      allowedUsers: ["telegram:admin1"],
      allowedChats: ["feishu:oc_trusted"],
      pairingTtlMs: 10_000,
      pairingMaxAttempts: 3,
      now: () => nowMs,
    });

    // Stranger denied by default.
    assert.equal(store.isAuthorized({ channel: "telegram", userId: "stranger", chatId: "c1" }), false);
    // Allowlisted user and chat permitted.
    assert.equal(store.isAuthorized({ channel: "telegram", userId: "admin1", chatId: "any" }), true);
    assert.equal(store.isAuthorized({ channel: "feishu", userId: "anyone", chatId: "oc_trusted" }), true);
    assert.equal(store.isAuthorized({ channel: "wechat", userId: "admin1", chatId: "any" }), false);

    // Random code format check.
    const rawCode = generatePairingCode();
    assert.equal(rawCode.length, 8);

    // Expired pairing code rejected.
    const expired = store.generatePairingCode({ ttlMs: 5_000 });
    nowMs += 6_000;
    const expRes = store.pair({ code: expired.code, channel: "telegram", userId: "u1", chatId: "c1" });
    assert.equal(expRes.ok, false);
    assert.equal(expRes.reason, "expired");

    // Wrong guesses exhaust maxAttempts (3) and invalidate the code.
    const limited = store.generatePairingCode({ ttlMs: 60_000, maxAttempts: 3 });
    assert.equal(store.pair({ code: "BAD00001", channel: "telegram", userId: "u2", chatId: "c2" }).reason, "invalid_code");
    assert.equal(store.pair({ code: "BAD00002", channel: "telegram", userId: "u2", chatId: "c2" }).reason, "invalid_code");
    assert.equal(store.pair({ code: "BAD00003", channel: "telegram", userId: "u2", chatId: "c2" }).reason, "max_attempts_exceeded");
    // Even the real code now fails.
    assert.equal(store.pair({ code: limited.code, channel: "telegram", userId: "u2", chatId: "c2" }).ok, false);

    // Channel-scoped pairing code rejects wrong channel.
    const tgOnly = store.generatePairingCode({ channel: "telegram", ttlMs: 60_000 });
    const chMismatch = store.pair({ code: tgOnly.code, channel: "feishu", userId: "u3", chatId: "c3" });
    assert.equal(chMismatch.ok, false);
    assert.equal(chMismatch.reason, "channel_mismatch");

    // Case-insensitive valid pairing binds exact (channel, userId, chatId) and is single-use.
    const okRes = store.pair({
      code: tgOnly.code.toLowerCase(),
      channel: "telegram",
      userId: "u3",
      chatId: "chat_a",
    });
    assert.equal(okRes.ok, true);
    assert.equal(store.isAuthorized({ channel: "telegram", userId: "u3", chatId: "chat_a" }), true);
    // Same user in a DIFFERENT chat must remain unauthorized.
    assert.equal(store.isAuthorized({ channel: "telegram", userId: "u3", chatId: "chat_b" }), false);
    // Reuse rejected.
    assert.equal(store.pair({ code: tgOnly.code, channel: "telegram", userId: "u4", chatId: "chat_x" }).ok, false);

    // Active session mapping persisted with 0600 permissions.
    store.setActiveSession("telegram", "chat_a", "sess_99");
    const bindingsPath = path.join(dir, BINDINGS_FILENAME);
    assert.equal(fs.existsSync(bindingsPath), true);
    if (process.platform !== "win32") {
      const mode = fs.statSync(bindingsPath).mode & 0o777;
      assert.equal(mode, 0o600, `Expected 0600 permissions, got ${mode.toString(8)}`);
    }

    // Raw pairing codes never written to disk.
    const rawDisk = fs.readFileSync(bindingsPath, "utf8");
    assert.equal(rawDisk.includes(tgOnly.code), false);

    // Reloading into a fresh store preserves bindings and session mappings.
    const reloaded = new ChannelAuthStore({ configDir: dir });
    assert.equal(reloaded.isAuthorized({ channel: "telegram", userId: "u3", chatId: "chat_a" }), true);
    assert.equal(reloaded.getActiveSession("telegram", "chat_a"), "sess_99");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 2. ChannelHub: stranger block, /pair, dedup, all commands, plain-text queue
// ---------------------------------------------------------------------------

test("ChannelHub enforces stranger refusal, /pair binding, LRU msgId dedup, full command routing, and plain-text queueing", async () => {
  const dir = makeTempDir();
  try {
    const authStore = new ChannelAuthStore({ configDir: dir });
    const bridge = makeFakeBridge();
    const tg = makeFakeAdapter("telegram");
    const hub = new ChannelHub({ authStore, bridge, adapters: { telegram: tg }, throttleMs: 0 });

    // Stranger blocked before any bridge calls occur.
    const denied = await hub.handleInbound({
      channel: "telegram",
      msgId: "m0",
      userId: "u1",
      chatId: "c1",
      text: "/new secret",
    });
    assert.equal(denied.ok, false);
    assert.equal(denied.authorized, false);
    assert.equal(bridge.calls.length, 0);

    // /pair with wrong code rejected.
    const pairCode = authStore.generatePairingCode({ maxAttempts: 4 });
    const badPair = await hub.handleInbound({
      channel: "telegram",
      msgId: "m1",
      userId: "u1",
      chatId: "c1",
      text: "/pair WRONG999",
    });
    assert.equal(badPair.ok, false);

    // /pair with valid code succeeds.
    const goodPair = await hub.handleInbound({
      channel: "telegram",
      msgId: "m2",
      userId: "u1",
      chatId: "c1",
      text: `/pair ${pairCode.code}`,
    });
    assert.equal(goodPair.ok, true);
    assert.equal(goodPair.authorized, true);

    // Webhook retry with same msgId is deduplicated.
    const dup = await hub.handleInbound({
      channel: "telegram",
      msgId: "m2",
      userId: "u1",
      chatId: "c1",
      text: `/pair ${pairCode.code}`,
    });
    assert.equal(dup.deduped, true);

    // /help
    const helpRes = await hub.handleInbound({ channel: "telegram", msgId: "m3", userId: "u1", chatId: "c1", text: "/help" });
    assert.equal(helpRes.ok, true);
    assert.match(helpRes.reply, /\/approve/);

    // /new
    const newRes = await hub.handleInbound({ channel: "telegram", msgId: "m4", userId: "u1", chatId: "c1", text: "/new DemoTask" });
    assert.equal(newRes.ok, true);
    assert.equal(newRes.sessionId, "sess_1");

    // Duplicate /new with same msgId does NOT create a second session.
    const dupNew = await hub.handleInbound({ channel: "telegram", msgId: "m4", userId: "u1", chatId: "c1", text: "/new DemoTask" });
    assert.equal(dupNew.deduped, true);
    assert.equal(bridge.calls.filter((c) => c.op === "createSession").length, 1);

    // Create second session and test /sessions + /switch.
    const newRes2 = await hub.handleInbound({ channel: "telegram", msgId: "m5", userId: "u1", chatId: "c1", text: "/new Second" });
    assert.equal(newRes2.sessionId, "sess_2");
    const sessList = await hub.handleInbound({ channel: "telegram", msgId: "m6", userId: "u1", chatId: "c1", text: "/sessions" });
    assert.match(sessList.reply, /sess_1/);
    assert.match(sessList.reply, /\* sess_2/);
    const sw = await hub.handleInbound({ channel: "telegram", msgId: "m7", userId: "u1", chatId: "c1", text: "/switch sess_1" });
    assert.equal(sw.ok, true);
    assert.equal(authStore.getActiveSession("telegram", "c1"), "sess_1");

    // /mode valid, legacy yolo -> full, and invalid.
    assert.equal((await hub.handleInbound({ channel: "telegram", msgId: "m8", userId: "u1", chatId: "c1", text: "/mode yolo" })).mode, "full");
    assert.equal((await hub.handleInbound({ channel: "telegram", msgId: "m9", userId: "u1", chatId: "c1", text: "/mode invalid" })).ok, false);

    // /goal set, pause, resume, clear.
    await hub.handleInbound({ channel: "telegram", msgId: "m10", userId: "u1", chatId: "c1", text: "/goal ship phase 3" });
    await hub.handleInbound({ channel: "telegram", msgId: "m11", userId: "u1", chatId: "c1", text: "/goal pause" });
    await hub.handleInbound({ channel: "telegram", msgId: "m12", userId: "u1", chatId: "c1", text: "/goal resume" });
    await hub.handleInbound({ channel: "telegram", msgId: "m13", userId: "u1", chatId: "c1", text: "/goal clear" });
    const goalCalls = bridge.calls.filter((c) => c.op === "setGoal");
    assert.equal(goalCalls.length, 4);
    assert.deepEqual(goalCalls[0].goal, { text: "ship phase 3", active: true, status: "active" });
    assert.deepEqual(goalCalls[1].goal, { active: false, status: "paused" });
    assert.deepEqual(goalCalls[2].goal, { active: true, status: "active" });
    assert.equal(goalCalls[3].goal, null);

    // Seed pending plan + question interactions and test /approve + /answer.
    const snap1 = bridge.snapshots.get("sess_1");
    snap1.pendingInteractions = [
      { id: "int_plan", kind: "plan", summary: "Refactor bridge" },
      { id: "int_q", kind: "question", question: "Pick target?" },
    ];
    await hub.handleInbound({ channel: "telegram", msgId: "m14", userId: "u1", chatId: "c1", text: "/approve int_plan yes" });
    await hub.handleInbound({ channel: "telegram", msgId: "m15", userId: "u1", chatId: "c1", text: "/answer int_q option A" });
    const resolveCalls = bridge.calls.filter((c) => c.op === "resolveInteraction");
    assert.deepEqual(resolveCalls[0].payload, { interactionId: "int_plan", kind: "plan", allow: true });
    assert.deepEqual(resolveCalls[1].payload, {
      interactionId: "int_q",
      kind: "question",
      answer: "option A",
      answers: ["option A"],
    });

    // /status, /stop, and plain text queueing while running.
    snap1.phase = "running";
    snap1.liveText = "Working...";
    const statusRes = await hub.handleInbound({ channel: "telegram", msgId: "m16", userId: "u1", chatId: "c1", text: "/status" });
    assert.match(statusRes.reply, /运行中/);
    const queued = await hub.handleInbound({ channel: "telegram", msgId: "m17", userId: "u1", chatId: "c1", text: "also check docs" });
    assert.equal(queued.queued, true);
    assert.match(queued.reply, /队列/);
    await hub.handleInbound({ channel: "telegram", msgId: "m18", userId: "u1", chatId: "c1", text: "/stop" });
    assert.equal(bridge.calls.some((c) => c.op === "stop" && c.sessionId === "sess_1"), true);

    // Unknown slash command is rejected rather than forwarded as LLM prompt.
    const unk = await hub.handleInbound({ channel: "telegram", msgId: "m19", userId: "u1", chatId: "c1", text: "/nonexistent" });
    assert.equal(unk.ok, false);
    assert.equal(bridge.calls.filter((c) => c.op === "sendText").length, 1);

    // Interaction push sends immediately with buttons.
    await hub.handleInteraction("sess_1", { id: "perm_42", kind: "permission", command: "npm test" });
    const lastSent = tg.sent[tg.sent.length - 1];
    assert.match(lastSent.text, /\/approve perm_42 yes/);
    assert.equal(lastSent.options.buttons.length, 2);
    assert.equal(lastSent.options.buttons[0].callbackData, "approve:perm_42:yes");

    hub.dispose();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("MessageDeduper respects LRU capacity and TTL expiry", () => {
  let nowMs = 1000;
  const deduper = new MessageDeduper({ maxSize: 2, ttlMs: 500, now: () => nowMs });
  assert.equal(deduper.seenOrRecord("a"), false);
  assert.equal(deduper.seenOrRecord("b"), false);
  assert.equal(deduper.seenOrRecord("a"), true); // refreshes "a"
  assert.equal(deduper.seenOrRecord("c"), false); // evicts "b"
  assert.equal(deduper.seenOrRecord("b"), false); // "b" was evicted
  nowMs += 600;
  assert.equal(deduper.seenOrRecord("c"), false); // expired
});

// ---------------------------------------------------------------------------
// 3. Formatter: splitMessage, projection card, throttler
// ---------------------------------------------------------------------------

test("splitMessage splits safely by paragraphs/lines/chars without breaking surrogate pairs", () => {
  assert.equal(CHANNEL_MAX_LENGTHS.telegram, 4096);
  assert.equal(CHANNEL_MAX_LENGTHS.feishu, 3000);
  assert.equal(CHANNEL_MAX_LENGTHS.wechat, 3000);

  const text = `${"A".repeat(25)}\n\n${"B".repeat(25)}\n${"C".repeat(25)}`;
  const chunks = splitMessage(text, 35);
  assert.ok(chunks.length >= 3);
  for (const c of chunks) {
    assert.ok(c.length <= 35);
  }
  assert.equal(chunks.join("\n").replace(/\n+/g, ""), text.replace(/\n+/g, ""));

  // Surrogate pair (emoji) must not be cut in half.
  const emojis = "🚀".repeat(20); // each is 2 UTF-16 code units
  const emojiChunks = splitMessage(emojis, 7);
  for (const chunk of emojiChunks) {
    assert.ok(chunk.length <= 7);
    assert.equal(chunk.length % 2, 0, "Surrogate pair split detected");
  }
});

test("ProjectionThrottler coalesces rapid streaming deltas and flushes immediately on terminal phases", async () => {
  const emitted = [];
  const throttler = new ProjectionThrottler({
    throttleMs: 60,
    onFlush: (key, snap) => emitted.push({ key, phase: snap.phase, liveText: snap.liveText }),
  });

  // First running update emits immediately (leading edge).
  throttler.push("s1", { phase: "running", liveText: "1" });
  // Rapid updates coalesce to the latest ("4").
  throttler.push("s1", { phase: "running", liveText: "2" });
  throttler.push("s1", { phase: "running", liveText: "3" });
  throttler.push("s1", { phase: "running", liveText: "4" });
  assert.equal(emitted.length, 1);

  await new Promise((r) => setTimeout(r, 90));
  assert.equal(emitted.length, 2);
  assert.equal(emitted[1].liveText, "4");

  // waiting_interaction / idle flush immediately without waiting for throttle window.
  throttler.push("s1", { phase: "running", liveText: "5" });
  throttler.push("s1", { phase: "waiting_interaction", liveText: "5" });
  assert.equal(emitted[emitted.length - 1].phase, "waiting_interaction");

  throttler.dispose();

  const card = formatProjectionCard({
    sessionId: "sess_abcdef",
    title: "Refactor",
    phase: "error",
    mode: "auto",
    goal: { text: "Finish tests", status: "active", currentRound: 2, maxRounds: 5 },
    items: [{ role: "assistant", text: "Done part 1" }],
    pendingInteractions: [{ id: "p1", kind: "permission", command: "rm -f tmp" }],
    lastError: "boom",
  });
  assert.match(card, /\[错误\] Refactor/);
  assert.match(card, /目标\(active \[2\/5\]\)/);
  assert.match(card, /\/approve p1 yes\|no/);
  assert.match(card, /boom/);

  const ic = formatInteractionCard({ id: "p2", kind: "question", question: "Continue?" }, { sessionId: "sess_1" });
  assert.match(ic.text, /\/answer p2/);
  assert.equal(ic.buttons.length, 0);
});

// ---------------------------------------------------------------------------
// 4. TelegramAdapter: secret token timingSafeEqual, callback_query, edit throttling
// ---------------------------------------------------------------------------

test("TelegramAdapter verifies webhook secret, parses callback_query, and edits streaming cards", async () => {
  const apiCalls = [];
  const fetchImpl = async (url, init) => {
    const method = url.split("/").pop();
    const body = JSON.parse(init.body);
    apiCalls.push({ method, body });
    if (method === "sendMessage") {
      return makeMockResponse({ ok: true, result: { message_id: 77 } });
    }
    if (method === "editMessageText") {
      return makeMockResponse({ ok: true, result: { message_id: body.message_id } });
    }
    if (method === "answerCallbackQuery") {
      return makeMockResponse({ ok: true, result: true });
    }
    if (method === "getUpdates") {
      return makeMockResponse({
        ok: true,
        result: [{ update_id: 50, message: { message_id: 1, chat: { id: 99 }, from: { id: 88 }, text: "hi" } }],
      });
    }
    return makeMockResponse({ ok: false, description: "unknown" }, { status: 400 });
  };

  // Fail-closed when secretToken is omitted.
  const noSecret = new TelegramAdapter({ botToken: "tok", fetchImpl });
  assert.equal((await noSecret.handleWebhook({ headers: {}, body: {} })).status, 401);

  const received = [];
  const tg = new TelegramAdapter({
    botToken: "tok",
    secretToken: "my-tg-secret",
    fetchImpl,
    onMessage: (msg) => {
      received.push(msg);
      return { ok: true };
    },
  });

  // Wrong / missing secret rejected.
  assert.equal((await tg.handleWebhook({ headers: {}, body: {} })).status, 401);
  assert.equal(
    (await tg.handleWebhook({ headers: { "X-Telegram-Bot-Api-Secret-Token": "wrong" }, body: {} })).status,
    401
  );

  // Valid secret + callback_query including colon in interactionId.
  assert.deepEqual(parseCallbackData("approve:int:99:yes"), { interactionId: "int:99", allow: true });
  assert.deepEqual(parseCallbackData("approve:int_1:no"), { interactionId: "int_1", allow: false });
  assert.equal(parseCallbackData("other:int_1:yes"), null);

  const cbRes = await tg.handleWebhook({
    headers: { "x-telegram-bot-api-secret-token": "my-tg-secret" },
    body: {
      update_id: 10,
      callback_query: {
        id: "cq_1",
        from: { id: 42 },
        message: { chat: { id: 100 } },
        data: "approve:perm:7:yes",
      },
    },
  });
  assert.equal(cbRes.status, 200);
  assert.deepEqual(received[0].interactionAction, { interactionId: "perm:7", allow: true });

  // Streaming sendOrEditCard: first sends, second edits same messageId.
  const st1 = await tg.sendOrEditCard(100, "Step 1", {});
  assert.equal(st1.messageId, 77);
  const st2 = await tg.sendOrEditCard(100, "Step 2", st1);
  assert.equal(st2.messageId, 77);
  assert.equal(apiCalls.filter((c) => c.method === "sendMessage").length, 1);
  assert.equal(apiCalls.filter((c) => c.method === "editMessageText").length, 1);

  // Polling advances offset.
  await tg.pollOnce();
  assert.equal(received[1].text, "hi");
  assert.equal(received[1].msgId, "upd:50");
  await tg.pollOnce();
  const updateCalls = apiCalls.filter((c) => c.method === "getUpdates");
  assert.equal(updateCalls[1].body.offset, 51);
});

// ---------------------------------------------------------------------------
// 5. FeishuAdapter: url_verification, SHA-256 signature, tenant_access_token cache
// ---------------------------------------------------------------------------

test("FeishuAdapter handles url_verification, SHA-256 signature + replay check, and caches tenant_access_token", async () => {
  let nowMs = 1_700_000_000_000;
  let tokenFetches = 0;
  let sentCount = 0;
  let expiredOnce = false;

  const fetchImpl = async (url, init) => {
    if (url.endsWith("/tenant_access_token/internal")) {
      tokenFetches += 1;
      return makeMockResponse({ code: 0, tenant_access_token: `t-${tokenFetches}`, expire: 3600 });
    }
    if (url.includes("/open-apis/im/v1/messages")) {
      sentCount += 1;
      if (sentCount === 3 && !expiredOnce) {
        expiredOnce = true;
        return makeMockResponse({ code: 99991663, msg: "token expired" }, { status: 401 });
      }
      const auth = init.headers.Authorization;
      assert.ok(auth.startsWith("Bearer t-"));
      return makeMockResponse({ code: 0, data: { message_id: `om_${sentCount}` } });
    }
    return makeMockResponse({ code: 1 }, { status: 404 });
  };

  const feishu = new FeishuAdapter({
    appId: "cli_app",
    appSecret: "sec_app",
    encryptKey: "enc_key_123",
    fetchImpl,
    now: () => nowMs,
  });

  const challengeBody = JSON.stringify({ type: "url_verification", challenge: "chal_xyz" });
  const ts = String(Math.floor(nowMs / 1000));
  const nonce = "n123";
  const goodSig = feishu.computeSignature(ts, nonce, challengeBody);

  // Bad signature rejected.
  const bad = await feishu.handleWebhook({
    headers: {
      "X-Lark-Request-Timestamp": ts,
      "X-Lark-Request-Nonce": nonce,
      "X-Lark-Signature": "deadbeef",
    },
    rawBody: challengeBody,
  });
  assert.equal(bad.status, 401);

  // Expired timestamp rejected even with valid signature.
  const oldTs = String(Math.floor((nowMs - 10 * 60 * 1000) / 1000));
  const oldSig = feishu.computeSignature(oldTs, nonce, challengeBody);
  const stale = await feishu.handleWebhook({
    headers: {
      "X-Lark-Request-Timestamp": oldTs,
      "X-Lark-Request-Nonce": nonce,
      "X-Lark-Signature": oldSig,
    },
    rawBody: challengeBody,
  });
  assert.equal(stale.status, 401);

  // Valid challenge accepted.
  const chal = await feishu.handleWebhook({
    headers: {
      "X-Lark-Request-Timestamp": ts,
      "X-Lark-Request-Nonce": nonce,
      "X-Lark-Signature": goodSig,
    },
    rawBody: challengeBody,
  });
  assert.equal(chal.status, 200);
  assert.deepEqual(chal.response, { challenge: "chal_xyz" });

  // Event message parsing strips @_user_1 mention.
  const evRaw = JSON.stringify({
    header: { event_id: "ev_1", event_type: "im.message.receive_v1" },
    event: {
      sender: { sender_id: { open_id: "ou_1" } },
      message: { message_id: "om_in_1", chat_id: "oc_1", content: JSON.stringify({ text: "@_user_1 /status" }) },
    },
  });
  const evSig = feishu.computeSignature(ts, nonce, evRaw);
  const evRes = await feishu.handleWebhook({
    headers: {
      "X-Lark-Request-Timestamp": ts,
      "X-Lark-Request-Nonce": nonce,
      "X-Lark-Signature": evSig,
    },
    rawBody: evRaw,
  });
  assert.equal(evRes.status, 200);
  assert.equal(evRes.message.text, "/status");
  assert.equal(evRes.message.userId, "ou_1");

  // Token is cached across concurrent and sequential sends, and refreshed on 401.
  await Promise.all([feishu.sendMessage("oc_1", "a"), feishu.sendMessage("oc_1", "b")]);
  assert.equal(tokenFetches, 1);
  await feishu.sendMessage("oc_1", "c"); // triggers 401 refresh once
  assert.equal(tokenFetches, 2);
});

// ---------------------------------------------------------------------------
// 6. WeChatWebhookAdapter: HMAC-SHA256 + 5min replay window
// ---------------------------------------------------------------------------

test("WeChatWebhookAdapter verifies HMAC-SHA256 signature and enforces 5-minute replay window", async () => {
  let nowMs = 1_700_000_000_000;
  const sentRequests = [];
  const adapter = new WeChatWebhookAdapter({
    signingSecret: "wecom_secret_xyz",
    sendUrl: "https://example.test/wecom/send",
    now: () => nowMs,
    fetchImpl: async (url, init) => {
      sentRequests.push({ url, headers: init.headers, body: JSON.parse(init.body) });
      return makeMockResponse({ errcode: 0 });
    },
  });

  const rawBody = JSON.stringify({
    msgid: "wc_1",
    from: { userid: "alice" },
    chatid: "room_1",
    text: { content: "hello agent" },
  });
  const { timestamp, signature } = adapter.signPayload(rawBody);

  // Valid HMAC accepted (with sha256= prefix).
  const ok = await adapter.handleWebhook({
    headers: {
      "X-OpenZCode-Timestamp": timestamp,
      "X-OpenZCode-Signature": `sha256=${signature}`,
    },
    rawBody,
  });
  assert.equal(ok.status, 200);
  assert.equal(ok.message.userId, "alice");
  assert.equal(ok.message.chatId, "room_1");
  assert.equal(ok.message.text, "hello agent");

  // Tampered body rejected.
  const tampered = await adapter.handleWebhook({
    headers: {
      "X-OpenZCode-Timestamp": timestamp,
      "X-OpenZCode-Signature": signature,
    },
    rawBody: rawBody.replace("hello", "pwned"),
  });
  assert.equal(tampered.status, 401);
  assert.equal(tampered.error, "invalid_signature");

  // Replay beyond 5 minutes rejected.
  nowMs += 6 * 60 * 1000;
  const expired = await adapter.handleWebhook({
    headers: {
      "X-OpenZCode-Timestamp": timestamp,
      "X-OpenZCode-Signature": signature,
    },
    rawBody,
  });
  assert.equal(expired.status, 401);
  assert.equal(expired.error, "timestamp_expired");

  // Outbound sendUrl POST is signed with HMAC-SHA256.
  await adapter.sendMessage("room_1", "reply text");
  assert.equal(sentRequests.length, 1);
  assert.ok(sentRequests[0].headers["x-openzcode-signature"].startsWith("sha256="));
});

// ---------------------------------------------------------------------------
// 7. ServerChannelBridge end-to-end mock server (WS + gap resync + HTTP fallback)
// ---------------------------------------------------------------------------

test("ServerChannelBridge connects over real WS with web-remote-replayable, handles applyProjectionFrame gap resync, reconnects, and falls back to HTTP", async () => {
  const expectedToken = "bridge-tok-123";
  const subscribeCalls = [];
  const httpCalls = [];
  let wsConnections = 0;
  let activeConn = null;
  let snapshotSeq = 0;

  const mockServer = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
    httpCalls.push({ path: req.url, auth: req.headers.authorization, body });
    if (req.headers.authorization !== `Bearer ${expectedToken}`) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: { code: "UNAUTHORIZED", message: "bad token" } }));
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    if (body.method === "session/list") {
      res.end(JSON.stringify({ ok: true, result: [{ id: "sess_http", title: "HTTP" }] }));
      return;
    }
    res.end(JSON.stringify({ ok: true, result: { status: "accepted", sessionId: "sess_ws" } }));
  });

  mockServer.on("upgrade", (req, socket, head) => {
    const parsed = new URL(req.url, "http://127.0.0.1");
    if (parsed.searchParams.get("token") !== expectedToken) {
      serverWs.sendHttpUpgradeError(socket, 401, "Unauthorized", { ok: false });
      return;
    }
    // Perform RFC 6455 handshake with the standard GUID (packages/server/src/websocket.js:5
    // currently has a typo in WS_GUID; reported to @remote-p3).
    const wsKey = String(req.headers["sec-websocket-key"] || "").trim();
    const accept = crypto
      .createHash("sha1")
      .update(wsKey + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11", "utf8")
      .digest("base64");
    socket.write(
      [
        "HTTP/1.1 101 Switching Protocols",
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Accept: ${accept}`,
        "",
        "",
      ].join("\r\n")
    );
    const conn = new serverWs.WebSocketConnection(socket, { initialBuffer: head });
    wsConnections += 1;
    activeConn = conn;

    conn.onMessage((raw) => {
      const msg = JSON.parse(raw);
      if (msg.method === "v2/subscribe") {
        subscribeCalls.push(msg.params);
        conn.sendJson({ jsonrpc: "2.0", id: msg.id, result: { subscriptionId: `sub-${subscribeCalls.length}` } });
        // Emit snapshot frame synchronously after subscribe ack.
        const snap = shared.createEmptySnapshot({ sessionId: "sess_ws", title: "WS Demo" });
        snap.liveText = `snap-${snapshotSeq}`;
        conn.sendJson({
          jsonrpc: "2.0",
          method: "v2/projection",
          params: shared.createSnapshotFrame({
            topic: msg.params.topic,
            logEpoch: 1,
            seq: snapshotSeq,
            revision: snapshotSeq,
            snapshot: snap,
          }),
        });
        return;
      }
      if (msg.method === "v2/command") {
        conn.sendJson({ jsonrpc: "2.0", id: msg.id, result: { status: "accepted", sessionId: msg.params.sessionId || "sess_ws" } });
        return;
      }
      conn.sendJson({ jsonrpc: "2.0", id: msg.id, result: { ok: true } });
    });
  });

  await new Promise((resolve) => mockServer.listen(0, "127.0.0.1", resolve));
  const { port } = mockServer.address();
  const serverUrl = `http://127.0.0.1:${port}`;

  const projections = [];
  const interactions = [];
  const bridge = new ServerChannelBridge({
    serverUrl,
    token: expectedToken,
    reconnectBaseMs: 50,
    reconnectMaxMs: 100,
    jitter: false,
    onProjection: (sid, snap) => projections.push({ sid, seq: snap.seq, liveText: snap.liveText, phase: snap.phase }),
    onInteraction: (sid, inter) => interactions.push({ sid, id: inter.id }),
  });

  try {
    await bridge.connect();
    assert.equal(bridge.transportMode, "ws");
    assert.equal(wsConnections, 1);

    await bridge.subscribeSession("sess_ws");
    assert.equal(subscribeCalls[0].profile, SUBSCRIBE_PROFILE);
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(projections[0].seq, 0);

    // Push sequential delta (0 -> 1) including a new pending interaction.
    activeConn.sendJson({
      jsonrpc: "2.0",
      method: "v2/projection",
      params: shared.createDeltaFrame({
        topic: shared.TOPICS.conversationTopic("sess_ws"),
        logEpoch: 1,
        fromSeq: 0,
        toSeq: 1,
        revision: 1,
        ops: [
          { op: "live_text_reset", text: "delta-1" },
          { op: "interaction_upsert", interaction: { id: "ix_1", kind: "permission", command: "ls" } },
        ],
      }),
    });
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(projections[projections.length - 1].liveText, "delta-1");
    assert.deepEqual(interactions, [{ sid: "sess_ws", id: "ix_1" }]);

    // Push a gapped delta (fromSeq 5 when current seq is 1) -> must trigger resync subscribe without baseSeq.
    snapshotSeq = 10;
    activeConn.sendJson({
      jsonrpc: "2.0",
      method: "v2/projection",
      params: shared.createDeltaFrame({
        topic: shared.TOPICS.conversationTopic("sess_ws"),
        logEpoch: 1,
        fromSeq: 5,
        toSeq: 6,
        revision: 6,
        ops: [{ op: "live_text_reset", text: "gap" }],
      }),
    });
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(subscribeCalls.length, 2);
    assert.equal(subscribeCalls[1].profile, "web-remote-replayable");
    assert.equal(subscribeCalls[1].baseSeq, undefined);
    assert.equal(projections[projections.length - 1].seq, 10);

    // Drop WS and verify reconnect + automatic resubscribe with baseSeq=10.
    activeConn.close(1012, "restart");
    await new Promise((r) => setTimeout(r, 200));
    assert.ok(wsConnections >= 2, "Expected WS reconnect");
    assert.ok(subscribeCalls.length >= 3, "Expected resubscribe after reconnect");
    assert.equal(subscribeCalls[2].baseSeq, 10);
    assert.equal(subscribeCalls[2].baseLogEpoch, 1);

    // Verify HTTP fallback mode with Bearer auth.
    const httpBridge = new ServerChannelBridge({
      serverUrl,
      token: expectedToken,
      useWebSocket: false,
    });
    const list = await httpBridge.listSessions();
    assert.deepEqual(list, [{ id: "sess_http", title: "HTTP" }]);
    assert.equal(httpCalls[0].auth, `Bearer ${expectedToken}`);
    httpBridge.close();
  } finally {
    bridge.close();
    await new Promise((resolve) => mockServer.close(resolve));
  }
});

// ---------------------------------------------------------------------------
// 8. CLI --help, parseArgs, and webhook server 1 MiB body limit
// ---------------------------------------------------------------------------

test("CLI supports --help and webhook server routes all channels while rejecting >1 MiB bodies with 413", async () => {
  const logs = [];
  const helpRes = await startChannelsFromArgs(["--help"], {
    log: (line) => logs.push(line),
    registerSignals: false,
  });
  assert.equal(helpRes.help, true);
  assert.match(logs.join("\n"), /--webhook-port/);

  const parsed = parseArgs(["--server", "http://localhost:3999", "--token", "t", "--config", "/tmp/c", "--webhook-port", "4000", "--no-ws"]);
  assert.equal(parsed.server, "http://localhost:3999");
  assert.equal(parsed.webhookPort, 4000);
  assert.equal(parsed.useWebSocket, false);

  const tg = new TelegramAdapter({ botToken: "bot", secretToken: "tg-sec" });
  const feishu = new FeishuAdapter({ appId: "a", appSecret: "s", encryptKey: "k" });
  const wechat = new WeChatWebhookAdapter({ signingSecret: "wsec" });

  const srv = createWebhookServer({ adapters: { telegram: tg, feishu, wechat } });
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const { port } = srv.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    const health = await fetch(`${base}/health`);
    assert.equal(health.status, 200);

    // Telegram unauthorized -> 401.
    const tgBad = await fetch(`${base}/webhook/telegram`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    assert.equal(tgBad.status, 401);

    // Feishu challenge with valid signature -> 200.
    const ts = String(Math.floor(Date.now() / 1000));
    const feishuBody = JSON.stringify({ type: "url_verification", challenge: "ok_c" });
    const feishuRes = await fetch(`${base}/webhook/feishu`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Lark-Request-Timestamp": ts,
        "X-Lark-Request-Nonce": "abc",
        "X-Lark-Signature": feishu.computeSignature(ts, "abc", feishuBody),
      },
      body: feishuBody,
    });
    assert.equal(feishuRes.status, 200);
    assert.deepEqual(await feishuRes.json(), { challenge: "ok_c" });

    // Oversized body (> 1 MiB) -> 413 payload_too_large.
    const huge = "x".repeat(1024 * 1024 + 128);
    const bigRes = await fetch(`${base}/webhook/wechat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: huge,
    });
    assert.equal(bigRes.status, 413);
  } finally {
    await new Promise((resolve) => {
      srv.close(resolve);
      if (typeof srv.closeAllConnections === "function") srv.closeAllConnections();
    });
  }
});
