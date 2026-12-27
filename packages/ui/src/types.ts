import type {
  Effort,
  LegacyMode,
  Mode,
  Phase,
  ProjectionItem,
  ProjectionSnapshot,
  QueueItem,
  TodoItem,
} from "./lib/shared";

export type ThemeMode = "dark" | "light";
export type ThemePreference = "system" | "dark" | "light";
export type SidePaneTab = "files" | "diff" | "terminal" | "preview";
export type SettingsSectionId =
  | "appearance"
  | "providers"
  | "mcp"
  | "extensions"
  | "hooks"
  | "memory"
  | "automations"
  | "remote"
  | "channels"
  | "shortcuts"
  | "usage"
  | "browser"
  | "updates"
  | "sandbox";
export type ModalId =
  | null
  | "settings"
  | "automations"
  | "marketplace"
  | "memory"
  | "hooks"
  | "remote"
  | "commandCenter"
  | "trajectory";

export interface EngineStatus {
  state: "starting" | "ready" | "restarting" | "crashed" | "stopped" | "error" | "disconnected";
  message?: string;
}

export interface SandboxStatus {
  platform: string;
  backend: "bwrap" | "sandbox-exec" | "restricted" | string;
  available: boolean;
  reason?: string;
}

export type GoalStatus = "active" | "paused" | "completed" | "failed" | "cancelled";

export interface GoalState {
  text: string;
  active: boolean;
  status: GoalStatus;
  verifyCommand?: string;
  maxRounds?: number;
  currentRound?: number;
  lastVerification?: {
    ok?: boolean;
    exitCode?: number | null;
    output?: string;
    summary?: string;
    ranAt?: number;
  } | string | null;
  updatedAt?: number | null;
}

export interface ProviderEntry {
  id: string;
  name: string;
  model: string;
  baseUrl: string;
  protocol: "openai" | "anthropic" | string;
  hasKey?: boolean;
}

export interface AppConfig {
  providers: ProviderEntry[];
  defaultProviderId?: string | null;
  permissionMode?: LegacyMode;
  effort?: Effort;
  disabledMcpServers?: string[];
  [key: string]: unknown;
}

export interface SessionSummary {
  id: string;
  title: string;
  workspace?: string;
  model?: string | null;
  archived?: boolean;
  createdAt?: string | number | null;
  updatedAt?: string | number | null;
  phase?: Phase;
  mode?: Mode;
  effort?: Effort;
  goal?: string | GoalState | Record<string, unknown> | null;
}

export interface FsEntry {
  name: string;
  path: string;
  type: "dir" | "file";
  size: number;
}

export interface FsListResult {
  path: string;
  entries: FsEntry[];
  truncated: boolean;
}

export interface FsReadResult {
  path: string;
  content: string;
  size: number;
  truncated: boolean;
  isBinary: boolean;
  error?: string;
  loading?: boolean;
}

export interface GitFileChange {
  path: string;
  origPath?: string;
  status: string;
  index: string;
  workingTree: string;
  untracked: boolean;
}

export interface GitStatusResult {
  isRepo: boolean;
  branch: string | null;
  ahead: number;
  behind: number;
  files: GitFileChange[];
}

export interface GitDiffResult {
  isRepo: boolean;
  staged: boolean;
  path: string | null;
  diff: string;
  truncated: boolean;
}

export interface CheckpointEntry {
  id: string;
  sessionId?: string;
  turnId?: string;
  label?: string;
  files: string[];
  createdAt?: string | number | null;
}

export interface RewindPreview {
  checkpointId: string;
  wouldRestore: string[];
  wouldDelete: string[];
  warning?: string;
}

export interface TerminalInstance {
  terminalId: string;
  pid?: number | null;
  cwd: string;
  mode: "pty" | "pipe" | string;
  title: string;
  output: string;
  exited: boolean;
  exitCode?: number | null;
  exitSignal?: string | null;
}

export interface SlashCommandEntry {
  name: string;
  description?: string;
  source?: string;
}

export interface McpServerEntry {
  name: string;
  type: string;
  command?: string;
  url?: string;
  status: string;
  enabled: boolean;
  toolCount?: number;
  source?: string;
  error?: string;
}

export interface SkillEntry {
  name: string;
  description?: string;
  scope?: string;
}

export interface AutomationEntry {
  id: string;
  name: string;
  prompt: string;
  mode: string;
  status: string;
  enabled: boolean;
  runCount: number;
  maxRuns?: number;
  nextRunAt?: string;
  schedule?: {
    kind: "cron" | "every" | "once" | string;
    cron?: string;
    interval?: number;
    unit?: string;
    delayMinutes?: number;
  };
}

export interface AutomationRunEntry {
  ok: boolean;
  startedAt?: string;
  error?: string;
  sessionId?: string;
}

export interface MarketplacePlugin {
  name: string;
  version: string;
  description?: string;
  _installed?: boolean;
}

export interface MarketplaceGroup {
  name: string;
  plugins: MarketplacePlugin[];
  error?: string;
}

export interface MemoryEntry {
  name: string;
  description?: string;
}

export interface HookEntry {
  name: string;
  event: string;
  tool?: string;
  scope: string;
}

export interface ToastItem {
  id: string;
  message: string;
  level: "info" | "success" | "warn" | "error";
  createdAt: number;
}

export interface AutocompleteCandidate {
  kind: "file" | "command";
  value: string;
  label: string;
  description?: string;
}

export type ExtendedProjectionSnapshot = ProjectionSnapshot & {
  items: ProjectionItem[];
  queue: QueueItem[];
  todos: TodoItem[];
};

export interface RemoteWorkspaceEntry {
  workspaceKey: string;
  workspaceIdentity: string;
  kind: "ssh" | "wsl" | "docker" | string;
  workspacePath: string;
  remote?: Record<string, unknown> | null;
  ready: boolean;
}

export interface RemoteListResult {
  enabled: boolean;
  workspaces: RemoteWorkspaceEntry[];
}

export interface ChannelBindingSummary {
  channel: string;
  maskedUserId: string;
  maskedChatId: string;
  sessionIdShort?: string;
  boundAt: number | null;
}

export interface ChannelStatusResult {
  bindingCount: number;
  bindings: ChannelBindingSummary[];
  activePairingCount: number;
}

export interface ChannelPairingResult {
  code: string;
  expiresAt: number;
  ttlMs: number;
  maxAttempts?: number;
  channel?: string | null;
}

export interface GitBranchEntry {
  name: string;
  shortHash: string;
  upstream?: string | null;
  current: boolean;
}

export interface GitBranchesResult {
  isRepo: boolean;
  current: string | null;
  branches: GitBranchEntry[];
}

export interface GitCommitEntry {
  hash: string;
  shortHash: string;
  parents: string[];
  author: string;
  relativeDate: string;
  refs: string[];
  subject: string;
}

export interface GitLogResult {
  isRepo: boolean;
  commits: GitCommitEntry[];
}

export interface UsageStatsResult {
  days: number;
  sessionsCount: number;
  archivedCount: number;
  requests: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  avgDurationMs: number;
  toolCalls: number;
  toolErrors: number;
  byModel: Array<{
    model: string;
    requests: number;
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
  }>;
  byTool: Array<{
    tool: string;
    calls: number;
    errors: number;
    avgDurationMs: number;
  }>;
  daily: Array<{
    date: string;
    tokens: number;
    requests: number;
  }>;
}

export interface AttachmentDraft {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  previewUrl?: string;
  textContent?: string;
}

export interface UpdateCheckResult {
  updateAvailable: boolean;
  currentVersion: string;
  latestVersion: string | null;
  tagName?: string;
  releaseUrl: string | null;
  blockedUnsafeUrl: boolean;
  notes?: string;
  error?: string;
}

