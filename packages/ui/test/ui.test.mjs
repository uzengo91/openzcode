import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRequire } from "node:module";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pkgRoot = path.resolve(__dirname, "..");
const sharedEntry = path.resolve(pkgRoot, "../shared/src/index.js");
const require = createRequire(import.meta.url);
const shared = require(sharedEntry);

let tmpDir;
let uiMod;

before(async () => {
  // Bundle real TypeScript sources with esbuild (provided by Vite) so tests run directly against src/**.
  let esbuild;
  try {
    esbuild = require("esbuild");
  } catch {
    esbuild = createRequire(require.resolve("vite"))("esbuild");
  }
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "openzcode-ui-test-"));
  const entryPath = path.join(tmpDir, "entry.ts");
  const outPath = path.join(tmpDir, "bundle.mjs");

  fs.writeFileSync(
    entryPath,
    `
    export * from ${JSON.stringify(path.join(pkgRoot, "src/lib/shared.ts"))};
    export * from ${JSON.stringify(path.join(pkgRoot, "src/transport/client.ts"))};
    export * from ${JSON.stringify(path.join(pkgRoot, "src/lib/markdown.ts"))};
    export * from ${JSON.stringify(path.join(pkgRoot, "src/lib/ansi.ts"))};
    export * from ${JSON.stringify(path.join(pkgRoot, "src/lib/diff.ts"))};
    export * from ${JSON.stringify(path.join(pkgRoot, "src/lib/commands.ts"))};
    export * from ${JSON.stringify(path.join(pkgRoot, "src/lib/controls.ts"))};
    export * from ${JSON.stringify(path.join(pkgRoot, "src/lib/shortcuts.ts"))};
    export * from ${JSON.stringify(path.join(pkgRoot, "src/store/platform.ts"))};
    export * from ${JSON.stringify(path.join(pkgRoot, "src/store/session.ts"))};
    export * from ${JSON.stringify(path.join(pkgRoot, "src/store/remote.ts"))};
    export * from ${JSON.stringify(path.join(pkgRoot, "src/store/workbench.ts"))};
    `,
    "utf8"
  );

  await esbuild.build({
    entryPoints: [entryPath],
    bundle: true,
    format: "esm",
    platform: "neutral",
    target: "es2022",
    outfile: outPath,
    alias: {
      "@openzcode/shared": sharedEntry,
    },
    define: {
      "process.env.NODE_ENV": '"test"',
    },
  });

  uiMod = await import(pathToFileURL(outPath).href);
});

after(() => {
  if (tmpDir && fs.existsSync(tmpDir)) {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

describe("transport/client.ts", () => {
  it("detects electron vs web transport mode", () => {
    assert.equal(uiMod.detectTransportMode({ invoke: async () => ({}) }), "electron");
    assert.equal(uiMod.detectTransportMode(null), "web");
    assert.equal(uiMod.detectTransportMode({}), "web");
  });

  it("extracts URL token and builds ws/wss URLs", () => {
    assert.equal(uiMod.extractTokenFromSearch("?foo=1&token=abc%2B123"), "abc+123");
    assert.equal(uiMod.extractTokenFromSearch("?foo=1"), null);
    assert.equal(uiMod.extractTokenFromSearch(""), null);

    assert.equal(
      uiMod.buildWebSocketUrl(
        { protocol: "http:", host: "127.0.0.1:4310", origin: "http://127.0.0.1:4310", search: "" },
        "sec ret"
      ),
      "ws://127.0.0.1:4310/ws?token=sec%20ret"
    );
    assert.equal(
      uiMod.buildWebSocketUrl(
        { protocol: "https:", host: "oz.example.com", origin: "https://oz.example.com", search: "" },
        null
      ),
      "wss://oz.example.com/ws"
    );
  });

  it("computes capped exponential backoff delays", () => {
    assert.equal(uiMod.computeReconnectDelayMs(0, 500, 15000), 500);
    assert.equal(uiMod.computeReconnectDelayMs(1, 500, 15000), 1000);
    assert.equal(uiMod.computeReconnectDelayMs(2, 500, 15000), 2000);
    assert.equal(uiMod.computeReconnectDelayMs(10, 500, 15000), 15000);
  });

  it("routes Electron IPC invocations and push channels", async () => {
    const calls = [];
    const handlers = {};
    const bridge = {
      invoke: async (method, params) => {
        calls.push({ method, params });
        return { ok: true, workspace: "/repo" };
      },
      onProjection: (cb) => {
        handlers.projection = cb;
        return () => { delete handlers.projection; };
      },
      onTerminalData: (cb) => {
        handlers.termData = cb;
        return () => { delete handlers.termData; };
      },
    };

    const client = uiMod.createOpenZCodeClient({ bridge });
    assert.equal(client.mode, "electron");
    client.connect();

    const info = await client.getInfo();
    assert.deepEqual(info, { ok: true, workspace: "/repo" });
    assert.equal(calls[0].method, "app/state");

    const received = [];
    client.on("terminal/data", (p) => received.push(p));
    handlers.termData({ terminalId: "t1", data: "hi\n" });
    assert.deepEqual(received, [{ terminalId: "t1", data: "hi\n" }]);

    client.disconnect();
    assert.equal(handlers.projection, undefined);
    assert.equal(handlers.termData, undefined);
  });

  it("routes Web HTTP /api/rpc with Bearer auth and handles { ok: false }", async () => {
    const fetchCalls = [];
    const fetchImpl = async (url, init) => {
      fetchCalls.push({ url, init });
      const body = JSON.parse(init.body);
      if (body.method === "fail/me") {
        return {
          ok: false,
          status: 400,
          statusText: "Bad Request",
          text: async () => JSON.stringify({ ok: false, error: { code: "BAD", message: "boom" } }),
        };
      }
      return {
        ok: true,
        status: 200,
        statusText: "OK",
        text: async () => JSON.stringify({ ok: true, result: { pong: true } }),
      };
    };

    const client = uiMod.createOpenZCodeClient({
      mode: "web",
      bridge: null,
      location: {
        protocol: "http:",
        host: "127.0.0.1:4310",
        origin: "http://127.0.0.1:4310",
        search: "?token=tok-xyz",
      },
      fetchImpl,
      autoReconnect: false,
    });

    const okRes = await client.invoke("ping", { x: 1 });
    assert.deepEqual(okRes, { pong: true });
    assert.equal(fetchCalls[0].url, "/api/rpc");
    assert.equal(fetchCalls[0].init.headers.Authorization, "Bearer tok-xyz");

    await assert.rejects(() => client.invoke("fail/me", {}), /boom/);
  });

  it("handles WS notifications, RPC routing, gap resync without baseSeq, and auto-resubscribe", async () => {
    const sockets = [];
    const sent = [];

    class FakeWebSocket {
      constructor(url) {
        this.url = url;
        this.readyState = 0;
        this.onopen = null;
        this.onmessage = null;
        this.onerror = null;
        this.onclose = null;
        sockets.push(this);
      }
      send(raw) {
        const msg = JSON.parse(raw);
        sent.push(msg);
        if (msg.method === "v2/subscribe") {
          const snap = shared.createEmptySnapshot({
            sessionId: "s1",
            workspaceScope: "/ws",
            title: "Task 1",
          });
          snap.logEpoch = 1;
          snap.seq = 2;
          snap.revision = 1;
          const resFrame = shared.createSnapshotFrame({
            topic: msg.params.topic,
            logEpoch: 1,
            seq: 2,
            revision: 1,
            snapshot: snap,
          });
          setTimeout(() => {
            this.onmessage?.({
              data: JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                result: { subscriptionId: `sub_${msg.id}`, snapshot: resFrame },
              }),
            });
          }, 0);
        } else if (msg.method === "v2/unsubscribe") {
          setTimeout(() => {
            this.onmessage?.({
              data: JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { ok: true } }),
            });
          }, 0);
        }
      }
      close() {
        this.readyState = 3;
        this.onclose?.({ code: 1000, reason: "close" });
      }
      openNow() {
        this.readyState = 1;
        this.onopen?.({});
      }
    }

    const client = uiMod.createOpenZCodeClient({
      mode: "web",
      bridge: null,
      location: {
        protocol: "http:",
        host: "127.0.0.1:4310",
        origin: "http://127.0.0.1:4310",
        search: "?token=ws-tok",
      },
      WebSocketImpl: FakeWebSocket,
      baseReconnectDelayMs: 15,
      maxReconnectDelayMs: 50,
    });

    const projections = [];
    const termExits = [];
    client.on("projection", (p) => projections.push(p));
    client.on("terminal/exit", (e) => termExits.push(e));

    client.connect();
    assert.equal(sockets[0].url, "ws://127.0.0.1:4310/ws?token=ws-tok");
    sockets[0].openNow();

    const topic = shared.TOPICS.conversationTopic("s1");
    assert.equal(topic, "conversation:s1");

    const initial = await client.subscribeTopic(topic);
    assert.equal(initial.seq, 2);
    assert.equal(initial.logEpoch, 1);

    // Apply contiguous delta (fromSeq=2 -> toSeq=3)
    const d1 = shared.createDeltaFrame({
      topic,
      logEpoch: 1,
      fromSeq: 2,
      toSeq: 3,
      revision: 2,
      ops: [{ op: "phase", phase: "running" }],
    });
    sockets[0].onmessage({ data: JSON.stringify({ jsonrpc: "2.0", method: "v2/projection", params: d1 }) });
    assert.equal(client.getSnapshot(topic).seq, 3);
    assert.equal(client.getSnapshot(topic).phase, "running");

    // Stale delta ignored
    const stale = shared.createDeltaFrame({
      topic,
      logEpoch: 1,
      fromSeq: 1,
      toSeq: 2,
      revision: 1,
      ops: [{ op: "phase", phase: "idle" }],
    });
    const staleRes = client.handleProjectionFrame(stale);
    assert.equal(staleRes.status, "ignored_stale");
    assert.equal(client.getSnapshot(topic).phase, "running");

    // Gap delta (fromSeq=5 !== 3) triggers need_resync and resubscribe WITHOUT baseSeq!
    const sentBeforeGap = sent.length;
    const gap = shared.createDeltaFrame({
      topic,
      logEpoch: 1,
      fromSeq: 5,
      toSeq: 6,
      revision: 3,
      ops: [{ op: "phase", phase: "idle" }],
    });
    const gapRes = client.handleProjectionFrame(gap);
    assert.equal(gapRes.status, "need_resync");
    assert.equal(sent.length, sentBeforeGap + 1);
    const resyncReq = sent[sent.length - 1];
    assert.equal(resyncReq.method, "v2/subscribe");
    assert.equal(resyncReq.params.topic, topic);
    assert.equal("baseSeq" in resyncReq.params, false);
    assert.equal("baseLogEpoch" in resyncReq.params, false);

    // Push terminal/exit notification
    sockets[0].onmessage({
      data: JSON.stringify({
        jsonrpc: "2.0",
        method: "terminal/exit",
        params: { terminalId: "t1", code: 0, signal: null },
      }),
    });
    assert.deepEqual(termExits, [{ terminalId: "t1", code: 0, signal: null }]);

    // Simulate unexpected disconnect -> reconnect -> auto-resubscribe with baseSeq
    sockets[0].readyState = 3;
    sockets[0].onclose({ code: 1006, reason: "dropped" });
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(sockets.length, 2);
    const sentBeforeReopen = sent.length;
    sockets[1].openNow();
    assert.equal(sent.length, sentBeforeReopen + 1);
    assert.equal(sent[sent.length - 1].method, "v2/subscribe");
    assert.equal(sent[sent.length - 1].params.baseSeq, 3);
    assert.equal(sent[sent.length - 1].params.baseLogEpoch, 1);

    client.disconnect();
  });
});

describe("lib/markdown.ts (XSS-safe AST)", () => {
  it("keeps HTML/XSS payloads as literal text and neutralizes javascript:/data: links", () => {
    const evil = '<script>alert(1)</script> [click](javascript:alert(2)) [img](data:text/html,<svg>) [ok](https://example.com/a)';
    const blocks = uiMod.parseMarkdown(evil);
    assert.equal(blocks.length, 1);
    assert.equal(blocks[0].type, "paragraph");
    const inlines = blocks[0].inlines;

    const links = inlines.filter((n) => n.type === "link");
    assert.equal(links.length, 1);
    assert.equal(links[0].href, "https://example.com/a");

    const plainText = inlines.filter((n) => n.type === "text").map((n) => n.value).join("");
    assert.ok(plainText.includes("<script>alert(1)</script>"));
    assert.equal(uiMod.sanitizeUrl("javascript:alert(1)"), null);
    assert.equal(uiMod.sanitizeUrl("data:text/html,hi"), null);
    assert.equal(uiMod.sanitizeUrl("vbscript:msgbox(1)"), null);
    assert.equal(uiMod.sanitizeUrl("https://openzcode.dev"), "https://openzcode.dev/");
  });

  it("parses headings, fenced code, lists, tables, and tokenizes code", () => {
    const md = [
      "## Title",
      "",
      "- item **one**",
      "- item `two`",
      "",
      "| A | B |",
      "| --- | --- |",
      "| 1 | 2 |",
      "",
      "```ts",
      'const x: number = 42; // answer',
      "```",
    ].join("\n");
    const blocks = uiMod.parseMarkdown(md);
    assert.equal(blocks[0].type, "heading");
    assert.equal(blocks[0].level, 2);
    assert.equal(blocks[1].type, "list");
    assert.equal(blocks[1].items.length, 2);
    assert.equal(blocks[2].type, "table");
    assert.equal(blocks[2].rows.length, 1);
    assert.equal(blocks[3].type, "code");
    assert.equal(blocks[3].language, "ts");

    const tokens = uiMod.tokenizeCodeLine('const x = 42; // note', "ts");
    assert.ok(tokens.some((t) => t.kind === "keyword" && t.value === "const"));
    assert.ok(tokens.some((t) => t.kind === "number" && t.value === "42"));
    assert.ok(tokens.some((t) => t.kind === "comment" && t.value === "// note"));
  });
});

describe("lib/ansi.ts", () => {
  it("parses SGR colors, styles, resets, and strips non-SGR sequences", () => {
    const input = "\x1b]0;title\x07\x1b[1;32mPASS\x1b[0m \x1b[31mFAIL\x1b[2K\r\n";
    const segs = uiMod.parseAnsi(input);
    assert.equal(segs[0].text, "PASS");
    assert.equal(segs[0].style.bold, true);
    assert.equal(segs[0].style.fg, "#34d399");
    assert.equal(segs[1].text, " ");
    assert.equal(segs[1].style.fg, undefined);
    assert.equal(segs[2].text, "FAIL");
    assert.equal(segs[2].style.fg, "#f87171");
    assert.equal(uiMod.stripAnsi(input), "PASS FAIL\n");
  });
});

describe("lib/diff.ts", () => {
  it("parses unified diffs with old/new line numbers and splits files", () => {
    const sample = [
      "diff --git a/src/a.ts b/src/a.ts",
      "index 111..222 100644",
      "--- a/src/a.ts",
      "+++ b/src/a.ts",
      "@@ -10,3 +10,4 @@",
      " const a = 1;",
      "-const b = 2;",
      "+const b = 3;",
      "+const c = 4;",
      " export { a, b };",
    ].join("\n");

    const lines = uiMod.parseUnifiedDiff(sample);
    const del = lines.find((l) => l.kind === "del");
    const adds = lines.filter((l) => l.kind === "add");
    assert.equal(del.oldLine, 11);
    assert.equal(del.newLine, null);
    assert.equal(adds.length, 2);
    assert.equal(adds[0].oldLine, null);
    assert.equal(adds[0].newLine, 11);
    assert.equal(adds[1].newLine, 12);

    const files = uiMod.splitDiffByFile(sample);
    assert.equal(files.length, 1);
    assert.equal(files[0].path, "src/a.ts");
    assert.equal(files[0].additions, 2);
    assert.equal(files[0].deletions, 1);
  });
});

describe("lib/commands.ts (v2 protocol validated)", () => {
  it("builds valid mode, effort, goal, queue, and rewind envelopes passing @openzcode/shared", () => {
    const modeCmd = uiMod.buildSwitchModeCommand("s1", "yolo");
    assert.equal(modeCmd.payload.mode, "full");
    assert.equal(shared.validateCommandEnvelope(modeCmd).ok, true);

    const effortCmd = uiMod.buildSetEffortCommand("s1", "high");
    assert.equal(shared.validateCommandEnvelope(effortCmd).ok, true);

    const goalCmd = uiMod.buildSetGoalCommand("s1", {
      text: "Run all tests",
      verifyCommand: "npm test",
      maxRounds: 4,
      status: "active",
    });
    assert.deepEqual(goalCmd.payload.goal, {
      text: "Run all tests",
      active: true,
      status: "active",
      verifyCommand: "npm test",
      maxRounds: 4,
    });
    assert.equal(shared.validateCommandEnvelope(goalCmd).ok, true);

    const clearGoalCmd = uiMod.buildSetGoalCommand("s1", null);
    assert.deepEqual(clearGoalCmd.payload, { goal: null });
    assert.equal(shared.validateCommandEnvelope(clearGoalCmd).ok, true);

    assert.equal(shared.validateCommandEnvelope(uiMod.buildQueueCommand("s1", { type: "sendQueuedNow", itemId: "q1" })).ok, true);
    assert.equal(shared.validateCommandEnvelope(uiMod.buildQueueCommand("s1", { type: "deleteQueueItem", itemId: "q1" })).ok, true);
    assert.equal(shared.validateCommandEnvelope(uiMod.buildQueueCommand("s1", { type: "setAutoDrain", enabled: false })).ok, true);

    const rewindCmd = uiMod.buildRewindCommand("s1", "cp_123", { dryRun: true });
    assert.equal(rewindCmd.payload.checkpointId, "cp_123");
    assert.equal(rewindCmd.payload.dryRun, true);
    assert.equal(shared.validateCommandEnvelope(rewindCmd).ok, true);
  });

  it("normalizes goal state across string, object, and null", () => {
    assert.equal(uiMod.normalizeGoalState(null), null);
    assert.deepEqual(uiMod.normalizeGoalState("ship it"), {
      text: "ship it",
      active: true,
      status: "active",
    });
    assert.deepEqual(
      uiMod.normalizeGoalState({ text: "fix ci", status: "paused", maxRounds: 5, currentRound: 2 }),
      {
        text: "fix ci",
        active: false,
        status: "paused",
        maxRounds: 5,
        currentRound: 2,
      }
    );
  });

  it("detects workspace switch changes using canonical workspaceKey", () => {
    const same = uiMod.resolveWorkspaceSwitch("/repo/app/", "/repo/app");
    assert.equal(same.changed, false);

    const diff = uiMod.resolveWorkspaceSwitch("/repo/a", "/repo/b/");
    assert.equal(diff.changed, true);
    assert.equal(diff.workspace, "/repo/b");
    assert.equal(diff.key, "/repo/b");
  });
});

describe("store/platform.ts", () => {
  it("clears stale terminal tabs when terminal/list returns empty and updates activeTerminalId", async () => {
    const store = uiMod.usePlatformStore;
    store.setState({
      terminals: [
        { terminalId: "t1", cwd: "/repo", mode: "pipe", title: "Shell 1", output: "ok", exited: false },
        { terminalId: "t2", cwd: "/repo", mode: "pipe", title: "Shell 2", output: "", exited: false },
      ],
      activeTerminalId: "t1",
    });

    // When t1 is removed remotely, activeTerminalId switches to remaining t2.
    await store.getState().refreshTerminals({
      invoke: async (method) => {
        assert.equal(method, "terminal/list");
        return { terminals: [{ terminalId: "t2", cwd: "/repo", mode: "pipe" }] };
      },
    });
    assert.deepEqual(
      store.getState().terminals.map((t) => t.terminalId),
      ["t2"]
    );
    assert.equal(store.getState().activeTerminalId, "t2");

    // When server returns empty list, stale tabs are cleared.
    await store.getState().refreshTerminals({
      invoke: async () => ({ terminals: [] }),
    });
    assert.deepEqual(store.getState().terminals, []);
    assert.equal(store.getState().activeTerminalId, null);

    // When RPC throws (unsupported), existing list is preserved.
    store.setState({
      terminals: [
        { terminalId: "t3", cwd: "/repo", mode: "pipe", title: "Shell 1", output: "", exited: false },
      ],
      activeTerminalId: "t3",
    });
    await store.getState().refreshTerminals({
      invoke: async () => {
        throw new Error("METHOD_NOT_FOUND");
      },
    });
    assert.equal(store.getState().terminals.length, 1);
    assert.equal(store.getState().activeTerminalId, "t3");
  });
});

describe("shared constants alignment & source guardrails", () => {
  it("re-exports grouped @openzcode/shared method constants with disjoint local routing", () => {
    assert.deepEqual(uiMod.LOCAL_PLATFORM_METHODS, shared.LOCAL_PLATFORM_METHODS);
    assert.deepEqual(uiMod.ENGINE_EXTENSION_METHODS, shared.ENGINE_EXTENSION_METHODS);
    assert.deepEqual(uiMod.REMOTE_CONTROL_METHODS, shared.REMOTE_CONTROL_METHODS);
    assert.deepEqual(uiMod.CHANNELS_CONTROL_METHODS, shared.CHANNELS_CONTROL_METHODS);
    assert.deepEqual(uiMod.APP_CONTROL_METHODS, shared.APP_CONTROL_METHODS);
    assert.equal(uiMod.isLocalPlatformMethod(uiMod.LOCAL_PLATFORM_METHODS.TERMINAL_LIST), true);
    assert.equal(uiMod.isLocalPlatformMethod(uiMod.ENGINE_EXTENSION_METHODS.CHECKPOINT_LIST), false);
    assert.equal(uiMod.isLocalPlatformMethod(uiMod.ENGINE_EXTENSION_METHODS.SANDBOX_STATUS), false);
    assert.equal(uiMod.isLocalPlatformMethod(uiMod.REMOTE_CONTROL_METHODS.REMOTE_CONNECT), false);
    assert.equal(uiMod.isLocalPlatformMethod(uiMod.CHANNELS_CONTROL_METHODS.CHANNELS_PAIR), false);
    assert.equal(uiMod.isLocalPlatformMethod(uiMod.APP_CONTROL_METHODS.APP_CHECK_UPDATE), false);
    assert.equal(uiMod.isRemoteControlMethod(uiMod.REMOTE_CONTROL_METHODS.REMOTE_LIST), true);
    assert.equal(uiMod.isChannelsControlMethod(uiMod.CHANNELS_CONTROL_METHODS.CHANNELS_STATUS), true);
  });

  it("keeps packages/ui/src free of hardcoded RPC literals and dangerouslySetInnerHTML", () => {
    const srcDir = path.join(pkgRoot, "src");
    const files = [];
    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (/\.(ts|tsx)$/.test(entry.name)) files.push(full);
      }
    };
    walk(srcDir);

    const forbidden = [
      '"checkpoint/list"',
      '"sandbox/status"',
      '"remote/list"',
      '"remote/connect"',
      '"remote/disconnect"',
      '"channels/status"',
      '"channels/pair"',
      '"app/checkUpdate"',
      '"workspace/pick"',
      '"terminal/list"',
      '"app/state"',
      '"conversation:"',
      '"sessions-index:"',
      '"workspace-config:"',
      "dangerouslySetInnerHTML",
    ];
    for (const file of files) {
      const content = fs.readFileSync(file, "utf8");
      for (const needle of forbidden) {
        assert.equal(
          content.includes(needle),
          false,
          `Found forbidden literal ${needle} in ${path.relative(pkgRoot, file)}`
        );
      }
    }
  });

  it("uses rel=noopener noreferrer on external update links", () => {
    const modalsSrc = fs.readFileSync(path.join(pkgRoot, "src/components/Modals.tsx"), "utf8");
    assert.ok(modalsSrc.includes('rel="noopener noreferrer"'));
    assert.ok(modalsSrc.includes("APP_CONTROL_METHODS.APP_CHECK_UPDATE"));
    assert.ok(modalsSrc.includes("CHANNELS_CONTROL_METHODS.CHANNELS_STATUS"));
    assert.ok(modalsSrc.includes("CHANNELS_CONTROL_METHODS.CHANNELS_PAIR"));
  });
});

describe("conflated workspace topics (sessions-index & workspace-config)", () => {
  it("parses conversation, sessions-index, and workspace-config topics via shared builders", () => {
    assert.deepEqual(uiMod.parseProjectionTopic(shared.TOPICS.conversationTopic("s-42")), {
      kind: "conversation",
      sessionId: "s-42",
    });
    assert.deepEqual(uiMod.parseProjectionTopic(shared.TOPICS.sessionsIndexTopic("/repo/a")), {
      kind: "sessions-index",
      wsKey: "/repo/a",
    });
    assert.deepEqual(uiMod.parseProjectionTopic(shared.TOPICS.workspaceConfigTopic("/repo/a/")), {
      kind: "workspace-config",
      wsKey: "/repo/a",
    });
    assert.equal(uiMod.parseProjectionTopic("other:xyz").kind, "unknown");
  });

  it("subscribes, updates live state with workspace isolation, switches cleanly, and unsubscribes", async () => {
    const subscribed = [];
    const unsubscribed = [];
    const cleared = [];
    const fakeClient = {
      subscribeTopic: async (topic, opts) => {
        subscribed.push({ topic, opts });
        if (topic === shared.TOPICS.sessionsIndexTopic("/ws/a")) {
          return { sessions: [{ id: "s1", title: "Alpha", phase: "running" }] };
        }
        if (topic === shared.TOPICS.workspaceConfigTopic("/ws/a")) {
          return {
            config: { providers: [{ id: "p1", name: "P1", model: "m1", baseUrl: "https://x", protocol: "openai" }], defaultProviderId: "p1" },
            commands: [{ name: "/review", description: "Review diff" }],
          };
        }
        return null;
      },
      unsubscribeTopic: async (topic) => {
        unsubscribed.push(topic);
      },
      clearSnapshot: (topic) => {
        cleared.push(topic);
      },
    };

    const store = uiMod.useSessionStore;
    store.setState({
      workspace: "/ws/a",
      wsKey: "/ws/a",
      sessions: [],
      config: null,
      slashCommands: [],
      snapshots: {},
      runningSessionIds: {},
      subscribedSessionsIndexTopic: null,
      subscribedWorkspaceConfigTopic: null,
    });

    await store.getState().syncWorkspaceTopics(fakeClient, "/ws/a");
    assert.deepEqual(
      subscribed.map((s) => s.topic),
      [shared.TOPICS.sessionsIndexTopic("/ws/a"), shared.TOPICS.workspaceConfigTopic("/ws/a")]
    );
    assert.ok(subscribed.every((s) => s.opts?.optional === true));
    assert.equal(store.getState().sessions.length, 1);
    assert.equal(store.getState().sessions[0].id, "s1");
    assert.equal(store.getState().runningSessionIds.s1, true);
    assert.equal(store.getState().config.defaultProviderId, "p1");
    assert.equal(store.getState().slashCommands[0].name, "/review");

    // Live cross-window update for active workspace applies cleanly.
    store.getState().handleProjectionTopicUpdate(shared.TOPICS.sessionsIndexTopic("/ws/a"), {
      sessions: [
        { id: "s1", title: "Alpha", phase: "idle" },
        { id: "s2", title: "Beta", phase: "running" },
      ],
    });
    assert.equal(store.getState().sessions.length, 2);
    assert.equal(store.getState().runningSessionIds.s2, true);

    // Frame belonging to another workspace must be ignored.
    store.getState().handleProjectionTopicUpdate(shared.TOPICS.sessionsIndexTopic("/ws/other"), {
      sessions: [{ id: "leak", title: "Should Not Appear" }],
    });
    assert.equal(store.getState().sessions.length, 2);

    // Switching workspace unsubscribes and clears old topics before subscribing new ones.
    await store.getState().syncWorkspaceTopics(fakeClient, "/ws/b");
    assert.deepEqual(unsubscribed, [
      shared.TOPICS.sessionsIndexTopic("/ws/a"),
      shared.TOPICS.workspaceConfigTopic("/ws/a"),
    ]);
    assert.deepEqual(cleared, [
      shared.TOPICS.sessionsIndexTopic("/ws/a"),
      shared.TOPICS.workspaceConfigTopic("/ws/a"),
    ]);

    // Unmount cleanup unsubscribes current workspace topics.
    await store.getState().unsubscribeWorkspaceTopics(fakeClient);
    assert.deepEqual(unsubscribed.slice(2), [
      shared.TOPICS.sessionsIndexTopic("/ws/b"),
      shared.TOPICS.workspaceConfigTopic("/ws/b"),
    ]);
  });

  it("tolerates unsupported conflated topics without throwing or retrying on WS reconnect", async () => {
    const sockets = [];
    const sent = [];

    class FakeWs {
      constructor(url) {
        this.url = url;
        this.readyState = 0;
        this.onopen = null;
        this.onmessage = null;
        this.onerror = null;
        this.onclose = null;
        sockets.push(this);
      }
      send(raw) {
        const msg = JSON.parse(raw);
        sent.push(msg);
        setTimeout(() => {
          if (msg.method === "v2/subscribe" && msg.params.topic.startsWith("sessions-index:")) {
            this.onmessage?.({
              data: JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                error: { code: -32602, message: "Unsupported topic" },
              }),
            });
          } else {
            this.onmessage?.({
              data: JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                result: { subscriptionId: `sub_${msg.id}` },
              }),
            });
          }
        }, 0);
      }
      close() {
        this.readyState = 3;
        this.onclose?.({ code: 1000, reason: "close" });
      }
      openNow() {
        this.readyState = 1;
        this.onopen?.({});
      }
    }

    const client = uiMod.createOpenZCodeClient({
      mode: "web",
      bridge: null,
      location: { protocol: "http:", host: "127.0.0.1:4310", origin: "http://127.0.0.1:4310", search: "" },
      WebSocketImpl: FakeWs,
      baseReconnectDelayMs: 10,
      maxReconnectDelayMs: 30,
    });

    client.connect();
    sockets[0].openNow();

    const convTopic = shared.TOPICS.conversationTopic("s1");
    await client.subscribeTopic(convTopic);
    const optRes = await client.subscribeTopic(shared.TOPICS.sessionsIndexTopic("/ws/old"), {
      optional: true,
    });
    assert.equal(optRes, null);

    // Reconnect should only resubscribe conversation:s1, NOT the failed optional topic.
    sockets[0].readyState = 3;
    sockets[0].onclose({ code: 1006, reason: "drop" });
    await new Promise((r) => setTimeout(r, 35));
    const beforeReopen = sent.length;
    sockets[1].openNow();
    const resubTopics = sent.slice(beforeReopen).map((m) => m.params.topic);
    assert.deepEqual(resubTopics, [convTopic]);

    client.disconnect();
  });
});

describe("remote workspaces controls & store", () => {
  it("validates remote URIs and classifies REMOTE_DISABLED / 403 errors", () => {
    assert.equal(uiMod.validateRemoteUri("ssh://dev@host/repo").ok, true);
    assert.equal(uiMod.validateRemoteUri("wsl://Ubuntu/home/dev/repo").ok, true);
    assert.equal(uiMod.validateRemoteUri("docker://box/workspace").ok, true);
    assert.equal(uiMod.validateRemoteUri("http://example.com/repo").ok, false);
    assert.equal(uiMod.validateRemoteUri("ssh://bad\nuri").ok, false);
    assert.equal(uiMod.validateRemoteUri("   ").ok, false);

    const disabledErr = Object.assign(new Error("Remote workspaces are disabled"), {
      code: "REMOTE_DISABLED",
    });
    const c1 = uiMod.classifyRemoteError(disabledErr);
    assert.equal(c1.kind, "disabled");
    assert.ok(c1.message.includes("--allow-remote"));

    const c2 = uiMod.classifyRemoteError({ code: 403, message: "Forbidden" });
    assert.equal(c2.kind, "disabled");

    const c3 = uiMod.classifyRemoteError({ code: -32003, message: "denied" });
    assert.equal(c3.kind, "disabled");

    const c4 = uiMod.classifyRemoteError({ code: -32601, message: "Method not found" });
    assert.equal(c4.kind, "unsupported");
  });

  it("handles list, connect, disabled rejection, and disconnect via REMOTE_CONTROL_METHODS", async () => {
    const store = uiMod.useRemoteStore;
    const calls = [];
    const entries = [];
    let allowRemote = false;

    const fakeClient = {
      invoke: async (method, params) => {
        calls.push({ method, params });
        if (method === shared.REMOTE_CONTROL_METHODS.REMOTE_LIST) {
          return { enabled: allowRemote, workspaces: [...entries] };
        }
        if (method === shared.REMOTE_CONTROL_METHODS.REMOTE_CONNECT) {
          if (!allowRemote) {
            throw Object.assign(new Error("Remote workspaces are disabled on this server"), {
              code: "REMOTE_DISABLED",
            });
          }
          const created = {
            workspaceKey: params.uri,
            workspaceIdentity: params.uri,
            kind: "ssh",
            workspacePath: "/remote/repo",
            ready: true,
          };
          entries.push(created);
          return created;
        }
        if (method === shared.REMOTE_CONTROL_METHODS.REMOTE_DISCONNECT) {
          const idx = entries.findIndex((e) => e.workspaceKey === params.workspaceKey);
          if (idx >= 0) entries.splice(idx, 1);
          return { ok: true, disconnected: idx >= 0, workspaceKey: params.workspaceKey };
        }
        throw new Error(`unexpected method ${method}`);
      },
    };

    // Disabled state
    await store.getState().refreshRemoteWorkspaces(fakeClient);
    assert.equal(store.getState().enabled, false);
    assert.equal(store.getState().errorKind, "disabled");
    assert.ok(store.getState().errorMessage.includes("--allow-remote"));

    const failedConnect = await store.getState().connectRemote(fakeClient, "ssh://u@h/repo");
    assert.equal(failedConnect, null);
    assert.equal(store.getState().errorKind, "disabled");

    // Enabled connect + disconnect
    allowRemote = true;
    await store.getState().refreshRemoteWorkspaces(fakeClient);
    assert.equal(store.getState().enabled, true);
    assert.equal(store.getState().errorKind, null);

    const connected = await store.getState().connectRemote(fakeClient, "ssh://u@h/repo", "/opt/openzcode");
    assert.equal(connected.workspaceKey, "ssh://u@h/repo");
    assert.equal(store.getState().workspaces.length, 1);

    const disconnected = await store.getState().disconnectRemote(fakeClient, "ssh://u@h/repo");
    assert.equal(disconnected, true);
    assert.equal(store.getState().workspaces.length, 0);
  });
});

describe("bot channels status/pairing & desktop update checks", () => {
  it("sanitizes channels/status without exposing token, digest, or full IDs", () => {
    const sanitized = uiMod.sanitizeChannelStatus({
      bindingCount: 1,
      activePairingCount: 2,
      token: "SECRET-TOKEN",
      digest: "deadbeef",
      bindings: [
        {
          channel: "telegram",
          userId: "1234567890",
          chatId: "-100987654321",
          sessionId: "abcdef1234567890",
          boundAt: 1700000000000,
          token: "LEAKED-TOKEN",
          digest: "LEAKED-DIGEST",
          code: "LEAKED-CODE",
        },
      ],
    });

    const serialized = JSON.stringify(sanitized);
    assert.equal(serialized.includes("SECRET-TOKEN"), false);
    assert.equal(serialized.includes("LEAKED-TOKEN"), false);
    assert.equal(serialized.includes("LEAKED-DIGEST"), false);
    assert.equal(serialized.includes("LEAKED-CODE"), false);
    assert.equal(serialized.includes("1234567890"), false);
    assert.equal(serialized.includes("-100987654321"), false);
    assert.equal(sanitized.bindingCount, 1);
    assert.equal(sanitized.activePairingCount, 2);
    assert.equal(sanitized.bindings[0].maskedUserId, "12…890");
    assert.equal(sanitized.bindings[0].sessionIdShort, "abcdef12");
  });

  it("normalizes pairing result and formats countdown TTL", () => {
    const pairing = uiMod.normalizePairingResult(
      { code: "ABC-123", ttlMs: 120_000, expiresAt: 1_000_000, channel: "feishu" },
      880_000
    );
    assert.equal(pairing.code, "ABC-123");
    assert.equal(pairing.channel, "feishu");
    assert.equal(uiMod.normalizePairingResult({ code: "" }), null);
    assert.equal(uiMod.formatCountdown(125_000), "2:05");
    assert.equal(uiMod.formatCountdown(0), "已过期");
    assert.equal(uiMod.formatCountdown(-500), "已过期");
    assert.equal(uiMod.classifyChannelsError({ code: "METHOD_NOT_FOUND", message: "missing" }).kind, "unsupported");
  });

  it("allows only https:// release URLs and degrades gracefully in Web mode", () => {
    assert.equal(
      uiMod.sanitizeHttpsReleaseUrl("https://github.com/uzengo91/openzcode/releases/tag/v0.7.0"),
      "https://github.com/uzengo91/openzcode/releases/tag/v0.7.0"
    );
    assert.equal(uiMod.sanitizeHttpsReleaseUrl("http://example.com/release"), null);
    assert.equal(uiMod.sanitizeHttpsReleaseUrl("javascript:alert(1)"), null);
    assert.equal(uiMod.sanitizeHttpsReleaseUrl("data:text/html,hi"), null);
    assert.equal(uiMod.sanitizeHttpsReleaseUrl("file:///etc/passwd"), null);
    assert.equal(uiMod.sanitizeHttpsReleaseUrl("https://ok.example/a\nb"), null);

    const safeUpdate = uiMod.normalizeUpdateResult({
      updateAvailable: true,
      currentVersion: "0.6.0",
      latestVersion: "0.7.0",
      tagName: "v0.7.0",
      releaseUrl: "https://github.com/uzengo91/openzcode/releases/tag/v0.7.0",
    });
    assert.equal(safeUpdate.updateAvailable, true);
    assert.equal(safeUpdate.blockedUnsafeUrl, false);
    assert.equal(safeUpdate.releaseUrl, "https://github.com/uzengo91/openzcode/releases/tag/v0.7.0");

    const blockedUpdate = uiMod.normalizeUpdateResult({
      updateAvailable: true,
      currentVersion: "0.6.0",
      latestVersion: "0.7.0",
      releaseUrl: "http://evil.example/installer.exe",
    });
    assert.equal(blockedUpdate.releaseUrl, null);
    assert.equal(blockedUpdate.blockedUnsafeUrl, true);

    const webErr = uiMod.classifyUpdateError(
      Object.assign(new Error("Method not found: app/checkUpdate"), { code: -32601 }),
      "web"
    );
    assert.equal(webErr.kind, "unsupported");
    assert.ok(webErr.message.includes("Web"));

    const electronErr = uiMod.classifyUpdateError(new Error("network timeout"), "electron");
    assert.equal(electronErr.kind, "error");
    assert.equal(electronErr.message, "network timeout");
  });

  it("preserves WebSocket JSON-RPC error.data.code when rejecting", async () => {
    class FakeWs {
      constructor() {
        this.readyState = 1;
        this.onopen = null;
        this.onmessage = null;
        this.onerror = null;
        this.onclose = null;
      }
      send(raw) {
        const msg = JSON.parse(raw);
        setTimeout(() => {
          this.onmessage?.({
            data: JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              error: { code: -32003, message: "disabled", data: { code: "REMOTE_DISABLED" } },
            }),
          });
        }, 0);
      }
      close() {}
    }

    const client = uiMod.createOpenZCodeClient({
      mode: "web",
      bridge: null,
      location: { protocol: "http:", host: "127.0.0.1:4310", origin: "http://127.0.0.1:4310", search: "" },
      WebSocketImpl: FakeWs,
      autoReconnect: false,
    });
    client.connect();
    await assert.rejects(
      () => client.invoke(shared.REMOTE_CONTROL_METHODS.REMOTE_CONNECT, { uri: "ssh://a@b/c" }),
      (err) => err.code === "REMOTE_DISABLED"
    );
    client.disconnect();
  });

  it("attaches top-level workspaceKey on non-control Web RPC calls when switched to a remote workspace", async () => {
    const bodies = [];
    const fetchImpl = async (_url, init) => {
      bodies.push(JSON.parse(init.body));
      return {
        ok: true,
        status: 200,
        statusText: "OK",
        text: async () => JSON.stringify({ ok: true, result: { ok: true } }),
      };
    };
    const client = uiMod.createOpenZCodeClient({
      mode: "web",
      bridge: null,
      location: { protocol: "http:", host: "127.0.0.1:4310", origin: "http://127.0.0.1:4310", search: "" },
      fetchImpl,
      autoReconnect: false,
    });

    client.setActiveWorkspaceKey("ssh://dev@host/repo");
    assert.equal(client.getActiveWorkspaceKey(), "ssh://dev@host/repo");

    await client.invoke(shared.LOCAL_PLATFORM_METHODS.FS_LIST, { path: "." });
    await client.invoke(shared.REMOTE_CONTROL_METHODS.REMOTE_LIST, {});
    await client.invoke(shared.CHANNELS_CONTROL_METHODS.CHANNELS_STATUS, {});
    await client.invoke(shared.APP_CONTROL_METHODS.APP_CHECK_UPDATE, {});

    assert.equal(bodies[0].workspaceKey, "ssh://dev@host/repo");
    assert.equal("workspaceKey" in bodies[1], false);
    assert.equal("workspaceKey" in bodies[2], false);
    assert.equal("workspaceKey" in bodies[3], false);

    client.setActiveWorkspaceKey(null);
    await client.invoke(shared.LOCAL_PLATFORM_METHODS.FS_LIST, { path: "." });
    assert.equal("workspaceKey" in bodies[4], false);
  });
});

describe("Phase B: shortcuts & workbench/session/platform parity", () => {
  it("normalizes, matches, and formats customizable shortcuts", () => {
    const defaults = uiMod.getDefaultShortcutMap();
    assert.equal(defaults.commandCenter, "Mod+K");
    assert.equal(uiMod.formatShortcutLabel("Mod+Shift+G", true), "⌘⇧G");
    assert.equal(uiMod.formatShortcutLabel("Mod+Shift+G", false), "Ctrl+Shift+G");

    assert.equal(
      uiMod.normalizeKeyEventBinding({
        key: "k",
        metaKey: false,
        ctrlKey: true,
        altKey: false,
        shiftKey: false,
      }),
      "Mod+K"
    );
    assert.equal(
      uiMod.normalizeKeyEventBinding({
        key: "Control",
        metaKey: false,
        ctrlKey: true,
        altKey: false,
        shiftKey: false,
      }),
      null
    );
    assert.equal(
      uiMod.matchesShortcut(
        { key: "g", metaKey: true, ctrlKey: false, altKey: false, shiftKey: true },
        "Mod+Shift+G"
      ),
      true
    );
    assert.equal(
      uiMod.matchesShortcut(
        { key: "g", metaKey: true, ctrlKey: false, altKey: false, shiftKey: false },
        "Mod+Shift+G"
      ),
      false
    );
  });

  it("dispatches Phase B platform actions strictly via LOCAL_PLATFORM_METHODS", async () => {
    const calls = [];
    const fakeClient = {
      invoke: async (method, params) => {
        calls.push({ method, params });
        if (method === shared.LOCAL_PLATFORM_METHODS.FS_SEARCH) {
          return { entries: [{ name: "a.ts", path: "src/a.ts", type: "file", size: 12 }] };
        }
        if (method === shared.LOCAL_PLATFORM_METHODS.GIT_BRANCHES) {
          return { isRepo: true, current: "main", branches: [{ name: "main", shortHash: "abc1234", current: true }] };
        }
        if (method === shared.LOCAL_PLATFORM_METHODS.GIT_LOG) {
          return { isRepo: true, commits: [{ hash: "111", shortHash: "111", parents: [], author: "dev", relativeDate: "now", refs: [], subject: "init" }] };
        }
        if (method === shared.LOCAL_PLATFORM_METHODS.GIT_COMMIT) {
          return { ok: true, hash: "222", summary: "ok" };
        }
        if (method === shared.LOCAL_PLATFORM_METHODS.GIT_STATUS) {
          return { isRepo: true, branch: "main", ahead: 0, behind: 0, files: [] };
        }
        if (method === shared.LOCAL_PLATFORM_METHODS.GIT_DIFF) {
          return { isRepo: true, staged: false, path: null, diff: "", truncated: false };
        }
        return { ok: true };
      },
    };

    const store = uiMod.usePlatformStore;
    const found = await store.getState().searchFiles(fakeClient, "a.ts");
    assert.equal(found.length, 1);
    assert.equal(found[0].path, "src/a.ts");

    await store.getState().refreshBranches(fakeClient);
    assert.equal(store.getState().gitCurrentBranch, "main");
    await store.getState().refreshGitLog(fakeClient, 20);
    assert.equal(store.getState().gitCommits.length, 1);
    const commitRes = await store.getState().commitChanges(fakeClient, "feat: demo");
    assert.equal(commitRes.hash, "222");

    assert.ok(calls.some((c) => c.method === shared.LOCAL_PLATFORM_METHODS.FS_SEARCH));
    assert.ok(calls.some((c) => c.method === shared.LOCAL_PLATFORM_METHODS.GIT_BRANCHES));
    assert.ok(calls.some((c) => c.method === shared.LOCAL_PLATFORM_METHODS.GIT_LOG));
    assert.ok(calls.some((c) => c.method === shared.LOCAL_PLATFORM_METHODS.GIT_COMMIT));
  });

  it("updates sessions state on rename/archive/deleteArchived and fetches usageStats/inputHistory", async () => {
    const store = uiMod.useSessionStore;
    store.setState({
      workspace: "/ws/demo",
      sessions: [
        { id: "s1", title: "Old Title", workspace: "/ws/demo", archived: false },
        { id: "s2", title: "Keep Me", workspace: "/ws/demo", archived: false },
      ],
    });
    const fakeClient = {
      invoke: async (method, params) => {
        if (method === "session/rename") {
          return { id: params.sessionId, title: params.title, workspace: "/ws/demo", archived: false };
        }
        if (method === "session/archive") {
          return { id: params.sessionId, title: "Renamed", workspace: "/ws/demo", archived: params.archived };
        }
        if (method === "session/deleteArchived") {
          return { deleted: 1 };
        }
        if (method === "session/inputHistory") {
          return { history: ["second", "first"] };
        }
        if (method === "usage/stats") {
          return { days: 28, sessionsCount: 2, archivedCount: 0, requests: 3, promptTokens: 10, completionTokens: 20, totalTokens: 30, avgDurationMs: 50, toolCalls: 1, toolErrors: 0, byModel: [], byTool: [], daily: [] };
        }
        throw new Error(`unexpected ${method}`);
      },
    };

    await store.getState().renameSession(fakeClient, "s1", "Renamed");
    assert.equal(store.getState().sessions.find((s) => s.id === "s1").title, "Renamed");

    await store.getState().archiveSession(fakeClient, "s1", true);
    assert.equal(store.getState().sessions.find((s) => s.id === "s1").archived, true);

    const deletedCount = await store.getState().deleteArchivedSessions(fakeClient);
    assert.equal(deletedCount, 1);
    assert.deepEqual(store.getState().sessions.map((s) => s.id), ["s2"]);

    const hist = await store.getState().fetchInputHistory(fakeClient, "s2");
    assert.deepEqual(hist, ["second", "first"]);

    const stats = await store.getState().fetchUsageStats(fakeClient, 28);
    assert.equal(stats.totalTokens, 30);
  });

  it("defaults workbench font sizes to 14px/12px when localStorage is empty or null", () => {
    const wb = uiMod.useWorkbenchStore;
    assert.equal(wb.getState().uiFontSize, 14);
    assert.equal(wb.getState().codeFontSize, 12);
    wb.getState().setUiFontSize(99);
    assert.equal(wb.getState().uiFontSize, 18);
    wb.getState().setUiFontSize(4);
    assert.equal(wb.getState().uiFontSize, 12);
    wb.getState().setUiFontSize(14);
  });

  it("validates multimodal image attachments, loopback provider URLs, and Markdown export", () => {
    const pngBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    const parsed = uiMod.parseDataUrlImage(`data:image/png;base64,${pngBase64}`, "dot.png");
    assert.deepEqual(parsed, {
      type: "image",
      mime: "image/png",
      data: pngBase64,
      name: "dot.png",
    });
    assert.equal(uiMod.parseDataUrlImage("data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=", "x.svg"), null);
    assert.equal(uiMod.parseDataUrlImage("data:image/png;base64,not-valid!@#", "bad.png"), null);
    assert.equal(uiMod.isAllowedImageMime("image/webp"), true);
    assert.equal(uiMod.isAllowedImageMime("image/svg+xml"), false);

    const imgCmd = uiMod.buildSendTextCommand("s1", { text: "", attachments: [parsed] });
    assert.equal(shared.validateCommandEnvelope(imgCmd).ok, true);
    assert.equal(imgCmd.payload.attachments.length, 1);

    assert.equal(uiMod.isLoopbackProviderUrl("http://127.0.0.1:11434/v1"), true);
    assert.equal(uiMod.isLoopbackProviderUrl("http://localhost:1234/v1"), true);
    assert.equal(uiMod.isLoopbackProviderUrl("http://[::1]:8080/v1"), true);
    assert.equal(uiMod.isLoopbackProviderUrl("https://api.openai.com/v1"), false);
    assert.equal(uiMod.isLoopbackProviderUrl("not-a-url"), false);

    const md = uiMod.formatSessionAsMarkdown("Demo Chat", [
      { kind: "user", text: "Check screenshot", parts: [{ type: "image", mime: "image/png", data: pngBase64 }] },
      { kind: "reasoning", text: "Inspecting pixels" },
      { kind: "tool_call", name: "read", status: "completed" },
      { kind: "assistant", parts: [{ type: "text", text: "Looks good." }] },
    ]);
    assert.match(md, /# Demo Chat/);
    assert.match(md, /## 用户/);
    assert.match(md, /附加 1 张图片/);
    assert.match(md, /<summary>思考过程<\/summary>/);
    assert.match(md, /工具 `read` \(completed\)/);
    assert.match(md, /Looks good\./);
  });
});

