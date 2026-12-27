import React, { useEffect, useMemo, useState } from "react";
import { parseUnifiedDiff } from "../lib/diff";
import type { OpenZCodeClient } from "../transport/client";
import { usePlatformStore } from "../store/platform";
import { useSessionStore } from "../store/session";
import { useWorkbenchStore } from "../store/workbench";
import type { GitCommitEntry, GitFileChange } from "../types";
import { IconCheck, IconGitBranch, IconPlus, IconRefresh, IconRotateCcw } from "./Icons";

interface GitDiffTabProps {
  client: OpenZCodeClient;
}

type GitSubTab = "changes" | "graph" | "checkpoints";

function badgeForGitFile(file: GitFileChange): { char: string; cls: string } {
  if (file.untracked || file.status === "??") return { char: "?", cls: "Q" };
  const code = (file.index !== " " && file.index !== "?" ? file.index : file.workingTree).trim();
  if (code === "A") return { char: "A", cls: "A" };
  if (code === "D") return { char: "D", cls: "D" };
  if (code === "R" || code === "C") return { char: "R", cls: "R" };
  return { char: "M", cls: "M" };
}

function isFileStaged(file: GitFileChange): boolean {
  return !file.untracked && file.index !== " " && file.index !== "?";
}

function isFileUnstaged(file: GitFileChange): boolean {
  return file.untracked || (file.workingTree !== " " && file.workingTree !== "");
}

const LANE_COLORS = ["#4099ff", "#46bf72", "#a888f2", "#ff8a30", "#42c8c8", "#ff5c5c"];

function computeGraphLanes(commits: GitCommitEntry[]) {
  const lanes: Array<string | null> = [];
  return commits.map((c) => {
    let lane = lanes.indexOf(c.hash);
    if (lane === -1) {
      lane = lanes.indexOf(null);
      if (lane === -1) {
        lane = lanes.length;
        lanes.push(c.hash);
      } else {
        lanes[lane] = c.hash;
      }
    }
    const activeSnapshot = lanes.map((v, i) => (v !== null ? i : -1)).filter((i) => i >= 0);
    const parentLanes: number[] = [];
    if (c.parents.length === 0) {
      lanes[lane] = null;
    } else {
      lanes[lane] = c.parents[0];
      parentLanes.push(lane);
      for (let i = 1; i < c.parents.length; i += 1) {
        const p = c.parents[i];
        let pLane = lanes.indexOf(p);
        if (pLane === -1) {
          pLane = lanes.indexOf(null);
          if (pLane === -1) {
            pLane = lanes.length;
            lanes.push(p);
          } else {
            lanes[pLane] = p;
          }
        }
        parentLanes.push(pLane);
      }
    }
    return { commit: c, lane, activeSnapshot, parentLanes, color: LANE_COLORS[lane % LANE_COLORS.length] };
  });
}

export const GitDiffTab: React.FC<GitDiffTabProps> = ({ client }) => {
  const gitStatus = usePlatformStore((s) => s.gitStatus);
  const gitDiff = usePlatformStore((s) => s.gitDiff);
  const gitBranches = usePlatformStore((s) => s.gitBranches);
  const gitCommits = usePlatformStore((s) => s.gitCommits);
  const diffStaged = usePlatformStore((s) => s.diffStaged);
  const diffPath = usePlatformStore((s) => s.diffPath);
  const gitLoading = usePlatformStore((s) => s.gitLoading);
  const refreshGit = usePlatformStore((s) => s.refreshGit);
  const refreshBranches = usePlatformStore((s) => s.refreshBranches);
  const checkoutBranch = usePlatformStore((s) => s.checkoutBranch);
  const stageFiles = usePlatformStore((s) => s.stageFiles);
  const unstageFiles = usePlatformStore((s) => s.unstageFiles);
  const commitChanges = usePlatformStore((s) => s.commitChanges);
  const refreshGitLog = usePlatformStore((s) => s.refreshGitLog);
  const setDiffOptions = usePlatformStore((s) => s.setDiffOptions);
  const checkpoints = usePlatformStore((s) => s.checkpoints);
  const rewindPreview = usePlatformStore((s) => s.rewindPreview);
  const setRewindPreview = usePlatformStore((s) => s.setRewindPreview);
  const refreshCheckpoints = usePlatformStore((s) => s.refreshCheckpoints);

  const currentSessionId = useSessionStore((s) => s.currentSessionId);
  const rewindToCheckpoint = useSessionStore((s) => s.rewindToCheckpoint);
  const pushToast = useWorkbenchStore((s) => s.pushToast);

  const [subTab, setSubTab] = useState<GitSubTab>("changes");
  const [branchMenuOpen, setBranchMenuOpen] = useState(false);
  const [newBranchName, setNewBranchName] = useState("");
  const [commitMsg, setCommitMsg] = useState("");
  const [committing, setCommitting] = useState(false);

  useEffect(() => {
    void refreshGit(client);
    void refreshBranches(client);
    void refreshGitLog(client, 40);
    if (currentSessionId) {
      void refreshCheckpoints(client, currentSessionId);
    }
  }, [client, currentSessionId, refreshBranches, refreshCheckpoints, refreshGit, refreshGitLog]);

  const diffLines = useMemo(() => parseUnifiedDiff(gitDiff?.diff || ""), [gitDiff?.diff]);
  const graphRows = useMemo(() => computeGraphLanes(gitCommits), [gitCommits]);
  const maxLanes = useMemo(
    () => Math.max(1, ...graphRows.map((r) => Math.max(r.lane, ...r.parentLanes, ...r.activeSnapshot) + 1)),
    [graphRows]
  );

  const handleCheckout = async (branch: string, create = false) => {
    try {
      await checkoutBranch(client, branch, create);
      setBranchMenuOpen(false);
      setNewBranchName("");
      pushToast(create ? `已创建并切换分支 ${branch}` : `已切换分支 ${branch}`, "success");
    } catch (err) {
      pushToast(`切换分支失败: ${err instanceof Error ? err.message : String(err)}`, "error");
    }
  };

  const handleCommit = async () => {
    const msg = commitMsg.trim();
    if (!msg) return;
    setCommitting(true);
    try {
      const res = await commitChanges(client, msg);
      setCommitMsg("");
      pushToast(`已提交 ${res.hash ? res.hash : ""}`, "success");
    } catch (err) {
      pushToast(`提交失败: ${err instanceof Error ? err.message : String(err)}`, "error");
    } finally {
      setCommitting(false);
    }
  };

  const handleDryRun = async (checkpointId: string) => {
    try {
      const ack = await rewindToCheckpoint(client, checkpointId, true);
      const data = (ack as Record<string, unknown> | null) ?? {};
      const nested =
        data.data && typeof data.data === "object" ? (data.data as Record<string, unknown>) : {};
      const reason = typeof data.reason === "string" ? data.reason : undefined;
      let parsedReason: Record<string, unknown> = {};
      if (reason && reason.trim().startsWith("{")) {
        try { parsedReason = JSON.parse(reason) as Record<string, unknown>; } catch {}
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

  const stagedCount = gitStatus?.files.filter(isFileStaged).length ?? 0;

  return (
    <div style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column" }}>
      <div className="git-toolbar">
        <div className="git-branch-wrap">
          <button
            type="button"
            className="btn ghost sm git-branch-btn"
            onClick={() => gitStatus?.isRepo && setBranchMenuOpen((v) => !v)}
            title="切换或新建分支"
          >
            <IconGitBranch size={13} />
            <span className="mono truncate" style={{ fontWeight: 600, maxWidth: 110 }}>
              {gitStatus?.isRepo ? gitStatus.branch || "HEAD" : "非 Git 仓库"}
            </span>
          </button>
          {gitStatus?.isRepo && (gitStatus.ahead > 0 || gitStatus.behind > 0) && (
            <span className="badge tabular">
              ↑{gitStatus.ahead} ↓{gitStatus.behind}
            </span>
          )}
          {branchMenuOpen && (
            <div className="git-branch-menu">
              <div className="git-branch-list">
                {gitBranches.map((b) => (
                  <button
                    key={b.name}
                    type="button"
                    className={`ctx-menu-item ${b.current ? "active" : ""}`}
                    onClick={() => void handleCheckout(b.name, false)}
                  >
                    {b.current ? <IconCheck size={12} /> : <span style={{ width: 12 }} />}
                    <span className="mono truncate" style={{ flex: 1 }}>{b.name}</span>
                    <span className="mono faint" style={{ fontSize: 10 }}>{b.shortHash}</span>
                  </button>
                ))}
              </div>
              <div className="git-new-branch-row">
                <input
                  type="text"
                  value={newBranchName}
                  onChange={(e) => setNewBranchName(e.target.value)}
                  placeholder="新建分支名…"
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && newBranchName.trim()) {
                      void handleCheckout(newBranchName.trim(), true);
                    }
                  }}
                />
                <button
                  type="button"
                  className="btn primary sm"
                  disabled={!newBranchName.trim()}
                  onClick={() => void handleCheckout(newBranchName.trim(), true)}
                >
                  <IconPlus size={11} />
                </button>
              </div>
            </div>
          )}
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 3 }}>
          <button
            type="button"
            className={`btn sm ${subTab === "changes" ? "primary" : "ghost"}`}
            onClick={() => setSubTab("changes")}
          >
            Changes
          </button>
          <button
            type="button"
            className={`btn sm ${subTab === "graph" ? "primary" : "ghost"}`}
            onClick={() => {
              setSubTab("graph");
              void refreshGitLog(client, 40);
            }}
            data-testid="git-graph-tab-btn"
          >
            Graph
          </button>
          <button
            type="button"
            className="icon-btn"
            style={{ width: 24, height: 24 }}
            title="刷新 Git 与快照"
            onClick={() => {
              void refreshGit(client);
              void refreshBranches(client);
              void refreshGitLog(client, 40);
              if (currentSessionId) void refreshCheckpoints(client, currentSessionId);
            }}
          >
            <IconRefresh size={13} />
          </button>
        </div>
      </div>

      {subTab === "changes" && (
        <>
          {gitStatus?.isRepo && (
            <div className="git-stage-bar">
              <div style={{ display: "flex", gap: 4 }}>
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
                  Staged ({stagedCount})
                </button>
              </div>
              <div style={{ display: "flex", gap: 4 }}>
                {gitStatus.files.length > 0 && (
                  <button
                    type="button"
                    className="btn ghost sm"
                    onClick={() => void stageFiles(client, [], true)}
                  >
                    + 全部暂存
                  </button>
                )}
                {stagedCount > 0 && (
                  <button
                    type="button"
                    className="btn ghost sm"
                    onClick={() => void unstageFiles(client, [], true)}
                  >
                    − 取消暂存
                  </button>
                )}
              </div>
            </div>
          )}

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
                const staged = isFileStaged(file);
                const unstaged = isFileUnstaged(file);
                return (
                  <div
                    key={`${file.status}:${file.path}`}
                    className={`git-file-row ${diffPath === file.path ? "active" : ""}`}
                    onClick={() => void setDiffOptions(client, diffStaged, file.path)}
                    title={file.path}
                    role="button"
                    tabIndex={0}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        void setDiffOptions(client, diffStaged, file.path);
                      }
                    }}
                  >
                    <span className={`git-status-char ${badge.cls}`}>{badge.char}</span>
                    <span className="mono truncate" style={{ flex: 1 }}>
                      {file.path}
                    </span>
                    <span className="git-row-ops" onClick={(e) => e.stopPropagation()}>
                      {unstaged && (
                        <button
                          type="button"
                          className="icon-btn"
                          style={{ width: 20, height: 20 }}
                          title="暂存此文件"
                          onClick={() => void stageFiles(client, [file.path], false)}
                        >
                          +
                        </button>
                      )}
                      {staged && (
                        <button
                          type="button"
                          className="icon-btn"
                          style={{ width: 20, height: 20 }}
                          title="取消暂存此文件"
                          onClick={() => void unstageFiles(client, [file.path], false)}
                        >
                          −
                        </button>
                      )}
                    </span>
                  </div>
                );
              })}
            </div>
          )}

          {gitStatus?.isRepo && (
            <div className="git-commit-box">
              <input
                type="text"
                value={commitMsg}
                onChange={(e) => setCommitMsg(e.target.value)}
                placeholder={stagedCount > 0 ? `提交说明（${stagedCount} 个已暂存）…` : "先暂存变更，再输入提交说明…"}
                onKeyDown={(e) => {
                  if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && commitMsg.trim() && stagedCount > 0) {
                    void handleCommit();
                  }
                }}
              />
              <button
                type="button"
                className="btn primary sm"
                disabled={committing || !commitMsg.trim() || stagedCount === 0}
                onClick={() => void handleCommit()}
              >
                {committing ? "提交中…" : "Commit"}
              </button>
            </div>
          )}

          {gitDiff?.truncated && (
            <div className="pane-notice">Diff 过长，已截断显示</div>
          )}

          <div className="diff-scroll" style={{ fontSize: "var(--code-font-size, 12px)" }}>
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
        </>
      )}

      {subTab === "graph" && (
        <div className="git-graph-scroll" data-testid="git-graph-view">
          {graphRows.length === 0 ? (
            <div className="pane-empty">
              {gitStatus?.isRepo ? "暂无提交历史" : "当前目录不是 Git 仓库"}
            </div>
          ) : (
            graphRows.map(({ commit, lane, activeSnapshot, parentLanes, color }) => {
              const svgW = Math.max(24, maxLanes * 12 + 8);
              return (
                <button
                  key={commit.hash}
                  type="button"
                  className="git-graph-row"
                  onClick={() => {
                    void navigator.clipboard?.writeText(commit.hash).catch(() => {});
                    pushToast(`已复制提交 ${commit.shortHash}`, "info");
                  }}
                  title={`${commit.hash}\n${commit.subject}`}
                >
                  <svg width={svgW} height={32} className="git-graph-svg">
                    {activeSnapshot.map((l) => (
                      <line
                        key={`v-${l}`}
                        x1={l * 12 + 8}
                        y1={0}
                        x2={l * 12 + 8}
                        y2={32}
                        stroke={LANE_COLORS[l % LANE_COLORS.length]}
                        strokeWidth={1.5}
                        opacity={0.45}
                      />
                    ))}
                    {parentLanes.map((pl) =>
                      pl !== lane ? (
                        <line
                          key={`m-${pl}`}
                          x1={lane * 12 + 8}
                          y1={16}
                          x2={pl * 12 + 8}
                          y2={32}
                          stroke={color}
                          strokeWidth={1.5}
                          opacity={0.75}
                        />
                      ) : null
                    )}
                    <circle cx={lane * 12 + 8} cy={16} r={3.8} fill={color} />
                  </svg>
                  <div className="git-graph-meta">
                    <div className="git-graph-top">
                      <span className="truncate" style={{ fontWeight: 500 }}>
                        {commit.subject}
                      </span>
                      {commit.refs.slice(0, 2).map((ref) => (
                        <span key={ref} className="badge mono" style={{ padding: "0 5px", fontSize: 10 }}>
                          {ref}
                        </span>
                      ))}
                    </div>
                    <div className="git-graph-sub faint">
                      <span className="mono">{commit.shortHash}</span>
                      <span>· {commit.author}</span>
                      <span>· {commit.relativeDate}</span>
                    </div>
                  </div>
                </button>
              );
            })
          )}
        </div>
      )}

      <div className="checkpoints-panel">
        <div className="sidebar-section-head" style={{ padding: 0 }}>
          <span>文件快照 Checkpoints</span>
          <span className="tabular">{checkpoints.length}</span>
        </div>

        {rewindPreview && (
          <div className="checkpoint-card" style={{ borderColor: "var(--color-border-hover)" }}>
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
