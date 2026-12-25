import React, { useState } from "react";
import { normalizeGoalState } from "../lib/commands";
import type { OpenZCodeClient } from "../transport/client";
import { usePlatformStore } from "../store/platform";
import { useSessionStore } from "../store/session";
import { useWorkbenchStore } from "../store/workbench";
import {
  IconFolder,
  IconMoon,
  IconPanelRight,
  IconShield,
  IconSun,
  IconTarget,
} from "./Icons";

interface TopBarProps {
  client: OpenZCodeClient;
  onPickWorkspace: () => void;
}

const ENGINE_LABELS: Record<string, string> = {
  starting: "启动中",
  ready: "已连接",
  restarting: "重连中",
  crashed: "已崩溃",
  stopped: "已停止",
  error: "错误",
  disconnected: "已断开",
};

const GOAL_STATUS_LABEL: Record<string, string> = {
  active: "进行中",
  paused: "已暂停",
  completed: "已达成",
  failed: "未达成",
  cancelled: "已取消",
};

export const TopBar: React.FC<TopBarProps> = ({ client, onPickWorkspace }) => {
  const workspace = useSessionStore((s) => s.workspace);
  const engineStatus = useSessionStore((s) => s.engineStatus);
  const snapshot = useSessionStore((s) => s.getCurrentSnapshot());
  const setGoal = useSessionStore((s) => s.setGoal);
  const sandboxStatus = usePlatformStore((s) => s.sandboxStatus);
  const sidePaneOpen = useWorkbenchStore((s) => s.sidePaneOpen);
  const toggleSidePane = useWorkbenchStore((s) => s.toggleSidePane);
  const theme = useWorkbenchStore((s) => s.theme);
  const toggleTheme = useWorkbenchStore((s) => s.toggleTheme);
  const pushToast = useWorkbenchStore((s) => s.pushToast);

  const [goalMenuOpen, setGoalMenuOpen] = useState(false);

  const goal = normalizeGoalState(snapshot?.goal);
  const shortWs = workspace
    ? workspace.split(/[\\/]/).filter(Boolean).slice(-2).join("/") || workspace
    : "未选择工作区";

  const sandboxLabel = sandboxStatus
    ? sandboxStatus.backend === "bwrap" || sandboxStatus.backend === "sandbox-exec"
      ? sandboxStatus.backend
      : "restricted"
    : "restricted";
  const sandboxTone =
    sandboxStatus && sandboxStatus.available && sandboxLabel !== "restricted"
      ? "green"
      : "yellow";

  const updateGoalStatus = async (status: "active" | "paused" | "cancelled") => {
    if (!goal) return;
    try {
      if (status === "cancelled") {
        await setGoal(client, null);
        pushToast("已取消 Goal", "info");
      } else {
        await setGoal(client, {
          text: goal.text,
          verifyCommand: goal.verifyCommand,
          maxRounds: goal.maxRounds,
          status,
          active: status === "active",
        });
        pushToast(status === "paused" ? "Goal 已暂停" : "Goal 已恢复", "info");
      }
      setGoalMenuOpen(false);
    } catch (err) {
      pushToast(`Goal 操作失败: ${err instanceof Error ? err.message : String(err)}`, "error");
    }
  };

  return (
    <header className="topbar">
      <div className="topbar-left">
        <div className="brand">
          <span className="brand-mark">Z</span>
          <span>OpenZCode</span>
        </div>

        <button
          type="button"
          className="workspace-pill"
          onClick={onPickWorkspace}
          title={workspace ? `当前工作区: ${workspace}（点击切换）` : "切换工作区"}
        >
          <IconFolder size={13} />
          <span className="mono">{shortWs}</span>
        </button>

        <span className="conn-indicator" title={engineStatus.message || engineStatus.state}>
          <span className={`status-dot ${engineStatus.state}`} />
          <span>{ENGINE_LABELS[engineStatus.state] || engineStatus.state}</span>
        </span>
      </div>

      <div className="topbar-center">
        {goal && (
          <div className="goal-pill-wrap">
            <button
              type="button"
              className={`goal-pill ${goal.status}`}
              onClick={() => setGoalMenuOpen((v) => !v)}
              title="点击管理长程 Goal"
            >
              <IconTarget size={13} />
              <span className="truncate" style={{ maxWidth: 180 }}>
                {goal.text}
              </span>
              <span className="tabular muted">
                {GOAL_STATUS_LABEL[goal.status] || goal.status}
                {goal.maxRounds ? ` ${goal.currentRound ?? 0}/${goal.maxRounds}` : ""}
              </span>
            </button>

            {goalMenuOpen && (
              <div className="goal-popover">
                <div className="goal-popover-title">目标状态 · {GOAL_STATUS_LABEL[goal.status]}</div>
                <div className="goal-popover-meta">
                  <div>{goal.text}</div>
                  {goal.verifyCommand && (
                    <div className="mono faint">校验: {goal.verifyCommand}</div>
                  )}
                  {goal.lastVerification && (
                    <div className="faint">
                      最近校验:{" "}
                      {typeof goal.lastVerification === "string"
                        ? goal.lastVerification
                        : goal.lastVerification.summary ||
                          (goal.lastVerification.ok ? "通过" : `退出码 ${goal.lastVerification.exitCode ?? "?"}`)}
                    </div>
                  )}
                </div>
                <div className="goal-popover-actions">
                  {goal.status === "active" ? (
                    <button
                      type="button"
                      className="btn sm"
                      onClick={() => void updateGoalStatus("paused")}
                    >
                      暂停
                    </button>
                  ) : goal.status === "paused" ? (
                    <button
                      type="button"
                      className="btn sm primary"
                      onClick={() => void updateGoalStatus("active")}
                    >
                      恢复
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className="btn sm danger"
                    onClick={() => void updateGoalStatus("cancelled")}
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    className="btn sm ghost"
                    onClick={() => setGoalMenuOpen(false)}
                  >
                    关闭
                  </button>
                </div>
              </div>
            )}
          </div>
        )}
      </div>

      <div className="topbar-right">
        <span
          className={`badge mono ${sandboxTone}`}
          title={
            sandboxStatus?.reason ||
            (sandboxStatus?.available
              ? `OS 命令沙箱已启用 (${sandboxStatus.platform})`
              : "未检测到 OS 原生沙箱，已降级为受限权限门禁")
          }
        >
          <IconShield size={11} />
          <span>{sandboxLabel}</span>
        </span>

        <button
          type="button"
          className="icon-btn"
          onClick={toggleTheme}
          title={theme === "dark" ? "切换到亮色主题" : "切换到暗色主题"}
        >
          {theme === "dark" ? <IconSun size={15} /> : <IconMoon size={15} />}
        </button>

        <button
          type="button"
          className={`icon-btn ${sidePaneOpen ? "active" : ""}`}
          onClick={toggleSidePane}
          title={sidePaneOpen ? "折叠右侧工作台" : "展开右侧工作台"}
        >
          <IconPanelRight size={15} />
        </button>
      </div>
    </header>
  );
};
