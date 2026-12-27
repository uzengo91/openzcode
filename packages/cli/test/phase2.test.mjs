import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const shared = require("../../shared");
const { createRpc } = require("../src/rpc/jsonrpc");
const { ProjectionStore } = require("../src/runtime/projection-store");
const { CommandInbox } = require("../src/runtime/command-inbox");
const {
  GoalRunner,
  hasCompletionMarker,
  parseGoalCommand,
  normalizeGoal,
} = require("../src/runtime/goal-runner");
const {
  FileCheckpointStore,
  workspaceHash,
  validateRelativePath,
} = require("../src/runtime/checkpoint");
const {
  detectSandbox,
  resetSandboxCache,
  buildSeatbeltProfile,
  buildBwrapArgs,
  wrapCommand,
  getSandboxStatus,
} = require("../src/sandbox");
const { JsonStorage } = require("../src/storage/jsonstore");
const { SqliteStorage } = require("../src/storage/sqlite");
const { getTool, resolveInWorkspace } = require("../src/agent/tools");
const { runAgentTurn, sanitizeImageAttachments } = require("../src/agent/loop");
const commands = require("../src/commands");

function makeTempDir(prefix = "openzcode-p2-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createHarness({
  runTurnImpl,
  goalRunner = null,
  checkpointStore = null,
  metaStore = null,
  config = { permissionMode: "full", effort: "high" },
} = {}) {
  const tmp = makeTempDir();
  const ws = path.join(tmp, "ws");
  const cfgDir = path.join(tmp, "cfg");
  fs.mkdirSync(ws, { recursive: true });
  fs.mkdirSync(cfgDir, { recursive: true });

  const storage = new JsonStorage(path.join(cfgDir, "db.json"));
  const emittedEvents = [];
  const pushedFrames = [];
  const metas = metaStore || new Map();

  const projectionStore = new ProjectionStore({
    initialLogEpoch: 1,
    maxHistory: 200,
    defaultWorkspace: ws,
    onFrame: (frame) => pushedFrames.push(frame),
    resolveSession: (sid) => inbox.hydrateSession(sid),
    getSessionsForWorkspace: (wsKey) => storage.listSessions({ workspace: wsKey }),
    getWorkspaceConfig: () => ({ workspace: ws, ...config }),
  });

  const provider = {
    id: "prov_test",
    name: "test",
    protocol: "openai",
    baseUrl: "http://127.0.0.1:1/v1",
    apiKey: "test-key",
    model: "test-model",
  };

  const cpStore = checkpointStore || new FileCheckpointStore({ configDir: cfgDir });
  const inbox = new CommandInbox({
    storage,
    projectionStore,
    getConfig: () => config,
    getProvider: () => provider,
    resolveWorkspace: (w) => (w ? path.resolve(w) : ws),
    emitEvent: (sid, ev) => emittedEvents.push({ sid, ev }),
    loadSessionMeta: (sid) => metas.get(sid) || null,
    saveSessionMeta: (sid, meta) => metas.set(sid, { ...(metas.get(sid) || {}), ...meta }),
    deleteSessionMeta: (sid) => metas.delete(sid),
    goalRunner: goalRunner || new GoalRunner(),
    checkpointStore: cpStore,
    runTurn: runTurnImpl || (async () => ({ ok: true, assistantText: "done" })),
    runCompact: async () => ({ compacted: false }),
    defaultInteractionTimeoutMs: 5000,
  });

  return {
    tmp,
    ws,
    cfgDir,
    storage,
    projectionStore,
    inbox,
    checkpointStore: cpStore,
    metas,
    emittedEvents,
    pushedFrames,
    cleanup() {
      inbox.shutdown();
      projectionStore.unsubscribeAll();
      fs.rmSync(tmp, { recursive: true, force: true });
    },
  };
}

async function waitFor(fn, { timeoutMs = 5000, intervalMs = 15 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return true;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return false;
}

/* ---------------- 1. GoalRunner ---------------- */

test("GoalRunner: parseGoalCommand, normalizeGoal, and completion marker detection", () => {
  assert.deepEqual(parseGoalCommand("/goal"), { action: "status" });
  assert.deepEqual(parseGoalCommand("/goal pause"), {
    action: "pause",
    goalPayload: { status: "paused", active: false },
  });
  assert.deepEqual(parseGoalCommand("/goal resume"), {
    action: "resume",
    goalPayload: { status: "active", active: true },
  });
  assert.deepEqual(parseGoalCommand("/goal clear"), {
    action: "clear",
    goalPayload: null,
  });
  assert.deepEqual(
    parseGoalCommand('/goal Fix all tests --verify "npm test" --max-rounds 3'),
    {
      action: "set",
      goalPayload: {
        text: "Fix all tests",
        active: true,
        status: "active",
        verifyCommand: "npm test",
        maxRounds: 3,
      },
    }
  );
  assert.equal(commands.parseGoalCommand("/goal pause").action, "pause");
  assert.equal(parseGoalCommand("/other cmd"), null);

  // Explicit marker matching ignores bare prose without closing slash/tag.
  assert.equal(hasCompletionMarker("All done <goal_complete/>"), true);
  assert.equal(hasCompletionMarker("All done <goal_complete />"), true);
  assert.equal(hasCompletionMarker("<goal_complete></goal_complete>"), true);
  assert.equal(hasCompletionMarker("Mentioning <goal_complete> without closing"), false);

  const g1 = normalizeGoal("Ship Phase 2");
  assert.equal(g1.ok, true);
  assert.equal(g1.goal.text, "Ship Phase 2");
  assert.equal(g1.goal.active, true);
  assert.equal(g1.goal.status, "active");
  assert.equal(g1.goal.maxRounds, 5);
  assert.equal(g1.goal.currentRound, 0);

  const paused = normalizeGoal({ status: "paused" }, g1.goal);
  assert.equal(paused.ok, true);
  assert.equal(paused.goal.text, "Ship Phase 2");
  assert.equal(paused.goal.active, false);
  assert.equal(paused.goal.status, "paused");

  const inconsistent = normalizeGoal({ status: "active", active: false }, g1.goal);
  assert.equal(inconsistent.ok, true);
  assert.equal(inconsistent.goal.active, false);
  assert.equal(inconsistent.goal.status, "paused");

  const invalid = normalizeGoal({ text: "" });
  assert.equal(invalid.ok, false);
});

test("GoalRunner: verifyCommand fails round 1 -> auto-continues with output -> succeeds round 2 -> completed", async () => {
  const seenPrompts = [];
  let verifyCount = 0;

  const runner = new GoalRunner({
    runCommand: async () => {
      verifyCount += 1;
      if (verifyCount === 1) {
        return { exitCode: 2, output: "FAIL test_math.js: expected 4 got 5" };
      }
      return { exitCode: 0, output: "PASS all tests" };
    },
  });

  const h = createHarness({
    goalRunner: runner,
    runTurnImpl: async ({ userText }) => {
      seenPrompts.push(userText);
      return { ok: true, assistantText: `attempt ${seenPrompts.length}` };
    },
  });

  try {
    const createAck = await h.inbox.dispatch(shared.createCommandEnvelope({
      commandId: "g_create_1",
      clientId: "ui",
      type: shared.COMMAND_TYPES.CREATE_SESSION,
      payload: { title: "Goal Verify" },
    }));
    const sid = createAck.sessionId;

    const setAck = await h.inbox.dispatch(shared.createCommandEnvelope({
      commandId: "g_set_1",
      clientId: "ui",
      sessionId: sid,
      type: shared.COMMAND_TYPES.SET_GOAL,
      payload: {
        goal: {
          text: "Make tests pass",
          verifyCommand: "node test.js",
          maxRounds: 4,
          active: true,
          status: "active",
        },
      },
    }));
    assert.equal(setAck.status, "accepted");

    await h.inbox.dispatch(shared.createCommandEnvelope({
      commandId: "g_send_1",
      clientId: "ui",
      sessionId: sid,
      type: shared.COMMAND_TYPES.SEND_TEXT,
      payload: { text: "Fix the failing math test" },
    }));

    const done = await waitFor(() => {
      const snap = h.projectionStore.getSessionSnapshot(sid);
      return snap.goal && snap.goal.status === "completed";
    });
    assert.equal(done, true, "goal should reach completed after round 2 verification passes");
    assert.equal(verifyCount, 2);
    assert.equal(seenPrompts.length, 2);
    assert.match(seenPrompts[1], /退出码: 2/);
    assert.match(seenPrompts[1], /expected 4 got 5/);

    const snap = h.projectionStore.getSessionSnapshot(sid);
    assert.equal(snap.goal.active, false);
    assert.equal(snap.goal.status, "completed");
    assert.equal(snap.goal.currentRound, 2);
    assert.equal(snap.goal.lastVerification.ok, true);
    assert.equal(h.metas.get(sid).goal.status, "completed");
  } finally {
    h.cleanup();
  }
});

test("GoalRunner: hits maxRounds -> failed and stops (no infinite loop); marker mode & error gating", async () => {
  const prompts = [];
  const h = createHarness({
    goalRunner: new GoalRunner({
      runCommand: async () => ({ exitCode: 1, output: "still failing" }),
    }),
    runTurnImpl: async ({ userText }) => {
      prompts.push(userText);
      return { ok: true, assistantText: "working on it" };
    },
  });

  try {
    const sid = (await h.inbox.dispatch(shared.createCommandEnvelope({
      commandId: "gm_c1",
      clientId: "ui",
      type: shared.COMMAND_TYPES.CREATE_SESSION,
      payload: { title: "MaxRounds" },
    }))).sessionId;

    await h.inbox.dispatch(shared.createCommandEnvelope({
      commandId: "gm_s1",
      clientId: "ui",
      sessionId: sid,
      type: shared.COMMAND_TYPES.SET_GOAL,
      payload: { goal: { text: "Impossible", verifyCommand: "exit 1", maxRounds: 3 } },
    }));

    await h.inbox.dispatch(shared.createCommandEnvelope({
      commandId: "gm_send",
      clientId: "ui",
      sessionId: sid,
      type: shared.COMMAND_TYPES.SEND_TEXT,
      payload: { text: "start" },
    }));

    const failed = await waitFor(() => h.projectionStore.getSessionSnapshot(sid).goal?.status === "failed");
    assert.equal(failed, true);
    // Give extra time to verify no extra round fires after failure.
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(prompts.length, 3);
    assert.equal(h.projectionStore.getSessionSnapshot(sid).goal.active, false);
    assert.equal(h.projectionStore.getSessionSnapshot(sid).goal.currentRound, 3);

    // Pause / resume / cancel via /goal slash commands in sendText (no LLM turn spawned).
    const beforePauseTurns = prompts.length;
    await h.inbox.dispatch(shared.createCommandEnvelope({
      commandId: "gm_slash_set",
      clientId: "ui",
      sessionId: sid,
      type: shared.COMMAND_TYPES.SEND_TEXT,
      payload: { text: "/goal Keep polishing --max-rounds 2" },
    }));
    await waitFor(() => prompts.length === beforePauseTurns + 2);
    assert.equal(h.projectionStore.getSessionSnapshot(sid).goal.status, "failed");

    const countBeforeCtrl = prompts.length;
    await h.inbox.dispatch(shared.createCommandEnvelope({
      commandId: "gm_pause",
      clientId: "ui",
      sessionId: sid,
      type: shared.COMMAND_TYPES.SEND_TEXT,
      payload: { text: "/goal pause" },
    }));
    assert.equal(h.projectionStore.getSessionSnapshot(sid).goal.status, "paused");
    assert.equal(h.projectionStore.getSessionSnapshot(sid).goal.active, false);

    await h.inbox.dispatch(shared.createCommandEnvelope({
      commandId: "gm_resume",
      clientId: "ui",
      sessionId: sid,
      type: shared.COMMAND_TYPES.SEND_TEXT,
      payload: { text: "/goal resume" },
    }));
    assert.equal(h.projectionStore.getSessionSnapshot(sid).goal.status, "active");
    assert.equal(h.projectionStore.getSessionSnapshot(sid).goal.active, true);

    await h.inbox.dispatch(shared.createCommandEnvelope({
      commandId: "gm_clear",
      clientId: "ui",
      sessionId: sid,
      type: shared.COMMAND_TYPES.SEND_TEXT,
      payload: { text: "/goal clear" },
    }));
    assert.equal(h.projectionStore.getSessionSnapshot(sid).goal, null);
    assert.equal(prompts.length, countBeforeCtrl, "pause/resume/clear must not start LLM turns");
  } finally {
    h.cleanup();
  }
});

test("GoalRunner: marker completion and failed turn does not auto-continue", async () => {
  let turnNum = 0;
  const h = createHarness({
    runTurnImpl: async () => {
      turnNum += 1;
      if (turnNum === 1) return { ok: true, assistantText: "Still working..." };
      if (turnNum === 2) return { ok: true, assistantText: "Done! <goal_complete/>" };
      return { ok: false, error: "provider down" };
    },
  });

  try {
    const sid = (await h.inbox.dispatch(shared.createCommandEnvelope({
      commandId: "mk_c",
      clientId: "ui",
      type: shared.COMMAND_TYPES.CREATE_SESSION,
      payload: { title: "Marker" },
    }))).sessionId;

    await h.inbox.dispatch(shared.createCommandEnvelope({
      commandId: "mk_g",
      clientId: "ui",
      sessionId: sid,
      type: shared.COMMAND_TYPES.SET_GOAL,
      payload: { goal: { text: "Finish report" } },
    }));

    await h.inbox.dispatch(shared.createCommandEnvelope({
      commandId: "mk_s",
      clientId: "ui",
      sessionId: sid,
      type: shared.COMMAND_TYPES.SEND_TEXT,
      payload: { text: "Write report" },
    }));

    assert.equal(await waitFor(() => h.projectionStore.getSessionSnapshot(sid).goal?.status === "completed"), true);
    assert.equal(turnNum, 2);

    // Failed turn must NOT spin continuation loop.
    await h.inbox.dispatch(shared.createCommandEnvelope({
      commandId: "mk_g2",
      clientId: "ui",
      sessionId: sid,
      type: shared.COMMAND_TYPES.SET_GOAL,
      payload: { goal: { text: "Another goal", maxRounds: 4 } },
    }));
    await h.inbox.dispatch(shared.createCommandEnvelope({
      commandId: "mk_s2",
      clientId: "ui",
      sessionId: sid,
      type: shared.COMMAND_TYPES.SEND_TEXT,
      payload: { text: "Try" },
    }));
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(turnNum, 3);
    assert.equal(h.projectionStore.getSessionSnapshot(sid).goal.currentRound, 0);
    assert.equal(h.projectionStore.getSessionSnapshot(sid).goal.status, "active");
  } finally {
    h.cleanup();
  }
});

/* ---------------- 2. FileCheckpoint & applyFileRewind ---------------- */

test("FileCheckpointStore: restore bytes & mode, delete created, recreate deleted, dryRun, limits, and pure-local layout", async () => {
  const h = createHarness();
  try {
    const sid = (await h.inbox.dispatch(shared.createCommandEnvelope({
      commandId: "cp_c",
      clientId: "ui",
      type: shared.COMMAND_TYPES.CREATE_SESSION,
      payload: { title: "Checkpoints" },
    }))).sessionId;

    // Seed workspace files including executable script + git repo to verify no git pollution.
    const fileA = path.join(h.ws, "a.txt");
    const fileB = path.join(h.ws, "bin", "run.sh");
    const fileC = path.join(h.ws, "deleted.txt");
    const fileBig = path.join(h.ws, "big.bin");
    fs.mkdirSync(path.dirname(fileB), { recursive: true });
    fs.writeFileSync(fileA, "original-A\n");
    fs.writeFileSync(fileB, "#!/bin/sh\necho v1\n");
    fs.chmodSync(fileB, 0o755);
    fs.writeFileSync(fileC, "keep-me\n");
    fs.writeFileSync(fileBig, Buffer.alloc(1024, 65));

    // Confirm pure-local storage path matches <configDir>/checkpoints/<sha256(wsKey).slice(0,16)>/<sessionId>
    const expectedDir = path.join(h.cfgDir, "checkpoints", workspaceHash(h.ws), sid);
    assert.equal(h.checkpointStore.getSessionDir(h.ws, sid), expectedDir);

    // Record chat history before rewind and confirm rewind never deletes/modifies it.
    h.storage.appendMessage(sid, "user", [{ type: "text", text: "edit files please" }]);
    h.storage.appendMessage(sid, "assistant", [{ type: "text", text: "ok I edited them" }]);
    const msgsBefore = h.storage.getMessages(sid);

    // Snapshot with tight size limit so big.bin is skipped with warning.
    const limitedStore = new FileCheckpointStore({ configDir: h.cfgDir, maxFileBytes: 512, maxFiles: 10 });
    const rec = limitedStore.createTurnRecorder({ sessionId: sid, workspace: h.ws, turnId: "t1", label: "Turn 1 edits" });
    rec.capturePreEdit("a.txt");
    rec.capturePreEdit("bin/run.sh");
    rec.capturePreEdit("deleted.txt");
    rec.capturePreEdit("new.txt");
    rec.capturePreEdit("big.bin");
    // Second edit capture in same turn MUST keep earliest pre-edit state.
    fs.writeFileSync(fileA, "mid-edit-A\n");
    rec.capturePreEdit("a.txt");

    const cp = rec.commit();
    assert.ok(cp && cp.id);
    assert.deepEqual(cp.files, ["a.txt", "bin/run.sh", "deleted.txt", "new.txt"]);
    assert.ok(cp.warnings.some((w) => w.includes("big.bin")));
    assert.equal(fs.existsSync(path.join(h.ws, ".openzcode")), false, "must not pollute workspace");

    // Mutate workspace: modify a.txt, modify + chmod run.sh, delete deleted.txt, create new.txt
    fs.writeFileSync(fileA, "modified-A\n");
    fs.writeFileSync(fileB, "#!/bin/sh\necho v2\n");
    if (process.platform !== "win32") fs.chmodSync(fileB, 0o644);
    fs.unlinkSync(fileC);
    fs.writeFileSync(path.join(h.ws, "new.txt"), "created-in-turn\n");

    // dryRun preview via CommandInbox must NOT mutate disk.
    const dryRes = await h.inbox.dispatchWithMeta(shared.createCommandEnvelope({
      commandId: "cp_dry",
      clientId: "ui",
      sessionId: sid,
      type: shared.COMMAND_TYPES.APPLY_FILE_REWIND,
      payload: { checkpointId: cp.id, dryRun: true },
    }));
    assert.equal(dryRes.ack.status, "accepted");
    assert.deepEqual(dryRes.data.wouldRestore, ["a.txt", "bin/run.sh", "deleted.txt"]);
    assert.deepEqual(dryRes.data.wouldDelete, ["new.txt"]);
    assert.equal(fs.readFileSync(fileA, "utf8"), "modified-A\n");
    assert.equal(fs.existsSync(path.join(h.ws, "new.txt")), true);

    // Real rewind restores bytes & permissions, recreates deleted file, deletes newly created file.
    const revBefore = h.projectionStore.getSessionSnapshot(sid).revision;
    const rewindRes = await h.inbox.dispatchWithMeta(shared.createCommandEnvelope({
      commandId: "cp_apply",
      clientId: "ui",
      sessionId: sid,
      type: shared.COMMAND_TYPES.APPLY_FILE_REWIND,
      payload: { checkpointId: cp.id },
    }));
    assert.equal(rewindRes.ack.status, "accepted");
    assert.equal(fs.readFileSync(fileA, "utf8"), "original-A\n");
    assert.equal(fs.readFileSync(fileB, "utf8"), "#!/bin/sh\necho v1\n");
    if (process.platform !== "win32") {
      assert.equal(fs.statSync(fileB).mode & 0o777, 0o755);
    }
    assert.equal(fs.readFileSync(fileC, "utf8"), "keep-me\n");
    assert.equal(fs.existsSync(path.join(h.ws, "new.txt")), false);

    // Projection bumped, chat history completely intact, event emitted.
    assert.ok(h.projectionStore.getSessionSnapshot(sid).revision > revBefore);
    assert.deepEqual(h.storage.getMessages(sid), msgsBefore);
    assert.ok(h.emittedEvents.some((x) => x.ev.type === "checkpoint_rewound" && x.ev.dryRun === false));

    // Re-running rewind is idempotent (no further changes).
    const dryAgain = h.checkpointStore.applyRewind({ workspace: h.ws, sessionId: sid, checkpointId: cp.id, dryRun: true });
    assert.deepEqual(dryAgain.wouldRestore, []);
    assert.deepEqual(dryAgain.wouldDelete, []);
  } finally {
    h.cleanup();
  }
});

test("FileCheckpointStore: rejects traversal (..), symlink escapes, and cross-session checkpointIds", async () => {
  const h = createHarness();
  const outsideDir = makeTempDir("openzcode-outside-");
  try {
    const s1 = (await h.inbox.dispatch(shared.createCommandEnvelope({
      commandId: "sec_s1",
      clientId: "ui",
      type: shared.COMMAND_TYPES.CREATE_SESSION,
      payload: { title: "S1" },
    }))).sessionId;
    const s2 = (await h.inbox.dispatch(shared.createCommandEnvelope({
      commandId: "sec_s2",
      clientId: "ui",
      type: shared.COMMAND_TYPES.CREATE_SESSION,
      payload: { title: "S2" },
    }))).sessionId;

    const secretFile = path.join(outsideDir, "secret.txt");
    fs.writeFileSync(secretFile, "TOP_SECRET");

    const okFile = path.join(h.ws, "ok.txt");
    fs.writeFileSync(okFile, "v1");
    const cp = h.checkpointStore.recordTurnCheckpoint({
      sessionId: s1,
      workspace: h.ws,
      turnId: "t1",
      label: "safe",
      touchedPaths: ["ok.txt"],
    });
    fs.writeFileSync(okFile, "v2");

    // Cross-session checkpointId must be rejected.
    const crossAck = await h.inbox.dispatch(shared.createCommandEnvelope({
      commandId: "sec_cross",
      clientId: "ui",
      sessionId: s2,
      type: shared.COMMAND_TYPES.APPLY_FILE_REWIND,
      payload: { checkpointId: cp.id },
    }));
    assert.equal(crossAck.status, "rejected");

    // Traversal .. in payload.files must be rejected.
    const travAck = await h.inbox.dispatch(shared.createCommandEnvelope({
      commandId: "sec_trav",
      clientId: "ui",
      sessionId: s1,
      type: shared.COMMAND_TYPES.APPLY_FILE_REWIND,
      payload: { checkpointId: cp.id, files: ["../secret.txt"] },
    }));
    assert.equal(travAck.status, "rejected");
    assert.equal(fs.readFileSync(okFile, "utf8"), "v2");

    // Forged manifest with .. entry must be rejected before any write occurs.
    const manifestPath = path.join(h.checkpointStore.getSessionDir(h.ws, s1), "manifests", "cp_evil.json");
    const origManifest = JSON.parse(fs.readFileSync(path.join(h.checkpointStore.getSessionDir(h.ws, s1), "manifests", `${cp.id}.json`), "utf8"));
    fs.writeFileSync(manifestPath, JSON.stringify({
      id: "cp_evil",
      sessionId: s1,
      turnId: "t_evil",
      label: "evil",
      createdAt: Date.now(),
      entries: {
        "ok.txt": origManifest.entries["ok.txt"],
        "../outside/secret.txt": { existed: false },
      },
    }));
    const evilAck = await h.inbox.dispatch(shared.createCommandEnvelope({
      commandId: "sec_evil",
      clientId: "ui",
      sessionId: s1,
      type: shared.COMMAND_TYPES.APPLY_FILE_REWIND,
      payload: { checkpointId: "cp_evil" },
    }));
    assert.equal(evilAck.status, "rejected");
    assert.equal(fs.readFileSync(okFile, "utf8"), "v2", "fail-closed must not partially restore ok.txt");

    // Symlink escape (both direct file symlink and parent dir symlink) must be rejected.
    if (process.platform !== "win32") {
      const symFile = path.join(h.ws, "sym.txt");
      fs.symlinkSync(secretFile, symFile);
      assert.throws(() => validateRelativePath(h.ws, "sym.txt"));

      const symDir = path.join(h.ws, "symdir");
      fs.symlinkSync(outsideDir, symDir);
      assert.throws(() => validateRelativePath(h.ws, "symdir/secret.txt"));

      const symManifestPath = path.join(h.checkpointStore.getSessionDir(h.ws, s1), "manifests", "cp_sym.json");
      fs.writeFileSync(symManifestPath, JSON.stringify({
        id: "cp_sym",
        sessionId: s1,
        turnId: "t_sym",
        label: "sym",
        createdAt: Date.now(),
        entries: {
          "symdir/secret.txt": { existed: true, hash: origManifest.entries["ok.txt"].hash, size: 2, mode: 0o644 },
        },
      }));
      const symRes = h.checkpointStore.applyRewind({ workspace: h.ws, sessionId: s1, checkpointId: "cp_sym" });
      assert.equal(symRes.ok, false);
      assert.equal(fs.readFileSync(secretFile, "utf8"), "TOP_SECRET");
    }
  } finally {
    h.cleanup();
    fs.rmSync(outsideDir, { recursive: true, force: true });
  }
});

test("FileCheckpointStore: pre-bash git tracked snapshot respects maxFiles limit and ignores clean repo pollution", async () => {
  const h = createHarness();
  try {
    execFileSync("git", ["init"], { cwd: h.ws, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "t@example.com"], { cwd: h.ws, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: h.ws, stdio: "ignore" });
    fs.writeFileSync(path.join(h.ws, "f1.txt"), "one");
    fs.writeFileSync(path.join(h.ws, "f2.txt"), "two");
    fs.writeFileSync(path.join(h.ws, "f3.txt"), "three");
    execFileSync("git", ["add", "."], { cwd: h.ws, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "init"], { cwd: h.ws, stdio: "ignore" });

    const capped = new FileCheckpointStore({ configDir: h.cfgDir, maxFiles: 2 });
    const rec = capped.createTurnRecorder({ sessionId: "s_git", workspace: h.ws, turnId: "t_git", label: "bash" });
    await rec.captureGitTrackedChanges();
    const cp = rec.commit();
    assert.ok(cp);
    assert.equal(cp.files.length, 2);
    assert.ok(cp.warnings.length >= 1);

    const status = execFileSync("git", ["status", "--porcelain"], { cwd: h.ws, encoding: "utf8" });
    assert.equal(status.trim(), "", "checkpoint storage must never dirty the git working tree");
  } finally {
    h.cleanup();
  }
});

/* ---------------- 3. OS Sandbox ---------------- */

test("sandbox.js: detectSandbox caching, Linux bwrap, macOS sandbox-exec, Windows fallback, modes, and disable flags", () => {
  resetSandboxCache();

  // Linux bwrap probe success vs failure (e.g. EPERM userns disabled)
  const linuxOk = detectSandbox({ platform: "linux", probeFn: () => {} });
  assert.equal(linuxOk.backend, "bwrap");
  assert.equal(linuxOk.available, true);

  const linuxFail = detectSandbox({
    platform: "linux",
    probeFn: () => { throw Object.assign(new Error("userns disabled"), { code: "EPERM" }); },
  });
  assert.equal(linuxFail.backend, "restricted");
  assert.equal(linuxFail.available, false);
  assert.match(linuxFail.reason, /userns disabled/);

  // macOS sandbox-exec probe success vs failure
  const macOk = detectSandbox({ platform: "darwin", probeFn: () => {} });
  assert.equal(macOk.backend, "sandbox-exec");
  assert.equal(macOk.available, true);

  const macFail = detectSandbox({
    platform: "darwin",
    probeFn: () => { throw Object.assign(new Error("not found"), { code: "ENOENT" }); },
  });
  assert.equal(macFail.backend, "restricted");
  assert.equal(macFail.available, false);

  // Windows fallback
  const winSb = detectSandbox({ platform: "win32" });
  assert.equal(winSb.backend, "restricted");
  assert.equal(winSb.available, false);

  // Linux bwrap args: plan keeps workspace --ro-bind AFTER /tmp bind!
  const expectedTmp = path.resolve("/tmp");
  const expectedMyWs = path.resolve("/tmp/my-ws");
  const bwrapPlan = buildBwrapArgs({
    workspace: "/tmp/my-ws",
    mode: "plan",
    tmpDirs: ["/tmp"],
    command: "touch x",
    env: {},
    skipExistsCheck: true,
  });
  const tmpBindIdx = bwrapPlan.indexOf(expectedTmp);
  const roWsIdx = bwrapPlan.lastIndexOf("--ro-bind");
  assert.ok(tmpBindIdx !== -1 && roWsIdx > tmpBindIdx, "plan mode must mount workspace --ro-bind after /tmp");
  assert.equal(bwrapPlan[roWsIdx + 1], expectedMyWs);

  const bwrapAuto = wrapCommand({
    command: "echo ok",
    workspace: "/tmp/my-ws",
    mode: "auto",
    sandbox: linuxOk,
    tmpDirs: ["/tmp"],
    env: {},
    skipExistsCheck: true,
  });
  assert.equal(bwrapAuto.wrapped, true);
  assert.equal(bwrapAuto.backend, "bwrap");
  assert.equal(bwrapAuto.file, "bwrap");
  assert.ok(bwrapAuto.args.includes(expectedMyWs));
  assert.equal(bwrapAuto.args.at(-1), "echo ok");

  // Full mode bypasses sandbox completely.
  const fullWrap = wrapCommand({
    command: "echo free",
    workspace: "/tmp/my-ws",
    mode: "full",
    sandbox: linuxOk,
    env: {},
  });
  assert.equal(fullWrap.wrapped, false);
  assert.equal(fullWrap.backend, "none");

  // macOS Seatbelt profile: plan denies workspace after /tmp; ask/auto allows workspace; quotes escaped.
  const escSbpl = (p) => String(p).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  const escRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const expectedCache = escSbpl(path.resolve("/Users/u/.cache"));
  const expectedQuotedWs = escSbpl(path.resolve('/tmp/ws "quoted"'));
  const expectedMacWs = escSbpl(path.resolve("/tmp/ws"));

  const sbplPlan = buildSeatbeltProfile({
    workspace: '/tmp/ws "quoted"',
    mode: "plan",
    tmpDirs: ["/tmp"],
    cacheDirs: ["/Users/u/.cache"],
    env: { TMPDIR: "/var/folders/tmp" },
  });
  assert.match(sbplPlan, /\(deny file-write\*\)/);
  assert.match(sbplPlan, /\(allow file-write\* \(subpath "\/tmp"\)\)/);
  assert.match(sbplPlan, /\(allow file-write\* \(subpath "\/var\/folders\/tmp"\)\)/);
  assert.match(sbplPlan, new RegExp(`\\(allow file-write\\* \\(subpath "${escRe(expectedCache)}"\\)\\)`));
  assert.ok(
    sbplPlan.lastIndexOf(`(deny file-write* (subpath "${expectedQuotedWs}"))`) >
    sbplPlan.indexOf('(allow file-write* (subpath "/tmp"))')
  );

  const macWrap = wrapCommand({
    command: "ls",
    workspace: "/tmp/ws",
    mode: "ask",
    sandbox: macOk,
    tmpDirs: ["/tmp"],
    env: {},
  });
  assert.equal(macWrap.wrapped, true);
  assert.equal(macWrap.backend, "sandbox-exec");
  assert.equal(macWrap.args[0], "-p");
  assert.match(macWrap.args[1], new RegExp(`\\(allow file-write\\* \\(subpath "${escRe(expectedMacWs)}"\\)\\)`));

  // Explicit disable via env or config
  const envDisabled = wrapCommand({
    command: "ls",
    workspace: "/tmp/ws",
    mode: "ask",
    sandbox: linuxOk,
    env: { OPENZCODE_DISABLE_SANDBOX: "1" },
  });
  assert.equal(envDisabled.wrapped, false);
  assert.equal(envDisabled.backend, "disabled");

  const cfgDisabled = wrapCommand({
    command: "ls",
    workspace: "/tmp/ws",
    mode: "ask",
    sandbox: linuxOk,
    config: { sandboxEnabled: false },
    env: {},
  });
  assert.equal(cfgDisabled.wrapped, false);
  assert.equal(cfgDisabled.backend, "disabled");

  // Unavailable backend degrades cleanly without throwing.
  const degraded = wrapCommand({
    command: "ls",
    workspace: "/tmp/ws",
    mode: "ask",
    sandbox: linuxFail,
    env: {},
  });
  assert.equal(degraded.wrapped, false);
  assert.equal(degraded.backend, "restricted");

  // getSandboxStatus reflects enabled flag
  const statusDisabled = getSandboxStatus({ config: { sandboxEnabled: false }, env: {} });
  assert.equal(statusDisabled.enabled, false);
  assert.ok(typeof statusDisabled.platform === "string");
  assert.ok(typeof statusDisabled.backend === "string");
  assert.equal(typeof statusDisabled.available, "boolean");

  // resolveInWorkspace edge case: filename starting with ".." inside workspace is still inside!
  const tmpWs = makeTempDir("openzcode-rel-");
  try {
    assert.equal(resolveInWorkspace(tmpWs, "..foo").inside, true);
    assert.equal(resolveInWorkspace(tmpWs, "../escape.js").inside, false);
  } finally {
    fs.rmSync(tmpWs, { recursive: true, force: true });
  }
});

test("agent/tools bash executes cleanly with graceful sandbox degradation and sandboxEnabled=false", async () => {
  const ws = makeTempDir("openzcode-bash-");
  try {
    const bash = getTool("bash");
    const r1 = await bash.run({ command: "echo hello-sandbox" }, { workspace: ws, sessionId: "s1", config: { permissionMode: "ask" } });
    assert.equal(r1.ok, true);
    assert.match(r1.output, /hello-sandbox/);

    const r2 = await bash.run({ command: "echo disabled-ok" }, { workspace: ws, sessionId: "s1", config: { permissionMode: "ask", sandboxEnabled: false } });
    assert.equal(r2.ok, true);
    assert.match(r2.output, /disabled-ok/);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

/* ---------------- 4. app-server RPC: checkpoint/list, applyFileRewind, sandbox/status ---------------- */

test("app-server subprocess exposes sandbox/status, checkpoint/list, and real applyFileRewind with chat history preserved", async () => {
  const cfgDir = makeTempDir("openzcode-p2-as-cfg-");
  const wsDir = makeTempDir("openzcode-p2-as-ws-");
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
  const rewindNotifications = [];
  rpc.on("session/event", (msg) => events.push(msg));
  rpc.on("checkpoint/rewound", (msg) => rewindNotifications.push(msg));

  try {
    await rpc.request("initialize", {});

    const sbStatus = await rpc.request("sandbox/status", {});
    assert.equal(sbStatus.platform, process.platform);
    assert.ok(["bwrap", "sandbox-exec", "restricted"].includes(sbStatus.backend));
    assert.equal(typeof sbStatus.available, "boolean");
    assert.equal(typeof sbStatus.enabled, "boolean");

    const created = await rpc.request("session/create", { title: "CP RPC" });
    const listEmpty = await rpc.request("checkpoint/list", { sessionId: created.id });
    assert.deepEqual(listEmpty, { checkpoints: [] });

    // Create a local checkpoint matching server's configDir + workspace + sessionId layout.
    const fileA = path.join(wsDir, "app.txt");
    fs.writeFileSync(fileA, "before-rpc");
    const cpStore = new FileCheckpointStore({ configDir: cfgDir });
    const cp = cpStore.recordTurnCheckpoint({
      sessionId: created.id,
      workspace: wsDir,
      turnId: "t_rpc_1",
      label: "Before change",
      touchedPaths: ["app.txt"],
    });
    fs.writeFileSync(fileA, "after-rpc");

    const listRes = await rpc.request("checkpoint/list", { sessionId: created.id });
    assert.equal(listRes.checkpoints.length, 1);
    assert.equal(listRes.checkpoints[0].id, cp.id);
    assert.deepEqual(listRes.checkpoints[0].files, ["app.txt"]);

    const dryAck = await rpc.request("v2/command", shared.createCommandEnvelope({
      commandId: "rpc_cp_dry",
      clientId: "test",
      sessionId: created.id,
      type: shared.COMMAND_TYPES.APPLY_FILE_REWIND,
      payload: { checkpointId: cp.id, dryRun: true },
    }));
    assert.equal(dryAck.status, "accepted");
    assert.equal(dryAck.data?.dryRun, true);
    assert.deepEqual(dryAck.data?.wouldRestore, ["app.txt"]);
    assert.deepEqual(dryAck.data?.wouldDelete, []);
    assert.equal(fs.readFileSync(fileA, "utf8"), "after-rpc");

    const rewAck = await rpc.request("v2/command", shared.createCommandEnvelope({
      commandId: "rpc_cp_apply",
      clientId: "test",
      sessionId: created.id,
      type: shared.COMMAND_TYPES.APPLY_FILE_REWIND,
      payload: { checkpointId: cp.id },
    }));
    assert.equal(rewAck.status, "accepted");
    assert.equal(rewAck.data?.dryRun, false);
    assert.deepEqual(rewAck.data?.restored, ["app.txt"]);
    assert.deepEqual(rewAck.data?.deleted, []);
    assert.equal(fs.readFileSync(fileA, "utf8"), "before-rpc");
    await waitFor(() => rewindNotifications.length >= 2);
    assert.ok(rewindNotifications.some((n) => n.dryRun === true && n.wouldRestore?.[0] === "app.txt"));
    assert.ok(rewindNotifications.some((n) => n.dryRun === false && n.restored?.[0] === "app.txt"));

    const wsList = await rpc.request("checkpoint/list", {});
    assert.equal(wsList.checkpoints.length, 1);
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

test("runAgentTurn records checkpoints for write_file and returns assistantText", async () => {
  const h = createHarness();
  try {
    const filePath = path.join(h.ws, "hello.txt");
    fs.writeFileSync(filePath, "initial");

    const sid = h.storage.createSession({ title: "Loop CP", workspace: h.ws }).id;
    const session = h.storage.getSession(sid);
    const events = [];
    let callIdx = 0;
    const origFetch = globalThis.fetch;

    globalThis.fetch = async () => {
      callIdx += 1;
      const chunks = callIdx === 1
        ? [
            'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"tc1","function":{"name":"write_file","arguments":"{\\"path\\":\\"hello.txt\\",\\"content\\":\\"updated\\"}"}}]}}]}\n\n',
            'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}\n\n',
          ]
        : [
            'data: {"choices":[{"delta":{"content":"Updated hello.txt <goal_complete/>"},"finish_reason":"stop"}]}\n\n',
          ];
      const enc = new TextEncoder();
      let i = 0;
      return new Response(new ReadableStream({
        pull(ctrl) {
          if (i >= chunks.length) return ctrl.close();
          ctrl.enqueue(enc.encode(chunks[i++]));
        },
      }), { status: 200, headers: { "content-type": "text/event-stream" } });
    };

    try {
      const res = await runAgentTurn({
        session,
        userText: "update hello.txt",
        provider: { protocol: "openai", baseUrl: "http://mock/v1", apiKey: "k", model: "m" },
        config: { permissionMode: "full" },
        storage: h.storage,
        emit: (ev) => events.push(ev),
        extensions: { checkpointStore: h.checkpointStore },
      });
      assert.equal(res.ok, true);
      assert.equal(res.assistantText, "Updated hello.txt <goal_complete/>");
      assert.equal(fs.readFileSync(filePath, "utf8"), "updated");

      const cps = h.checkpointStore.listCheckpoints({ workspace: h.ws, sessionId: sid });
      assert.equal(cps.length, 1);
      assert.deepEqual(cps[0].files, ["hello.txt"]);
      assert.ok(events.some((e) => e.type === "checkpoint_created" && e.checkpoint.id === cps[0].id));

      const rew = h.checkpointStore.applyRewind({ workspace: h.ws, sessionId: sid, checkpointId: cps[0].id });
      assert.equal(rew.ok, true);
      assert.equal(fs.readFileSync(filePath, "utf8"), "initial");
    } finally {
      globalThis.fetch = origFetch;
    }
  } finally {
    h.cleanup();
  }
});

test("checkpoint/list rejects cross-workspace enumeration when sessionId is omitted", async () => {
  const cfgDir = makeTempDir("openzcode-p2-cp-sec-cfg-");
  const wsDir = makeTempDir("openzcode-p2-cp-sec-ws-");
  const otherDir = makeTempDir("openzcode-p2-cp-sec-other-");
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

  try {
    await rpc.request("initialize", {});

    // Passing defaultWorkspace itself (even with trailing separator) is allowed.
    const sameRes = await rpc.request("checkpoint/list", { workspace: `${wsDir}${path.sep}` });
    assert.deepEqual(sameRes, { checkpoints: [] });

    // Passing an arbitrary other directory must be rejected with -32003.
    await assert.rejects(
      () => rpc.request("checkpoint/list", { workspace: otherDir }),
      (err) => err && err.code === -32003 && /defaultWorkspace|access denied/i.test(err.message)
    );
  } finally {
    rpc.close();
    proc.stdin.end();
    await new Promise((resolve) => {
      const t = setTimeout(() => { proc.kill("SIGKILL"); resolve(); }, 3000);
      proc.once("exit", () => { clearTimeout(t); resolve(); });
    });
    fs.rmSync(cfgDir, { recursive: true, force: true });
    fs.rmSync(wsDir, { recursive: true, force: true });
    fs.rmSync(otherDir, { recursive: true, force: true });
  }
});

/* ---------------- 5. Phase B: archive, rename, deleteArchived, usage/stats ---------------- */

test("SqliteStorage and JsonStorage share parity for archiveSession, deleteArchivedSessions, and getUsageStats", () => {
  const tmp = makeTempDir("openzcode-pB-store-");
  const wsA = path.join(tmp, "wsA");
  const wsB = path.join(tmp, "wsB");
  fs.mkdirSync(wsA, { recursive: true });
  fs.mkdirSync(wsB, { recursive: true });

  const stores = [
    ["json", new JsonStorage(path.join(tmp, "db.json"))],
  ];
  try {
    stores.push(["sqlite", new SqliteStorage(path.join(tmp, "db.sqlite"))]);
  } catch (err) {
    // Allow environments lacking node:sqlite to still test JsonStorage.
    if (!String(err?.message || "").includes("sqlite")) throw err;
  }

  try {
    for (const [label, store] of stores) {
      const s1 = store.createSession({ title: "Active", workspace: wsA });
      const s2 = store.createSession({ title: "To Archive", workspace: wsA });
      const s3 = store.createSession({ title: "Other WS Archived", workspace: wsB });

      store.recordModelUsage({
        sessionId: s1.id,
        model: "glm-test",
        promptTokens: 120,
        completionTokens: 80,
        durationMs: 250,
      });
      store.recordToolUse({ sessionId: s1.id, tool: "read_file", ok: true, durationMs: 12 });
      store.recordToolUse({ sessionId: s1.id, tool: "bash", ok: false, durationMs: 88 });

      const arch = store.archiveSession(s2.id, true);
      assert.equal(Boolean(arch.archived), true, `${label}: archiveSession(true)`);
      store.archiveSession(s3.id, true);

      const unarch = store.archiveSession(s2.id, false);
      assert.equal(Boolean(unarch.archived), false, `${label}: archiveSession(false)`);
      store.archiveSession(s2.id, true);

      const stats = store.getUsageStats({ days: 28 });
      assert.equal(stats.days, 28, `${label}: days`);
      assert.equal(stats.sessionsCount, 3, `${label}: sessionsCount`);
      assert.equal(stats.archivedCount, 2, `${label}: archivedCount`);
      assert.equal(stats.requests, 1, `${label}: requests`);
      assert.equal(stats.promptTokens, 120, `${label}: promptTokens`);
      assert.equal(stats.completionTokens, 80, `${label}: completionTokens`);
      assert.equal(stats.totalTokens, 200, `${label}: totalTokens`);
      assert.equal(stats.toolCalls, 2, `${label}: toolCalls`);
      assert.equal(stats.toolErrors, 1, `${label}: toolErrors`);
      assert.equal(stats.daily.length, 28, `${label}: daily len`);
      assert.equal(stats.byModel[0].model, "glm-test", `${label}: byModel`);

      const delA = store.deleteArchivedSessions({ workspace: wsA });
      assert.equal(delA.deleted, 1, `${label}: deleteArchivedSessions scoped to wsA`);
      assert.equal(store.getSession(s2.id), null, `${label}: s2 deleted`);
      assert.ok(store.getSession(s1.id), `${label}: active s1 preserved`);
      assert.ok(store.getSession(s3.id), `${label}: wsB archived s3 preserved`);

      store.close?.();
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("app-server exposes session/rename, session/archive, session/deleteArchived, and usage/stats", async () => {
  const cfgDir = makeTempDir("openzcode-pB-rpc-cfg-");
  const wsDir = makeTempDir("openzcode-pB-rpc-ws-");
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

  try {
    await rpc.request("initialize", {});
    const s1 = await rpc.request("session/create", { title: "Initial" });
    const s2 = await rpc.request("session/create", { title: "Archive Me" });

    const renamed = await rpc.request("session/rename", { sessionId: s1.id, title: "Updated Title" });
    assert.equal(renamed.title, "Updated Title");
    await assert.rejects(() => rpc.request("session/rename", { sessionId: s1.id, title: "   " }));

    const archived = await rpc.request("session/archive", { sessionId: s2.id, archived: true });
    assert.equal(archived.archived, true);

    const statsBefore = await rpc.request("usage/stats", { days: 14 });
    assert.equal(statsBefore.days, 14);
    assert.equal(statsBefore.sessionsCount, 2);
    assert.equal(statsBefore.archivedCount, 1);

    const delRes = await rpc.request("session/deleteArchived", { workspace: wsDir });
    assert.equal(delRes.deleted, 1);

    const listAfter = await rpc.request("session/list", {});
    assert.equal(listAfter.some((s) => s.id === s2.id), false);
    assert.equal(listAfter.some((s) => s.id === s1.id && s.title === "Updated Title"), true);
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

test("sanitizeImageAttachments validates MIME allowlist, strips data URL prefix, caps at 4, and rejects SVG/bad base64", () => {
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
  const res = sanitizeImageAttachments([
    { type: "image", mime: "image/png", data: `data:image/png;base64,${png}`, name: "one.png" },
    { type: "image", mime: "image/svg+xml", data: "PHN2Zz48L3N2Zz4=", name: "xss.svg" },
    { type: "image", mime: "image/jpeg", data: "bad!base64??", name: "corrupt.jpg" },
    { type: "text", mime: "image/png", data: png },
    { type: "image", mime: "image/webp", data: png, name: "two.webp" },
    { type: "image", mime: "image/gif", data: png, name: "three.gif" },
    { type: "image", mime: "image/jpeg", data: png, name: "four.jpg" },
    { type: "image", mime: "image/png", data: png, name: "five-dropped.png" },
  ]);
  assert.equal(res.length, 4);
  assert.deepEqual(res.map((x) => x.name), ["one.png", "two.webp", "three.gif", "four.jpg"]);
  assert.equal(res[0].data, png);
  assert.equal(res[0].mime, "image/png");
});

test("openzcode doctor --json reports structured environment diagnostics", () => {
  const cfgDir = makeTempDir("oz-doc-cfg-");
  const wsDir = makeTempDir("oz-doc-ws-");
  const entry = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../src/index.js");
  try {
    const out = execFileSync(process.execPath, [entry, "doctor", "--json"], {
      encoding: "utf8",
      env: {
        ...process.env,
        OPENZCODE_CONFIG_DIR: cfgDir,
        OPENZCODE_WORKSPACE: wsDir,
      },
    });
    const report = JSON.parse(out);
    assert.equal(report.ok, true);
    assert.equal(Array.isArray(report.checks), true);
    const ids = new Set(report.checks.map((c) => c.id));
    for (const req of ["node", "config_dir", "config_file", "providers", "storage", "git", "sandbox", "workspace"]) {
      assert.equal(ids.has(req), true, `missing doctor check: ${req}`);
    }
  } finally {
    fs.rmSync(cfgDir, { recursive: true, force: true });
    fs.rmSync(wsDir, { recursive: true, force: true });
  }
});


