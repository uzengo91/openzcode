import React, { useMemo } from "react";
import type { OpenZCodeClient } from "../transport/client";
import { useSessionStore } from "../store/session";
import { useWorkbenchStore } from "../store/workbench";
import type { SessionSummary } from "../types";
import {
  IconBrain,
  IconClock,
  IconFork,
  IconGlobe,
  IconGrid,
  IconLink,
  IconPlus,
  IconSettings,
  IconTrash,
} from "./Icons";

interface SidebarProps {
  client: OpenZCodeClient;
  width: number;
}

function formatShortTime(raw: string | number | null | undefined): string {
  if (!raw) return "";
  if (typeof raw === "number") {
    const d = new Date(raw);
    return Number.isNaN(d.getTime()) ? "" : d.toISOString().slice(5, 16).replace("T", " ");
  }
  return String(raw).slice(5, 16).replace("T", " ");
}

function groupByWorkspace(sessions: SessionSummary[], fallbackWs: string): Array<[string, SessionSummary[]]> {
  const map = new Map<string, SessionSummary[]>();
  for (const s of sessions) {
    const key = s.workspace || fallbackWs || "默认工作区";
    const list = map.get(key) || [];
    list.push(s);
    map.set(key, list);
  }
  return Array.from(map.entries());
}

export const Sidebar: React.FC<SidebarProps> = ({ client, width }) => {
  const workspace = useSessionStore((s) => s.workspace);
  const sessions = useSessionStore((s) => s.sessions);
  const currentSessionId = useSessionStore((s) => s.currentSessionId);
  const searchQuery = useSessionStore((s) => s.searchQuery);
  const setSearchQuery = useSessionStore((s) => s.setSearchQuery);
  const runningSessionIds = useSessionStore((s) => s.runningSessionIds);
  const snapshot = useSessionStore((s) => s.getCurrentSnapshot());
  const config = useSessionStore((s) => s.config);
  const createSession = useSessionStore((s) => s.createSession);
  const openSession = useSessionStore((s) => s.openSession);
  const forkSession = useSessionStore((s) => s.forkSession);
  const deleteSession = useSessionStore((s) => s.deleteSession);

  const setActiveModal = useWorkbenchStore((s) => s.setActiveModal);
  const pushToast = useWorkbenchStore((s) => s.pushToast);

  const filtered = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return sessions;
    return sessions.filter(
      (s) =>
        (s.title || "").toLowerCase().includes(q) ||
        (s.workspace || "").toLowerCase().includes(q)
    );
  }, [sessions, searchQuery]);

  const groups = useMemo(() => groupByWorkspace(filtered, workspace), [filtered, workspace]);
  const todos = snapshot?.todos || [];

  const defaultProvider = config?.providers?.find((p) => p.id === config.defaultProviderId) ?? config?.providers?.[0];

  const handleNew = async () => {
    try {
      await createSession(client);
    } catch (err) {
      pushToast(`新建任务失败: ${err instanceof Error ? err.message : String(err)}`, "error");
    }
  };

  const handleFork = async (ev: React.MouseEvent, sessionId: string) => {
    ev.stopPropagation();
    try {
      await forkSession(client, sessionId);
      pushToast("已分支新任务", "success");
    } catch (err) {
      pushToast(`Fork 失败: ${err instanceof Error ? err.message : String(err)}`, "error");
    }
  };

  const handleDelete = async (ev: React.MouseEvent, sessionId: string) => {
    ev.stopPropagation();
    try {
      await deleteSession(client, sessionId);
      pushToast("已删除任务", "info");
    } catch (err) {
      pushToast(`删除失败: ${err instanceof Error ? err.message : String(err)}`, "error");
    }
  };

  return (
    <aside className="sidebar" style={{ width }}>
      <div className="sidebar-brand">
        <span className="brand-mark">Z</span>
        <span className="brand-title">OpenZCode</span>
      </div>

      <button type="button" className="btn primary block sidebar-new-btn" onClick={() => void handleNew()}>
        <IconPlus size={14} />
        <span>新建任务</span>
      </button>

      <div className="sidebar-quick-grid">
        <button type="button" className="quick-entry" onClick={() => setActiveModal("automations")}>
          <IconClock size={13} />
          <span>自动化</span>
        </button>
        <button type="button" className="quick-entry" onClick={() => setActiveModal("marketplace")}>
          <IconGrid size={13} />
          <span>插件市场</span>
        </button>
        <button type="button" className="quick-entry" onClick={() => setActiveModal("memory")}>
          <IconBrain size={13} />
          <span>记忆</span>
        </button>
        <button type="button" className="quick-entry" onClick={() => setActiveModal("hooks")}>
          <IconLink size={13} />
          <span>Hooks</span>
        </button>
      </div>

      <button
        type="button"
        className="quick-entry sidebar-remote-btn"
        data-testid="remote-workspaces-btn"
        aria-label="远程工作区"
        title="远程工作区 (SSH / WSL / Docker)"
        onClick={() => setActiveModal("remote")}
      >
        <IconGlobe size={13} />
        <span>远程工作区</span>
      </button>

      <input
        className="search-input"
        type="text"
        value={searchQuery}
        onChange={(e) => setSearchQuery(e.target.value)}
        placeholder="搜索任务或工作区…"
      />

      <div className="sidebar-section-head">
        <span>任务</span>
        <span className="tabular">{filtered.length}</span>
      </div>

      <div className="session-list">
        {groups.length === 0 ? (
          <div className="faint" style={{ fontSize: 11.5, padding: "12px 6px", textAlign: "center" }}>
            暂无匹配任务
          </div>
        ) : (
          groups.map(([ws, items]) => {
            const label = ws.split(/[\\/]/).filter(Boolean).slice(-2).join("/") || ws;
            return (
              <div key={ws} className="ws-group">
                {groups.length > 1 && (
                  <div className="ws-group-label" title={ws}>
                    {label}
                  </div>
                )}
                {items.map((s) => {
                  const isActive = s.id === currentSessionId;
                  const isRunning = Boolean(runningSessionIds[s.id] || s.phase === "running");
                  return (
                    <div
                      key={s.id}
                      className={`session-item ${isActive ? "active" : ""}`}
                      onClick={() => {
                        openSession(client, s.id).catch((err) =>
                          pushToast(`打开会话失败: ${err instanceof Error ? err.message : String(err)}`, "error")
                        );
                      }}
                      role="button"
                      tabIndex={0}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          void openSession(client, s.id);
                        }
                      }}
                    >
                      <div className="session-item-top">
                        <span className="session-item-title">{s.title || "新会话"}</span>
                        <span className="session-item-actions">
                          <button
                            type="button"
                            className="icon-btn"
                            title="Fork 任务"
                            onClick={(e) => void handleFork(e, s.id)}
                          >
                            <IconFork size={12} />
                          </button>
                          <button
                            type="button"
                            className="icon-btn"
                            title="删除任务"
                            onClick={(e) => void handleDelete(e, s.id)}
                          >
                            <IconTrash size={12} />
                          </button>
                        </span>
                      </div>
                      <div className="session-item-meta">
                        <span className="tabular">{formatShortTime(s.updatedAt)}</span>
                        {isRunning && <span style={{ color: "var(--green)" }}>● 运行中</span>}
                      </div>
                    </div>
                  );
                })}
              </div>
            );
          })
        )}
      </div>

      {todos.length > 0 && (
        <div className="todo-box">
          <div className="sidebar-section-head">
            <span>任务清单</span>
            <span className="tabular">
              {todos.filter((t) => t.status === "completed").length}/{todos.length}
            </span>
          </div>
          {todos.map((t, idx) => (
            <div key={t.id || idx} className={`todo-row ${t.status === "completed" ? "completed" : ""}`}>
              <span>{t.status === "completed" ? "☑" : t.status === "in_progress" ? "◐" : "○"}</span>
              <span>{t.content}</span>
            </div>
          ))}
        </div>
      )}

      <div className="provider-footer">
        <button
          type="button"
          className="provider-footer-btn"
          onClick={() => setActiveModal("settings")}
          title="打开设置"
        >
          <span className={`status-dot ${defaultProvider ? "ready" : "stopped"}`} />
          <span className="truncate">
            {defaultProvider ? `${defaultProvider.name} · ${defaultProvider.model}` : "未配置模型"}
          </span>
        </button>
        <button
          type="button"
          className="icon-btn"
          onClick={() => setActiveModal("settings")}
          title="设置"
        >
          <IconSettings size={15} />
        </button>
      </div>
    </aside>
  );
};
