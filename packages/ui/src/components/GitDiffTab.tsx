import React, { useEffect, useMemo } from "react";
import { parseUnifiedDiff } from "../lib/diff";
import type { OpenZCodeClient } from "../transport/client";
import { usePlatformStore } from "../store/platform";
import { useSessionStore } from "../store/session";
import { useWorkbenchStore } from "../store/workbench";
import type { GitFileChange } from "../types";
import { IconGitBranch, IconRefresh, IconRotateCcw } from "./Icons";

interface GitDiffTabProps {
  client: OpenZCodeClient;
}

function badgeForGitFile(file: GitFileChange): { char: string; cls: string } {
  if (file.untracked || file.status === "??") return { char: "?", cls: "Q" };
  const code = (file.index !== " " && file.index !== "?" ? file.index : file.workingTree).trim();
  if (code === "A") return { char: "A", cls: "A" };
  if (code === "D") return { char: "D", cls: "D" };
  if (code === "R" || code === "C") return { char: "R", cls: "R" };
  return { char: "M", cls: "M" };
}

export const GitDiffTab: React.FC<GitDiffTabProps> = ({ client }) => {
  const gitStatus = usePlatformStore((s) => s.gitStatus);
  const gitDiff = usePlatformStore((s) => s.gitDiff);
  const diffStaged = usePlatformStore((s) => s.diffStaged);
  const diffPath = usePlatformStore((s) => s.diffPath);
  const gitLoading = usePlatformStore((s) => s.gitLoading);
  const refreshGit = usePlatformStore((s) => s.refreshGit);
  const setDiffOptions = usePlatformStore((s) => s.setDiffOptions);
  const checkpoints = usePlatformStore((s) => s.checkpoints);
  const rewindPreview = usePlatformStore((s) => s.rewindPreview);
  const setRewindPreview = usePlatformStore((s) => s.setRewindPreview);
  const refreshCheckpoints = usePlatformStore((s) => s.refreshCheckpoints);

  const currentSessionId = useSessionStore((s) => s.currentSessionId);
  const rewindToCheckpoint = useSessionStore((s) => s.rewindToCheckpoint);
  const pushToast = useWorkbenchStore((s) => s.pushToast);

  useEffect(() => {
    void refreshGit(client);
    if (currentSessionId) {
      void refreshCheckpoints(client, currentSessionId);
    }
  }, [client, currentSessionId, refreshGit, refreshCheckpoints]);

  const diffLines = useMemo(
    () => parseUnifiedDiff(gitDiff?.diff || ""),
    [gitDiff?.diff]
  );

  const handleDryRun = async (checkpointId: string) => {
    try {
      const ack = await rewindToCheckpoint(client, checkpointId, true);
      const data = (ack as Record<string, unknown> | null) ?? {};
      const nested =
        data.data && typeof data.data === "object"
          ? (data.data as Record<string, unknown>)
          : {};
      const reason = typeof data.reason === "string" ? data.reason : undefined;
      let parsedReason: Record<string, unknown> = {};
      if (reason && reason.trim().startsWith("{")) {
        try {
          parsedReason = JSON.parse(reason) as Record<string, unknown>;
        } catch {
          // Plain text reason string.
        }
      }
      const restore = Array.isArray(data.wouldRestore)
        ? (data.wouldRestore as string[])
        : Array.isArray(nested.wouldRestore)
          ? (nested.wouldRestore as string[])
          : Array.isArray(parsedReason.wouldRestore)
            ? (parsedReason.wouldRestore as string[])
            : [];
      const del = Array.isArray(data.wouldDelete)
        ? (data.wouldDelete as string[])
        : Array.isArray(nested.wouldDelete)
          ? (nested.wouldDelete as string[])
          : Array.isArray(parsedReason.wouldDelete)
            ? (parsedReason.wouldDelete as string[])
            : [];
      setRewindPreview({
        checkpointId,
        wouldRestore: restore,
        wouldDelete: del,
        warning: reason && !reason.trim().startsWith("{") ? reason : undefined,
      });
    } catch (err) {
      pushToast(`预演失败: ${err instanceof Error ? err.message : String(err)}`, "error");
    }
  };

  const handleRewind = async (checkpointId: string) => {
    try {
      await rewindToCheckpoint(client, checkpointId, false);
      setRewindPreview(null);
      pushToast("已回滚工作区文件（会话历史完整保留）", "success");
      await refreshGit(client);
      await refreshCheckpoints(client, currentSessionId);
    } catch (err) {
      pushToast(`回滚失败: ${err instanceof Error ? err.message : String(err)}`, "error");
    }
  };

  return (
    <div style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column" }}>
      <div className="git-toolbar">
        <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
          <IconGitBranch size={13} />
          <span className="mono" style={{ fontWeight: 600, fontSize: 12 }}>
            {gitStatus?.isRepo ? gitStatus.branch || "HEAD" : "非 Git 仓库"}
          </span>
          {gitStatus?.isRepo && (gitStatus.ahead > 0 || gitStatus.behind > 0) && (
            <span className="badge tabular">
              ↑{gitStatus.ahead} ↓{gitStatus.behind}
            </span>
          )}
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
          <button
            type="button"
            className={`btn sm ${!diffStaged ? "primary" : "ghost"}`}
            onClick={() => void setDiffOptions(client, false, diffPath)}
          >
            Unstaged
          </button>
          <button
            type="button"
            className={`btn sm ${diffStaged ? "primary" : "ghost"}`}
            onClick={() => void setDiffOptions(client, true, diffPath)}
          >
            Staged
          </button>
          <button
            type="button"
            className="icon-btn"
            title="刷新 Git 与快照"
            onClick={() => {
              void refreshGit(client);
              if (currentSessionId) void refreshCheckpoints(client, currentSessionId);
            }}
          >
            <IconRefresh size={13} />
          </button>
        </div>
      </div>

      {gitStatus?.isRepo && gitStatus.files.length > 0 && (
        <div className="git-files">
          <button
            type="button"
            className={`git-file-row ${diffPath === null ? "active" : ""}`}
            onClick={() => void setDiffOptions(client, diffStaged, null)}
          >
            <span className="git-status-char M">*</span>
            <span style={{ flex: 1 }}>全部变更 ({gitStatus.files.length})</span>
          </button>
          {gitStatus.files.map((file) => {
            const badge = badgeForGitFile(file);
            return (
              <button
                key={`${file.status}:${file.path}`}
                type="button"
                className={`git-file-row ${diffPath === file.path ? "active" : ""}`}
                onClick={() => void setDiffOptions(client, diffStaged, file.path)}
                title={file.path}
              >
                <span className={`git-status-char ${badge.cls}`}>{badge.char}</span>
                <span className="mono truncate" style={{ flex: 1 }}>
                  {file.path}
                </span>
              </button>
            );
          })}
        </div>
      )}

      {gitDiff?.truncated && (
        <div className="pane-notice">Diff 过长，已截断显示</div>
      )}

      <div className="diff-scroll">
        {gitLoading ? (
          <div className="pane-empty">正在加载 Diff…</div>
        ) : diffLines.length === 0 ? (
          <div className="pane-empty">
            {gitStatus?.isRepo ? "当前范围无文本 Diff" : "当前目录不是 Git 仓库"}
          </div>
        ) : (
          diffLines.map((line, idx) => (
            <div key={idx} className={`diff-line ${line.kind}`}>
              <span className="diff-ln">{line.oldLine ?? ""}</span>
              <span className="diff-ln">{line.newLine ?? ""}</span>
              <span className="diff-code">{line.content || " "}</span>
            </div>
          ))
        )}
      </div>

      <div className="checkpoints-panel">
        <div className="sidebar-section-head" style={{ padding: 0 }}>
          <span>文件快照 Checkpoints</span>
          <span className="tabular">{checkpoints.length}</span>
        </div>

        {rewindPreview && (
          <div className="checkpoint-card" style={{ borderColor: "var(--accent)" }}>
            <div style={{ fontWeight: 600 }}>回滚预演 · {rewindPreview.checkpointId.slice(0, 12)}</div>
            {rewindPreview.warning && <div className="muted">{rewindPreview.warning}</div>}
            <div className="mono faint">
              恢复 {rewindPreview.wouldRestore.length} · 删除 {rewindPreview.wouldDelete.length}
            </div>
            {rewindPreview.wouldRestore.length > 0 && (
              <div className="mono faint" style={{ fontSize: 10.5 }} title={rewindPreview.wouldRestore.join("\n")}>
                恢复: {rewindPreview.wouldRestore.join(", ")}
              </div>
            )}
            {rewindPreview.wouldDelete.length > 0 && (
              <div className="mono" style={{ fontSize: 10.5, color: "var(--red)" }} title={rewindPreview.wouldDelete.join("\n")}>
                删除: {rewindPreview.wouldDelete.join(", ")}
              </div>
            )}
            <div style={{ display: "flex", gap: 6, justifyContent: "flex-end" }}>
              <button
                type="button"
                className="btn ghost sm"
                onClick={() => setRewindPreview(null)}
              >
                关闭
              </button>
              <button
                type="button"
                className="btn danger sm"
                onClick={() => void handleRewind(rewindPreview.checkpointId)}
              >
                确认回滚
              </button>
            </div>
          </div>
        )}

        {checkpoints.length === 0 ? (
          <div className="faint" style={{ fontSize: 11.5 }}>
            暂无快照（写操作执行前会自动记录本地内容寻址快照）
          </div>
        ) : (
          checkpoints.map((cp) => (
            <div key={cp.id} className="checkpoint-card">
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
                <span style={{ fontWeight: 600 }} className="truncate">
                  {cp.label || cp.turnId || cp.id}
                </span>
                <span className="badge tabular">{cp.files?.length ?? 0} 文件</span>
              </div>
              {cp.files?.length > 0 && (
                <div className="mono faint truncate" title={cp.files.join("\n")}>
                  {cp.files.join(", ")}
                </div>
              )}
              <div style={{ display: "flex", gap: 6, justifyContent: "flex-end" }}>
                <button
                  type="button"
                  className="btn sm"
                  onClick={() => void handleDryRun(cp.id)}
                >
                  预演
                </button>
                <button
                  type="button"
                  className="btn danger sm"
                  onClick={() => void handleRewind(cp.id)}
                >
                  <IconRotateCcw size={11} />
                  <span>一键回滚</span>
                </button>
              </div>
            </div>
          ))
        )}
      </div>
    </div>
  );
};
