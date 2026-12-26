import type { Server } from "node:http";

export const BINDINGS_FILENAME: string;
export const DEFAULT_PAIRING_TTL_MS: number;
export const DEFAULT_PAIRING_MAX_ATTEMPTS: number;
export const DEFAULT_PAIRING_LENGTH: number;
export const DEFAULT_THROTTLE_MS: number;
export const SUBSCRIBE_PROFILE: "web-remote-replayable";
export const DEFAULT_MAX_WEBHOOK_BODY_BYTES: number;
export const DEFAULT_SERVER_URL: string;
export const DEFAULT_CONFIG_DIR: string;
export const HELP_TEXT: string;
export const CLI_HELP_TEXT: string;

export const CHANNEL_MAX_LENGTHS: Readonly<{
  telegram: number;
  feishu: number;
  wechat: number;
  default: number;
  [channel: string]: number;
}>;

export interface ChannelBinding {
  channel: string;
  userId: string;
  chatId: string;
  pairedAt: number;
}

export interface PairingCodeRecord {
  code: string;
  expiresAt: number;
  ttlMs: number;
  maxAttempts: number;
  channel: string | null;
}

export interface PairResult {
  ok: boolean;
  binding?: ChannelBinding;
  reason?:
    | "invalid_identity"
    | "rate_limited"
    | "invalid_code"
    | "channel_mismatch"
    | "expired"
    | "max_attempts_exceeded";
}

export interface ChannelAuthStoreOptions {
  configDir?: string;
  filePath?: string;
  allowedUsers?: Iterable<string>;
  allowedChats?: Iterable<string>;
  pairingTtlMs?: number;
  pairingMaxAttempts?: number;
  userMaxFailedAttempts?: number;
  userWindowMs?: number;
  now?: () => number;
}

export function sha256Buffer(value: string): Buffer;
export function safeEqualString(provided: string, expected: string): boolean;
export function safeEqualDigest(candidate: string, expectedDigest: Buffer): boolean;
export function generatePairingCode(length?: number): string;
export function normalizePairingCode(code: string): string;

export interface ChannelStatusBinding {
  channel: string;
  userId: string;
  chatId: string;
  sessionId?: string;
  boundAt: number;
}

export interface ChannelAuthStatus {
  bindingCount: number;
  bindings: ChannelStatusBinding[];
  activePairingCount: number;
}

export class ChannelAuthStore {
  readonly configDir: string | null;
  readonly filePath: string | null;
  constructor(options?: ChannelAuthStoreOptions);
  load(): void;
  save(): void;
  generatePairingCode(options?: {
    ttlMs?: number;
    maxAttempts?: number;
    length?: number;
    channel?: string | null;
  }): PairingCodeRecord;
  pair(input: { code: string; channel: string; userId: string; chatId: string }): PairResult;
  bind(input: { channel: string; userId: string; chatId: string; pairedAt?: number }): ChannelBinding;
  unbind(input: { channel: string; userId: string; chatId: string }): boolean;
  isAuthorized(input?: { channel?: string; userId?: string; chatId?: string }): boolean;
  getActiveSession(channel: string, chatId: string): string | null;
  setActiveSession(channel: string, chatId: string, sessionId: string | null): void;
  listBindings(): ChannelBinding[];
  getStatus(): ChannelAuthStatus;
  getSessionRoutes(): Array<{ channel: string; chatId: string; sessionId: string }>;
}

export interface InteractionButton {
  label: string;
  action: "approve";
  interactionId: string;
  kind: string;
  allow: boolean;
  callbackData: string;
}

export interface InteractionCard {
  text: string;
  buttons: InteractionButton[];
  interactionId: string;
  kind: string;
}

export function splitMessage(text: string, maxLen?: number): string[];
export function formatProjectionCard(
  snapshot: Record<string, unknown> | null | undefined,
  options?: { maxBodyLen?: number }
): string;
export function formatInteractionCard(
  interaction: Record<string, unknown>,
  options?: { sessionId?: string }
): InteractionCard;
export function buildInteractionButtons(interaction: Record<string, unknown>): InteractionButton[];

export class ProjectionThrottler {
  constructor(options?: {
    throttleMs?: number;
    now?: () => number;
    onFlush?: (key: string, snapshot: unknown) => void;
  });
  push(key: string, snapshot: unknown, options?: { immediate?: boolean }): boolean;
  flush(key?: string): void;
  clear(key?: string): void;
  dispose(): void;
}

export interface ServerChannelBridgeOptions {
  serverUrl: string;
  token?: string;
  clientId?: string;
  workspace?: string;
  workspaceKey?: string;
  useWebSocket?: boolean;
  reconnectBaseMs?: number;
  reconnectMaxMs?: number;
  jitter?: boolean;
  rpcTimeoutMs?: number;
  fetchImpl?: typeof fetch;
  WebSocketImpl?: typeof WebSocket | null;
  onProjection?: (sessionId: string, snapshot: Record<string, unknown>, frame: Record<string, unknown>) => unknown;
  onInteraction?: (sessionId: string, interaction: Record<string, unknown>, snapshot: Record<string, unknown>) => unknown;
  onStatus?: (status: unknown) => unknown;
  onError?: (err: unknown) => unknown;
}

export function normalizeServerUrl(rawUrl: string): string;
export function buildWsUrl(
  serverUrl: string,
  options?: { token?: string | null; workspace?: string | null; workspaceKey?: string | null }
): string;

export class ServerChannelBridge {
  readonly serverUrl: string;
  readonly isWebSocketConnected: boolean;
  readonly transportMode: "ws" | "http";
  onProjection: (sessionId: string, snapshot: Record<string, unknown>, frame: Record<string, unknown>) => unknown;
  onInteraction: (sessionId: string, interaction: Record<string, unknown>, snapshot: Record<string, unknown>) => unknown;
  constructor(options: ServerChannelBridgeOptions);
  connect(): Promise<{ mode: "ws" | "http" }>;
  rpc(method: string, params?: Record<string, unknown>): Promise<unknown>;
  subscribeSession(sessionId: string): Promise<unknown>;
  unsubscribeSession(sessionId: string): Promise<unknown>;
  pollSnapshot(sessionId: string): Promise<Record<string, unknown> | null>;
  getCachedSnapshot(sessionId: string): Record<string, unknown> | null;
  findSessionByInteractionId(interactionId: string): string | null;
  sendCommand(type: string, sessionId: string, payload?: Record<string, unknown>): Promise<unknown>;
  createSession(options?: {
    title?: string;
    mode?: string;
    effort?: string;
    model?: string;
    providerId?: string;
  }): Promise<{ ack: unknown; sessionId: string }>;
  listSessions(): Promise<Array<{ id: string; title?: string; [key: string]: unknown }>>;
  sendText(sessionId: string, text: string, options?: { mode?: string; effort?: string }): Promise<unknown>;
  stop(sessionId: string): Promise<unknown>;
  switchMode(sessionId: string, mode: string): Promise<unknown>;
  setGoal(sessionId: string, goal: unknown): Promise<unknown>;
  resolveInteraction(sessionId: string, payload: Record<string, unknown>): Promise<unknown>;
  disconnect(): void;
  close(): void;
}

export interface InboundMessage {
  channel: string;
  msgId?: string;
  userId?: string;
  chatId: string;
  text?: string;
  sendReplies?: boolean;
  interactionAction?: {
    interactionId: string;
    kind?: "permission" | "question" | "plan";
    allow?: boolean;
    always?: boolean;
    answer?: string;
    answers?: string[];
    cancelled?: boolean;
    sessionId?: string;
  };
}

export interface InboundResult {
  ok: boolean;
  authorized?: boolean;
  deduped?: boolean;
  ignored?: boolean;
  command?: string;
  action?: string;
  sessionId?: string;
  ownerSessionId?: string;
  queued?: boolean;
  mode?: string;
  sessions?: Array<Record<string, unknown>>;
  reply?: string;
  error?: string;
}

export interface ChannelAdapter {
  readonly channel: string;
  sendMessage(chatId: string, text: string, options?: Record<string, unknown>): Promise<unknown>;
  sendOrEditCard?(
    chatId: string,
    text: string,
    state?: { messageId?: unknown },
    options?: Record<string, unknown>
  ): Promise<{ messageId?: unknown }>;
  handleWebhook?(input: {
    headers: Record<string, unknown>;
    rawBody?: Buffer | string;
    body?: Record<string, unknown>;
  }): Promise<{ ok: boolean; status: number; error?: string; response?: unknown; message?: InboundMessage | null }>;
}

export class MessageDeduper {
  constructor(options?: { maxSize?: number; ttlMs?: number; now?: () => number });
  seenOrRecord(key: string): boolean;
  clear(): void;
}

export class ChannelHub {
  readonly authStore: ChannelAuthStore;
  readonly bridge: ServerChannelBridge;
  readonly adapters: Map<string, ChannelAdapter>;
  readonly throttler: ProjectionThrottler;
  constructor(options: {
    authStore: ChannelAuthStore;
    bridge: ServerChannelBridge;
    adapters?: Record<string, ChannelAdapter>;
    replyUnauthorized?: boolean;
    throttleMs?: number;
    dedupMaxSize?: number;
    dedupTtlMs?: number;
    staleInteractionsMax?: number;
    now?: () => number;
    onError?: (err: unknown) => void;
  });
  registerAdapter(name: string, adapter: ChannelAdapter): this;
  getAdapter(name: string): ChannelAdapter | null;
  clearSessionInteractions(sessionId: string, options?: { markStale?: boolean }): void;
  handleProjection(
    sessionId: string,
    snapshot: Record<string, unknown> | null | undefined,
    frame?: Record<string, unknown>
  ): void;
  handleInteraction(sessionId: string, interaction: Record<string, unknown>): Promise<void>;
  handleInbound(msg: InboundMessage): Promise<InboundResult>;
  dispose(): void;
}

export function parseCallbackData(rawData: string): { interactionId: string; allow: boolean } | null;

export class TelegramAdapter implements ChannelAdapter {
  readonly channel: "telegram";
  constructor(options: {
    botToken: string;
    secretToken?: string;
    allowInsecureWebhook?: boolean;
    apiBase?: string;
    fetchImpl?: typeof fetch;
    pollTimeoutSec?: number;
    pollIntervalMs?: number;
    onMessage?: (msg: InboundMessage) => unknown;
  });
  verifyWebhookSecret(headers: Record<string, unknown>): boolean;
  parseUpdate(update: Record<string, unknown>): InboundMessage | null;
  handleWebhook(input: {
    headers: Record<string, unknown>;
    body?: Record<string, unknown>;
    rawBody?: Buffer | string;
  }): Promise<{ ok: boolean; status: number; error?: string; ignored?: boolean; message?: InboundMessage; result?: unknown }>;
  sendMessage(chatId: string | number, text: string, options?: { buttons?: InteractionButton[] }): Promise<unknown>;
  editMessageText(
    chatId: string | number,
    messageId: string | number,
    text: string,
    options?: { buttons?: InteractionButton[] }
  ): Promise<unknown>;
  sendOrEditCard(
    chatId: string | number,
    text: string,
    state?: { messageId?: unknown },
    options?: { buttons?: InteractionButton[] }
  ): Promise<{ messageId: unknown }>;
  answerCallbackQuery(callbackQueryId: string, text?: string): Promise<unknown>;
  pollOnce(onMessage?: (msg: InboundMessage) => unknown): Promise<unknown[]>;
  startPolling(onMessage?: (msg: InboundMessage) => unknown): void;
  stopPolling(): Promise<void>;
}

export class FeishuAdapter implements ChannelAdapter {
  readonly channel: "feishu";
  constructor(options: {
    appId: string;
    appSecret: string;
    encryptKey?: string;
    verificationToken?: string;
    allowInsecureWebhook?: boolean;
    apiBase?: string;
    receiveIdType?: string;
    fetchImpl?: typeof fetch;
    now?: () => number;
    maxTimestampSkewMs?: number;
    enforceReplayWindow?: boolean;
    onMessage?: (msg: InboundMessage) => unknown;
  });
  computeSignature(timestamp: string, nonce: string, rawBody: Buffer | string): string;
  verifySignature(headers: Record<string, unknown>, rawBody: Buffer | string): boolean;
  parseEvent(body: Record<string, unknown>): InboundMessage | null;
  handleWebhook(input: {
    headers: Record<string, unknown>;
    rawBody?: Buffer | string;
    body?: Record<string, unknown>;
  }): Promise<{ ok: boolean; status: number; error?: string; ignored?: boolean; response?: unknown; message?: InboundMessage; result?: unknown }>;
  getTenantAccessToken(options?: { forceRefresh?: boolean }): Promise<string>;
  sendMessage(chatId: string, text: string): Promise<unknown>;
}

export class WeChatWebhookAdapter implements ChannelAdapter {
  readonly channel: string;
  constructor(options?: {
    channelName?: string;
    signingSecret?: string;
    webhookUrl?: string;
    sendUrl?: string;
    signatureHeader?: string;
    timestampHeader?: string;
    maxTimestampSkewMs?: number;
    allowInsecureWebhook?: boolean;
    now?: () => number;
    fetchImpl?: typeof fetch;
    onMessage?: (msg: InboundMessage) => unknown;
  });
  signPayload(rawBody: Buffer | string, timestamp?: string): { timestamp: string; signature: string };
  verifySignature(headers: Record<string, unknown>, rawBody: Buffer | string): { ok: boolean; error?: string };
  parsePayload(body: Record<string, unknown>): InboundMessage | null;
  handleWebhook(input: {
    headers: Record<string, unknown>;
    rawBody?: Buffer | string;
    body?: Record<string, unknown>;
  }): Promise<{ ok: boolean; status: number; error?: string; ignored?: boolean; response?: unknown; message?: InboundMessage; result?: unknown }>;
  sendMessage(chatId: string, text: string, options?: { buttons?: InteractionButton[] }): Promise<unknown>;
}

export interface ParsedChannelCliArgs {
  server: string;
  token?: string;
  adminToken?: string;
  config: string;
  webhookPort: number | null;
  webhookHost: string;
  clientId: string;
  useWebSocket: boolean;
  generatePairingCode: boolean;
  help: boolean;
}

export function parseArgs(argv?: string[]): ParsedChannelCliArgs;
export function createWebhookServer(options?: {
  adapters?: Record<string, ChannelAdapter> | Map<string, ChannelAdapter>;
  authStore?: ChannelAuthStore | null;
  adminToken?: string;
  maxBodyBytes?: number;
}): Server;
export function startChannelsFromArgs(
  argv?: string[],
  options?: { env?: NodeJS.ProcessEnv; log?: (msg: string) => void; registerSignals?: boolean }
): Promise<{
  help: boolean;
  authStore?: ChannelAuthStore;
  bridge?: ServerChannelBridge;
  hub?: ChannelHub;
  adapters?: Record<string, ChannelAdapter>;
  webhookServer?: Server | null;
  webhookAddress?: { host: string; port: number } | null;
  stop?: () => Promise<void>;
}>;
