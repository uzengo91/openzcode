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

// ---------------------------------------------------------------------------
// 9. P2: Cross-session & stale interactionId local rejection (zero bridge calls)
// ---------------------------------------------------------------------------

test("ChannelHub blocks cross-session and stale /approve, /answer, and callback actions locally with zero bridge calls", async () => {
  const dir = makeTempDir();
  try {
    const authStore = new ChannelAuthStore({
      configDir: dir,
      allowedUsers: ["telegram:u1"],
    });
    const bridge = makeFakeBridge();
    const tg = makeFakeAdapter("telegram");
    const hub = new ChannelHub({ authStore, bridge, adapters: { telegram: tg }, throttleMs: 0 });

    const sessA = "sess_alpha_123456";
    const sessB = "sess_beta_987654";
    const origListSessions = bridge.listSessions.bind(bridge);
    bridge.listSessions = async () => [
      { id: sessA, title: "Alpha" },
      { id: sessB, title: "Beta" },
    ];
    bridge.snapshots.set(
      sessA,
      shared.createEmptySnapshot({ sessionId: sessA, title: "Alpha" })
    );
    bridge.snapshots.set(
      sessB,
      shared.createEmptySnapshot({ sessionId: sessB, title: "Beta" })
    );

    // Track interactions belonging to sessA via v2/projection even when chat is routed to sessB.
    authStore.setActiveSession("telegram", "c1", sessB);
    hub.handleProjection(sessA, {
      sessionId: sessA,
      phase: "waiting_interaction",
      pendingInteractions: [
        { id: "perm_cross", kind: "permission", command: "rm -rf /tmp/x" },
        { id: "q_cross", kind: "question", question: "Continue?" },
      ],
    });
    assert.equal(hub._interactionOwners.get("perm_cross"), sessA);
    assert.equal(hub._interactionOwners.get("q_cross"), sessA);

    // Wrap all bridge methods to count ANY call during rejected operations.
    let bridgeCallCount = 0;
    const origGetCached = bridge.getCachedSnapshot.bind(bridge);
    const origFindOwner = bridge.findSessionByInteractionId.bind(bridge);
    const origResolve = bridge.resolveInteraction.bind(bridge);
    bridge.getCachedSnapshot = (sid) => {
      bridgeCallCount += 1;
      return origGetCached(sid);
    };
    bridge.findSessionByInteractionId = (id) => {
      bridgeCallCount += 1;
      return origFindOwner(id);
    };
    bridge.resolveInteraction = async (sid, payload) => {
      bridgeCallCount += 1;
      return origResolve(sid, payload);
    };

    // 1. /approve perm_cross yes while on sessB -> rejected locally, 0 bridge calls.
    const approveYes = await hub.handleInbound({
      channel: "telegram",
      msgId: "x1",
      userId: "u1",
      chatId: "c1",
      text: "/approve perm_cross yes",
    });
    assert.equal(approveYes.ok, false);
    assert.equal(approveYes.error, "cross_session_interaction");
    assert.equal(approveYes.ownerSessionId, sessA);
    assert.ok(approveYes.reply.includes(sessA.slice(0, 8)));
    assert.match(approveYes.reply, /\/switch/);
    assert.equal(bridgeCallCount, 0);

    // 2. /approve perm_cross no -> rejected locally, 0 bridge calls.
    const approveNo = await hub.handleInbound({
      channel: "telegram",
      msgId: "x2",
      userId: "u1",
      chatId: "c1",
      text: "/approve perm_cross no",
    });
    assert.equal(approveNo.ok, false);
    assert.equal(approveNo.error, "cross_session_interaction");
    assert.equal(bridgeCallCount, 0);

    // 3. /answer q_cross hello -> rejected locally, 0 bridge calls.
    const answerRes = await hub.handleInbound({
      channel: "telegram",
      msgId: "x3",
      userId: "u1",
      chatId: "c1",
      text: "/answer q_cross hello",
    });
    assert.equal(answerRes.ok, false);
    assert.equal(answerRes.error, "cross_session_interaction");
    assert.equal(answerRes.ownerSessionId, sessA);
    assert.ok(answerRes.reply.includes(sessA.slice(0, 8)));
    assert.match(answerRes.reply, /\/switch/);
    assert.equal(bridgeCallCount, 0);

    // 4. Button callback interactionAction -> rejected locally, 0 bridge calls.
    const btnRes = await hub.handleInbound({
      channel: "telegram",
      msgId: "x4",
      userId: "u1",
      chatId: "c1",
      interactionAction: { interactionId: "perm_cross", allow: true },
    });
    assert.equal(btnRes.ok, false);
    assert.equal(btnRes.error, "cross_session_interaction");
    assert.equal(btnRes.ownerSessionId, sessA);
    assert.ok(btnRes.reply.includes(sessA.slice(0, 8)));
    assert.match(btnRes.reply, /\/switch/);
    assert.equal(bridgeCallCount, 0);

    // 5. Explicit mismatched sessionId hint on button callback -> rejected locally, 0 bridge calls.
    const hintRes = await hub.handleInbound({
      channel: "telegram",
      msgId: "x5",
      userId: "u1",
      chatId: "c1",
      interactionAction: { interactionId: "perm_untracked", sessionId: sessA, allow: true },
    });
    assert.equal(hintRes.ok, false);
    assert.equal(hintRes.error, "cross_session_interaction");
    assert.equal(hintRes.ownerSessionId, sessA);
    assert.equal(bridgeCallCount, 0);

    // 6. handleInteraction also records ownership even when unrouted.
    await hub.handleInteraction(sessA, { id: "perm_direct", kind: "permission", command: "ls" });
    const directRes = await hub.handleInbound({
      channel: "telegram",
      msgId: "x6",
      userId: "u1",
      chatId: "c1",
      text: "/approve perm_direct yes",
    });
    assert.equal(directRes.ok, false);
    assert.equal(directRes.error, "cross_session_interaction");
    assert.equal(bridgeCallCount, 0);

    // 7. Cold-start fallback: unrecorded in _interactionOwners, present in another session's snapshot.
    origGetCached(sessA).pendingInteractions = [{ id: "int_cold_other", kind: "permission" }];
    const coldOther = await hub.handleInbound({
      channel: "telegram",
      msgId: "x7",
      userId: "u1",
      chatId: "c1",
      text: "/approve int_cold_other yes",
    });
    assert.equal(coldOther.ok, false);
    assert.equal(coldOther.error, "cross_session_interaction");
    assert.equal(coldOther.ownerSessionId, sessA);
    assert.equal(bridge.calls.filter((c) => c.op === "resolveInteraction").length, 0);

    // 8. Cold-start same-session fallback: present in active sessB snapshot -> forwards normally.
    origGetCached(sessB).pendingInteractions = [{ id: "int_cold_same", kind: "permission" }];
    const coldSame = await hub.handleInbound({
      channel: "telegram",
      msgId: "x8",
      userId: "u1",
      chatId: "c1",
      text: "/approve int_cold_same yes",
    });
    assert.equal(coldSame.ok, true);
    assert.equal(coldSame.sessionId, sessB);
    assert.equal(bridge.calls.filter((c) => c.op === "resolveInteraction").length, 1);

    // 9. Switching to sessA allows resolving perm_cross normally.
    await hub.handleInbound({ channel: "telegram", msgId: "x9", userId: "u1", chatId: "c1", text: `/switch ${sessA}` });
    const afterSwitch = await hub.handleInbound({
      channel: "telegram",
      msgId: "x10",
      userId: "u1",
      chatId: "c1",
      text: "/approve perm_cross yes",
    });
    assert.equal(afterSwitch.ok, true);
    assert.equal(afterSwitch.sessionId, sessA);

    // 10. Projection removing perm_cross clears owner and marks it stale (0 bridge calls on replay).
    hub.handleProjection(sessA, {
      sessionId: sessA,
      phase: "running",
      pendingInteractions: [{ id: "q_cross", kind: "question" }],
    });
    assert.equal(hub._interactionOwners.has("perm_cross"), false);
    bridgeCallCount = 0;
    const staleRes = await hub.handleInbound({
      channel: "telegram",
      msgId: "x11",
      userId: "u1",
      chatId: "c1",
      text: "/approve perm_cross yes",
    });
    assert.equal(staleRes.ok, false);
    assert.equal(staleRes.error, "interaction_expired");
    assert.equal(bridgeCallCount, 0);

    // 11. Session deletion clears remaining interactions and blocks stale replays.
    hub.handleProjection(sessA, { deleted: true });
    assert.equal(hub._interactionOwners.has("q_cross"), false);
    assert.equal(hub._interactionOwners.has("perm_direct"), false);
    const deletedRes = await hub.handleInbound({
      channel: "telegram",
      msgId: "x12",
      userId: "u1",
      chatId: "c1",
      text: "/answer q_cross still here?",
    });
    assert.equal(deletedRes.ok, false);
    assert.equal(deletedRes.error, "interaction_expired");
    assert.equal(bridgeCallCount, 0);

    // Restore original listSessions cleanly.
    bridge.listSessions = origListSessions;
    hub.dispose();
    assert.equal(hub._interactionOwners.size, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 10. P1: ChannelAuthStore.getStatus() sanitization
// ---------------------------------------------------------------------------

test("ChannelAuthStore.getStatus returns sanitized bindings and activePairingCount without leaking codes or digests", () => {
  const dir = makeTempDir();
  let nowMs = 1_700_000_000_000;
  try {
    const store = new ChannelAuthStore({
      configDir: dir,
      pairingTtlMs: 60_000,
      now: () => nowMs,
    });

    store.bind({ channel: "telegram", userId: "u1", chatId: "c1", pairedAt: 111 });
    store.bind({ channel: "feishu", userId: "u2", chatId: "c2", pairedAt: 222 });
    store.setActiveSession("feishu", "c2", "sess_active_1");

    const expiringSoon = store.generatePairingCode({ ttlMs: 5_000 });
    const stillActive = store.generatePairingCode({ ttlMs: 60_000, channel: "telegram" });

    nowMs += 10_000;
    const status = store.getStatus();
    assert.equal(status.bindingCount, 2);
    assert.equal(status.activePairingCount, 1);
    assert.deepEqual(status.bindings, [
      { channel: "telegram", userId: "u1", chatId: "c1", boundAt: 111 },
      { channel: "feishu", userId: "u2", chatId: "c2", sessionId: "sess_active_1", boundAt: 222 },
    ]);
    assert.equal("sessionId" in status.bindings[0], false);

    // Must never leak pairing code plaintext or SHA-256 digests.
    const serialized = JSON.stringify(status);
    for (const secret of [expiringSoon.code, stillActive.code]) {
      const hex = crypto.createHash("sha256").update(secret, "utf8").digest("hex");
      const b64 = crypto.createHash("sha256").update(secret, "utf8").digest("base64");
      assert.equal(serialized.includes(secret), false);
      assert.equal(serialized.includes(hex), false);
      assert.equal(serialized.includes(b64), false);
    }
    assert.equal("pairingCodes" in status, false);
    assert.equal("digest" in status, false);

    // Mutating returned object does not affect internal state.
    status.bindings[0].userId = "mutated";
    assert.equal(store.getStatus().bindings[0].userId, "u1");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 11. P1: CLI --admin-token, /admin/status (GET), and /admin/pair (POST)
// ---------------------------------------------------------------------------

test("Webhook server keeps /admin/status and /admin/pair disabled by default and protects them with timingSafeEqual Bearer token when configured", async () => {
  const dir = makeTempDir();
  const servers = [];
  const startServer = async (opts) => {
    const srv = createWebhookServer(opts);
    servers.push(srv);
    await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
    return `http://127.0.0.1:${srv.address().port}`;
  };

  try {
    const parsed = parseArgs(["--admin-token", "tok_alpha", "--webhook-port", "4010"]);
    assert.equal(parsed.adminToken, "tok_alpha");
    assert.equal(parseArgs(["--admin-token=tok_beta"]).adminToken, "tok_beta");
    assert.throws(() => parseArgs(["--admin-token"]), /Missing value/);

    const helpLogs = [];
    await startChannelsFromArgs(["--help"], {
      log: (line) => helpLogs.push(line),
      registerSignals: false,
    });
    assert.match(helpLogs.join("\n"), /--admin-token/);

    const authStore = new ChannelAuthStore({ configDir: dir });
    authStore.bind({ channel: "telegram", userId: "u1", chatId: "c1", pairedAt: 1234 });
    authStore.setActiveSession("telegram", "c1", "sess_1");

    // 1. Default closed (no adminToken and whitespace-only adminToken -> 404).
    const disabledBase = await startServer({ adapters: {}, authStore });
    assert.equal((await fetch(`${disabledBase}/admin/status`)).status, 404);
    assert.equal(
      (
        await fetch(`${disabledBase}/admin/pair`, {
          method: "POST",
          headers: { Authorization: "Bearer anything" },
        })
      ).status,
      404
    );
    const blankBase = await startServer({ adapters: {}, authStore, adminToken: "   " });
    assert.equal((await fetch(`${blankBase}/admin/status`)).status, 404);
    assert.equal(authStore.getStatus().activePairingCount, 0);

    // 2. Enabled with Bearer adminToken.
    const adminToken = "super-secret-admin-token-42";
    const base = await startServer({ adapters: {}, authStore, adminToken });

    // Missing / wrong scheme / wrong token -> 401.
    const missingAuth = await fetch(`${base}/admin/status`);
    assert.equal(missingAuth.status, 401);
    assert.equal(missingAuth.headers.get("www-authenticate"), "Bearer");

    assert.equal(
      (
        await fetch(`${base}/admin/status`, {
          headers: { Authorization: `Basic ${adminToken}` },
        })
      ).status,
      401
    );
    assert.equal(
      (
        await fetch(`${base}/admin/pair`, {
          method: "POST",
          headers: { Authorization: `Bearer ${adminToken}-wrong` },
        })
      ).status,
      401
    );
    assert.equal(authStore.getStatus().activePairingCount, 0);

    // Wrong HTTP methods after auth -> 405.
    assert.equal(
      (
        await fetch(`${base}/admin/status`, {
          method: "POST",
          headers: { Authorization: `Bearer ${adminToken}` },
        })
      ).status,
      405
    );
    assert.equal(
      (
        await fetch(`${base}/admin/pair`, {
          method: "GET",
          headers: { Authorization: `Bearer ${adminToken}` },
        })
      ).status,
      405
    );

    // POST /admin/pair with default empty body.
    const pair1Res = await fetch(`${base}/admin/pair`, {
      method: "POST",
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert.equal(pair1Res.status, 200);
    assert.equal(pair1Res.headers.get("cache-control"), "no-store");
    const pair1 = await pair1Res.json();
    assert.equal(pair1.ok, true);
    assert.equal(pair1.code.length, 8);
    assert.equal(pair1.channel, null);

    // POST /admin/pair with scoped options.
    const pair2Res = await fetch(`${base}/admin/pair`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${adminToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ channel: "telegram", ttlMs: 30_000, maxAttempts: 2, length: 10 }),
    });
    assert.equal(pair2Res.status, 200);
    const pair2 = await pair2Res.json();
    assert.equal(pair2.ok, true);
    assert.equal(pair2.code.length, 10);
    assert.equal(pair2.channel, "telegram");
    assert.equal(pair2.maxAttempts, 2);
    assert.equal(pair2.ttlMs, 30_000);

    // Validation failures -> 400 and oversized body -> 413.
    assert.equal(
      (
        await fetch(`${base}/admin/pair`, {
          method: "POST",
          headers: { Authorization: `Bearer ${adminToken}` },
          body: "{bad-json",
        })
      ).status,
      400
    );
    assert.equal(
      (
        await fetch(`${base}/admin/pair`, {
          method: "POST",
          headers: { Authorization: `Bearer ${adminToken}` },
          body: JSON.stringify({ maxAttempts: 0 }),
        })
      ).status,
      400
    );
    assert.equal(
      (
        await fetch(`${base}/admin/pair`, {
          method: "POST",
          headers: { Authorization: `Bearer ${adminToken}` },
          body: JSON.stringify([]),
        })
      ).status,
      400
    );
    assert.equal(
      (
        await fetch(`${base}/admin/pair`, {
          method: "POST",
          headers: { Authorization: `Bearer ${adminToken}` },
          body: "x".repeat(1024 * 1024 + 64),
        })
      ).status,
      413
    );

    // GET /admin/status returns sanitized summary without leaking generated codes or digests.
    const statusRes = await fetch(`${base}/admin/status`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert.equal(statusRes.status, 200);
    const statusRaw = await statusRes.text();
    const statusBody = JSON.parse(statusRaw);
    assert.equal(statusBody.ok, true);
    assert.equal(statusBody.bindingCount, 1);
    assert.equal(statusBody.activePairingCount, 2);
    assert.deepEqual(statusBody.bindings, [
      { channel: "telegram", userId: "u1", chatId: "c1", sessionId: "sess_1", boundAt: 1234 },
    ]);
    for (const code of [pair1.code, pair2.code]) {
      assert.equal(statusRaw.includes(code), false);
      assert.equal(statusRaw.includes(crypto.createHash("sha256").update(code, "utf8").digest("hex")), false);
    }

    // Generated code actually works for pairing.
    const paired = authStore.pair({ code: pair2.code, channel: "telegram", userId: "u9", chatId: "c9" });
    assert.equal(paired.ok, true);

    // Missing authStore -> 503 after valid auth (401 on invalid auth).
    const noStoreBase = await startServer({ adapters: {}, adminToken });
    assert.equal((await fetch(`${noStoreBase}/admin/status`)).status, 401);
    assert.equal(
      (
        await fetch(`${noStoreBase}/admin/status`, {
          headers: { Authorization: `Bearer ${adminToken}` },
        })
      ).status,
      503
    );

    // startChannelsFromArgs wires --admin-token without logging it, and empty flag overrides env.
    const startLogs = [];
    const started = await startChannelsFromArgs(
      ["--config", dir, "--webhook-port", "0", "--no-ws", "--admin-token", adminToken],
      { env: {}, log: (l) => startLogs.push(l), registerSignals: false }
    );
    try {
      const startedBase = `http://${started.webhookAddress.host}:${started.webhookAddress.port}`;
      assert.equal(startLogs.join("\n").includes(adminToken), false);
      assert.equal(
        (
          await fetch(`${startedBase}/admin/status`, {
            headers: { Authorization: `Bearer ${adminToken}` },
          })
        ).status,
        200
      );
    } finally {
      await started.stop();
    }

    const overridden = await startChannelsFromArgs(
      ["--config", dir, "--webhook-port", "0", "--no-ws", "--admin-token", ""],
      {
        env: { OPENZCODE_CHANNELS_ADMIN_TOKEN: adminToken },
        log: () => {},
        registerSignals: false,
      }
    );
    try {
      const ovBase = `http://${overridden.webhookAddress.host}:${overridden.webhookAddress.port}`;
      assert.equal(
        (
          await fetch(`${ovBase}/admin/status`, {
            headers: { Authorization: `Bearer ${adminToken}` },
          })
        ).status,
        404
      );
    } finally {
      await overridden.stop();
    }
  } finally {
    await Promise.all(
      servers.map(
        (srv) =>
          new Promise((resolve) => {
            srv.close(resolve);
            if (typeof srv.closeAllConnections === "function") srv.closeAllConnections();
          })
      )
    );
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("ChannelAuthStore shares salted pairing code digests across instances with atomic consume, expiry, maxAttempts, and legacy compatibility", () => {
  const dir = makeTempDir();
  let nowMs = 1_750_000_000_000;
  try {
    const bindingsPath = path.join(dir, BINDINGS_FILENAME);
    const storeA = new ChannelAuthStore({ configDir: dir, now: () => nowMs });
    const storeB = new ChannelAuthStore({ configDir: dir, now: () => nowMs });

    // 1. storeA issues a pairing code; persisted file contains only salted digest and 0600 mode.
    const issued = storeA.generatePairingCode({ channel: "telegram", ttlMs: 30_000, maxAttempts: 3 });
    assert.equal(fs.existsSync(bindingsPath), true);
    if (process.platform !== "win32") {
      const mode = fs.statSync(bindingsPath).mode & 0o777;
      assert.equal(mode, 0o600, `Expected 0600 permissions, got ${mode.toString(8)}`);
    }
    const diskRaw = fs.readFileSync(bindingsPath, "utf8");
    const diskJson = JSON.parse(diskRaw);
    assert.equal(diskRaw.includes(issued.code), false, "plaintext pairing code must never hit disk");
    assert.equal(diskJson.pairingCodes.length, 1);
    assert.equal("code" in diskJson.pairingCodes[0], false);
    assert.match(diskJson.pairingCodes[0].salt, /^[0-9a-f]{32}$/);
    assert.match(diskJson.pairingCodes[0].digest, /^[0-9a-f]{64}$/);
    assert.equal(diskJson.pairingCodes[0].channel, "telegram");
    assert.equal(diskJson.pairingCodes[0].createdAt, nowMs);
    assert.equal(diskJson.pairingCodes[0].expiresAt, nowMs + 30_000);
    assert.equal(diskJson.pairingCodes[0].attempts, 0);
    assert.equal(diskJson.pairingCodes[0].maxAttempts, 3);

    // 2. storeB sees sanitized activePairingCount without leaking code, digest, or salt.
    const statusB1 = storeB.getStatus();
    assert.equal(statusB1.activePairingCount, 1);
    assert.equal(statusB1.bindingCount, 0);
    const statusB1Json = JSON.stringify(statusB1);
    assert.equal(statusB1Json.includes(issued.code), false);
    assert.equal(statusB1Json.includes(diskJson.pairingCodes[0].digest), false);
    assert.equal(statusB1Json.includes(diskJson.pairingCodes[0].salt), false);
    assert.equal(statusB1Json.includes("digest"), false);
    assert.equal(statusB1Json.includes("salt"), false);

    // 3. storeB.bind() preserves storeA's pending pairing code on disk.
    storeB.bind({ channel: "feishu", userId: "existing_u", chatId: "existing_c" });
    const statusA1 = storeA.getStatus();
    assert.equal(statusA1.bindingCount, 1);
    assert.equal(statusA1.activePairingCount, 1);

    // 4. storeB.pair({ code }) succeeds, atomically consumes the code, and prevents replay.
    const pairOk = storeB.pair({
      code: issued.code.toLowerCase(),
      channel: "telegram",
      userId: "new_u",
      chatId: "new_c",
    });
    assert.equal(pairOk.ok, true);
    assert.equal(storeA.isAuthorized({ channel: "telegram", userId: "new_u", chatId: "new_c" }), true);
    const statusA2 = storeA.getStatus();
    assert.equal(statusA2.bindingCount, 2);
    assert.equal(statusA2.activePairingCount, 0);
    assert.equal(
      storeA.pair({ code: issued.code, channel: "telegram", userId: "replay_u", chatId: "replay_c" }).ok,
      false
    );
    const diskAfterConsume = JSON.parse(fs.readFileSync(bindingsPath, "utf8"));
    assert.equal(diskAfterConsume.pairingCodes.length, 0);

    // 5. Cross-instance expiry prunes from disk.
    const exp = storeA.generatePairingCode({ channel: "telegram", ttlMs: 5_000 });
    nowMs += 6_000;
    const expRes = storeB.pair({ code: exp.code, channel: "telegram", userId: "u_exp", chatId: "c_exp" });
    assert.equal(expRes.ok, false);
    assert.equal(expRes.reason, "expired");
    assert.equal(storeA.getStatus().activePairingCount, 0);
    assert.equal(JSON.parse(fs.readFileSync(bindingsPath, "utf8")).pairingCodes.length, 0);

    // 6. Cross-instance maxAttempts persists failed attempts and removes exhausted code.
    const limited = storeA.generatePairingCode({ channel: "wechat", ttlMs: 60_000, maxAttempts: 2 });
    const miss1 = storeB.pair({ code: "WRNG0001", channel: "wechat", userId: "u_w", chatId: "c_w" });
    assert.equal(miss1.ok, false);
    assert.equal(miss1.reason, "invalid_code");
    assert.equal(JSON.parse(fs.readFileSync(bindingsPath, "utf8")).pairingCodes[0].attempts, 1);
    const miss2 = storeA.pair({ code: "WRNG0002", channel: "wechat", userId: "u_w", chatId: "c_w" });
    assert.equal(miss2.ok, false);
    assert.equal(miss2.reason, "max_attempts_exceeded");
    assert.equal(JSON.parse(fs.readFileSync(bindingsPath, "utf8")).pairingCodes.length, 0);
    assert.equal(
      storeB.pair({ code: limited.code, channel: "wechat", userId: "u_w", chatId: "c_w" }).ok,
      false
    );

    // 7. Backward compatibility with legacy file lacking `pairingCodes`.
    fs.writeFileSync(
      bindingsPath,
      JSON.stringify({
        version: 1,
        bindings: [{ channel: "telegram", userId: "legacy_u", chatId: "legacy_c", pairedAt: 1000 }],
        sessions: { "telegram:legacy_c": "sess_legacy" },
      }),
      "utf8"
    );
    const legacyStore = new ChannelAuthStore({ configDir: dir, now: () => nowMs });
    assert.equal(legacyStore.getStatus().bindingCount, 1);
    assert.equal(legacyStore.getStatus().activePairingCount, 0);
    assert.equal(legacyStore.isAuthorized({ channel: "telegram", userId: "legacy_u", chatId: "legacy_c" }), true);
    assert.equal(legacyStore.getActiveSession("telegram", "legacy_c"), "sess_legacy");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

