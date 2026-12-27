import React, { useMemo, useState } from "react";
import { useSessionStore } from "../store/session";
import type { ProjectionItem } from "../lib/shared";
import { IconChevronDown, IconChevronRight, IconClose, IconSearch } from "./Icons";

interface TrajectoryModalProps {
  onClose: () => void;
}

type RoleFilter = "all" | "user" | "assistant" | "reasoning" | "tool" | "subagent" | "compact";

const ROLE_FILTERS: Array<{ id: RoleFilter; label: string }> = [
  { id: "all", label: "全部" },
  { id: "user", label: "用户" },
  { id: "assistant", label: "助手" },
  { id: "reasoning", label: "思考" },
  { id: "tool", label: "工具" },
  { id: "subagent", label: "子代理" },
  { id: "compact", label: "压缩" },
];

function roleKey(item: ProjectionItem): RoleFilter {
  const k = String(item.kind || "");
  if (k === "user") return "user";
  if (k === "assistant") return "assistant";
  if (k === "reasoning") return "reasoning";
  if (k === "tool_call" || k === "tool") return "tool";
  if (k === "subagent") return "subagent";
  return "compact";
}

function summarize(item: ProjectionItem): string {
  if (typeof item.text === "string" && item.text.trim()) {
    return item.text.trim().slice(0, 140);
  }
  if (item.name) {
    return `${String(item.name)} (${String(item.status || "done")})`;
  }
  if (item.description) {
    return String(item.description).slice(0, 120);
  }
  if (Array.isArray(item.parts)) {
    const firstText = (item.parts as Array<Record<string, unknown>>).find(
      (p) => p?.type === "text" && typeof p.text === "string"
    );
    if (firstText && typeof firstText.text === "string") return firstText.text.slice(0, 140);
    return `${item.parts.length} parts`;
  }
  return item.id;
}

export const TrajectoryModal: React.FC<TrajectoryModalProps> = ({ onClose }) => {
  const snapshot = useSessionStore((s) => s.getCurrentSnapshot());
  const [filter, setFilter] = useState<RoleFilter>("all");
  const [query, setQuery] = useState("");
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});

  const items = snapshot?.items ?? [];

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return items.filter((item) => {
      const rk = roleKey(item);
      if (filter !== "all" && rk !== filter) return false;
      if (!q) return true;
      try {
        return JSON.stringify(item).toLowerCase().includes(q);
      } catch {
        return summarize(item).toLowerCase().includes(q);
      }
    });
  }, [items, filter, query]);

  return (
    <div className="modal-backdrop" onMouseDown={onClose} data-testid="trajectory-modal">
      <div
        className="modal-dialog"
        style={{ width: "min(860px, 100%)", maxHeight: "86vh" }}
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="modal-head">
          <h2>模型轨迹时间线 · {snapshot?.title || "当前会话"}</h2>
          <button type="button" className="icon-btn" onClick={onClose} title="关闭">
            <IconClose size={16} />
          </button>
        </div>

        <div className="modal-body" style={{ gap: 10 }}>
          <div className="traj-toolbar">
            <div className="traj-search-wrap">
              <IconSearch size={13} className="muted" />
              <input
                type="text"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="检索轨迹消息、工具名或参数…"
              />
            </div>
            <div className="traj-filter-pills">
              {ROLE_FILTERS.map((rf) => (
                <button
                  key={rf.id}
                  type="button"
                  className={`btn sm ${filter === rf.id ? "primary" : "ghost"}`}
                  onClick={() => setFilter(rf.id)}
                >
                  {rf.label}
                </button>
              ))}
            </div>
          </div>

          <div className="muted tabular" style={{ fontSize: 11.5 }}>
            共 {filtered.length} / {items.length} 条记录
            {snapshot?.usage?.totalTokens
              ? ` · 累计 ${snapshot.usage.totalTokens} tokens`
              : ""}
          </div>

          {filtered.length === 0 ? (
            <div className="pane-empty" style={{ padding: 32 }}>
              当前筛选下暂无轨迹事件
            </div>
          ) : (
            <div className="traj-timeline">
              {filtered.map((item, idx) => {
                const rk = roleKey(item);
                const open = Boolean(expanded[item.id]);
                const ms = typeof item.ms === "number" ? `${item.ms}ms` : null;
                return (
                  <div key={item.id || idx} className={`traj-row role-${rk}`}>
                    <span className={`traj-dot role-${rk}`} />
                    <div className="traj-card">
                      <button
                        type="button"
                        className="traj-card-head"
                        onClick={() => setExpanded((s) => ({ ...s, [item.id]: !open }))}
                      >
                        {open ? <IconChevronDown size={12} /> : <IconChevronRight size={12} />}
                        <span className={`traj-role-tag role-${rk}`}>{String(item.kind || rk)}</span>
                        <span className="truncate" style={{ flex: 1 }}>
                          {summarize(item)}
                        </span>
                        {ms && <span className="badge mono tabular">{ms}</span>}
                      </button>
                      {open && (
                        <pre className="traj-payload">{JSON.stringify(item, null, 2)}</pre>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
