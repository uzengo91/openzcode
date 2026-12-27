import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const shared = require("../src/index.js");

const {
  normalizeWorkspacePath,
  workspaceKey,
  createLocalScope,
  isSameScope,
  NDJSON_DELIMITER,
  encodeNdjsonFrame,
  createNdjsonDecoder,
  UNIFIED_PROTOCOL_VERSION,
  MODES,
  EFFORTS,
  ACK_STATUSES,
  INTERACTION_KINDS,
  SUBSCRIBE_PROFILES,
  COMMAND_TYPES,
  COMMAND_TYPE_LIST,
  COMMAND_TYPE_SET,
  TOPICS,
  normalizeMode,
  normalizeEffort,
  createCommandEnvelope,
  validateCommandEnvelope,
  validateSubscribeParams,
  createAck,
  createSnapshotFrame,
  createDeltaFrame,
  PHASES,
  DELTA_OP_TYPES,
  createEmptySnapshot,
  applyDeltaOps,
  applyProjectionFrame,
  LOCAL_PLATFORM_METHODS,
  LOCAL_PLATFORM_METHOD_LIST,
  LOCAL_PLATFORM_METHOD_SET,
  ENGINE_EXTENSION_METHODS,
  ENGINE_EXTENSION_METHOD_SET,
  REMOTE_CONTROL_METHODS,
  REMOTE_CONTROL_METHOD_SET,
  CHANNELS_CONTROL_METHODS,
  CHANNELS_CONTROL_METHOD_SET,
  APP_CONTROL_METHODS,
  APP_CONTROL_METHOD_SET,
  PLATFORM_METHODS,
  PLATFORM_METHOD_LIST,
  PLATFORM_METHOD_SET,
  isLocalPlatformMethod,
  isRemoteControlMethod,
  isChannelsControlMethod,
  isPlatformMethod,
} = shared;

function deepFreeze(obj) {
  if (!obj || typeof obj !== "object") return obj;
  Object.freeze(obj);
  for (const key of Object.keys(obj)) {
    deepFreeze(obj[key]);
  }
  return obj;
}

/* ---------------- workspace ---------------- */

test("workspace: normalizeWorkspacePath handles empty, ~, slashes, Windows, UNC, dot segments", () => {
  assert.equal(normalizeWorkspacePath(""), "");
  assert.equal(normalizeWorkspacePath("   "), "");
  assert.equal(normalizeWorkspacePath(null), "");
  assert.equal(normalizeWorkspacePath(undefined), "");
  assert.equal(normalizeWorkspacePath(123), "");

  assert.equal(normalizeWorkspacePath("/"), "/");
  assert.equal(normalizeWorkspacePath("///"), "/");
  assert.equal(normalizeWorkspacePath("/a/b/c/"), "/a/b/c");
  assert.equal(normalizeWorkspacePath("/a//b/./c/../d///"), "/a/b/d");

  assert.equal(normalizeWorkspacePath("~", "/home/alice/"), "/home/alice");
  assert.equal(normalizeWorkspacePath("~/proj/", "/home/alice"), "/home/alice/proj");
  assert.equal(normalizeWorkspacePath("~\\proj\\sub\\", "/home/alice"), "/home/alice/proj/sub");
  assert.equal(normalizeWorkspacePath("~/repo/", "/"), "/repo");
  assert.equal(normalizeWorkspacePath("~", "/"), "/");
  assert.equal(normalizeWorkspacePath("~bob/repo"), "~bob/repo");

  assert.equal(normalizeWorkspacePath("C:\\Users\\alice\\repo\\"), "C:/Users/alice/repo");
  assert.equal(normalizeWorkspacePath("C:\\"), "C:/");
  assert.equal(normalizeWorkspacePath("C:"), "C:/");
  assert.equal(normalizeWorkspacePath("D:/work//app/"), "D:/work/app");
  assert.equal(normalizeWorkspacePath("\\\\server\\share\\dir\\"), "//server/share/dir");
  assert.equal(normalizeWorkspacePath("\\\\server\\share\\"), "//server/share");
});

test("workspace: workspaceKey, createLocalScope, isSameScope", () => {
  assert.equal(workspaceKey("/repo/app/"), "/repo/app");
  assert.equal(workspaceKey({ workspacePath: "/repo/app/" }), "/repo/app");
  assert.equal(workspaceKey({ workspacePath: "/repo/app/", workspaceIdentity: "  " }), "/repo/app");
  assert.equal(
    workspaceKey({ workspacePath: "/repo/app/", workspaceIdentity: "  gh:uzengo91/openzcode  " }),
    "gh:uzengo91/openzcode"
  );
  assert.equal(workspaceKey(null), "");

  const scope = createLocalScope("C:\\work\\openzcode\\");
  assert.deepEqual(scope, { kind: "local", workspacePath: "C:/work/openzcode" });

  assert.equal(isSameScope("/repo/app/", { workspacePath: "/repo/app" }), true);
  assert.equal(
    isSameScope(
      { workspacePath: "/a", workspaceIdentity: "id-1" },
      { workspacePath: "/b", workspaceIdentity: "id-1" }
    ),
    true
  );
  assert.equal(
    isSameScope(
      { workspacePath: "/a", workspaceIdentity: "id-1" },
      { workspacePath: "/a" }
    ),
    false
  );
  assert.equal(isSameScope("", ""), false);
  assert.equal(isSameScope(null, undefined), false);
});

/* ---------------- framing ---------------- */

test("framing: encodeNdjsonFrame emits strict LF and guards unserializable values", () => {
  assert.equal(NDJSON_DELIMITER, "\n");
  const frame = encodeNdjsonFrame({ hello: "line1\nline2", text: "  padded  " });
  assert.ok(frame.endsWith("\n"));
  assert.equal(frame.endsWith("\r\n"), false);
  assert.equal(frame.indexOf("\n"), frame.length - 1);
  assert.deepEqual(JSON.parse(frame), { hello: "line1\nline2", text: "  padded  " });

  assert.throws(() => encodeNdjsonFrame(undefined), TypeError);
  assert.throws(() => encodeNdjsonFrame(() => {}), TypeError);
});

test("framing: createNdjsonDecoder handles split chunks, UTF-8 splits, CRLF, no trim, and malformed lines", () => {
  const messages = [];
  const errors = [];
  const decoder = createNdjsonDecoder(
    (msg) => messages.push(msg),
    (err, rawLine) => errors.push({ err, rawLine })
  );

  // Split across frame boundaries, CRLF boundary, and multi-byte UTF-8 character
  const line1 = encodeNdjsonFrame({ id: 1, text: "  你好世界  " });
  const line2 = '{"id":2,"text":"crlf"}\r\n';
  const bad = "  {not-json}  \r\n";
  const line3 = encodeNdjsonFrame({ id: 3, ok: true });
  const raw = Buffer.from(line1 + "\n\r\n" + line2 + bad + line3, "utf8");

  // Push byte-by-byte to stress chunk truncation and UTF-8 multi-byte boundaries
  for (let i = 0; i < raw.length; i += 1) {
    decoder.push(raw.subarray(i, i + 1));
  }
  // Trailing unterminated frame flushed on end()
  decoder.push('{"id":4,"tail":true}');
  assert.equal(messages.length, 3);
  decoder.end();

  assert.deepEqual(messages, [
    { id: 1, text: "  你好世界  " },
    { id: 2, text: "crlf" },
    { id: 3, ok: true },
    { id: 4, tail: true },
  ]);
  assert.equal(errors.length, 1);
  // Raw line was NOT trimmed before parsing/error reporting
  assert.equal(errors[0].rawLine, "  {not-json}  ");
  assert.ok(errors[0].err instanceof SyntaxError);
});

test("framing: decoder reset discards incomplete buffer", () => {
  const messages = [];
  const decoder = createNdjsonDecoder((msg) => messages.push(msg));
  decoder.push('{"partial":');
  decoder.reset();
  decoder.push('{"fresh":true}\n');
  decoder.end();
  assert.deepEqual(messages, [{ fresh: true }]);
});

/* ---------------- protocol ---------------- */

test("protocol: version, enums, mode/effort normalization, topics", () => {
  assert.equal(UNIFIED_PROTOCOL_VERSION, "2.0");
  assert.deepEqual(MODES, ["plan", "ask", "auto", "full"]);
  assert.deepEqual(EFFORTS, ["low", "medium", "high"]);
  assert.deepEqual(ACK_STATUSES, ["accepted", "rejected", "stale", "duplicate", "noop", "failed"]);
  assert.deepEqual(INTERACTION_KINDS, ["permission", "question", "plan"]);
  assert.deepEqual(SUBSCRIBE_PROFILES, ["desktop-continuous", "web-remote-replayable"]);

  assert.equal(COMMAND_TYPE_LIST.length, 20);
  assert.equal(COMMAND_TYPE_SET.size, 20);
  assert.equal(COMMAND_TYPES.RESOLVE_INTERACTION, "resolveInteraction");
  assert.equal(COMMAND_TYPES.SET_GOAL, "setGoal");
  assert.equal(COMMAND_TYPES.APPLY_FILE_REWIND, "applyFileRewind");

  assert.equal(normalizeMode("yolo"), "full");
  assert.equal(normalizeMode(" YOLO "), "full");
  assert.equal(normalizeMode("plan"), "plan");
  assert.equal(normalizeMode("ask"), "ask");
  assert.equal(normalizeMode("auto"), "auto");
  assert.equal(normalizeMode("full"), "full");
  assert.equal(normalizeMode("unsafe"), null);
  assert.equal(normalizeMode(null), null);

  assert.equal(normalizeEffort("LOW"), "low");
  assert.equal(normalizeEffort("medium"), "medium");
  assert.equal(normalizeEffort("high"), "high");
  assert.equal(normalizeEffort("max"), null);

  assert.equal(TOPICS.conversationTopic("sess-1"), "conversation:sess-1");
  assert.equal(TOPICS.sessionsIndexTopic("/repo/x/"), "sessions-index:/repo/x");
  assert.equal(
    TOPICS.workspaceConfigTopic({ workspacePath: "/repo/x", workspaceIdentity: "ws-id" }),
    "workspace-config:ws-id"
  );
  assert.throws(() => TOPICS.conversationTopic("  "), TypeError);
  assert.throws(() => TOPICS.sessionsIndexTopic(""), TypeError);
  assert.throws(() => TOPICS.workspaceConfigTopic(null), TypeError);
});

test("protocol: command envelope creation, validation, and legacy mode normalization", () => {
  const env = createCommandEnvelope({
    clientId: "ui-1",
    sessionId: "sess-1",
    type: COMMAND_TYPES.SWITCH_MODE,
    payload: { mode: "yolo" },
    baseRevision: 3,
    baseLogEpoch: 1,
  });
  assert.equal(env.protocolVersion, "2.0");
  assert.ok(env.commandId.startsWith("cmd_"));

  const validMode = validateCommandEnvelope(env);
  assert.equal(validMode.ok, true);
  assert.equal(validMode.value.payload.mode, "full");
  // Original input not mutated
  assert.equal(env.payload.mode, "yolo");
  assert.equal(validMode.value.baseRevision, 3);
  assert.equal(validMode.value.baseLogEpoch, 1);

  const createEnv = createCommandEnvelope({
    commandId: "c1",
    clientId: "ui-1",
    type: COMMAND_TYPES.CREATE_SESSION,
    payload: { title: "Demo", mode: "yolo", effort: "HIGH" },
  });
  const validCreate = validateCommandEnvelope(createEnv);
  assert.equal(validCreate.ok, true);
  assert.equal(validCreate.value.sessionId, "");
  assert.equal(validCreate.value.payload.mode, "full");
  assert.equal(validCreate.value.payload.effort, "high");

  const validResolve = validateCommandEnvelope(
    createCommandEnvelope({
      commandId: "c2",
      clientId: "ui-1",
      sessionId: "s1",
      type: COMMAND_TYPES.RESOLVE_INTERACTION,
      payload: { interactionId: "q_1", kind: "question", answers: ["A"] },
    })
  );
  assert.equal(validResolve.ok, true);

  // Invalid cases
  assert.equal(validateCommandEnvelope(null).ok, false);
  assert.equal(validateCommandEnvelope({ ...env, protocolVersion: "1.0" }).ok, false);
  assert.equal(validateCommandEnvelope({ ...env, commandId: "" }).ok, false);
  assert.equal(validateCommandEnvelope({ ...env, clientId: "" }).ok, false);
  assert.equal(validateCommandEnvelope({ ...env, sessionId: "" }).ok, false);
  assert.equal(validateCommandEnvelope({ ...env, type: "unknownCmd" }).ok, false);
  assert.equal(validateCommandEnvelope({ ...env, baseRevision: -1 }).ok, false);
  assert.equal(validateCommandEnvelope({ ...env, baseLogEpoch: 1.5 }).ok, false);
  assert.equal(
    validateCommandEnvelope({ ...env, payload: { mode: "bogus" } }).ok,
    false
  );
  assert.equal(
    validateCommandEnvelope(
      createCommandEnvelope({
        commandId: "c3",
        clientId: "ui-1",
        sessionId: "s1",
        type: COMMAND_TYPES.SEND_TEXT,
        payload: { text: "   " },
      })
    ).ok,
    false
  );
  assert.equal(
    validateCommandEnvelope(
      createCommandEnvelope({
        commandId: "c4",
        clientId: "ui-1",
        sessionId: "s1",
        type: COMMAND_TYPES.REORDER_QUEUE_ITEM,
        payload: { itemId: "q1", toIndex: -1 },
      })
    ).ok,
    false
  );
  assert.equal(
    validateCommandEnvelope(
      createCommandEnvelope({
        commandId: "c5",
        clientId: "ui-1",
        sessionId: "s1",
        type: COMMAND_TYPES.RESOLVE_INTERACTION,
        payload: { interactionId: "p1", kind: "other" },
      })
    ).ok,
    false
  );
});

test("protocol: validateSubscribeParams, createAck, createSnapshotFrame, createDeltaFrame", () => {
  const subDefault = validateSubscribeParams({ topic: "conversation:s1" });
  assert.deepEqual(subDefault, {
    ok: true,
    value: { topic: "conversation:s1", profile: "desktop-continuous" },
  });

  const subWeb = validateSubscribeParams({
    topic: "conversation:s1",
    baseSeq: 5,
    baseLogEpoch: 2,
    profile: "web-remote-replayable",
  });
  assert.deepEqual(subWeb, {
    ok: true,
    value: {
      topic: "conversation:s1",
      baseSeq: 5,
      baseLogEpoch: 2,
      profile: "web-remote-replayable",
    },
  });

  assert.equal(validateSubscribeParams({ topic: "" }).ok, false);
  assert.equal(validateSubscribeParams({ topic: "t", profile: "bad" }).ok, false);
  assert.equal(validateSubscribeParams({ topic: "t", baseSeq: -1 }).ok, false);

  const ack = createAck({
    commandId: "cmd_1",
    status: "accepted",
    revision: 2,
    logEpoch: 1,
    sessionId: "s1",
  });
  assert.deepEqual(ack, {
    type: "ack",
    protocolVersion: "2.0",
    commandId: "cmd_1",
    status: "accepted",
    revision: 2,
    logEpoch: 1,
    sessionId: "s1",
  });
  assert.throws(() => createAck({ commandId: "cmd_1", status: "bogus" }), TypeError);

  const snap = createEmptySnapshot({ sessionId: "s1", workspaceScope: "/repo/" });
  const snapFrame = createSnapshotFrame({
    topic: TOPICS.conversationTopic("s1"),
    logEpoch: 1,
    seq: 1,
    revision: 1,
    snapshot: snap,
    sourceCommandId: "cmd_1",
  });
  assert.equal(snapFrame.type, "snapshot");
  assert.equal(snapFrame.sourceCommandId, "cmd_1");

  const deltaFrame = createDeltaFrame({
    topic: TOPICS.conversationTopic("s1"),
    logEpoch: 1,
    fromSeq: 1,
    toSeq: 2,
    revision: 2,
    ops: [{ op: "phase", phase: "running" }],
  });
  assert.equal(deltaFrame.type, "delta");
  assert.throws(
    () =>
      createDeltaFrame({
        topic: "conversation:s1",
        logEpoch: 1,
        fromSeq: 3,
        toSeq: 2,
        revision: 1,
        ops: [],
      }),
    TypeError
  );
});

/* ---------------- projection ---------------- */

test("projection: applyDeltaOps is pure/immutable and covers all 16 op types", () => {
  assert.deepEqual(PHASES, ["idle", "running", "waiting_interaction", "compacting", "error"]);
  assert.equal(DELTA_OP_TYPES.length, 16);

  const base = deepFreeze(
    createEmptySnapshot({
      sessionId: "s1",
      workspaceScope: "/repo/demo/",
      model: "claude-sonnet",
      mode: "yolo",
      effort: "low",
    })
  );
  assert.equal(base.mode, "full");
  assert.equal(base.workspaceScope.workspacePath, "/repo/demo");
  assert.equal(base.autoDrain, true);

  const after = applyDeltaOps(base, [
    { op: "session_meta", title: "Refactoring", updatedAt: 100 },
    { op: "phase", phase: "running" },
    { op: "item_upsert", item: { id: "m1", kind: "message", role: "user", text: "Hi" } },
    { op: "item_upsert", item: { id: "t1", kind: "tool", status: "pending" } },
    { op: "item_patch", id: "t1", patch: { status: "done", output: "ok" } },
    { op: "live_text_append", text: "Hello " },
    { op: "live_text_append", text: "world" },
    { op: "queue_set", queue: [{ id: "q1", text: "next" }] },
    { op: "auto_drain_set", enabled: false },
    { op: "interaction_upsert", interaction: { id: "int1", kind: "permission" } },
    { op: "todos_set", todos: [{ id: "td1", content: "Ship it", status: "pending" }] },
    { op: "usage_add", usage: { inputTokens: 100, outputTokens: 25, costUsd: 0.01 } },
    { op: "usage_add", usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15, cacheReadTokens: 4 } },
    { op: "goal_set", goal: { summary: "Zero regressions" } },
    { op: "error_set", error: { message: "transient" } },
    { op: "config_set", model: "gpt-5", providerId: "prov-1", mode: "plan", effort: "high" },
  ]);

  assert.equal(after.title, "Refactoring");
  assert.equal(after.updatedAt, 100);
  assert.equal(after.phase, "running");
  assert.deepEqual(after.items, [
    { id: "m1", kind: "message", role: "user", text: "Hi" },
    { id: "t1", kind: "tool", status: "done", output: "ok" },
  ]);
  assert.equal(after.liveText, "Hello world");
  assert.deepEqual(after.queue, [{ id: "q1", text: "next" }]);
  assert.equal(after.autoDrain, false);
  assert.deepEqual(after.pendingInteractions, [{ id: "int1", kind: "permission" }]);
  assert.deepEqual(after.todos, [{ id: "td1", content: "Ship it", status: "pending" }]);
  assert.deepEqual(after.usage, {
    inputTokens: 110,
    outputTokens: 30,
    cacheReadTokens: 4,
    cacheWriteTokens: 0,
    totalTokens: 140,
    costUsd: 0.01,
  });
  assert.deepEqual(after.goal, { summary: "Zero regressions" });
  assert.deepEqual(after.lastError, { message: "transient" });
  assert.equal(after.model, "gpt-5");
  assert.equal(after.providerId, "prov-1");
  assert.equal(after.mode, "plan");
  assert.equal(after.effort, "high");

  const afterFollowUp = applyDeltaOps(deepFreeze(after), [
    { op: "interaction_remove", id: "int1" },
    { op: "live_text_reset" },
    { op: "items_replace", items: [{ id: "m2", kind: "compact", summary: "Compacted" }] },
    { op: "goal_set", goal: null },
    { op: "error_set", error: null },
    { op: "future_unknown_op", data: 123 },
  ]);
  assert.deepEqual(afterFollowUp.pendingInteractions, []);
  assert.equal(afterFollowUp.liveText, "");
  assert.deepEqual(afterFollowUp.items, [{ id: "m2", kind: "compact", summary: "Compacted" }]);
  assert.equal(afterFollowUp.goal, null);
  assert.equal(afterFollowUp.lastError, null);
  // Original snapshot remained untouched
  assert.equal(base.items.length, 0);
  assert.equal(base.liveText, "");
  assert.equal(base.phase, "idle");
});

test("projection: applyProjectionFrame enforces logEpoch and seq strictly", () => {
  const topic = TOPICS.conversationTopic("s1");
  const initialSnap = createEmptySnapshot({ sessionId: "s1", workspaceScope: "/repo" });

  // Delta with no base snapshot triggers need_resync
  const noBaseDelta = createDeltaFrame({
    topic,
    logEpoch: 1,
    fromSeq: 0,
    toSeq: 1,
    revision: 1,
    ops: [{ op: "phase", phase: "running" }],
  });
  assert.equal(applyProjectionFrame(null, noBaseDelta).status, "need_resync");

  // Initial snapshot applies cleanly
  const sFrame = createSnapshotFrame({
    topic,
    logEpoch: 2,
    seq: 5,
    revision: 5,
    snapshot: initialSnap,
  });
  const r1 = applyProjectionFrame(null, sFrame);
  assert.equal(r1.status, "applied");
  assert.equal(r1.snapshot.logEpoch, 2);
  assert.equal(r1.snapshot.seq, 5);
  assert.equal(r1.snapshot.revision, 5);

  // Stale snapshot (older epoch or older seq) ignored
  const staleEpochSnap = createSnapshotFrame({
    topic,
    logEpoch: 1,
    seq: 99,
    revision: 99,
    snapshot: initialSnap,
  });
  assert.equal(applyProjectionFrame(r1.snapshot, staleEpochSnap).status, "ignored_stale");

  const staleSeqSnap = createSnapshotFrame({
    topic,
    logEpoch: 2,
    seq: 4,
    revision: 9,
    snapshot: initialSnap,
  });
  assert.equal(applyProjectionFrame(r1.snapshot, staleSeqSnap).status, "ignored_stale");

  // Matching delta applies
  const d1 = createDeltaFrame({
    topic,
    logEpoch: 2,
    fromSeq: 5,
    toSeq: 6,
    revision: 6,
    ops: [{ op: "phase", phase: "running" }, { op: "live_text_append", text: "hi" }],
  });
  const r2 = applyProjectionFrame(r1.snapshot, d1);
  assert.equal(r2.status, "applied");
  assert.equal(r2.snapshot.seq, 6);
  assert.equal(r2.snapshot.phase, "running");
  assert.equal(r2.snapshot.liveText, "hi");

  // Duplicate / older delta ignored
  assert.equal(applyProjectionFrame(r2.snapshot, d1).status, "ignored_stale");

  // Older epoch delta ignored
  const oldEpochDelta = createDeltaFrame({
    topic,
    logEpoch: 1,
    fromSeq: 6,
    toSeq: 7,
    revision: 7,
    ops: [],
  });
  assert.equal(applyProjectionFrame(r2.snapshot, oldEpochDelta).status, "ignored_stale");

  // Newer epoch delta triggers need_resync
  const newEpochDelta = createDeltaFrame({
    topic,
    logEpoch: 3,
    fromSeq: 6,
    toSeq: 7,
    revision: 7,
    ops: [],
  });
  assert.equal(applyProjectionFrame(r2.snapshot, newEpochDelta).status, "need_resync");

  // Sequence gap triggers need_resync
  const gapDelta = createDeltaFrame({
    topic,
    logEpoch: 2,
    fromSeq: 7,
    toSeq: 8,
    revision: 8,
    ops: [{ op: "live_text_append", text: "!" }],
  });
  const rGap = applyProjectionFrame(r2.snapshot, gapDelta);
  assert.equal(rGap.status, "need_resync");
  assert.equal(rGap.snapshot, r2.snapshot);

  // Overlapping delta (fromSeq < current < toSeq) triggers need_resync
  const overlapDelta = createDeltaFrame({
    topic,
    logEpoch: 2,
    fromSeq: 5,
    toSeq: 7,
    revision: 7,
    ops: [],
  });
  assert.equal(applyProjectionFrame(r2.snapshot, overlapDelta).status, "need_resync");

  // Malformed sequence fields trigger need_resync without corrupting snapshot
  assert.equal(
    applyProjectionFrame(r2.snapshot, { type: "snapshot", snapshot: initialSnap }).status,
    "need_resync"
  );
  assert.equal(
    applyProjectionFrame(r2.snapshot, { type: "delta", logEpoch: 2, fromSeq: 6, toSeq: 5, revision: 7, ops: [] }).status,
    "need_resync"
  );
  const badOpsRes = applyProjectionFrame(r2.snapshot, {
    type: "delta",
    logEpoch: 2,
    fromSeq: 6,
    toSeq: 7,
    revision: 7,
    ops: "not-an-array",
  });
  assert.equal(badOpsRes.status, "need_resync");
  assert.equal(badOpsRes.snapshot, r2.snapshot);
  assert.equal(badOpsRes.snapshot.seq, 6);
});

/* ---------------- platform ---------------- */

test("platform: grouped RPC/event constants, disjoint routing sets, and predicates", () => {
  assert.deepEqual(LOCAL_PLATFORM_METHODS, {
    FS_LIST: "fs/list",
    FS_READ: "fs/read",
    FS_WRITE: "fs/write",
    FS_MKDIR: "fs/mkdir",
    FS_RENAME: "fs/rename",
    FS_DELETE: "fs/delete",
    FS_SEARCH: "fs/search",
    GIT_STATUS: "git/status",
    GIT_DIFF: "git/diff",
    GIT_BRANCHES: "git/branches",
    GIT_CHECKOUT: "git/checkout",
    GIT_STAGE: "git/stage",
    GIT_UNSTAGE: "git/unstage",
    GIT_COMMIT: "git/commit",
    GIT_LOG: "git/log",
    TERMINAL_CREATE: "terminal/create",
    TERMINAL_WRITE: "terminal/write",
    TERMINAL_RESIZE: "terminal/resize",
    TERMINAL_KILL: "terminal/kill",
    TERMINAL_LIST: "terminal/list",
    TERMINAL_DATA: "terminal/data",
    TERMINAL_EXIT: "terminal/exit",
    WORKSPACE_PICK: "workspace/pick",
    APP_STATE: "app/state",
  });
  assert.deepEqual(ENGINE_EXTENSION_METHODS, {
    CHECKPOINT_LIST: "checkpoint/list",
    CHECKPOINT_REWOUND: "checkpoint/rewound",
    SANDBOX_STATUS: "sandbox/status",
  });
  assert.deepEqual(REMOTE_CONTROL_METHODS, {
    REMOTE_LIST: "remote/list",
    REMOTE_CONNECT: "remote/connect",
    REMOTE_DISCONNECT: "remote/disconnect",
  });
  assert.deepEqual(CHANNELS_CONTROL_METHODS, {
    CHANNELS_STATUS: "channels/status",
    CHANNELS_PAIR: "channels/pair",
  });
  assert.deepEqual(APP_CONTROL_METHODS, {
    APP_CHECK_UPDATE: "app/checkUpdate",
  });

  // Frozen objects & lists
  for (const obj of [
    LOCAL_PLATFORM_METHODS,
    ENGINE_EXTENSION_METHODS,
    REMOTE_CONTROL_METHODS,
    CHANNELS_CONTROL_METHODS,
    APP_CONTROL_METHODS,
    PLATFORM_METHODS,
    LOCAL_PLATFORM_METHOD_LIST,
    PLATFORM_METHOD_LIST,
  ]) {
    assert.equal(Object.isFrozen(obj), true);
  }

  // Merged PLATFORM_METHODS covers every group cleanly without key/value collisions
  assert.deepEqual(PLATFORM_METHODS, {
    ...LOCAL_PLATFORM_METHODS,
    ...ENGINE_EXTENSION_METHODS,
    ...REMOTE_CONTROL_METHODS,
    ...CHANNELS_CONTROL_METHODS,
    ...APP_CONTROL_METHODS,
  });

  assert.equal(LOCAL_PLATFORM_METHOD_LIST.length, 24);
  assert.equal(LOCAL_PLATFORM_METHOD_SET.size, 24);
  assert.equal(ENGINE_EXTENSION_METHOD_SET.size, 3);
  assert.equal(REMOTE_CONTROL_METHOD_SET.size, 3);
  assert.equal(CHANNELS_CONTROL_METHOD_SET.size, 2);
  assert.equal(APP_CONTROL_METHOD_SET.size, 1);
  assert.equal(PLATFORM_METHOD_LIST.length, 33);
  assert.equal(PLATFORM_METHOD_SET.size, 33);

  // Pairwise disjointness across all routing groups to prevent misrouting
  const groups = [
    ["local", LOCAL_PLATFORM_METHOD_SET],
    ["engine", ENGINE_EXTENSION_METHOD_SET],
    ["remote", REMOTE_CONTROL_METHOD_SET],
    ["channels", CHANNELS_CONTROL_METHOD_SET],
    ["app", APP_CONTROL_METHOD_SET],
  ];
  for (let i = 0; i < groups.length; i += 1) {
    const [nameA, setA] = groups[i];
    for (const method of setA) {
      assert.equal(PLATFORM_METHOD_SET.has(method), true);
    }
    for (let j = i + 1; j < groups.length; j += 1) {
      const [nameB, setB] = groups[j];
      for (const method of setA) {
        assert.equal(
          setB.has(method),
          false,
          `method "${method}" must not appear in both ${nameA} and ${nameB} sets`
        );
      }
    }
  }

  // Explicit guard checks: non-local methods must never be routed to local platform handler
  for (const method of [
    "checkpoint/list",
    "checkpoint/rewound",
    "sandbox/status",
    "remote/list",
    "remote/connect",
    "remote/disconnect",
    "channels/status",
    "channels/pair",
    "app/checkUpdate",
  ]) {
    assert.equal(LOCAL_PLATFORM_METHOD_SET.has(method), false);
    assert.equal(isLocalPlatformMethod(method), false);
    assert.equal(isPlatformMethod(method), true);
  }

  // Predicate checks for every group and invalid inputs
  for (const method of LOCAL_PLATFORM_METHOD_LIST) {
    assert.equal(isLocalPlatformMethod(method), true);
    assert.equal(isRemoteControlMethod(method), false);
    assert.equal(isChannelsControlMethod(method), false);
    assert.equal(isPlatformMethod(method), true);
  }
  for (const method of REMOTE_CONTROL_METHOD_SET) {
    assert.equal(isRemoteControlMethod(method), true);
    assert.equal(isLocalPlatformMethod(method), false);
    assert.equal(isChannelsControlMethod(method), false);
    assert.equal(isPlatformMethod(method), true);
  }
  for (const method of CHANNELS_CONTROL_METHOD_SET) {
    assert.equal(isChannelsControlMethod(method), true);
    assert.equal(isLocalPlatformMethod(method), false);
    assert.equal(isRemoteControlMethod(method), false);
    assert.equal(isPlatformMethod(method), true);
  }
  for (const method of ["checkpoint/list", "checkpoint/rewound", "sandbox/status", "app/checkUpdate"]) {
    assert.equal(isLocalPlatformMethod(method), false);
    assert.equal(isRemoteControlMethod(method), false);
    assert.equal(isChannelsControlMethod(method), false);
    assert.equal(isPlatformMethod(method), true);
  }
  for (const invalid of ["session/send", "", null, undefined, 42, {}]) {
    assert.equal(isLocalPlatformMethod(invalid), false);
    assert.equal(isRemoteControlMethod(invalid), false);
    assert.equal(isChannelsControlMethod(invalid), false);
    assert.equal(isPlatformMethod(invalid), false);
  }
});
