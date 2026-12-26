import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const shared = require("../../shared");
const host = require("../src/index.js");

const { TOPICS, PLATFORM_METHODS, workspaceKey: computeWorkspaceKey } = shared;
const {
  parseWorkspaceScope,
  formatWorkspaceScope,
  quotePosixArg,
  buildRemoteSpawnSpec,
  RemoteRuntimeHandle,
  RemoteTerminalManager,
  WorkspaceProcessPool,
  RuntimeHandle,
  createRemotePlatformService,
  DEFAULT_FORWARDED_NOTIFICATIONS,
} = host;

function makeTempDir(prefix = "openzcode-remote-test-") {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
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

function writeExecutable(filePath, content) {
  fs.writeFileSync(filePath, content, { encoding: "utf8", mode: 0o755 });
  return filePath;
}

function writeMockOpenzcodeCli(dir) {
  const statsFile = path.join(dir, "remote-cli-stats.json");
  const cliPath = path.join(dir, "mock-openzcode");
  writeExecutable(
    cliPath,
    `#!/usr/bin/env node
"use strict";
const fs = require("node:fs");
const statsFile = ${JSON.stringify(statsFile)};

function bump(kind, data) {
  let stats = { spawns: 0, initializes: 0, commands: [], inits: [] };
  try { stats = JSON.parse(fs.readFileSync(statsFile, "utf8")); } catch {}
  if (kind === "spawn") stats.spawns += 1;
  else if (kind === "init") { stats.initializes += 1; stats.inits.push(data); }
  else if (kind === "command") stats.commands.push(data);
  fs.writeFileSync(statsFile, JSON.stringify(stats));
}

bump("spawn");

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

function handle(msg) {
  const { id, method, params } = msg;
  if (method === "initialize") {
    bump("init", {
      cwd: process.cwd(),
      envWorkspace: process.env.OPENZCODE_WORKSPACE || null,
      workspaceKey: params && params.workspaceKey,
      workspace: params && params.workspace,
    });
    send({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: "2.0",
        version: "0.6.0-remote-mock",
        pid: process.pid,
        cwd: process.cwd(),
        envWorkspace: process.env.OPENZCODE_WORKSPACE || null,
        workspaceKey: params && params.workspaceKey,
        workspace: params && params.workspace,
      },
    });
    return;
  }
  if (method === "v2/command") {
    bump("command", params);
    send({
      jsonrpc: "2.0",
      method: "v2/projection",
      params: {
        type: "delta",
        topic: TOPICS_CONV(params && params.sessionId),
        logEpoch: 1,
        fromSeq: 0,
        toSeq: 1,
        revision: 1,
        ops: [{ op: "phase", phase: "running" }],
      },
    });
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
  if (method === "test/emitAll") {
    for (const n of (params && params.notifications) || []) {
      send({ jsonrpc: "2.0", method: n.method, params: n.params });
    }
    send({ jsonrpc: "2.0", id, result: { ok: true } });
    return;
  }
  if (method === "v2/subscribe") {
    send({ jsonrpc: "2.0", id, result: { ok: true, topic: params && params.topic, subscriptionId: "rsub_1" } });
    return;
  }
  if (method === "v2/unsubscribe") {
    send({ jsonrpc: "2.0", id, result: { ok: true, removed: 1 } });
    return;
  }
  if (method === "v2/snapshot") {
    send({ jsonrpc: "2.0", id, result: { topic: params && params.topic, seq: 1, logEpoch: 1, revision: 1 } });
    return;
  }
  if (method === "test/crash") {
    setTimeout(() => process.exit(19), 5);
    return;
  }
  send({ jsonrpc: "2.0", id, error: { code: -32601, message: "Unknown method: " + method } });
}

function TOPICS_CONV(sid) {
  return "conversation:" + (sid || "default");
}
`
  );
  return {
    cliPath,
    statsFile,
    readStats() {
      try {
        return JSON.parse(fs.readFileSync(statsFile, "utf8"));
      } catch {
        return { spawns: 0, initializes: 0, commands: [], inits: [] };
      }
    },
  };
}

function writeMockSshBin(dir, logFile) {
  const binPath = path.join(dir, "mock-ssh");
  writeExecutable(
    binPath,
    `#!/usr/bin/env node
"use strict";
const fs = require("node:fs");
const { spawn } = require("node:child_process");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ bin: "ssh", args }) + "\\n");

const ddIdx = args.indexOf("--");
if (ddIdx === -1 || ddIdx + 2 >= args.length) {
  process.stderr.write("mock-ssh: expected -- <host> <remoteCmd>\\n");
  process.exit(2);
}
const remoteCmd = args[ddIdx + 2];
const child = spawn("/bin/sh", ["-c", remoteCmd], { stdio: "inherit" });
process.on("SIGTERM", () => { try { child.kill("SIGTERM"); } catch {} });
child.on("exit", (code, signal) => {
  if (signal) process.kill(process.pid, signal);
  process.exit(code === null ? 1 : code);
});
`
  );
  return binPath;
}

function writeMockWslBin(dir, logFile) {
  const binPath = path.join(dir, "mock-wsl");
  writeExecutable(
    binPath,
    `#!/usr/bin/env node
"use strict";
const fs = require("node:fs");
const { spawn } = require("node:child_process");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ bin: "wsl", args }) + "\\n");

let cwd = process.cwd();
const cdIdx = args.indexOf("--cd");
if (cdIdx !== -1 && cdIdx + 1 < args.length) cwd = args[cdIdx + 1];
const ddIdx = args.indexOf("--");
if (ddIdx === -1 || ddIdx + 1 >= args.length) {
  process.stderr.write("mock-wsl: expected -- <cmd>\\n");
  process.exit(2);
}
const cmd = args[ddIdx + 1];
const cmdArgs = args.slice(ddIdx + 2);
const child = spawn(cmd, cmdArgs, { cwd, stdio: "inherit" });
process.on("SIGTERM", () => { try { child.kill("SIGTERM"); } catch {} });
child.on("exit", (code, signal) => {
  if (signal) process.kill(process.pid, signal);
  process.exit(code === null ? 1 : code);
});
`
  );
  return binPath;
}

function writeMockDockerBin(dir, logFile) {
  const binPath = path.join(dir, "mock-docker");
  writeExecutable(
    binPath,
    `#!/usr/bin/env node
"use strict";
const fs = require("node:fs");
const { spawn } = require("node:child_process");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ bin: "docker", args }) + "\\n");

if (args[0] !== "exec") {
  process.stderr.write("mock-docker: expected exec\\n");
  process.exit(2);
}
let i = 1;
let cwd = process.cwd();
const env = { ...process.env };
while (i < args.length && args[i].startsWith("-")) {
  if (args[i] === "-i") { i += 1; continue; }
  if (args[i] === "-w") { cwd = args[i + 1]; i += 2; continue; }
  if (args[i] === "-e") {
    const kv = args[i + 1];
    const eq = kv.indexOf("=");
    if (eq > 0) env[kv.slice(0, eq)] = kv.slice(eq + 1);
    i += 2;
    continue;
  }
  i += 1;
}
// skip container name
i += 1;
const cmd = args[i];
const cmdArgs = args.slice(i + 1);
const child = spawn(cmd, cmdArgs, { cwd, env, stdio: "inherit" });
process.on("SIGTERM", () => { try { child.kill("SIGTERM"); } catch {} });
child.on("exit", (code, signal) => {
  if (signal) process.kill(process.pid, signal);
  process.exit(code === null ? 1 : code);
});
`
  );
  return binPath;
}

function readLogLines(logFile) {
  try {
    return fs
      .readFileSync(logFile, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// 1. parseWorkspaceScope, formatWorkspaceScope, anti-injection & identity collision guards
// ---------------------------------------------------------------------------

test("remote-scope: parses local/ssh/wsl/docker scopes with non-colliding workspaceIdentity", () => {
  const local = parseWorkspaceScope("/tmp/demo/../demo/app/");
  assert.equal(local.kind, "local");
  assert.equal(local.workspacePath, "/tmp/demo/app");
  assert.equal(local.workspaceIdentity, "/tmp/demo/app");
  assert.equal(local.remote, null);
  assert.equal(computeWorkspaceKey(local), local.workspaceIdentity);
  assert.equal(formatWorkspaceScope(local), "/tmp/demo/app");

  const localCustom = parseWorkspaceScope({
    kind: "local",
    workspacePath: "/tmp/demo/app",
    workspaceIdentity: "custom-local-id",
  });
  assert.equal(localCustom.workspaceIdentity, "custom-local-id");
  assert.equal(computeWorkspaceKey(localCustom), "custom-local-id");

  const ssh1 = parseWorkspaceScope("ssh://alice@DevBox.Example.com:22/srv/app/");
  const ssh1NoPort = parseWorkspaceScope("ssh://alice@devbox.example.com/srv/app");
  assert.equal(ssh1.kind, "ssh");
  assert.deepEqual(ssh1.remote, { user: "alice", host: "devbox.example.com", port: 22 });
  assert.equal(ssh1.workspacePath, "/srv/app");
  assert.equal(ssh1.workspaceIdentity, "ssh://alice@devbox.example.com/srv/app");
  assert.equal(ssh1.workspaceIdentity, ssh1NoPort.workspaceIdentity);
  assert.equal(computeWorkspaceKey(ssh1), ssh1.workspaceIdentity);
  assert.equal(formatWorkspaceScope(ssh1), "ssh://alice@devbox.example.com/srv/app");

  const ssh2 = parseWorkspaceScope("ssh://bob@devbox.example.com/srv/app");
  const ssh3 = parseWorkspaceScope("ssh://alice@other.example.com/srv/app");
  const sshPort = parseWorkspaceScope("ssh://alice@devbox.example.com:2222/srv/app");
  const sshIpv6 = parseWorkspaceScope("ssh://alice@[::1]:2222/srv/app");
  assert.equal(sshIpv6.remote.host, "::1");
  assert.equal(sshIpv6.workspaceIdentity, "ssh://alice@[::1]:2222/srv/app");

  const wsl1 = parseWorkspaceScope("wsl://Ubuntu-22.04/srv/app");
  const wsl2 = parseWorkspaceScope("wsl://Debian/srv/app");
  const docker1 = parseWorkspaceScope("docker://dev-box-1/srv/app");
  const docker2 = parseWorkspaceScope("docker://dev-box-2/srv/app");

  assert.equal(wsl1.workspaceIdentity, "wsl://Ubuntu-22.04/srv/app");
  assert.equal(docker1.workspaceIdentity, "docker://dev-box-1/srv/app");

  const allIds = new Set([
    local.workspaceIdentity,
    ssh1.workspaceIdentity,
    ssh2.workspaceIdentity,
    ssh3.workspaceIdentity,
    sshPort.workspaceIdentity,
    sshIpv6.workspaceIdentity,
    wsl1.workspaceIdentity,
    wsl2.workspaceIdentity,
    docker1.workspaceIdentity,
    docker2.workspaceIdentity,
  ]);
  assert.equal(allIds.size, 10, "Different hosts/users/ports/distros/containers with same /srv/app must never collide");
  for (const s of [local, ssh1, ssh2, ssh3, sshPort, sshIpv6, wsl1, wsl2, docker1, docker2]) {
    assert.equal(computeWorkspaceKey(s), s.workspaceIdentity);
  }
});

test("remote-scope: blocks option injection, newlines, space injection, '..' traversal, and unknown schemes", () => {
  const rejected = [
    // Option injection
    "ssh://-oProxyCommand=id/srv/app",
    "ssh://user@-oProxyCommand=id/srv/app",
    "ssh://-baduser@host/srv/app",
    "wsl://-e/srv/app",
    "docker://--privileged/srv/app",
    // Space injection in authority
    "ssh://host -oProxyCommand=id/srv/app",
    "ssh://user name@host/srv/app",
    "wsl://Ubuntu -e sh/srv/app",
    "docker://box --env X=1/srv/app",
    // Newline / control char injection
    "ssh://host\nwhoami/srv/app",
    "ssh://host/srv/app\nwhoami",
    "ssh://host/srv/app\r\nid",
    "wsl://Ubuntu/srv/app\0bad",
    "docker://box/srv/app\x1b[31m",
    // Traversal / encoded traversal / missing path
    "ssh://host/srv/../etc/passwd",
    "ssh://host/../../etc/passwd",
    "ssh://host/%2e%2e/etc/passwd",
    "ssh://host/%0aevil/srv",
    "ssh://host",
    "wsl://Ubuntu",
    "docker://box",
    // Bad ports & unknown schemes
    "ssh://host:0/srv/app",
    "ssh://host:99999/srv/app",
    "ssh://host:abc/srv/app",
    "ssh://user@evil@host/srv/app",
    "ssh://host/srv/app?cmd=id",
    "ssh://host/srv/app#frag",
    "ftp://host/srv/app",
    // Object injection
    { kind: "ssh", workspacePath: "/srv/app", remote: { host: "-oProxyCommand=id" } },
    { kind: "ssh", workspacePath: "-oEvil", remote: { host: "example.com" } },
    { kind: "wsl", workspacePath: "/srv/../etc", remote: { distro: "Ubuntu" } },
    { kind: "docker", workspacePath: "/srv/app", remote: { container: "--rm" } },
  ];

  for (const bad of rejected) {
    assert.throws(
      () => parseWorkspaceScope(bad),
      (err) => err && err.code === "INVALID_REMOTE_SCOPE",
      `Expected INVALID_REMOTE_SCOPE for ${JSON.stringify(bad)}`
    );
  }
});

test("remote-scope: rejects local scope spoofing ssh://, wsl://, or docker:// in workspaceIdentity", () => {
  const spoofed = [
    { kind: "local", workspacePath: "/tmp/demo/app", workspaceIdentity: "ssh://alice@devbox/srv/app" },
    { kind: "local", workspacePath: "/tmp/demo/app", workspaceIdentity: "SSH://DEVBOX/srv/app" },
    { kind: "local", workspacePath: "/tmp/demo/app", workspaceIdentity: "  wsl://Ubuntu-22.04/srv/app  " },
    { kind: "local", workspacePath: "/tmp/demo/app", workspaceIdentity: "WsL://Ubuntu/app" },
    { kind: "local", workspacePath: "/tmp/demo/app", workspaceIdentity: "docker://ctr-1/srv/app" },
    { kind: "local", workspacePath: "/tmp/demo/app", workspaceIdentity: "DOCKER://ctr-1/srv/app" },
    { workspacePath: "/tmp/demo/app", workspaceIdentity: "ssh://dev/app" },
    { workspacePath: "/tmp/demo/app", workspaceIdentity: "wsl://Ubuntu/app" },
    { workspacePath: "/tmp/demo/app", workspaceIdentity: "docker://box/app" },
    { kind: "local", workspacePath: "/tmp/demo/app", workspaceIdentity: "ssh://" },
    { kind: "local", workspacePath: "/tmp/demo/app", workspaceIdentity: "wsl://" },
    { kind: "local", workspacePath: "/tmp/demo/app", workspaceIdentity: "docker://" },
  ];

  for (const bad of spoofed) {
    assert.throws(
      () => parseWorkspaceScope(bad),
      (err) => err && err.code === "INVALID_REMOTE_SCOPE" && err.rpcCode === -32602,
      `Expected INVALID_REMOTE_SCOPE (-32602) for ${JSON.stringify(bad)}`
    );
  }
});

test("remote-scope: quotePosixArg and buildRemoteSpawnSpec produce pure argv arrays", () => {
  assert.equal(quotePosixArg("plain"), "'plain'");
  assert.equal(quotePosixArg("o'brien's repo"), "'o'\\''brien'\\''s repo'");
  assert.equal(quotePosixArg("$(id); `whoami`"), "'$(id); `whoami`'");
  assert.throws(() => quotePosixArg("a\0b"), /null bytes/);

  const trickyPath = "/srv/my 'repo' $(id)";
  const sshSpec = buildRemoteSpawnSpec(`ssh://alice@devbox:2222${trickyPath}`, {
    sshBin: "/usr/bin/ssh",
    remoteCli: "/opt/openzcode/bin/openzcode",
  });
  assert.equal(sshSpec.cmd, "/usr/bin/ssh");
  assert.ok(Array.isArray(sshSpec.args));
  assert.deepEqual(sshSpec.args.slice(0, 10), [
    "-T",
    "-o",
    "BatchMode=yes",
    "-o",
    "ConnectTimeout=10",
    "-p",
    "2222",
    "-l",
    "alice",
    "--",
  ]);
  assert.equal(sshSpec.args[10], "devbox");
  assert.ok(sshSpec.args[11].includes(quotePosixArg(trickyPath)));
  assert.ok(sshSpec.args[11].includes(quotePosixArg("/opt/openzcode/bin/openzcode")));

  const wslSpec = buildRemoteSpawnSpec("wsl://Ubuntu-22.04/home/dev/app", {
    wslBin: "wsl.exe",
    remoteCli: "openzcode",
  });
  assert.deepEqual(wslSpec, {
    cmd: "wsl.exe",
    args: ["-d", "Ubuntu-22.04", "--cd", "/home/dev/app", "--", "openzcode", "app-server", "--stdio"],
  });

  const dockerSpec = buildRemoteSpawnSpec("docker://dev-box/workspace", {
    dockerBin: "docker",
    remoteCli: "openzcode",
  });
  assert.deepEqual(dockerSpec, {
    cmd: "docker",
    args: [
      "exec",
      "-i",
      "-w",
      "/workspace",
      "-e",
      "OPENZCODE_WORKSPACE=/workspace",
      "dev-box",
      "openzcode",
      "app-server",
      "--stdio",
    ],
  });

  assert.throws(() => buildRemoteSpawnSpec("/local/path"), /remote scope/i);
  assert.throws(() => buildRemoteSpawnSpec("ssh://host/app", { remoteCli: "-evil" }), /remoteCli/);
});

// ---------------------------------------------------------------------------
// 2. RemoteRuntimeHandle over real executable mock ssh/wsl/docker scripts
// ---------------------------------------------------------------------------

test(
  "RemoteRuntimeHandle: single initialize, v2/command, v2/projection & all notifications, shutdown via mock ssh/wsl/docker",
  { skip: process.platform === "win32" ? "Mock ssh/wsl/docker scripts require POSIX /bin/sh" : false },
  async () => {
  const root = makeTempDir();
  try {
    const ws = path.join(root, "remote workspace '1'");
    fs.mkdirSync(ws, { recursive: true });
    const logFile = path.join(root, "transport.log");
    const mockCli = writeMockOpenzcodeCli(root);
    const mockSsh = writeMockSshBin(root, logFile);
    const mockWsl = writeMockWslBin(root, logFile);
    const mockDocker = writeMockDockerBin(root, logFile);

    const cases = [
      {
        uri: `ssh://alice@dev-box:2222${ws}`,
        opts: { sshBin: mockSsh, remoteCli: mockCli.cliPath },
        expectedBin: "ssh",
      },
      {
        uri: `wsl://Ubuntu-22.04${ws}`,
        opts: { wslBin: mockWsl, remoteCli: mockCli.cliPath },
        expectedBin: "wsl",
      },
      {
        uri: `docker://box-1${ws}`,
        opts: { dockerBin: mockDocker, remoteCli: mockCli.cliPath },
        expectedBin: "docker",
      },
    ];

    let expectedInitCount = 0;
    for (const c of cases) {
      const notifications = [];
      const statuses = [];
      const handle = new RemoteRuntimeHandle({
        scope: c.uri,
        ...c.opts,
        killGraceMs: 200,
        onStatus: (s) => statuses.push(s),
      });
      handle.onNotification((method, params) => notifications.push({ method, params }));

      try {
        const [initA, initB] = await Promise.all([handle.start(), handle.start()]);
        expectedInitCount += 1;
        assert.deepEqual(initA, initB);
        assert.equal(initA.workspaceKey, handle.workspaceKey);
        assert.equal(initA.cwd, ws);
        assert.equal(handle.isReady, true);

        const ack = await handle.sendCommand({
          protocolVersion: "2.0",
          commandId: `cmd_${c.expectedBin}_1`,
          clientId: "remote-test",
          sessionId: "s-rem",
          type: "sendText",
          payload: { text: "ping" },
        });
        assert.equal(ack.status, "accepted");

        await waitFor(
          () => notifications.some((n) => n.method === "v2/projection" && n.params.topic === TOPICS.conversationTopic("s-rem")),
          { message: `Expected v2/projection from ${c.expectedBin}` }
        );

        const allNotifs = DEFAULT_FORWARDED_NOTIFICATIONS.map((method, idx) => ({ method, params: { idx } }));
        await handle.request("test/emitAll", { notifications: allNotifs });
        for (const method of DEFAULT_FORWARDED_NOTIFICATIONS) {
          assert.ok(
            notifications.some((n) => n.method === method),
            `Expected ${method} forwarded for ${c.expectedBin}`
          );
        }
      } finally {
        await handle.shutdown();
      }
      assert.equal(handle.isReady, false);
      assert.ok(statuses.some((s) => s.state === "ready"));
      assert.ok(statuses.some((s) => s.state === "stopped"));
    }

    assert.equal(mockCli.readStats().initializes, expectedInitCount);
    const logs = readLogLines(logFile);
    assert.deepEqual(
      logs.map((l) => l.bin),
      ["ssh", "wsl", "docker"]
    );
  } finally {
    cleanupDir(root);
  }
});

// ---------------------------------------------------------------------------
// 3. WorkspaceProcessPool mixing local + remote scopes with zero collision
// ---------------------------------------------------------------------------

test(
  "WorkspaceProcessPool: routes local to RuntimeHandle and remote to RemoteRuntimeHandle without collision",
  { skip: process.platform === "win32" ? "Mock ssh/wsl/docker scripts require POSIX /bin/sh" : false },
  async () => {
  const root = makeTempDir();
  try {
    const ws = path.join(root, "shared-path");
    fs.mkdirSync(ws, { recursive: true });
    const logFile = path.join(root, "pool-transport.log");
    const mockCli = writeMockOpenzcodeCli(root);
    const mockSsh = writeMockSshBin(root, logFile);
    const mockDocker = writeMockDockerBin(root, logFile);

    const pool = new WorkspaceProcessPool({
      keepWarmMs: 200,
      handleOptions: {
        cliPath: mockCli.cliPath,
        useElectronAsNode: false,
        remoteCli: mockCli.cliPath,
        sshBin: mockSsh,
        dockerBin: mockDocker,
        killGraceMs: 200,
      },
    });

    try {
      const sshUri = `ssh://alice@host-a${ws}`;
      const sshUriAlias = `ssh://alice@HOST-A:22${ws}/`;
      const dockerUri = `docker://ctr-1${ws}`;

      const [localLease, sshLeaseA, sshLeaseB, dockerLease] = await Promise.all([
        pool.acquire(ws),
        pool.acquire(sshUri),
        pool.acquire(sshUriAlias),
        pool.acquire(dockerUri),
      ]);

      assert.ok(localLease.handle instanceof RuntimeHandle);
      assert.equal(localLease.handle instanceof RemoteRuntimeHandle, false);
      assert.ok(sshLeaseA.handle instanceof RemoteRuntimeHandle);
      assert.equal(sshLeaseA.handle, sshLeaseB.handle);
      assert.ok(dockerLease.handle instanceof RemoteRuntimeHandle);
      assert.notEqual(sshLeaseA.workspaceKey, dockerLease.workspaceKey);
      assert.notEqual(localLease.workspaceKey, sshLeaseA.workspaceKey);
      assert.equal(pool.listWorkspaces().length, 3);
      assert.equal(pool.has(sshUriAlias), true);
      assert.equal(pool.get(sshUriAlias).refCount, 2);

      sshLeaseA.release();
      sshLeaseB.release();
      assert.equal(await pool.closeWorkspace(sshUriAlias), true);
      assert.equal(pool.has(sshUri), false);
      assert.equal(pool.has(ws), true);
      assert.equal(pool.has(dockerUri), true);

      localLease.release();
      dockerLease.release();
    } finally {
      await pool.shutdownAll();
    }
    assert.equal(pool.listWorkspaces().length, 0);
  } finally {
    cleanupDir(root);
  }
});

// ---------------------------------------------------------------------------
// 4. Remote platform service: fs/list, fs/read, git/status, git/diff & traversal guards
// ---------------------------------------------------------------------------

test(
  "createRemotePlatformService: fs/list, fs/read, git/status, git/diff, truncation & traversal guards via mock ssh/wsl/docker",
  { skip: process.platform === "win32" ? "Mock ssh/wsl/docker scripts require POSIX /bin/sh" : false },
  async () => {
  const root = makeTempDir();
  try {
    const ws = path.join(root, "repo with 'quote'");
    const outside = path.join(root, "outside");
    fs.mkdirSync(path.join(ws, "src"), { recursive: true });
    fs.mkdirSync(path.join(ws, "node_modules", "pkg"), { recursive: true });
    fs.mkdirSync(outside, { recursive: true });

    fs.writeFileSync(path.join(ws, "README.md"), "hello remote world\n");
    fs.writeFileSync(path.join(ws, "src", "big.txt"), "A".repeat(2000));
    fs.writeFileSync(path.join(ws, "src", "bin.dat"), Buffer.from([0x61, 0x00, 0x62]));
    fs.writeFileSync(path.join(ws, ".hidden"), "secret-dot");
    fs.writeFileSync(path.join(ws, "node_modules", "pkg", "index.js"), "ignored");
    fs.writeFileSync(path.join(outside, "secret.txt"), "TOP_SECRET");
    fs.symlinkSync(path.join(outside, "secret.txt"), path.join(ws, "escape-link.txt"));

    execFileSync("git", ["init", "-b", "main"], { cwd: ws });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: ws });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: ws });
    execFileSync("git", ["add", "README.md"], { cwd: ws });
    execFileSync("git", ["commit", "-m", "init"], { cwd: ws });
    fs.writeFileSync(path.join(ws, "README.md"), "hello remote world\nmodified line\n");
    fs.writeFileSync(path.join(ws, "untracked.txt"), "new\n");

    const logFile = path.join(root, "platform-transport.log");
    const mockSsh = writeMockSshBin(root, logFile);
    const mockWsl = writeMockWslBin(root, logFile);
    const mockDocker = writeMockDockerBin(root, logFile);

    const services = [
      createRemotePlatformService({ scope: `ssh://alice@dev${ws}`, sshBin: mockSsh }),
      createRemotePlatformService({ scope: `wsl://Ubuntu-22.04${ws}`, wslBin: mockWsl }),
      createRemotePlatformService({ scope: `docker://ctr-1${ws}`, dockerBin: mockDocker }),
    ];

    for (const svc of services) {
      const listed = await svc.fsList({ depth: 3 });
      assert.equal(listed.path, ".");
      assert.ok(listed.entries.some((e) => e.path === "README.md" && e.type === "file"));
      assert.ok(listed.entries.some((e) => e.path === "src/big.txt"));
      assert.equal(listed.entries.some((e) => e.path.startsWith("node_modules")), false);
      assert.equal(listed.entries.some((e) => e.path === ".hidden"), false);
      assert.equal(listed.entries.some((e) => e.path === "escape-link.txt"), false);

      const readOk = await svc.fsRead({ path: "README.md", workspacePath: outside });
      assert.equal(readOk.isBinary, false);
      assert.equal(readOk.truncated, false);
      assert.equal(readOk.content, "hello remote world\nmodified line\n");

      const readTrunc = await svc.fsRead({ path: "src/big.txt", maxBytes: 128 });
      assert.equal(readTrunc.truncated, true);
      assert.equal(readTrunc.size, 2000);
      assert.equal(readTrunc.content.length, 128);

      const readBin = await svc.fsRead({ path: "src/bin.dat" });
      assert.equal(readBin.isBinary, true);
      assert.equal(readBin.content, "");

      const status = await svc.gitStatus();
      assert.equal(status.isRepo, true);
      assert.equal(status.branch, "main");
      assert.ok(status.files.some((f) => f.path === "README.md" && f.workingTree === "M"));
      assert.ok(status.files.some((f) => f.path === "untracked.txt" && f.untracked === true));

      const diff = await svc.gitDiff({ path: "README.md" });
      assert.equal(diff.isRepo, true);
      assert.ok(diff.diff.includes("+modified line"));

      const diffTrunc = await svc.gitDiff({ path: "README.md", maxBytes: 40 });
      assert.equal(diffTrunc.truncated, true);
      assert.ok(Buffer.byteLength(diffTrunc.diff, "utf8") <= 40);

      // Traversal & symlink escape guards
      await assert.rejects(() => svc.fsRead({ path: "../outside/secret.txt" }), (e) => e.code === "PATH_OUTSIDE_WORKSPACE");
      await assert.rejects(() => svc.fsList({ path: "../outside" }), (e) => e.code === "PATH_OUTSIDE_WORKSPACE");
      await assert.rejects(() => svc.gitDiff({ path: "../outside/secret.txt" }), (e) => e.code === "PATH_OUTSIDE_WORKSPACE");
      await assert.rejects(() => svc.fsRead({ path: "escape-link.txt" }), (e) => e.code === "PATH_OUTSIDE_WORKSPACE");
      await assert.rejects(() => svc.call(PLATFORM_METHODS.WORKSPACE_PICK), (e) => e.code === "NOT_SUPPORTED");
      await assert.rejects(() => svc.call(PLATFORM_METHODS.TERMINAL_DATA), (e) => e.code === "NOT_IMPLEMENTED");
    }

    // Also verify non-git remote directory degrades gracefully
    const nonGit = path.join(root, "plain-dir");
    fs.mkdirSync(nonGit, { recursive: true });
    const nonGitSvc = createRemotePlatformService({
      scope: `docker://ctr-1${nonGit}`,
      dockerBin: mockDocker,
    });
    assert.deepEqual(await nonGitSvc.gitStatus(), {
      isRepo: false,
      branch: null,
      ahead: 0,
      behind: 0,
      files: [],
    });
    assert.deepEqual(await nonGitSvc.gitDiff(), {
      isRepo: false,
      staged: false,
      path: null,
      diff: "",
      truncated: false,
    });

    // Verify fsList maxEntries truncation on real mock transport
    const sshSvc = createRemotePlatformService({ scope: `ssh://alice@dev${ws}`, sshBin: mockSsh });
    const truncList = await sshSvc.fsList({ depth: 3, maxEntries: 2 });
    assert.equal(truncList.entries.length, 2);
    assert.equal(truncList.truncated, true);
  } finally {
    cleanupDir(root);
  }
});

test(
  "RemoteRuntimeHandle: reconnects with exponential backoff on unexpected exit",
  { skip: process.platform === "win32" ? "Mock ssh/wsl/docker scripts require POSIX /bin/sh" : false },
  async () => {
  const root = makeTempDir();
  try {
    const ws = path.join(root, "ws-reconnect");
    fs.mkdirSync(ws, { recursive: true });
    const logFile = path.join(root, "reconnect.log");
    const mockCli = writeMockOpenzcodeCli(root);
    const mockSsh = writeMockSshBin(root, logFile);
    const statuses = [];
    const reconnects = [];

    const handle = new RemoteRuntimeHandle({
      scope: `ssh://alice@devbox${ws}`,
      sshBin: mockSsh,
      remoteCli: mockCli.cliPath,
      restartBaseDelayMs: 30,
      restartMaxDelayMs: 90,
      maxRestartAttempts: 1,
      healthyResetMs: 5000,
      killGraceMs: 200,
      onStatus: (s) => statuses.push(s),
    });
    handle.onReconnect((info) => reconnects.push(info));

    try {
      await handle.start();
      const firstPid = handle.pid;
      handle.rpc.notify("test/crash", {});

      await waitFor(() => reconnects.length === 1 && handle.isReady, {
        timeoutMs: 3000,
        message: "Expected RemoteRuntimeHandle to reconnect",
      });
      assert.notEqual(handle.pid, firstPid);
      assert.equal(statuses.filter((s) => s.state === "restarting")[0].delay, 30);

      handle.rpc.notify("test/crash", {});
      await waitFor(() => statuses.some((s) => s.state === "restart_exhausted"), {
        timeoutMs: 3000,
        message: "Expected restart_exhausted after maxRestartAttempts=1",
      });
    } finally {
      await handle.shutdown();
    }
    assert.equal(mockCli.readStats().initializes, 2);
  } finally {
    cleanupDir(root);
  }
});

test("createRemotePlatformService: supports injectable execFileImpl (promise and callback styles)", async () => {
  const calls = [];
  const svcPromise = createRemotePlatformService({
    scope: "ssh://alice@dev/srv/proj",
    execFileImpl: async (cmd, args, opts) => {
      calls.push({ cmd, args, opts });
      return { stdout: "## main...origin/main [ahead 2, behind 1]\n M src/a.js\n", stderr: "" };
    },
  });
  const st = await svcPromise.gitStatus();
  assert.deepEqual(st, {
    isRepo: true,
    branch: "main",
    ahead: 2,
    behind: 1,
    files: [{ path: "src/a.js", status: " M", index: " ", workingTree: "M", untracked: false }],
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].cmd, "ssh");
  assert.equal(calls[0].opts.shell, false);

  const svcCb = createRemotePlatformService({
    scope: "docker://dev-ctr/srv/proj",
    execFileImpl: (cmd, args, opts, cb) => {
      calls.push({ cmd, args, opts });
      cb(null, Buffer.from("OPENZCODE_META:5\nhello", "utf8"), "");
    },
  });
  const file = await svcCb.fsRead({ path: "a.txt" });
  assert.deepEqual(file, {
    path: "a.txt",
    content: "hello",
    size: 5,
    truncated: false,
    isBinary: false,
  });
  assert.equal(calls[1].cmd, "docker");
  assert.equal(calls[1].opts.shell, false);
});

// ---------------------------------------------------------------------------
// 5. Remote fs/list -print0 extreme filenames (newlines, quotes, spaces, Unicode)
// ---------------------------------------------------------------------------

test(
  "createRemotePlatformService: fs/list uses -print0 and preserves newline/quote/space/unicode filenames without boundary corruption",
  { skip: process.platform === "win32" ? "Mock ssh/wsl/docker scripts require POSIX /bin/sh" : false },
  async () => {
    const root = makeTempDir();
    try {
      const ws = path.join(root, "ws-print0");
      const wsTrailingNl = `${ws}\n`;
      fs.mkdirSync(ws, { recursive: true });
      fs.mkdirSync(wsTrailingNl, { recursive: true });

      const nlFile = "line1\nline2.txt";
      const trailFile = "trailing\n";
      const specialFile = "weird 'quote' \"dbl\" 日本語.txt";
      const nlDir = "dir\nwith\nnl";
      const nestedFile = "nested\nfile.txt";

      fs.writeFileSync(path.join(ws, nlFile), "abc", "utf8");
      fs.writeFileSync(path.join(ws, trailFile), "de", "utf8");
      fs.writeFileSync(path.join(ws, specialFile), "fghij", "utf8");
      fs.mkdirSync(path.join(ws, nlDir), { recursive: true });
      fs.writeFileSync(path.join(ws, nlDir, nestedFile), "klmn", "utf8");
      fs.writeFileSync(path.join(wsTrailingNl, "secret.txt"), "OUTSIDE", "utf8");
      fs.symlinkSync(path.join(wsTrailingNl, "secret.txt"), path.join(ws, "nl-escape.txt"));

      const logFile = path.join(root, "print0-transport.log");
      const mockSsh = writeMockSshBin(root, logFile);
      const mockWsl = writeMockWslBin(root, logFile);
      const mockDocker = writeMockDockerBin(root, logFile);

      const services = [
        createRemotePlatformService({ scope: `ssh://alice@dev${ws}`, sshBin: mockSsh }),
        createRemotePlatformService({ scope: `wsl://Ubuntu-22.04${ws}`, wslBin: mockWsl }),
        createRemotePlatformService({ scope: `docker://ctr-1${ws}`, dockerBin: mockDocker }),
      ];

      for (const svc of services) {
        const listed = await svc.fsList({ depth: 3 });
        assert.equal(listed.truncated, false);

        const byPath = new Map(listed.entries.map((e) => [e.path, e]));
        assert.deepEqual(byPath.get(nlFile), { name: nlFile, path: nlFile, type: "file", size: 3 });
        assert.deepEqual(byPath.get(trailFile), { name: trailFile, path: trailFile, type: "file", size: 2 });
        assert.deepEqual(byPath.get(specialFile), {
          name: specialFile,
          path: specialFile,
          type: "file",
          size: 5,
        });
        assert.deepEqual(byPath.get(nlDir), { name: nlDir, path: nlDir, type: "dir", size: 0 });
        assert.deepEqual(byPath.get(`${nlDir}/${nestedFile}`), {
          name: nestedFile,
          path: `${nlDir}/${nestedFile}`,
          type: "file",
          size: 4,
        });
        assert.equal(byPath.has("nl-escape.txt"), false, "Trailing-newline sibling symlink must be blocked");
        assert.equal(listed.entries.length, 5);

        const trunc = await svc.fsList({ depth: 3, maxEntries: 2 });
        assert.equal(trunc.entries.length, 2);
        assert.equal(trunc.truncated, true);
      }

      const logs = readLogLines(logFile);
      assert.ok(
        logs.every((l) => l.args.some((a) => String(a).includes("-print0"))),
        "Remote fs/list command must invoke find with -print0"
      );
    } finally {
      cleanupDir(root);
    }
  }
);

// ---------------------------------------------------------------------------
// 6. RemoteTerminalManager & createRemotePlatformService terminal/* support
// ---------------------------------------------------------------------------

function isPidAlive(pid) {
  if (typeof pid !== "number" || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code !== "ESRCH");
  }
}

test("RemoteTerminalManager: rejects local scope", () => {
  assert.throws(() => new RemoteTerminalManager({ scope: "/tmp/local-ws" }), TypeError);
  assert.throws(() => new RemoteTerminalManager({ scope: { kind: "local", workspacePath: "/tmp/local-ws" } }), TypeError);
});

test(
  "createRemotePlatformService: terminal create/write/data/list/resize/kill/exit, cwd guards & dispose via mock ssh/wsl/docker",
  { skip: process.platform === "win32" ? "Mock ssh/wsl/docker scripts require POSIX /bin/sh" : false },
  async () => {
    const root = makeTempDir();
    try {
      const ws = path.join(root, "term 'ws'");
      const subDir = path.join(ws, "sub");
      const outside = path.join(root, "outside");
      fs.mkdirSync(subDir, { recursive: true });
      fs.mkdirSync(outside, { recursive: true });
      fs.symlinkSync(outside, path.join(ws, "escape-dir"));

      const logFile = path.join(root, "term-transport.log");
      const mockSsh = writeMockSshBin(root, logFile);
      const mockWsl = writeMockWslBin(root, logFile);
      const mockDocker = writeMockDockerBin(root, logFile);

      const cases = [
        { name: "ssh", scope: `ssh://alice@dev-box:2222${ws}`, opts: { sshBin: mockSsh } },
        { name: "wsl", scope: `wsl://Ubuntu-22.04${ws}`, opts: { wslBin: mockWsl } },
        { name: "docker", scope: `docker://ctr-1${ws}`, opts: { dockerBin: mockDocker } },
      ];

      for (const c of cases) {
        const svc = createRemotePlatformService({
          scope: c.scope,
          ...c.opts,
          killGraceMs: 200,
        });
        const dataChunks = [];
        const exits = [];
        svc.onTerminalData((ev) => dataChunks.push(ev));
        svc.onTerminalExit((ev) => exits.push(ev));

        try {
          // Local cwd validation guards
          await assert.rejects(
            () => svc.call(PLATFORM_METHODS.TERMINAL_CREATE, { cwd: "../outside" }),
            (e) => e.code === "PATH_OUTSIDE_WORKSPACE"
          );
          await assert.rejects(
            () => svc.call(PLATFORM_METHODS.TERMINAL_CREATE, { cwd: outside }),
            (e) => e.code === "PATH_OUTSIDE_WORKSPACE"
          );
          await assert.rejects(
            () => svc.call(PLATFORM_METHODS.TERMINAL_CREATE, { cwd: "sub/../../outside" }),
            (e) => e.code === "PATH_OUTSIDE_WORKSPACE"
          );
          await assert.rejects(
            () => svc.call(PLATFORM_METHODS.TERMINAL_CREATE, { cwd: "sub\\..\\outside" }),
            (e) => e.code === "INVALID_PATH"
          );
          await assert.rejects(
            () => svc.call(PLATFORM_METHODS.TERMINAL_CREATE, { cwd: "sub\nnext" }),
            (e) => e.code === "INVALID_PATH"
          );
          await assert.rejects(
            () => svc.call(PLATFORM_METHODS.TERMINAL_CREATE, { shell: "/bin/sh; id" }),
            (e) => e.code === "INVALID_REMOTE_ARG"
          );
          await assert.rejects(
            () => svc.call(PLATFORM_METHODS.TERMINAL_CREATE, { shell: "-c" }),
            (e) => e.code === "INVALID_REMOTE_ARG"
          );

          // Remote symlink escape guard
          const escaped = await svc.call(PLATFORM_METHODS.TERMINAL_CREATE, { cwd: "escape-dir" });
          await waitFor(
            () => exits.some((e) => e.terminalId === escaped.terminalId),
            { timeoutMs: 4000, message: `Expected symlink-escaped cwd to exit (${c.name})` }
          );
          const escapeOutput = dataChunks
            .filter((d) => d.terminalId === escaped.terminalId)
            .map((d) => d.data)
            .join("");
          assert.ok(
            escapeOutput.includes("OPENZCODE_ERR:PATH_OUTSIDE_WORKSPACE"),
            `Expected PATH_OUTSIDE_WORKSPACE from remote symlink check (${c.name}), got: ${escapeOutput}`
          );

          // Normal interactive lifecycle
          const created = await svc.call(PLATFORM_METHODS.TERMINAL_CREATE, {
            cwd: "sub",
            cols: 100,
            rows: 30,
          });
          assert.ok(created.terminalId.startsWith("term_"));
          assert.equal(created.mode, "remote-pipe");
          assert.equal(created.cwd, subDir);
          assert.equal(created.cols, 100);
          assert.equal(created.rows, 30);
          assert.ok(typeof created.pid === "number" && created.pid > 0);

          const listedBefore = await svc.call("terminal/list");
          assert.equal(listedBefore.terminals.length, 1);
          assert.equal(listedBefore.terminals[0].terminalId, created.terminalId);
          assert.equal(listedBefore.terminals[0].mode, "remote-pipe");

          const marker = `REM_TERM_${c.name}_OK`;
          await svc.call(PLATFORM_METHODS.TERMINAL_WRITE, {
            terminalId: created.terminalId,
            data: `echo "${marker}:$PWD:$TERM"\n`,
          });

          await waitFor(
            () =>
              dataChunks
                .filter((d) => d.terminalId === created.terminalId)
                .map((d) => d.data)
                .join("")
                .includes(`${marker}:${subDir}:xterm-256color`),
            { timeoutMs: 4000, message: `Expected marker output with cwd and TERM (${c.name})` }
          );

          const resized = await svc.call(PLATFORM_METHODS.TERMINAL_RESIZE, {
            terminalId: created.terminalId,
            cols: 140,
            rows: 45,
          });
          assert.deepEqual(resized, {
            ok: true,
            terminalId: created.terminalId,
            cols: 140,
            rows: 45,
            mode: "remote-pipe",
            resized: false,
          });
          const listedAfterResize = await svc.call("terminal/list");
          assert.equal(listedAfterResize.terminals[0].cols, 140);
          assert.equal(listedAfterResize.terminals[0].rows, 45);

          const killed = await svc.call(PLATFORM_METHODS.TERMINAL_KILL, { terminalId: created.terminalId });
          assert.deepEqual(killed, { ok: true, terminalId: created.terminalId });

          await waitFor(
            () => exits.some((e) => e.terminalId === created.terminalId),
            { timeoutMs: 4000, message: `Expected exit event after kill (${c.name})` }
          );
          await waitFor(() => !isPidAlive(created.pid), {
            timeoutMs: 3000,
            message: `Expected process ${created.pid} to exit after kill (${c.name})`,
          });
          assert.equal((await svc.call("terminal/list")).terminals.length, 0);

          // Spawn two terminals and verify dispose() cleans up all child processes
          const t1 = await svc.call(PLATFORM_METHODS.TERMINAL_CREATE, { cwd: "." });
          const t2 = await svc.call(PLATFORM_METHODS.TERMINAL_CREATE, { cwd: "sub" });
          assert.equal((await svc.call("terminal/list")).terminals.length, 2);

          await svc.dispose();
          assert.equal((await svc.call("terminal/list")).terminals.length, 0);
          await waitFor(() => !isPidAlive(t1.pid) && !isPidAlive(t2.pid), {
            timeoutMs: 3000,
            message: `Expected dispose() to terminate all remote terminals (${c.name})`,
          });
        } finally {
          await svc.dispose();
        }
      }
    } finally {
      cleanupDir(root);
    }
  }
);
