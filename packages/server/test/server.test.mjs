import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const shared = require("../../shared");
const serverPkg = require("../src/index.js");

const {
  TOPICS,
  PLATFORM_METHODS,
  LOCAL_PLATFORM_METHODS,
  LOCAL_PLATFORM_METHOD_SET,
  ENGINE_EXTENSION_METHODS,
  REMOTE_CONTROL_METHODS,
  CHANNELS_CONTROL_METHODS,
  APP_CONTROL_METHODS,
  UNIFIED_PROTOCOL_VERSION,
} = shared;
const { ChannelAuthStore } = require("../../channels");
const {
  WS_GUID,
  OPCODES,
  computeAcceptKey,
  createOpenZCodeServer,
  resolveAuthConfig,
  safeTokenEqual,
  isLoopbackHost,
  parseArgs,
  startServerFromArgs,
  buildBrowserOpenCommand,
  openBrowser,
} = serverPkg;

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_CLI_ENTRY = path.resolve(TEST_DIR, "../../cli/src/index.js");

function makeTempDir(prefix = "openzcode-server-test-") {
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

async function waitFor(predicate, { timeoutMs = 5000, intervalMs = 15, message = "Timed out" } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = predicate();
    if (val) return val;
    await delay(intervalMs);
  }
  throw new Error(message);
}

function isPidAlive(pid) {
  if (!pid || !Number.isInteger(pid)) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function encodeClientFrame(opcode, payload, { fin = true, masked = true, forceLengthBits = null } = {}) {
  const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(payload || "", "utf8");
  const len = buf.length;
  const firstByte = (fin ? 0x80 : 0x00) | (opcode & 0x0f);
  const maskBit = masked ? 0x80 : 0x00;

  let header;
  if (forceLengthBits === 64 || len > 0xffff) {
    header = Buffer.allocUnsafe(10);
    header[0] = firstByte;
    header[1] = maskBit | 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  } else if (forceLengthBits === 16 || len >= 126) {
    header = Buffer.allocUnsafe(4);
    header[0] = firstByte;
    header[1] = maskBit | 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(2);
    header[0] = firstByte;
    header[1] = maskBit | len;
  }

  if (!masked) {
    return Buffer.concat([header, buf]);
  }
  const mask = crypto.randomBytes(4);
  const maskedBody = Buffer.allocUnsafe(len);
  for (let i = 0; i < len; i++) {
    maskedBody[i] = buf[i] ^ mask[i & 3];
  }
  return Buffer.concat([header, mask, maskedBody]);
}

function parseServerFrames(state, onFrame) {
  while (state.buf.length >= 2) {
    const b0 = state.buf[0];
    const b1 = state.buf[1];
    const fin = (b0 & 0x80) !== 0;
    const opcode = b0 & 0x0f;
    let len = b1 & 0x7f;
    let offset = 2;
    if (len === 126) {
      if (state.buf.length < 4) return;
      len = state.buf.readUInt16BE(2);
      offset = 4;
    } else if (len === 127) {
      if (state.buf.length < 10) return;
      len = Number(state.buf.readBigUInt64BE(2));
      offset = 10;
    }
    if (state.buf.length < offset + len) return;
    const payload = state.buf.subarray(offset, offset + len);
    state.buf = state.buf.subarray(offset + len);
    onFrame({ fin, opcode, payload });
  }
}

function connectRawWs(wsUrl, { headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(wsUrl);
    const key = crypto.randomBytes(16).toString("base64");
    const req = http.request({
      hostname: parsed.hostname,
      port: Number(parsed.port),
      path: parsed.pathname + parsed.search,
      method: "GET",
      headers: {
        Connection: "Upgrade",
        Upgrade: "websocket",
        "Sec-WebSocket-Key": key,
        "Sec-WebSocket-Version": "13",
        ...headers,
      },
    });

    req.on("response", (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        resolve({
          upgraded: false,
          statusCode: res.statusCode,
          headers: res.headers,
          body: Buffer.concat(chunks).toString("utf8"),
        });
      });
    });

    req.on("upgrade", (res, socket, head) => {
      const expectedAccept = computeAcceptKey(key);
      assert.equal(computeAcceptKey("dGhlIHNhbXBsZSBub25jZQ=="), "s3pPLMBiTxaQ9kYGzzhZRbK+xOo=");
      assert.equal(
        expectedAccept,
        crypto.createHash("sha1").update(key + WS_GUID).digest("base64")
      );
      if (res.headers["sec-websocket-accept"] !== expectedAccept) {
        socket.destroy();
        reject(new Error("Invalid Sec-WebSocket-Accept header"));
        return;
      }

      const state = { buf: head && head.length ? Buffer.from(head) : Buffer.alloc(0) };
      const frames = [];
      const notifications = [];
      const pending = new Map();
      const closeInfo = { closed: false, code: null, reason: "" };
      let nextId = 1;
      let closeResolve;
      const closedPromise = new Promise((r) => {
        closeResolve = r;
      });

      const handleFrame = (frame) => {
        frames.push(frame);
        if (frame.opcode === OPCODES.CLOSE) {
          if (frame.payload.length >= 2) {
            closeInfo.code = frame.payload.readUInt16BE(0);
            closeInfo.reason = frame.payload.subarray(2).toString("utf8");
          }
          if (!closeInfo.closed) {
            closeInfo.closed = true;
            closeResolve({ ...closeInfo });
          }
          return;
        }
        if (frame.opcode === OPCODES.TEXT) {
          let msg;
          try {
            msg = JSON.parse(frame.payload.toString("utf8"));
          } catch {
            return;
          }
          if (msg && Object.prototype.hasOwnProperty.call(msg, "id") && msg.id !== null) {
            const p = pending.get(msg.id);
            if (p) {
              pending.delete(msg.id);
              if (msg.error) {
                const err = new Error(msg.error.message || "RPC error");
                err.code = msg.error.code;
                err.data = msg.error.data;
                p.reject(err);
              } else {
                p.resolve(msg.result);
              }
            }
          } else if (msg && msg.method) {
            notifications.push(msg);
          }
        }
      };

      socket.on("data", (chunk) => {
        state.buf = Buffer.concat([state.buf, chunk]);
        parseServerFrames(state, handleFrame);
      });
      socket.on("close", () => {
        for (const p of pending.values()) {
          p.reject(new Error("WebSocket closed"));
        }
        pending.clear();
        if (!closeInfo.closed) {
          closeInfo.closed = true;
          closeResolve({ ...closeInfo });
        }
      });
      socket.on("error", () => {});

      if (state.buf.length > 0) {
        parseServerFrames(state, handleFrame);
      }

      resolve({
        upgraded: true,
        statusCode: res.statusCode,
        headers: res.headers,
        socket,
        frames,
        notifications,
        closedPromise,
        sendRaw(buf) {
          socket.write(buf);
        },
        sendJson(obj) {
          socket.write(encodeClientFrame(OPCODES.TEXT, JSON.stringify(obj)));
        },
        rpc(method, params = {}, extra = {}) {
          const id = nextId++;
          return new Promise((resRpc, rejRpc) => {
            pending.set(id, { resolve: resRpc, reject: rejRpc });
            socket.write(
              encodeClientFrame(OPCODES.TEXT, JSON.stringify({ jsonrpc: "2.0", id, method, params, ...extra }))
            );
          });
        },
        close(code = 1000, reason = "") {
          const reasonBuf = Buffer.from(reason, "utf8");
          const payload = Buffer.allocUnsafe(2 + reasonBuf.length);
          payload.writeUInt16BE(code, 0);
          reasonBuf.copy(payload, 2);
          socket.write(encodeClientFrame(OPCODES.CLOSE, payload));
          return closedPromise;
        },
      });
    });

    req.on("error", reject);
    req.end();
  });
}

function rawHttpGet(urlStr, headers = {}) {
  return new Promise((resolve, reject) => {
    const schemeEnd = urlStr.indexOf("://");
    const pathStart = urlStr.indexOf("/", schemeEnd + 3);
    const originPart = pathStart === -1 ? urlStr : urlStr.slice(0, pathStart);
    const rawPath = pathStart === -1 ? "/" : urlStr.slice(pathStart);
    const parsed = new URL(originPart);
    const req = http.request(
      {
        hostname: parsed.hostname,
        port: Number(parsed.port),
        path: rawPath,
        method: "GET",
        headers,
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          resolve({
            status: res.statusCode,
            headers: res.headers,
            text: Buffer.concat(chunks).toString("utf8"),
          });
        });
      }
    );
    req.on("error", reject);
    req.end();
  });
}

function postJson(urlStr, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(urlStr);
    const data = Buffer.from(JSON.stringify(body), "utf8");
    const req = http.request(
      {
        hostname: parsed.hostname,
        port: Number(parsed.port),
        path: parsed.pathname + parsed.search,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": data.length,
          ...headers,
        },
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          resolve({
            status: res.statusCode,
            headers: res.headers,
            json: JSON.parse(text),
          });
        });
      }
    );
    req.on("error", reject);
    req.write(data);
    req.end();
  });
}

// ---------------------------------------------------------------------------
// 1. Auth policy & timingSafeEqual
// ---------------------------------------------------------------------------

test("auth: loopback default open, non-loopback auto token, explicit token, noToken, timingSafeEqual", () => {
  assert.equal(isLoopbackHost("127.0.0.1"), true);
  assert.equal(isLoopbackHost("localhost"), true);
  assert.equal(isLoopbackHost("::1"), true);
  assert.equal(isLoopbackHost("[::1]"), true);
  assert.equal(isLoopbackHost("0.0.0.0"), false);
  assert.equal(isLoopbackHost("192.168.1.5"), false);

  const loopbackDefault = resolveAuthConfig({ host: "127.0.0.1" });
  assert.equal(loopbackDefault.authRequired, false);
  assert.equal(loopbackDefault.token, null);

  const loopbackExplicit = resolveAuthConfig({ host: "127.0.0.1", token: "secret-123" });
  assert.equal(loopbackExplicit.authRequired, true);
  assert.equal(loopbackExplicit.token, "secret-123");
  assert.equal(loopbackExplicit.generated, false);

  const publicAuto = resolveAuthConfig({ host: "0.0.0.0" });
  assert.equal(publicAuto.authRequired, true);
  assert.equal(publicAuto.generated, true);
  assert.ok(publicAuto.token.length >= 24);

  const publicDisabled = resolveAuthConfig({ host: "0.0.0.0", noToken: true });
  assert.equal(publicDisabled.authRequired, false);
  assert.equal(publicDisabled.token, null);

  assert.equal(safeTokenEqual("abc-token", "abc-token"), true);
  assert.equal(safeTokenEqual("abc-token", "abc-tokeN"), false);
  assert.equal(safeTokenEqual("short", "much-longer-token"), false);
  assert.equal(safeTokenEqual("", ""), false);
});

// ---------------------------------------------------------------------------
// 2. RFC 6455 WebSocket framing, fragmentation, ping/pong, length/mask guards
// ---------------------------------------------------------------------------

test("websocket: RFC 6455 fragmentation, 16/64-bit lengths, ping/pong, unmasked & oversize rejection", async () => {
  const root = makeTempDir();
  const server = createOpenZCodeServer({
    host: "127.0.0.1",
    port: 0,
    workspace: root,
    maxPayloadBytes: 100_000,
    ptyModule: null,
  });

  try {
    const info = await server.start();

    // Fragmented text message across 3 frames (including 16-bit and continuation) + ping/pong
    const ws1 = await connectRawWs(info.wsUrl);
    assert.equal(ws1.upgraded, true);
    try {
      const part1 = Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "app/state" }), "utf8");
      const mid = Math.floor(part1.length / 2);
      const fragA = encodeClientFrame(OPCODES.TEXT, part1.subarray(0, mid), { fin: false });
      const fragB = encodeClientFrame(OPCODES.CONTINUATION, part1.subarray(mid), { fin: true });
      // Split TCP write right inside frame header/body to test streaming reassembly.
      ws1.sendRaw(fragA.subarray(0, 3));
      await delay(10);
      ws1.sendRaw(fragA.subarray(3));
      ws1.sendRaw(fragB);

      await waitFor(() => ws1.frames.some((f) => f.opcode === OPCODES.TEXT), {
        message: "Expected fragmented JSON-RPC response",
      });
      const resp = JSON.parse(ws1.frames.find((f) => f.opcode === OPCODES.TEXT).payload.toString("utf8"));
      assert.equal(resp.id, 1);
      assert.equal(resp.result.mode, "web");

      // Ping -> Pong echoing exact payload
      ws1.sendRaw(encodeClientFrame(OPCODES.PING, "ping-payload-42"));
      await waitFor(() => ws1.frames.some((f) => f.opcode === OPCODES.PONG), {
        message: "Expected pong reply",
      });
      const pong = ws1.frames.find((f) => f.opcode === OPCODES.PONG);
      assert.equal(pong.payload.toString("utf8"), "ping-payload-42");

      // 16-bit length frame (> 125 bytes)
      const largeObj = { jsonrpc: "2.0", id: 2, method: "app/state", params: { pad: "x".repeat(300) } };
      ws1.sendRaw(encodeClientFrame(OPCODES.TEXT, JSON.stringify(largeObj), { forceLengthBits: 16 }));
      await waitFor(() => ws1.frames.filter((f) => f.opcode === OPCODES.TEXT).length >= 2, {
        message: "Expected response to 16-bit length frame",
      });

      // 64-bit length encoded frame (> 65535 bytes)
      const big64Obj = { jsonrpc: "2.0", id: 3, method: "app/state", params: { pad: "y".repeat(70_000) } };
      ws1.sendRaw(encodeClientFrame(OPCODES.TEXT, JSON.stringify(big64Obj), { forceLengthBits: 64 }));
      await waitFor(() => ws1.frames.filter((f) => f.opcode === OPCODES.TEXT).length >= 3, {
        message: "Expected response to 64-bit length frame",
      });

      const closeRes = await ws1.close(1000, "done");
      assert.equal(closeRes.code, 1000);
    } finally {
      ws1.socket.destroy();
    }

    // Unmasked client frame rejected with 1002
    const ws2 = await connectRawWs(info.wsUrl);
    try {
      ws2.sendRaw(encodeClientFrame(OPCODES.TEXT, "{}", { masked: false }));
      const closeInfo = await ws2.closedPromise;
      assert.equal(closeInfo.code, 1002);
    } finally {
      ws2.socket.destroy();
    }

    // Oversized frame rejected with 1009 (maxPayloadBytes = 100_000)
    const ws3 = await connectRawWs(info.wsUrl);
    try {
      ws3.sendRaw(encodeClientFrame(OPCODES.BINARY, Buffer.alloc(100_001)));
      const closeInfo = await ws3.closedPromise;
      assert.equal(closeInfo.code, 1009);
    } finally {
      ws3.socket.destroy();
    }

    // Invalid UTF-8 text frame rejected with 1007
    const ws4 = await connectRawWs(info.wsUrl);
    try {
      ws4.sendRaw(encodeClientFrame(OPCODES.TEXT, Buffer.from([0xff, 0xfe, 0xfd])));
      const closeInfo = await ws4.closedPromise;
      assert.equal(closeInfo.code, 1007);
    } finally {
      ws4.socket.destroy();
    }
  } finally {
    await server.stop();
    cleanupDir(root);
  }
});

// ---------------------------------------------------------------------------
// 3. HTTP auth enforcement, /api/health, /api/info, /api/rpc, static SPA & traversal guards
// ---------------------------------------------------------------------------

test("http: auth 401/200, WS 401/101, origin guard, /api/rpc platform methods, static SPA & traversal guards", async () => {
  const root = makeTempDir();
  try {
    const ws = path.join(root, "workspace");
    const outside = path.join(root, "outside");
    const staticDir = path.join(root, "dist");
    fs.mkdirSync(path.join(ws, "src"), { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    fs.mkdirSync(path.join(staticDir, "assets"), { recursive: true });

    fs.writeFileSync(path.join(ws, "src", "hello.txt"), "hello world\n");
    fs.writeFileSync(path.join(outside, "secret.txt"), "TOP_SECRET");
    fs.writeFileSync(path.join(staticDir, "index.html"), "<!doctype html><html><body>SPA_INDEX</body></html>");
    fs.writeFileSync(path.join(staticDir, "assets", "app.js"), "console.log('ok');\n");
    fs.symlinkSync(path.join(outside, "secret.txt"), path.join(staticDir, "escape.txt"));

    // Initialize git repo for git/status check
    execFileSync("git", ["init", "-b", "main"], { cwd: ws });

    const server = createOpenZCodeServer({
      host: "127.0.0.1",
      port: 0,
      workspace: ws,
      token: "test-secret-token-xyz",
      staticDir,
      ptyModule: null,
    });

    try {
      const info = await server.start();
      assert.equal(info.authRequired, true);
      assert.equal(info.token, "test-secret-token-xyz");

      // /api/health stays accessible
      const health = await rawHttpGet(`${info.url}/api/health`);
      assert.equal(health.status, 200);
      assert.deepEqual(JSON.parse(health.text), { ok: true });

      // Missing/invalid token rejected with 401 on /api/info, /api/rpc, and /ws
      assert.equal((await rawHttpGet(`${info.url}/api/info`)).status, 401);
      assert.equal(
        (await rawHttpGet(`${info.url}/api/info`, { Authorization: "Bearer wrong" })).status,
        401
      );
      assert.equal(
        (await postJson(`${info.url}/api/rpc`, { method: PLATFORM_METHODS.FS_LIST })).status,
        401
      );
      const deniedWs = await connectRawWs(info.wsUrl);
      assert.equal(deniedWs.upgraded, false);
      assert.equal(deniedWs.statusCode, 401);

      // Bearer token succeeds on /api/info
      const infoRes = await rawHttpGet(`${info.url}/api/info`, {
        Authorization: `Bearer ${info.token}`,
      });
      assert.equal(infoRes.status, 200);
      const infoJson = JSON.parse(infoRes.text);
      assert.equal(infoJson.protocolVersion, UNIFIED_PROTOCOL_VERSION);
      assert.equal(infoJson.authRequired, true);
      assert.equal(infoJson.clients, 0);

      // Query token succeeds on /ws (101)
      const okWs = await connectRawWs(`${info.wsUrl}?token=${encodeURIComponent(info.token)}`);
      assert.equal(okWs.upgraded, true);
      assert.equal(okWs.statusCode, 101);
      await okWs.close(1000, "bye");
      okWs.socket.destroy();

      // POST /api/rpc: fs/list, fs/read, git/status, .. traversal rejected, workspacePath override ignored
      const authHeaders = { Authorization: `Bearer ${info.token}` };
      const listRes = await postJson(
        `${info.url}/api/rpc`,
        { method: PLATFORM_METHODS.FS_LIST, params: { depth: 3 } },
        authHeaders
      );
      assert.equal(listRes.status, 200);
      assert.equal(listRes.json.ok, true);
      assert.ok(listRes.json.result.entries.some((e) => e.path === "src/hello.txt"));

      const readRes = await postJson(
        `${info.url}/api/rpc`,
        {
          method: PLATFORM_METHODS.FS_READ,
          params: { path: "src/hello.txt", workspacePath: outside },
        },
        authHeaders
      );
      assert.equal(readRes.json.ok, true);
      assert.equal(readRes.json.result.content, "hello world\n");

      const gitRes = await postJson(
        `${info.url}/api/rpc`,
        { method: PLATFORM_METHODS.GIT_STATUS },
        authHeaders
      );
      assert.equal(gitRes.json.ok, true);
      assert.equal(gitRes.json.result.isRepo, true);

      const travRes = await postJson(
        `${info.url}/api/rpc`,
        { method: PLATFORM_METHODS.FS_READ, params: { path: "../outside/secret.txt" } },
        authHeaders
      );
      assert.equal(travRes.json.ok, false);
      assert.equal(travRes.json.error.code, "PATH_OUTSIDE_WORKSPACE");

      // Static SPA serving + security checks
      const indexRes = await rawHttpGet(`${info.url}/`);
      assert.equal(indexRes.status, 200);
      assert.ok(indexRes.text.includes("SPA_INDEX"));
      assert.ok(String(indexRes.headers["content-type"]).includes("text/html"));
      assert.equal(indexRes.headers["x-content-type-options"], "nosniff");

      const jsRes = await rawHttpGet(`${info.url}/assets/app.js`);
      assert.equal(jsRes.status, 200);
      assert.ok(String(jsRes.headers["content-type"]).includes("javascript"));

      const spaRoute = await rawHttpGet(`${info.url}/sessions/abc-123`);
      assert.equal(spaRoute.status, 200);
      assert.ok(spaRoute.text.includes("SPA_INDEX"));

      assert.equal((await rawHttpGet(`${info.url}/assets/missing.js`)).status, 404);
      assert.equal((await rawHttpGet(`${info.url}/api/unknown`)).status, 404);
      assert.equal((await rawHttpGet(`${info.url}/../outside/secret.txt`)).status, 403);
      assert.equal((await rawHttpGet(`${info.url}/%2e%2e/outside/secret.txt`)).status, 403);
      assert.equal((await rawHttpGet(`${info.url}/escape.txt`)).status, 403);
    } finally {
      await server.stop();
    }

    // Loopback unauthenticated server blocks foreign cross-origin Origin (CSWSH guard)
    const openServer = createOpenZCodeServer({
      host: "127.0.0.1",
      port: 0,
      workspace: ws,
      staticDir: null,
      ptyModule: null,
    });
    try {
      const info = await openServer.start();
      assert.equal(info.authRequired, false);
      const csrfRes = await postJson(
        `${info.url}/api/rpc`,
        { method: PLATFORM_METHODS.APP_STATE },
        { Origin: "https://evil.example" }
      );
      assert.equal(csrfRes.status, 403);
      const cswshWs = await connectRawWs(info.wsUrl, {
        headers: { Origin: "https://evil.example" },
      });
      assert.equal(cswshWs.upgraded, false);
      assert.equal(cswshWs.statusCode, 403);
    } finally {
      await openServer.stop();
    }
  } finally {
    cleanupDir(root);
  }
});

// ---------------------------------------------------------------------------
// 4. Real CLI engine over WS: v2/subscribe -> v2/command -> v2/projection, shared PID, terminal/*, clean stop
// ---------------------------------------------------------------------------

test("integration: dual WS clients share real CLI engine PID, v2 projection push, terminal/*, clean stop", async () => {
  const root = makeTempDir();
  const wsDir = path.join(root, "workspace");
  const configDir = path.join(root, "config");
  fs.mkdirSync(wsDir, { recursive: true });
  fs.mkdirSync(configDir, { recursive: true });

  const server = createOpenZCodeServer({
    host: "127.0.0.1",
    port: 0,
    workspace: wsDir,
    cliPath: REPO_CLI_ENTRY,
    execPath: process.execPath,
    useElectronAsNode: false,
    keepWarmMs: 500,
    ptyModule: null,
    env: {
      OPENZCODE_CONFIG_DIR: configDir,
      OPENZCODE_AUTOMATION_TICK_MS: "600000",
    },
  });

  let enginePid = null;
  let clientA = null;
  let clientB = null;

  try {
    const info = await server.start();
    clientA = await connectRawWs(info.wsUrl);
    clientB = await connectRawWs(info.wsUrl);
    assert.equal(clientA.upgraded, true);
    assert.equal(clientB.upgraded, true);

    // Concurrent calls across both clients coalesce onto a SINGLE CLI engine process.
    const [infoA, infoB] = await Promise.all([
      clientA.rpc("server/info"),
      clientB.rpc("server/info"),
    ]);
    assert.equal(infoA.unifiedProtocolVersion, UNIFIED_PROTOCOL_VERSION);
    assert.equal(infoB.unifiedProtocolVersion, UNIFIED_PROTOCOL_VERSION);
    assert.equal(server.pool.listWorkspaces().length, 1);
    const entry = server.pool.get(wsDir);
    assert.ok(entry && entry.handle && entry.handle.pid);
    enginePid = entry.handle.pid;

    // Create a session via v2/command on clientA.
    const createAck = await clientA.rpc("v2/command", {
      protocolVersion: "2.0",
      commandId: "cmd_srv_create_1",
      clientId: "ws-client-a",
      sessionId: "",
      type: "createSession",
      payload: { title: "WS Shared Session", mode: "ask", effort: "high" },
    });
    assert.equal(createAck.status, "accepted");
    assert.ok(createAck.sessionId);
    const sessionId = createAck.sessionId;
    const topic = TOPICS.conversationTopic(sessionId);

    // Both clients subscribe with different profiles.
    const subA = await clientA.rpc("v2/subscribe", { topic, profile: "desktop-continuous" });
    const subB = await clientB.rpc("v2/subscribe", { topic, profile: "web-remote-replayable" });
    assert.equal(subA.ok, true);
    assert.equal(subB.ok, true);

    await waitFor(
      () =>
        clientA.notifications.some((n) => n.method === "v2/projection" && n.params.type === "snapshot") &&
        clientB.notifications.some((n) => n.method === "v2/projection" && n.params.type === "snapshot"),
      { timeoutMs: 4000, message: "Expected initial v2/projection snapshot on both WS clients" }
    );

    // Mutate mode via v2/command on clientA -> both clients receive v2/projection delta push.
    const modeAck = await clientA.rpc("v2/command", {
      protocolVersion: "2.0",
      commandId: "cmd_srv_mode_1",
      clientId: "ws-client-a",
      sessionId,
      type: "switchMode",
      payload: { mode: "full" },
    });
    assert.equal(modeAck.status, "accepted");

    await waitFor(
      () =>
        clientA.notifications.some(
          (n) =>
            n.method === "v2/projection" &&
            n.params.type === "delta" &&
            Array.isArray(n.params.ops) &&
            n.params.ops.some((op) => op.op === "config_set" && op.mode === "full")
        ) &&
        clientB.notifications.some(
          (n) =>
            n.method === "v2/projection" &&
            n.params.type === "delta" &&
            Array.isArray(n.params.ops) &&
            n.params.ops.some((op) => op.op === "config_set" && op.mode === "full")
        ),
      { timeoutMs: 4000, message: "Expected mode config_set delta broadcast to both clients" }
    );

    // Ensure fan-out deduplication delivered the mode delta exactly once to each client.
    const aModeDeltas = clientA.notifications.filter(
      (n) => n.method === "v2/projection" && n.params.type === "delta" && n.params.ops.some((op) => op.op === "config_set" && op.mode === "full")
    );
    const bModeDeltas = clientB.notifications.filter(
      (n) => n.method === "v2/projection" && n.params.type === "delta" && n.params.ops.some((op) => op.op === "config_set" && op.mode === "full")
    );
    assert.equal(aModeDeltas.length, 1);
    assert.equal(bModeDeltas.length, 1);

    // Disconnecting clientA must NOT kill the engine or break clientB's subscription.
    await clientA.close(1000, "clientA leaving");
    clientA.socket.destroy();
    clientA = null;
    await delay(50);
    assert.equal(entry.handle.pid, enginePid);
    assert.equal(entry.handle.isReady, true);

    const effortAck = await clientB.rpc("v2/command", {
      protocolVersion: "2.0",
      commandId: "cmd_srv_effort_1",
      clientId: "ws-client-b",
      sessionId,
      type: "setEffort",
      payload: { effort: "low" },
    });
    assert.equal(effortAck.status, "accepted");
    await waitFor(
      () =>
        clientB.notifications.some(
          (n) =>
            n.method === "v2/projection" &&
            n.params.type === "delta" &&
            Array.isArray(n.params.ops) &&
            n.params.ops.some((op) => op.op === "config_set" && op.effort === "low")
        ),
      { timeoutMs: 4000, message: "Expected clientB to keep receiving deltas after clientA disconnected" }
    );

    // Terminal flow over WS: create -> list -> write -> terminal/data -> resize -> kill -> terminal/exit
    const term = await clientB.rpc("terminal/create", { cwd: ".", cols: 80, rows: 24 });
    assert.ok(term.terminalId);
    assert.equal(term.mode, "pipe");

    const listRes = await clientB.rpc("terminal/list");
    assert.equal(listRes.terminals.length, 1);

    const resizeRes = await clientB.rpc("terminal/resize", {
      terminalId: term.terminalId,
      cols: 100,
      rows: 30,
    });
    assert.equal(resizeRes.cols, 100);

    const marker = "WS_TERM_OK_99";
    await clientB.rpc("terminal/write", {
      terminalId: term.terminalId,
      data: process.platform === "win32" ? `echo ${marker}\r\n` : `echo ${marker}\n`,
    });

    await waitFor(
      () =>
        clientB.notifications
          .filter((n) => n.method === "terminal/data" && n.params.terminalId === term.terminalId)
          .map((n) => n.params.data)
          .join("")
          .includes(marker),
      { timeoutMs: 4000, message: "Expected terminal/data notification over WS" }
    );

    await clientB.rpc("terminal/kill", { terminalId: term.terminalId });
    await waitFor(
      () =>
        clientB.notifications.some(
          (n) => n.method === "terminal/exit" && n.params.terminalId === term.terminalId
        ),
      { timeoutMs: 4000, message: "Expected terminal/exit notification over WS" }
    );

    await clientB.close(1000, "clientB leaving");
    clientB.socket.destroy();
    clientB = null;
  } finally {
    if (clientA) clientA.socket.destroy();
    if (clientB) clientB.socket.destroy();
    await server.stop();
    if (enginePid) {
      await waitFor(() => !isPidAlive(enginePid), {
        timeoutMs: 3000,
        message: `Expected CLI engine PID ${enginePid} to terminate after server.stop()`,
      });
    }
    cleanupDir(root);
  }
});

// ---------------------------------------------------------------------------
// 5. CLI arg parsing & startup helper
// ---------------------------------------------------------------------------

test("cli: parseArgs and startServerFromArgs help/start/stop", async () => {
  const parsed = parseArgs(["--workspace", "/tmp/w", "--port=4123", "--host", "0.0.0.0", "--token", "tok"]);
  assert.equal(parsed.workspace, "/tmp/w");
  assert.equal(parsed.port, 4123);
  assert.equal(parsed.host, "0.0.0.0");
  assert.equal(parsed.token, "tok");

  const logs = [];
  const helpRes = await startServerFromArgs(["--help"], { log: (m) => logs.push(m), registerSignals: false });
  assert.equal(helpRes.help, true);
  assert.ok(logs[0].includes("Usage: openzcode-server"));

  const root = makeTempDir();
  const startupLogs = [];
  const started = await startServerFromArgs(
    ["--workspace", root, "--port", "0", "--host", "127.0.0.1", "--token", "cli-tok"],
    { log: (m) => startupLogs.push(m), registerSignals: false }
  );
  try {
    assert.equal(started.help, false);
    assert.ok(started.accessUrl.includes("?token=cli-tok"));
    assert.ok(startupLogs.some((line) => line.includes("?token=cli-tok")));
  } finally {
    await started.stop();
    cleanupDir(root);
  }
});

// ---------------------------------------------------------------------------
// 6. Cross-workspace WS routing, disconnect subscription cleanup, checkpoint/rewound & DNS rebinding
// ---------------------------------------------------------------------------

test("ws multi-workspace: pushes delivered across workspaces, disconnect unsubscribes all workspaces, checkpoint/rewound forwarded", async () => {
  const root = makeTempDir();
  const ws1 = path.join(root, "ws1");
  const ws2 = path.join(root, "ws2");
  const configDir = path.join(root, "config");
  fs.mkdirSync(ws1, { recursive: true });
  fs.mkdirSync(ws2, { recursive: true });
  fs.mkdirSync(configDir, { recursive: true });

  const server = createOpenZCodeServer({
    host: "127.0.0.1",
    port: 0,
    workspace: ws1,
    allowedWorkspaces: [ws1, ws2],
    cliPath: REPO_CLI_ENTRY,
    execPath: process.execPath,
    useElectronAsNode: false,
    keepWarmMs: 500,
    ptyModule: null,
    env: {
      OPENZCODE_CONFIG_DIR: configDir,
      OPENZCODE_AUTOMATION_TICK_MS: "600000",
    },
  });

  let client = null;
  try {
    const info = await server.start();

    // Unauthenticated loopback blocks DNS rebinding Host header (even with matching Origin or no Origin).
    const rebindRes = await rawHttpGet(`${info.url}/api/info`, { Host: "evil.example:1234" });
    assert.equal(rebindRes.status, 403);
    const rebindOriginRes = await rawHttpGet(`${info.url}/api/info`, {
      Host: "evil.example:1234",
      Origin: "http://evil.example:1234",
    });
    assert.equal(rebindOriginRes.status, 403);

    client = await connectRawWs(info.wsUrl);
    assert.equal(client.upgraded, true);

    // Create a session and subscribe on ws2 while connected to default ws1.
    const createAck = await client.rpc(
      "v2/command",
      {
        protocolVersion: "2.0",
        commandId: "cmd_ws2_create_1",
        clientId: "ws-multi-client",
        sessionId: "",
        type: "createSession",
        payload: { title: "WS2 Session", mode: "ask", effort: "medium" },
      },
      { workspace: ws2 }
    );
    assert.equal(createAck.status, "accepted");
    const sessionId = createAck.sessionId;
    const topic = TOPICS.conversationTopic(sessionId);

    const entryW2 = server.pool.get(ws2);
    assert.ok(entryW2 && entryW2.handle);
    const unsubCalls = [];
    const origUnsub = entryW2.handle.unsubscribe.bind(entryW2.handle);
    entryW2.handle.unsubscribe = async (params) => {
      unsubCalls.push(params);
      return origUnsub(params);
    };

    const sub = await client.rpc(
      "v2/subscribe",
      { topic, profile: "web-remote-replayable" },
      { workspace: ws2 }
    );
    assert.equal(sub.ok, true);
    assert.ok(sub.subscriptionId);

    await waitFor(
      () => client.notifications.some((n) => n.method === "v2/projection" && n.params.topic === topic && n.params.type === "snapshot"),
      { timeoutMs: 4000, message: "Expected ws2 snapshot notification on ws1-default client" }
    );

    const modeAck = await client.rpc(
      "v2/command",
      {
        protocolVersion: "2.0",
        commandId: "cmd_ws2_mode_1",
        clientId: "ws-multi-client",
        sessionId,
        type: "switchMode",
        payload: { mode: "plan" },
      },
      { workspace: ws2 }
    );
    assert.equal(modeAck.status, "accepted");

    await waitFor(
      () =>
        client.notifications.some(
          (n) =>
            n.method === "v2/projection" &&
            n.params.topic === topic &&
            n.params.type === "delta" &&
            Array.isArray(n.params.ops) &&
            n.params.ops.some((op) => op.op === "config_set" && op.mode === "plan")
        ),
      { timeoutMs: 4000, message: "Expected ws2 delta notification on ws1-default client" }
    );

    // Terminal events on ws2 must also reach the client.
    const term = await client.rpc("terminal/create", { cwd: "." }, { workspace: ws2 });
    const marker = "WS2_TERM_PUSH_OK";
    await client.rpc(
      "terminal/write",
      {
        terminalId: term.terminalId,
        data: process.platform === "win32" ? `echo ${marker}\r\n` : `echo ${marker}\n`,
      },
      { workspace: ws2 }
    );
    await waitFor(
      () =>
        client.notifications
          .filter((n) => n.method === "terminal/data" && n.params.terminalId === term.terminalId)
          .map((n) => n.params.data)
          .join("")
          .includes(marker),
      { timeoutMs: 4000, message: "Expected ws2 terminal/data notification" }
    );
    await client.rpc("terminal/kill", { terminalId: term.terminalId }, { workspace: ws2 });
    await waitFor(
      () => client.notifications.some((n) => n.method === "terminal/exit" && n.params.terminalId === term.terminalId),
      { timeoutMs: 4000, message: "Expected ws2 terminal/exit notification" }
    );

    // Verify checkpoint/rewound is forwarded through RuntimeHandle -> server -> WS.
    entryW2.handle._emitNotification("checkpoint/rewound", {
      sessionId,
      checkpointId: "ckpt_test_1",
      restored: ["a.txt"],
    });
    await waitFor(
      () =>
        client.notifications.some(
          (n) => n.method === "checkpoint/rewound" && n.params.checkpointId === "ckpt_test_1"
        ),
      { timeoutMs: 2000, message: "Expected checkpoint/rewound notification to be forwarded" }
    );

    // Disconnecting client must unsubscribe ws2's subscriptionId without killing ws2's engine.
    await client.close(1000, "disconnect");
    client.socket.destroy();
    client = null;

    await waitFor(
      () => unsubCalls.some((c) => c.topic === topic && c.subscriptionId === sub.subscriptionId),
      { timeoutMs: 2000, message: "Expected ws2 upstream subscriptionId to be unsubscribed on disconnect" }
    );
    assert.equal(entryW2.handle.isReady, true);
  } finally {
    if (client) client.socket.destroy();
    await server.stop();
    cleanupDir(root);
  }
});

// ---------------------------------------------------------------------------
// 7. Default allowedWorkspaces hardening & allowRemote / remote/* RPC lifecycle
// ---------------------------------------------------------------------------

test("security: default allowedWorkspaces blocks outside/symlink dirs with 403/-32003, whitelist & wildcard allow", async () => {
  const root = makeTempDir();
  try {
    const wsDefault = path.join(root, "default-ws");
    const wsSub = path.join(wsDefault, "subproj");
    const wsAllowed = path.join(root, "allowed-ws");
    const wsOutside = path.join(root, "outside-ws");
    fs.mkdirSync(wsSub, { recursive: true });
    fs.mkdirSync(wsAllowed, { recursive: true });
    fs.mkdirSync(wsOutside, { recursive: true });
    fs.writeFileSync(path.join(wsSub, "ok.txt"), "inside-sub\n");
    fs.writeFileSync(path.join(wsOutside, "secret.txt"), "outside-secret\n");
    fs.symlinkSync(wsOutside, path.join(wsDefault, "link-out"));

    // Token auth with NO explicit allowedWorkspaces -> converges to [defaultWorkspace]
    const srvDefault = createOpenZCodeServer({
      host: "127.0.0.1",
      port: 0,
      workspace: wsDefault,
      token: "tok-sec-1",
      staticDir: null,
      ptyModule: null,
    });
    try {
      const info = await srvDefault.start();
      const authHeaders = { Authorization: `Bearer ${info.token}` };

      // Subdirectory inside default workspace is allowed
      const subOk = await postJson(
        `${info.url}/api/rpc`,
        { workspace: wsSub, method: PLATFORM_METHODS.FS_READ, params: { path: "ok.txt" } },
        authHeaders
      );
      assert.equal(subOk.status, 200);
      assert.equal(subOk.json.ok, true);
      assert.equal(subOk.json.result.content, "inside-sub\n");

      // Outside directory rejected with HTTP 403 + rpcCode -32003
      const outRes = await postJson(
        `${info.url}/api/rpc`,
        { workspace: wsOutside, method: PLATFORM_METHODS.FS_LIST },
        authHeaders
      );
      assert.equal(outRes.status, 403);
      assert.equal(outRes.json.ok, false);
      assert.equal(outRes.json.error.code, "WORKSPACE_FORBIDDEN");
      assert.equal(outRes.json.error.rpcCode, -32003);

      // Symlink escaping default workspace rejected with 403
      const symRes = await postJson(
        `${info.url}/api/rpc`,
        { workspace: path.join(wsDefault, "link-out"), method: PLATFORM_METHODS.FS_LIST },
        authHeaders
      );
      assert.equal(symRes.status, 403);
      assert.equal(symRes.json.error.code, "WORKSPACE_FORBIDDEN");

      // WS upgrade targeting outside workspace rejected with 403
      const badWs = await connectRawWs(
        `${info.wsUrl}?token=${encodeURIComponent(info.token)}&workspace=${encodeURIComponent(wsOutside)}`
      );
      assert.equal(badWs.upgraded, false);
      assert.equal(badWs.statusCode, 403);

      // WS RPC targeting outside workspace returns JSON-RPC -32003
      const ws = await connectRawWs(`${info.wsUrl}?token=${encodeURIComponent(info.token)}`);
      try {
        await assert.rejects(
          ws.rpc(PLATFORM_METHODS.FS_LIST, {}, { workspace: wsOutside }),
          (err) => err.code === -32003 && err.data && err.data.code === "WORKSPACE_FORBIDDEN"
        );
      } finally {
        await ws.close(1000, "done");
        ws.socket.destroy();
      }
    } finally {
      await srvDefault.stop();
    }

    // Explicit allowedWorkspaces: [wsDefault, wsAllowed] permits wsAllowed and blocks wsOutside
    const srvList = createOpenZCodeServer({
      host: "127.0.0.1",
      port: 0,
      workspace: wsDefault,
      allowedWorkspaces: [wsDefault, wsAllowed],
      staticDir: null,
      ptyModule: null,
    });
    try {
      const info = await srvList.start();
      const allowRes = await postJson(`${info.url}/api/rpc`, {
        workspace: wsAllowed,
        method: PLATFORM_METHODS.APP_STATE,
      });
      assert.equal(allowRes.status, 200);
      assert.equal(allowRes.json.ok, true);

      const denyRes = await postJson(`${info.url}/api/rpc`, {
        workspace: wsOutside,
        method: PLATFORM_METHODS.APP_STATE,
      });
      assert.equal(denyRes.status, 403);
      assert.equal(denyRes.json.error.rpcCode, -32003);
    } finally {
      await srvList.stop();
    }

    // Wildcard allowedWorkspaces: "*" permits any local workspace (while still disabling remote)
    const srvWild = createOpenZCodeServer({
      host: "127.0.0.1",
      port: 0,
      workspace: wsDefault,
      allowedWorkspaces: "*",
      staticDir: null,
      ptyModule: null,
    });
    try {
      const info = await srvWild.start();
      const okRes = await postJson(`${info.url}/api/rpc`, {
        workspace: wsOutside,
        method: PLATFORM_METHODS.FS_READ,
        params: { path: "secret.txt" },
      });
      assert.equal(okRes.status, 200);
      assert.equal(okRes.json.ok, true);
      assert.equal(okRes.json.result.content, "outside-secret\n");
    } finally {
      await srvWild.stop();
    }
  } finally {
    cleanupDir(root);
  }
});

test("remote RPC: allowRemote false blocks remote/connect; allowRemote true supports connect -> list -> v2/command -> fs/read -> disconnect", async () => {
  const root = makeTempDir();
  try {
    const localWs = path.join(root, "local-ws");
    const remoteWs = path.join(root, "remote-ws");
    fs.mkdirSync(localWs, { recursive: true });
    fs.mkdirSync(remoteWs, { recursive: true });
    fs.writeFileSync(path.join(remoteWs, "hello-remote.txt"), "remote content ok\n");

    const mockCli = path.join(root, "mock-openzcode");
    fs.writeFileSync(
      mockCli,
      `#!/usr/bin/env node
"use strict";
function send(obj) { process.stdout.write(JSON.stringify(obj) + "\\n"); }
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
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2.0", workspaceKey: msg.params.workspaceKey } });
    } else if (msg.method === "v2/command") {
      send({ jsonrpc: "2.0", id: msg.id, result: { type: "ack", commandId: msg.params.commandId, status: "accepted" } });
    } else {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Unknown: " + msg.method } });
    }
  }
});
`,
      { mode: 0o755 }
    );

    const mockSsh = path.join(root, "mock-ssh");
    fs.writeFileSync(
      mockSsh,
      `#!/usr/bin/env node
"use strict";
const { spawn } = require("node:child_process");
const args = process.argv.slice(2);
const ddIdx = args.indexOf("--");
const remoteCmd = args[ddIdx + 2];
const child = spawn("/bin/sh", ["-c", remoteCmd], { stdio: "inherit" });
process.on("SIGTERM", () => { try { child.kill("SIGTERM"); } catch {} });
child.on("exit", (code, signal) => {
  if (signal) process.kill(process.pid, signal);
  process.exit(code === null ? 1 : code);
});
`,
      { mode: 0o755 }
    );

    const posixRemoteUri = "ssh://alice@devbox/srv/remote-ws";
    const sshUri = `ssh://alice@devbox${remoteWs}`;

    // Default allowRemote: false blocks remote/connect and direct ssh:// workspace access (all OSes)
    const srvDisabled = createOpenZCodeServer({
      host: "127.0.0.1",
      port: 0,
      workspace: localWs,
      staticDir: null,
      ptyModule: null,
      sshBin: mockSsh,
    });
    try {
      const info = await srvDisabled.start();
      const listDisabled = await postJson(`${info.url}/api/rpc`, { method: "remote/list" });
      assert.equal(listDisabled.status, 200);
      assert.deepEqual(listDisabled.json.result, { enabled: false, workspaces: [] });

      const connDisabled = await postJson(`${info.url}/api/rpc`, {
        method: "remote/connect",
        params: { uri: posixRemoteUri, remoteCli: mockCli },
      });
      assert.equal(connDisabled.status, 403);
      assert.equal(connDisabled.json.error.code, "REMOTE_DISABLED");
      assert.equal(connDisabled.json.error.rpcCode, -32003);

      const directDisabled = await postJson(`${info.url}/api/rpc`, {
        workspace: posixRemoteUri,
        method: PLATFORM_METHODS.FS_LIST,
      });
      assert.equal(directDisabled.status, 403);
      assert.equal(directDisabled.json.error.code, "REMOTE_DISABLED");
    } finally {
      await srvDisabled.stop();
    }

    if (process.platform === "win32") {
      return;
    }

    // allowRemote: true with mock ssh runs full connect -> list -> v2/command -> fs/read -> disconnect lifecycle
    const srvEnabled = createOpenZCodeServer({
      host: "127.0.0.1",
      port: 0,
      workspace: localWs,
      allowRemote: true,
      staticDir: null,
      ptyModule: null,
      sshBin: mockSsh,
    });
    let ws = null;
    try {
      const info = await srvEnabled.start();
      ws = await connectRawWs(info.wsUrl);
      assert.equal(ws.upgraded, true);

      const conn = await ws.rpc("remote/connect", { uri: sshUri, remoteCli: mockCli });
      assert.equal(conn.kind, "ssh");
      assert.equal(conn.workspaceKey, sshUri);
      assert.equal(conn.workspaceIdentity, sshUri);
      assert.equal(conn.workspacePath, remoteWs);
      assert.equal(conn.ready, true);

      const listed = await ws.rpc("remote/list");
      assert.equal(listed.enabled, true);
      assert.equal(listed.workspaces.length, 1);
      assert.equal(listed.workspaces[0].workspaceKey, sshUri);
      assert.equal(listed.workspaces[0].ready, true);

      const ack = await ws.rpc(
        "v2/command",
        {
          protocolVersion: "2.0",
          commandId: "cmd_remote_srv_1",
          clientId: "ws-remote-client",
          sessionId: "s1",
          type: "sendText",
          payload: { text: "hi" },
        },
        { workspaceKey: sshUri }
      );
      assert.equal(ack.status, "accepted");

      const readRes = await ws.rpc(
        PLATFORM_METHODS.FS_READ,
        { path: "hello-remote.txt" },
        { workspaceKey: sshUri }
      );
      assert.equal(readRes.content, "remote content ok\n");

      const disconn = await ws.rpc("remote/disconnect", { workspaceKey: sshUri });
      assert.deepEqual(disconn, { ok: true, disconnected: true, workspaceKey: sshUri });
      assert.equal(srvEnabled.pool.has(sshUri), false);

      const listedAfter = await ws.rpc("remote/list");
      assert.equal(listedAfter.workspaces.length, 0);

      // Cannot disconnect local workspace via remote/disconnect
      await assert.rejects(
        ws.rpc("remote/disconnect", { workspaceKey: localWs }),
        (err) => err.code === -32602
      );
    } finally {
      if (ws) ws.socket.destroy();
      await srvEnabled.stop();
    }
  } finally {
    cleanupDir(root);
  }
});

test("websocket: native globalThis.WebSocket passes RFC 6455 Sec-WebSocket-Accept handshake", async () => {
  if (typeof globalThis.WebSocket !== "function") return;
  const root = makeTempDir();
  const server = createOpenZCodeServer({
    host: "127.0.0.1",
    port: 0,
    workspace: root,
    staticDir: null,
    ptyModule: null,
  });
  try {
    const info = await server.start();
    const result = await new Promise((resolve, reject) => {
      const ws = new globalThis.WebSocket(info.wsUrl);
      const timer = setTimeout(() => {
        ws.close();
        reject(new Error("Native WebSocket timed out"));
      }, 3000);
      ws.addEventListener("open", () => {
        ws.send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: PLATFORM_METHODS.APP_STATE }));
      });
      ws.addEventListener("message", (ev) => {
        clearTimeout(timer);
        const msg = JSON.parse(String(ev.data));
        ws.close();
        resolve(msg);
      });
      ws.addEventListener("error", (err) => {
        clearTimeout(timer);
        reject(err instanceof Error ? err : new Error("Native WebSocket handshake error"));
      });
    });
    assert.equal(result.id, 1);
    assert.equal(result.result.mode, "web");
  } finally {
    await server.stop();
    cleanupDir(root);
  }
});

// ---------------------------------------------------------------------------
// 8. Phase 4 Wave 2: routing hygiene, channels RPC, remote terminal events,
//    conflated topics, and CLI --open/--no-open/--allowed-workspaces/--allow-remote
// ---------------------------------------------------------------------------

test("routing hygiene: LOCAL_PLATFORM_METHOD_SET excludes engine/remote/channels/app-control methods", async () => {
  const root = fs.realpathSync(makeTempDir());
  const configDir = path.join(root, "config");
  fs.mkdirSync(configDir, { recursive: true });

  const nonLocalMethods = [
    ENGINE_EXTENSION_METHODS.CHECKPOINT_LIST,
    ENGINE_EXTENSION_METHODS.CHECKPOINT_REWOUND,
    ENGINE_EXTENSION_METHODS.SANDBOX_STATUS,
    REMOTE_CONTROL_METHODS.REMOTE_LIST,
    REMOTE_CONTROL_METHODS.REMOTE_CONNECT,
    REMOTE_CONTROL_METHODS.REMOTE_DISCONNECT,
    CHANNELS_CONTROL_METHODS.CHANNELS_STATUS,
    CHANNELS_CONTROL_METHODS.CHANNELS_PAIR,
    APP_CONTROL_METHODS.APP_CHECK_UPDATE,
  ];
  for (const method of nonLocalMethods) {
    assert.equal(LOCAL_PLATFORM_METHOD_SET.has(method), false, `${method} must not be in LOCAL_PLATFORM_METHOD_SET`);
  }
  assert.equal(LOCAL_PLATFORM_METHOD_SET.has(LOCAL_PLATFORM_METHODS.TERMINAL_LIST), true);

  const engineCalls = [];
  let acquireCount = 0;
  const mockPool = {
    async acquire() {
      acquireCount += 1;
      return {
        handle: {
          isReady: true,
          onNotification: () => () => {},
          onStatus: () => () => {},
          async request(method, params) {
            engineCalls.push({ method, params });
            if (method === ENGINE_EXTENSION_METHODS.CHECKPOINT_LIST) {
              return { checkpoints: [{ id: "ckpt_1" }] };
            }
            if (method === ENGINE_EXTENSION_METHODS.SANDBOX_STATUS) {
              return { enabled: true, backend: "mock" };
            }
            return { ok: true };
          },
          async subscribe() {
            return { ok: true, subscriptionId: "sub_1" };
          },
          async unsubscribe() {
            return { ok: true, removed: 1 };
          },
          async snapshot() {
            return { type: "snapshot", snapshot: {} };
          },
        },
        release() {},
      };
    },
    get() {
      return null;
    },
    async closeWorkspace() {},
    async shutdownAll() {},
  };

  const server = createOpenZCodeServer({
    host: "127.0.0.1",
    port: 0,
    workspace: root,
    configDir,
    pool: mockPool,
    staticDir: null,
    ptyModule: null,
  });

  try {
    const info = await server.start();

    // Server-level control methods and app/checkUpdate must never spawn/acquire the engine or hit platformService.
    const updateRes = await postJson(`${info.url}/api/rpc`, {
      method: APP_CONTROL_METHODS.APP_CHECK_UPDATE,
    });
    assert.equal(updateRes.json.ok, false);
    assert.equal(updateRes.json.error.code, "METHOD_NOT_FOUND");
    assert.equal(updateRes.json.error.rpcCode, -32601);

    const remoteRes = await postJson(`${info.url}/api/rpc`, {
      method: REMOTE_CONTROL_METHODS.REMOTE_LIST,
    });
    assert.equal(remoteRes.status, 200);
    assert.equal(remoteRes.json.ok, true);
    assert.equal(remoteRes.json.result.enabled, false);

    const chStatusRes = await postJson(`${info.url}/api/rpc`, {
      method: CHANNELS_CONTROL_METHODS.CHANNELS_STATUS,
    });
    assert.equal(chStatusRes.status, 200);
    assert.equal(chStatusRes.json.ok, true);
    assert.equal(acquireCount, 0, "control methods must not acquire engine");

    // terminal/list routes to local platformService without acquiring engine.
    const termListRes = await postJson(`${info.url}/api/rpc`, {
      method: LOCAL_PLATFORM_METHODS.TERMINAL_LIST,
    });
    assert.equal(termListRes.status, 200);
    assert.equal(termListRes.json.ok, true);
    assert.deepEqual(termListRes.json.result, { terminals: [] });
    assert.equal(acquireCount, 0, "terminal/list must stay on local platformService");

    // Engine extension methods route to engine, NOT local platformService.
    const ckptRes = await postJson(`${info.url}/api/rpc`, {
      method: ENGINE_EXTENSION_METHODS.CHECKPOINT_LIST,
      params: { sessionId: "s1" },
    });
    assert.equal(ckptRes.status, 200);
    assert.deepEqual(ckptRes.json.result, { checkpoints: [{ id: "ckpt_1" }] });

    const sandboxRes = await postJson(`${info.url}/api/rpc`, {
      method: ENGINE_EXTENSION_METHODS.SANDBOX_STATUS,
    });
    assert.equal(sandboxRes.status, 200);
    assert.deepEqual(sandboxRes.json.result, { enabled: true, backend: "mock" });
    assert.deepEqual(
      engineCalls.map((c) => c.method),
      [ENGINE_EXTENSION_METHODS.CHECKPOINT_LIST, ENGINE_EXTENSION_METHODS.SANDBOX_STATUS]
    );
  } finally {
    await server.stop();
    cleanupDir(root);
  }
});

test("channels RPC: sanitized channels/status, channels/pair TTL/validation, shared persistence, and auth enforcement", async () => {
  const root = fs.realpathSync(makeTempDir());
  const ws = path.join(root, "ws");
  const configDir = path.join(root, "cfg");
  fs.mkdirSync(ws, { recursive: true });
  fs.mkdirSync(configDir, { recursive: true });

  const sharedStore = new ChannelAuthStore({ configDir });
  sharedStore.bind({ channel: "telegram", userId: "u1", chatId: "c1", pairedAt: 1700000000000 });
  sharedStore.setActiveSession("telegram", "c1", "sess_ch_1");

  const prevConfigEnv = process.env.OPENZCODE_CONFIG_DIR;
  process.env.OPENZCODE_CONFIG_DIR = configDir;

  const server = createOpenZCodeServer({
    host: "127.0.0.1",
    port: 0,
    workspace: ws,
    token: "ch-secret",
    staticDir: null,
    ptyModule: null,
  });

  try {
    const info = await server.start();
    const authHeaders = { Authorization: "Bearer ch-secret" };

    // Token protection applies to channels/* RPCs
    const unauthStatus = await postJson(`${info.url}/api/rpc`, {
      method: CHANNELS_CONTROL_METHODS.CHANNELS_STATUS,
    });
    assert.equal(unauthStatus.status, 401);

    const status1 = await postJson(
      `${info.url}/api/rpc`,
      { method: CHANNELS_CONTROL_METHODS.CHANNELS_STATUS },
      authHeaders
    );
    assert.equal(status1.status, 200);
    assert.equal(status1.json.ok, true);
    assert.equal(status1.json.result.bindingCount, 1);
    assert.equal(status1.json.result.activePairingCount, 0);
    assert.equal(status1.json.result.bindings[0].channel, "telegram");
    assert.equal(status1.json.result.bindings[0].sessionId, "sess_ch_1");

    // Generate pairing code with custom TTL and channel
    const before = Date.now();
    const pairRes = await postJson(
      `${info.url}/api/rpc`,
      {
        method: CHANNELS_CONTROL_METHODS.CHANNELS_PAIR,
        params: { channel: "feishu", ttlMs: 120_000, maxAttempts: 4, length: 10 },
      },
      authHeaders
    );
    assert.equal(pairRes.status, 200);
    assert.equal(pairRes.json.ok, true);
    const { code, expiresAt, ttlMs, maxAttempts, channel } = pairRes.json.result;
    assert.equal(typeof code, "string");
    assert.equal(code.length, 10);
    assert.equal(ttlMs, 120_000);
    assert.equal(maxAttempts, 4);
    assert.equal(channel, "feishu");
    assert.ok(expiresAt >= before + 119_000);

    // Invalid pairing params fail with -32602
    const badPair = await postJson(
      `${info.url}/api/rpc`,
      {
        method: CHANNELS_CONTROL_METHODS.CHANNELS_PAIR,
        params: { ttlMs: -5 },
      },
      authHeaders
    );
    assert.equal(badPair.status, 400);
    assert.equal(badPair.json.error.rpcCode, -32602);

    // Subsequent external binding written to <configDir>/channels-bindings.json is picked up,
    // while activePairingCount increments and neither plaintext code nor digest is leaked.
    sharedStore.bind({ channel: "feishu", userId: "u2", chatId: "c2", pairedAt: 1700000001000 });
    const status2 = await postJson(
      `${info.url}/api/rpc`,
      { method: CHANNELS_CONTROL_METHODS.CHANNELS_STATUS },
      authHeaders
    );
    assert.equal(status2.status, 200);
    assert.equal(status2.json.result.bindingCount, 2);
    assert.equal(status2.json.result.activePairingCount, 1);
    const serialized = JSON.stringify(status2.json.result);
    const codeDigestHex = crypto.createHash("sha256").update(code, "utf8").digest("hex");
    assert.equal(serialized.includes(code), false, "channels/status must never leak pairing code");
    assert.equal(serialized.includes(codeDigestHex), false, "channels/status must never leak pairing digest");
    assert.equal(serialized.includes("digest"), false, "channels/status must never expose digest field");
  } finally {
    if (prevConfigEnv === undefined) delete process.env.OPENZCODE_CONFIG_DIR;
    else process.env.OPENZCODE_CONFIG_DIR = prevConfigEnv;
    await server.stop();
    cleanupDir(root);
  }
});

test("remote terminal events: terminal/data and terminal/exit broadcast with workspaceIdentity and clean up on disconnect", async () => {
  if (process.platform === "win32") {
    return;
  }
  const root = fs.realpathSync(makeTempDir());
  const localWs = path.join(root, "local-ws");
  const remoteWs = path.join(root, "remote-ws");
  fs.mkdirSync(localWs, { recursive: true });
  fs.mkdirSync(remoteWs, { recursive: true });

  const mockCli = path.join(root, "mock-openzcode");
  fs.writeFileSync(
    mockCli,
    `#!/usr/bin/env node
"use strict";
function send(obj) { process.stdout.write(JSON.stringify(obj) + "\\n"); }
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
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2.0", workspaceKey: msg.params.workspaceKey } });
    } else {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Unknown: " + msg.method } });
    }
  }
});
`,
    { mode: 0o755 }
  );

  const mockSsh = path.join(root, "mock-ssh");
  fs.writeFileSync(
    mockSsh,
    `#!/usr/bin/env node
"use strict";
const { spawn } = require("node:child_process");
const args = process.argv.slice(2);
const ddIdx = args.indexOf("--");
const remoteCmd = args[ddIdx + 2];
const child = spawn("/bin/sh", ["-c", remoteCmd], { stdio: "inherit" });
process.on("SIGTERM", () => { try { child.kill("SIGTERM"); } catch {} });
process.on("SIGHUP", () => { try { child.kill("SIGHUP"); } catch {} });
child.on("exit", (code, signal) => {
  if (signal) process.kill(process.pid, signal);
  process.exit(code === null ? 1 : code);
});
`,
    { mode: 0o755 }
  );

  const sshUri = `ssh://alice@devbox${remoteWs}`;
  const server = createOpenZCodeServer({
    host: "127.0.0.1",
    port: 0,
    workspace: localWs,
    allowRemote: true,
    staticDir: null,
    ptyModule: null,
    sshBin: mockSsh,
  });

  let wsRemote = null;
  let wsLocalOnly = null;
  try {
    const info = await server.start();
    wsRemote = await connectRawWs(info.wsUrl);
    wsLocalOnly = await connectRawWs(info.wsUrl);

    const conn = await wsRemote.rpc(REMOTE_CONTROL_METHODS.REMOTE_CONNECT, {
      uri: sshUri,
      remoteCli: mockCli,
    });
    assert.equal(conn.workspaceIdentity, sshUri);

    const term = await wsRemote.rpc(
      LOCAL_PLATFORM_METHODS.TERMINAL_CREATE,
      { cwd: ".", shell: "/bin/sh" },
      { workspaceKey: sshUri }
    );
    assert.equal(term.mode, "remote-pipe");

    const marker = "REMOTE_TERM_WS_OK";
    await wsRemote.rpc(
      LOCAL_PLATFORM_METHODS.TERMINAL_WRITE,
      { terminalId: term.terminalId, data: `echo ${marker}\n` },
      { workspaceKey: sshUri }
    );

    const dataEvent = await waitFor(
      () => {
        const matches = wsRemote.notifications.filter(
          (n) =>
            n.method === LOCAL_PLATFORM_METHODS.TERMINAL_DATA &&
            n.params.terminalId === term.terminalId
        );
        const combined = matches.map((m) => m.params.data).join("");
        return combined.includes(marker) ? matches[0] : null;
      },
      { timeoutMs: 4000, message: "Expected remote terminal/data notification over WS" }
    );
    assert.equal(dataEvent.params.workspaceIdentity, sshUri);
    assert.equal(dataEvent.params.workspaceKey, sshUri);

    // Local-only client must not receive remote workspace terminal events.
    assert.equal(
      wsLocalOnly.notifications.some(
        (n) =>
          n.method === LOCAL_PLATFORM_METHODS.TERMINAL_DATA &&
          n.params.terminalId === term.terminalId
      ),
      false
    );

    await wsRemote.rpc(
      LOCAL_PLATFORM_METHODS.TERMINAL_KILL,
      { terminalId: term.terminalId },
      { workspaceKey: sshUri }
    );
    const exitEvent = await waitFor(
      () =>
        wsRemote.notifications.find(
          (n) =>
            n.method === LOCAL_PLATFORM_METHODS.TERMINAL_EXIT &&
            n.params.terminalId === term.terminalId
        ),
      { timeoutMs: 4000, message: "Expected remote terminal/exit notification over WS" }
    );
    assert.equal(exitEvent.params.workspaceIdentity, sshUri);
    assert.equal(exitEvent.params.workspaceKey, sshUri);

    // Creating a second terminal and disconnecting must tear it down and stop emitting events.
    const term2 = await wsRemote.rpc(
      LOCAL_PLATFORM_METHODS.TERMINAL_CREATE,
      { cwd: ".", shell: "/bin/sh" },
      { workspaceKey: sshUri }
    );
    const disconn = await wsRemote.rpc(REMOTE_CONTROL_METHODS.REMOTE_DISCONNECT, {
      workspaceKey: sshUri,
    });
    assert.deepEqual(disconn, { ok: true, disconnected: true, workspaceKey: sshUri });
    await delay(100);
    assert.equal(
      wsRemote.notifications.some(
        (n) =>
          n.method === LOCAL_PLATFORM_METHODS.TERMINAL_EXIT &&
          n.params.terminalId === term2.terminalId
      ),
      false,
      "listeners must be detached before disconnect teardown"
    );
  } finally {
    if (wsRemote) wsRemote.socket.destroy();
    if (wsLocalOnly) wsLocalOnly.socket.destroy();
    await server.stop();
    cleanupDir(root);
  }
});

test("conflated topics: sessions-index and workspace-config snapshot/subscribe/broadcast and cross-workspace isolation", async () => {
  const root = fs.realpathSync(makeTempDir());
  const ws1 = path.join(root, "ws1");
  const ws2 = path.join(root, "ws2");
  const configDir = path.join(root, "config");
  fs.mkdirSync(ws1, { recursive: true });
  fs.mkdirSync(ws2, { recursive: true });
  fs.mkdirSync(configDir, { recursive: true });

  const server = createOpenZCodeServer({
    host: "127.0.0.1",
    port: 0,
    workspace: ws1,
    allowedWorkspaces: [ws1, ws2],
    cliPath: REPO_CLI_ENTRY,
    execPath: process.execPath,
    useElectronAsNode: false,
    keepWarmMs: 500,
    ptyModule: null,
    env: {
      OPENZCODE_CONFIG_DIR: configDir,
      OPENZCODE_AUTOMATION_TICK_MS: "600000",
    },
  });

  let wsClient1 = null;
  let wsClient2 = null;
  try {
    const info = await server.start();
    wsClient1 = await connectRawWs(`${info.wsUrl}?workspace=${encodeURIComponent(ws1)}`);
    wsClient2 = await connectRawWs(`${info.wsUrl}?workspace=${encodeURIComponent(ws2)}`);

    const idxTopic1 = TOPICS.sessionsIndexTopic(ws1);
    const cfgTopic1 = TOPICS.workspaceConfigTopic(ws1);
    const idxTopic2 = TOPICS.sessionsIndexTopic(ws2);
    const cfgTopic2 = TOPICS.workspaceConfigTopic(ws2);

    // Cross-workspace topic subscription/snapshot must be denied.
    await assert.rejects(
      wsClient1.rpc("v2/subscribe", { topic: idxTopic2 }),
      (err) => err.code === -32003
    );
    await assert.rejects(
      wsClient1.rpc("v2/snapshot", { topic: cfgTopic2 }),
      (err) => err.code === -32003
    );

    // Trailing slash topic input must canonicalize cleanly and still receive pushed frames.
    const subIdx1 = await wsClient1.rpc("v2/subscribe", { topic: `${idxTopic1}/` });
    assert.equal(subIdx1.ok, true);
    assert.equal(subIdx1.topic, idxTopic1);

    const subCfg1 = await wsClient1.rpc("v2/subscribe", { topic: `${cfgTopic1}/` });
    assert.equal(subCfg1.ok, true);
    assert.equal(subCfg1.topic, cfgTopic1);

    const subIdx2 = await wsClient2.rpc("v2/subscribe", { topic: idxTopic2 });
    assert.equal(subIdx2.ok, true);

    await waitFor(
      () =>
        wsClient1.notifications.some((n) => n.method === "v2/projection" && n.params.topic === idxTopic1) &&
        wsClient1.notifications.some((n) => n.method === "v2/projection" && n.params.topic === cfgTopic1),
      { timeoutMs: 4000, message: "Expected initial sessions-index and workspace-config snapshots" }
    );

    const snapIdx = await wsClient1.rpc("v2/snapshot", { topic: `${idxTopic1}/` });
    assert.equal(snapIdx.topic, idxTopic1);
    const snapCfg = await wsClient1.rpc("v2/snapshot", { topic: `${cfgTopic1}/` });
    assert.equal(snapCfg.topic, cfgTopic1);

    // Creating a session on ws1 pushes sessions-index update to wsClient1 and NOT wsClient2.
    const beforeIdxCount = wsClient1.notifications.filter(
      (n) => n.method === "v2/projection" && n.params.topic === idxTopic1
    ).length;
    const createAck = await wsClient1.rpc("v2/command", {
      protocolVersion: "2.0",
      commandId: "cmd_idx_create_1",
      clientId: "idx-test",
      sessionId: "",
      type: "createSession",
      payload: { title: "Indexed Session" },
    });
    assert.equal(createAck.status, "accepted");

    await waitFor(
      () =>
        wsClient1.notifications.filter(
          (n) => n.method === "v2/projection" && n.params.topic === idxTopic1
        ).length > beforeIdxCount,
      { timeoutMs: 4000, message: "Expected updated sessions-index push after createSession" }
    );
    assert.equal(
      wsClient2.notifications.some((n) => n.method === "v2/projection" && n.params.topic === idxTopic1),
      false
    );

    // Push workspace-config frame on ws1 -> delivered to wsClient1 and NOT wsClient2.
    const entryW1 = server.pool.get(ws1);
    assert.ok(entryW1 && entryW1.handle);
    entryW1.handle._emitNotification("v2/projection", {
      type: "snapshot",
      topic: cfgTopic1,
      logEpoch: 1,
      seq: 99,
      revision: 99,
      snapshot: { workspaceKey: ws1, marker: "cfg-updated" },
    });
    await waitFor(
      () =>
        wsClient1.notifications.some(
          (n) =>
            n.method === "v2/projection" &&
            n.params.topic === cfgTopic1 &&
            n.params.snapshot &&
            n.params.snapshot.marker === "cfg-updated"
        ),
      { timeoutMs: 2000, message: "Expected workspace-config push to wsClient1" }
    );
    assert.equal(
      wsClient2.notifications.some((n) => n.method === "v2/projection" && n.params.topic === cfgTopic1),
      false
    );

    const unsub = await wsClient1.rpc("v2/unsubscribe", { topic: `${cfgTopic1}/` });
    assert.equal(unsub.ok, true);
  } finally {
    if (wsClient1) wsClient1.socket.destroy();
    if (wsClient2) wsClient2.socket.destroy();
    await server.stop();
    cleanupDir(root);
  }
});

test("cli flags: --open/--no-open, --allowed-workspaces, --allow-remote, and browser URL validation", async () => {
  const root = fs.realpathSync(makeTempDir());
  const wsA = path.join(root, "wsA");
  const wsB = path.join(root, "wsB");
  const wsC = path.join(root, "wsC");
  fs.mkdirSync(wsA, { recursive: true });
  fs.mkdirSync(wsB, { recursive: true });
  fs.mkdirSync(wsC, { recursive: true });

  try {
    const parsedDefault = parseArgs([]);
    assert.equal(parsedDefault.open, false);
    assert.equal(parsedDefault.allowRemote, false);
    assert.equal(parsedDefault.allowedWorkspaces, undefined);

    const parsedFull = parseArgs([
      "--open",
      "--allow-remote",
      "--allowed-workspaces",
      `${wsA}, ${wsB}`,
    ]);
    assert.equal(parsedFull.open, true);
    assert.equal(parsedFull.allowRemote, true);
    assert.deepEqual(parsedFull.allowedWorkspaces, [wsA, wsB]);

    const parsedNoOpen = parseArgs(["--open", "--no-open", "--allowed-workspaces=*"]);
    assert.equal(parsedNoOpen.open, false);
    assert.equal(parsedNoOpen.allowedWorkspaces, "*");

    assert.throws(() => parseArgs(["--allowed-workspaces", ""]), /cannot be empty/);
    assert.throws(() => parseArgs(["--allowed-workspaces", `${wsA},*`]), /alone/);

    // Help text advertises all new flags.
    const helpLogs = [];
    await startServerFromArgs(["--help"], { log: (m) => helpLogs.push(m), registerSignals: false });
    assert.match(helpLogs[0], /--allowed-workspaces/);
    assert.match(helpLogs[0], /--allow-remote/);
    assert.match(helpLogs[0], /--open/);
    assert.match(helpLogs[0], /--no-open/);

    // Browser command builder uses safe argv across OSes and rejects non-loopback / non-HTTP URLs.
    assert.deepEqual(buildBrowserOpenCommand("http://127.0.0.1:3800/?token=abc", "linux"), {
      cmd: "xdg-open",
      args: ["http://127.0.0.1:3800/?token=abc"],
    });
    assert.deepEqual(buildBrowserOpenCommand("http://localhost:3800/", "darwin"), {
      cmd: "open",
      args: ["http://localhost:3800/"],
    });
    assert.deepEqual(buildBrowserOpenCommand("https://[::1]:3800/", "win32"), {
      cmd: "rundll32.exe",
      args: ["url.dll,FileProtocolHandler", "https://[::1]:3800/"],
    });
    assert.throws(() => buildBrowserOpenCommand("file:///etc/passwd", "linux"), /protocol/);
    assert.throws(() => buildBrowserOpenCommand("javascript:alert(1)", "linux"), /protocol/);
    assert.throws(() => buildBrowserOpenCommand("http://evil.example:3800/", "linux"), /loopback/);
    assert.throws(() => buildBrowserOpenCommand("http://127.0.0.1:3800/\n--evil", "linux"), /invalid URL/);

    const calls = [];
    await openBrowser("http://127.0.0.1:3800/", {
      platform: "linux",
      execFileImpl(cmd, args, opts, cb) {
        calls.push({ cmd, args, opts });
        cb(null);
      },
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].cmd, "xdg-open");
    assert.equal(calls[0].opts.shell, false);

    // Non-TTY / CI / --no-open never open a browser.
    const openedUrls = [];
    const opener = (url) => {
      openedUrls.push(url);
    };

    const nonTty = await startServerFromArgs(
      ["--workspace", wsA, "--port", "0", "--open", "--allowed-workspaces", `${wsA},${wsB}`, "--allow-remote"],
      { log: () => {}, registerSignals: false, openBrowserImpl: opener, isTTY: false, env: {} }
    );
    try {
      assert.equal(nonTty.browserOpened, false);
      assert.equal(openedUrls.length, 0);

      // Verify --allowed-workspaces and --allow-remote were passed into createOpenZCodeServer.
      const remoteList = await postJson(`${nonTty.info.url}/api/rpc`, { method: REMOTE_CONTROL_METHODS.REMOTE_LIST });
      assert.equal(remoteList.json.result.enabled, true);

      const okB = await postJson(`${nonTty.info.url}/api/rpc`, {
        workspace: wsB,
        method: LOCAL_PLATFORM_METHODS.APP_STATE,
      });
      assert.equal(okB.status, 200);

      const denyC = await postJson(`${nonTty.info.url}/api/rpc`, {
        workspace: wsC,
        method: LOCAL_PLATFORM_METHODS.APP_STATE,
      });
      assert.equal(denyC.status, 403);
    } finally {
      await nonTty.stop();
    }

    const ciRun = await startServerFromArgs(["--workspace", wsA, "--port", "0", "--open"], {
      log: () => {},
      registerSignals: false,
      openBrowserImpl: opener,
      isTTY: true,
      env: { CI: "true" },
    });
    try {
      assert.equal(ciRun.browserOpened, false);
      assert.equal(openedUrls.length, 0);
    } finally {
      await ciRun.stop();
    }

    const noOpenRun = await startServerFromArgs(["--workspace", wsA, "--port", "0", "--open", "--no-open"], {
      log: () => {},
      registerSignals: false,
      openBrowserImpl: opener,
      isTTY: true,
      env: {},
    });
    try {
      assert.equal(noOpenRun.browserOpened, false);
      assert.equal(openedUrls.length, 0);
    } finally {
      await noOpenRun.stop();
    }

    const ttyOpen = await startServerFromArgs(["--workspace", wsA, "--port", "0", "--open"], {
      log: () => {},
      registerSignals: false,
      openBrowserImpl: opener,
      isTTY: true,
      env: {},
    });
    try {
      assert.equal(ttyOpen.browserOpened, true);
      assert.deepEqual(openedUrls, [ttyOpen.accessUrl]);
    } finally {
      await ttyOpen.stop();
    }
  } finally {
    cleanupDir(root);
  }
});
