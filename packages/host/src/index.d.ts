import type { ChildProcess } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import type {
  CommandEnvelope,
  CommandType,
  CreateCommandEnvelopeInput,
  PlatformMethod,
  ProjectionFrame,
  ProjectionSnapshot,
  SubscribeParams,
  SubscribeProfile,
  WorkspaceScope,
} from "@openzcode/shared";

// rpc-client.js
export const DEFAULT_TIMEOUT_MS: number;

export interface RpcRequestOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface RpcErrorMeta {
  stage: string;
  rawLine?: string;
  method?: string;
}

export interface RpcClientOptions {
  input: Readable;
  output: Writable;
  onError?: (err: unknown, meta: RpcErrorMeta) => void;
  defaultTimeoutMs?: number;
}

export class RpcClient {
  constructor(options: RpcClientOptions);
  readonly isClosed: boolean;
  readonly pendingCount: number;
  on(method: string, listener: (params: unknown) => void): () => void;
  off(method: string, listener: (params: unknown) => void): void;
  onAny(listener: (method: string, params: unknown) => void): () => void;
  notify(method: string, params?: unknown): void;
  request<T = unknown>(method: string, params?: unknown, opts?: RpcRequestOptions): Promise<T>;
  close(reason?: unknown): void;
}

export function createRpcClient(options: RpcClientOptions): RpcClient;

// runtime-handle.js
export const DEFAULT_FORWARDED_NOTIFICATIONS: readonly [
  "v2/projection",
  "session/event",
  "mcp/status",
  "automation/status",
  "checkpoint/rewound",
  "engine/log",
];
export const DEFAULT_INIT_TIMEOUT_MS: number;
export const DEFAULT_REQUEST_TIMEOUT_MS: number;
export const DEFAULT_KILL_GRACE_MS: number;
export const DEFAULT_MAX_RESTART_ATTEMPTS: number;
export const DEFAULT_RESTART_BASE_DELAY_MS: number;
export const DEFAULT_RESTART_MAX_DELAY_MS: number;
export const DEFAULT_HEALTHY_RESET_MS: number;

export interface ResolveCliPathOptions {
  cliPath?: string;
  env?: NodeJS.ProcessEnv;
  resourcesPath?: string;
  existsSync?: (p: string) => boolean;
}

export function resolveCliPath(options?: ResolveCliPathOptions): string;

export interface RuntimeStatusEvent {
  state: "starting" | "ready" | "crashed" | "restarting" | "restart_exhausted" | "error" | "stopped";
  workspaceKey: string;
  pid?: number;
  code?: number | null;
  signal?: NodeJS.Signals | null;
  attempt?: number;
  attempts?: number;
  delay?: number;
  reconnected?: boolean;
  message?: string;
}

export interface RuntimeReconnectEvent {
  reconnected: true;
  attempt: number;
  pid?: number;
  workspaceKey: string;
}

export type SpawnFunction = (
  command: string,
  args: readonly string[],
  options: Record<string, unknown>
) => ChildProcess;

export interface RuntimeHandleOptions {
  workspacePath?: string;
  scope?: WorkspaceScope | string;
  cliPath?: string;
  execPath?: string;
  useElectronAsNode?: boolean;
  env?: NodeJS.ProcessEnv;
  spawn?: SpawnFunction;
  spawnArgs?: readonly string[];
  initTimeoutMs?: number;
  requestTimeoutMs?: number;
  killGraceMs?: number;
  maxRestartAttempts?: number;
  restartBaseDelayMs?: number;
  restartMaxDelayMs?: number;
  healthyResetMs?: number;
  forwardStderrAsEngineLog?: boolean;
  onEvent?: (method: string, params: unknown) => void;
  onStatus?: (status: RuntimeStatusEvent) => void;
  onStderr?: (text: string) => void;
  onError?: (err: unknown, meta: RpcErrorMeta) => void;
}

export class RuntimeHandle {
  readonly scope: WorkspaceScope;
  readonly workspacePath: string;
  readonly workspaceKey: string;
  proc: ChildProcess | null;
  rpc: RpcClient | null;
  ready: boolean;
  stopping: boolean;
  restartAttempts: number;
  initializeResult: unknown;

  constructor(options: RuntimeHandleOptions);
  readonly isReady: boolean;
  readonly isStopping: boolean;
  readonly isRunning: boolean;
  readonly pid: number | null;
  resolveCliPath(): string;
  onNotification(listener: (method: string, params: unknown) => void): () => void;
  on(method: string, listener: (params: unknown) => void): () => void;
  onStatus(listener: (status: RuntimeStatusEvent) => void): () => void;
  onReconnect(listener: (info: RuntimeReconnectEvent) => void): () => void;
  start(): Promise<unknown>;
  killChild(): void;
  request<T = unknown>(method: string, params?: unknown, opts?: RpcRequestOptions): Promise<T>;
  sendCommand<T = unknown>(envelope: CommandEnvelope, opts?: RpcRequestOptions): Promise<T>;
  subscribe<T = unknown>(params: SubscribeParams, opts?: RpcRequestOptions): Promise<T>;
  unsubscribe<T = unknown>(params: { topic: string; subscriptionId?: string }, opts?: RpcRequestOptions): Promise<T>;
  snapshot<T = unknown>(sessionIdOrTopic: string, opts?: RpcRequestOptions): Promise<T>;
  shutdown(): Promise<void>;
  stop(): Promise<void>;
}

// session-layer.js
export const DEFAULT_PROFILE: SubscribeProfile;
export const DEFAULT_RESYNC_DEBOUNCE_MS: number;

export interface ProjectionEvent {
  status: "applied" | "need_resync" | "resync_error";
  topic: string;
  frame?: ProjectionFrame;
  snapshot: ProjectionSnapshot | null;
  error?: unknown;
}

export interface SessionDataLayerOptions {
  handle: RuntimeHandle;
  clientId?: string;
  defaultProfile?: SubscribeProfile;
  resyncDebounceMs?: number;
  onError?: (err: unknown, meta: { stage: string; topic?: string }) => void;
}

export interface SessionSubscribeInput extends Partial<SubscribeParams> {
  topic?: string;
  sessionId?: string;
  forceSnapshot?: boolean;
}

export interface SessionSubscribeResult {
  topic: string;
  snapshot: ProjectionSnapshot | null;
  result: unknown;
}

export interface SessionSendCommandOptions extends RpcRequestOptions {
  commandId?: string;
  retries?: number;
  retryDelayMs?: number;
}

export class SessionDataLayer {
  readonly handle: RuntimeHandle;
  readonly clientId: string;
  readonly defaultProfile: SubscribeProfile;
  readonly resyncDebounceMs: number;

  constructor(options: SessionDataLayerOptions);
  subscribe(
    topicOrParams: string | SessionSubscribeInput,
    listener?: (event: ProjectionEvent) => void
  ): Promise<SessionSubscribeResult>;
  onProjection(topic: string, listener: (event: ProjectionEvent) => void): () => void;
  sendCommand<T extends CommandType = CommandType, R = unknown>(
    command: Omit<CreateCommandEnvelopeInput<T>, "clientId"> & { clientId?: string },
    opts?: SessionSendCommandOptions
  ): Promise<R>;
  getSnapshot(sessionIdOrTopic: string): ProjectionSnapshot | null;
  unsubscribe(topic: string): Promise<void>;
  dispose(): void;
}

// workspace-pool.js
export const DEFAULT_KEEP_WARM_MS: number;

export interface PoolFactoryContext {
  workspaceKey: string;
  scope?: WorkspaceScope;
  remoteCli?: string;
}

export interface WorkspaceProcessPoolOptions {
  keepWarmMs?: number;
  handleOptions?: Omit<RuntimeHandleOptions, "workspacePath" | "scope"> & {
    remoteCli?: string;
    sshBin?: string;
    wslBin?: string;
    dockerBin?: string;
    extraArgs?: readonly string[];
    spawnImpl?: SpawnFunction;
  };
  sessionLayerOptions?: Omit<SessionDataLayerOptions, "handle">;
  createHandle?: (scope: WorkspaceScope, ctx: PoolFactoryContext) => RuntimeHandle;
  createSessionLayer?: (handle: RuntimeHandle, ctx: PoolFactoryContext) => SessionDataLayer;
  onEvent?: (workspaceKey: string, method: string, params: unknown) => void;
  onStatus?: (workspaceKey: string, status: RuntimeStatusEvent) => void;
}

export interface WorkspaceAcquireOptions {
  remoteCli?: string;
}

export interface WorkspaceLease {
  workspaceKey: string;
  scope: WorkspaceScope;
  handle: RuntimeHandle;
  sessionLayer: SessionDataLayer;
  release: () => void;
}

export interface WorkspaceEntryInfo {
  workspaceKey: string;
  scope: WorkspaceScope;
  handle: RuntimeHandle;
  sessionLayer: SessionDataLayer;
  refCount: number;
  keepingWarm: boolean;
  lastUsedAt: number;
}

export interface WorkspaceSummary {
  workspaceKey: string;
  scope: WorkspaceScope;
  refCount: number;
  ready: boolean;
  keepingWarm: boolean;
  lastUsedAt: number;
}

export class WorkspaceProcessPool {
  readonly keepWarmMs: number;
  constructor(options?: WorkspaceProcessPoolOptions);
  acquire(scope: string | WorkspaceScope, opts?: WorkspaceAcquireOptions): Promise<WorkspaceLease>;
  has(scope: string | WorkspaceScope): boolean;
  get(scope: string | WorkspaceScope): WorkspaceEntryInfo | undefined;
  listWorkspaces(): WorkspaceSummary[];
  closeWorkspace(scope: string | WorkspaceScope): Promise<boolean>;
  shutdownAll(): Promise<void>;
}

// platform-service.js
export const DEFAULT_EXCLUDE_DIRS: readonly string[];
export const DEFAULT_FS_LIST_DEPTH: number;
export const DEFAULT_FS_LIST_MAX_ENTRIES: number;
export const DEFAULT_MAX_BYTES: number;

export interface FsListEntry {
  name: string;
  path: string;
  type: "file" | "dir";
  size: number;
}

export interface FsListParams {
  workspacePath: string;
  path?: string;
  depth?: number;
  includeHidden?: boolean;
  maxEntries?: number;
  exclude?: Iterable<string>;
}

export interface FsListResult {
  path: string;
  entries: FsListEntry[];
  truncated: boolean;
}

export interface FsReadParams {
  workspacePath: string;
  path: string;
  maxBytes?: number;
}

export interface FsReadResult {
  path: string;
  content: string;
  size: number;
  truncated: boolean;
  isBinary: boolean;
}

export interface GitStatusFile {
  path: string;
  origPath?: string;
  status: string;
  index: string;
  workingTree: string;
  untracked: boolean;
}

export interface GitStatusParams {
  workspacePath: string;
  timeoutMs?: number;
}

export interface GitStatusResult {
  isRepo: boolean;
  branch: string | null;
  ahead: number;
  behind: number;
  files: GitStatusFile[];
}

export interface GitDiffParams {
  workspacePath: string;
  path?: string;
  staged?: boolean;
  maxBytes?: number;
  timeoutMs?: number;
}

export interface GitDiffResult {
  isRepo: boolean;
  staged: boolean;
  path: string | null;
  diff: string;
  truncated: boolean;
}

export interface CreatePlatformServiceOptions {
  workspacePath?: string;
  terminalManager?: TerminalManager | boolean;
  terminalOwnerId?: string;
  pickWorkspace?: (params?: unknown) => Promise<string | null> | string | null;
  getAppState?: (params?: unknown) => Promise<unknown> | unknown;
  excludeDirs?: Iterable<string>;
}

export interface PlatformService {
  methods: Readonly<Record<string, PlatformMethod>>;
  call<T = unknown>(method: PlatformMethod | "terminal/list" | string, params?: Record<string, unknown>): Promise<T>;
  fsList(params?: Omit<FsListParams, "workspacePath"> & { workspacePath?: string }): Promise<FsListResult>;
  fsRead(params: Omit<FsReadParams, "workspacePath"> & { workspacePath?: string }): Promise<FsReadResult>;
  gitStatus(params?: Omit<GitStatusParams, "workspacePath"> & { workspacePath?: string }): Promise<GitStatusResult>;
  gitDiff(params?: Omit<GitDiffParams, "workspacePath"> & { workspacePath?: string }): Promise<GitDiffResult>;
  resolveSafeWorkspacePath(relPath?: string): string;
  dispose(): Promise<void>;
}

export function resolveSafeWorkspacePath(workspacePath: string, relPath?: string): string;
export function fsList(params: FsListParams): Promise<FsListResult>;
export function fsRead(params: FsReadParams): Promise<FsReadResult>;
export function gitStatus(params: GitStatusParams): Promise<GitStatusResult>;
export function gitDiff(params: GitDiffParams): Promise<GitDiffResult>;
export function createPlatformService(options?: CreatePlatformServiceOptions): PlatformService;

// terminal-service.js
export type TerminalMode = "pty" | "pipe";

export const DEFAULT_COLS: number;
export const DEFAULT_ROWS: number;

export interface TerminalManagerOptions {
  workspacePath?: string;
  ptyModule?: { spawn: (...args: unknown[]) => unknown } | null;
  defaultShell?: string;
  killGraceMs?: number;
  maxTerminals?: number;
}

export interface TerminalCreateParams {
  cwd?: string;
  cols?: number;
  rows?: number;
  shell?: string;
  args?: readonly string[];
  env?: Record<string, string>;
  workspacePath?: string;
  ownerId?: string;
}

export interface TerminalCreateResult {
  terminalId: string;
  pid: number | null;
  cwd: string;
  mode: TerminalMode;
  cols: number;
  rows: number;
}

export interface TerminalInfo {
  terminalId: string;
  pid: number | null;
  cwd: string;
  mode: TerminalMode;
  cols: number;
  rows: number;
  createdAt: number;
}

export interface TerminalDataEvent {
  terminalId: string;
  data: string;
}

export interface TerminalExitEvent {
  terminalId: string;
  code: number | null;
  signal: string | null;
}

export interface TerminalWriteParams {
  terminalId: string;
  data: string;
  ownerId?: string;
  workspacePath?: string;
}

export interface TerminalResizeParams {
  terminalId: string;
  cols: number;
  rows: number;
  ownerId?: string;
  workspacePath?: string;
}

export interface TerminalKillParams {
  terminalId: string;
  ownerId?: string;
  workspacePath?: string;
}

export interface TerminalListParams {
  ownerId?: string;
  workspacePath?: string;
}

export class TerminalManager {
  readonly workspacePath: string | null;
  constructor(options?: TerminalManagerOptions);
  onData(cb: (event: TerminalDataEvent) => void): () => void;
  onExit(cb: (event: TerminalExitEvent) => void): () => void;
  create(params?: TerminalCreateParams): TerminalCreateResult;
  write(params: TerminalWriteParams): { ok: true; terminalId: string };
  resize(params: TerminalResizeParams): {
    ok: true;
    terminalId: string;
    cols: number;
    rows: number;
    mode: TerminalMode;
    resized: boolean;
  };
  kill(params: TerminalKillParams): { ok: true; terminalId: string };
  get(terminalId: string): (TerminalInfo & { workspacePath: string; ownerId: string | null }) | undefined;
  list(params?: TerminalListParams): TerminalInfo[];
  killAll(): Promise<void>;
}

export function tryLoadNodePty(): { spawn: (...args: unknown[]) => unknown } | null;

// remote/remote-scope.js
export type RemoteScopeKind = "local" | "ssh" | "wsl" | "docker";

export interface SshRemoteInfo {
  user: string | null;
  host: string;
  port: number | null;
}

export interface WslRemoteInfo {
  distro: string;
}

export interface DockerRemoteInfo {
  container: string;
}

export interface RemoteScope extends WorkspaceScope {
  kind: RemoteScopeKind;
  workspacePath: string;
  workspaceIdentity: string;
  remote: SshRemoteInfo | WslRemoteInfo | DockerRemoteInfo | null;
}

export interface RemoteSpawnSpec {
  cmd: string;
  args: string[];
}

export interface BuildRemoteSpawnSpecOptions {
  remoteCli?: string;
  sshBin?: string;
  wslBin?: string;
  dockerBin?: string;
  extraArgs?: readonly string[];
}

export function parseWorkspaceScope(input: string | WorkspaceScope): RemoteScope;
export function formatWorkspaceScope(scope: string | WorkspaceScope): string;
export function quotePosixArg(value: string): string;
export function buildRemoteSpawnSpec(
  scope: string | WorkspaceScope,
  options?: BuildRemoteSpawnSpecOptions
): RemoteSpawnSpec;

// remote/remote-handle.js
export interface RemoteRuntimeHandleOptions extends RuntimeHandleOptions {
  remoteCli?: string;
  sshBin?: string;
  wslBin?: string;
  dockerBin?: string;
  extraArgs?: readonly string[];
  spawnImpl?: SpawnFunction;
}

export class RemoteRuntimeHandle extends RuntimeHandle {
  readonly scope: RemoteScope;
  constructor(options: RemoteRuntimeHandleOptions);
}

// remote/remote-terminal.js
export type RemoteTerminalMode = "remote-pipe";

export interface RemoteTerminalManagerOptions {
  scope: string | WorkspaceScope;
  sshBin?: string;
  wslBin?: string;
  dockerBin?: string;
  spawnImpl?: SpawnFunction;
  spawn?: SpawnFunction;
  defaultShell?: string;
  killGraceMs?: number;
  maxTerminals?: number;
}

export interface RemoteTerminalCreateParams {
  cwd?: string;
  cols?: number;
  rows?: number;
  shell?: string;
  env?: Record<string, string>;
}

export interface RemoteTerminalCreateResult {
  terminalId: string;
  pid: number | null;
  cwd: string;
  mode: RemoteTerminalMode;
  cols: number;
  rows: number;
}

export interface RemoteTerminalInfo {
  terminalId: string;
  pid: number | null;
  cwd: string;
  mode: RemoteTerminalMode;
  cols: number;
  rows: number;
  createdAt: number;
}

export class RemoteTerminalManager {
  readonly scope: RemoteScope;
  readonly workspacePath: string;
  readonly workspaceKey: string;
  constructor(options: RemoteTerminalManagerOptions);
  onData(cb: (event: TerminalDataEvent) => void): () => void;
  onExit(cb: (event: TerminalExitEvent) => void): () => void;
  create(params?: RemoteTerminalCreateParams): RemoteTerminalCreateResult;
  write(params: Pick<TerminalWriteParams, "terminalId" | "data">): { ok: true; terminalId: string };
  resize(params: Pick<TerminalResizeParams, "terminalId" | "cols" | "rows">): {
    ok: true;
    terminalId: string;
    cols: number;
    rows: number;
    mode: RemoteTerminalMode;
    resized: false;
  };
  kill(params: Pick<TerminalKillParams, "terminalId">): { ok: true; terminalId: string };
  get(terminalId: string): RemoteTerminalInfo | undefined;
  list(): RemoteTerminalInfo[];
  killAll(): Promise<void>;
}

// remote/remote-platform.js
export type ExecFileLike = (
  file: string,
  args: readonly string[],
  options: Record<string, unknown>,
  callback?: (err: Error | null, stdout?: string | Buffer, stderr?: string | Buffer) => void
) => unknown;

export interface CreateRemotePlatformServiceOptions {
  scope: string | WorkspaceScope;
  sshBin?: string;
  wslBin?: string;
  dockerBin?: string;
  execFileImpl?: ExecFileLike;
  spawnImpl?: SpawnFunction;
  terminalManager?: RemoteTerminalManager | boolean;
  defaultShell?: string;
  killGraceMs?: number;
  maxTerminals?: number;
  excludeDirs?: Iterable<string>;
  getAppState?: (params?: unknown) => Promise<unknown> | unknown;
  timeoutMs?: number;
}

export interface RemotePlatformService {
  scope: RemoteScope;
  methods: Readonly<Record<string, PlatformMethod>>;
  call<T = unknown>(method: PlatformMethod | "terminal/list" | string, params?: Record<string, unknown>): Promise<T>;
  fsList(params?: Omit<FsListParams, "workspacePath">): Promise<FsListResult>;
  fsRead(params: Omit<FsReadParams, "workspacePath">): Promise<FsReadResult>;
  gitStatus(params?: Omit<GitStatusParams, "workspacePath">): Promise<GitStatusResult>;
  gitDiff(params?: Omit<GitDiffParams, "workspacePath">): Promise<GitDiffResult>;
  onTerminalData(cb: (event: TerminalDataEvent) => void): () => void;
  onTerminalExit(cb: (event: TerminalExitEvent) => void): () => void;
  dispose(): Promise<void>;
}

export function createRemotePlatformService(
  options: CreateRemotePlatformServiceOptions
): RemotePlatformService;
