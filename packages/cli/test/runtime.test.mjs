import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { PassThrough } from "node:stream";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const shared = require("../../shared");
const { createRpc } = require("../src/rpc/jsonrpc");
const { ProjectionStore, messagesToProjectionItems } = require("../src/runtime/projection-store");
const { CommandInbox } = require("../src/runtime/command-inbox");
const { JsonStorage } = require("../src/storage/jsonstore");
const { streamOpenAI } = require("../src/llm/openai");
const { streamAnthropic, toAnthropicMessages } = require("../src/llm/anthropic");
const { createPlanMode, createRuntimeState, needsApproval, runAgentTurn } = require("../src/agent/loop");
const configStore = require("../src/config");

function makeTempDir(prefix = "openzcode-rt-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeDeferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function sseResponse(chunks, { contentType = "text/event-stream", status = 200 } = {}) {
  const encoder = new TextEncoder();
  let idx = 0;
  const stream = new ReadableStream({
    pull(controller) {
      if (idx >= chunks.length) {
        controller.close();
        return;
      }
      const c = chunks[idx++];
      if (c instanceof Error) {
        controller.error(c);
        return;
      }
      controller.enqueue(encoder.encode(c));
    },
  });
  return new Response(stream, {
    status,
    headers: { "content-type": contentType },
  });
}

function createHarness({ maxHistory = 500, runTurnImpl, runCompactImpl } = {}) {
  const tmp = makeTempDir();
  const storage = new JsonStorage(path.join(tmp, "db.json"));
  const emittedEvents = [];
  const pushedFrames = [];
  const projectionStore = new ProjectionStore({
    initialLogEpoch: 1,
    maxHistory,
    defaultWorkspace: tmp,
    onFrame: (frame) => pushedFrames.push(frame),
    resolveSession: (sid) => inbox.hydrateSession(sid),
    getSessionsForWorkspace: (wsKey) => storage.listSessions({ workspace: wsKey }),
    getWorkspaceConfig: () => ({ workspace: tmp, permissionMode: "ask", effort: "high" }),
  });

  const provider = {
    id: "prov_test",
    name: "test",
    protocol: "openai",
    baseUrl: "http://127.0.0.1:1/v1",
    apiKey: "test-key",
    model: "test-model",
  };
  const provider2 = {
    id: "prov_2",
    name: "second",
    protocol: "anthropic",
    baseUrl: "http://127.0.0.1:2/v1",
    apiKey: "test-key-2",
    model: "claude-test",
  };

  const inbox = new CommandInbox({
    storage,
    projectionStore,
    getConfig: () => ({ permissionMode: "ask", effort: "high" }),
    getProvider: (idOrName) => {
      if (!idOrName) return provider;
      return [provider, provider2].find((p) => p.id === idOrName || p.name === idOrName) || null;
    },
    resolveWorkspace: (w) => (w ? path.resolve(w) : tmp),
    emitEvent: (sid, ev) => emittedEvents.push({ sid, ev }),
    runTurn: runTurnImpl || (async () => ({ ok: true })),
    runCompact: runCompactImpl || (async () => ({ compacted: false, reason: "mock" })),
    defaultInteractionTimeoutMs: 5000,
  });

  return {
    tmp,
    storage,
    projectionStore,
    inbox,
    emittedEvents,
    pushedFrames,
    cleanup() {
      inbox.shutdown();
      projectionStore.unsubscribeAll();
      fs.rmSync(tmp, { recursive: true, force: true });
    },
  };
}

/* ---------------- 1. NDJSON framing & jsonrpc ---------------- */

test("jsonrpc: strict LF NDJSON framing, CRLF tolerance, malformed lines, multicast, and null preservation", async () => {
  const clientToServer = new PassThrough();
  const serverToClient = new PassThrough();

  const serverErrors = [];
  const server = createRpc({
    input: clientToServer,
    output: serverToClient,
    onError: (err) => serverErrors.push(err),
  });
  const client = createRpc({
    input: serverToClient,
    output: clientToServer,
  });

  server.on("commands/expand", () => null);
  server.on("echo", (p) => p);
  server.on("undef", () => undefined);

  // Multicast notifications + unsubscribe
  const hitsA = [];
  const hitsB = [];
  const offA = client.on("v2/projection", (m) => hitsA.push(m));
  client.on("v2/projection", (m) => hitsB.push(m));

  // Verify raw wire framing ends with strict LF and preserves whitespace strings without trim corruption
  const rawChunks = [];
  serverToClient.on("data", (d) => rawChunks.push(d.toString("utf8")));

  // Send malformed line + CRLF frame + normal request
  clientToServer.write("not valid json\r\n");
  clientToServer.write(JSON.stringify({ jsonrpc: "2.0", id: 901, method: "echo", params: { text: "  padded  " } }) + "\r\n");

  const expandRes = await client.request("commands/expand", { text: "/missing" });
  assert.equal(expandRes, null, "explicit null must be preserved (not coerced to {})");

  const undefRes = await client.request("undef", {});
  assert.deepEqual(undefRes, {}, "undefined still defaults to {}");

  const echoRes = await client.request("echo", { text: "  keep spaces  " });
  assert.equal(echoRes.text, "  keep spaces  ");

  server.notify("v2/projection", { n: 1 });
  await new Promise((r) => setTimeout(r, 15));
  offA();
  server.notify("v2/projection", { n: 2 });
  await new Promise((r) => setTimeout(r, 15));

  assert.deepEqual(hitsA, [{ n: 1 }]);
  assert.deepEqual(hitsB, [{ n: 1 }, { n: 2 }]);
  assert.ok(serverErrors.length >= 1, "malformed line reports error without crashing");
  assert.ok(rawChunks.join("").split("\n").length > 3, "strict LF framing used");
  assert.ok(!rawChunks.join("").includes("\r\n"), "server emits strict LF only");

  client.close();
  server.close();
});

/* ---------------- 2. CommandInbox: idempotency, CAS, queueing, controls ---------------- */

test("CommandInbox: idempotency, CAS stale check, running sendText queueing, and queue mutations", async () => {
  const startedTurns = [];
  const gates = [];

  const h = createHarness({
    runTurnImpl: async ({ session, userText, signal }) => {
      const gate = makeDeferred();
      startedTurns.push({ sessionId: session.id, text: userText });
      gates.push(gate);
      signal.addEventListener("abort", () => gate.resolve({ ok: false, aborted: true }), { once: true });
      const res = await gate.promise;
      return res;
    },
  });

  try {
    // Create session (with idempotent duplicate check)
    const createEnv = shared.createCommandEnvelope({
      commandId: "cmd_create_1",
      clientId: "ui-1",
      type: shared.COMMAND_TYPES.CREATE_SESSION,
      payload: { title: "Inbox Test", mode: "yolo", effort: "low" },
    });
    const ack1 = await h.inbox.dispatch(createEnv);
    assert.equal(ack1.status, "accepted");
    const sid = ack1.sessionId;
    assert.ok(sid);

    const dupCreate = await h.inbox.dispatch(createEnv);
    assert.equal(dupCreate.status, "duplicate");
    assert.equal(dupCreate.sessionId, sid);

    // Check legacy yolo normalized to full in projection
    let snap = h.projectionStore.getSessionSnapshot(sid);
    assert.equal(snap.mode, "full");
    assert.equal(snap.effort, "low");

    // CAS mismatch -> stale
    const staleAck = await h.inbox.dispatch(shared.createCommandEnvelope({
      commandId: "cmd_stale_1",
      clientId: "ui-1",
      sessionId: sid,
      type: shared.COMMAND_TYPES.SET_EFFORT,
      baseRevision: snap.revision + 99,
      payload: { effort: "medium" },
    }));
    assert.equal(staleAck.status, "stale");

    const staleEpochAck = await h.inbox.dispatch(shared.createCommandEnvelope({
      commandId: "cmd_stale_epoch",
      clientId: "ui-1",
      sessionId: sid,
      type: shared.COMMAND_TYPES.SET_EFFORT,
      baseLogEpoch: snap.logEpoch + 5,
      payload: { effort: "medium" },
    }));
    assert.equal(staleEpochAck.status, "stale");

    // Start first turn (matching CAS)
    const send1 = await h.inbox.dispatch(shared.createCommandEnvelope({
      commandId: "cmd_send_1",
      clientId: "ui-1",
      sessionId: sid,
      type: shared.COMMAND_TYPES.SEND_TEXT,
      baseRevision: snap.revision,
      baseLogEpoch: snap.logEpoch,
      payload: { text: "turn 1" },
    }));
    assert.equal(send1.status, "accepted");
    assert.equal(send1.reason, undefined);

    // Duplicate sendText must NOT double-enqueue or restart
    const send1Dup = await h.inbox.dispatch(shared.createCommandEnvelope({
      commandId: "cmd_send_1",
      clientId: "ui-1",
      sessionId: sid,
      type: shared.COMMAND_TYPES.SEND_TEXT,
      payload: { text: "turn 1" },
    }));
    assert.equal(send1Dup.status, "duplicate");

    // Wait for turn 1 to start
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(startedTurns.length, 1);

    // Disable autoDrain so we can verify queue manipulation cleanly
    const adOff = await h.inbox.dispatch(shared.createCommandEnvelope({
      commandId: "cmd_ad_off",
      clientId: "ui-1",
      sessionId: sid,
      type: shared.COMMAND_TYPES.SET_AUTO_DRAIN,
      payload: { enabled: false },
    }));
    assert.equal(adOff.status, "accepted");

    // Running sendText MUST enqueue rather than reject
    const q1Ack = await h.inbox.dispatch(shared.createCommandEnvelope({
      commandId: "cmd_q1",
      clientId: "ui-1",
      sessionId: sid,
      type: shared.COMMAND_TYPES.SEND_TEXT,
      payload: { text: "queued A" },
    }));
    const q2Ack = await h.inbox.dispatch(shared.createCommandEnvelope({
      commandId: "cmd_q2",
      clientId: "ui-1",
      sessionId: sid,
      type: shared.COMMAND_TYPES.SEND_TEXT,
      payload: { text: "queued B" },
    }));
    const q3Ack = await h.inbox.dispatch(shared.createCommandEnvelope({
      commandId: "cmd_q3",
      clientId: "ui-1",
      sessionId: sid,
      type: shared.COMMAND_TYPES.SEND_TEXT,
      payload: { text: "queued C" },
    }));
    assert.equal(q1Ack.status, "accepted");
    assert.equal(q1Ack.reason, "queued");
    assert.equal(q2Ack.reason, "queued");
    assert.equal(q3Ack.reason, "queued");

    snap = h.projectionStore.getSessionSnapshot(sid);
    assert.deepEqual(snap.queue.map((x) => x.text), ["queued A", "queued B", "queued C"]);
    const [itemA, itemB, itemC] = snap.queue;

    // Edit queue item A
    const editAck = await h.inbox.dispatch(shared.createCommandEnvelope({
      commandId: "cmd_q_edit",
      clientId: "ui-1",
      sessionId: sid,
      type: shared.COMMAND_TYPES.EDIT_QUEUE_ITEM,
      payload: { itemId: itemA.id, text: "queued A edited" },
    }));
    assert.equal(editAck.status, "accepted");

    // Reorder queue item C -> index 0
    const reorderAck = await h.inbox.dispatch(shared.createCommandEnvelope({
      commandId: "cmd_q_reorder",
      clientId: "ui-1",
      sessionId: sid,
      type: shared.COMMAND_TYPES.REORDER_QUEUE_ITEM,
      payload: { itemId: itemC.id, toIndex: 0 },
    }));
    assert.equal(reorderAck.status, "accepted");

    // Delete queue item B
    const delAck = await h.inbox.dispatch(shared.createCommandEnvelope({
      commandId: "cmd_q_del",
      clientId: "ui-1",
      sessionId: sid,
      type: shared.COMMAND_TYPES.DELETE_QUEUE_ITEM,
      payload: { itemId: itemB.id },
    }));
    assert.equal(delAck.status, "accepted");

    snap = h.projectionStore.getSessionSnapshot(sid);
    assert.deepEqual(snap.queue.map((x) => x.text), ["queued C", "queued A edited"]);

    // sendQueuedNow on "queued A edited" preempts running turn 1 even with autoDrain=false
    const nowAck = await h.inbox.dispatch(shared.createCommandEnvelope({
      commandId: "cmd_q_now",
      clientId: "ui-1",
      sessionId: sid,
      type: shared.COMMAND_TYPES.SEND_QUEUED_NOW,
      payload: { itemId: itemA.id },
    }));
    assert.equal(nowAck.status, "accepted");

    await new Promise((r) => setTimeout(r, 30));
    assert.equal(startedTurns.length, 2);
    assert.equal(startedTurns[1].text, "queued A edited");

    // Enable autoDrain and finish turn 2 -> "queued C" auto-drains immediately
    await h.inbox.dispatch(shared.createCommandEnvelope({
      commandId: "cmd_ad_on",
      clientId: "ui-1",
      sessionId: sid,
      type: shared.COMMAND_TYPES.SET_AUTO_DRAIN,
      payload: { enabled: true },
    }));
    gates[1].resolve({ ok: true });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(startedTurns.length, 3);
    assert.equal(startedTurns[2].text, "queued C");

    gates[2].resolve({ ok: true });
    await new Promise((r) => setTimeout(r, 20));

    // setGoal + applyFileRewind reserved rejection
    const goalAck = await h.inbox.dispatch(shared.createCommandEnvelope({
      commandId: "cmd_goal",
      clientId: "ui-1",
      sessionId: sid,
      type: shared.COMMAND_TYPES.SET_GOAL,
      payload: { goal: "Ship v2.0 unified kernel" },
    }));
    assert.equal(goalAck.status, "accepted");
    const goalSnap = h.projectionStore.getSessionSnapshot(sid).goal;
    assert.equal(goalSnap.text, "Ship v2.0 unified kernel");
    assert.equal(goalSnap.active, true);
    assert.equal(goalSnap.status, "active");

    const rewindAck = await h.inbox.dispatch(shared.createCommandEnvelope({
      commandId: "cmd_rewind",
      clientId: "ui-1",
      sessionId: sid,
      type: shared.COMMAND_TYPES.APPLY_FILE_REWIND,
      payload: { checkpointId: "cp_1" },
    }));
    assert.equal(rewindAck.status, "rejected");
  } finally {
    h.cleanup();
  }
});

/* ---------------- 3. compact serialization, stop interaction cleanup, deleteSession ---------------- */

test("CommandInbox: compact serialized against running turn, stop clears all interactions, deleteSession cleans up", async () => {
  const turnGate = makeDeferred();
  let compactCount = 0;
  let compactActive = 0;
  let maxConcurrentCompacts = 0;
  let interactionAborted = { permission: false, question: false, plan: false };

  const h = createHarness({
    runTurnImpl: async ({ session, runtimeState, signal }) => {
      h.inbox.registerInteraction(session.id, {
        id: "perm_1",
        kind: "permission",
        payload: { tool: "bash" },
        signal,
        onAbort: () => { interactionAborted.permission = true; },
      });
      h.inbox.registerInteraction(session.id, {
        id: "q_1",
        kind: "question",
        payload: { question: "Pick one" },
        signal,
        onAbort: () => { interactionAborted.question = true; },
      });
      h.inbox.registerInteraction(session.id, {
        id: "plan_1",
        kind: "plan",
        payload: { plan: "# Plan" },
        signal,
        onAbort: () => { interactionAborted.plan = true; },
      });
      void runtimeState;
      await turnGate.promise;
      return { ok: false, aborted: true };
    },
    runCompactImpl: async ({ storage, sessionId }) => {
      compactCount += 1;
      compactActive += 1;
      maxConcurrentCompacts = Math.max(maxConcurrentCompacts, compactActive);
      await new Promise((r) => setTimeout(r, 25));
      storage.replaceMessages(sessionId, [
        { role: "user", parts: [{ type: "text", text: "[summary]" }] },
      ]);
      compactActive -= 1;
      return { compacted: true, summary: "sum", replacedMessages: 2 };
    },
  });

  try {
    const createAck = await h.inbox.dispatch(shared.createCommandEnvelope({
      commandId: "c1",
      clientId: "ui",
      type: shared.COMMAND_TYPES.CREATE_SESSION,
      payload: { title: "Compact/Stop Test" },
    }));
    const sid = createAck.sessionId;
    h.storage.appendMessage(sid, "user", [{ type: "text", text: "m1" }]);
    h.storage.appendMessage(sid, "assistant", [{ type: "text", text: "m2" }]);

    // Launch running turn that opens all 3 interaction types
    await h.inbox.dispatch(shared.createCommandEnvelope({
      commandId: "c_send",
      clientId: "ui",
      sessionId: sid,
      type: shared.COMMAND_TYPES.SEND_TEXT,
      payload: { text: "go" },
    }));
    await new Promise((r) => setTimeout(r, 20));

    let snap = h.projectionStore.getSessionSnapshot(sid);
    assert.equal(snap.phase, "waiting_interaction");
    assert.equal(snap.pendingInteractions.length, 3);

    // Compact while running MUST be rejected
    const busyCompact = await h.inbox.dispatch(shared.createCommandEnvelope({
      commandId: "c_compact_busy",
      clientId: "ui",
      sessionId: sid,
      type: shared.COMMAND_TYPES.COMPACT,
      payload: { force: true },
    }));
    assert.equal(busyCompact.status, "rejected");
    assert.equal(compactCount, 0);

    // resolveInteraction kind mismatch MUST be rejected
    const wrongKind = await h.inbox.dispatch(shared.createCommandEnvelope({
      commandId: "c_bad_kind",
      clientId: "ui",
      sessionId: sid,
      type: shared.COMMAND_TYPES.RESOLVE_INTERACTION,
      payload: { interactionId: "perm_1", kind: "question", answer: "yes" },
    }));
    assert.equal(wrongKind.status, "rejected");

    // stop MUST clear all 3 interactions + abort timers + abort turn
    const stopAck = await h.inbox.dispatch(shared.createCommandEnvelope({
      commandId: "c_stop",
      clientId: "ui",
      sessionId: sid,
      type: shared.COMMAND_TYPES.STOP,
      payload: {},
    }));
    assert.equal(stopAck.status, "accepted");
    assert.deepEqual(interactionAborted, { permission: true, question: true, plan: true });
    assert.equal(h.inbox.states.get(sid).pendingInteractions.size, 0);

    turnGate.resolve();
    await new Promise((r) => setTimeout(r, 20));

    // Back-to-back compacts execute strictly serially and bump logEpoch
    const epochBefore = h.projectionStore.getSessionSnapshot(sid).logEpoch;
    const [cmp1, cmp2] = await Promise.all([
      h.inbox.dispatch(shared.createCommandEnvelope({
        commandId: "c_cmp_1",
        clientId: "ui",
        sessionId: sid,
        type: shared.COMMAND_TYPES.COMPACT,
        payload: { force: true },
      })),
      h.inbox.dispatch(shared.createCommandEnvelope({
        commandId: "c_cmp_2",
        clientId: "ui",
        sessionId: sid,
        type: shared.COMMAND_TYPES.COMPACT,
        payload: { force: true },
      })),
    ]);
    assert.equal(cmp1.status, "accepted");
    assert.equal(cmp2.status, "accepted");
    assert.equal(maxConcurrentCompacts, 1);
    assert.equal(h.projectionStore.getSessionSnapshot(sid).logEpoch, epochBefore + 2);

    // deleteSession clears inbox state, storage, and projection store
    const delAck = await h.inbox.dispatch(shared.createCommandEnvelope({
      commandId: "c_del",
      clientId: "ui",
      sessionId: sid,
      type: shared.COMMAND_TYPES.DELETE_SESSION,
      payload: {},
    }));
    assert.equal(delAck.status, "accepted");
    assert.equal(h.inbox.states.has(sid), false);
    assert.equal(h.projectionStore.hasSession(sid), false);
    assert.equal(h.storage.getSession(sid), null);
  } finally {
    h.cleanup();
  }
});

/* ---------------- 4. ProjectionStore: delta replay, gap snapshot, logEpoch resync ---------------- */

test("ProjectionStore: delta continuation, gap fallback to snapshot, and logEpoch rewrite recovery", () => {
  const store = new ProjectionStore({ initialLogEpoch: 1, maxHistory: 3, defaultWorkspace: "/tmp/ws" });
  store.initSession({ sessionId: "s1", workspace: "/tmp/ws", title: "Alpha" });
  const topic = shared.TOPICS.conversationTopic("s1");

  // Push 5 deltas: ring retains only the latest 3 (fromSeq 2..5)
  for (let i = 1; i <= 5; i++) {
    store.commitDelta("s1", [{ op: "live_text_append", text: `${i}` }], { sourceCommandId: `c${i}` });
  }

  // Watermark inside window (baseSeq=2) -> exact delta replay of 3 frames
  const deltaFrames = [];
  const subDelta = store.subscribe(
    { topic, baseSeq: 2, baseLogEpoch: 1, profile: "web-remote-replayable" },
    (f) => deltaFrames.push(f)
  );
  assert.equal(subDelta.mode, "delta");
  assert.equal(subDelta.replayed, 3);
  assert.equal(deltaFrames.length, 3);
  assert.deepEqual(deltaFrames.map((f) => [f.fromSeq, f.toSeq]), [[2, 3], [3, 4], [4, 5]]);

  // Watermark outside window (baseSeq=0 < oldest fromSeq=2) -> snapshot fallback
  const gapFrames = [];
  const subGap = store.subscribe({ topic, baseSeq: 0, baseLogEpoch: 1 }, (f) => gapFrames.push(f));
  assert.equal(subGap.mode, "snapshot");
  assert.equal(gapFrames.length, 1);
  assert.equal(gapFrames[0].type, "snapshot");
  assert.equal(gapFrames[0].snapshot.liveText, "12345");

  // Rewrite bumps logEpoch -> old epoch triggers snapshot resync
  const liveFrames = [];
  store.subscribe({ topic, baseSeq: 5, baseLogEpoch: 1 }, (f) => liveFrames.push(f));
  store.rewriteSession("s1", { items: messagesToProjectionItems([{ id: "m1", role: "user", parts: [{ type: "text", text: "rewritten" }] }]) });
  assert.equal(liveFrames.length, 1);
  assert.equal(liveFrames[0].type, "snapshot");
  assert.equal(liveFrames[0].logEpoch, 2);

  const epochFrames = [];
  const subEpoch = store.subscribe({ topic, baseSeq: 0, baseLogEpoch: 1 }, (f) => epochFrames.push(f));
  assert.equal(subEpoch.mode, "snapshot");
  assert.equal(epochFrames[0].logEpoch, 2);

  // deleteSession clears subscriptions and state
  assert.equal(store.deleteSession("s1"), true);
  assert.equal(store.hasSession("s1"), false);
});

/* ---------------- 5. 4-tier execution modes & plan abort safety ---------------- */

test("agent/loop: 4-tier permission modes (plan/ask/auto/full) and planMode abort cleanup", async () => {
  const ws = path.resolve(os.tmpdir(), "my-ws");
  const always = new Set();

  assert.equal(needsApproval({ name: "bash", danger: true }, {}, "full", ws, always), false);
  assert.equal(needsApproval({ name: "bash", danger: true }, {}, "yolo", ws, always), false);
  assert.equal(needsApproval({ name: "write_file", danger: true }, { path: "src/a.js" }, "ask", ws, always), true);
  assert.equal(needsApproval({ name: "write_file", danger: true }, { path: "src/a.js" }, "auto", ws, always), false);
  assert.equal(needsApproval({ name: "write_file", danger: true }, { path: "/etc/passwd" }, "auto", ws, always), true);
  assert.equal(needsApproval({ name: "edit_file", danger: true }, { path: "../escape.js" }, "auto", ws, always), true);
  assert.equal(needsApproval({ name: "bash", danger: true }, { command: "ls" }, "auto", ws, always), true);

  always.add("bash");
  assert.equal(needsApproval({ name: "bash", danger: true }, { command: "ls" }, "auto", ws, always), false);

  // Plan mode exit cancels promptly on abort (no hanging 10-min timer)
  const rt = createRuntimeState({ mode: "plan" });
  const pm = createPlanMode(rt).forSession("sess_plan", { emit: () => {} });
  const ac = new AbortController();
  const exitPromise = pm.exit("step 1", { signal: ac.signal });
  setTimeout(() => ac.abort(new Error("stop")), 10);
  const res = await exitPromise;
  assert.equal(res.ok, false);
  assert.equal(rt.plan.pendingApproval, null);
});

/* ---------------- 6. OpenAI & Anthropic clients (mock fetch) ---------------- */

test("llm/openai: reasoning_effort gating, reasoning_content/reasoning deltas, usage details, and tail buffer flush", async () => {
  const origFetch = globalThis.fetch;
  let capturedBody = null;
  globalThis.fetch = async (url, init) => {
    void url;
    capturedBody = JSON.parse(init.body);
    // Final SSE line has NO trailing newline to test tail buffer flush!
    return sseResponse([
      'data: {"choices":[{"delta":{"reasoning_content":"Think 1 "}}]}\n\n',
      'data: {"choices":[{"delta":{"reasoning":"Think 2"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"Hello "}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"world"},"finish_reason":"stop"}],"usage":{"prompt_tokens":100,"completion_tokens":50,"total_tokens":150,"prompt_tokens_details":{"cached_tokens":40},"completion_tokens_details":{"reasoning_tokens":20}}}',
    ]);
  };

  try {
    // 1. Default provider (no supportsReasoning, no thinking): MUST NOT send reasoning_effort
    await streamOpenAI({
      provider: { baseUrl: "http://mock/v1", apiKey: "k", model: "gpt-4o" },
      system: "sys",
      messages: [{ role: "user", parts: [{ type: "text", text: "hi" }] }],
      tools: [],
      effort: "high",
    });
    assert.equal("reasoning_effort" in capturedBody, false, "must omit reasoning_effort by default");

    // 2. Explicit supportsReasoning:false overrides thinking
    await streamOpenAI({
      provider: { baseUrl: "http://mock/v1", apiKey: "k", model: "gpt-4o", supportsReasoning: false },
      system: "sys",
      messages: [{ role: "user", parts: [{ type: "text", text: "hi" }] }],
      tools: [],
      effort: "low",
      thinking: { type: "enabled" },
    });
    assert.equal("reasoning_effort" in capturedBody, false, "must omit reasoning_effort when supportsReasoning is false");

    // 3. supportsReasoning:true sends reasoning_effort and parses reasoning deltas/usage/tail flush
    const deltas = [];
    const res = await streamOpenAI({
      provider: { baseUrl: "http://mock/v1", apiKey: "k", model: "o3-mini", supportsReasoning: true },
      system: "sys",
      messages: [{ role: "user", parts: [{ type: "text", text: "hi" }] }],
      tools: [],
      effort: "medium",
      onDelta: (d) => deltas.push(d),
    });
    assert.equal(capturedBody.reasoning_effort, "medium");
    assert.equal(res.reasoning, "Think 1 Think 2");
    assert.equal(res.text, "Hello world");
    assert.equal(res.usage.promptTokens, 100);
    assert.equal(res.usage.completionTokens, 50);
    assert.equal(res.usage.cacheReadTokens, 40);
    assert.equal(res.usage.reasoningTokens, 20);
    assert.equal(res.usage.totalTokens, 150);
    assert.deepEqual(deltas.map((d) => d.type), ["reasoning", "reasoning", "text", "text"]);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("llm/anthropic: ephemeral cache_control, thinking budget protection, signature round-trip, cache usage, tail flush, and blocks.size recovery", async () => {
  // Check toAnthropicMessages keeps signed thinking blocks and drops unsigned ones
  const msgs = toAnthropicMessages([
    {
      role: "assistant",
      parts: [
        { type: "thinking", thinking: "signed thought", signature: "sig_123" },
        { type: "thinking", thinking: "unsigned thought" },
        { type: "tool_use", id: "t1", name: "read_file", input: { path: "a.js" } },
      ],
    },
    { role: "tool", parts: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] },
  ], { cacheControl: true });
  assert.equal(msgs[0].content.length, 2);
  assert.equal(msgs[0].content[0].type, "thinking");
  assert.equal(msgs[0].content[0].signature, "sig_123");
  assert.deepEqual(msgs[1].content[0].cache_control, { type: "ephemeral" });

  const origFetch = globalThis.fetch;
  let capturedBody = null;
  globalThis.fetch = async (url, init) => {
    void url;
    capturedBody = JSON.parse(init.body);
    // Final message_delta line intentionally lacks trailing LF to verify tail flush.
    return sseResponse([
      'data: {"type":"message_start","message":{"usage":{"input_tokens":80,"cache_read_input_tokens":30,"cache_creation_input_tokens":15}}}\n',
      'data: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}\n',
      'data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"deep "}}\n',
      'data: {"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"sig_abc"}}\n',
      'data: {"type":"content_block_start","index":1,"content_block":{"type":"text","text":""}}\n',
      'data: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"done"}}\n',
      'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":25}}',
    ]);
  };

  try {
    const res = await streamAnthropic({
      provider: { baseUrl: "http://mock/v1", apiKey: "k", model: "claude-sonnet" },
      system: "Be concise",
      messages: [{ role: "user", parts: [{ type: "text", text: "hi" }] }],
      tools: [{ name: "read_file", description: "read", parameters: { type: "object" } }],
      thinking: { type: "enabled", budget_tokens: 10000 },
    });

    assert.ok(Array.isArray(capturedBody.system));
    assert.deepEqual(capturedBody.system[0].cache_control, { type: "ephemeral" });
    assert.deepEqual(capturedBody.tools[0].cache_control, { type: "ephemeral" });
    assert.equal(capturedBody.thinking.budget_tokens, 10000);
    assert.ok(capturedBody.max_tokens > capturedBody.thinking.budget_tokens);
    assert.equal(res.text, "done");
    assert.equal(res.reasoning, "deep ");
    assert.deepEqual(res.thinkingBlocks, [{ type: "thinking", thinking: "deep ", signature: "sig_abc" }]);
    assert.equal(res.usage.promptTokens, 80);
    assert.equal(res.usage.completionTokens, 25);
    assert.equal(res.usage.cacheReadTokens, 30);
    assert.equal(res.usage.cacheWriteTokens, 15);
    assert.equal(res.finishReason, "end_turn");

    // Verify interrupted stream recovers when blocks.size > 0 even without textChunks
    globalThis.fetch = async () => sseResponse([
      'data: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"tool_9","name":"list_dir"}}\n',
      'data: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\\"path\\":\\".\\"}"}}\n',
      new Error("socket reset"),
    ]);
    const recovered = await streamAnthropic({
      provider: { baseUrl: "http://mock/v1", apiKey: "k", model: "claude-sonnet" },
      system: "sys",
      messages: [{ role: "user", parts: [{ type: "text", text: "ls" }] }],
      tools: [],
      cacheControl: false,
    });
    assert.equal(recovered.toolCalls.length, 1);
    assert.equal(recovered.toolCalls[0].id, "tool_9");
    assert.deepEqual(recovered.toolCalls[0].input, { path: "." });
  } finally {
    globalThis.fetch = origFetch;
  }
});

/* ---------------- 7. config.js 4-tier mode + effort ---------------- */

test("config.js: supports plan/ask/auto/full (yolo->full) and effort (default high)", () => {
  const prevDir = process.env.OPENZCODE_CONFIG_DIR;
  const tmp = makeTempDir("openzcode-cfg-");
  process.env.OPENZCODE_CONFIG_DIR = tmp;
  try {
    const initial = configStore.load();
    assert.equal(initial.permissionMode, "ask");
    assert.equal(initial.effort, "high");

    configStore.setOptions({ permissionMode: "yolo", effort: "low" });
    assert.equal(configStore.load().permissionMode, "full");
    assert.equal(configStore.load().effort, "low");

    configStore.setOptions({ permissionMode: "auto", effort: "medium" });
    assert.equal(configStore.load().permissionMode, "auto");
    assert.equal(configStore.load().effort, "medium");

    assert.throws(() => configStore.setOptions({ permissionMode: "bogus" }));
    assert.throws(() => configStore.setOptions({ effort: "extreme" }));

    const withReasoning = configStore.normalizeProvider({
      name: "r1",
      protocol: "openai",
      baseUrl: "https://example.com/v1",
      apiKey: "sk-x",
      model: "deepseek-reasoner",
      supportsReasoning: true,
    });
    assert.equal(withReasoning.supportsReasoning, true);
    const withoutReasoning = configStore.normalizeProvider({
      name: "std",
      protocol: "openai",
      baseUrl: "https://example.com/v1",
      apiKey: "sk-x",
      model: "gpt-4o",
      supportsReasoning: false,
    });
    assert.equal(withoutReasoning.supportsReasoning, false);
    const omittedReasoning = configStore.normalizeProvider({
      name: "plain",
      protocol: "openai",
      baseUrl: "https://example.com/v1",
      apiKey: "sk-x",
      model: "gpt-4o-mini",
    });
    assert.equal("supportsReasoning" in omittedReasoning, false);
  } finally {
    if (prevDir === undefined) delete process.env.OPENZCODE_CONFIG_DIR;
    else process.env.OPENZCODE_CONFIG_DIR = prevDir;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("CommandInbox: createSession honors workspaceScope (string/object) and falls back if saved provider removed", async () => {
  const customWs1 = makeTempDir("openzcode-ws-str-");
  const customWs2 = makeTempDir("openzcode-ws-obj-");
  const usedProviders = [];
  const h = createHarness({
    runTurnImpl: async ({ provider }) => {
      usedProviders.push(provider?.id || null);
      return { ok: true };
    },
  });
  try {
    const strAck = await h.inbox.dispatch(shared.createCommandEnvelope({
      commandId: "ws_str_1",
      clientId: "ui",
      type: shared.COMMAND_TYPES.CREATE_SESSION,
      payload: { title: "WS Str", workspaceScope: customWs1 },
    }));
    assert.equal(strAck.status, "accepted");
    assert.equal(h.storage.getSession(strAck.sessionId).workspace, customWs1);

    const objAck = await h.inbox.dispatch(shared.createCommandEnvelope({
      commandId: "ws_obj_1",
      clientId: "ui",
      type: shared.COMMAND_TYPES.CREATE_SESSION,
      payload: {
        title: "WS Obj",
        workspaceScope: shared.createLocalScope(customWs2),
        providerId: "prov_removed",
      },
    }));
    assert.equal(objAck.status, "accepted");
    assert.equal(h.storage.getSession(objAck.sessionId).workspace, customWs2);

    // Sending without explicit providerId falls back to default provider when st.providerId no longer exists
    const sendAck = await h.inbox.dispatch(shared.createCommandEnvelope({
      commandId: "ws_obj_send",
      clientId: "ui",
      sessionId: objAck.sessionId,
      type: shared.COMMAND_TYPES.SEND_TEXT,
      payload: { text: "fallback test" },
    }));
    assert.equal(sendAck.status, "accepted");
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(usedProviders, ["prov_test"]);
  } finally {
    h.cleanup();
    fs.rmSync(customWs1, { recursive: true, force: true });
    fs.rmSync(customWs2, { recursive: true, force: true });
  }
});

/* ---------------- 8. app-server end-to-end subprocess test ---------------- */

test("app-server subprocess: v2/command, v2/subscribe, legacy session/* compatibility, and garbage resilience", async () => {
  const cfgDir = makeTempDir("openzcode-as-cfg-");
  const wsDir = makeTempDir("openzcode-as-ws-");
  const entry = fileURLToPath(new URL("../src/index.js", import.meta.url));

  const proc = spawn(process.execPath, [entry, "app-server", "--stdio"], {
    env: {
      ...process.env,
      OPENZCODE_CONFIG_DIR: cfgDir,
      OPENZCODE_WORKSPACE: wsDir,
      OPENZCODE_AUTOMATION_TICK_MS: "60000",
    },
    stdio: ["pipe", "pipe", "pipe"],
  });

  const rpc = createRpc({ input: proc.stdout, output: proc.stdin });
  const events = [];
  const projections = [];
  const stderrChunks = [];
  proc.stderr.on("data", (d) => stderrChunks.push(d.toString("utf8")));
  rpc.on("session/event", (msg) => events.push(msg));
  rpc.on("v2/projection", (frame) => projections.push(frame));

  try {
    const init = await rpc.request("initialize", {});
    assert.ok(init.protocolVersion >= 1);
    assert.equal(init.unifiedProtocolVersion, "2.0");

    // Garbage line must not crash app-server
    proc.stdin.write("{broken json line\n");
    const info = await rpc.request("server/info", {});
    assert.ok(info.version);

    // commands/expand returns null (not {})
    const expanded = await rpc.request("commands/expand", { text: "/no-such-cmd" });
    assert.equal(expanded, null);

    // Unknown method returns -32601
    await assert.rejects(() => rpc.request("no/such/method", {}), (err) => err.code === -32601);

    // Configure unreachable provider
    await rpc.request("config/setProvider", {
      name: "dead",
      protocol: "openai",
      baseUrl: "http://127.0.0.1:1/v1",
      apiKey: "sk-1234567890",
      model: "dead-model",
      setDefault: true,
    });

    // Create session via legacy RPC -> verify v2/snapshot works
    const created = await rpc.request("session/create", { title: "E2E" });
    assert.ok(created.id);

    // Bogus session/approvePlan must return resolved:false and NOT emit plan_resolved
    const badPlan = await rpc.request("session/approvePlan", { sessionId: created.id, id: "plan_missing", allow: true });
    assert.equal(badPlan.resolved, false);
    assert.equal(events.some((e) => e.event?.type === "plan_resolved"), false);

    const topic = shared.TOPICS.conversationTopic(created.id);
    const subRes = await rpc.request("v2/subscribe", { topic, profile: "web-remote-replayable" });
    assert.equal(subRes.ok, true);
    assert.equal(subRes.mode, "snapshot");

    // Subscribe to conflated sessions-index topic
    const idxTopic = shared.TOPICS.sessionsIndexTopic(wsDir);
    const idxSub = await rpc.request("v2/subscribe", { topic: idxTopic });
    assert.equal(idxSub.mode, "snapshot");

    // Dispatch v2/command setGoal
    const goalAck = await rpc.request("v2/command", shared.createCommandEnvelope({
      commandId: "e2e_goal_1",
      clientId: "test-client",
      sessionId: created.id,
      type: shared.COMMAND_TYPES.SET_GOAL,
      payload: { goal: "verify e2e" },
    }));
    assert.equal(goalAck.status, "accepted");

    const snap = await rpc.request("v2/snapshot", { topic });
    assert.equal(snap.snapshot.goal.text, "verify e2e");
    assert.equal(snap.snapshot.goal.active, true);
    assert.equal(snap.snapshot.goal.status, "active");

    // Legacy session/send against unreachable provider -> emits turn_done ok:false
    // Note: connection retry + loop retry takes ~20-25s against refused localhost port.
    const sendRes = await rpc.request("session/send", {
      sessionId: created.id,
      text: "hello dead provider",
      providerIdOrName: "dead",
    });
    assert.equal(sendRes.started, true);
    assert.equal(sendRes.provider?.name, "dead");

    const deadline = Date.now() + 45000;
    while (Date.now() < deadline) {
      const done = events.find((e) => e.sessionId === created.id && e.event?.type === "turn_done");
      if (done) {
        assert.equal(done.event.ok, false);
        break;
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(
      events.some((e) => e.sessionId === created.id && e.event?.type === "turn_done" && e.event.ok === false),
      `expected turn_done ok:false; got events=${JSON.stringify(events.map((e) => e.event?.type))} stderr=${stderrChunks.join("")}`
    );

    // Legacy session/fork preserves messages
    const forked = await rpc.request("session/fork", { sessionId: created.id });
    assert.ok(forked.id && forked.id !== created.id);
    const forkedMsgs = await rpc.request("session/messages", { sessionId: forked.id });
    assert.ok(Array.isArray(forkedMsgs) && forkedMsgs.length >= 1);

    // Wait briefly for projection frames to flush
    await new Promise((r) => setTimeout(r, 50));
    assert.ok(projections.some((f) => f.topic === topic && f.type === "snapshot"));
    assert.ok(projections.some((f) => f.topic === topic && f.type === "delta"));

    // Legacy session/delete cleans up both sessions
    const del1 = await rpc.request("session/delete", { sessionId: forked.id });
    assert.equal(del1.deleted, true);
    const del2 = await rpc.request("session/delete", { sessionId: created.id });
    assert.equal(del2.deleted, true);

    const listAfter = await rpc.request("session/list", {});
    assert.equal(listAfter.length, 0);

    // Ensure v2/snapshot reports missing session after delete
    await assert.rejects(() => rpc.request("v2/snapshot", { topic }), /不存在/);
  } finally {
    rpc.close();
    proc.stdin.end();
    await new Promise((resolve) => {
      const t = setTimeout(() => { proc.kill("SIGKILL"); resolve(); }, 3000);
      proc.once("exit", () => { clearTimeout(t); resolve(); });
    });
    fs.rmSync(cfgDir, { recursive: true, force: true });
    fs.rmSync(wsDir, { recursive: true, force: true });
  }
});

// Touch runAgentTurn export reference to guarantee module surface stays intact.
test("agent/loop exports runAgentTurn", () => {
  assert.equal(typeof runAgentTurn, "function");
});

test("cli entrypoint: --version is 0.6.0, --help, --web --help, and --channels --help work", () => {
  const cliEntry = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../src/index.js");
  const cliPkg = require("../package.json");
  const { VERSION } = require("../src/version");
  assert.equal(cliPkg.version, "0.6.0");
  assert.equal(VERSION, "0.6.0");

  const runCli = (args) =>
    new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [cliEntry, ...args], {
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (d) => (stdout += d));
      child.stderr.on("data", (d) => (stderr += d));
      child.on("error", reject);
      child.on("exit", (code) => resolve({ code, stdout, stderr }));
    });

  return (async () => {
    const ver = await runCli(["--version"]);
    assert.equal(ver.code, 0, ver.stderr);
    assert.equal(ver.stdout.trim(), "OpenZCode 0.6.0");

    const help = await runCli(["--help"]);
    assert.equal(help.code, 0, help.stderr);
    assert.match(help.stdout, /v0\.6\.0/);
    assert.match(help.stdout, /--channels/);
    assert.match(help.stdout, /--allow-remote/);

    const webHelp = await runCli(["--web", "--help"]);
    assert.equal(webHelp.code, 0, webHelp.stderr);
    assert.match(webHelp.stdout, /Usage: openzcode-server/);
    assert.match(webHelp.stdout, /--allowed-workspaces/);
    assert.match(webHelp.stdout, /--allow-remote/);
    assert.match(webHelp.stdout, /--open/);
    assert.match(webHelp.stdout, /--no-open/);

    const chHelp = await runCli(["--channels", "--help"]);
    assert.equal(chHelp.code, 0, chHelp.stderr);
    assert.match(chHelp.stdout, /Usage: openzcode-channels/);
  })();
});
