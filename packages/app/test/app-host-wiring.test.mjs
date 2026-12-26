import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI_ENTRY = path.resolve(__dirname, "..", "..", "cli", "src", "index.js");

const { AgentProcessManager } = require("../host/agent-process-manager");
const { TOPICS } = require("../../shared");

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function isPidAlive(pid) {
  if (!pid || typeof pid !== "number") return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err && err.code === "EPERM";
  }
}

async function waitFor(predicate, { timeoutMs = 5000, intervalMs = 50, message = "condition timed out" } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(message);
}

describe("packages/app thin shell host wiring", () => {
  const tempDirs = [];
  const managers = [];

  afterEach(async () => {
    while (managers.length > 0) {
      const m = managers.pop();
      try {
        await m.shutdown();
      } catch {
        // Ignore teardown errors.
      }
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // Ignore temp cleanup errors.
      }
    }
  });

  function createTestEnv({ keepWarmMs = 500 } = {}) {
    const root = makeTempDir("openzcode-app-wiring-");
    tempDirs.push(root);

    const configDir = path.join(root, "config");
    const wsA = path.join(root, "ws-a");
    const wsB = path.join(root, "ws-b");
    const outsideFile = path.join(root, "outside.txt");
    fs.mkdirSync(configDir, { recursive: true });
    fs.mkdirSync(wsA, { recursive: true });
    fs.mkdirSync(wsB, { recursive: true });
    fs.writeFileSync(outsideFile, "TOP_SECRET_OUTSIDE\n", "utf8");
    fs.writeFileSync(path.join(wsA, "hello.txt"), "hello world\n", "utf8");
    fs.writeFileSync(path.join(wsB, "b.txt"), "workspace b\n", "utf8");

    // Initialize git repo in workspace A for git/status and git/diff checks.
    execFileSync("git", ["init", "-q"], { cwd: wsA });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: wsA });
    execFileSync("git", ["config", "user.name", "Test User"], { cwd: wsA });
    execFileSync("git", ["add", "hello.txt"], { cwd: wsA });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: wsA });
    fs.writeFileSync(path.join(wsA, "hello.txt"), "hello world\nline two\n", "utf8");

    const events = [];
    const projections = [];
    const statuses = [];

    const manager = new AgentProcessManager({
      onEvent: (method, params) => events.push({ method, params }),
      onProjection: (frame) => projections.push(frame),
      onStatus: (status) => statuses.push(status),
      poolOptions: {
        keepWarmMs,
        handleOptions: {
          cliPath: CLI_ENTRY,
          execPath: process.execPath,
          useElectronAsNode: false,
          env: {
            OPENZCODE_CONFIG_DIR: configDir,
          },
          onStderr: () => {},
        },
      },
    });
    managers.push(manager);

    return { root, configDir, wsA, wsB, outsideFile, events, projections, statuses, manager };
  }

  it("reuses warm workspace process across A -> B -> A and expires idle B safely", async () => {
    const { wsA, wsB, statuses, manager } = createTestEnv({ keepWarmMs: 500 });

    const initA = await manager.start(wsA);
    assert.equal(initA.unifiedProtocolVersion, "2.0");
    assert.equal(manager.ready, true);
    const pidA1 = manager.currentLease.handle.pid;
    assert.ok(pidA1 > 0);
    assert.equal(isPidAlive(pidA1), true);

    await manager.setWorkspace(wsB);
    assert.equal(manager.ready, true);
    const pidB = manager.currentLease.handle.pid;
    assert.ok(pidB > 0);
    assert.notEqual(pidB, pidA1);
    assert.equal(manager.pool.get(wsA)?.keepingWarm, true);
    assert.equal(isPidAlive(pidA1), true);

    // Switch back to A before keepWarmMs expires -> must reuse pidA1.
    await manager.setWorkspace(wsA);
    assert.equal(manager.ready, true);
    const pidA2 = manager.currentLease.handle.pid;
    assert.equal(pidA2, pidA1);
    assert.equal(statuses.some((s) => s.state === "ready" && s.reused === true && s.pid === pidA1), true);

    // Wait for B's keep-warm timer to evict B without affecting active A.
    await waitFor(() => !manager.pool.has(wsB), {
      timeoutMs: 4000,
      message: "expected idle workspace B to be evicted after keepWarmMs",
    });
    await waitFor(() => !isPidAlive(pidB), {
      timeoutMs: 4000,
      message: "expected evicted workspace B process to exit",
    });
    assert.equal(manager.ready, true);
    assert.equal(isPidAlive(pidA1), true);
    assert.equal(
      statuses.some((s) => s.state === "stopped" && s.workspaceKey === manager.workspaceKey),
      false
    );

    await manager.shutdown();
    await waitFor(() => !isPidAlive(pidA1), {
      timeoutMs: 4000,
      message: "expected workspace A process to exit after shutdown()",
    });
  });

  it("routes fs/* and git/* via PlatformService and rejects path traversal and workspacePath override", async () => {
    const { root, wsA, wsB, manager } = createTestEnv({ keepWarmMs: 500 });

    await manager.start(wsA);

    const listRes = await manager.rpcCall("fs/list", {});
    assert.ok(Array.isArray(listRes.entries));
    assert.ok(listRes.entries.some((e) => e.path === "hello.txt" && e.type === "file"));

    const readRes = await manager.rpcCall("fs/read", { path: "hello.txt" });
    assert.equal(readRes.content, "hello world\nline two\n");
    assert.equal(readRes.isBinary, false);

    // Reject .. traversal outside active workspace.
    await assert.rejects(
      () => manager.rpcCall("fs/read", { path: "../outside.txt" }),
      (err) => err && (err.code === "PATH_ESCAPE" || /escape|outside|workspace/i.test(err.message))
    );

    // Pinned workspacePath prevents reading an arbitrary external directory via params override.
    await assert.rejects(
      () => manager.rpcCall("fs/read", { workspacePath: root, path: "outside.txt" }),
      (err) => err && (err.code === "ENOENT" || /no such file/i.test(err.message))
    );

    const gitStatA = await manager.rpcCall("git/status", {});
    assert.equal(gitStatA.isRepo, true);
    assert.ok(gitStatA.files.some((f) => f.path === "hello.txt"));

    const gitDiffA = await manager.rpcCall("git/diff", { path: "hello.txt" });
    assert.equal(gitDiffA.isRepo, true);
    assert.match(gitDiffA.diff, /\+line two/);

    // Switch to non-git workspace B and verify graceful degradation.
    await manager.setWorkspace(wsB);
    const gitStatB = await manager.rpcCall("git/status", {});
    assert.equal(gitStatB.isRepo, false);
    assert.deepEqual(gitStatB.files, []);

    await manager.shutdown();
  });

  it("wires v2/subscribe, v2/command (create/switchMode/setEffort/sendText idempotency), v2/projection, and graceful shutdown", async () => {
    const { wsA, events, projections, manager } = createTestEnv({ keepWarmMs: 500 });

    await manager.start(wsA);
    const pid = manager.currentLease.handle.pid;

    // 1. createSession via v2/command
    const createAck = await manager.rpcCall("v2/command", {
      type: "createSession",
      payload: { title: "Wiring Test", mode: "ask", effort: "low" },
    });
    assert.equal(createAck.status, "accepted");
    assert.ok(createAck.sessionId);
    const sessionId = createAck.sessionId;
    const topic = TOPICS.conversationTopic(sessionId);

    // 2. v2/subscribe delivers initial snapshot both as return value and notification
    const subRes = await manager.rpcCall("v2/subscribe", { topic });
    assert.equal(subRes.topic, topic);
    assert.equal(subRes.result.ok, true);
    assert.ok(subRes.result.subscriptionId);
    assert.equal(subRes.snapshot.mode, "ask");
    assert.equal(subRes.snapshot.effort, "low");

    await waitFor(
      () => projections.some((f) => f.type === "snapshot" && f.topic === topic),
      { message: "expected v2/projection snapshot via onProjection" }
    );
    assert.ok(events.some((e) => e.method === "v2/projection" && e.params.topic === topic));

    // 3. switchMode + idempotent duplicate + legacy yolo -> full normalization
    const modeAck = await manager.rpcCall("v2/command", {
      commandId: "cmd_mode_auto_1",
      type: "switchMode",
      sessionId,
      payload: { mode: "auto" },
    });
    assert.equal(modeAck.status, "accepted");

    const modeDupAck = await manager.rpcCall("v2/command", {
      commandId: "cmd_mode_auto_1",
      type: "switchMode",
      sessionId,
      payload: { mode: "auto" },
    });
    assert.equal(modeDupAck.status, "duplicate");

    const yoloAck = await manager.rpcCall("v2/command", {
      type: "switchMode",
      sessionId,
      payload: { mode: "yolo" },
    });
    assert.equal(yoloAck.status, "accepted");

    // 4. setEffort
    const effortAck = await manager.rpcCall("v2/command", {
      type: "setEffort",
      sessionId,
      payload: { effort: "medium" },
    });
    assert.equal(effortAck.status, "accepted");

    // 5. sendText idempotency
    const sendAck = await manager.rpcCall("v2/command", {
      commandId: "cmd_send_idem_1",
      type: "sendText",
      sessionId,
      payload: { text: "ping from test" },
    });
    assert.equal(sendAck.status, "accepted");

    const sendDupAck = await manager.rpcCall("v2/command", {
      commandId: "cmd_send_idem_1",
      type: "sendText",
      sessionId,
      payload: { text: "ping from test" },
    });
    assert.equal(sendDupAck.status, "duplicate");

    // Verify forwarded v2/projection deltas reached callbacks
    await waitFor(
      () =>
        projections.some(
          (f) =>
            f.type === "delta" &&
            f.topic === topic &&
            Array.isArray(f.ops) &&
            f.ops.some((op) => op.op === "config_set" && op.effort === "medium")
        ),
      { message: "expected config_set effort=medium delta via onProjection" }
    );

    // 6. v2/snapshot reflects normalized mode ("full") and effort ("medium")
    const snapFrame = await manager.rpcCall("v2/snapshot", { sessionId });
    assert.equal(snapFrame.type, "snapshot");
    assert.equal(snapFrame.topic, topic);
    assert.equal(snapFrame.snapshot.mode, "full");
    assert.equal(snapFrame.snapshot.effort, "medium");

    // 7. v2/unsubscribe cleans up topic subscription
    await manager.rpcCall("v2/unsubscribe", { topic });

    // 8. Graceful shutdown leaves no lingering process
    await manager.shutdown();
    assert.equal(manager.ready, false);
    assert.equal(manager.currentLease, null);
    await waitFor(() => !isPidAlive(pid), {
      timeoutMs: 4000,
      message: "expected CLI subprocess to exit cleanly on shutdown()",
    });
  });

  it("routes terminal/* via TerminalManager and checkpoint/list + sandbox/status via engine", async () => {
    const { wsA, events, manager } = createTestEnv({ keepWarmMs: 500 });

    await manager.start(wsA);

    const created = await manager.rpcCall("terminal/create", { cols: 80, rows: 24 });
    assert.ok(created.terminalId);
    const marker = `TERM_OK_${Date.now()}`;
    const nl = process.platform === "win32" ? "\r\n" : "\n";

    await manager.rpcCall("terminal/write", {
      terminalId: created.terminalId,
      data: `echo ${marker}${nl}`,
    });

    await waitFor(
      () =>
        events.some(
          (e) =>
            e.method === "terminal/data" &&
            e.params?.terminalId === created.terminalId &&
            String(e.params?.data || "").includes(marker)
        ),
      { timeoutMs: 5000, message: "expected terminal/data event containing marker" }
    );

    const listRes = await manager.rpcCall("terminal/list", {});
    assert.ok(Array.isArray(listRes.terminals));
    assert.ok(listRes.terminals.some((t) => t.terminalId === created.terminalId));

    const killed = await manager.rpcCall("terminal/kill", { terminalId: created.terminalId });
    assert.equal(killed.ok, true);
    await waitFor(
      () =>
        events.some(
          (e) =>
            e.method === "terminal/exit" &&
            e.params?.terminalId === created.terminalId
        ),
      { timeoutMs: 5000, message: "expected terminal/exit event after terminal/kill" }
    );

    const checkpoints = await manager.rpcCall("checkpoint/list", {});
    assert.ok(Array.isArray(checkpoints.checkpoints));

    const sandbox = await manager.rpcCall("sandbox/status", {});
    assert.equal(typeof sandbox.platform, "string");
    assert.equal(typeof sandbox.backend, "string");
    assert.equal(typeof sandbox.available, "boolean");

    await manager.shutdown();
  });

  it("never routes engine extensions, remote/*, channels/*, or app/checkUpdate to local platformService", async () => {
    const manager = new AgentProcessManager({
      poolOptions: { handleOptions: { onStderr: () => {} } },
    });
    managers.push(manager);

    let platformCalls = 0;
    const engineCalls = [];
    manager.workspace = "/tmp/fake-ws";
    manager.workspaceKey = "ws_fake";
    manager.platformService = {
      call: async () => {
        platformCalls += 1;
        return {};
      },
    };
    manager._platformWorkspace = manager.workspace;
    manager.currentLease = {
      handle: {
        isReady: true,
        request: async (method, params) => {
          engineCalls.push({ method, params });
          return { routedToEngine: method };
        },
      },
    };

    for (const method of ["checkpoint/list", "sandbox/status"]) {
      const res = await manager.rpcCall(method, {});
      assert.equal(res.routedToEngine, method);
    }
    for (const method of [
      "remote/list",
      "remote/connect",
      "remote/disconnect",
      "channels/status",
      "channels/pair",
    ]) {
      const res = await manager.rpcCall(method, {});
      assert.equal(res.routedToEngine, method);
    }

    await assert.rejects(
      () => manager.rpcCall("app/checkUpdate", {}),
      (err) => err && err.code === "METHOD_NOT_FOUND" && err.rpcCode === -32601
    );

    assert.equal(platformCalls, 0, "non-local methods must not hit local platformService");
    assert.deepEqual(
      engineCalls.map((c) => c.method),
      [
        "checkpoint/list",
        "sandbox/status",
        "remote/list",
        "remote/connect",
        "remote/disconnect",
        "channels/status",
        "channels/pair",
      ]
    );

    await manager.rpcCall("terminal/list", {});
    assert.equal(platformCalls, 1, "local terminal/list must route to local platformService");

    manager.currentLease = null;
  });
});
