import {
  APP_CONTROL_METHOD_SET,
  LOCAL_PLATFORM_METHODS,
  applyProjectionFrame,
  isChannelsControlMethod,
  isRemoteControlMethod,
  type ProjectionFrame,
  type ProjectionSnapshot,
  type SubscribeProfile,
} from "../lib/shared";
import type { EngineStatus } from "../types";
import type { ElectronOpenZCodeBridge, Unsubscribe } from "../env";

export type TransportMode = "electron" | "web";

export type ClientEventMap = {
  projection: { topic: string; snapshot: ProjectionSnapshot; frame: ProjectionFrame };
  "session/event": { sessionId: string; event: Record<string, unknown> };
  "mcp/status": Record<string, unknown>;
  "automation/status": Record<string, unknown>;
  [LOCAL_PLATFORM_METHODS.TERMINAL_DATA]: { terminalId: string; data: string };
  [LOCAL_PLATFORM_METHODS.TERMINAL_EXIT]: { terminalId: string; code: number | null; signal: string | null };
  "engine/log": { message?: string; workspace?: string; stream?: string };
  "engine/status": EngineStatus;
  connection: { connected: boolean; mode: TransportMode; attempt: number; error?: string };
};

export type ClientEventName = keyof ClientEventMap;

export interface WebSocketLike {
  readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  onclose: ((ev: { code?: number; reason?: string }) => void) | null;
}

export interface LocationLike {
  protocol: string;
  host: string;
  origin: string;
  search: string;
}

export interface OpenZCodeClientOptions {
  mode?: TransportMode;
  bridge?: ElectronOpenZCodeBridge | null;
  baseUrl?: string;
  token?: string | null;
  location?: LocationLike;
  fetchImpl?: typeof fetch;
  WebSocketImpl?: new (url: string) => WebSocketLike;
  maxReconnectDelayMs?: number;
  baseReconnectDelayMs?: number;
  autoReconnect?: boolean;
}

interface ActiveSubscription {
  topic: string;
  profile: SubscribeProfile;
  subscriptionId?: string;
}

export interface SubscribeTopicOptions {
  profile?: SubscribeProfile;
  /** When true, subscription failure drops the topic cleanly without throwing or retrying on reconnect. */
  optional?: boolean;
}

export interface OpenZCodeClient {
  readonly mode: TransportMode;
  readonly token: string | null;
  connect(): void;
  disconnect(): void;
  invoke<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T>;
  subscribeTopic(topic: string, options?: SubscribeTopicOptions): Promise<ProjectionSnapshot | null>;
  unsubscribeTopic(topic: string): Promise<void>;
  getSnapshot(topic: string): ProjectionSnapshot | null;
  clearSnapshot(topic: string): void;
  setActiveWorkspaceKey?(workspaceKey: string | null): void;
  getActiveWorkspaceKey?(): string | null;
  handleProjectionFrame(frame: ProjectionFrame): { status: "applied" | "ignored_stale" | "need_resync"; snapshot: ProjectionSnapshot | null };
  on<K extends ClientEventName>(event: K, listener: (payload: ClientEventMap[K]) => void): Unsubscribe;
  getHealth(): Promise<{ ok: boolean }>;
  getInfo(): Promise<Record<string, unknown>>;
}

const WS_OPEN = 1;
const NOTIFICATION_EVENTS = new Set<string>([
  "v2/projection",
  "session/event",
  "mcp/status",
  "automation/status",
  LOCAL_PLATFORM_METHODS.TERMINAL_DATA,
  LOCAL_PLATFORM_METHODS.TERMINAL_EXIT,
  "engine/log",
  "engine/status",
]);

/**
 * Extract auth token from URL query string (`?token=...`).
 */
export function extractTokenFromSearch(search: string | null | undefined): string | null {
  if (!search) return null;
  try {
    const params = new URLSearchParams(search.startsWith("?") ? search : `?${search}`);
    const token = params.get("token");
    return token && token.trim() ? token.trim() : null;
  } catch {
    return null;
  }
}

/**
 * Detect whether the UI runs inside Electron Desktop (preload bridge) or Web browser.
 */
export function detectTransportMode(bridge?: ElectronOpenZCodeBridge | null): TransportMode {
  const candidate = bridge !== undefined ? bridge : typeof window !== "undefined" ? window.openzcode : null;
  if (candidate && typeof candidate.invoke === "function") {
    return "electron";
  }
  return "web";
}

/**
 * Build WebSocket URL from current HTTP(S) origin/baseUrl and optional auth token.
 */
export function buildWebSocketUrl(locationLike: LocationLike, token?: string | null, baseUrl?: string): string {
  let wsBase: string;
  if (baseUrl) {
    const normalized = baseUrl.replace(/\/+$/, "");
    wsBase = normalized.replace(/^https:/i, "wss:").replace(/^http:/i, "ws:");
  } else {
    const proto = locationLike.protocol === "https:" ? "wss:" : "ws:";
    wsBase = `${proto}//${locationLike.host}`;
  }
  const url = `${wsBase}/ws`;
  if (token && token.trim()) {
    return `${url}?token=${encodeURIComponent(token.trim())}`;
  }
  return url;
}

/**
 * Compute capped exponential backoff delay for WebSocket reconnection.
 */
export function computeReconnectDelayMs(
  attempt: number,
  baseDelayMs = 500,
  maxDelayMs = 15_000
): number {
  const exp = Math.max(0, Math.min(attempt, 10));
  return Math.min(maxDelayMs, baseDelayMs * Math.pow(2, exp));
}

function toCodedError(err: unknown, fallbackMessage: string): Error {
  const rec = err && typeof err === "object" ? (err as Record<string, unknown>) : null;
  const message =
    typeof err === "string"
      ? err
      : rec && typeof rec.message === "string"
        ? rec.message
        : fallbackMessage;
  const out = new Error(message) as Error & { code?: unknown };
  if (rec) {
    const dataRec =
      rec.data && typeof rec.data === "object" ? (rec.data as Record<string, unknown>) : null;
    if (dataRec && "code" in dataRec && dataRec.code !== undefined) {
      out.code = dataRec.code;
    } else if ("code" in rec && rec.code !== undefined) {
      out.code = rec.code;
    }
  }
  return out;
}

function unwrapRpcResponse<T>(data: unknown): T {
  if (data && typeof data === "object") {
    const rec = data as Record<string, unknown>;
    if (rec.ok === false) {
      throw toCodedError(rec.error, "RPC request failed");
    }
    if (rec.ok === true && "result" in rec) {
      return rec.result as T;
    }
    if ("error" in rec && rec.error) {
      throw toCodedError(rec.error, "RPC error");
    }
    if ("result" in rec && "jsonrpc" in rec) {
      return rec.result as T;
    }
  }
  return data as T;
}

function extractSnapshotFromSubscribeResult(
  topic: string,
  res: unknown
): ProjectionFrame | ProjectionSnapshot | null {
  if (!res || typeof res !== "object") return null;
  const rec = res as Record<string, unknown>;
  if (rec.type === "snapshot" && rec.snapshot && typeof rec.snapshot === "object") {
    return rec as unknown as ProjectionFrame;
  }
  if (rec.snapshot && typeof rec.snapshot === "object") {
    const snap = rec.snapshot as ProjectionSnapshot;
    const logEpoch =
      typeof rec.logEpoch === "number"
        ? rec.logEpoch
        : typeof snap.logEpoch === "number"
          ? snap.logEpoch
          : 0;
    const seq =
      typeof rec.seq === "number"
        ? rec.seq
        : typeof snap.seq === "number"
          ? snap.seq
          : 0;
    const revision =
      typeof rec.revision === "number"
        ? rec.revision
        : typeof snap.revision === "number"
          ? snap.revision
          : 0;
    return {
      type: "snapshot",
      protocolVersion: "2.0",
      topic,
      logEpoch,
      seq,
      revision,
      snapshot: snap,
    };
  }
  return null;
}

/**
 * Create the unified transport client that abstracts Electron IPC and Web HTTP+WebSocket modes.
 */
export function createOpenZCodeClient(options: OpenZCodeClientOptions = {}): OpenZCodeClient {
  const bridge =
    options.bridge !== undefined
      ? options.bridge
      : typeof window !== "undefined"
        ? window.openzcode ?? null
        : null;
  const mode = options.mode ?? detectTransportMode(bridge);
  const loc: LocationLike =
    options.location ??
    (typeof window !== "undefined" && window.location
      ? {
          protocol: window.location.protocol,
          host: window.location.host,
          origin: window.location.origin,
          search: window.location.search,
        }
      : {
          protocol: "http:",
          host: "127.0.0.1:4310",
          origin: "http://127.0.0.1:4310",
          search: "",
        });
  const token =
    options.token !== undefined ? options.token : extractTokenFromSearch(loc.search);
  const baseUrl = (options.baseUrl ?? "").replace(/\/+$/, "");
  const fetchImpl = options.fetchImpl ?? (typeof fetch === "function" ? fetch.bind(globalThis) : undefined);
  const WebSocketImpl =
    options.WebSocketImpl ??
    (typeof WebSocket !== "undefined"
      ? (WebSocket as unknown as new (url: string) => WebSocketLike)
      : undefined);
  const baseReconnectDelayMs = options.baseReconnectDelayMs ?? 500;
  const maxReconnectDelayMs = options.maxReconnectDelayMs ?? 15_000;
  const autoReconnect = options.autoReconnect ?? true;

  const listeners = new Map<ClientEventName, Set<(payload: unknown) => void>>();
  const snapshots = new Map<string, ProjectionSnapshot>();
  const activeSubs = new Map<string, ActiveSubscription>();
  const resyncInFlight = new Map<string, Promise<ProjectionSnapshot | null>>();
  const bridgeCleanups: Unsubscribe[] = [];

  let ws: WebSocketLike | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let reconnectAttempt = 0;
  let manuallyClosed = false;
  let connected = mode === "electron";
  let activeWorkspaceKey: string | null = null;
  let nextRpcId = 1;
  const pendingWsRpc = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout> }
  >();

  function workspaceRoutingField(method: string): Record<string, string> {
    if (!activeWorkspaceKey) return {};
    if (
      isRemoteControlMethod(method) ||
      isChannelsControlMethod(method) ||
      APP_CONTROL_METHOD_SET.has(method)
    ) {
      return {};
    }
    return { workspaceKey: activeWorkspaceKey };
  }

  function emit<K extends ClientEventName>(event: K, payload: ClientEventMap[K]): void {
    const set = listeners.get(event);
    if (!set || set.size === 0) return;
    for (const cb of set) {
      try {
        cb(payload);
      } catch {
        // Keep transport dispatch resilient if a subscriber throws.
      }
    }
  }

  function on<K extends ClientEventName>(
    event: K,
    listener: (payload: ClientEventMap[K]) => void
  ): Unsubscribe {
    let set = listeners.get(event);
    if (!set) {
      set = new Set();
      listeners.set(event, set);
    }
    const wrapped = listener as (payload: unknown) => void;
    set.add(wrapped);
    return () => {
      set?.delete(wrapped);
    };
  }

  function authHeaders(): Record<string, string> {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }
    return headers;
  }

  async function invokeHttp<T>(method: string, params: Record<string, unknown>): Promise<T> {
    if (!fetchImpl) {
      throw new Error("fetch is not available in this environment");
    }
    const url = `${baseUrl}/api/rpc`;
    const res = await fetchImpl(url, {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ method, params, ...workspaceRoutingField(method) }),
    });
    const text = await res.text();
    let parsed: unknown = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}: ${text || res.statusText}`);
      }
      throw new Error("Invalid JSON response from /api/rpc");
    }
    if (!res.ok) {
      return unwrapRpcResponse<T>(
        parsed && typeof parsed === "object"
          ? parsed
          : { ok: false, error: { code: res.status, message: `HTTP ${res.status}` } }
      );
    }
    return unwrapRpcResponse<T>(parsed);
  }

  function invokeWs<T>(method: string, params: Record<string, unknown>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      if (!ws || ws.readyState !== WS_OPEN) {
        reject(new Error("WebSocket is not open"));
        return;
      }
      const id = nextRpcId++;
      const timer = setTimeout(() => {
        pendingWsRpc.delete(id);
        reject(new Error(`WebSocket RPC timeout: ${method}`));
      }, 30_000);
      pendingWsRpc.set(id, {
        resolve: resolve as (v: unknown) => void,
        reject,
        timer,
      });
      try {
        ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params, ...workspaceRoutingField(method) }));
      } catch (err) {
        clearTimeout(timer);
        pendingWsRpc.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  async function invoke<T = unknown>(
    method: string,
    params: Record<string, unknown> = {}
  ): Promise<T> {
    if (mode === "electron") {
      if (!bridge) throw new Error("Electron preload bridge window.openzcode is unavailable");
      return (await bridge.invoke(method, params)) as T;
    }
    // Prefer WebSocket when connected for streaming/bidirectional parity, fallback to HTTP /api/rpc.
    if (ws && ws.readyState === WS_OPEN) {
      try {
        return await invokeWs<T>(method, params);
      } catch (err) {
        const msg = err instanceof Error ? err.message : "";
        if (msg.includes("not open") || msg.includes("closed")) {
          return invokeHttp<T>(method, params);
        }
        throw err;
      }
    }
    return invokeHttp<T>(method, params);
  }

  function triggerResync(topic: string): Promise<ProjectionSnapshot | null> {
    const existing = resyncInFlight.get(topic);
    if (existing) return existing;
    const sub = activeSubs.get(topic);
    const profile: SubscribeProfile =
      sub?.profile ?? (mode === "electron" ? "desktop-continuous" : "web-remote-replayable");
    const promise = (async () => {
      try {
        // Omitting baseSeq / baseLogEpoch forces the server to emit a fresh authoritative snapshot.
        const res = await invoke<Record<string, unknown>>("v2/subscribe", { topic, profile });
        if (res && typeof res.subscriptionId === "string" && sub) {
          sub.subscriptionId = res.subscriptionId;
        }
        const extracted = extractSnapshotFromSubscribeResult(topic, res);
        if (extracted) {
          if ("type" in extracted && extracted.type === "snapshot") {
            const applied = applyProjectionFrame(snapshots.get(topic) ?? null, extracted);
            if (applied.status === "applied" && applied.snapshot) {
              snapshots.set(topic, applied.snapshot);
              emit("projection", { topic, snapshot: applied.snapshot, frame: extracted });
              return applied.snapshot;
            }
          }
        }
        return snapshots.get(topic) ?? null;
      } catch {
        return snapshots.get(topic) ?? null;
      } finally {
        resyncInFlight.delete(topic);
      }
    })();
    resyncInFlight.set(topic, promise);
    return promise;
  }

  function handleProjectionFrame(frame: ProjectionFrame): {
    status: "applied" | "ignored_stale" | "need_resync";
    snapshot: ProjectionSnapshot | null;
  } {
    if (!frame || typeof frame !== "object" || typeof frame.topic !== "string") {
      return { status: "ignored_stale", snapshot: null };
    }
    const current = snapshots.get(frame.topic) ?? null;
    const result = applyProjectionFrame(current, frame);
    if (result.status === "applied" && result.snapshot) {
      snapshots.set(frame.topic, result.snapshot);
      emit("projection", { topic: frame.topic, snapshot: result.snapshot, frame });
      return { status: "applied", snapshot: result.snapshot };
    }
    if (result.status === "need_resync") {
      // Drop stale gap baseline only by requesting a fresh snapshot (without baseSeq).
      void triggerResync(frame.topic);
      return { status: "need_resync", snapshot: current };
    }
    return { status: "ignored_stale", snapshot: current };
  }

  function handleNotification(method: string, params: unknown): void {
    switch (method) {
      case "v2/projection":
        handleProjectionFrame(params as ProjectionFrame);
        break;
      case "session/event":
        emit("session/event", params as ClientEventMap["session/event"]);
        break;
      case "mcp/status":
        emit("mcp/status", (params as Record<string, unknown>) || {});
        break;
      case "automation/status":
        emit("automation/status", (params as Record<string, unknown>) || {});
        break;
      case LOCAL_PLATFORM_METHODS.TERMINAL_DATA:
        emit(LOCAL_PLATFORM_METHODS.TERMINAL_DATA, params as ClientEventMap[typeof LOCAL_PLATFORM_METHODS.TERMINAL_DATA]);
        break;
      case LOCAL_PLATFORM_METHODS.TERMINAL_EXIT:
        emit(LOCAL_PLATFORM_METHODS.TERMINAL_EXIT, params as ClientEventMap[typeof LOCAL_PLATFORM_METHODS.TERMINAL_EXIT]);
        break;
      case "engine/log":
        emit("engine/log", (params as ClientEventMap["engine/log"]) || {});
        break;
      case "engine/status":
        emit("engine/status", (params as EngineStatus) || { state: "ready" });
        break;
      default:
        break;
    }
  }

  async function resubscribeAll(): Promise<void> {
    for (const sub of activeSubs.values()) {
      const current = snapshots.get(sub.topic);
      const params: Record<string, unknown> = {
        topic: sub.topic,
        profile: sub.profile,
      };
      if (current && typeof current.logEpoch === "number" && typeof current.seq === "number") {
        params.baseLogEpoch = current.logEpoch;
        params.baseSeq = current.seq;
      }
      try {
        const res = await invoke<Record<string, unknown>>("v2/subscribe", params);
        if (res && typeof res.subscriptionId === "string") {
          sub.subscriptionId = res.subscriptionId;
        }
        const extracted = extractSnapshotFromSubscribeResult(sub.topic, res);
        if (extracted && "type" in extracted && extracted.type === "snapshot") {
          handleProjectionFrame(extracted);
        }
      } catch {
        // Fallback to clean full resync without baseSeq if replay fails.
        void triggerResync(sub.topic);
      }
    }
  }

  function rejectPendingWs(reason: string): void {
    for (const [id, entry] of pendingWsRpc.entries()) {
      clearTimeout(entry.timer);
      entry.reject(new Error(reason));
      pendingWsRpc.delete(id);
    }
  }

  function scheduleReconnect(): void {
    if (manuallyClosed || !autoReconnect || mode !== "web" || reconnectTimer) return;
    const delay = computeReconnectDelayMs(reconnectAttempt, baseReconnectDelayMs, maxReconnectDelayMs);
    reconnectAttempt += 1;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      openWebSocket();
    }, delay);
  }

  function openWebSocket(): void {
    if (mode !== "web" || manuallyClosed || !WebSocketImpl) return;
    if (ws && (ws.readyState === 0 || ws.readyState === WS_OPEN)) return;

    const wsUrl = buildWebSocketUrl(loc, token, baseUrl || undefined);
    const socket = new WebSocketImpl(wsUrl);
    ws = socket;

    socket.onopen = () => {
      connected = true;
      const attempt = reconnectAttempt;
      reconnectAttempt = 0;
      emit("connection", { connected: true, mode, attempt });
      emit("engine/status", { state: "ready" });
      if (activeSubs.size > 0) {
        void resubscribeAll();
      }
    };

    socket.onmessage = (ev) => {
      let msg: unknown;
      try {
        msg = typeof ev.data === "string" ? JSON.parse(ev.data) : ev.data;
      } catch {
        return;
      }
      if (!msg || typeof msg !== "object") return;
      const rec = msg as Record<string, unknown>;

      // JSON-RPC response
      if (typeof rec.id === "number" && pendingWsRpc.has(rec.id)) {
        const pending = pendingWsRpc.get(rec.id)!;
        pendingWsRpc.delete(rec.id);
        clearTimeout(pending.timer);
        if (rec.error) {
          pending.reject(toCodedError(rec.error, "WebSocket RPC error"));
        } else {
          pending.resolve(rec.result);
        }
        return;
      }

      // JSON-RPC notification
      if (typeof rec.method === "string" && NOTIFICATION_EVENTS.has(rec.method)) {
        handleNotification(rec.method, rec.params);
      }
    };

    socket.onerror = () => {
      emit("connection", {
        connected: false,
        mode,
        attempt: reconnectAttempt,
        error: "WebSocket connection error",
      });
    };

    socket.onclose = () => {
      if (ws === socket) ws = null;
      connected = false;
      rejectPendingWs("WebSocket closed");
      emit("connection", { connected: false, mode, attempt: reconnectAttempt });
      if (!manuallyClosed) {
        emit("engine/status", { state: "restarting", message: "连接断开，重连中…" });
        scheduleReconnect();
      }
    };
  }

  function attachElectronBridge(): void {
    if (!bridge || bridgeCleanups.length > 0) return;
    if (bridge.onProjection) {
      bridgeCleanups.push(bridge.onProjection((frame) => handleNotification("v2/projection", frame)));
    }
    if (bridge.onEvent) {
      bridgeCleanups.push(bridge.onEvent((payload) => handleNotification("session/event", payload)));
    }
    if (bridge.onStatus) {
      bridgeCleanups.push(bridge.onStatus((status) => handleNotification("engine/status", status)));
    }
    if (bridge.onMcpStatus) {
      bridgeCleanups.push(bridge.onMcpStatus((payload) => handleNotification("mcp/status", payload)));
    }
    if (bridge.onAutomationStatus) {
      bridgeCleanups.push(
        bridge.onAutomationStatus((payload) => handleNotification("automation/status", payload))
      );
    }
    if (bridge.onLog) {
      bridgeCleanups.push(bridge.onLog((payload) => handleNotification("engine/log", payload)));
    }
    if (bridge.onTerminalData) {
      bridgeCleanups.push(
        bridge.onTerminalData((payload) => handleNotification(LOCAL_PLATFORM_METHODS.TERMINAL_DATA, payload))
      );
    }
    if (bridge.onTerminalExit) {
      bridgeCleanups.push(
        bridge.onTerminalExit((payload) => handleNotification(LOCAL_PLATFORM_METHODS.TERMINAL_EXIT, payload))
      );
    }
  }

  function connect(): void {
    manuallyClosed = false;
    if (mode === "electron") {
      attachElectronBridge();
      connected = true;
      emit("connection", { connected: true, mode, attempt: 0 });
      return;
    }
    openWebSocket();
  }

  function disconnect(): void {
    manuallyClosed = true;
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    rejectPendingWs("Client disconnected");
    if (ws) {
      try {
        ws.close(1000, "client disconnect");
      } catch {
        // Ignore close errors.
      }
      ws = null;
    }
    while (bridgeCleanups.length > 0) {
      const fn = bridgeCleanups.pop();
      try {
        fn?.();
      } catch {
        // Ignore cleanup errors.
      }
    }
    connected = false;
  }

  async function subscribeTopic(
    topic: string,
    subOpts?: SubscribeTopicOptions
  ): Promise<ProjectionSnapshot | null> {
    const profile: SubscribeProfile =
      subOpts?.profile ?? (mode === "electron" ? "desktop-continuous" : "web-remote-replayable");
    const entry: ActiveSubscription = { topic, profile };
    activeSubs.set(topic, entry);

    let failed = false;
    const res = await invoke<Record<string, unknown>>("v2/subscribe", { topic, profile }).catch(
      () => {
        failed = true;
        return null;
      }
    );
    if (failed && subOpts?.optional) {
      if (activeSubs.get(topic) === entry) {
        activeSubs.delete(topic);
      }
      return null;
    }
    if (activeSubs.get(topic) !== entry) {
      return null;
    }
    if (res && typeof res.subscriptionId === "string") {
      entry.subscriptionId = res.subscriptionId;
    }
    const extracted = extractSnapshotFromSubscribeResult(topic, res);
    if (extracted && "type" in extracted && extracted.type === "snapshot") {
      const applied = handleProjectionFrame(extracted);
      return applied.snapshot;
    }
    return snapshots.get(topic) ?? null;
  }

  async function unsubscribeTopic(topic: string): Promise<void> {
    const existing = activeSubs.get(topic);
    activeSubs.delete(topic);
    if (!existing) return;
    await invoke("v2/unsubscribe", {
      topic,
      ...(existing.subscriptionId ? { subscriptionId: existing.subscriptionId } : {}),
    }).catch(() => {});
  }

  async function getHealth(): Promise<{ ok: boolean }> {
    if (mode === "electron") return { ok: connected };
    if (!fetchImpl) return { ok: false };
    const res = await fetchImpl(`${baseUrl}/api/health`, { headers: authHeaders() });
    if (!res.ok) return { ok: false };
    return (await res.json()) as { ok: boolean };
  }

  async function getInfo(): Promise<Record<string, unknown>> {
    if (mode === "electron") {
      return invoke<Record<string, unknown>>(LOCAL_PLATFORM_METHODS.APP_STATE);
    }
    if (!fetchImpl) throw new Error("fetch unavailable");
    const res = await fetchImpl(`${baseUrl}/api/info`, { headers: authHeaders() });
    if (!res.ok) throw new Error(`GET /api/info failed: HTTP ${res.status}`);
    return (await res.json()) as Record<string, unknown>;
  }

  return {
    mode,
    token,
    connect,
    disconnect,
    invoke,
    subscribeTopic,
    unsubscribeTopic,
    getSnapshot: (topic: string) => snapshots.get(topic) ?? null,
    clearSnapshot: (topic: string) => {
      snapshots.delete(topic);
    },
    setActiveWorkspaceKey: (wsKey: string | null) => {
      activeWorkspaceKey = typeof wsKey === "string" && wsKey.trim() ? wsKey.trim() : null;
    },
    getActiveWorkspaceKey: () => activeWorkspaceKey,
    handleProjectionFrame,
    on,
    getHealth,
    getInfo,
  };
}
