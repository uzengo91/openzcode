import React, { useEffect, useState } from "react";
import { TOPICS } from "../lib/shared";
import type { OpenZCodeClient } from "../transport/client";
import { usePlatformStore } from "../store/platform";
import { useRemoteStore } from "../store/remote";
import { useSessionStore } from "../store/session";
import { useWorkbenchStore } from "../store/workbench";
import type { RemoteWorkspaceEntry } from "../types";
import { IconClose, IconGlobe, IconRefresh } from "./Icons";

interface RemoteWorkspacesModalProps {
  client: OpenZCodeClient;
  onClose: () => void;
}

export const RemoteWorkspacesModal: React.FC<RemoteWorkspacesModalProps> = ({
  client,
  onClose,
}) => {
  const enabled = useRemoteStore((s) => s.enabled);
  const workspaces = useRemoteStore((s) => s.workspaces);
  const loading = useRemoteStore((s) => s.loading);
  const connecting = useRemoteStore((s) => s.connecting);
  const disconnectingKey = useRemoteStore((s) => s.disconnectingKey);
  const errorKind = useRemoteStore((s) => s.errorKind);
  const errorMessage = useRemoteStore((s) => s.errorMessage);
  const refreshRemoteWorkspaces = useRemoteStore((s) => s.refreshRemoteWorkspaces);
  const connectRemote = useRemoteStore((s) => s.connectRemote);
  const disconnectRemote = useRemoteStore((s) => s.disconnectRemote);
  const clearError = useRemoteStore((s) => s.clearError);

  const currentWsKey = useSessionStore((s) => s.wsKey);
  const pushToast = useWorkbenchStore((s) => s.pushToast);

  const [uri, setUri] = useState("");
  const [remoteCli, setRemoteCli] = useState("");

  useEffect(() => {
    void refreshRemoteWorkspaces(client);
  }, [client, refreshRemoteWorkspaces]);

  const handleEnterWorkspace = async (entry: RemoteWorkspaceEntry) => {
    const nextKey = entry.workspaceKey || entry.workspaceIdentity;
    if (!nextKey || nextKey === currentWsKey) {
      onClose();
      return;
    }
    const prevTopic = useSessionStore.getState().subscribedTopic;
    if (prevTopic) await client.unsubscribeTopic(prevTopic);
    await useSessionStore.getState().unsubscribeWorkspaceTopics(client);

    client.setActiveWorkspaceKey?.(nextKey);
    useSessionStore.getState().setWorkspace(entry.workspaceIdentity || entry.workspacePath, nextKey);
    useSessionStore.getState().setCurrentSessionId(null);
    useSessionStore.getState().setSubscribedTopic(null);
    useSessionStore.getState().clearSnapshots();
    usePlatformStore.getState().resetWorkspaceCaches();
    useWorkbenchStore.getState().setActiveFilePath(null);

    await Promise.all([
      useSessionStore.getState().syncWorkspaceTopics(client, nextKey).catch(() => {}),
      useSessionStore.getState().refreshSessions(client).catch(() => {}),
      useSessionStore.getState().refreshSlashCommands(client),
      usePlatformStore.getState().loadDir(client, "."),
      usePlatformStore.getState().refreshGit(client),
    ]);

    const sessions = useSessionStore.getState().sessions;
    if (sessions.length > 0) {
      client.clearSnapshot(TOPICS.conversationTopic(sessions[0].id));
      await useSessionStore.getState().openSession(client, sessions[0].id).catch(() => {});
    }
    pushToast(`已切换至远程工作区: ${entry.workspaceIdentity}`, "success");
    onClose();
  };

  const handleConnect = async (ev: React.FormEvent) => {
    ev.preventDefault();
    const created = await connectRemote(client, uri, remoteCli || undefined);
    if (created) {
      setUri("");
      setRemoteCli("");
      pushToast(`已连接远程工作区: ${created.workspaceIdentity}`, "success");
    }
  };

  const handleDisconnect = async (entry: RemoteWorkspaceEntry) => {
    const ok = await disconnectRemote(client, entry.workspaceKey);
    if (!ok) return;
    if (entry.workspaceKey === currentWsKey) {
      const prevTopic = useSessionStore.getState().subscribedTopic;
      if (prevTopic) await client.unsubscribeTopic(prevTopic);
      await useSessionStore.getState().unsubscribeWorkspaceTopics(client);
      client.setActiveWorkspaceKey?.(null);
      useSessionStore.getState().setCurrentSessionId(null);
      useSessionStore.getState().setSubscribedTopic(null);
      useSessionStore.getState().clearSnapshots();
      usePlatformStore.getState().resetWorkspaceCaches();
      useWorkbenchStore.getState().setActiveFilePath(null);
      try {
        const info = await client.getInfo();
        const ws = typeof info.workspace === "string" ? info.workspace : "";
        const wsKey =
          typeof info.workspaceKey === "string" && info.workspaceKey.trim()
            ? info.workspaceKey.trim()
            : undefined;
        if (ws) {
          useSessionStore.getState().setWorkspace(ws, wsKey);
          await Promise.all([
            useSessionStore.getState().syncWorkspaceTopics(client, wsKey).catch(() => {}),
            useSessionStore.getState().refreshSessions(client).catch(() => {}),
            useSessionStore.getState().refreshSlashCommands(client),
            usePlatformStore.getState().loadDir(client, "."),
            usePlatformStore.getState().refreshGit(client),
          ]);
        }
      } catch {
        // Leave workspace state cleared if server info cannot be refreshed.
      }
      pushToast("当前活动的远程工作区已断开，已尝试切回默认本地工作区。", "warn");
    } else {
      pushToast(`已断开远程工作区: ${entry.workspaceIdentity}`, "info");
    }
  };

  const isDisabled = enabled === false || errorKind === "disabled";
  const isUnsupported = errorKind === "unsupported";

  return (
    <div className="modal-dialog" data-testid="remote-workspaces-modal">
      <div className="modal-head">
        <h2 style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
          <IconGlobe size={15} />
          <span>远程工作区 Remote Workspaces</span>
        </h2>
        <div style={{ display: "flex", gap: 4 }}>
          <button
            type="button"
            className="icon-btn"
            onClick={() => void refreshRemoteWorkspaces(client)}
            disabled={loading}
            title="刷新远程工作区列表"
            aria-label="刷新远程工作区列表"
          >
            <IconRefresh size={14} />
          </button>
          <button
            type="button"
            className="icon-btn"
            onClick={onClose}
            aria-label="关闭远程工作区弹窗"
          >
            <IconClose size={15} />
          </button>
        </div>
      </div>

      <div className="modal-body">
        {isDisabled && (
          <div className="inline-banner warn" role="status" data-testid="remote-disabled-banner">
            <strong>远程工作区未启用（allowRemote 关闭）</strong>
            <span>
              {errorMessage ||
                "服务端默认关闭远程工作区能力。请在启动服务时附加 --allow-remote 参数后重试。"}
            </span>
          </div>
        )}

        {isUnsupported && errorMessage && (
          <div className="inline-banner info" role="status" data-testid="remote-unsupported-banner">
            {errorMessage}
          </div>
        )}

        {errorKind === "error" && errorMessage && (
          <div className="inline-banner warn" role="alert" data-testid="remote-error-banner">
            <span>{errorMessage}</span>
            <button type="button" className="btn ghost sm" onClick={clearError}>
              忽略
            </button>
          </div>
        )}

        <section className="modal-section">
          <h3>
            <span>连接远程工作区</span>
            <span className={`badge ${isDisabled ? "yellow" : enabled ? "green" : ""}`}>
              {isDisabled ? "已禁用" : enabled ? "已启用" : "待检测"}
            </span>
          </h3>
          <form className="form-card" onSubmit={(e) => void handleConnect(e)}>
            <div className="form-grid">
              <label className="span2">
                远程 URI（SSH / WSL / Docker）
                <input
                  data-testid="remote-uri-input"
                  value={uri}
                  onChange={(e) => setUri(e.target.value)}
                  placeholder="ssh://user@host/path/to/repo"
                  disabled={connecting || isDisabled || isUnsupported}
                />
              </label>
              <label className="span2">
                远端 CLI 路径（可选）
                <input
                  data-testid="remote-cli-input"
                  value={remoteCli}
                  onChange={(e) => setRemoteCli(e.target.value)}
                  placeholder="留空默认使用远端 PATH 中的 openzcode"
                  disabled={connecting || isDisabled || isUnsupported}
                />
              </label>
            </div>
            <div className="control-footer-row">
              <span className="faint" style={{ fontSize: 11 }}>
                示例：<code className="md-inline-code">wsl://Ubuntu/home/dev/app</code> ·{" "}
                <code className="md-inline-code">docker://container/workspace</code>
              </span>
              <button
                type="submit"
                className="btn primary sm"
                data-testid="remote-connect-btn"
                disabled={connecting || isDisabled || isUnsupported}
                title={isDisabled ? "请使用 --allow-remote 启动服务端" : undefined}
              >
                {connecting ? "连接中…" : "连接"}
              </button>
            </div>
          </form>
        </section>

        <section className="modal-section">
          <h3>
            <span>已连接工作区</span>
            <span className="tabular faint">{workspaces.length}</span>
          </h3>
          {loading && workspaces.length === 0 ? (
            <div className="faint" style={{ fontSize: 11.5 }}>正在加载…</div>
          ) : workspaces.length === 0 ? (
            <div className="faint" style={{ fontSize: 11.5 }}>
              {isDisabled ? "当前服务端未开启远程连接。" : "暂无已连接的远程工作区。"}
            </div>
          ) : (
            workspaces.map((entry) => {
              const isActive = entry.workspaceKey === currentWsKey;
              const isDisconnecting = disconnectingKey === entry.workspaceKey;
              return (
                <div key={entry.workspaceKey} className="list-row remote-ws-row">
                  <span className={`status-dot ${entry.ready ? "ready" : "starting"}`} />
                  <span className="badge mono">{entry.kind}</span>
                  <div className="remote-ws-meta">
                    <span className="mono truncate" title={entry.workspaceIdentity}>
                      {entry.workspaceIdentity}
                    </span>
                    <span className="faint mono truncate" style={{ fontSize: 11 }} title={entry.workspacePath}>
                      {entry.workspacePath}
                    </span>
                  </div>
                  {isActive && <span className="badge blue">当前</span>}
                  <button
                    type="button"
                    className="btn ghost sm"
                    onClick={() => void handleEnterWorkspace(entry)}
                    data-testid="remote-enter-btn"
                  >
                    {isActive ? "返回" : "进入"}
                  </button>
                  <button
                    type="button"
                    className="btn danger sm"
                    disabled={isDisconnecting}
                    onClick={() => void handleDisconnect(entry)}
                    data-testid="remote-disconnect-btn"
                  >
                    {isDisconnecting ? "断开中…" : "断开"}
                  </button>
                </div>
              );
            })
          )}
        </section>
      </div>
    </div>
  );
};
