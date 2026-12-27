import React, { useEffect, useMemo, useState } from "react";
import type { OpenZCodeClient } from "../transport/client";
import { formatShortcutLabel } from "../lib/shortcuts";
import { useSessionStore } from "../store/session";
import { useWorkbenchStore } from "../store/workbench";
import type { SessionSummary } from "../types";
import {
  IconActivity,
  IconArchive,
  IconBarChart,
  IconBrain,
  IconChevronDown,
  IconChevronRight,
  IconClock,
  IconCommand,
  IconEdit,
  IconFork,
  IconGlobe,
  IconGrid,
  IconLink,
  IconMoreHorizontal,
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
  const config = useSessionStore((s) => s.config);
  const createSession = useSessionStore((s) => s.createSession);
  const openSession = useSessionStore((s) => s.openSession);
  const forkSession = useSessionStore((s) => s.forkSession);
  const renameSession = useSessionStore((s) => s.renameSession);
  const archiveSession = useSessionStore((s) => s.archiveSession);
  const deleteArchivedSessions = useSessionStore((s) => s.deleteArchivedSessions);
  const deleteSession = useSessionStore((s) => s.deleteSession);

  const shortcuts = useWorkbenchStore((s) => s.shortcuts);
  const setActiveModal = useWorkbenchStore((s) => s.setActiveModal);
  const openSettingsSection = useWorkbenchStore((s) => s.openSettingsSection);
  const pushToast = useWorkbenchStore((s) => s.pushToast);

  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [menuSessionId, setMenuSessionId] = useState<string | null>(null);
  const [archivedExpanded, setArchivedExpanded] = useState(false);

  const isMac = typeof navigator !== "undefined" && /Mac|iPhone|iPad/i.test(navigator.platform);

  useEffect(() => {
    if (!menuSessionId) return;
    const onGlobalClick = () => setMenuSessionId(null);
    window.addEventListener("click", onGlobalClick);
    return () => window.removeEventListener("click", onGlobalClick);
  }, [menuSessionId]);

  const filtered = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return sessions;
    return sessions.filter(
      (s) =>
        (s.title || "").toLowerCase().includes(q) ||
        (s.workspace || "").toLowerCase().includes(q)
    );
  }, [sessions, searchQuery]);

  const activeSessions = useMemo(() => filtered.filter((s) => !s.archived), [filtered]);
  const archivedSessions = useMemo(() => filtered.filter((s) => Boolean(s.archived)), [filtered]);
  const groups = useMemo(() => groupByWorkspace(activeSessions, workspace), [activeSessions, workspace]);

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
    setMenuSessionId(null);
    try {
      await forkSession(client, sessionId);
      pushToast("已分支新任务", "success");
    } catch (err) {
      pushToast(`Fork 失败: ${err instanceof Error ? err.message : String(err)}`, "error");
    }
  };

  const startRename = (ev: React.MouseEvent, s: SessionSummary) => {
    ev.stopPropagation();
    setMenuSessionId(null);
    setRenamingId(s.id);
    setRenameDraft(s.title || "新会话");
  };

  const commitRename = async (sessionId: string) => {
    const next = renameDraft.trim();
    setRenamingId(null);
    if (!next) return;
    try {
      await renameSession(client, sessionId, next);
      pushToast("已重命名任务", "success");
    } catch (err) {
      pushToast(`重命名失败: ${err instanceof Error ? err.message : String(err)}`, "error");
    }
  };

  const handleArchiveToggle = async (ev: React.MouseEvent, s: SessionSummary) => {
    ev.stopPropagation();
    setMenuSessionId(null);
    try {
      const next = !s.archived;
      await archiveSession(client, s.id, next);
      pushToast(next ? "已归档任务" : "已恢复任务", "info");
    } catch (err) {
      pushToast(`归档操作失败: ${err instanceof Error ? err.message : String(err)}`, "error");
    }
  };

  const handleDelete = async (ev: React.MouseEvent, sessionId: string) => {
    ev.stopPropagation();
    setMenuSessionId(null);
    try {
      await deleteSession(client, sessionId);
      pushToast("已删除任务", "info");
    } catch (err) {
      pushToast(`删除失败: ${err instanceof Error ? err.message : String(err)}`, "error");
    }
  };

  const handleClearArchived = async () => {
    try {
      const count = await deleteArchivedSessions(client);
      pushToast(`已清理 ${count} 条归档任务`, "info");
    } catch (err) {
      pushToast(`清理归档失败: ${err instanceof Error ? err.message : String(err)}`, "error");
    }
  };

  const renderSessionRow = (s: SessionSummary) => {
    const isActive = s.id === currentSessionId;
    const isRunning = Boolean(runningSessionIds[s.id] || s.phase === "running");
    const isRenaming = renamingId === s.id;
    const isMenuOpen = menuSessionId === s.id;

    return (
      <div
        key={s.id}
        className={`session-item ${isActive ? "active" : ""}`}
        onClick={() => {
          if (isRenaming) return;
          openSession(client, s.id).catch((err) =>
            pushToast(`打开会话失败: ${err instanceof Error ? err.message : String(err)}`, "error")
          );
        }}
        onContextMenu={(e) => {
          e.preventDefault();
          setMenuSessionId(s.id);
        }}
        role="button"
        tabIndex={0}
        onKeyDown={(e) => {
          if (isRenaming) return;
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            void openSession(client, s.id);
          }
        }}
      >
        <div className="session-item-top">
          {isRenaming ? (
            <input
              type="text"
              className="session-rename-input"
              value={renameDraft}
              autoFocus
              onClick={(e) => e.stopPropagation()}
              onChange={(e) => setRenameDraft(e.target.value)}
              onBlur={() => void commitRename(s.id)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  void commitRename(s.id);
                } else if (e.key === "Escape") {
                  e.preventDefault();
                  setRenamingId(null);
                }
              }}
            />
          ) : (
            <span className="session-item-title">{s.title || "新会话"}</span>
          )}
          {!isRenaming && (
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
                title="更多操作"
                onClick={(e) => {
                  e.stopPropagation();
                  setMenuSessionId(isMenuOpen ? null : s.id);
                }}
              >
                <IconMoreHorizontal size={12} />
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
          )}
        </div>
        <div className="session-item-meta">
          <span className="tabular">{formatShortTime(s.updatedAt)}</span>
          {isRunning && <span style={{ color: "var(--green)" }}>● 运行中</span>}
          {s.archived && <span className="faint">归档</span>}
        </div>
        {isMenuOpen && (
          <div className="session-ctx-menu" onClick={(e) => e.stopPropagation()}>
            <button type="button" className="ctx-menu-item" onClick={(e) => startRename(e, s)}>
              <IconEdit size={12} />
              <span>重命名</span>
            </button>
            <button type="button" className="ctx-menu-item" onClick={(e) => void handleFork(e, s.id)}>
              <IconFork size={12} />
              <span>分支 (Fork)</span>
            </button>
            <button type="button" className="ctx-menu-item" onClick={(e) => void handleArchiveToggle(e, s)}>
              <IconArchive size={12} />
              <span>{s.archived ? "取消归档" : "归档"}</span>
            </button>
            <div className="ctx-menu-sep" />
            <button
              type="button"
              className="ctx-menu-item danger"
              onClick={(e) => void handleDelete(e, s.id)}
            >
              <IconTrash size={12} />
              <span>删除</span>
            </button>
          </div>
        )}
      </div>
    );
  };

  return (
    <aside className="sidebar" style={{ width }}>
      <div className="sidebar-brand">
        <span className="brand-mark">Z</span>
        <span className="brand-title">OpenZCode</span>
        <button
          type="button"
          className="icon-btn sidebar-cmd-btn"
          data-testid="command-center-trigger"
          title={`命令面板 (${formatShortcutLabel(shortcuts.commandCenter, isMac)})`}
          onClick={() => setActiveModal("commandCenter")}
        >
          <IconCommand size={13} />
        </button>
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
      </div>

      <div className="sidebar-search-row">
        <input
          className="search-input"
          type="text"
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)}
          placeholder="搜索任务或工作区…"
        />
      </div>

      <div className="sidebar-section-head">
        <span>任务</span>
        <span className="tabular">{activeSessions.length}</span>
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
                {items.map(renderSessionRow)}
              </div>
            );
          })
        )}

        {archivedSessions.length > 0 && (
          <div className="archive-group-card">
            <div className="archive-group-head">
              <button
                type="button"
                className="archive-toggle-btn"
                onClick={() => setArchivedExpanded((v) => !v)}
              >
                {archivedExpanded ? <IconChevronDown size={12} /> : <IconChevronRight size={12} />}
                <IconArchive size={12} />
                <span>已归档</span>
                <span className="tabular faint">{archivedSessions.length}</span>
              </button>
              <button
                type="button"
                className="icon-btn"
                style={{ width: 20, height: 20 }}
                title="清空全部归档任务"
                onClick={() => void handleClearArchived()}
              >
                <IconTrash size={11} />
              </button>
            </div>
            {archivedExpanded && (
              <div className="archive-list">{archivedSessions.map(renderSessionRow)}</div>
            )}
          </div>
        )}
      </div>

      <div className="sidebar-diag-row">
        <button
          type="button"
          className="quick-entry compact-diag-btn"
          title={`模型轨迹 (${formatShortcutLabel(shortcuts.openTrajectory, isMac)})`}
          onClick={() => setActiveModal("trajectory")}
        >
          <IconActivity size={12} />
          <span>轨迹</span>
        </button>
        <button
          type="button"
          className="quick-entry compact-diag-btn"
          title={`用量统计 (${formatShortcutLabel(shortcuts.openUsage, isMac)})`}
          onClick={() => openSettingsSection("usage")}
        >
          <IconBarChart size={12} />
          <span>用量</span>
        </button>
      </div>

      <div className="provider-footer">
        <button
          type="button"
          className="provider-footer-btn"
          onClick={() => openSettingsSection("providers")}
          title="打开模型设置"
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
