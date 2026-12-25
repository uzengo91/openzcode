import { create } from "zustand";
import {
  TOPICS,
  createEmptySnapshot,
  workspaceKey,
  type Effort,
  type Mode,
  type ProjectionSnapshot,
} from "../lib/shared";
import {
  buildQueueCommand,
  buildResolveInteractionCommand,
  buildRewindCommand,
  buildSendTextCommand,
  buildSetEffortCommand,
  buildSetGoalCommand,
  buildSwitchModeCommand,
  normalizeClientEffort,
  normalizeClientMode,
} from "../lib/commands";
import type { OpenZCodeClient } from "../transport/client";
import type {
  AppConfig,
  EngineStatus,
  GoalStatus,
  SessionSummary,
  SlashCommandEntry,
} from "../types";

export interface SessionState {
  workspace: string;
  wsKey: string;
  engineStatus: EngineStatus;
  config: AppConfig | null;
  sessions: SessionSummary[];
  currentSessionId: string | null;
  subscribedTopic: string | null;
  /** Authoritative ConversationSnapshot map keyed by sessionId (single source of truth). */
  snapshots: Record<string, ProjectionSnapshot>;
  /** Transient interaction status overlays only for legacy fallback events. */
  draft: string;
  searchQuery: string;
  slashCommands: SlashCommandEntry[];
  runningSessionIds: Record<string, boolean>;

  setWorkspace: (workspace: string) => void;
  setEngineStatus: (status: EngineStatus) => void;
  setConfig: (config: AppConfig | null) => void;
  setSessions: (sessions: SessionSummary[]) => void;
  setCurrentSessionId: (sessionId: string | null) => void;
  setSubscribedTopic: (topic: string | null) => void;
  upsertSnapshot: (sessionId: string, snapshot: ProjectionSnapshot) => void;
  clearSnapshots: () => void;
  setDraft: (draft: string) => void;
  setSearchQuery: (q: string) => void;
  setSlashCommands: (cmds: SlashCommandEntry[]) => void;
  setSessionRunning: (sessionId: string, running: boolean) => void;

  // Derived helpers
  getCurrentSnapshot: () => ProjectionSnapshot | null;
  getEffectiveMode: () => Mode;
  getEffectiveEffort: () => Effort;

  // Client-backed actions
  refreshConfig: (client: OpenZCodeClient) => Promise<void>;
  refreshSessions: (client: OpenZCodeClient) => Promise<void>;
  refreshSlashCommands: (client: OpenZCodeClient) => Promise<void>;
  openSession: (client: OpenZCodeClient, sessionId: string) => Promise<void>;
  createSession: (client: OpenZCodeClient, title?: string) => Promise<SessionSummary | null>;
  forkSession: (client: OpenZCodeClient, sessionId: string) => Promise<SessionSummary | null>;
  deleteSession: (client: OpenZCodeClient, sessionId: string) => Promise<void>;
  sendText: (client: OpenZCodeClient, text: string) => Promise<void>;
  stopTurn: (client: OpenZCodeClient) => Promise<void>;
  switchMode: (client: OpenZCodeClient, mode: Mode, syncGlobal?: boolean) => Promise<void>;
  setEffort: (client: OpenZCodeClient, effort: Effort) => Promise<void>;
  switchModel: (client: OpenZCodeClient, providerId: string) => Promise<void>;
  sendQueuedNow: (client: OpenZCodeClient, itemId: string) => Promise<void>;
  deleteQueueItem: (client: OpenZCodeClient, itemId: string) => Promise<void>;
  setAutoDrain: (client: OpenZCodeClient, enabled: boolean) => Promise<void>;
  setGoal: (
    client: OpenZCodeClient,
    goal: {
      text: string;
      active?: boolean;
      verifyCommand?: string;
      maxRounds?: number;
      status?: GoalStatus;
    } | null
  ) => Promise<void>;
  resolveInteraction: (
    client: OpenZCodeClient,
    input: {
      interactionId: string;
      kind: "permission" | "question" | "plan";
      allow?: boolean;
      always?: boolean;
      answer?: string;
      answers?: string[];
      cancelled?: boolean;
    }
  ) => Promise<void>;
  rewindToCheckpoint: (
    client: OpenZCodeClient,
    checkpointId: string,
    dryRun?: boolean
  ) => Promise<Record<string, unknown> | null>;
}

function assertAckOk(ack: unknown, actionLabel: string): void {
  if (ack && typeof ack === "object") {
    const rec = ack as { status?: string; reason?: string };
    if (rec.status === "rejected" || rec.status === "failed") {
      throw new Error(rec.reason || `${actionLabel} failed (${rec.status})`);
    }
  }
}

export const useSessionStore = create<SessionState>((set, get) => ({
  workspace: "",
  wsKey: "",
  engineStatus: { state: "starting" },
  config: null,
  sessions: [],
  currentSessionId: null,
  subscribedTopic: null,
  snapshots: {},
  draft: "",
  searchQuery: "",
  slashCommands: [],
  runningSessionIds: {},

  setWorkspace: (workspace) => set({ workspace, wsKey: workspaceKey(workspace) }),
  setEngineStatus: (engineStatus) => set({ engineStatus }),
  setConfig: (config) => set({ config }),
  setSessions: (sessions) => set({ sessions }),
  setCurrentSessionId: (currentSessionId) => set({ currentSessionId }),
  setSubscribedTopic: (subscribedTopic) => set({ subscribedTopic }),

  upsertSnapshot: (sessionId, snapshot) =>
    set((s) => {
      const isRunning =
        snapshot.phase === "running" ||
        snapshot.phase === "waiting_interaction" ||
        snapshot.phase === "compacting";
      return {
        snapshots: { ...s.snapshots, [sessionId]: snapshot },
        runningSessionIds: { ...s.runningSessionIds, [sessionId]: isRunning },
      };
    }),

  clearSnapshots: () => set({ snapshots: {}, runningSessionIds: {} }),
  setDraft: (draft) => set({ draft }),
  setSearchQuery: (searchQuery) => set({ searchQuery }),
  setSlashCommands: (slashCommands) => set({ slashCommands }),

  setSessionRunning: (sessionId, running) =>
    set((s) => ({ runningSessionIds: { ...s.runningSessionIds, [sessionId]: running } })),

  getCurrentSnapshot: () => {
    const { currentSessionId, snapshots } = get();
    if (!currentSessionId) return null;
    return snapshots[currentSessionId] ?? null;
  },

  getEffectiveMode: () => {
    const snap = get().getCurrentSnapshot();
    if (snap?.mode) return normalizeClientMode(snap.mode);
    return normalizeClientMode(get().config?.permissionMode ?? "ask");
  },

  getEffectiveEffort: () => {
    const snap = get().getCurrentSnapshot();
    if (snap?.effort) return normalizeClientEffort(snap.effort);
    return normalizeClientEffort(get().config?.effort ?? "high");
  },

  refreshConfig: async (client) => {
    const cfg = await client.invoke<AppConfig>("config/get");
    set({ config: cfg });
  },

  refreshSessions: async (client) => {
    const ws = get().workspace;
    const list = await client.invoke<SessionSummary[]>(
      "session/list",
      ws ? { workspace: ws } : {}
    );
    set({ sessions: Array.isArray(list) ? list : [] });
  },

  refreshSlashCommands: async (client) => {
    const ws = get().workspace;
    try {
      const list = await client.invoke<SlashCommandEntry[]>(
        "commands/list",
        ws ? { workspace: ws } : {}
      );
      set({ slashCommands: Array.isArray(list) ? list : [] });
    } catch {
      // Optional RPC; keep existing list if unavailable.
    }
  },

  openSession: async (client, sessionId) => {
    const prevTopic = get().subscribedTopic;
    const nextTopic = TOPICS.conversationTopic(sessionId);
    if (prevTopic && prevTopic !== nextTopic) {
      await client.unsubscribeTopic(prevTopic);
    }
    set({ currentSessionId: sessionId, subscribedTopic: nextTopic });

    const snap = await client.subscribeTopic(nextTopic);
    if (snap) {
      get().upsertSnapshot(sessionId, snap);
      return;
    }

    // Fallback: ask v2/snapshot if subscribe response did not include inline snapshot.
    try {
      const rawSnap = await client.invoke<ProjectionSnapshot>("v2/snapshot", { topic: nextTopic });
      if (rawSnap && typeof rawSnap === "object" && "items" in rawSnap) {
        get().upsertSnapshot(sessionId, rawSnap);
        return;
      }
    } catch {
      // Continue with empty placeholder snapshot until projection frame arrives.
    }

    if (!get().snapshots[sessionId]) {
      const meta = get().sessions.find((s) => s.id === sessionId);
      const placeholder = createEmptySnapshot({
        sessionId,
        workspaceScope: get().workspace || ".",
        title: meta?.title || "会话",
        mode: meta?.mode || get().getEffectiveMode(),
        effort: meta?.effort || get().getEffectiveEffort(),
      });
      get().upsertSnapshot(sessionId, placeholder);
    }
  },

  createSession: async (client, title) => {
    const ws = get().workspace;
    const res = await client.invoke<SessionSummary>("session/create", {
      ...(ws ? { workspace: ws } : {}),
      ...(title ? { title } : {}),
      mode: get().getEffectiveMode(),
      effort: get().getEffectiveEffort(),
    });
    if (!res?.id) return null;
    await get().refreshSessions(client);
    await get().openSession(client, res.id);
    return res;
  },

  forkSession: async (client, sessionId) => {
    const forked = await client.invoke<SessionSummary>("session/fork", { sessionId });
    await get().refreshSessions(client);
    if (forked?.id) {
      await get().openSession(client, forked.id);
    }
    return forked ?? null;
  },

  deleteSession: async (client, sessionId) => {
    await client.invoke("session/delete", { sessionId });
    const isCurrent = get().currentSessionId === sessionId;
    if (isCurrent) {
      const prevTopic = get().subscribedTopic;
      if (prevTopic) await client.unsubscribeTopic(prevTopic);
      client.clearSnapshot(TOPICS.conversationTopic(sessionId));
    }
    set((s) => {
      const nextSnaps = { ...s.snapshots };
      delete nextSnaps[sessionId];
      const nextRunning = { ...s.runningSessionIds };
      delete nextRunning[sessionId];
      return {
        snapshots: nextSnaps,
        runningSessionIds: nextRunning,
        sessions: s.sessions.filter((item) => item.id !== sessionId),
        currentSessionId: isCurrent ? null : s.currentSessionId,
        subscribedTopic: isCurrent ? null : s.subscribedTopic,
      };
    });
    await get().refreshSessions(client);
  },

  sendText: async (client, text) => {
    const trimmed = text.trim();
    if (!trimmed) return;
    let sessionId = get().currentSessionId;
    if (!sessionId) {
      const created = await get().createSession(client);
      if (!created) throw new Error("无法创建会话");
      sessionId = created.id;
    }

    let prompt = trimmed;
    if (trimmed.startsWith("/") && !trimmed.startsWith("/goal")) {
      try {
        const expanded = await client.invoke<{ name?: string; prompt?: string } | null>(
          "commands/expand",
          { text: trimmed, workspace: get().workspace || undefined }
        );
        if (expanded?.prompt) prompt = expanded.prompt;
      } catch {
        // Send raw slash command if expand RPC is unavailable.
      }
    }

    const env = buildSendTextCommand(sessionId, {
      text: prompt,
      mode: get().getEffectiveMode(),
      effort: get().getEffectiveEffort(),
    });
    const ack = await client.invoke("v2/command", env as unknown as Record<string, unknown>);
    assertAckOk(ack, "发送消息");
  },

  stopTurn: async (client) => {
    const sessionId = get().currentSessionId;
    if (!sessionId) return;
    await client.invoke("v2/command", {
      protocolVersion: "2.0",
      commandId: `cmd_stop_${Date.now()}`,
      clientId: "openzcode-ade-ui",
      sessionId,
      type: "stop",
      payload: {},
    });
  },

  switchMode: async (client, mode, syncGlobal = true) => {
    const normalized = normalizeClientMode(mode);
    const sessionId = get().currentSessionId;
    if (sessionId) {
      const env = buildSwitchModeCommand(sessionId, normalized);
      const ack = await client.invoke("v2/command", env as unknown as Record<string, unknown>);
      assertAckOk(ack, "切换权限模式");
    }
    if (syncGlobal || !sessionId) {
      const updated = await client.invoke<AppConfig>("config/setOptions", {
        permissionMode: normalized,
      });
      if (updated) set({ config: updated });
    }
  },

  setEffort: async (client, effort) => {
    const normalized = normalizeClientEffort(effort);
    const sessionId = get().currentSessionId;
    if (sessionId) {
      const env = buildSetEffortCommand(sessionId, normalized);
      const ack = await client.invoke("v2/command", env as unknown as Record<string, unknown>);
      assertAckOk(ack, "切换推理档位");
    } else {
      const updated = await client.invoke<AppConfig>("config/setOptions", {
        effort: normalized,
      });
      if (updated) set({ config: updated });
    }
  },

  switchModel: async (client, providerId) => {
    if (!providerId) return;
    await client.invoke("config/setDefaultProvider", { idOrName: providerId });
    await get().refreshConfig(client);
    const sessionId = get().currentSessionId;
    if (sessionId) {
      await client
        .invoke("v2/command", {
          protocolVersion: "2.0",
          commandId: `cmd_model_${Date.now()}`,
          clientId: "openzcode-ade-ui",
          sessionId,
          type: "switchModelConfig",
          payload: { providerId },
        })
        .catch(() => {});
    }
  },

  sendQueuedNow: async (client, itemId) => {
    const sessionId = get().currentSessionId;
    if (!sessionId || !itemId) return;
    const env = buildQueueCommand(sessionId, { type: "sendQueuedNow", itemId });
    const ack = await client.invoke("v2/command", env as unknown as Record<string, unknown>);
    assertAckOk(ack, "插队发送");
  },

  deleteQueueItem: async (client, itemId) => {
    const sessionId = get().currentSessionId;
    if (!sessionId || !itemId) return;
    const env = buildQueueCommand(sessionId, { type: "deleteQueueItem", itemId });
    const ack = await client.invoke("v2/command", env as unknown as Record<string, unknown>);
    assertAckOk(ack, "移除队列项");
  },

  setAutoDrain: async (client, enabled) => {
    const sessionId = get().currentSessionId;
    if (!sessionId) return;
    const env = buildQueueCommand(sessionId, { type: "setAutoDrain", enabled });
    const ack = await client.invoke("v2/command", env as unknown as Record<string, unknown>);
    assertAckOk(ack, "切换自动出队");
  },

  setGoal: async (client, goal) => {
    let sessionId = get().currentSessionId;
    if (!sessionId) {
      if (!goal) return;
      const created = await get().createSession(client);
      if (!created) throw new Error("无法创建会话");
      sessionId = created.id;
    }
    const env = buildSetGoalCommand(sessionId, goal);
    const ack = await client.invoke("v2/command", env as unknown as Record<string, unknown>);
    assertAckOk(ack, "更新 Goal");
  },

  resolveInteraction: async (client, input) => {
    const sessionId = get().currentSessionId;
    if (!sessionId) return;
    const env = buildResolveInteractionCommand(sessionId, input);
    const ack = await client.invoke("v2/command", env as unknown as Record<string, unknown>);
    assertAckOk(ack, "提交交互回应");
  },

  rewindToCheckpoint: async (client, checkpointId, dryRun = false) => {
    const sessionId = get().currentSessionId;
    if (!sessionId) return null;
    const env = buildRewindCommand(sessionId, checkpointId, { dryRun });
    const ack = await client.invoke<Record<string, unknown>>(
      "v2/command",
      env as unknown as Record<string, unknown>
    );
    assertAckOk(ack, dryRun ? "预览回滚" : "执行回滚");
    return ack ?? null;
  },
}));
