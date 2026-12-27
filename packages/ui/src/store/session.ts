import { create } from "zustand";
import {
  COMMAND_TYPES,
  TOPICS,
  UNIFIED_PROTOCOL_VERSION,
  createEmptySnapshot,
  workspaceKey,
  type Effort,
  type Mode,
  type ProjectionSnapshot,
} from "../lib/shared";
import {
  DEFAULT_CLIENT_ID,
  buildQueueCommand,
  buildResolveInteractionCommand,
  buildRewindCommand,
  buildSendTextCommand,
  buildSetEffortCommand,
  buildSetGoalCommand,
  buildSwitchModeCommand,
  normalizeClientEffort,
  normalizeClientMode,
  type ImageAttachmentPayload,
} from "../lib/commands";
import { parseProjectionTopic } from "../lib/controls";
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
  subscribedSessionsIndexTopic: string | null;
  subscribedWorkspaceConfigTopic: string | null;
  /** Authoritative ConversationSnapshot map keyed by sessionId (single source of truth). */
  snapshots: Record<string, ProjectionSnapshot>;
  /** Transient interaction status overlays only for legacy fallback events. */
  draft: string;
  searchQuery: string;
  slashCommands: SlashCommandEntry[];
  runningSessionIds: Record<string, boolean>;

  setWorkspace: (workspace: string, explicitWsKey?: string) => void;
  setEngineStatus: (status: EngineStatus) => void;
  setConfig: (config: AppConfig | null) => void;
  setSessions: (sessions: SessionSummary[]) => void;
  setCurrentSessionId: (sessionId: string | null) => void;
  setSubscribedTopic: (topic: string | null) => void;
  upsertSnapshot: (sessionId: string, snapshot: ProjectionSnapshot) => void;
  applySessionsIndexSnapshot: (snapshot: unknown) => void;
  applyWorkspaceConfigSnapshot: (snapshot: unknown) => void;
  handleProjectionTopicUpdate: (topic: string, snapshot: ProjectionSnapshot) => void;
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
  syncWorkspaceTopics: (client: OpenZCodeClient, targetWsKey?: string) => Promise<void>;
  unsubscribeWorkspaceTopics: (client: OpenZCodeClient) => Promise<void>;
  refreshConfig: (client: OpenZCodeClient) => Promise<void>;
  refreshSessions: (client: OpenZCodeClient) => Promise<void>;
  refreshSlashCommands: (client: OpenZCodeClient) => Promise<void>;
  openSession: (client: OpenZCodeClient, sessionId: string) => Promise<void>;
  createSession: (client: OpenZCodeClient, title?: string) => Promise<SessionSummary | null>;
  forkSession: (client: OpenZCodeClient, sessionId: string) => Promise<SessionSummary | null>;
  renameSession: (client: OpenZCodeClient, sessionId: string, title: string) => Promise<void>;
  archiveSession: (client: OpenZCodeClient, sessionId: string, archived?: boolean) => Promise<void>;
  deleteArchivedSessions: (client: OpenZCodeClient) => Promise<number>;
  deleteSession: (client: OpenZCodeClient, sessionId: string) => Promise<void>;
  fetchInputHistory: (client: OpenZCodeClient, sessionId?: string | null) => Promise<string[]>;
  fetchUsageStats: (client: OpenZCodeClient, days?: number) => Promise<import("../types").UsageStatsResult | null>;
  sendText: (
    client: OpenZCodeClient,
    text: string,
    attachments?: ImageAttachmentPayload[]
  ) => Promise<void>;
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
  subscribedSessionsIndexTopic: null,
  subscribedWorkspaceConfigTopic: null,
  snapshots: {},
  draft: "",
  searchQuery: "",
  slashCommands: [],
  runningSessionIds: {},

  setWorkspace: (workspace, explicitWsKey) =>
    set({
      workspace,
      wsKey:
        typeof explicitWsKey === "string" && explicitWsKey.trim()
          ? explicitWsKey.trim()
          : workspaceKey(workspace),
    }),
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

  applySessionsIndexSnapshot: (snapshot) => {
    if (!snapshot || typeof snapshot !== "object") return;
    const rec = snapshot as Record<string, unknown>;
    if (!Array.isArray(rec.sessions)) return;
    const list = rec.sessions as SessionSummary[];
    set((s) => {
      const nextRunning = { ...s.runningSessionIds };
      for (const item of list) {
        if (!item?.id || !item.phase) continue;
        // Prefer authoritative conversation snapshot if already loaded.
        if (s.snapshots[item.id]) continue;
        nextRunning[item.id] =
          item.phase === "running" ||
          item.phase === "waiting_interaction" ||
          item.phase === "compacting";
      }
      return { sessions: list, runningSessionIds: nextRunning };
    });
  },

  applyWorkspaceConfigSnapshot: (snapshot) => {
    if (!snapshot || typeof snapshot !== "object") return;
    const rec = snapshot as Record<string, unknown>;
    set((s) => {
      let nextConfig = s.config;
      if (rec.config && typeof rec.config === "object" && !Array.isArray(rec.config)) {
        nextConfig = rec.config as AppConfig;
      } else if (
        Array.isArray(rec.providers) ||
        "defaultProviderId" in rec ||
        "permissionMode" in rec ||
        "effort" in rec
      ) {
        nextConfig = {
          ...(s.config || { providers: [] }),
          ...(Array.isArray(rec.providers) ? { providers: rec.providers as AppConfig["providers"] } : {}),
          ...("defaultProviderId" in rec
            ? { defaultProviderId: rec.defaultProviderId as AppConfig["defaultProviderId"] }
            : {}),
          ...("permissionMode" in rec
            ? { permissionMode: rec.permissionMode as AppConfig["permissionMode"] }
            : {}),
          ...("effort" in rec ? { effort: rec.effort as AppConfig["effort"] } : {}),
        };
      }
      const nextCommands = Array.isArray(rec.commands)
        ? (rec.commands as SlashCommandEntry[])
        : s.slashCommands;
      return {
        config: nextConfig,
        slashCommands: nextCommands,
      };
    });
  },

  handleProjectionTopicUpdate: (topic, snapshot) => {
    const parsed = parseProjectionTopic(topic);
    if (parsed.kind === "conversation") {
      get().upsertSnapshot(parsed.sessionId, snapshot);
      return;
    }
    const activeKey = get().wsKey;
    if (!activeKey) return;
    if (parsed.kind === "sessions-index") {
      if (workspaceKey(parsed.wsKey) === workspaceKey(activeKey)) {
        get().applySessionsIndexSnapshot(snapshot);
      }
      return;
    }
    if (parsed.kind === "workspace-config") {
      if (workspaceKey(parsed.wsKey) === workspaceKey(activeKey)) {
        get().applyWorkspaceConfigSnapshot(snapshot);
      }
    }
  },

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

  syncWorkspaceTopics: async (client, targetWsKey) => {
    const resolvedKey =
      typeof targetWsKey === "string" && targetWsKey.trim()
        ? targetWsKey.trim()
        : get().wsKey;
    const prevIdxTopic = get().subscribedSessionsIndexTopic;
    const prevCfgTopic = get().subscribedWorkspaceConfigTopic;
    const nextIdxTopic = resolvedKey ? TOPICS.sessionsIndexTopic(resolvedKey) : null;
    const nextCfgTopic = resolvedKey ? TOPICS.workspaceConfigTopic(resolvedKey) : null;

    const unsubs: Array<Promise<void>> = [];
    if (prevIdxTopic && prevIdxTopic !== nextIdxTopic) {
      unsubs.push(client.unsubscribeTopic(prevIdxTopic));
      client.clearSnapshot(prevIdxTopic);
    }
    if (prevCfgTopic && prevCfgTopic !== nextCfgTopic) {
      unsubs.push(client.unsubscribeTopic(prevCfgTopic));
      client.clearSnapshot(prevCfgTopic);
    }
    if (unsubs.length > 0) {
      await Promise.all(unsubs);
    }

    set({
      subscribedSessionsIndexTopic: nextIdxTopic,
      subscribedWorkspaceConfigTopic: nextCfgTopic,
    });

    if (!nextIdxTopic || !nextCfgTopic) return;

    const [idxSnap, cfgSnap] = await Promise.all([
      nextIdxTopic !== prevIdxTopic
        ? client.subscribeTopic(nextIdxTopic, { optional: true }).catch(() => null)
        : Promise.resolve(null),
      nextCfgTopic !== prevCfgTopic
        ? client.subscribeTopic(nextCfgTopic, { optional: true }).catch(() => null)
        : Promise.resolve(null),
    ]);

    // Guard against workspace switching while subscribe RPCs were in flight.
    if (get().subscribedSessionsIndexTopic === nextIdxTopic && idxSnap) {
      get().applySessionsIndexSnapshot(idxSnap);
    }
    if (get().subscribedWorkspaceConfigTopic === nextCfgTopic && cfgSnap) {
      get().applyWorkspaceConfigSnapshot(cfgSnap);
    }
  },

  unsubscribeWorkspaceTopics: async (client) => {
    const prevIdxTopic = get().subscribedSessionsIndexTopic;
    const prevCfgTopic = get().subscribedWorkspaceConfigTopic;
    set({
      subscribedSessionsIndexTopic: null,
      subscribedWorkspaceConfigTopic: null,
    });
    const unsubs: Array<Promise<void>> = [];
    if (prevIdxTopic) {
      unsubs.push(client.unsubscribeTopic(prevIdxTopic));
      client.clearSnapshot(prevIdxTopic);
    }
    if (prevCfgTopic) {
      unsubs.push(client.unsubscribeTopic(prevCfgTopic));
      client.clearSnapshot(prevCfgTopic);
    }
    if (unsubs.length > 0) {
      await Promise.all(unsubs);
    }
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

  sendText: async (client, text, attachments) => {
    const trimmed = text.trim();
    const validAttachments = Array.isArray(attachments) ? attachments.slice(0, 4) : [];
    if (!trimmed && validAttachments.length === 0) return;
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
      ...(validAttachments.length > 0 ? { attachments: validAttachments } : {}),
    });
    const ack = await client.invoke("v2/command", env as unknown as Record<string, unknown>);
    assertAckOk(ack, "发送消息");
  },

  stopTurn: async (client) => {
    const sessionId = get().currentSessionId;
    if (!sessionId) return;
    await client.invoke("v2/command", {
      protocolVersion: UNIFIED_PROTOCOL_VERSION,
      commandId: `cmd_stop_${Date.now()}`,
      clientId: DEFAULT_CLIENT_ID,
      sessionId,
      type: COMMAND_TYPES.STOP,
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
          protocolVersion: UNIFIED_PROTOCOL_VERSION,
          commandId: `cmd_model_${Date.now()}`,
          clientId: DEFAULT_CLIENT_ID,
          sessionId,
          type: COMMAND_TYPES.SWITCH_MODEL_CONFIG,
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

  renameSession: async (client, sessionId, title) => {
    const trimmed = title.trim();
    if (!sessionId || !trimmed) return;
    await client.invoke("session/rename", { sessionId, title: trimmed });
    set((s) => ({
      sessions: s.sessions.map((item) => (item.id === sessionId ? { ...item, title: trimmed } : item)),
    }));
  },

  archiveSession: async (client, sessionId, archived = true) => {
    if (!sessionId) return;
    await client.invoke("session/archive", { sessionId, archived });
    set((s) => ({
      sessions: s.sessions.map((item) => (item.id === sessionId ? { ...item, archived } : item)),
    }));
  },

  deleteArchivedSessions: async (client) => {
    const ws = get().workspace;
    const res = await client.invoke<{ deleted?: number }>("session/deleteArchived", ws ? { workspace: ws } : {});
    set((s) => {
      const remaining = s.sessions.filter((item) => !item.archived);
      const currentAlive = remaining.some((item) => item.id === s.currentSessionId);
      return {
        sessions: remaining,
        currentSessionId: currentAlive ? s.currentSessionId : (remaining[0]?.id ?? null),
      };
    });
    return Number(res?.deleted || 0);
  },

  fetchInputHistory: async (client, sessionId) => {
    try {
      const res = await client.invoke<unknown>("session/inputHistory", sessionId ? { sessionId } : {});
      if (Array.isArray(res)) {
        return res
          .map((item) => (typeof item === "string" ? item : typeof (item as { text?: unknown })?.text === "string" ? String((item as { text: unknown }).text) : ""))
          .filter(Boolean);
      }
      if (res && typeof res === "object" && Array.isArray((res as { history?: unknown[] }).history)) {
        return (res as { history: unknown[] }).history
          .map((item) => (typeof item === "string" ? item : ""))
          .filter(Boolean);
      }
    } catch {}
    return [];
  },

  fetchUsageStats: async (client, days = 28) => {
    try {
      const res = await client.invoke<import("../types").UsageStatsResult>("usage/stats", { days });
      return res && typeof res === "object" ? res : null;
    } catch {
      return null;
    }
  },
}));
