"use strict";

const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { shared, host: hostPkg, loadChannels } = require("./deps");
const { resolveAuthConfig, authorizeRequest } = require("./auth");
const { DEFAULT_MAX_PAYLOAD_BYTES, sendHttpUpgradeError, handleUpgrade } = require("./websocket");
const { resolveDefaultStaticDir, createStaticHandler } = require("./static");
const serverPkg = require("../package.json");

const {
  UNIFIED_PROTOCOL_VERSION,
  LOCAL_PLATFORM_METHODS,
  ENGINE_EXTENSION_METHODS,
  REMOTE_CONTROL_METHODS,
  CHANNELS_CONTROL_METHODS,
  APP_CONTROL_METHODS,
  TOPICS,
  isLocalPlatformMethod,
  isRemoteControlMethod,
  isChannelsControlMethod,
  createLocalScope,
  normalizeWorkspacePath,
  workspaceKey: computeWorkspaceKey,
  validateSubscribeParams,
} = shared;

const {
  WorkspaceProcessPool,
  TerminalManager,
  createPlatformService,
  createRemotePlatformService,
  parseWorkspaceScope,
  DEFAULT_FORWARDED_NOTIFICATIONS,
} = hostPkg;

const DEFAULT_MAX_HTTP_BODY_BYTES = 4 * 1024 * 1024; // 4 MiB
const FORWARDED_NOTIFICATION_SET = new Set([
  ...DEFAULT_FORWARDED_NOTIFICATIONS,
  ENGINE_EXTENSION_METHODS.CHECKPOINT_REWOUND,
]);
const URI_SCHEME_RE = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

function makeCodedError(message, code, extra = {}) {
  const err = new Error(message);
  err.code = code;
  Object.assign(err, extra);
  return err;
}

function isServerControlMethod(method) {
  return (
    isRemoteControlMethod(method) ||
    isChannelsControlMethod(method) ||
    method === APP_CONTROL_METHODS.APP_CHECK_UPDATE
  );
}

function parsePairingParams(rawParams) {
  if (!rawParams || typeof rawParams !== "object" || Array.isArray(rawParams)) {
    return {};
  }
  const options = {};
  if (rawParams.channel !== undefined && rawParams.channel !== null) {
    if (typeof rawParams.channel !== "string") {
      throw makeCodedError("channels/pair channel must be a string", "INVALID_PARAMS", { rpcCode: -32602 });
    }
    const ch = rawParams.channel.trim();
    if (ch) options.channel = ch;
  }
  if (rawParams.ttlMs !== undefined) {
    if (typeof rawParams.ttlMs !== "number" || !Number.isFinite(rawParams.ttlMs) || rawParams.ttlMs <= 0) {
      throw makeCodedError("channels/pair ttlMs must be a positive finite number", "INVALID_PARAMS", {
        rpcCode: -32602,
      });
    }
    options.ttlMs = rawParams.ttlMs;
  }
  if (rawParams.maxAttempts !== undefined) {
    if (!Number.isInteger(rawParams.maxAttempts) || rawParams.maxAttempts < 1) {
      throw makeCodedError("channels/pair maxAttempts must be an integer >= 1", "INVALID_PARAMS", {
        rpcCode: -32602,
      });
    }
    options.maxAttempts = rawParams.maxAttempts;
  }
  if (rawParams.length !== undefined) {
    if (!Number.isInteger(rawParams.length) || rawParams.length < 6 || rawParams.length > 64) {
      throw makeCodedError("channels/pair length must be an integer between 6 and 64", "INVALID_PARAMS", {
        rpcCode: -32602,
      });
    }
    options.length = rawParams.length;
  }
  return options;
}

function parseConflatedTopic(rawTopic) {
  if (typeof rawTopic !== "string") return null;
  const trimmed = rawTopic.trim();
  if (trimmed.startsWith("sessions-index:")) {
    return {
      prefix: "sessions-index:",
      rawKey: trimmed.slice("sessions-index:".length).trim(),
      build: (k) => TOPICS.sessionsIndexTopic(k),
    };
  }
  if (trimmed.startsWith("workspace-config:")) {
    return {
      prefix: "workspace-config:",
      rawKey: trimmed.slice("workspace-config:".length).trim(),
      build: (k) => TOPICS.workspaceConfigTopic(k),
    };
  }
  return null;
}

function canonicalizeTopicKey(rawTopic) {
  const trimmed = typeof rawTopic === "string" ? rawTopic.trim() : "";
  const conflated = parseConflatedTopic(trimmed);
  if (!conflated) return trimmed;
  const key = computeWorkspaceKey(conflated.rawKey);
  return key ? conflated.build(key) : trimmed;
}

function validateAndCanonicalizeTopic(rawTopic, record) {
  const trimmed = typeof rawTopic === "string" ? rawTopic.trim() : "";
  const conflated = parseConflatedTopic(trimmed);
  if (!conflated) {
    return { upstreamTopic: trimmed, routingTopic: trimmed };
  }
  if (!conflated.rawKey) {
    throw makeCodedError("Conflated topic requires a workspace key", "INVALID_PARAMS", { rpcCode: -32602 });
  }
  const requestedKey = computeWorkspaceKey(conflated.rawKey);
  if (!requestedKey) {
    throw makeCodedError("Conflated topic requires a valid workspace key", "INVALID_PARAMS", { rpcCode: -32602 });
  }
  const expectedKey = record ? computeWorkspaceKey(record.workspaceKey) : "";
  const expectedPathKey =
    record && record.scope && record.scope.workspacePath
      ? computeWorkspaceKey(record.scope.workspacePath)
      : "";
  const matchesRemoteIdentity =
    record && record.scope && record.scope.kind !== "local" && conflated.rawKey === record.workspaceKey;
  if (
    !matchesRemoteIdentity &&
    requestedKey !== expectedKey &&
    (!expectedPathKey || requestedKey !== expectedPathKey)
  ) {
    throw makeCodedError(`Topic workspace does not match target workspace: ${trimmed}`, "WORKSPACE_FORBIDDEN", {
      status: 403,
      rpcCode: -32003,
    });
  }
  const routingTopic = conflated.build(requestedKey);
  const upstreamTopic = matchesRemoteIdentity ? `${conflated.prefix}${record.workspaceKey}` : routingTopic;
  return { upstreamTopic, routingTopic };
}

function isInsideRoot(root, candidate) {
  const rel = path.relative(root, candidate);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function realpathNearestAncestor(absPath) {
  let probe = path.resolve(absPath);
  const tail = [];
  while (true) {
    try {
      const real = fs.realpathSync(probe);
      return tail.length > 0 ? path.resolve(real, ...tail) : real;
    } catch (err) {
      if (!err || (err.code !== "ENOENT" && err.code !== "ENOTDIR")) {
        throw err;
      }
      const parent = path.dirname(probe);
      if (parent === probe) {
        return path.resolve(absPath);
      }
      tail.unshift(path.basename(probe));
      probe = parent;
    }
  }
}

function formatDisplayHost(host) {
  const h = String(host || "127.0.0.1").trim();
  if (h === "0.0.0.0" || h === "") return "127.0.0.1";
  if (h === "::") return "[::1]";
  if (h.includes(":") && !h.startsWith("[")) return `[${h}]`;
  return h;
}

function sendJson(res, status, payload) {
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": body.length,
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": "no-store",
  });
  res.end(body);
}

function readJsonBody(req, maxBytes = DEFAULT_MAX_HTTP_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;

    const fail = (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    req.on("data", (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        fail(makeCodedError(`Request body exceeds ${maxBytes} bytes`, "PAYLOAD_TOO_LARGE", { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("error", (err) => fail(err));
    req.on("end", () => {
      if (settled) return;
      settled = true;
      const raw = Buffer.concat(chunks, total).toString("utf8").trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch (err) {
        reject(makeCodedError(`Invalid JSON body: ${err.message}`, "INVALID_JSON", { status: 400 }));
      }
    });
  });
}

function serializeError(err) {
  const code = err && err.code !== undefined ? err.code : "INTERNAL_ERROR";
  const message = err && err.message ? String(err.message) : String(err);
  const rpcCode =
    err && typeof err.rpcCode === "number"
      ? err.rpcCode
      : typeof err?.code === "number"
        ? err.code
        : code === "WORKSPACE_FORBIDDEN" || code === "REMOTE_DISABLED"
          ? -32003
          : code === "METHOD_NOT_FOUND"
            ? -32601
            : code === "INVALID_PARAMS" ||
                code === "INVALID_REMOTE_SCOPE" ||
                code === "INVALID_REMOTE_ARG" ||
                code === "INVALID_WORKSPACE"
              ? -32602
              : -32000;
  return { code, rpcCode, message };
}

function normalizeScopeInput(rawWorkspace, fallbackScope) {
  if (rawWorkspace === undefined || rawWorkspace === null || rawWorkspace === "") {
    return fallbackScope;
  }
  if (rawWorkspace && typeof rawWorkspace === "object" && !Array.isArray(rawWorkspace)) {
    return parseWorkspaceScope(rawWorkspace);
  }
  if (typeof rawWorkspace !== "string" || !rawWorkspace.trim() || CONTROL_CHAR_RE.test(rawWorkspace)) {
    throw makeCodedError("Invalid workspace path", "INVALID_WORKSPACE", { rpcCode: -32602 });
  }
  const trimmed = rawWorkspace.trim();
  if (URI_SCHEME_RE.test(trimmed)) {
    return parseWorkspaceScope(trimmed);
  }
  const resolved = path.resolve(trimmed);
  const scope = createLocalScope(resolved);
  scope.workspacePath = normalizeWorkspacePath(resolved);
  return scope;
}

/**
 * Create a standalone OpenZCode HTTP + WebSocket server backed by `@openzcode/host`.
 * All HTTP and WebSocket clients share the same `WorkspaceProcessPool` runtime per
 * workspaceKey, preventing duplicate engine processes.
 */
function createOpenZCodeServer(options = {}) {
  const host = typeof options.host === "string" && options.host.trim() ? options.host.trim() : "127.0.0.1";
  const requestedPort =
    typeof options.port === "number" && Number.isFinite(options.port) && options.port >= 0
      ? Math.floor(options.port)
      : 0;
  const defaultScope = normalizeScopeInput(options.workspace || process.cwd(), null);
  const defaultWorkspace = path.resolve(defaultScope.workspacePath);
  const defaultWorkspaceKey = computeWorkspaceKey(defaultScope);

  const authConfig = resolveAuthConfig({
    host,
    token: options.token,
    noToken: Boolean(options.noToken),
  });

  const resolvedStaticDir =
    options.staticDir !== undefined ? options.staticDir : resolveDefaultStaticDir();
  const serveStatic = createStaticHandler(resolvedStaticDir);

  const maxPayloadBytes = options.maxPayloadBytes ?? DEFAULT_MAX_PAYLOAD_BYTES;
  const allowRemote = options.allowRemote === true;
  const remoteOptions = {
    ...(options.remoteCli ? { remoteCli: options.remoteCli } : {}),
    ...(options.sshBin ? { sshBin: options.sshBin } : {}),
    ...(options.wslBin ? { wslBin: options.wslBin } : {}),
    ...(options.dockerBin ? { dockerBin: options.dockerBin } : {}),
    ...(typeof options.spawnImpl === "function" ? { spawnImpl: options.spawnImpl } : {}),
    ...(typeof options.execFileImpl === "function" ? { execFileImpl: options.execFileImpl } : {}),
  };

  const ownsPool = !options.pool;
  const pool =
    options.pool ||
    new WorkspaceProcessPool({
      keepWarmMs: options.keepWarmMs,
      handleOptions: {
        ...(options.cliPath ? { cliPath: options.cliPath } : {}),
        ...(options.execPath ? { execPath: options.execPath } : {}),
        ...(options.useElectronAsNode !== undefined
          ? { useElectronAsNode: options.useElectronAsNode }
          : {}),
        ...(options.env ? { env: options.env } : {}),
        ...(remoteOptions.remoteCli ? { remoteCli: remoteOptions.remoteCli } : {}),
        ...(remoteOptions.sshBin ? { sshBin: remoteOptions.sshBin } : {}),
        ...(remoteOptions.wslBin ? { wslBin: remoteOptions.wslBin } : {}),
        ...(remoteOptions.dockerBin ? { dockerBin: remoteOptions.dockerBin } : {}),
        ...(remoteOptions.spawnImpl ? { spawnImpl: remoteOptions.spawnImpl } : {}),
        forwardStderrAsEngineLog: true,
      },
    });

  let allowedRoots;
  if (options.allowedWorkspaces === "*") {
    allowedRoots = "*";
  } else if (Array.isArray(options.allowedWorkspaces)) {
    allowedRoots = options.allowedWorkspaces.map((w) => realpathNearestAncestor(path.resolve(String(w))));
  } else if (options.allowedWorkspaces === undefined || options.allowedWorkspaces === null) {
    allowedRoots = [realpathNearestAncestor(defaultWorkspace)];
  } else {
    throw new TypeError("allowedWorkspaces must be an array of directories or '*'");
  }

  const wsClients = new Set();
  const workspaces = new Map(); // workspaceKey -> workspace runtime record
  const remoteWorkspaceKeys = new Set();
  const resolvedConfigDir =
    typeof options.configDir === "string" && options.configDir.trim()
      ? path.resolve(options.configDir.trim())
      : options.env &&
          typeof options.env.OPENZCODE_CONFIG_DIR === "string" &&
          options.env.OPENZCODE_CONFIG_DIR.trim()
        ? path.resolve(options.env.OPENZCODE_CONFIG_DIR.trim())
        : process.env.OPENZCODE_CONFIG_DIR && process.env.OPENZCODE_CONFIG_DIR.trim()
          ? path.resolve(process.env.OPENZCODE_CONFIG_DIR.trim())
          : path.join(os.homedir(), ".openzcode");
  let channelAuthStore = null;
  let httpServer = null;
  let boundAddress = null;
  let started = false;
  let closing = false;
  let stopPromise = null;

  function getChannelAuthStore() {
    if (channelAuthStore) return channelAuthStore;
    const channelsPkg = loadChannels();
    if (!channelsPkg || typeof channelsPkg.ChannelAuthStore !== "function") {
      throw makeCodedError("Channels package (@openzcode/channels) is unavailable", "CHANNELS_UNAVAILABLE", {
        status: 503,
        rpcCode: -32000,
      });
    }
    channelAuthStore = new channelsPkg.ChannelAuthStore({ configDir: resolvedConfigDir });
    return channelAuthStore;
  }

  function refreshChannelBindings(store) {
    if (!store || !store.filePath) return;
    store.bindings.clear();
    store.sessions.clear();
    store.load();
  }

  function assertRemoteAllowed() {
    if (!allowRemote) {
      throw makeCodedError("Remote workspaces are disabled on this server", "REMOTE_DISABLED", {
        status: 403,
        rpcCode: -32003,
      });
    }
  }

  function assertWorkspaceAllowed(scope) {
    const parsed = scope && typeof scope === "object" && scope.kind && scope.workspaceIdentity
      ? scope
      : parseWorkspaceScope(scope);
    if (parsed.kind !== "local") {
      assertRemoteAllowed();
      return parsed.workspaceIdentity;
    }
    const key = computeWorkspaceKey(parsed);
    if (allowedRoots !== "*") {
      const targetReal = realpathNearestAncestor(path.resolve(parsed.workspacePath));
      if (!allowedRoots.some((rootReal) => isInsideRoot(rootReal, targetReal))) {
        throw makeCodedError(`Workspace is not permitted: ${parsed.workspacePath}`, "WORKSPACE_FORBIDDEN", {
          status: 403,
          rpcCode: -32003,
        });
      }
    }
    return key;
  }

  function recordSeenProjectionKey(record, key) {
    if (record.seenProjectionKeys.has(key)) return true;
    record.seenProjectionKeys.add(key);
    if (record.seenProjectionKeys.size > 256) {
      const oldest = record.seenProjectionKeys.values().next().value;
      record.seenProjectionKeys.delete(oldest);
    }
    return false;
  }

  function getClientTopicMap(client, wsKey, create = false) {
    let map = client.subscriptionsByWorkspace.get(wsKey);
    if (!map && create) {
      map = new Map();
      client.subscriptionsByWorkspace.set(wsKey, map);
    }
    return map;
  }

  function getClientUpstreamTopicMap(client, wsKey, create = false) {
    let map = client.upstreamTopicsByWorkspace.get(wsKey);
    if (!map && create) {
      map = new Map();
      client.upstreamTopicsByWorkspace.set(wsKey, map);
    }
    return map;
  }

  function getClientSubscribingSet(client, wsKey, create = false) {
    let set = client.subscribingByWorkspace.get(wsKey);
    if (!set && create) {
      set = new Set();
      client.subscribingByWorkspace.set(wsKey, set);
    }
    return set;
  }

  function broadcastToWorkspace(wsKey, method, params) {
    const record = workspaces.get(wsKey);
    if (method === "v2/projection") {
      const rawTopic = params && typeof params.topic === "string" ? params.topic.trim() : "";
      if (!rawTopic) return;
      const topic = canonicalizeTopicKey(rawTopic);

      // Route synchronous subscribe snapshots solely to clients currently in v2/subscribe for this topic.
      if (params.type === "snapshot") {
        const subscribing = [];
        for (const client of wsClients) {
          if (!client.conn.isOpen) continue;
          const subSet = client.subscribingByWorkspace.get(wsKey);
          if (subSet && subSet.has(topic)) {
            subscribing.push(client);
          }
        }
        if (subscribing.length > 0) {
          for (const client of subscribing) {
            client.conn.sendJson({ jsonrpc: "2.0", method, params });
          }
          return;
        }
      }

      // Upstream ProjectionStore emits one notification per upstream subscriptionId; deduplicate fan-out.
      if (record) {
        const dedupKey = `${params.type || ""}:${topic}:${params.logEpoch ?? ""}:${params.fromSeq ?? ""}:${params.toSeq ?? ""}:${params.seq ?? ""}:${params.revision ?? ""}`;
        if (recordSeenProjectionKey(record, dedupKey)) return;
      }

      for (const client of wsClients) {
        if (!client.conn.isOpen) continue;
        const topicMap = client.subscriptionsByWorkspace.get(wsKey);
        if (!topicMap || !topicMap.has(topic)) continue;
        client.conn.sendJson({ jsonrpc: "2.0", method, params });
      }
      return;
    }

    for (const client of wsClients) {
      if (!client.workspaceKeys.has(wsKey)) continue;
      if (!client.conn.isOpen) continue;
      client.conn.sendJson({ jsonrpc: "2.0", method, params });
    }
  }

  function ensureWorkspaceRecord(scope) {
    const parsed = scope && typeof scope === "object" && scope.kind && scope.workspaceIdentity
      ? scope
      : parseWorkspaceScope(scope);
    const key = assertWorkspaceAllowed(parsed);
    const existing = workspaces.get(key);
    if (existing) return existing;

    if (parsed.kind !== "local") {
      const platformService = createRemotePlatformService({
        scope: parsed,
        sshBin: remoteOptions.sshBin,
        wslBin: remoteOptions.wslBin,
        dockerBin: remoteOptions.dockerBin,
        spawnImpl: remoteOptions.spawnImpl,
        execFileImpl: remoteOptions.execFileImpl,
        getAppState: () => ({
          version: serverPkg.version,
          protocolVersion: UNIFIED_PROTOCOL_VERSION,
          workspace: parsed.workspacePath,
          workspaceKey: key,
          workspaceIdentity: parsed.workspaceIdentity,
          kind: parsed.kind,
          remote: parsed.remote,
          authRequired: authConfig.authRequired,
          clients: wsClients.size,
          mode: "web",
        }),
      });

      const workspaceIdentity = parsed.workspaceIdentity || key;
      const offTermData =
        typeof platformService.onTerminalData === "function"
          ? platformService.onTerminalData((ev) => {
              broadcastToWorkspace(key, LOCAL_PLATFORM_METHODS.TERMINAL_DATA, {
                ...ev,
                workspaceKey: key,
                workspaceIdentity,
              });
            })
          : null;
      const offTermExit =
        typeof platformService.onTerminalExit === "function"
          ? platformService.onTerminalExit((ev) => {
              broadcastToWorkspace(key, LOCAL_PLATFORM_METHODS.TERMINAL_EXIT, {
                ...ev,
                workspaceKey: key,
                workspaceIdentity,
              });
            })
          : null;

      const record = {
        workspaceKey: key,
        workspacePath: parsed.workspacePath,
        scope: parsed,
        terminalManager: null,
        platformService,
        offTermData,
        offTermExit,
        lease: null,
        leasePromise: null,
        offNotification: null,
        offStatus: null,
        disconnected: false,
        seenProjectionKeys: new Set(),
      };
      workspaces.set(key, record);
      return record;
    }

    const absPath = path.resolve(parsed.workspacePath);
    const terminalManager = new TerminalManager({
      workspacePath: absPath,
      ...(options.ptyModule !== undefined ? { ptyModule: options.ptyModule } : {}),
    });

    const offTermData = terminalManager.onData((ev) => {
      broadcastToWorkspace(key, LOCAL_PLATFORM_METHODS.TERMINAL_DATA, ev);
    });
    const offTermExit = terminalManager.onExit((ev) => {
      broadcastToWorkspace(key, LOCAL_PLATFORM_METHODS.TERMINAL_EXIT, ev);
    });

    const platformService = createPlatformService({
      workspacePath: absPath,
      terminalManager,
      terminalOwnerId: key,
      getAppState: () => ({
        version: serverPkg.version,
        protocolVersion: UNIFIED_PROTOCOL_VERSION,
        workspace: absPath,
        workspaceKey: key,
        authRequired: authConfig.authRequired,
        clients: wsClients.size,
        mode: "web",
      }),
    });

    const record = {
      workspaceKey: key,
      workspacePath: absPath,
      scope: parsed,
      terminalManager,
      platformService,
      offTermData,
      offTermExit,
      lease: null,
      leasePromise: null,
      offNotification: null,
      offStatus: null,
      disconnected: false,
      seenProjectionKeys: new Set(),
    };
    workspaces.set(key, record);
    return record;
  }

  async function cleanupWorkspaceRecord(record, { closePool = false } = {}) {
    record.disconnected = true;
    workspaces.delete(record.workspaceKey);
    remoteWorkspaceKeys.delete(record.workspaceKey);

    if (typeof record.offNotification === "function") record.offNotification();
    if (typeof record.offStatus === "function") record.offStatus();
    if (typeof record.offTermData === "function") record.offTermData();
    if (typeof record.offTermExit === "function") record.offTermExit();
    record.offNotification = null;
    record.offStatus = null;
    record.offTermData = null;
    record.offTermExit = null;

    if (record.terminalManager) {
      await record.terminalManager.killAll().catch(() => {});
    }
    if (record.platformService && typeof record.platformService.dispose === "function") {
      await record.platformService.dispose().catch(() => {});
    }
    if (record.lease) {
      record.lease.release();
      record.lease = null;
    }
    if (closePool) {
      await pool.closeWorkspace(record.workspaceKey).catch(() => {});
    }
    for (const client of wsClients) {
      client.subscriptionsByWorkspace.delete(record.workspaceKey);
      client.upstreamTopicsByWorkspace.delete(record.workspaceKey);
      client.subscribingByWorkspace.delete(record.workspaceKey);
      client.workspaceKeys.delete(record.workspaceKey);
    }
  }

  async function ensureEngineLease(record, acquireOpts) {
    if (closing || record.disconnected) {
      throw makeCodedError("Server is shutting down", "SERVER_STOPPING");
    }
    if (record.lease) {
      return record.lease;
    }
    if (record.leasePromise) {
      return record.leasePromise;
    }

    const promise = pool
      .acquire(record.scope, acquireOpts)
      .then((lease) => {
        if (closing || record.disconnected) {
          lease.release();
          throw makeCodedError("Workspace runtime was disconnected", "SERVER_STOPPING");
        }
        record.lease = lease;
        record.offNotification =
          typeof lease.handle.onNotification === "function"
            ? lease.handle.onNotification((method, params) => {
                if (FORWARDED_NOTIFICATION_SET.has(method)) {
                  broadcastToWorkspace(record.workspaceKey, method, params);
                }
              })
            : null;
        record.offStatus =
          typeof lease.handle.onStatus === "function"
            ? lease.handle.onStatus((status) => {
                broadcastToWorkspace(record.workspaceKey, "engine/status", status);
              })
            : null;
        return lease;
      })
      .finally(() => {
        if (record.leasePromise === promise) {
          record.leasePromise = null;
        }
      });

    record.leasePromise = promise;
    return promise;
  }

  function resolveTargetRecord({ workspace, workspaceKey: reqWsKey } = {}, fallbackKey = defaultWorkspaceKey) {
    if (typeof reqWsKey === "string" && reqWsKey.trim()) {
      const key = reqWsKey.trim();
      const existing = workspaces.get(key);
      if (existing) return existing;
      const fromPool = pool.get(key);
      if (fromPool) {
        return ensureWorkspaceRecord(fromPool.scope);
      }
      throw makeCodedError(`Workspace not found: ${key}`, "WORKSPACE_NOT_FOUND");
    }
    if (workspace !== undefined && workspace !== null && workspace !== "") {
      if (typeof workspace === "string" && /^(ssh|wsl|docker):\/\//i.test(workspace.trim())) {
        assertRemoteAllowed();
      }
      const scope = normalizeScopeInput(workspace, defaultScope);
      return ensureWorkspaceRecord(scope);
    }
    const fallback = workspaces.get(fallbackKey);
    if (fallback) return fallback;
    return ensureWorkspaceRecord(defaultScope);
  }

  async function dispatchRpcMethod(method, params, { record, client } = {}) {
    if (typeof method !== "string" || !method.trim()) {
      throw makeCodedError("RPC method must be a non-empty string", "INVALID_REQUEST", { rpcCode: -32600 });
    }
    const normalizedMethod = method.trim();
    const safeParams = params && typeof params === "object" && !Array.isArray(params) ? params : {};

    if (normalizedMethod === REMOTE_CONTROL_METHODS.REMOTE_LIST) {
      const list = [];
      for (const key of remoteWorkspaceKeys) {
        const rec = workspaces.get(key);
        if (!rec) continue;
        list.push({
          workspaceKey: rec.workspaceKey,
          workspaceIdentity: rec.scope.workspaceIdentity || rec.workspaceKey,
          kind: rec.scope.kind,
          workspacePath: rec.scope.workspacePath,
          remote: rec.scope.remote || null,
          ready: Boolean(rec.lease && rec.lease.handle && rec.lease.handle.isReady),
        });
      }
      return {
        enabled: allowRemote,
        workspaces: list,
      };
    }

    if (normalizedMethod === REMOTE_CONTROL_METHODS.REMOTE_CONNECT) {
      assertRemoteAllowed();
      const raw = safeParams.uri !== undefined ? safeParams.uri : safeParams.scope;
      if (raw === undefined || raw === null || raw === "") {
        throw makeCodedError("remote/connect requires uri or scope", "INVALID_REMOTE_SCOPE", { rpcCode: -32602 });
      }
      const parsed = parseWorkspaceScope(raw);
      if (parsed.kind === "local") {
        throw makeCodedError("remote/connect requires a remote scope (ssh, wsl, or docker)", "INVALID_REMOTE_SCOPE", {
          rpcCode: -32602,
        });
      }
      let remoteCli;
      if (safeParams.remoteCli !== undefined && safeParams.remoteCli !== null && safeParams.remoteCli !== "") {
        if (
          typeof safeParams.remoteCli !== "string" ||
          !safeParams.remoteCli.trim() ||
          CONTROL_CHAR_RE.test(safeParams.remoteCli) ||
          safeParams.remoteCli.startsWith("-")
        ) {
          throw makeCodedError("Invalid remoteCli value", "INVALID_REMOTE_ARG", { rpcCode: -32602 });
        }
        remoteCli = safeParams.remoteCli;
      }

      const wasNew = !workspaces.has(parsed.workspaceIdentity);
      const remoteRec = ensureWorkspaceRecord(parsed);
      let lease;
      try {
        lease = await ensureEngineLease(remoteRec, remoteCli ? { remoteCli } : undefined);
      } catch (err) {
        if (wasNew && !remoteRec.lease) {
          await cleanupWorkspaceRecord(remoteRec, { closePool: true });
        }
        throw err;
      }
      remoteWorkspaceKeys.add(remoteRec.workspaceKey);
      if (client) {
        client.workspaceKeys.add(remoteRec.workspaceKey);
      }
      return {
        workspaceKey: remoteRec.workspaceKey,
        workspaceIdentity: parsed.workspaceIdentity,
        kind: parsed.kind,
        workspacePath: parsed.workspacePath,
        ready: Boolean(lease.handle && lease.handle.isReady),
      };
    }

    if (normalizedMethod === REMOTE_CONTROL_METHODS.REMOTE_DISCONNECT) {
      const targetKey = typeof safeParams.workspaceKey === "string" ? safeParams.workspaceKey.trim() : "";
      if (!targetKey) {
        throw makeCodedError("remote/disconnect requires a non-empty workspaceKey", "INVALID_PARAMS", {
          rpcCode: -32602,
        });
      }
      const rec = workspaces.get(targetKey);
      if (rec && rec.scope.kind === "local") {
        throw makeCodedError("Cannot disconnect a local workspace via remote/disconnect", "INVALID_WORKSPACE", {
          rpcCode: -32602,
        });
      }
      if (!rec && !remoteWorkspaceKeys.has(targetKey)) {
        return { ok: true, disconnected: false, workspaceKey: targetKey };
      }
      if (rec) {
        await cleanupWorkspaceRecord(rec, { closePool: true });
      } else {
        remoteWorkspaceKeys.delete(targetKey);
        await pool.closeWorkspace(targetKey).catch(() => {});
      }
      return { ok: true, disconnected: true, workspaceKey: targetKey };
    }

    if (normalizedMethod === CHANNELS_CONTROL_METHODS.CHANNELS_STATUS) {
      const store = getChannelAuthStore();
      refreshChannelBindings(store);
      return store.getStatus();
    }

    if (normalizedMethod === CHANNELS_CONTROL_METHODS.CHANNELS_PAIR) {
      const pairOptions = parsePairingParams(safeParams);
      const store = getChannelAuthStore();
      return store.generatePairingCode(pairOptions);
    }

    if (normalizedMethod === APP_CONTROL_METHODS.APP_CHECK_UPDATE) {
      throw makeCodedError(
        "app/checkUpdate is only supported in the desktop app",
        "METHOD_NOT_FOUND",
        { rpcCode: -32601 }
      );
    }

    if (isLocalPlatformMethod(normalizedMethod)) {
      return record.platformService.call(normalizedMethod, safeParams);
    }

    const lease = await ensureEngineLease(record);

    if (normalizedMethod === "v2/subscribe") {
      const validated = validateSubscribeParams(safeParams);
      if (!validated.ok) {
        throw makeCodedError(validated.error, "INVALID_PARAMS", { rpcCode: -32602 });
      }
      const { upstreamTopic, routingTopic } = validateAndCanonicalizeTopic(validated.value.topic, record);
      const subscribeParams = { ...validated.value, topic: upstreamTopic };
      if (client) {
        client.workspaceKeys.add(record.workspaceKey);
        const topicMap = getClientTopicMap(client, record.workspaceKey, true);
        const upstreamMap = getClientUpstreamTopicMap(client, record.workspaceKey, true);
        const subscribingSet = getClientSubscribingSet(client, record.workspaceKey, true);
        // Register before calling handle.subscribe so synchronous snapshot pushes are delivered.
        let subSet = topicMap.get(routingTopic);
        const created = !subSet;
        if (!subSet) {
          subSet = new Set();
          topicMap.set(routingTopic, subSet);
        }
        upstreamMap.set(routingTopic, upstreamTopic);
        subscribingSet.add(routingTopic);
        try {
          const result = await lease.handle.subscribe(subscribeParams);
          if (result && typeof result.subscriptionId === "string" && result.subscriptionId.trim()) {
            subSet.add(result.subscriptionId.trim());
          }
          return result;
        } catch (err) {
          if (created && subSet.size === 0) {
            topicMap.delete(routingTopic);
            upstreamMap.delete(routingTopic);
            if (topicMap.size === 0) client.subscriptionsByWorkspace.delete(record.workspaceKey);
            if (upstreamMap.size === 0) client.upstreamTopicsByWorkspace.delete(record.workspaceKey);
          }
          throw err;
        } finally {
          subscribingSet.delete(routingTopic);
          if (subscribingSet.size === 0) client.subscribingByWorkspace.delete(record.workspaceKey);
        }
      }
      return lease.handle.subscribe(subscribeParams);
    }

    if (normalizedMethod === "v2/unsubscribe") {
      const rawTopic = typeof safeParams.topic === "string" ? safeParams.topic.trim() : "";
      if (!rawTopic) {
        throw makeCodedError("topic must be a non-empty string", "INVALID_PARAMS", { rpcCode: -32602 });
      }
      const { upstreamTopic, routingTopic } = validateAndCanonicalizeTopic(rawTopic, record);
      if (client) {
        const requestedSubId =
          typeof safeParams.subscriptionId === "string" && safeParams.subscriptionId.trim()
            ? safeParams.subscriptionId.trim()
            : null;
        const topicMap = client.subscriptionsByWorkspace.get(record.workspaceKey);
        const upstreamMap = client.upstreamTopicsByWorkspace.get(record.workspaceKey);
        const subSet = topicMap ? topicMap.get(routingTopic) : undefined;
        if (!subSet) {
          return { ok: true, removed: 0 };
        }
        if (requestedSubId) {
          subSet.delete(requestedSubId);
          if (subSet.size === 0) {
            topicMap.delete(routingTopic);
            if (upstreamMap) {
              upstreamMap.delete(routingTopic);
              if (upstreamMap.size === 0) client.upstreamTopicsByWorkspace.delete(record.workspaceKey);
            }
            if (topicMap.size === 0) client.subscriptionsByWorkspace.delete(record.workspaceKey);
          }
          return lease.handle.unsubscribe({ topic: upstreamTopic, subscriptionId: requestedSubId });
        }
        // Unsubscribe only this client's subscriptionIds so sibling clients remain subscribed.
        const ids = Array.from(subSet);
        topicMap.delete(routingTopic);
        if (upstreamMap) {
          upstreamMap.delete(routingTopic);
          if (upstreamMap.size === 0) client.upstreamTopicsByWorkspace.delete(record.workspaceKey);
        }
        if (topicMap.size === 0) client.subscriptionsByWorkspace.delete(record.workspaceKey);
        if (ids.length === 0) {
          const anyOtherSubscribed = Array.from(wsClients).some((c) => {
            if (c === client) return false;
            const otherMap = c.subscriptionsByWorkspace.get(record.workspaceKey);
            return Boolean(otherMap && otherMap.has(routingTopic));
          });
          if (!anyOtherSubscribed) {
            return lease.handle.unsubscribe({ topic: upstreamTopic });
          }
          return { ok: true, removed: 0 };
        }
        let removed = 0;
        for (const id of ids) {
          const res = await lease.handle.unsubscribe({ topic: upstreamTopic, subscriptionId: id });
          if (res && typeof res.removed === "number") removed += res.removed;
        }
        return { ok: true, removed };
      }
      return lease.handle.unsubscribe({ ...safeParams, topic: upstreamTopic });
    }

    if (normalizedMethod === "v2/command") {
      return lease.handle.request("v2/command", safeParams);
    }

    if (normalizedMethod === "v2/snapshot") {
      const topic = typeof safeParams.topic === "string" ? safeParams.topic.trim() : "";
      const sessionId = typeof safeParams.sessionId === "string" ? safeParams.sessionId.trim() : "";
      if (!topic && !sessionId) {
        throw makeCodedError("topic or sessionId must be a non-empty string", "INVALID_PARAMS", {
          rpcCode: -32602,
        });
      }
      const { upstreamTopic } = validateAndCanonicalizeTopic(topic || sessionId, record);
      return lease.handle.snapshot(upstreamTopic);
    }

    // Pass through legacy RPC methods (session/*, config/*, mcp/*, checkpoint/*, sandbox/*, etc.).
    return lease.handle.request(normalizedMethod, safeParams);
  }

  function cleanupWsClient(client) {
    if (!wsClients.delete(client)) return;
    const workspaceBuckets = Array.from(client.subscriptionsByWorkspace.entries());
    const upstreamBuckets = new Map(client.upstreamTopicsByWorkspace);
    client.subscriptionsByWorkspace.clear();
    client.upstreamTopicsByWorkspace.clear();
    client.subscribingByWorkspace.clear();
    client.workspaceKeys.clear();
    // Only unsubscribe this client's individual subscriptionIds across all attached workspaces;
    // never shut down any workspace engine.
    for (const [wsKey, topicMap] of workspaceBuckets) {
      const record = workspaces.get(wsKey);
      if (!record || !record.lease || !record.lease.handle || !record.lease.handle.isReady) {
        continue;
      }
      const upstreamMap = upstreamBuckets.get(wsKey);
      for (const [routingTopic, subIds] of topicMap.entries()) {
        const topic = (upstreamMap && upstreamMap.get(routingTopic)) || routingTopic;
        for (const subId of subIds) {
          Promise.resolve(record.lease.handle.unsubscribe({ topic, subscriptionId: subId })).catch(() => {});
        }
      }
    }
  }

  async function handleHttpRequest(req, res) {
    let parsedUrl;
    try {
      parsedUrl = new URL(req.url || "/", `http://${req.headers.host || formatDisplayHost(host)}`);
    } catch {
      sendJson(res, 400, { ok: false, error: { code: "INVALID_URL", message: "Invalid request URL" } });
      return;
    }

    const pathname = parsedUrl.pathname || "/";
    const method = String(req.method || "GET").toUpperCase();

    if (method === "GET" && pathname === "/api/health") {
      sendJson(res, 200, { ok: true });
      return;
    }

    if (pathname === "/api/info") {
      if (method !== "GET") {
        sendJson(res, 405, { ok: false, error: { code: "METHOD_NOT_ALLOWED", message: "Use GET" } });
        return;
      }
      const auth = authorizeRequest(req, parsedUrl, authConfig, { serverHost: host });
      if (!auth.ok) {
        sendJson(res, auth.status, { ok: false, error: { code: auth.code, message: auth.message } });
        return;
      }
      sendJson(res, 200, {
        version: serverPkg.version,
        protocolVersion: UNIFIED_PROTOCOL_VERSION,
        workspace: defaultWorkspace,
        workspaceKey: defaultWorkspaceKey,
        authRequired: authConfig.authRequired,
        clients: wsClients.size,
      });
      return;
    }

    if (pathname === "/api/rpc") {
      if (method !== "POST") {
        sendJson(res, 405, { ok: false, error: { code: "METHOD_NOT_ALLOWED", message: "Use POST" } });
        return;
      }
      const auth = authorizeRequest(req, parsedUrl, authConfig, { serverHost: host });
      if (!auth.ok) {
        sendJson(res, auth.status, { ok: false, error: { code: auth.code, message: auth.message } });
        return;
      }
      let body;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        const status = err && typeof err.status === "number" ? err.status : 400;
        const info = serializeError(err);
        sendJson(res, status, { ok: false, error: { code: info.code, message: info.message } });
        return;
      }
      if (!body || typeof body !== "object" || Array.isArray(body) || typeof body.method !== "string" || !body.method.trim()) {
        sendJson(res, 400, {
          ok: false,
          error: { code: "INVALID_REQUEST", message: "POST /api/rpc requires a JSON object with string method" },
        });
        return;
      }
      try {
        const record = isServerControlMethod(body.method.trim())
          ? null
          : resolveTargetRecord({
              workspace: body.workspace,
              workspaceKey: body.workspaceKey,
            });
        const result = await dispatchRpcMethod(body.method, body.params, { record });
        sendJson(res, 200, { ok: true, result });
      } catch (err) {
        const info = serializeError(err);
        const httpStatus =
          err && typeof err.status === "number"
            ? err.status
            : info.rpcCode === -32600 || info.rpcCode === -32602
              ? 400
              : 200;
        sendJson(res, httpStatus, {
          ok: false,
          error: { code: info.code, message: info.message, rpcCode: info.rpcCode },
        });
      }
      return;
    }

    if (pathname.startsWith("/api/")) {
      sendJson(res, 404, { ok: false, error: { code: "NOT_FOUND", message: `Unknown API route: ${pathname}` } });
      return;
    }

    const rawUrl = req.url || "/";
    const qIdx = rawUrl.indexOf("?");
    const hIdx = rawUrl.indexOf("#");
    const pathEnd = qIdx === -1 ? hIdx : hIdx === -1 ? qIdx : Math.min(qIdx, hIdx);
    const rawPathname = pathEnd === -1 ? rawUrl : rawUrl.slice(0, pathEnd);

    if (serveStatic(req, res, rawPathname || "/")) {
      return;
    }

    sendJson(res, 404, { ok: false, error: { code: "NOT_FOUND", message: "Not Found" } });
  }

  function handleHttpUpgrade(req, socket, head) {
    let parsedUrl;
    try {
      parsedUrl = new URL(req.url || "/", `http://${req.headers.host || formatDisplayHost(host)}`);
    } catch {
      sendHttpUpgradeError(socket, 400, "Bad Request", {
        ok: false,
        error: { code: "INVALID_URL", message: "Invalid upgrade URL" },
      });
      return;
    }

    if (parsedUrl.pathname !== "/ws") {
      sendHttpUpgradeError(socket, 404, "Not Found", {
        ok: false,
        error: { code: "NOT_FOUND", message: "WebSocket endpoint is /ws" },
      });
      return;
    }

    if (closing) {
      sendHttpUpgradeError(socket, 503, "Service Unavailable", {
        ok: false,
        error: { code: "SERVER_STOPPING", message: "Server is shutting down" },
      });
      return;
    }

    const auth = authorizeRequest(req, parsedUrl, authConfig, { serverHost: host });
    if (!auth.ok) {
      sendHttpUpgradeError(socket, auth.status, auth.status === 401 ? "Unauthorized" : "Forbidden", {
        ok: false,
        error: { code: auth.code, message: auth.message },
      });
      return;
    }

    let initialRecord;
    try {
      initialRecord = resolveTargetRecord({
        workspace: parsedUrl.searchParams.get("workspace") || undefined,
        workspaceKey: parsedUrl.searchParams.get("workspaceKey") || undefined,
      });
    } catch (err) {
      const info = serializeError(err);
      const status = err && typeof err.status === "number" ? err.status : 400;
      const statusText = status === 403 ? "Forbidden" : status === 401 ? "Unauthorized" : "Bad Request";
      sendHttpUpgradeError(socket, status, statusText, {
        ok: false,
        error: { code: info.code, message: info.message },
      });
      return;
    }

    const conn = handleUpgrade(req, socket, head, { maxPayloadBytes });
    if (!conn) return;

    const client = {
      conn,
      workspaceKey: initialRecord.workspaceKey,
      workspaceKeys: new Set([initialRecord.workspaceKey]),
      subscriptionsByWorkspace: new Map(), // wsKey -> Map<topic, Set<subscriptionId>>
      upstreamTopicsByWorkspace: new Map(), // wsKey -> Map<routingTopic, upstreamTopic>
      subscribingByWorkspace: new Map(), // wsKey -> Set<topic>
    };
    wsClients.add(client);

    conn.onClose(() => cleanupWsClient(client));
    conn.onError(() => {});

    conn.onMessage(async (raw, { isBinary }) => {
      if (isBinary) {
        conn.sendJson({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32600, message: "Binary JSON-RPC frames are not supported" },
        });
        return;
      }

      let msg;
      try {
        msg = JSON.parse(raw);
      } catch {
        conn.sendJson({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32700, message: "Parse error" },
        });
        return;
      }

      if (!msg || typeof msg !== "object" || Array.isArray(msg) || typeof msg.method !== "string" || !msg.method.trim()) {
        conn.sendJson({
          jsonrpc: "2.0",
          id: msg && msg.id !== undefined ? msg.id : null,
          error: { code: -32600, message: "Invalid Request" },
        });
        return;
      }

      const hasId = Object.prototype.hasOwnProperty.call(msg, "id") && msg.id !== undefined;
      try {
        let record = null;
        if (!isServerControlMethod(msg.method.trim())) {
          record = resolveTargetRecord(
            { workspace: msg.workspace, workspaceKey: msg.workspaceKey },
            client.workspaceKey
          );
          client.workspaceKeys.add(record.workspaceKey);
        }
        const result = await dispatchRpcMethod(msg.method, msg.params, { record, client });
        if (hasId) {
          conn.sendJson({ jsonrpc: "2.0", id: msg.id, result: result === undefined ? null : result });
        }
      } catch (err) {
        if (hasId) {
          const info = serializeError(err);
          conn.sendJson({
            jsonrpc: "2.0",
            id: msg.id,
            error: {
              code: info.rpcCode,
              message: info.message,
              data: { code: info.code },
            },
          });
        }
      }
    });
  }

  async function start() {
    if (started && boundAddress) {
      return { ...boundAddress };
    }
    if (closing) {
      throw makeCodedError("Cannot start a stopped server", "SERVER_STOPPED");
    }

    const defaultReal = realpathNearestAncestor(defaultWorkspace);
    if (allowedRoots === "*" || allowedRoots.some((rootReal) => isInsideRoot(rootReal, defaultReal))) {
      ensureWorkspaceRecord(defaultScope);
    }

    httpServer = http.createServer((req, res) => {
      handleHttpRequest(req, res).catch((err) => {
        if (!res.headersSent) {
          const info = serializeError(err);
          sendJson(res, 500, { ok: false, error: { code: info.code, message: info.message } });
        } else {
          res.destroy();
        }
      });
    });

    httpServer.on("upgrade", handleHttpUpgrade);

    await new Promise((resolve, reject) => {
      const onError = (err) => {
        httpServer.removeListener("listening", onListening);
        reject(err);
      };
      const onListening = () => {
        httpServer.removeListener("error", onError);
        resolve();
      };
      httpServer.once("error", onError);
      httpServer.once("listening", onListening);
      httpServer.listen(requestedPort, host);
    });

    const addr = httpServer.address();
    const port = typeof addr === "object" && addr ? addr.port : requestedPort;
    const displayHost = formatDisplayHost(host);
    const url = `http://${displayHost}:${port}`;
    const wsUrl = `ws://${displayHost}:${port}/ws`;

    started = true;
    boundAddress = {
      host,
      port,
      url,
      wsUrl,
      token: authConfig.token,
      authRequired: authConfig.authRequired,
    };
    return { ...boundAddress };
  }

  function stop() {
    if (stopPromise) return stopPromise;
    closing = true;

    stopPromise = (async () => {
      for (const client of Array.from(wsClients)) {
        try {
          client.conn.close(1001, "Server shutting down");
        } catch {}
        try {
          if (client.conn.socket && !client.conn.socket.destroyed) {
            client.conn.socket.destroy();
          }
        } catch {}
        wsClients.delete(client);
      }

      const serverClosePromise = httpServer
        ? new Promise((resolve) => {
            const s = httpServer;
            httpServer = null;
            if (!s.listening) {
              resolve();
              return;
            }
            s.close(() => resolve());
            if (typeof s.closeAllConnections === "function") {
              s.closeAllConnections();
            }
          })
        : Promise.resolve();

      const records = Array.from(workspaces.values());
      workspaces.clear();
      remoteWorkspaceKeys.clear();

      for (const record of records) {
        record.disconnected = true;
        if (typeof record.offNotification === "function") record.offNotification();
        if (typeof record.offStatus === "function") record.offStatus();
        if (typeof record.offTermData === "function") record.offTermData();
        if (typeof record.offTermExit === "function") record.offTermExit();
        record.offNotification = null;
        record.offStatus = null;
        record.offTermData = null;
        record.offTermExit = null;
      }

      await Promise.allSettled(
        records.map((r) => (r.terminalManager ? r.terminalManager.killAll() : Promise.resolve()))
      );
      await Promise.allSettled(
        records.map((r) =>
          r.platformService && typeof r.platformService.dispose === "function"
            ? r.platformService.dispose()
            : Promise.resolve()
        )
      );

      if (ownsPool) {
        await pool.shutdownAll();
      }
      for (const record of records) {
        if (record.lease) {
          record.lease.release();
          record.lease = null;
        }
      }

      await serverClosePromise;
      started = false;
    })();

    return stopPromise;
  }

  return {
    start,
    stop,
    getAddress: () => (boundAddress ? { ...boundAddress } : null),
    getClientCount: () => wsClients.size,
    pool,
  };
}

module.exports = {
  createOpenZCodeServer,
  DEFAULT_MAX_HTTP_BODY_BYTES,
};
