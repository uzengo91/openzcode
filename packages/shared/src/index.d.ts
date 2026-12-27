export type Mode = "plan" | "ask" | "auto" | "full";
export type LegacyMode = Mode | "yolo";

export type Effort = "low" | "medium" | "high";

export type AckStatus =
  | "accepted"
  | "rejected"
  | "stale"
  | "duplicate"
  | "noop"
  | "failed";

export type InteractionKind = "permission" | "question" | "plan";

export type SubscribeProfile = "desktop-continuous" | "web-remote-replayable";

export type Phase =
  | "idle"
  | "running"
  | "waiting_interaction"
  | "compacting"
  | "error";

export type CommandType =
  | "createSession"
  | "sendText"
  | "renameSession"
  | "deleteSession"
  | "forkSession"
  | "stop"
  | "compact"
  | "retryTurn"
  | "editUserQuery"
  | "sendQueuedNow"
  | "editQueueItem"
  | "reorderQueueItem"
  | "deleteQueueItem"
  | "setAutoDrain"
  | "switchModelConfig"
  | "switchMode"
  | "setEffort"
  | "resolveInteraction"
  | "setGoal"
  | "applyFileRewind";

export type LocalPlatformMethod =
  | "fs/list"
  | "fs/read"
  | "git/status"
  | "git/diff"
  | "terminal/create"
  | "terminal/write"
  | "terminal/resize"
  | "terminal/kill"
  | "terminal/list"
  | "terminal/data"
  | "terminal/exit"
  | "workspace/pick"
  | "app/state";

export type EngineExtensionMethod =
  | "checkpoint/list"
  | "checkpoint/rewound"
  | "sandbox/status";

export type RemoteControlMethod =
  | "remote/list"
  | "remote/connect"
  | "remote/disconnect";

export type ChannelsControlMethod =
  | "channels/status"
  | "channels/pair";

export type AppControlMethod = "app/checkUpdate";

export type PlatformMethod =
  | LocalPlatformMethod
  | EngineExtensionMethod
  | RemoteControlMethod
  | ChannelsControlMethod
  | AppControlMethod;

export interface WorkspaceScope {
  kind?: "local" | string;
  workspacePath: string;
  workspaceIdentity?: string;
  [key: string]: unknown;
}

export interface NdjsonDecoder {
  push(chunk: string | Uint8Array | ArrayBuffer | ArrayBufferView | null | undefined): void;
  end(): void;
  reset(): void;
}

export interface CommandPayloadMap {
  createSession: {
    title?: string;
    workspaceScope?: WorkspaceScope | string;
    model?: string | null;
    providerId?: string | null;
    mode?: LegacyMode;
    effort?: Effort;
    [key: string]: unknown;
  };
  sendText: {
    text: string;
    attachments?: unknown[];
    mode?: LegacyMode;
    effort?: Effort;
    [key: string]: unknown;
  };
  renameSession: {
    title: string;
    [key: string]: unknown;
  };
  deleteSession: Record<string, unknown>;
  forkSession: {
    title?: string;
    fromItemId?: string;
    [key: string]: unknown;
  };
  stop: Record<string, unknown>;
  compact: {
    keepRecent?: number;
    force?: boolean;
    [key: string]: unknown;
  };
  retryTurn: Record<string, unknown>;
  editUserQuery: {
    itemId: string;
    text: string;
    [key: string]: unknown;
  };
  sendQueuedNow: {
    itemId: string;
    [key: string]: unknown;
  };
  editQueueItem: {
    itemId: string;
    text: string;
    [key: string]: unknown;
  };
  reorderQueueItem: {
    itemId: string;
    toIndex: number;
    [key: string]: unknown;
  };
  deleteQueueItem: {
    itemId: string;
    [key: string]: unknown;
  };
  setAutoDrain: {
    enabled: boolean;
    [key: string]: unknown;
  };
  switchModelConfig: {
    providerId?: string;
    model?: string;
    [key: string]: unknown;
  };
  switchMode: {
    mode: LegacyMode;
    [key: string]: unknown;
  };
  setEffort: {
    effort: Effort;
    [key: string]: unknown;
  };
  resolveInteraction: {
    interactionId: string;
    kind: InteractionKind;
    allow?: boolean;
    always?: boolean;
    answer?: string;
    answers?: string[];
    cancelled?: boolean;
    [key: string]: unknown;
  };
  setGoal: {
    goal: string | Record<string, unknown> | null;
    [key: string]: unknown;
  };
  applyFileRewind: {
    checkpointId: string;
    files?: string[];
    [key: string]: unknown;
  };
}

export interface CommandEnvelope<T extends CommandType = CommandType> {
  protocolVersion: "2.0";
  commandId: string;
  clientId: string;
  sessionId: string;
  type: T;
  payload: CommandPayloadMap[T];
  baseRevision?: number;
  baseLogEpoch?: number;
}

export interface CreateCommandEnvelopeInput<T extends CommandType = CommandType> {
  commandId?: string;
  clientId: string;
  sessionId?: string;
  type: T;
  payload?: CommandPayloadMap[T];
  baseRevision?: number;
  baseLogEpoch?: number;
}

export type ValidationResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: string };

export interface SubscribeParams {
  topic: string;
  baseSeq?: number;
  baseLogEpoch?: number;
  profile?: SubscribeProfile;
}

export interface NormalizedSubscribeParams {
  topic: string;
  baseSeq?: number;
  baseLogEpoch?: number;
  profile: SubscribeProfile;
}

export interface AckFrame {
  type: "ack";
  protocolVersion: "2.0";
  commandId: string;
  status: AckStatus;
  reason?: string;
  revision?: number;
  logEpoch?: number;
  sessionId?: string;
}

export interface ProjectionUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
  costUsd: number;
}

export interface ProjectionItem {
  id: string;
  kind?: "message" | "tool" | "interaction" | "subagent" | "compact" | string;
  [key: string]: unknown;
}

export interface QueueItem {
  id: string;
  text?: string;
  [key: string]: unknown;
}

export interface PendingInteraction {
  id: string;
  kind?: InteractionKind;
  [key: string]: unknown;
}

export interface TodoItem {
  id?: string;
  content?: string;
  status?: string;
  [key: string]: unknown;
}

export interface ProjectionSnapshot {
  sessionId: string;
  workspaceScope: WorkspaceScope;
  title: string;
  phase: Phase;
  revision: number;
  logEpoch: number;
  seq: number;
  model: string | null;
  providerId: string | null;
  mode: Mode;
  effort: Effort;
  items: ProjectionItem[];
  liveText: string;
  queue: QueueItem[];
  autoDrain: boolean;
  pendingInteractions: PendingInteraction[];
  todos: TodoItem[];
  usage: ProjectionUsage;
  goal: string | Record<string, unknown> | null;
  lastError: string | Record<string, unknown> | null;
  updatedAt: number | null;
}

export interface CreateEmptySnapshotInput {
  sessionId: string;
  workspaceScope: WorkspaceScope | string;
  title?: string;
  model?: string | null;
  providerId?: string | null;
  mode?: LegacyMode;
  effort?: Effort;
  updatedAt?: number | null;
}

export type DeltaOp =
  | { op: "session_meta"; title?: string; workspaceScope?: WorkspaceScope | string; updatedAt?: number }
  | { op: "phase"; phase: Phase; updatedAt?: number }
  | { op: "item_upsert"; item: ProjectionItem; index?: number; updatedAt?: number }
  | { op: "item_patch"; id: string; patch: Record<string, unknown>; updatedAt?: number }
  | { op: "items_replace"; items: ProjectionItem[]; updatedAt?: number }
  | { op: "live_text_append"; text: string; updatedAt?: number }
  | { op: "live_text_reset"; text?: string; updatedAt?: number }
  | { op: "queue_set"; queue: QueueItem[]; updatedAt?: number }
  | { op: "auto_drain_set"; enabled: boolean; updatedAt?: number }
  | { op: "interaction_upsert"; interaction: PendingInteraction; updatedAt?: number }
  | { op: "interaction_remove"; id: string; updatedAt?: number }
  | { op: "todos_set"; todos: TodoItem[]; updatedAt?: number }
  | { op: "usage_add"; usage: Partial<ProjectionUsage>; updatedAt?: number }
  | { op: "goal_set"; goal: string | Record<string, unknown> | null; updatedAt?: number }
  | { op: "error_set"; error: string | Record<string, unknown> | null; updatedAt?: number }
  | {
      op: "config_set";
      model?: string | null;
      providerId?: string | null;
      mode?: LegacyMode;
      effort?: Effort;
      updatedAt?: number;
    };

export interface SnapshotFrame {
  type: "snapshot";
  protocolVersion: "2.0";
  topic: string;
  logEpoch: number;
  seq: number;
  revision: number;
  snapshot: ProjectionSnapshot;
  sourceCommandId?: string;
}

export interface DeltaFrame {
  type: "delta";
  protocolVersion: "2.0";
  topic: string;
  logEpoch: number;
  fromSeq: number;
  toSeq: number;
  revision: number;
  ops: DeltaOp[];
  sourceCommandId?: string;
}

export type ProjectionFrame = SnapshotFrame | DeltaFrame;

export type ApplyFrameStatus = "applied" | "ignored_stale" | "need_resync";

export interface ApplyFrameResult {
  status: ApplyFrameStatus;
  snapshot: ProjectionSnapshot | null | undefined;
}

export type DeltaOpType = DeltaOp["op"];

// workspace.js
export function normalizeWorkspacePath(input: string | null | undefined, homeDir?: string): string;
export function workspaceKey(scope: string | WorkspaceScope | null | undefined): string;
export function createLocalScope(workspacePath: string | null | undefined): WorkspaceScope;
export function isSameScope(
  a: string | WorkspaceScope | null | undefined,
  b: string | WorkspaceScope | null | undefined
): boolean;

// framing.js
export const NDJSON_DELIMITER: "\n";
export function encodeNdjsonFrame(msg: unknown): string;
export function createNdjsonDecoder(
  onMessage?: (msg: unknown) => void,
  onError?: (err: unknown, rawLine: string) => void
): NdjsonDecoder;

// protocol.js
export const UNIFIED_PROTOCOL_VERSION: "2.0";
export const MODES: readonly Mode[];
export const EFFORTS: readonly Effort[];
export const ACK_STATUSES: readonly AckStatus[];
export const INTERACTION_KINDS: readonly InteractionKind[];
export const SUBSCRIBE_PROFILES: readonly SubscribeProfile[];
export const COMMAND_TYPES: Readonly<{
  CREATE_SESSION: "createSession";
  SEND_TEXT: "sendText";
  RENAME_SESSION: "renameSession";
  DELETE_SESSION: "deleteSession";
  FORK_SESSION: "forkSession";
  STOP: "stop";
  COMPACT: "compact";
  RETRY_TURN: "retryTurn";
  EDIT_USER_QUERY: "editUserQuery";
  SEND_QUEUED_NOW: "sendQueuedNow";
  EDIT_QUEUE_ITEM: "editQueueItem";
  REORDER_QUEUE_ITEM: "reorderQueueItem";
  DELETE_QUEUE_ITEM: "deleteQueueItem";
  SET_AUTO_DRAIN: "setAutoDrain";
  SWITCH_MODEL_CONFIG: "switchModelConfig";
  SWITCH_MODE: "switchMode";
  SET_EFFORT: "setEffort";
  RESOLVE_INTERACTION: "resolveInteraction";
  SET_GOAL: "setGoal";
  APPLY_FILE_REWIND: "applyFileRewind";
}>;
export const COMMAND_TYPE_LIST: readonly CommandType[];
export const COMMAND_TYPE_SET: Set<string>;
export const TOPICS: Readonly<{
  conversationTopic(sessionId: string): string;
  sessionsIndexTopic(wsKey: string | WorkspaceScope): string;
  workspaceConfigTopic(wsKey: string | WorkspaceScope): string;
}>;
export function normalizeMode(mode: unknown): Mode | null;
export function normalizeEffort(effort: unknown): Effort | null;
export function createCommandEnvelope<T extends CommandType = CommandType>(
  input: CreateCommandEnvelopeInput<T>
): CommandEnvelope<T>;
export function validateCommandEnvelope(env: unknown): ValidationResult<CommandEnvelope>;
export function validateSubscribeParams(params: unknown): ValidationResult<NormalizedSubscribeParams>;
export function createAck(input: {
  commandId: string;
  status: AckStatus;
  reason?: string;
  revision?: number;
  logEpoch?: number;
  sessionId?: string;
}): AckFrame;
export function createSnapshotFrame(input: {
  topic: string;
  logEpoch: number;
  seq: number;
  revision: number;
  snapshot: ProjectionSnapshot;
  sourceCommandId?: string;
}): SnapshotFrame;
export function createDeltaFrame(input: {
  topic: string;
  logEpoch: number;
  fromSeq: number;
  toSeq: number;
  revision: number;
  ops: DeltaOp[];
  sourceCommandId?: string;
}): DeltaFrame;

// projection.js
export const PHASES: readonly Phase[];
export const DELTA_OP_TYPES: readonly DeltaOpType[];
export function createEmptySnapshot(input: CreateEmptySnapshotInput): ProjectionSnapshot;
export function applyDeltaOps(snapshot: ProjectionSnapshot, ops: readonly DeltaOp[]): ProjectionSnapshot;
export function applyProjectionFrame(
  currentSnapshot: ProjectionSnapshot | null | undefined,
  frame: ProjectionFrame
): ApplyFrameResult;

// platform.js
export const LOCAL_PLATFORM_METHODS: Readonly<{
  FS_LIST: "fs/list";
  FS_READ: "fs/read";
  FS_WRITE: "fs/write";
  FS_MKDIR: "fs/mkdir";
  FS_RENAME: "fs/rename";
  FS_DELETE: "fs/delete";
  FS_SEARCH: "fs/search";
  GIT_STATUS: "git/status";
  GIT_DIFF: "git/diff";
  GIT_BRANCHES: "git/branches";
  GIT_CHECKOUT: "git/checkout";
  GIT_STAGE: "git/stage";
  GIT_UNSTAGE: "git/unstage";
  GIT_COMMIT: "git/commit";
  GIT_LOG: "git/log";
  TERMINAL_CREATE: "terminal/create";
  TERMINAL_WRITE: "terminal/write";
  TERMINAL_RESIZE: "terminal/resize";
  TERMINAL_KILL: "terminal/kill";
  TERMINAL_LIST: "terminal/list";
  TERMINAL_DATA: "terminal/data";
  TERMINAL_EXIT: "terminal/exit";
  WORKSPACE_PICK: "workspace/pick";
  APP_STATE: "app/state";
}>;
export const LOCAL_PLATFORM_METHOD_LIST: readonly LocalPlatformMethod[];
export const LOCAL_PLATFORM_METHOD_SET: Set<string>;
export const ENGINE_EXTENSION_METHODS: Readonly<{
  CHECKPOINT_LIST: "checkpoint/list";
  CHECKPOINT_REWOUND: "checkpoint/rewound";
  SANDBOX_STATUS: "sandbox/status";
}>;
export const ENGINE_EXTENSION_METHOD_SET: Set<string>;
export const REMOTE_CONTROL_METHODS: Readonly<{
  REMOTE_LIST: "remote/list";
  REMOTE_CONNECT: "remote/connect";
  REMOTE_DISCONNECT: "remote/disconnect";
}>;
export const REMOTE_CONTROL_METHOD_SET: Set<string>;
export const CHANNELS_CONTROL_METHODS: Readonly<{
  CHANNELS_STATUS: "channels/status";
  CHANNELS_PAIR: "channels/pair";
}>;
export const CHANNELS_CONTROL_METHOD_SET: Set<string>;
export const APP_CONTROL_METHODS: Readonly<{
  APP_CHECK_UPDATE: "app/checkUpdate";
}>;
export const APP_CONTROL_METHOD_SET: Set<string>;
export const PLATFORM_METHODS: Readonly<{
  FS_LIST: "fs/list";
  FS_READ: "fs/read";
  FS_WRITE: "fs/write";
  FS_MKDIR: "fs/mkdir";
  FS_RENAME: "fs/rename";
  FS_DELETE: "fs/delete";
  FS_SEARCH: "fs/search";
  GIT_STATUS: "git/status";
  GIT_DIFF: "git/diff";
  GIT_BRANCHES: "git/branches";
  GIT_CHECKOUT: "git/checkout";
  GIT_STAGE: "git/stage";
  GIT_UNSTAGE: "git/unstage";
  GIT_COMMIT: "git/commit";
  GIT_LOG: "git/log";
  TERMINAL_CREATE: "terminal/create";
  TERMINAL_WRITE: "terminal/write";
  TERMINAL_RESIZE: "terminal/resize";
  TERMINAL_KILL: "terminal/kill";
  TERMINAL_LIST: "terminal/list";
  TERMINAL_DATA: "terminal/data";
  TERMINAL_EXIT: "terminal/exit";
  WORKSPACE_PICK: "workspace/pick";
  APP_STATE: "app/state";
  CHECKPOINT_LIST: "checkpoint/list";
  CHECKPOINT_REWOUND: "checkpoint/rewound";
  SANDBOX_STATUS: "sandbox/status";
  REMOTE_LIST: "remote/list";
  REMOTE_CONNECT: "remote/connect";
  REMOTE_DISCONNECT: "remote/disconnect";
  CHANNELS_STATUS: "channels/status";
  CHANNELS_PAIR: "channels/pair";
  APP_CHECK_UPDATE: "app/checkUpdate";
}>;
export const PLATFORM_METHOD_LIST: readonly PlatformMethod[];
export const PLATFORM_METHOD_SET: Set<string>;
export function isLocalPlatformMethod(method: unknown): method is LocalPlatformMethod;
export function isRemoteControlMethod(method: unknown): method is RemoteControlMethod;
export function isChannelsControlMethod(method: unknown): method is ChannelsControlMethod;
export function isPlatformMethod(method: unknown): method is PlatformMethod;
