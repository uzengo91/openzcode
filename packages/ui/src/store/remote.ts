import { create } from "zustand";
import { REMOTE_CONTROL_METHODS } from "../lib/shared";
import { classifyRemoteError, validateRemoteUri } from "../lib/controls";
import type { OpenZCodeClient } from "../transport/client";
import type { RemoteListResult, RemoteWorkspaceEntry } from "../types";

export interface RemoteState {
  enabled: boolean | null;
  workspaces: RemoteWorkspaceEntry[];
  loading: boolean;
  connecting: boolean;
  disconnectingKey: string | null;
  errorKind: "disabled" | "unsupported" | "error" | null;
  errorMessage: string | null;

  refreshRemoteWorkspaces: (client: OpenZCodeClient) => Promise<void>;
  connectRemote: (
    client: OpenZCodeClient,
    uri: string,
    remoteCli?: string
  ) => Promise<RemoteWorkspaceEntry | null>;
  disconnectRemote: (client: OpenZCodeClient, workspaceKey: string) => Promise<boolean>;
  clearError: () => void;
}

export const useRemoteStore = create<RemoteState>((set, get) => ({
  enabled: null,
  workspaces: [],
  loading: false,
  connecting: false,
  disconnectingKey: null,
  errorKind: null,
  errorMessage: null,

  clearError: () => set({ errorKind: null, errorMessage: null }),

  refreshRemoteWorkspaces: async (client) => {
    set({ loading: true });
    try {
      const res = await client.invoke<RemoteListResult>(REMOTE_CONTROL_METHODS.REMOTE_LIST, {});
      const enabled = typeof res?.enabled === "boolean" ? res.enabled : true;
      const workspaces = Array.isArray(res?.workspaces) ? res.workspaces : [];
      set({
        enabled,
        workspaces,
        loading: false,
        errorKind: enabled ? null : "disabled",
        errorMessage: enabled
          ? null
          : "远程工作区已禁用（allowRemote 关闭）。请在启动服务端时附加 --allow-remote 参数后重试。",
      });
    } catch (err) {
      const classified = classifyRemoteError(err);
      set({
        enabled: classified.kind === "disabled" ? false : get().enabled,
        loading: false,
        errorKind: classified.kind,
        errorMessage: classified.message,
      });
    }
  },

  connectRemote: async (client, uri, remoteCli) => {
    const check = validateRemoteUri(uri);
    if (!check.ok) {
      set({ errorKind: "error", errorMessage: check.message });
      return null;
    }
    set({ connecting: true, errorKind: null, errorMessage: null });
    try {
      const params: Record<string, unknown> = { uri: check.uri };
      if (remoteCli && remoteCli.trim()) {
        params.remoteCli = remoteCli.trim();
      }
      const res = await client.invoke<RemoteWorkspaceEntry>(
        REMOTE_CONTROL_METHODS.REMOTE_CONNECT,
        params
      );
      set({ connecting: false });
      await get().refreshRemoteWorkspaces(client);
      return res ?? null;
    } catch (err) {
      const classified = classifyRemoteError(err);
      set({
        enabled: classified.kind === "disabled" ? false : get().enabled,
        connecting: false,
        errorKind: classified.kind,
        errorMessage: classified.message,
      });
      return null;
    }
  },

  disconnectRemote: async (client, wsKey) => {
    const target = String(wsKey || "").trim();
    if (!target) return false;
    set({ disconnectingKey: target, errorKind: null, errorMessage: null });
    try {
      await client.invoke(REMOTE_CONTROL_METHODS.REMOTE_DISCONNECT, { workspaceKey: target });
      set((s) => ({
        disconnectingKey: null,
        workspaces: s.workspaces.filter((w) => w.workspaceKey !== target),
      }));
      await get().refreshRemoteWorkspaces(client);
      return true;
    } catch (err) {
      const classified = classifyRemoteError(err);
      set({
        disconnectingKey: null,
        errorKind: classified.kind,
        errorMessage: classified.message,
      });
      return false;
    }
  },
}));
