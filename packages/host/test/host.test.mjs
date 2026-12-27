import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const shared = require("../../shared");
const host = require("../src/index.js");

const {
  TOPICS,
  PLATFORM_METHODS,
  createEmptySnapshot,
  createSnapshotFrame,
  createDeltaFrame,
  encodeNdjsonFrame,
} = shared;

const {
  createRpcClient,
  RuntimeHandle,
  resolveCliPath,
  DEFAULT_FORWARDED_NOTIFICATIONS,
  WorkspaceProcessPool,
  SessionDataLayer,
  resolveSafeWorkspacePath,
  fsList,
  fsRead,
  fsWrite,
  fsMkdir,
  fsRename,
  fsDelete,
  fsSearch,
  gitStatus,
  gitDiff,
  gitBranches,
  gitCheckout,
  gitStage,
  gitUnstage,
  gitCommit,
  gitLog,
  createPlatformService,
  TerminalManager,
} = host;

function makeTempDir(prefix = "openzcode-host-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanupDir(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {}
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate, { timeoutMs = 5000, intervalMs = 15, message = "Condition timed out" } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = predicate();
    if (val) return val;
    await delay(intervalMs);
  }
  throw new Error(message);
}

/**
 * Write a tiny mock `app-server --stdio` script using strict LF NDJSON frames.
 * Tracks `initialize` count in a counter file and supports test control RPC methods.
 */
function writeMockCliScript(dir, { ignoreSigterm = false, crashAfterMs = 0, crashOnInit = false } = {}) {
  const counterFile = path.join(dir, "mock-stats.json");
  const scriptPath = path.join(dir, "mock-cli.cjs");

  const source = `"use strict";
const fs = require("node:fs");
const statsFile = ${JSON.stringify(counterFile)};
const ignoreSigterm = ${JSON.stringify(ignoreSigterm)};
const crashAfterMs = ${JSON.stringify(crashAfterMs)};
const crashOnInit = ${JSON.stringify(crashOnInit)};

if (ignoreSigterm) {
  process.on("SIGTERM", () => {
    // Intentionally ignore SIGTERM to verify SIGKILL fallback.
  });
}

function bumpStat(key, extra) {
  let stats = { spawns: 0, initializes: 0, subscribes: [], commands: [], unsubscribes: [] };
  try { stats = JSON.parse(fs.readFileSync(statsFile, "utf8")); } catch {}
  if (key === "spawn") stats.spawns += 1;
  else if (key === "init") stats.initializes += 1;
  else if (key === "subscribe") stats.subscribes.push(extra);
  else if (key === "command") stats.commands.push(extra);
  else if (key === "unsubscribe") stats.unsubscribes.push(extra);
  fs.writeFileSync(statsFile, JSON.stringify(stats));
}

bumpStat("spawn");

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + "\\n");
}

let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  while (true) {
    const nl = buf.indexOf("\\n");
    if (nl === -1) break;
    const line = buf.slice(0, nl).replace(/\\r$/, "");
    buf = buf.slice(nl + 1);
    if (!line) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { continue; }
    handle(msg);
  }
});

let failNextCmdCount = 0;

function handle(msg) {
  const { id, method, params } = msg;
  if (method === "initialize") {
    bumpStat("init");
    if (crashOnInit) {
      process.exit(42);
      return;
    }
    send({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: "2.0",
        version: "0.6.0-mock",
        pid: process.pid,
        workspace: params && params.workspace,
        electronAsNode: process.env.ELECTRON_RUN_AS_NODE || null,
        argv: process.argv.slice(1),
      },
    });
    if (crashAfterMs > 0) {
      setTimeout(() => process.exit(17), crashAfterMs);
    }
    return;
  }
  if (method === "test/echo") {
    send({ jsonrpc: "2.0", id, result: { echo: params, pid: process.pid } });
    return;
  }
  if (method === "test/hang") {
    // Intentionally do not respond.
    return;
  }
  if (method === "test/crash") {
    setTimeout(() => process.exit(params && params.code ? params.code : 9), 10);
    return;
  }
  if (method === "test/emitAll") {
    const list = (params && params.notifications) || [];
    for (const n of list) {
      send({ jsonrpc: "2.0", method: n.method, params: n.params });
    }
    send({ jsonrpc: "2.0", id, result: { emitted: list.length } });
    return;
  }
  if (method === "v2/subscribe") {
    bumpStat("subscribe", params);
    send({ jsonrpc: "2.0", id, result: { ok: true, topic: params && params.topic } });
    return;
  }
  if (method === "v2/unsubscribe") {
    bumpStat("unsubscribe", params);
    send({ jsonrpc: "2.0", id, result: { ok: true } });
    return;
  }
  if (method === "v2/snapshot") {
    if (!params || typeof params.topic !== "string" || !params.topic.trim()) {
      send({ jsonrpc: "2.0", id, error: { code: -32602, message: "topic must be a non-empty string" } });
      return;
    }
    send({
      jsonrpc: "2.0",
      id,
      result: { topic: params.topic, phase: "idle", seq: 0, logEpoch: 0, revision: 0 },
    });
    return;
  }
  if (method === "v2/command") {
    bumpStat("command", params);
    if (params && params.payload && params.payload.failTimes && failNextCmdCount < params.payload.failTimes) {
      failNextCmdCount += 1;
      send({ jsonrpc: "2.0", id, error: { code: -32000, message: "transient failure" } });
      return;
    }
    send({
      jsonrpc: "2.0",
      id,
      result: {
        type: "ack",
        protocolVersion: "2.0",
        commandId: params && params.commandId,
        status: "accepted",
      },
    });
    return;
  }
  send({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found: " + method } });
}
`;

  fs.writeFileSync(scriptPath, source, "utf8");
  return {
    scriptPath,
    counterFile,
    readStats() {
      try {
        return JSON.parse(fs.readFileSync(counterFile, "utf8"));
      } catch {
        return { spawns: 0, initializes: 0, subscribes: [], commands: [], unsubscribes: [] };
      }
    },
  };
}

// ---------------------------------------------------------------------------
// 1. RpcClient
// ---------------------------------------------------------------------------

test("RpcClient: strict LF framing, multicast notifications, timeout, abort, and close reject", async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const written = [];
  output.on("data", (chunk) => written.push(chunk.toString("utf8")));

  const errors = [];
  const client = createRpcClient({
    input,
    output,
    defaultTimeoutMs: 500,
    onError: (err, meta) => errors.push({ err, meta }),
  });

  // Multicast notifications
  const receivedA = [];
  const receivedB = [];
  const receivedAny = [];
  const offA = client.on("session/event", (p) => receivedA.push(p));
  client.on("session/event", (p) => receivedB.push(p));
  client.onAny((m, p) => receivedAny.push({ m, p }));

  // Malformed line invokes onError without breaking subsequent frames
  input.write("not json\n");
  // Split UTF-8 multi-byte notification across chunk boundaries
  const fullFrame = Buffer.from(
    encodeNdjsonFrame({ jsonrpc: "2.0", method: "session/event", params: { text: "你好 world  " } }),
    "utf8"
  );
  input.write(fullFrame.subarray(0, 12));
  input.write(fullFrame.subarray(12, 42));
  input.write(fullFrame.subarray(42));

  assert.equal(errors.length, 1);
  assert.equal(receivedA.length, 1);
  assert.equal(receivedB.length, 1);
  assert.equal(receivedA[0].text, "你好 world  ");
  assert.equal(receivedAny[0].m, "session/event");

  offA();
  input.write(encodeNdjsonFrame({ jsonrpc: "2.0", method: "session/event", params: { text: "second" } }));
  assert.equal(receivedA.length, 1);
  assert.equal(receivedB.length, 2);

  // Request + response + JSON-RPC error
  const reqPromise = client.request("ping", { n: 1 });
  const sent = JSON.parse(written[0]);
  assert.equal(written[0].endsWith("\n"), true);
  assert.equal(sent.method, "ping");
  input.write(encodeNdjsonFrame({ jsonrpc: "2.0", id: sent.id, result: { pong: 1 } }));
  assert.deepEqual(await reqPromise, { pong: 1 });

  const errPromise = client.request("boom", {});
  const sentErr = JSON.parse(written[1]);
  input.write(
    encodeNdjsonFrame({
      jsonrpc: "2.0",
      id: sentErr.id,
      error: { code: -32601, message: "nope", data: { detail: 7 } },
    })
  );
  await assert.rejects(errPromise, (err) => {
    assert.equal(err.code, -32601);
    assert.deepEqual(err.data, { detail: 7 });
    return true;
  });

  // Timeout cleanup
  await assert.rejects(
    client.request("slow", {}, { timeoutMs: 30 }),
    (err) => err.code === "RPC_TIMEOUT"
  );
  assert.equal(client.pendingCount, 0);

  // AbortSignal cancellation
  const ac = new AbortController();
  const abortPromise = client.request("abortable", {}, { signal: ac.signal, timeoutMs: 5000 });
  ac.abort(new Error("cancelled by user"));
  await assert.rejects(abortPromise, /cancelled by user/);
  assert.equal(client.pendingCount, 0);

  // Close rejects all pending requests
  const pending1 = client.request("p1", {}, { timeoutMs: 5000 });
  const pending2 = client.request("p2", {}, { timeoutMs: 5000 });
  assert.equal(client.pendingCount, 2);
  client.close(new Error("engine closed"));
  await assert.rejects(pending1, /engine closed/);
  await assert.rejects(pending2, /engine closed/);
  assert.equal(client.pendingCount, 0);
  assert.equal(client.isClosed, true);
});

// ---------------------------------------------------------------------------
// 2. resolveCliPath priority
// ---------------------------------------------------------------------------

test("resolveCliPath follows documented resolution priority", () => {
  const testDir = path.dirname(fileURLToPath(import.meta.url));
  const repoBundle = path.resolve(testDir, "../../cli/dist/openzcode.cjs");
  const releaseBundle = path.resolve(testDir, "../../openzcode.cjs");
  const sourceFallback = path.resolve(testDir, "../../cli/src/index.js");

  assert.equal(resolveCliPath({ cliPath: "/custom/cli.cjs", env: { OPENZCODE_CLI_PATH: "/env/cli.cjs" } }), "/custom/cli.cjs");
  assert.equal(resolveCliPath({ env: { OPENZCODE_CLI_PATH: "/env/cli.cjs" } }), "/env/cli.cjs");
  assert.equal(resolveCliPath({ env: {}, existsSync: (p) => p === repoBundle }), repoBundle);
  assert.equal(resolveCliPath({ env: {}, existsSync: (p) => p === releaseBundle }), releaseBundle);
  assert.equal(
    resolveCliPath({
      env: {},
      resourcesPath: "/app/Resources",
      existsSync: (p) => p === path.join("/app/Resources", "openzcode.cjs"),
    }),
    path.join("/app/Resources", "openzcode.cjs")
  );
  assert.equal(resolveCliPath({ env: {}, existsSync: () => false }), sourceFallback);
});

// ---------------------------------------------------------------------------
// 3. RuntimeHandle
// ---------------------------------------------------------------------------

test("RuntimeHandle: single initialize, workspace mkdir, ELECTRON_RUN_AS_NODE, notification forwarding, and v2 helpers", async () => {
  const root = makeTempDir();
  try {
    const ws = path.join(root, "nested", "workspace");
    const mock = writeMockCliScript(root);
    const events = [];
    const statuses = [];
    const genericNotifications = [];

    const handle = new RuntimeHandle({
      workspacePath: ws,
      cliPath: mock.scriptPath,
      useElectronAsNode: true,
      onEvent: (method, params) => events.push({ method, params }),
      onStatus: (status) => statuses.push(status),
    });
    handle.onNotification((method, params) => genericNotifications.push({ method, params }));

    try {
      const [initA, initB] = await Promise.all([handle.start(), handle.start()]);
      assert.deepEqual(initA, initB);
      assert.equal(fs.existsSync(ws), true);
      assert.equal(initA.electronAsNode, "1");
      assert.deepEqual(initA.argv, [mock.scriptPath, "app-server", "--stdio"]);

      const stats = mock.readStats();
      assert.equal(stats.spawns, 1);
      assert.equal(stats.initializes, 1); // Fixes double initialize bug!

      // Forward all required notifications
      const notifications = DEFAULT_FORWARDED_NOTIFICATIONS.map((method, idx) => ({
        method,
        params: { idx, method },
      }));
      await handle.request("test/emitAll", { notifications });
      assert.deepEqual(
        events.map((e) => e.method),
        Array.from(DEFAULT_FORWARDED_NOTIFICATIONS)
      );
      assert.deepEqual(
        genericNotifications.map((e) => e.method),
        Array.from(DEFAULT_FORWARDED_NOTIFICATIONS)
      );

      // Convenience v2 RPC methods
      await handle.subscribe({ topic: TOPICS.conversationTopic("s1") });
      const ack = await handle.sendCommand({
        protocolVersion: "2.0",
        commandId: "cmd_1",
        clientId: "c1",
        sessionId: "s1",
        type: "sendText",
        payload: { text: "hello" },
      });
      assert.equal(ack.status, "accepted");
      assert.equal(ack.commandId, "cmd_1");

      const snap = await handle.snapshot("s1");
      assert.equal(snap.topic, TOPICS.conversationTopic("s1"));
      const indexTopic = TOPICS.sessionsIndexTopic(ws);
      const indexSnap = await handle.snapshot(indexTopic);
      assert.equal(indexSnap.topic, indexTopic);

      await handle.unsubscribe({ topic: TOPICS.conversationTopic("s1") });
    } finally {
      await handle.shutdown();
    }

    assert.equal(handle.isReady, false);
    assert.equal(statuses.some((s) => s.state === "ready"), true);
    assert.equal(statuses.some((s) => s.state === "stopped"), true);

    const finalStats = mock.readStats();
    assert.equal(finalStats.subscribes.length, 1);
    assert.equal(finalStats.commands.length, 1);
    assert.equal(finalStats.unsubscribes.length, 1);
  } finally {
    cleanupDir(root);
  }
});

test("RuntimeHandle: rejects pending request on crash and reconnects with exponential backoff", async () => {
  const root = makeTempDir();
  try {
    const ws = path.join(root, "ws");
    const mock = writeMockCliScript(root);
    const statuses = [];
    const reconnects = [];

    const handle = new RuntimeHandle({
      workspacePath: ws,
      cliPath: mock.scriptPath,
      restartBaseDelayMs: 40,
      restartMaxDelayMs: 120,
      maxRestartAttempts: 2,
      healthyResetMs: 5000,
      onStatus: (s) => statuses.push(s),
    });
    handle.onReconnect((info) => reconnects.push(info));

    try {
      await handle.start();
      const firstPid = handle.pid;

      const pending = handle.request("test/hang", {}, { timeoutMs: 10000 });
      // Trigger crash directly via mock RPC (no response sent for test/crash)
      handle.rpc.notify("test/crash", { code: 7 });

      await assert.rejects(pending, /CLI engine exited|terminated|closed|stream ended/i);

      await waitFor(() => reconnects.length === 1 && handle.isReady, {
        timeoutMs: 3000,
        message: "Expected runtime handle to reconnect after crash",
      });

      assert.notEqual(handle.pid, firstPid);
      const restartEvents = statuses.filter((s) => s.state === "restarting");
      assert.equal(restartEvents.length, 1);
      assert.equal(restartEvents[0].delay, 40);

      // Crash again -> second attempt (delay 80ms)
      handle.rpc.notify("test/crash", { code: 7 });
      await waitFor(() => reconnects.length === 2 && handle.isReady, {
        timeoutMs: 3000,
        message: "Expected second reconnect",
      });
      const restartEvents2 = statuses.filter((s) => s.state === "restarting");
      assert.equal(restartEvents2.length, 2);
      assert.equal(restartEvents2[1].delay, 80);

      // Crash a third time -> exhausted!
      handle.rpc.notify("test/crash", { code: 7 });
      await waitFor(() => statuses.some((s) => s.state === "restart_exhausted"), {
        timeoutMs: 3000,
        message: "Expected restart_exhausted after maxRestartAttempts",
      });
    } finally {
      await handle.shutdown();
    }
    assert.equal(mock.readStats().initializes, 3);
  } finally {
    cleanupDir(root);
  }
});

test("RuntimeHandle: killChild SIGKILL fallback kills a child that ignores SIGTERM", async () => {
  const root = makeTempDir();
  try {
    const ws = path.join(root, "ws-sigkill");
    const mock = writeMockCliScript(root, { ignoreSigterm: true });

    const handle = new RuntimeHandle({
      workspacePath: ws,
      cliPath: mock.scriptPath,
      killGraceMs: 120,
    });

    try {
      await handle.start();
      const child = handle.proc;
      assert.ok(child && child.pid);

      const exitPromise = new Promise((resolve) => {
        child.once("exit", (code, signal) => resolve({ code, signal }));
      });

      handle.killChild();
      // this.proc is cleared immediately, yet saved local `child` ref still receives SIGKILL.
      assert.equal(handle.proc, null);

      const exitInfo = await Promise.race([
        exitPromise,
        delay(2000).then(() => {
          throw new Error("Child ignoring SIGTERM was not killed by SIGKILL fallback");
        }),
      ]);

      if (process.platform === "win32") {
        // Windows does not support catchable POSIX SIGTERM: child.kill("SIGTERM")
        // invokes TerminateProcess immediately and reports signal "SIGTERM".
        assert.ok(
          exitInfo.signal === "SIGTERM" || exitInfo.signal === "SIGKILL",
          `Expected forced termination signal on Windows, got ${JSON.stringify(exitInfo)}`
        );
      } else {
        assert.equal(exitInfo.signal, "SIGKILL");
      }
    } finally {
      await handle.shutdown();
    }
  } finally {
    cleanupDir(root);
  }
});

test("RuntimeHandle: killChild escalates SIGTERM -> SIGKILL using saved local child ref", async () => {
  const signals = [];
  const fakeChild = new EventEmitter();
  fakeChild.pid = 99999;
  fakeChild.exitCode = null;
  fakeChild.signalCode = null;
  fakeChild.kill = (sig) => {
    signals.push(sig);
    if (sig === "SIGKILL") {
      fakeChild.signalCode = "SIGKILL";
      fakeChild.emit("exit", null, "SIGKILL");
    }
    return true;
  };

  const handle = new RuntimeHandle({
    workspacePath: os.tmpdir(),
    killGraceMs: 40,
  });
  handle.proc = fakeChild;
  handle.ready = true;

  handle.killChild();
  assert.equal(handle.proc, null);
  assert.deepEqual(signals, ["SIGTERM"]);

  await waitFor(() => signals.includes("SIGKILL"), {
    timeoutMs: 1000,
    message: "Expected SIGKILL escalation after killGraceMs",
  });
  assert.deepEqual(signals, ["SIGTERM", "SIGKILL"]);
});

// ---------------------------------------------------------------------------
// 4. WorkspaceProcessPool
// ---------------------------------------------------------------------------

test("WorkspaceProcessPool: multi-workspace isolation, concurrent acquire coalesce, keepWarmMs reuse and expiry, shutdownAll", async () => {
  const root = makeTempDir();
  try {
    const wsA = path.join(root, "ws-a");
    const wsB = path.join(root, "ws-b");
    const mock = writeMockCliScript(root);

    let createdCount = 0;
    const pool = new WorkspaceProcessPool({
      keepWarmMs: 150,
      createHandle: (scope) => {
        createdCount += 1;
        return new RuntimeHandle({
          scope,
          cliPath: mock.scriptPath,
          killGraceMs: 200,
        });
      },
    });

    // Concurrent acquires on equivalent normalized paths spawn only ONCE
    const [leaseA1, leaseA2] = await Promise.all([
      pool.acquire(wsA),
      pool.acquire({ kind: "local", workspacePath: wsA + "/./sub/.." }),
    ]);
    assert.equal(createdCount, 1);
    assert.equal(leaseA1.handle, leaseA2.handle);
    assert.equal(leaseA1.workspaceKey, leaseA2.workspaceKey);
    assert.equal(pool.get(wsA).refCount, 2);

    // Double release on same lease is idempotent
    leaseA1.release();
    leaseA1.release();
    assert.equal(pool.get(wsA).refCount, 1);

    // Acquiring workspace B does NOT kill workspace A
    const leaseB = await pool.acquire(wsB);
    assert.equal(createdCount, 2);
    assert.notEqual(leaseA2.handle.pid, leaseB.handle.pid);
    assert.equal(leaseA2.handle.isReady, true);
    assert.equal(leaseB.handle.isReady, true);
    assert.equal(pool.listWorkspaces().length, 2);

    // workspaceIdentity scopes are distinct from path-only scopes
    const wsAWithId = await pool.acquire({ kind: "local", workspacePath: wsA, workspaceIdentity: "remote-id-1" });
    assert.equal(createdCount, 3);
    assert.equal(wsAWithId.workspaceKey, "remote-id-1");

    // Releasing A to 0 enters keepWarm window; re-acquiring cancels teardown and reuses handle
    leaseA2.release();
    assert.equal(pool.get(wsA).refCount, 0);
    assert.equal(pool.get(wsA).keepingWarm, true);

    await delay(50);
    const leaseA3 = await pool.acquire(wsA);
    assert.equal(leaseA3.handle, leaseA1.handle);
    assert.equal(pool.get(wsA).keepingWarm, false);
    assert.equal(createdCount, 3);

    // Releasing A again and waiting past keepWarmMs destroys it cleanly
    leaseA3.release();
    await waitFor(() => !pool.has(wsA), {
      timeoutMs: 1500,
      message: "Expected idle workspace A to expire after keepWarmMs",
    });
    assert.equal(leaseA1.handle.isReady, false);
    // B is still alive
    assert.equal(pool.has(wsB), true);
    assert.equal(leaseB.handle.isReady, true);

    // closeWorkspace removes B explicitly
    assert.equal(await pool.closeWorkspace(wsB), true);
    assert.equal(await pool.closeWorkspace(wsB), false);
    assert.equal(pool.has(wsB), false);

    // shutdownAll tears down remaining workspaces
    await pool.shutdownAll();
    assert.equal(pool.listWorkspaces().length, 0);
  } finally {
    cleanupDir(root);
  }
});

// ---------------------------------------------------------------------------
// 5. SessionDataLayer
// ---------------------------------------------------------------------------

function createFakeHandle() {
  const notificationListeners = new Set();
  const reconnectListeners = new Set();
  const subscribes = [];
  const unsubscribes = [];
  const commands = [];
  let commandHandler = async (env) => ({
    type: "ack",
    protocolVersion: "2.0",
    commandId: env.commandId,
    status: "accepted",
  });
  let subscribeHandler = async (params) => ({ ok: true, topic: params.topic });

  return {
    isReady: true,
    subscribes,
    unsubscribes,
    commands,
    setCommandHandler(fn) {
      commandHandler = fn;
    },
    setSubscribeHandler(fn) {
      subscribeHandler = fn;
    },
    onNotification(fn) {
      notificationListeners.add(fn);
      return () => notificationListeners.delete(fn);
    },
    onReconnect(fn) {
      reconnectListeners.add(fn);
      return () => reconnectListeners.delete(fn);
    },
    emitProjection(frame) {
      for (const fn of notificationListeners) {
        fn("v2/projection", frame);
      }
    },
    emitReconnect() {
      for (const fn of reconnectListeners) {
        fn({ reconnected: true, attempt: 1 });
      }
    },
    async subscribe(params) {
      subscribes.push(params);
      return subscribeHandler(params);
    },
    async unsubscribe(params) {
      unsubscribes.push(params);
      return { ok: true };
    },
    async sendCommand(env) {
      commands.push(env);
      return commandHandler(env);
    },
  };
}

test("SessionDataLayer: snapshot -> deltas -> stale drop -> debounced gap resync -> logEpoch jump -> reconnect -> commandId reuse", async () => {
  const handle = createFakeHandle();
  const layer = new SessionDataLayer({
    handle,
    clientId: "desktop-1",
    resyncDebounceMs: 30,
  });

  const topic = TOPICS.conversationTopic("sess-1");
  const events = [];
  const snap0 = createEmptySnapshot({ sessionId: "sess-1", workspaceScope: "/tmp/ws" });

  // Return initial snapshot frame from subscribe
  handle.setSubscribeHandler(async (params) => {
    if (handle.subscribes.length === 1) {
      return {
        subscriptionId: "sub_init_1",
        frame: createSnapshotFrame({ topic: params.topic, logEpoch: 1, seq: 1, revision: 1, snapshot: snap0 }),
      };
    }
    return { ok: true };
  });

  await layer.subscribe({ sessionId: "sess-1" }, (ev) => events.push(ev));
  assert.equal(layer.getSnapshot("sess-1").seq, 1);
  assert.equal(layer.getSnapshot("sess-1").logEpoch, 1);
  assert.equal(events.length, 1);
  assert.equal(events[0].status, "applied");

  // Consecutive delta frames
  handle.emitProjection(
    createDeltaFrame({
      topic,
      logEpoch: 1,
      fromSeq: 1,
      toSeq: 2,
      revision: 2,
      ops: [{ op: "phase", phase: "running" }, { op: "live_text_append", text: "Hello " }],
    })
  );
  handle.emitProjection(
    createDeltaFrame({
      topic,
      logEpoch: 1,
      fromSeq: 2,
      toSeq: 3,
      revision: 3,
      ops: [{ op: "live_text_append", text: "world" }],
    })
  );
  assert.equal(layer.getSnapshot("sess-1").seq, 3);
  assert.equal(layer.getSnapshot("sess-1").phase, "running");
  assert.equal(layer.getSnapshot("sess-1").liveText, "Hello world");

  // Out-of-order / stale frames silently dropped
  const countBeforeStale = events.length;
  handle.emitProjection(
    createDeltaFrame({
      topic,
      logEpoch: 1,
      fromSeq: 1,
      toSeq: 2,
      revision: 2,
      ops: [{ op: "live_text_append", text: "STALE" }],
    })
  );
  handle.emitProjection(
    createDeltaFrame({
      topic,
      logEpoch: 0,
      fromSeq: 3,
      toSeq: 4,
      revision: 4,
      ops: [{ op: "live_text_append", text: "OLD_EPOCH" }],
    })
  );
  handle.emitProjection(
    createSnapshotFrame({ topic, logEpoch: 1, seq: 2, revision: 2, snapshot: snap0 })
  );
  assert.equal(events.length, countBeforeStale);
  assert.equal(layer.getSnapshot("sess-1").liveText, "Hello world");

  // Seq gap burst debounces into ONE resubscribe without baseSeq/baseLogEpoch and unsubscribes prevSubId
  const subsBeforeGap = handle.subscribes.length;
  handle.setSubscribeHandler(async (params) => {
    const converged = createEmptySnapshot({ sessionId: "sess-1", workspaceScope: "/tmp/ws" });
    converged.liveText = "converged-seq-6";
    return {
      subscriptionId: "sub_gap_2",
      frame: createSnapshotFrame({
        topic: params.topic,
        logEpoch: 1,
        seq: 6,
        revision: 6,
        snapshot: converged,
      }),
    };
  });

  handle.emitProjection(
    createDeltaFrame({ topic, logEpoch: 1, fromSeq: 4, toSeq: 5, revision: 5, ops: [] })
  );
  handle.emitProjection(
    createDeltaFrame({ topic, logEpoch: 1, fromSeq: 5, toSeq: 6, revision: 6, ops: [] })
  );

  await waitFor(() => layer.getSnapshot("sess-1").seq === 6, {
    timeoutMs: 1000,
    message: "Expected snapshot convergence after seq gap",
  });
  assert.equal(handle.subscribes.length, subsBeforeGap + 1);
  assert.equal("baseSeq" in handle.subscribes.at(-1), false);
  assert.equal("baseLogEpoch" in handle.subscribes.at(-1), false);
  assert.equal(layer.getSnapshot("sess-1").liveText, "converged-seq-6");
  assert.equal(events.some((e) => e.status === "need_resync"), true);
  assert.deepEqual(handle.unsubscribes, [{ topic, subscriptionId: "sub_init_1" }]);

  // logEpoch jump triggers resync, converges to epoch 2, and unsubscribes sub_gap_2
  const subsBeforeEpoch = handle.subscribes.length;
  handle.setSubscribeHandler(async (params) => {
    const epochSnap = createEmptySnapshot({ sessionId: "sess-1", workspaceScope: "/tmp/ws" });
    epochSnap.liveText = "epoch-2";
    return {
      subscriptionId: "sub_epoch_3",
      frame: createSnapshotFrame({
        topic: params.topic,
        logEpoch: 2,
        seq: 1,
        revision: 10,
        snapshot: epochSnap,
      }),
    };
  });
  handle.emitProjection(
    createDeltaFrame({ topic, logEpoch: 2, fromSeq: 0, toSeq: 1, revision: 10, ops: [] })
  );
  await waitFor(() => layer.getSnapshot("sess-1").logEpoch === 2, {
    timeoutMs: 1000,
    message: "Expected convergence on logEpoch jump",
  });
  assert.equal(handle.subscribes.length, subsBeforeEpoch + 1);
  assert.equal(layer.getSnapshot("sess-1").liveText, "epoch-2");
  assert.deepEqual(handle.unsubscribes, [
    { topic, subscriptionId: "sub_init_1" },
    { topic, subscriptionId: "sub_gap_2" },
  ]);

  // Reconnect triggers immediate resync for active subscriptions (does NOT unsubscribe stale server sub_epoch_3)
  const subsBeforeReconnect = handle.subscribes.length;
  handle.setSubscribeHandler(async (params) => {
    const reconnectedSnap = createEmptySnapshot({ sessionId: "sess-1", workspaceScope: "/tmp/ws" });
    reconnectedSnap.liveText = "after-reconnect";
    return {
      subscriptionId: "sub_reconnect_1",
      frame: createSnapshotFrame({
        topic: params.topic,
        logEpoch: 2,
        seq: 2,
        revision: 11,
        snapshot: reconnectedSnap,
      }),
    };
  });
  handle.emitReconnect();
  await waitFor(() => layer.getSnapshot("sess-1").liveText === "after-reconnect", {
    timeoutMs: 1000,
    message: "Expected resync after reconnect",
  });
  assert.equal(handle.subscribes.length, subsBeforeReconnect + 1);
  assert.equal("baseSeq" in handle.subscribes.at(-1), false);
  assert.equal(handle.unsubscribes.length, 2);

  // sendCommand auto-populates clientId/commandId and reuses commandId on retries
  let attempts = 0;
  handle.setCommandHandler(async (env) => {
    attempts += 1;
    if (attempts === 1) throw new Error("transient network error");
    return { type: "ack", protocolVersion: "2.0", commandId: env.commandId, status: "accepted" };
  });

  const ack = await layer.sendCommand(
    { sessionId: "sess-1", type: "sendText", payload: { text: "retry me" } },
    { retries: 1 }
  );
  assert.equal(attempts, 2);
  assert.equal(handle.commands.length, 2);
  assert.equal(handle.commands[0].clientId, "desktop-1");
  assert.ok(handle.commands[0].commandId.startsWith("cmd_"));
  assert.equal(handle.commands[0].commandId, handle.commands[1].commandId);
  assert.equal(ack.commandId, handle.commands[0].commandId);

  await layer.unsubscribe(topic);
  assert.equal(handle.unsubscribes.length, 3);
  assert.deepEqual(handle.unsubscribes.at(-1), { topic, subscriptionId: "sub_reconnect_1" });
  layer.dispose();
});

// ---------------------------------------------------------------------------
// 6. platform-service
// ---------------------------------------------------------------------------

test("platform-service: path traversal and symlink escapes are blocked", () => {
  const root = makeTempDir();
  try {
    const ws = path.join(root, "ws");
    const outside = path.join(root, "ws-outside");
    fs.mkdirSync(path.join(ws, "sub"), { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(ws, "ok.txt"), "ok");
    fs.writeFileSync(path.join(outside, "secret.txt"), "secret");

    // Symlinks pointing outside
    fs.symlinkSync(path.join(outside, "secret.txt"), path.join(ws, "escape-file.txt"));
    fs.symlinkSync(outside, path.join(ws, "escape-dir"));
    fs.symlinkSync(path.join(outside, "missing-outside.txt"), path.join(ws, "dangling-escape.txt"));
    // Symlink pointing inside
    fs.symlinkSync(path.join(ws, "ok.txt"), path.join(ws, "internal-link.txt"));

    assert.equal(resolveSafeWorkspacePath(ws, "ok.txt"), path.join(fs.realpathSync(ws), "ok.txt"));
    assert.equal(resolveSafeWorkspacePath(ws, "sub/new-file.txt"), path.join(fs.realpathSync(ws), "sub", "new-file.txt"));
    assert.equal(resolveSafeWorkspacePath(ws, "internal-link.txt"), path.join(fs.realpathSync(ws), "ok.txt"));

    for (const bad of [
      "../ws-outside/secret.txt",
      "sub/../../ws-outside/secret.txt",
      path.join(outside, "secret.txt"),
      "escape-file.txt",
      "escape-dir/secret.txt",
      "escape-dir/nonexistent.txt",
      "dangling-escape.txt",
      "bad\0name.txt",
    ]) {
      assert.throws(
        () => resolveSafeWorkspacePath(ws, bad),
        (err) => err && (err.code === "PATH_OUTSIDE_WORKSPACE" || err.code === "INVALID_PATH"),
        `Expected rejection for ${bad}`
      );
    }
  } finally {
    cleanupDir(root);
  }
});

test("platform-service: fsList filters .git/node_modules and fsRead handles truncation and binary detection", async () => {
  const root = makeTempDir();
  try {
    const ws = path.join(root, "ws");
    const outside = path.join(root, "outside");
    fs.mkdirSync(path.join(ws, ".git"), { recursive: true });
    fs.mkdirSync(path.join(ws, "node_modules", "pkg"), { recursive: true });
    fs.mkdirSync(path.join(ws, "src"), { recursive: true });
    fs.mkdirSync(outside, { recursive: true });

    fs.writeFileSync(path.join(ws, ".git", "HEAD"), "ref: refs/heads/main\n");
    fs.writeFileSync(path.join(ws, "node_modules", "pkg", "index.js"), "module.exports = 1;");
    fs.writeFileSync(path.join(ws, ".hidden"), "secret");
    fs.writeFileSync(path.join(ws, "src", "app.js"), "console.log('hi');\n");
    fs.writeFileSync(path.join(ws, "utf8.txt"), "你好世界abc");
    fs.writeFileSync(path.join(ws, "bin.dat"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));
    fs.writeFileSync(path.join(outside, "leak.txt"), "nope");
    fs.symlinkSync(path.join(outside, "leak.txt"), path.join(ws, "leak.txt"));
    fs.symlinkSync(ws, path.join(ws, "src", "loop"));

    const listed = await fsList({ workspacePath: ws, depth: 3 });
    const paths = listed.entries.map((e) => e.path);
    assert.ok(paths.includes("src"));
    assert.ok(paths.includes("src/app.js"));
    assert.ok(!paths.some((p) => p.includes(".git")));
    assert.ok(!paths.some((p) => p.includes("node_modules")));
    assert.ok(!paths.includes(".hidden"));
    assert.ok(!paths.includes("leak.txt"));

    const withHidden = await fsList({ workspacePath: ws, depth: 1, includeHidden: true });
    assert.ok(withHidden.entries.some((e) => e.path === ".hidden"));
    assert.ok(!withHidden.entries.some((e) => e.path === ".git"));
    assert.ok(!withHidden.entries.some((e) => e.path === "node_modules"));

    const limited = await fsList({ workspacePath: ws, depth: 3, maxEntries: 2 });
    assert.equal(limited.entries.length, 2);
    assert.equal(limited.truncated, true);

    // UTF-8 boundary-safe truncation ("你好世界" = 12 bytes; cap at 7 -> "你好" = 6 bytes, no U+FFFD)
    const trunc = await fsRead({ workspacePath: ws, path: "utf8.txt", maxBytes: 7 });
    assert.equal(trunc.isBinary, false);
    assert.equal(trunc.truncated, true);
    assert.equal(trunc.content, "你好");
    assert.equal(trunc.content.includes("\uFFFD"), false);

    // Binary detection
    const bin = await fsRead({ workspacePath: ws, path: "bin.dat" });
    assert.equal(bin.isBinary, true);
    assert.equal(bin.content, "");
    assert.equal(bin.size, 6);
  } finally {
    cleanupDir(root);
  }
});

test("platform-service: gitStatus/gitDiff on real git repo, non-git degradation, and PLATFORM_METHODS dispatcher", async () => {
  const root = makeTempDir();
  try {
    const nonGit = path.join(root, "plain");
    fs.mkdirSync(nonGit, { recursive: true });
    const plainStatus = await gitStatus({ workspacePath: nonGit });
    assert.deepEqual(plainStatus, { isRepo: false, branch: null, ahead: 0, behind: 0, files: [] });
    const plainDiff = await gitDiff({ workspacePath: nonGit });
    assert.equal(plainDiff.isRepo, false);
    assert.equal(plainDiff.diff, "");

    const repo = path.join(root, "repo");
    fs.mkdirSync(repo, { recursive: true });
    const git = (...args) =>
      execFileSync("git", args, {
        cwd: repo,
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "Test",
          GIT_AUTHOR_EMAIL: "test@example.com",
          GIT_COMMITTER_NAME: "Test",
          GIT_COMMITTER_EMAIL: "test@example.com",
        },
        encoding: "utf8",
      });

    git("init", "-b", "main");
    fs.writeFileSync(path.join(repo, "a.txt"), "line1\n");
    fs.writeFileSync(path.join(repo, "b.txt"), "beta1\n");
    git("add", ".");
    git("commit", "-m", "init");

    // Create staged change, unstaged change, and untracked file
    fs.writeFileSync(path.join(repo, "a.txt"), "line1\nline2-staged\n");
    git("add", "a.txt");
    fs.writeFileSync(path.join(repo, "a.txt"), "line1\nline2-staged\nline3-unstaged\n");
    fs.writeFileSync(path.join(repo, "b.txt"), "beta1\nbeta2\n");
    fs.writeFileSync(path.join(repo, "c.txt"), "untracked\n");

    const status = await gitStatus({ workspacePath: repo });
    assert.equal(status.isRepo, true);
    assert.equal(status.branch, "main");
    const byPath = new Map(status.files.map((f) => [f.path, f]));
    assert.equal(byPath.get("a.txt").status, "MM");
    assert.equal(byPath.get("b.txt").status, " M");
    assert.equal(byPath.get("c.txt").untracked, true);

    const unstagedDiff = await gitDiff({ workspacePath: repo });
    assert.equal(unstagedDiff.isRepo, true);
    assert.equal(unstagedDiff.staged, false);
    assert.ok(unstagedDiff.diff.includes("+line3-unstaged"));
    assert.ok(unstagedDiff.diff.includes("+beta2"));

    const stagedDiff = await gitDiff({ workspacePath: repo, staged: true });
    assert.equal(stagedDiff.staged, true);
    assert.ok(stagedDiff.diff.includes("+line2-staged"));
    assert.ok(!stagedDiff.diff.includes("+line3-unstaged"));

    const singleFileDiff = await gitDiff({ workspacePath: repo, path: "b.txt" });
    assert.equal(singleFileDiff.path, "b.txt");
    assert.ok(singleFileDiff.diff.includes("+beta2"));
    assert.ok(!singleFileDiff.diff.includes("a.txt"));

    await assert.rejects(
      gitDiff({ workspacePath: repo, path: "../plain" }),
      (err) => err.code === "PATH_OUTSIDE_WORKSPACE"
    );

    // Dispatcher enforces bound workspacePath and handles PLATFORM_METHODS
    const service = createPlatformService({
      workspacePath: repo,
      getAppState: async () => ({ ready: true }),
    });
    const readViaService = await service.call(PLATFORM_METHODS.FS_READ, {
      workspacePath: nonGit, // Attempt to override bound workspace must be ignored!
      path: "c.txt",
    });
    assert.equal(readViaService.content, "untracked\n");

    const appState = await service.call(PLATFORM_METHODS.APP_STATE);
    assert.deepEqual(appState, { ready: true });

    await assert.rejects(
      service.call(PLATFORM_METHODS.TERMINAL_CREATE),
      (err) => err.code === "NOT_IMPLEMENTED"
    );
    await assert.rejects(
      service.call("does/not-exist"),
      (err) => err.code === "METHOD_NOT_FOUND" && err.rpcCode === -32601
    );
  } finally {
    cleanupDir(root);
  }
});

// ---------------------------------------------------------------------------
// 7. TerminalManager
// ---------------------------------------------------------------------------

test("TerminalManager: pipe mode create/write/resize/list/kill, TERM=xterm-256color, and killAll cleanup", async () => {
  const root = makeTempDir();
  try {
    const ws = path.join(root, "ws");
    const sub = path.join(ws, "sub");
    fs.mkdirSync(sub, { recursive: true });

    const manager = new TerminalManager({
      workspacePath: ws,
      ptyModule: null, // Force pipe fallback deterministically.
      killGraceMs: 150,
    });

    const dataChunks = [];
    const exits = [];
    manager.onData((ev) => dataChunks.push(ev));
    manager.onExit((ev) => exits.push(ev));

    const created = manager.create({ cwd: "sub", cols: 100, rows: 30 });
    assert.ok(created.terminalId.startsWith("term_"));
    assert.ok(Number.isInteger(created.pid) && created.pid > 0);
    assert.equal(created.cwd, fs.realpathSync(sub));
    assert.equal(created.mode, "pipe");
    assert.equal(manager.list().length, 1);

    const resized = manager.resize({ terminalId: created.terminalId, cols: 120, rows: 40 });
    assert.equal(resized.cols, 120);
    assert.equal(resized.rows, 40);
    assert.equal(resized.mode, "pipe");
    assert.equal(resized.resized, false);

    const cmd = process.platform === "win32" ? "echo HELLO_TERM & echo %TERM%\r\n" : "echo HELLO_TERM:$TERM\n";
    manager.write({ terminalId: created.terminalId, data: cmd });

    await waitFor(
      () => dataChunks.filter((c) => c.terminalId === created.terminalId).map((c) => c.data).join("").includes("HELLO_TERM"),
      { timeoutMs: 4000, message: "Expected terminal stdout output" }
    );
    const out = dataChunks.filter((c) => c.terminalId === created.terminalId).map((c) => c.data).join("");
    assert.ok(out.includes("xterm-256color"), `Expected TERM=xterm-256color in output: ${out}`);

    manager.kill({ terminalId: created.terminalId });
    await waitFor(() => exits.some((e) => e.terminalId === created.terminalId), {
      timeoutMs: 3000,
      message: "Expected terminal exit event after kill",
    });
    assert.equal(manager.list().length, 0);

    // Spawn two terminals and ensure killAll tears down all of them cleanly.
    const t1 = manager.create({ cwd: "." });
    const t2 = manager.create({ cwd: "sub" });
    assert.equal(manager.list().length, 2);
    await manager.killAll();
    assert.equal(manager.list().length, 0);
    assert.ok(exits.some((e) => e.terminalId === t1.terminalId));
    assert.ok(exits.some((e) => e.terminalId === t2.terminalId));
  } finally {
    cleanupDir(root);
  }
});

test("TerminalManager: cwd escapes blocked, owner/workspace isolation enforced, and pty mode fallback", async () => {
  const root = makeTempDir();
  try {
    const wsA = path.join(root, "ws-a");
    const wsB = path.join(root, "ws-b");
    fs.mkdirSync(wsA, { recursive: true });
    fs.mkdirSync(wsB, { recursive: true });
    fs.symlinkSync(wsB, path.join(wsA, "escape-link"));

    const manager = new TerminalManager({ workspacePath: wsA, ptyModule: null, killGraceMs: 100 });
    try {
      for (const badCwd of ["../ws-b", wsB, "escape-link", "bad\0dir"]) {
        assert.throws(
          () => manager.create({ cwd: badCwd }),
          (err) => err && (err.code === "PATH_OUTSIDE_WORKSPACE" || err.code === "INVALID_PATH"),
          `Expected cwd rejection for ${badCwd}`
        );
      }

      // Calling create with workspacePath override must still stay locked to wsA.
      const tA = manager.create({ workspacePath: wsB, ownerId: "owner-a" });
      assert.equal(tA.cwd, fs.realpathSync(wsA));
      assert.equal(manager.list({ ownerId: "owner-b" }).length, 0);
      assert.equal(manager.list({ ownerId: "owner-a" }).length, 1);

      assert.throws(
        () => manager.write({ terminalId: tA.terminalId, data: "hi\n", ownerId: "owner-b" }),
        (err) => err && err.code === "TERMINAL_NOT_FOUND"
      );
      assert.throws(
        () => manager.resize({ terminalId: tA.terminalId, cols: 90, rows: 30, ownerId: "owner-b" }),
        (err) => err && err.code === "TERMINAL_NOT_FOUND"
      );
      assert.throws(
        () => manager.kill({ terminalId: tA.terminalId, ownerId: "owner-b" }),
        (err) => err && err.code === "TERMINAL_NOT_FOUND"
      );
      assert.throws(
        () => manager.write({ terminalId: tA.terminalId, data: "hi\n", workspacePath: wsB }),
        (err) => err && err.code === "TERMINAL_NOT_FOUND"
      );
    } finally {
      await manager.killAll();
    }

    // Mock node-pty happy path.
    const ptyCalls = { resize: [], write: [], killed: 0 };
    const mockPty = {
      spawn() {
        let onDataCb = null;
        let onExitCb = null;
        return {
          pid: 42424,
          onData(cb) { onDataCb = cb; },
          onExit(cb) { onExitCb = cb; },
          write(d) {
            ptyCalls.write.push(d);
            if (onDataCb) onDataCb(`PTY:${d}`);
          },
          resize(c, r) { ptyCalls.resize.push({ c, r }); },
          kill() {
            ptyCalls.killed += 1;
            if (onExitCb) onExitCb({ exitCode: 0, signal: 0 });
          },
        };
      },
    };
    const ptyManager = new TerminalManager({ workspacePath: wsA, ptyModule: mockPty });
    const ptyData = [];
    ptyManager.onData((ev) => ptyData.push(ev.data));
    const pt = ptyManager.create({ cols: 80, rows: 24 });
    assert.equal(pt.mode, "pty");
    assert.equal(pt.pid, 42424);
    ptyManager.write({ terminalId: pt.terminalId, data: "ls" });
    assert.deepEqual(ptyData, ["PTY:ls"]);
    const rz = ptyManager.resize({ terminalId: pt.terminalId, cols: 132, rows: 43 });
    assert.equal(rz.resized, true);
    assert.deepEqual(ptyCalls.resize, [{ c: 132, r: 43 }]);
    await ptyManager.killAll();
    assert.equal(ptyCalls.killed, 1);

    // Broken node-pty spawn smoothly falls back to pipe mode.
    const fallbackManager = new TerminalManager({
      workspacePath: wsA,
      ptyModule: { spawn() { throw new Error("pty unavailable"); } },
      killGraceMs: 100,
    });
    try {
      const fb = fallbackManager.create({});
      assert.equal(fb.mode, "pipe");
    } finally {
      await fallbackManager.killAll();
    }

    // createPlatformService lazy owned terminalManager + dispose()
    const svc = createPlatformService({ workspacePath: wsA, terminalManager: true });
    try {
      const created = await svc.call(PLATFORM_METHODS.TERMINAL_CREATE, { cwd: "." });
      assert.ok(created.terminalId);
      const listed = await svc.call("terminal/list");
      assert.equal(listed.terminals.length, 1);
      await svc.call(PLATFORM_METHODS.TERMINAL_RESIZE, {
        terminalId: created.terminalId,
        cols: 90,
        rows: 25,
      });
      await svc.call(PLATFORM_METHODS.TERMINAL_WRITE, {
        terminalId: created.terminalId,
        data: process.platform === "win32" ? "echo ok\r\n" : "echo ok\n",
      });
      await svc.call(PLATFORM_METHODS.TERMINAL_KILL, { terminalId: created.terminalId });
    } finally {
      await svc.dispose();
    }
  } finally {
    cleanupDir(root);
  }
});

// ---------------------------------------------------------------------------
// 8. Phase B Local Platform Methods (fs CRUD/search & git branch/stage/commit/log)
// ---------------------------------------------------------------------------

test("fsWrite/fsMkdir/fsRename/fsDelete/fsSearch enforce workspace containment and handle symlink safety", async () => {
  const root = makeTempDir();
  const ws = path.join(root, "ws");
  const outside = path.join(root, "outside");
  fs.mkdirSync(ws, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(outside, "secret.txt"), "secret");

  try {
    // mkdir + write + overwrite=false guard
    const mk = await fsMkdir({ workspacePath: ws, path: "src/utils" });
    assert.equal(mk.ok, true);
    assert.equal(mk.path, "src/utils");

    const w1 = await fsWrite({ workspacePath: ws, path: "src/utils/math.ts", content: "export const x = 1;\n" });
    assert.equal(w1.ok, true);
    assert.equal(w1.size, Buffer.byteLength("export const x = 1;\n"));

    await assert.rejects(
      fsWrite({ workspacePath: ws, path: "src/utils/math.ts", content: "nope", overwrite: false }),
      (err) => err.code === "EEXIST"
    );

    // Search excludes node_modules / .git / escaping symlinks
    fs.mkdirSync(path.join(ws, "node_modules"), { recursive: true });
    fs.writeFileSync(path.join(ws, "node_modules", "math.js"), "ignored");
    if (process.platform !== "win32") {
      fs.symlinkSync(path.join(outside, "secret.txt"), path.join(ws, "escape.txt"));
    }
    const found = await fsSearch({ workspacePath: ws, query: "math" });
    assert.deepEqual(found.entries.map((e) => e.path), ["src/utils/math.ts"]);
    const foundSecret = await fsSearch({ workspacePath: ws, query: "escape" });
    assert.equal(foundSecret.entries.length, 0);

    // Rename inside workspace
    const rn = await fsRename({ workspacePath: ws, from: "src/utils/math.ts", to: "src/utils/calc.ts" });
    assert.equal(rn.to, "src/utils/calc.ts");
    assert.equal(fs.existsSync(path.join(ws, "src/utils/calc.ts")), true);

    // Block root delete & traversal
    await assert.rejects(fsDelete({ workspacePath: ws, path: "." }), (err) => err.code === "INVALID_PATH");
    await assert.rejects(fsWrite({ workspacePath: ws, path: "../outside/pwn.txt", content: "bad" }), (err) => err.code === "PATH_OUTSIDE_WORKSPACE");
    await assert.rejects(fsRename({ workspacePath: ws, from: "src/utils/calc.ts", to: "../outside/moved.ts" }), (err) => err.code === "PATH_OUTSIDE_WORKSPACE");

    // Delete file & directory safely
    await fsDelete({ workspacePath: ws, path: "src/utils/calc.ts" });
    assert.equal(fs.existsSync(path.join(ws, "src/utils/calc.ts")), false);
    await fsDelete({ workspacePath: ws, path: "src/utils" });
    assert.equal(fs.existsSync(path.join(ws, "src/utils")), false);
  } finally {
    cleanupDir(root);
  }
});

test("gitBranches/gitCheckout/gitStage/gitUnstage/gitCommit/gitLog handle unborn HEAD, validation, and DAG", async () => {
  const root = makeTempDir();
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo, { recursive: true });
  const git = (...args) =>
    execFileSync("git", args, {
      cwd: repo,
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "OpenZCode Test",
        GIT_AUTHOR_EMAIL: "test@openzcode.local",
        GIT_COMMITTER_NAME: "OpenZCode Test",
        GIT_COMMITTER_EMAIL: "test@openzcode.local",
      },
      encoding: "utf8",
    });

  try {
    git("init", "-b", "main");
    git("config", "user.name", "OpenZCode Test");
    git("config", "user.email", "test@openzcode.local");
    fs.writeFileSync(path.join(repo, "a.txt"), "hello\n");

    // Unborn HEAD stage & unstage
    await gitStage({ workspacePath: repo, paths: ["a.txt"] });
    const st1 = await gitStatus({ workspacePath: repo });
    assert.equal(st1.files.some((f) => f.path === "a.txt" && f.index === "A"), true);

    await gitUnstage({ workspacePath: repo, paths: ["a.txt"] });
    const st2 = await gitStatus({ workspacePath: repo });
    assert.equal(st2.files.some((f) => f.path === "a.txt" && f.untracked), true);

    // Stage all & commit
    await gitStage({ workspacePath: repo, all: true });
    const c1 = await gitCommit({ workspacePath: repo, message: "feat: initial" });
    assert.equal(c1.ok, true);
    assert.ok(c1.hash);

    // Validation guards
    await assert.rejects(gitCheckout({ workspacePath: repo, branch: "--evil", create: true }), (err) => err.code === "INVALID_BRANCH");
    await assert.rejects(gitCheckout({ workspacePath: repo, branch: "bad..name", create: true }), (err) => err.code === "INVALID_BRANCH");
    await assert.rejects(gitCheckout({ workspacePath: repo, branch: "foo.lock", create: true }), (err) => err.code === "INVALID_BRANCH");
    await assert.rejects(gitCommit({ workspacePath: repo, message: "   " }), (err) => err.code === "INVALID_MESSAGE");

    // Create branch, commit, inspect branches & log
    await gitCheckout({ workspacePath: repo, branch: "feat/graph", create: true });
    fs.writeFileSync(path.join(repo, "b.txt"), "branch\n");
    await gitStage({ workspacePath: repo, all: true });
    await gitCommit({ workspacePath: repo, message: "feat: branch commit" });

    const br = await gitBranches({ workspacePath: repo });
    assert.equal(br.isRepo, true);
    assert.equal(br.current, "feat/graph");
    assert.ok(br.branches.some((b) => b.name === "main"));
    assert.ok(br.branches.some((b) => b.name === "feat/graph" && b.current));

    const logRes = await gitLog({ workspacePath: repo, limit: 10 });
    assert.equal(logRes.isRepo, true);
    assert.equal(logRes.commits.length, 2);
    assert.equal(logRes.commits[0].subject, "feat: branch commit");
    assert.equal(logRes.commits[0].parents.length, 1);

    // Dispatch through createPlatformService using PLATFORM_METHODS constants
    const svc = createPlatformService({ workspacePath: repo });
    const viaRpc = await svc.call(PLATFORM_METHODS.GIT_BRANCHES, {});
    assert.equal(viaRpc.current, "feat/graph");
    const viaSearch = await svc.call(PLATFORM_METHODS.FS_SEARCH, { query: "b.txt" });
    assert.equal(viaSearch.entries.length, 1);
  } finally {
    cleanupDir(root);
  }
});

