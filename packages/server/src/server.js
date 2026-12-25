"use strict";

const http = require("node:http");
const path = require("node:path");
const { shared, host: hostPkg } = require("./deps");
const { resolveAuthConfig, authorizeRequest } = require("./auth");
const { DEFAULT_MAX_PAYLOAD_BYTES, sendHttpUpgradeError, handleUpgrade } = require("./websocket");
const { resolveDefaultStaticDir, createStaticHandler } = require("./static");
const serverPkg = require("../package.json");

const {
  UNIFIED_PROTOCOL_VERSION,
  PLATFORM_METHODS,
  PLATFORM_METHOD_SET,
  createLocalScope,
  normalizeWorkspacePath,
  workspaceKey: computeWorkspaceKey,
  validateSubscribeParams,
} = shared;

const {
  WorkspaceProcessPool,
  TerminalManager,
  createPlatformService,
  DEFAULT_FORWARDED_NOTIFICATIONS,
} = hostPkg;

const DEFAULT_MAX_HTTP_BODY_BYTES = 4 * 1024 * 1024; // 4 MiB
const FORWARDED_NOTIFICATION_SET = new Set(DEFAULT_FORWARDED_NOTIFICATIONS);

function makeCodedError(message, code, extra = {}) {
  const err = new Error(message);
  err.code = code;
  Object.assign(err, extra);
  return err;
}

function isPlatformOrTerminalMethod(method) {
  return typeof method === "string" && (PLATFORM_METHOD_SET.has(method) || method === "terminal/list");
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
        : code === "METHOD_NOT_FOUND"
          ? -32601
          : code === "INVALID_PARAMS"
            ? -32602
            : -32000;
  return { code, rpcCode, message };
}

function normalizeScopeInput(rawWorkspace, fallbackScope) {
  if (rawWorkspace === undefined || rawWorkspace === null || rawWorkspace === "") {
    return fallbackScope;
  }
  if (typeof rawWorkspace !== "string" || !rawWorkspace.trim() || rawWorkspace.includes("\0")) {
    throw makeCodedError("Invalid workspace path", "INVALID_WORKSPACE");
  }
  const resolved = path.resolve(rawWorkspace.trim());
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
        forwardStderrAsEngineLog: true,
      },
    });

  const allowedKeys = Array.isArray(options.allowedWorkspaces)
    ? new Set(
        options.allowedWorkspaces
          .map((w) => computeWorkspaceKey(createLocalScope(path.resolve(String(w)))))
          .filter(Boolean)
      )
    : null;

  const wsClients = new Set();
  const workspaces = new Map(); // workspaceKey -> workspace runtime record
  let httpServer = null;
  let boundAddress = null;
  let started = false;
  let closing = false;
  let stopPromise = null;

  function assertWorkspaceAllowed(scope) {
    const key = computeWorkspaceKey(scope);
    if (allowedKeys && !allowedKeys.has(key)) {
      throw makeCodedError(`Workspace is not permitted: ${key}`, "WORKSPACE_FORBIDDEN");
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

  function broadcastToWorkspace(wsKey, method, params) {
    const record = workspaces.get(wsKey);
    if (method === "v2/projection") {
      const topic = params && typeof params.topic === "string" ? params.topic.trim() : "";
      if (!topic) return;

      // Route synchronous subscribe snapshots solely to clients currently in v2/subscribe for this topic.
      if (params.type === "snapshot") {
        const subscribing = [];
        for (const client of wsClients) {
          if (client.workspaceKey === wsKey && client.conn.isOpen && client.subscribingTopics.has(topic)) {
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
        if (client.workspaceKey !== wsKey || !client.conn.isOpen) continue;
        if (!client.subscriptions.has(topic)) continue;
        client.conn.sendJson({ jsonrpc: "2.0", method, params });
      }
      return;
    }

    for (const client of wsClients) {
      if (client.workspaceKey !== wsKey) continue;
      if (!client.conn.isOpen) continue;
      client.conn.sendJson({ jsonrpc: "2.0", method, params });
    }
  }

  function ensureWorkspaceRecord(scope) {
    const key = assertWorkspaceAllowed(scope);
    const existing = workspaces.get(key);
    if (existing) return existing;

    const absPath = path.resolve(scope.workspacePath);
    const terminalManager = new TerminalManager({
      workspacePath: absPath,
      ...(options.ptyModule !== undefined ? { ptyModule: options.ptyModule } : {}),
    });

    const offTermData = terminalManager.onData((ev) => {
      broadcastToWorkspace(key, PLATFORM_METHODS.TERMINAL_DATA, ev);
    });
    const offTermExit = terminalManager.onExit((ev) => {
      broadcastToWorkspace(key, "terminal/exit", ev);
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
      scope,
      terminalManager,
      platformService,
      offTermData,
      offTermExit,
      lease: null,
      leasePromise: null,
      offNotification: null,
      offStatus: null,
      seenProjectionKeys: new Set(),
    };
    workspaces.set(key, record);
    return record;
  }

  async function ensureEngineLease(record) {
    if (closing) {
      throw makeCodedError("Server is shutting down", "SERVER_STOPPING");
    }
    if (record.lease) {
      return record.lease;
    }
    if (record.leasePromise) {
      return record.leasePromise;
    }

    const promise = pool
      .acquire(record.scope)
      .then((lease) => {
        if (closing) {
          lease.release();
          throw makeCodedError("Server is shutting down", "SERVER_STOPPING");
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

    if (isPlatformOrTerminalMethod(normalizedMethod)) {
      return record.platformService.call(normalizedMethod, safeParams);
    }

    const lease = await ensureEngineLease(record);

    if (normalizedMethod === "v2/subscribe") {
      const validated = validateSubscribeParams(safeParams);
      if (!validated.ok) {
        throw makeCodedError(validated.error, "INVALID_PARAMS", { rpcCode: -32602 });
      }
      const { topic } = validated.value;
      if (client) {
        // Register before calling handle.subscribe so synchronous snapshot pushes are delivered.
        let subSet = client.subscriptions.get(topic);
        const created = !subSet;
        if (!subSet) {
          subSet = new Set();
          client.subscriptions.set(topic, subSet);
        }
        client.subscribingTopics.add(topic);
        try {
          const result = await lease.handle.subscribe(validated.value);
          if (result && typeof result.subscriptionId === "string" && result.subscriptionId.trim()) {
            subSet.add(result.subscriptionId.trim());
          }
          return result;
        } catch (err) {
          if (created && subSet.size === 0) {
            client.subscriptions.delete(topic);
          }
          throw err;
        } finally {
          client.subscribingTopics.delete(topic);
        }
      }
      return lease.handle.subscribe(validated.value);
    }

    if (normalizedMethod === "v2/unsubscribe") {
      const topic = typeof safeParams.topic === "string" ? safeParams.topic.trim() : "";
      if (!topic) {
        throw makeCodedError("topic must be a non-empty string", "INVALID_PARAMS", { rpcCode: -32602 });
      }
      if (client) {
        const requestedSubId =
          typeof safeParams.subscriptionId === "string" && safeParams.subscriptionId.trim()
            ? safeParams.subscriptionId.trim()
            : null;
        const subSet = client.subscriptions.get(topic);
        if (!subSet) {
          return { ok: true, removed: 0 };
        }
        if (requestedSubId) {
          subSet.delete(requestedSubId);
          if (subSet.size === 0) client.subscriptions.delete(topic);
          return lease.handle.unsubscribe({ topic, subscriptionId: requestedSubId });
        }
        // Unsubscribe only this client's subscriptionIds so sibling clients remain subscribed.
        const ids = Array.from(subSet);
        client.subscriptions.delete(topic);
        if (ids.length === 0) {
          const anyOtherSubscribed = Array.from(wsClients).some(
            (c) => c !== client && c.workspaceKey === record.workspaceKey && c.subscriptions.has(topic)
          );
          if (!anyOtherSubscribed) {
            return lease.handle.unsubscribe({ topic });
          }
          return { ok: true, removed: 0 };
        }
        let removed = 0;
        for (const id of ids) {
          const res = await lease.handle.unsubscribe({ topic, subscriptionId: id });
          if (res && typeof res.removed === "number") removed += res.removed;
        }
        return { ok: true, removed };
      }
      return lease.handle.unsubscribe(safeParams);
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
      return lease.handle.snapshot(topic || sessionId);
    }

    // Pass through legacy RPC methods (session/*, config/*, mcp/*, checkpoint/*, sandbox/*, etc.).
    return lease.handle.request(normalizedMethod, safeParams);
  }

  function cleanupWsClient(client) {
    if (!wsClients.delete(client)) return;
    const record = workspaces.get(client.workspaceKey);
    const entries = Array.from(client.subscriptions.entries());
    client.subscriptions.clear();
    client.subscribingTopics.clear();
    if (!record || !record.lease || !record.lease.handle || !record.lease.handle.isReady) {
      return;
    }
    // Only unsubscribe this client's individual subscriptionIds; never shut down the workspace engine.
    for (const [topic, subIds] of entries) {
      for (const subId of subIds) {
        Promise.resolve(record.lease.handle.unsubscribe({ topic, subscriptionId: subId })).catch(() => {});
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
      const auth = authorizeRequest(req, parsedUrl, authConfig);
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
      const auth = authorizeRequest(req, parsedUrl, authConfig);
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
        const record = resolveTargetRecord({
          workspace: body.workspace,
          workspaceKey: body.workspaceKey,
        });
        const result = await dispatchRpcMethod(body.method, body.params, { record });
        sendJson(res, 200, { ok: true, result });
      } catch (err) {
        const info = serializeError(err);
        sendJson(res, 200, { ok: false, error: { code: info.code, message: info.message } });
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

    const auth = authorizeRequest(req, parsedUrl, authConfig);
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
      sendHttpUpgradeError(socket, 400, "Bad Request", {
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
      subscriptions: new Map(), // topic -> Set<subscriptionId>
      subscribingTopics: new Set(),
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
        const record = resolveTargetRecord(
          { workspace: msg.workspace, workspaceKey: msg.workspaceKey },
          client.workspaceKey
        );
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

    ensureWorkspaceRecord(defaultScope);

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

      for (const record of records) {
        if (typeof record.offNotification === "function") record.offNotification();
        if (typeof record.offStatus === "function") record.offStatus();
        if (typeof record.offTermData === "function") record.offTermData();
        if (typeof record.offTermExit === "function") record.offTermExit();
        record.offNotification = null;
        record.offStatus = null;
        record.offTermData = null;
        record.offTermExit = null;
      }

      await Promise.allSettled(records.map((r) => r.terminalManager.killAll()));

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
