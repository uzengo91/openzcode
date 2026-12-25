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
  const esbuild = require(path.join(pkgRoot, "node_modules/esbuild"));
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "openzcode-ui-test-"));
  const entryPath = path.join(tmpDir, "entry.ts");
  const outPath = path.join(tmpDir, "bundle.mjs");

  fs.writeFileSync(
    entryPath,
    `
    export * from ${JSON.stringify(path.join(pkgRoot, "src/transport/client.ts"))};
    export * from ${JSON.stringify(path.join(pkgRoot, "src/lib/markdown.ts"))};
    export * from ${JSON.stringify(path.join(pkgRoot, "src/lib/ansi.ts"))};
    export * from ${JSON.stringify(path.join(pkgRoot, "src/lib/diff.ts"))};
    export * from ${JSON.stringify(path.join(pkgRoot, "src/lib/commands.ts"))};
    export * from ${JSON.stringify(path.join(pkgRoot, "src/store/platform.ts"))};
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
