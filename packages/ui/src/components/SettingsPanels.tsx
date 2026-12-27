import React, { useEffect, useMemo, useState } from "react";
import type { OpenZCodeClient } from "../transport/client";
import {
  SHORTCUT_DEFINITIONS,
  formatShortcutLabel,
  normalizeKeyEventBinding,
  type ShortcutActionId,
} from "../lib/shortcuts";
import { useSessionStore } from "../store/session";
import { useWorkbenchStore } from "../store/workbench";
import type { ThemePreference, UsageStatsResult } from "../types";
import { IconRefresh } from "./Icons";

export const AppearancePanel: React.FC = () => {
  const themePreference = useWorkbenchStore((s) => s.themePreference);
  const setThemePreference = useWorkbenchStore((s) => s.setThemePreference);
  const uiFontSize = useWorkbenchStore((s) => s.uiFontSize);
  const setUiFontSize = useWorkbenchStore((s) => s.setUiFontSize);
  const codeFontSize = useWorkbenchStore((s) => s.codeFontSize);
  const setCodeFontSize = useWorkbenchStore((s) => s.setCodeFontSize);
  const wrapLines = useWorkbenchStore((s) => s.wrapLines);
  const setWrapLines = useWorkbenchStore((s) => s.setWrapLines);
  const workspace = useSessionStore((s) => s.workspace);

  const themes: Array<{ id: ThemePreference; label: string; desc: string }> = [
    { id: "system", label: "跟随系统", desc: "自动同步操作系统深浅模式" },
    { id: "dark", label: "深色 (Zai Dark)", desc: "#161616 / #202020 冷静石墨阶" },
    { id: "light", label: "浅色 (Zai Light)", desc: "#f0f0f0 / #f8f8f8 清晰纸面阶" },
  ];

  return (
    <section className="modal-section" data-testid="settings-appearance-section">
      <h3>外观与字号 (Appearance)</h3>
      <div className="muted" style={{ fontSize: 12 }}>
        切换主题偏好（跟随系统 / Zai Dark / Zai Light）与界面/代码字号缩放。仅修改{" "}
        <code className="md-inline-code">--ui-font-size</code>，不破坏图标与布局比例。
      </div>

      <div className="perm-grid" style={{ gridTemplateColumns: "repeat(3, minmax(0, 1fr))" }}>
        {themes.map((t) => (
          <button
            key={t.id}
            type="button"
            className={`perm-choice ${themePreference === t.id ? "selected" : ""}`}
            style={{ textAlign: "left", flexDirection: "column", alignItems: "flex-start" }}
            onClick={() => setThemePreference(t.id)}
          >
            <strong style={{ fontSize: 12.5 }}>{t.label}</strong>
            <span className="faint" style={{ fontSize: 11 }}>{t.desc}</span>
          </button>
        ))}
      </div>

      <div className="appearance-row">
        <div>
          <div style={{ fontWeight: 500, fontSize: 12.5 }}>界面字号 (--ui-font-size)</div>
          <div className="faint" style={{ fontSize: 11 }}>影响正文、菜单、按钮与标题字阶</div>
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <input
            type="range"
            min={12}
            max={18}
            step={1}
            value={uiFontSize}
            onChange={(e) => setUiFontSize(Number(e.target.value))}
          />
          <span className="badge mono tabular">{uiFontSize}px</span>
          <button type="button" className="btn ghost sm" onClick={() => setUiFontSize(14)}>
            重置
          </button>
        </div>
      </div>

      <div className="appearance-row">
        <div>
          <div style={{ fontWeight: 500, fontSize: 12.5 }}>代码与 Diff 字号</div>
          <div className="faint" style={{ fontSize: 11 }}>仅影响 Files 代码查看器与 Git Diff</div>
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <input
            type="range"
            min={11}
            max={18}
            step={1}
            value={codeFontSize}
            onChange={(e) => setCodeFontSize(Number(e.target.value))}
          />
          <span className="badge mono tabular">{codeFontSize}px</span>
        </div>
      </div>

      <div className="appearance-row">
        <div>
          <div style={{ fontWeight: 500, fontSize: 12.5 }}>代码长行自动换行</div>
          <div className="faint" style={{ fontSize: 11 }}>在 Files 查看器中启用软换行</div>
        </div>
        <button
          type="button"
          className={`btn sm ${wrapLines ? "primary" : ""}`}
          onClick={() => setWrapLines(!wrapLines)}
        >
          {wrapLines ? "已开启" : "已关闭"}
        </button>
      </div>

      <div className="inline-banner info">
        <span className="muted">当前工作区</span>
        <span className="mono truncate" style={{ maxWidth: 360 }}>{workspace || "未选择"}</span>
      </div>
    </section>
  );
};

export const ShortcutsPanel: React.FC = () => {
  const shortcuts = useWorkbenchStore((s) => s.shortcuts);
  const setShortcutBinding = useWorkbenchStore((s) => s.setShortcutBinding);
  const resetShortcuts = useWorkbenchStore((s) => s.resetShortcuts);
  const [recordingId, setRecordingId] = useState<ShortcutActionId | null>(null);
  const isMac = typeof navigator !== "undefined" && /Mac|iPhone|iPad/i.test(navigator.platform);

  useEffect(() => {
    if (!recordingId) return;
    const onKey = (ev: KeyboardEvent) => {
      ev.preventDefault();
      ev.stopPropagation();
      if (ev.key === "Escape") {
        setRecordingId(null);
        return;
      }
      const next = normalizeKeyEventBinding(ev);
      if (next) {
        setShortcutBinding(recordingId, next);
        setRecordingId(null);
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [recordingId, setShortcutBinding]);

  return (
    <section className="modal-section" data-testid="settings-shortcuts-section">
      <div className="control-footer-row">
        <h3>键盘快捷键 (Shortcuts)</h3>
        <button type="button" className="btn sm" onClick={resetShortcuts}>
          恢复默认
        </button>
      </div>
      <div className="muted" style={{ fontSize: 12 }}>
        点击右侧快捷键按钮即可录制新键位（按 Esc 取消录制）。
      </div>

      <div className="shortcut-table">
        {SHORTCUT_DEFINITIONS.map((def) => {
          const recording = recordingId === def.id;
          return (
            <div key={def.id} className="shortcut-row">
              <div style={{ minWidth: 0 }}>
                <span style={{ fontWeight: 500, fontSize: 12.5 }}>{def.label}</span>
                <span className="faint" style={{ marginLeft: 8, fontSize: 11 }}>{def.category}</span>
              </div>
              <button
                type="button"
                className={`btn sm mono ${recording ? "primary" : ""}`}
                onClick={() => setRecordingId(recording ? null : def.id)}
              >
                {recording ? "请按下快捷键…" : formatShortcutLabel(shortcuts[def.id], isMac)}
              </button>
            </div>
          );
        })}
      </div>
    </section>
  );
};

function heatLevel(tokens: number, maxTokens: number): number {
  if (tokens <= 0 || maxTokens <= 0) return 0;
  const ratio = tokens / maxTokens;
  if (ratio < 0.25) return 1;
  if (ratio < 0.5) return 2;
  if (ratio < 0.78) return 3;
  return 4;
}

export const UsageStatsPanel: React.FC<{ client: OpenZCodeClient }> = ({ client }) => {
  const fetchUsageStats = useSessionStore((s) => s.fetchUsageStats);
  const [stats, setStats] = useState<UsageStatsResult | null>(null);
  const [loading, setLoading] = useState(false);

  const load = async () => {
    setLoading(true);
    try {
      const res = await fetchUsageStats(client, 28);
      setStats(res);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
  }, [client]);

  const maxDailyTokens = useMemo(
    () => Math.max(0, ...(stats?.daily || []).map((d) => d.tokens)),
    [stats]
  );
  const maxModelTokens = useMemo(
    () => Math.max(1, ...(stats?.byModel || []).map((m) => m.totalTokens)),
    [stats]
  );
  const errorRate =
    stats && stats.toolCalls > 0
      ? `${((stats.toolErrors / stats.toolCalls) * 100).toFixed(1)}%`
      : "0.0%";

  return (
    <section className="modal-section" data-testid="settings-usage-section">
      <div className="control-footer-row">
        <h3>用量统计仪表盘 (Usage Stats)</h3>
        <button type="button" className="btn sm" onClick={() => void load()} disabled={loading}>
          <IconRefresh size={12} />
          <span>{loading ? "加载中…" : "刷新"}</span>
        </button>
      </div>

      {!stats ? (
        <div className="muted" style={{ fontSize: 12 }}>
          {loading ? "正在汇总本地 SQLite / JSON 用量记录…" : "暂无可用统计（后端未返回 usage/stats）"}
        </div>
      ) : (
        <>
          <div className="usage-kpi-grid">
            <div className="usage-kpi-card">
              <div className="faint" style={{ fontSize: 11 }}>总 Tokens</div>
              <div className="usage-kpi-value tabular">{stats.totalTokens.toLocaleString()}</div>
              <div className="faint tabular" style={{ fontSize: 10.5 }}>
                {stats.promptTokens.toLocaleString()} in / {stats.completionTokens.toLocaleString()} out
              </div>
            </div>
            <div className="usage-kpi-card">
              <div className="faint" style={{ fontSize: 11 }}>模型请求</div>
              <div className="usage-kpi-value tabular">{stats.requests.toLocaleString()}</div>
              <div className="faint tabular" style={{ fontSize: 10.5 }}>均耗时 {stats.avgDurationMs}ms</div>
            </div>
            <div className="usage-kpi-card">
              <div className="faint" style={{ fontSize: 11 }}>工具调用</div>
              <div className="usage-kpi-value tabular">{stats.toolCalls.toLocaleString()}</div>
              <div className="faint tabular" style={{ fontSize: 10.5 }}>错误率 {errorRate}</div>
            </div>
            <div className="usage-kpi-card">
              <div className="faint" style={{ fontSize: 11 }}>任务会话</div>
              <div className="usage-kpi-value tabular">{stats.sessionsCount}</div>
              <div className="faint tabular" style={{ fontSize: 10.5 }}>已归档 {stats.archivedCount}</div>
            </div>
          </div>

          <div className="usage-sub-block">
            <div className="tool-label">近 28 天 Token 活跃热力图</div>
            <div className="heatmap-grid">
              {stats.daily.map((d) => {
                const lvl = heatLevel(d.tokens, maxDailyTokens);
                return (
                  <div
                    key={d.date}
                    className={`heatmap-cell level-${lvl}`}
                    title={`${d.date}: ${d.tokens.toLocaleString()} tokens (${d.requests} reqs)`}
                  />
                );
              })}
            </div>
          </div>

          <div className="usage-sub-block">
            <div className="tool-label">按模型分布</div>
            {stats.byModel.length === 0 ? (
              <div className="faint" style={{ fontSize: 11.5 }}>暂无模型调用记录</div>
            ) : (
              <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                {stats.byModel.map((m) => (
                  <div key={m.model} className="usage-bar-row">
                    <span className="mono truncate" style={{ width: 170 }}>{m.model}</span>
                    <div className="usage-bar-track">
                      <div
                        className="usage-bar-fill"
                        style={{ width: `${Math.max(4, Math.round((m.totalTokens / maxModelTokens) * 100))}%` }}
                      />
                    </div>
                    <span className="tabular faint" style={{ width: 92, textAlign: "right" }}>
                      {m.totalTokens.toLocaleString()}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="usage-sub-block">
            <div className="tool-label">按工具调用统计</div>
            {stats.byTool.length === 0 ? (
              <div className="faint" style={{ fontSize: 11.5 }}>暂无工具调用记录</div>
            ) : (
              <div className="usage-tool-list">
                {stats.byTool.slice(0, 12).map((t) => (
                  <div key={t.tool} className="list-row">
                    <span className="mono" style={{ flex: 1 }}>{t.tool}</span>
                    <span className="badge tabular">{t.calls} 次</span>
                    {t.errors > 0 && <span className="badge red tabular">{t.errors} 错误</span>}
                    <span className="faint tabular" style={{ fontSize: 11 }}>{t.avgDurationMs}ms</span>
                  </div>
                ))}
              </div>
            )}
          </div>
        </>
      )}
    </section>
  );
};

export const BrowserComputerPanel: React.FC<{ client: OpenZCodeClient }> = ({ client }) => {
  const [browserStatus, setBrowserStatus] = useState<Record<string, unknown> | null>(null);
  const [computerStatus, setComputerStatus] = useState<Record<string, unknown> | null>(null);
  const [loading, setLoading] = useState(false);

  const load = async () => {
    setLoading(true);
    try {
      const [b, c] = await Promise.all([
        client.invoke<Record<string, unknown>>("browser/status").catch(() => null),
        client.invoke<Record<string, unknown>>("computer/status").catch(() => null),
      ]);
      setBrowserStatus(b);
      setComputerStatus(c);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
  }, [client]);

  return (
    <section className="modal-section" data-testid="settings-browser-section">
      <div className="control-footer-row">
        <h3>浏览器自动化与电脑操作 (Browser / Computer Use)</h3>
        <button type="button" className="btn sm" onClick={() => void load()} disabled={loading}>
          <IconRefresh size={12} />
          <span>刷新状态</span>
        </button>
      </div>
      <div className="list-row">
        <span style={{ fontWeight: 500, width: 120 }}>Browser Use</span>
        <span className="mono faint truncate" style={{ flex: 1 }}>
          {browserStatus ? JSON.stringify(browserStatus) : "未检测或当前环境不可用"}
        </span>
      </div>
      <div className="list-row">
        <span style={{ fontWeight: 500, width: 120 }}>Computer Use</span>
        <span className="mono faint truncate" style={{ flex: 1 }}>
          {computerStatus ? JSON.stringify(computerStatus) : "未检测或当前环境不可用"}
        </span>
      </div>
    </section>
  );
};
