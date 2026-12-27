import { create } from "zustand";
import { ENGINE_EXTENSION_METHODS, LOCAL_PLATFORM_METHODS } from "../lib/shared";
import type { OpenZCodeClient } from "../transport/client";
import type {
  CheckpointEntry,
  FsEntry,
  FsListResult,
  FsReadResult,
  GitBranchEntry,
  GitBranchesResult,
  GitCommitEntry,
  GitDiffResult,
  GitLogResult,
  GitStatusResult,
  RewindPreview,
  SandboxStatus,
  TerminalInstance,
} from "../types";

const MAX_TERMINAL_BUFFER = 200_000;

export interface PlatformState {
  // File tree cache keyed by POSIX dir path ("." for root)
  fileTree: Record<string, FsEntry[]>;
  expandedDirs: Record<string, boolean>;
  loadingDirs: Record<string, boolean>;
  // Flat list of discovered file paths for @file autocomplete
  knownFiles: string[];
  // File content cache keyed by POSIX path
  fileContents: Record<string, FsReadResult>;

  // Git
  gitStatus: GitStatusResult | null;
  gitDiff: GitDiffResult | null;
  gitBranches: GitBranchEntry[];
  gitCurrentBranch: string | null;
  gitCommits: GitCommitEntry[];
  diffStaged: boolean;
  diffPath: string | null;
  gitLoading: boolean;

  // Checkpoints
  checkpoints: CheckpointEntry[];
  rewindPreview: RewindPreview | null;

  // Built-in terminal instances
  terminals: TerminalInstance[];
  activeTerminalId: string | null;

  // OS sandbox status
  sandboxStatus: SandboxStatus | null;

  // Preview pane URL
  previewUrl: string;

  resetWorkspaceCaches: () => void;
  toggleDir: (client: OpenZCodeClient, dirPath: string) => Promise<void>;
  loadDir: (client: OpenZCodeClient, dirPath: string) => Promise<void>;
  readFile: (client: OpenZCodeClient, filePath: string, force?: boolean) => Promise<FsReadResult | null>;
  searchFiles: (client: OpenZCodeClient, query: string) => Promise<FsEntry[]>;
  writeFile: (client: OpenZCodeClient, filePath: string, content: string, overwrite?: boolean) => Promise<void>;
  mkdir: (client: OpenZCodeClient, dirPath: string) => Promise<void>;
  renameEntry: (client: OpenZCodeClient, from: string, to: string) => Promise<void>;
  deleteEntry: (client: OpenZCodeClient, targetPath: string) => Promise<void>;
  refreshGit: (client: OpenZCodeClient, opts?: { staged?: boolean; path?: string | null }) => Promise<void>;
  refreshBranches: (client: OpenZCodeClient) => Promise<void>;
  checkoutBranch: (client: OpenZCodeClient, branch: string, create?: boolean) => Promise<void>;
  stageFiles: (client: OpenZCodeClient, paths: string[], all?: boolean) => Promise<void>;
  unstageFiles: (client: OpenZCodeClient, paths: string[], all?: boolean) => Promise<void>;
  commitChanges: (client: OpenZCodeClient, message: string) => Promise<{ hash?: string | null }>;
  refreshGitLog: (client: OpenZCodeClient, limit?: number) => Promise<void>;
  setDiffOptions: (client: OpenZCodeClient, staged: boolean, path: string | null) => Promise<void>;
  refreshCheckpoints: (client: OpenZCodeClient, sessionId: string | null) => Promise<void>;
  setRewindPreview: (preview: RewindPreview | null) => void;
  refreshSandboxStatus: (client: OpenZCodeClient) => Promise<void>;

  // Terminal management
  createTerminal: (client: OpenZCodeClient, cwd?: string) => Promise<TerminalInstance | null>;
  refreshTerminals: (client: OpenZCodeClient) => Promise<void>;
  writeTerminal: (client: OpenZCodeClient, terminalId: string, data: string) => Promise<void>;
  resizeTerminal: (client: OpenZCodeClient, terminalId: string, cols: number, rows: number) => Promise<void>;
  killTerminal: (client: OpenZCodeClient, terminalId: string) => Promise<void>;
  clearTerminalOutput: (terminalId: string) => void;
  setActiveTerminalId: (terminalId: string | null) => void;
  appendTerminalData: (terminalId: string, data: string) => void;
  markTerminalExited: (terminalId: string, code: number | null, signal: string | null) => void;

  setPreviewUrl: (url: string) => void;
}

function mergeKnownFiles(existing: string[], entries: FsEntry[]): string[] {
  const seen = new Set(existing);
  let changed = false;
  for (const e of entries) {
    if (e.type === "file" && !seen.has(e.path)) {
      seen.add(e.path);
      changed = true;
    }
  }
  return changed ? Array.from(seen).sort() : existing;
}

export const usePlatformStore = create<PlatformState>((set, get) => ({
  fileTree: {},
  expandedDirs: { ".": true },
  loadingDirs: {},
  knownFiles: [],
  fileContents: {},

  gitStatus: null,
  gitDiff: null,
  gitBranches: [],
  gitCurrentBranch: null,
  gitCommits: [],
  diffStaged: false,
  diffPath: null,
  gitLoading: false,

  checkpoints: [],
  rewindPreview: null,

  terminals: [],
  activeTerminalId: null,

  sandboxStatus: null,
  previewUrl: "http://127.0.0.1:5173",

  resetWorkspaceCaches: () =>
    set({
      fileTree: {},
      expandedDirs: { ".": true },
      loadingDirs: {},
      knownFiles: [],
      fileContents: {},
      gitStatus: null,
      gitDiff: null,
      gitBranches: [],
      gitCurrentBranch: null,
      gitCommits: [],
      diffPath: null,
      checkpoints: [],
      rewindPreview: null,
    }),

  loadDir: async (client, dirPath) => {
    const key = dirPath || ".";
    set((s) => ({ loadingDirs: { ...s.loadingDirs, [key]: true } }));
    try {
      const res = await client.invoke<FsListResult>(LOCAL_PLATFORM_METHODS.FS_LIST, {
        path: key,
        depth: key === "." ? 2 : 1,
        maxEntries: 500,
      });
      const allEntries = Array.isArray(res?.entries) ? res.entries : [];
      // Group returned entries by immediate parent directory so depth>1 prefills child caches cleanly.
      const grouped: Record<string, FsEntry[]> = { [key]: [] };
      for (const entry of allEntries) {
        const parts = entry.path.split("/");
        const parent = parts.length <= 1 ? "." : parts.slice(0, -1).join("/");
        if (!grouped[parent]) grouped[parent] = [];
        grouped[parent].push(entry);
      }
      set((s) => ({
        fileTree: { ...s.fileTree, ...grouped },
        knownFiles: mergeKnownFiles(s.knownFiles, allEntries),
        loadingDirs: { ...s.loadingDirs, [key]: false },
      }));
    } catch {
      set((s) => ({
        loadingDirs: { ...s.loadingDirs, [key]: false },
      }));
    }
  },

  toggleDir: async (client, dirPath) => {
    const currentlyExpanded = Boolean(get().expandedDirs[dirPath]);
    if (currentlyExpanded) {
      set((s) => ({ expandedDirs: { ...s.expandedDirs, [dirPath]: false } }));
      return;
    }
    set((s) => ({ expandedDirs: { ...s.expandedDirs, [dirPath]: true } }));
    if (!get().fileTree[dirPath]) {
      await get().loadDir(client, dirPath);
    }
  },

  readFile: async (client, filePath, force = false) => {
    if (!filePath) return null;
    if (!force && get().fileContents[filePath] && !get().fileContents[filePath].loading) {
      return get().fileContents[filePath];
    }
    set((s) => ({
      fileContents: {
        ...s.fileContents,
        [filePath]: {
          path: filePath,
          content: s.fileContents[filePath]?.content ?? "",
          size: s.fileContents[filePath]?.size ?? 0,
          truncated: false,
          isBinary: false,
          loading: true,
        },
      },
    }));
    try {
      const res = await client.invoke<FsReadResult>(LOCAL_PLATFORM_METHODS.FS_READ, {
        path: filePath,
      });
      const entry: FsReadResult = { ...res, loading: false };
      set((s) => ({ fileContents: { ...s.fileContents, [filePath]: entry } }));
      return entry;
    } catch (err) {
      const entry: FsReadResult = {
        path: filePath,
        content: "",
        size: 0,
        truncated: false,
        isBinary: false,
        loading: false,
        error: err instanceof Error ? err.message : String(err),
      };
      set((s) => ({ fileContents: { ...s.fileContents, [filePath]: entry } }));
      return entry;
    }
  },

  refreshGit: async (client, opts) => {
    const staged = opts?.staged ?? get().diffStaged;
    const targetPath = opts?.path !== undefined ? opts.path : get().diffPath;
    set({ gitLoading: true, diffStaged: staged, diffPath: targetPath });
    try {
      const [status, diff] = await Promise.all([
        client.invoke<GitStatusResult>(LOCAL_PLATFORM_METHODS.GIT_STATUS, {}),
        client.invoke<GitDiffResult>(LOCAL_PLATFORM_METHODS.GIT_DIFF, {
          staged,
          ...(targetPath ? { path: targetPath } : {}),
        }),
      ]);
      set({ gitStatus: status, gitDiff: diff, gitLoading: false });
    } catch {
      set({ gitLoading: false });
    }
  },

  setDiffOptions: async (client, staged, path) => {
    await get().refreshGit(client, { staged, path });
  },

  refreshCheckpoints: async (client, sessionId) => {
    if (!sessionId) {
      set({ checkpoints: [] });
      return;
    }
    try {
      const res = await client.invoke<{ checkpoints?: CheckpointEntry[] }>(
        ENGINE_EXTENSION_METHODS.CHECKPOINT_LIST,
        { sessionId }
      );
      set({ checkpoints: Array.isArray(res?.checkpoints) ? res.checkpoints : [] });
    } catch {
      set({ checkpoints: [] });
    }
  },

  setRewindPreview: (rewindPreview) => set({ rewindPreview }),

  refreshSandboxStatus: async (client) => {
    try {
      const status = await client.invoke<SandboxStatus>(
        ENGINE_EXTENSION_METHODS.SANDBOX_STATUS,
        {}
      );
      if (status && typeof status === "object" && status.backend) {
        set({ sandboxStatus: status });
      }
    } catch {
      // Optional on older engines.
    }
  },

  createTerminal: async (client, cwd) => {
    const res = await client.invoke<{
      terminalId: string;
      pid?: number | null;
      cwd: string;
      mode: string;
    }>(LOCAL_PLATFORM_METHODS.TERMINAL_CREATE, {
      ...(cwd ? { cwd } : {}),
      cols: 100,
      rows: 28,
    });
    if (!res?.terminalId) return null;
    const count = get().terminals.length + 1;
    const instance: TerminalInstance = {
      terminalId: res.terminalId,
      pid: res.pid ?? null,
      cwd: res.cwd || "",
      mode: res.mode || "pipe",
      title: `Shell ${count}`,
      output: "",
      exited: false,
    };
    set((s) => ({
      terminals: [...s.terminals, instance],
      activeTerminalId: instance.terminalId,
    }));
    return instance;
  },

  refreshTerminals: async (client) => {
    try {
      const res = await client.invoke<{ terminals?: Array<Partial<TerminalInstance>> } | Array<Partial<TerminalInstance>>>(
        LOCAL_PLATFORM_METHODS.TERMINAL_LIST,
        {}
      );
      const rawList = Array.isArray(res) ? res : Array.isArray(res?.terminals) ? res.terminals : [];
      set((s) => {
        const byId = new Map(s.terminals.map((t) => [t.terminalId, t]));
        const next: TerminalInstance[] = [];
        for (let idx = 0; idx < rawList.length; idx += 1) {
          const item = rawList[idx];
          if (!item?.terminalId) continue;
          const prev = byId.get(item.terminalId);
          next.push(
            prev ?? {
              terminalId: item.terminalId,
              pid: item.pid ?? null,
              cwd: item.cwd || "",
              mode: item.mode || "pipe",
              title: `Shell ${idx + 1}`,
              output: "",
              exited: false,
            }
          );
        }
        const stillExists = next.some((t) => t.terminalId === s.activeTerminalId);
        return {
          terminals: next,
          activeTerminalId: stillExists ? s.activeTerminalId : (next[0]?.terminalId ?? null),
        };
      });
    } catch {
      // Server may not support terminal/list yet.
    }
  },

  writeTerminal: async (client, terminalId, data) => {
    await client.invoke(LOCAL_PLATFORM_METHODS.TERMINAL_WRITE, { terminalId, data });
  },

  resizeTerminal: async (client, terminalId, cols, rows) => {
    await client.invoke(LOCAL_PLATFORM_METHODS.TERMINAL_RESIZE, { terminalId, cols, rows });
  },

  killTerminal: async (client, terminalId) => {
    await client.invoke(LOCAL_PLATFORM_METHODS.TERMINAL_KILL, { terminalId }).catch(() => {});
    set((s) => {
      const next = s.terminals.filter((t) => t.terminalId !== terminalId);
      const active =
        s.activeTerminalId === terminalId
          ? next[next.length - 1]?.terminalId ?? null
          : s.activeTerminalId;
      return { terminals: next, activeTerminalId: active };
    });
  },

  clearTerminalOutput: (terminalId) =>
    set((s) => ({
      terminals: s.terminals.map((t) => (t.terminalId === terminalId ? { ...t, output: "" } : t)),
    })),

  setActiveTerminalId: (activeTerminalId) => set({ activeTerminalId }),

  appendTerminalData: (terminalId, data) =>
    set((s) => ({
      terminals: s.terminals.map((t) => {
        if (t.terminalId !== terminalId) return t;
        const combined = t.output + data;
        const trimmed =
          combined.length > MAX_TERMINAL_BUFFER
            ? combined.slice(combined.length - MAX_TERMINAL_BUFFER)
            : combined;
        return { ...t, output: trimmed };
      }),
    })),

  markTerminalExited: (terminalId, code, signal) =>
    set((s) => ({
      terminals: s.terminals.map((t) =>
        t.terminalId === terminalId
          ? { ...t, exited: true, exitCode: code, exitSignal: signal }
          : t
      ),
    })),

  setPreviewUrl: (previewUrl) => set({ previewUrl }),

  searchFiles: async (client, query) => {
    try {
      const res = await client.invoke<{ entries?: FsEntry[] }>(LOCAL_PLATFORM_METHODS.FS_SEARCH, {
        query,
        maxResults: 80,
      });
      return Array.isArray(res?.entries) ? res.entries : [];
    } catch {
      const q = query.trim().toLowerCase();
      return get()
        .knownFiles.filter((p) => !q || p.toLowerCase().includes(q))
        .slice(0, 80)
        .map((p) => ({ name: p.split("/").pop() || p, path: p, type: "file" as const, size: 0 }));
    }
  },

  writeFile: async (client, filePath, content, overwrite = true) => {
    await client.invoke(LOCAL_PLATFORM_METHODS.FS_WRITE, { path: filePath, content, overwrite });
    const parent = filePath.includes("/") ? filePath.slice(0, filePath.lastIndexOf("/")) : ".";
    await get().loadDir(client, parent || ".");
    await get().readFile(client, filePath, true);
  },

  mkdir: async (client, dirPath) => {
    await client.invoke(LOCAL_PLATFORM_METHODS.FS_MKDIR, { path: dirPath });
    const parent = dirPath.includes("/") ? dirPath.slice(0, dirPath.lastIndexOf("/")) : ".";
    await get().loadDir(client, parent || ".");
  },

  renameEntry: async (client, from, to) => {
    await client.invoke(LOCAL_PLATFORM_METHODS.FS_RENAME, { from, to });
    set((s) => {
      const nextContents = { ...s.fileContents };
      if (nextContents[from]) {
        nextContents[to] = { ...nextContents[from], path: to };
        delete nextContents[from];
      }
      return { fileContents: nextContents };
    });
    const parentFrom = from.includes("/") ? from.slice(0, from.lastIndexOf("/")) : ".";
    const parentTo = to.includes("/") ? to.slice(0, to.lastIndexOf("/")) : ".";
    await get().loadDir(client, parentFrom || ".");
    if (parentTo !== parentFrom) await get().loadDir(client, parentTo || ".");
  },

  deleteEntry: async (client, targetPath) => {
    await client.invoke(LOCAL_PLATFORM_METHODS.FS_DELETE, { path: targetPath });
    set((s) => {
      const nextContents = { ...s.fileContents };
      delete nextContents[targetPath];
      return {
        fileContents: nextContents,
        knownFiles: s.knownFiles.filter((p) => p !== targetPath && !p.startsWith(`${targetPath}/`)),
      };
    });
    const parent = targetPath.includes("/") ? targetPath.slice(0, targetPath.lastIndexOf("/")) : ".";
    await get().loadDir(client, parent || ".");
  },

  refreshBranches: async (client) => {
    try {
      const res = await client.invoke<GitBranchesResult>(LOCAL_PLATFORM_METHODS.GIT_BRANCHES, {});
      set({
        gitBranches: Array.isArray(res?.branches) ? res.branches : [],
        gitCurrentBranch: res?.current ?? null,
      });
    } catch {
      // Ignore if backend or remote doesn't support git/branches.
    }
  },

  checkoutBranch: async (client, branch, create = false) => {
    await client.invoke(LOCAL_PLATFORM_METHODS.GIT_CHECKOUT, { branch, create });
    await Promise.all([get().refreshGit(client), get().refreshBranches(client), get().refreshGitLog(client)]);
  },

  stageFiles: async (client, paths, all = false) => {
    await client.invoke(LOCAL_PLATFORM_METHODS.GIT_STAGE, all ? { all: true } : { paths });
    await get().refreshGit(client);
  },

  unstageFiles: async (client, paths, all = false) => {
    await client.invoke(LOCAL_PLATFORM_METHODS.GIT_UNSTAGE, all ? { all: true } : { paths });
    await get().refreshGit(client);
  },

  commitChanges: async (client, message) => {
    const res = await client.invoke<{ hash?: string | null }>(LOCAL_PLATFORM_METHODS.GIT_COMMIT, { message });
    await Promise.all([get().refreshGit(client), get().refreshGitLog(client), get().refreshBranches(client)]);
    return res ?? {};
  },

  refreshGitLog: async (client, limit = 40) => {
    try {
      const res = await client.invoke<GitLogResult>(LOCAL_PLATFORM_METHODS.GIT_LOG, { limit });
      set({ gitCommits: Array.isArray(res?.commits) ? res.commits : [] });
    } catch {
      // Ignore if not a git repo or unsupported.
    }
  },
}));
