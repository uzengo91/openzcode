import React, { useEffect, useMemo, useRef, useState } from "react";
import type { Effort, Mode } from "../lib/shared";
import type { OpenZCodeClient } from "../transport/client";
import { usePlatformStore } from "../store/platform";
import { useSessionStore } from "../store/session";
import { useWorkbenchStore } from "../store/workbench";
import { parseDataUrlImage, type ImageAttachmentPayload } from "../lib/commands";
import type { AttachmentDraft, AutocompleteCandidate } from "../types";
import { IconClose, IconPaperclip, IconTarget } from "./Icons";

interface ComposerProps {
  client: OpenZCodeClient;
}

const BUILTIN_COMMANDS: AutocompleteCandidate[] = [
  { kind: "command", value: "/goal", label: "/goal", description: "设置自动校验的长程目标" },
  { kind: "command", value: "/goal pause", label: "/goal pause", description: "暂停当前 Goal" },
  { kind: "command", value: "/goal resume", label: "/goal resume", description: "恢复当前 Goal" },
  { kind: "command", value: "/goal clear", label: "/goal clear", description: "清除当前 Goal" },
];

export const Composer: React.FC<ComposerProps> = ({ client }) => {
  const draft = useSessionStore((s) => s.draft);
  const setDraft = useSessionStore((s) => s.setDraft);
  const currentSessionId = useSessionStore((s) => s.currentSessionId);
  const snapshot = useSessionStore((s) => s.getCurrentSnapshot());
  const config = useSessionStore((s) => s.config);
  const slashCommands = useSessionStore((s) => s.slashCommands);
  const effectiveMode = useSessionStore((s) => s.getEffectiveMode());
  const effectiveEffort = useSessionStore((s) => s.getEffectiveEffort());
  const sendText = useSessionStore((s) => s.sendText);
  const stopTurn = useSessionStore((s) => s.stopTurn);
  const switchMode = useSessionStore((s) => s.switchMode);
  const setEffort = useSessionStore((s) => s.setEffort);
  const switchModel = useSessionStore((s) => s.switchModel);
  const sendQueuedNow = useSessionStore((s) => s.sendQueuedNow);
  const deleteQueueItem = useSessionStore((s) => s.deleteQueueItem);
  const setAutoDrain = useSessionStore((s) => s.setAutoDrain);
  const setGoal = useSessionStore((s) => s.setGoal);
  const fetchInputHistory = useSessionStore((s) => s.fetchInputHistory);

  const knownFiles = usePlatformStore((s) => s.knownFiles);
  const toasts = useWorkbenchStore((s) => s.toasts);
  const dismissToast = useWorkbenchStore((s) => s.dismissToast);
  const pushToast = useWorkbenchStore((s) => s.pushToast);

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [acIndex, setAcIndex] = useState(0);
  const [acDismissed, setAcDismissed] = useState(false);
  const [goalDrawerOpen, setGoalDrawerOpen] = useState(false);
  const [goalText, setGoalText] = useState("");
  const [goalVerify, setGoalVerify] = useState("");
  const [goalMaxRounds, setGoalMaxRounds] = useState("5");
  const [inputHistory, setInputHistory] = useState<string[]>([]);
  const [historyCursor, setHistoryCursor] = useState<number>(-1);
  const [savedDraftBeforeHistory, setSavedDraftBeforeHistory] = useState("");
  const [attachments, setAttachments] = useState<AttachmentDraft[]>([]);

  useEffect(() => {
    let alive = true;
    void fetchInputHistory(client, currentSessionId).then((items) => {
      if (alive && items.length > 0) setInputHistory(items);
    });
    return () => { alive = false; };
  }, [client, currentSessionId, fetchInputHistory]);

  const queue = snapshot?.queue ?? [];
  const autoDrain = snapshot?.autoDrain ?? true;
  const isRunning =
    snapshot?.phase === "running" ||
    snapshot?.phase === "waiting_interaction" ||
    snapshot?.phase === "compacting";

  // Detect @file or /command autocomplete trigger at end of current draft
  const acTrigger = useMemo<{ kind: "file" | "command"; query: string; start: number } | null>(() => {
    if (acDismissed) return null;
    if (draft.startsWith("/") && !draft.includes(" ")) {
      return { kind: "command", query: draft.slice(1).toLowerCase(), start: 0 };
    }
    const atMatch = draft.match(/(?:^|\s)@([^\s]*)$/);
    if (atMatch) {
      const query = atMatch[1].toLowerCase();
      return { kind: "file", query, start: draft.length - query.length - 1 };
    }
    return null;
  }, [draft, acDismissed]);

  const candidates = useMemo<AutocompleteCandidate[]>(() => {
    if (!acTrigger) return [];
    if (acTrigger.kind === "command") {
      const dynamicCmds: AutocompleteCandidate[] = slashCommands.map((c) => ({
        kind: "command",
        value: `/${c.name}`,
        label: `/${c.name}`,
        description: c.description,
      }));
      const merged = [...BUILTIN_COMMANDS, ...dynamicCmds];
      return merged
        .filter((c) => c.label.slice(1).toLowerCase().includes(acTrigger.query))
        .slice(0, 10);
    }
    return knownFiles
      .filter((p) => p.toLowerCase().includes(acTrigger.query))
      .slice(0, 12)
      .map((p) => ({ kind: "file", value: `@${p}`, label: p }));
  }, [acTrigger, knownFiles, slashCommands]);

  const resizeTextarea = (el: HTMLTextAreaElement | null) => {
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 180)}px`;
  };

  const applyCandidate = (cand: AutocompleteCandidate) => {
    if (!acTrigger) return;
    const prefix = draft.slice(0, acTrigger.start);
    const next = `${prefix}${cand.value} `;
    setDraft(next);
    setAcIndex(0);
    setAcDismissed(true);
    requestAnimationFrame(() => {
      if (textareaRef.current) {
        textareaRef.current.focus();
        resizeTextarea(textareaRef.current);
      }
    });
  };

  const addFiles = (files: FileList | File[]) => {
    const arr = Array.from(files);
    for (const file of arr) {
      if (file.size > 5 * 1024 * 1024) {
        pushToast(`附件过大（超过 5MB）: ${file.name}`, "warn");
        continue;
      }
      const id = `att_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`;
      const isImage = file.type.startsWith("image/");
      const isText =
        file.type.startsWith("text/") ||
        /\.(md|txt|json|ts|tsx|js|jsx|mjs|cjs|py|go|rs|css|html|yml|yaml|sql)$/i.test(file.name);
      if (isImage) {
        const reader = new FileReader();
        reader.onload = () => {
          setAttachments((prev) => [
            ...prev.slice(-5),
            { id, name: file.name, mimeType: file.type, size: file.size, previewUrl: String(reader.result || "") },
          ]);
        };
        reader.readAsDataURL(file);
      } else if (isText) {
        const reader = new FileReader();
        reader.onload = () => {
          const text = String(reader.result || "").slice(0, 12_000);
          setAttachments((prev) => [
            ...prev.slice(-5),
            { id, name: file.name, mimeType: file.type || "text/plain", size: file.size, textContent: text },
          ]);
        };
        reader.readAsText(file);
      } else {
        setAttachments((prev) => [
          ...prev.slice(-5),
          { id, name: file.name, mimeType: file.type || "application/octet-stream", size: file.size },
        ]);
      }
    }
  };

  const handleSend = async () => {
    const rawTrimmed = draft.trim();
    if (!rawTrimmed && attachments.length === 0) return;

    const imagePayloads: ImageAttachmentPayload[] = [];
    const fallbackLines: string[] = [];
    let skippedImages = 0;

    for (const a of attachments) {
      if (a.textContent) {
        fallbackLines.push(
          `<attachment name="${a.name}" bytes="${a.size}">\n${a.textContent}\n</attachment>`
        );
      } else if (a.previewUrl) {
        const parsed = parseDataUrlImage(a.previewUrl, a.name);
        if (parsed && imagePayloads.length < 4) {
          imagePayloads.push(parsed);
        } else {
          if (parsed && imagePayloads.length >= 4) skippedImages++;
          fallbackLines.push(
            `[附件: ${a.name} (${a.mimeType}, ${Math.max(1, Math.round(a.size / 1024))} KB)]`
          );
        }
      } else {
        fallbackLines.push(
          `[附件: ${a.name} (${a.mimeType}, ${Math.max(1, Math.round(a.size / 1024))} KB)]`
        );
      }
    }

    if (skippedImages > 0) {
      pushToast(`单条消息最多发送 4 张图片，其余 ${skippedImages} 张已改为文本引用`, "warn");
    }

    const attachmentSuffix = fallbackLines.length > 0 ? "\n\n" + fallbackLines.join("\n") : "";
    const defaultCaption = imagePayloads.length > 0 ? "请查看附加图片" : "请查看附件内容";
    const outbound = (rawTrimmed || defaultCaption) + attachmentSuffix;

    setDraft("");
    setAttachments([]);
    setAcDismissed(false);
    setHistoryCursor(-1);
    if (rawTrimmed) {
      setInputHistory((prev) => [rawTrimmed, ...prev.filter((x) => x !== rawTrimmed)].slice(0, 50));
    }
    requestAnimationFrame(() => resizeTextarea(textareaRef.current));

    const trimmed = rawTrimmed;

    // Local /goal shortcuts route cleanly to v2 setGoal command
    if (trimmed === "/goal clear") {
      try {
        await setGoal(client, null);
        pushToast("已清除 Goal", "info");
      } catch (err) {
        pushToast(`清除 Goal 失败: ${err instanceof Error ? err.message : String(err)}`, "error");
      }
      return;
    }
    if (trimmed === "/goal pause" || trimmed === "/goal resume") {
      const target = trimmed.endsWith("pause") ? "paused" : "active";
      const current = snapshot?.goal && typeof snapshot.goal === "object"
        ? (snapshot.goal as Record<string, unknown>)
        : null;
      const text = typeof snapshot?.goal === "string"
        ? snapshot.goal
        : typeof current?.text === "string"
          ? current.text
          : "";
      if (!text) {
        pushToast("当前会话无 Goal", "warn");
        return;
      }
      try {
        await setGoal(client, {
          text,
          status: target,
          active: target === "active",
          verifyCommand: typeof current?.verifyCommand === "string" ? current.verifyCommand : undefined,
          maxRounds: typeof current?.maxRounds === "number" ? current.maxRounds : undefined,
        });
        pushToast(target === "paused" ? "Goal 已暂停" : "Goal 已恢复", "info");
      } catch (err) {
        pushToast(`更新 Goal 失败: ${err instanceof Error ? err.message : String(err)}`, "error");
      }
      return;
    }
    if (trimmed === "/goal") {
      setGoalDrawerOpen(true);
      return;
    }

    try {
      await sendText(client, outbound, imagePayloads);
      if (isRunning) pushToast("已加入排队", "info");
    } catch (err) {
      pushToast(`发送失败: ${err instanceof Error ? err.message : String(err)}`, "error");
    }
  };

  const handleSaveGoalDrawer = async () => {
    const trimmed = goalText.trim();
    if (!trimmed) {
      pushToast("请输入 Goal 目标描述", "warn");
      return;
    }
    const maxRounds = Number.parseInt(goalMaxRounds, 10);
    try {
      await setGoal(client, {
        text: trimmed,
        active: true,
        status: "active",
        verifyCommand: goalVerify.trim() || undefined,
        maxRounds: Number.isFinite(maxRounds) && maxRounds >= 1 ? maxRounds : 5,
      });
      setGoalDrawerOpen(false);
      setGoalText("");
      setGoalVerify("");
      pushToast("已启动长程 Goal", "success");
    } catch (err) {
      pushToast(`设置 Goal 失败: ${err instanceof Error ? err.message : String(err)}`, "error");
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (candidates.length > 0 && acTrigger) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setAcIndex((idx) => (idx + 1) % candidates.length);
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setAcIndex((idx) => (idx - 1 + candidates.length) % candidates.length);
        return;
      }
      if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing)) {
        e.preventDefault();
        applyCandidate(candidates[Math.min(acIndex, candidates.length - 1)]);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        setAcDismissed(true);
        return;
      }
    }

    // ↑ / ↓ input history navigation when caret is on first/last line
    const el = e.currentTarget;
    if (e.key === "ArrowUp" && inputHistory.length > 0 && el.selectionStart === 0 && el.selectionEnd === 0) {
      e.preventDefault();
      if (historyCursor === -1) setSavedDraftBeforeHistory(draft);
      const next = Math.min(historyCursor + 1, inputHistory.length - 1);
      setHistoryCursor(next);
      setDraft(inputHistory[next]);
      requestAnimationFrame(() => resizeTextarea(textareaRef.current));
      return;
    }
    if (e.key === "ArrowDown" && historyCursor >= 0 && el.selectionStart === draft.length) {
      e.preventDefault();
      const next = historyCursor - 1;
      setHistoryCursor(next);
      setDraft(next < 0 ? savedDraftBeforeHistory : inputHistory[next]);
      requestAnimationFrame(() => resizeTextarea(textareaRef.current));
      return;
    }

    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void handleSend();
    }
  };

  const providers = config?.providers ?? [];
  const activeProviderId = snapshot?.providerId || config?.defaultProviderId || providers[0]?.id || "";

  return (
    <footer className="composer-area">
      <div className="composer-inner">
        {toasts.length > 0 && (
          <div className="toast-stack" aria-live="polite">
            {toasts.map((t) => (
              <div key={t.id} className={`toast-item ${t.level}`}>
                <span>{t.message}</span>
                <button
                  type="button"
                  className="icon-btn"
                  onClick={() => dismissToast(t.id)}
                  title="关闭"
                >
                  <IconClose size={12} />
                </button>
              </div>
            ))}
          </div>
        )}

        {queue.length > 0 && (
          <div id="queue-bar" className="queue-bar" aria-live="polite">
            <div className="queue-bar-head">
              <span>排队中 ({queue.length})</span>
              <label className="queue-autodrain-label">
                <input
                  type="checkbox"
                  checked={autoDrain}
                  onChange={(e) => {
                    setAutoDrain(client, e.target.checked).catch((err) =>
                      pushToast(`切换自动出队失败: ${err instanceof Error ? err.message : String(err)}`, "error")
                    );
                  }}
                />
                <span>autoDrain 自动出队</span>
              </label>
            </div>
            {queue.map((item) => (
              <div key={item.id} className="queue-row">
                <span className="truncate" style={{ flex: 1 }} title={item.text || ""}>
                  {item.text || ""}
                </span>
                <button
                  type="button"
                  className="btn ghost sm"
                  title="插队立即发送"
                  onClick={() => {
                    sendQueuedNow(client, item.id).catch((err) =>
                      pushToast(`插队失败: ${err instanceof Error ? err.message : String(err)}`, "error")
                    );
                  }}
                >
                  ↥ 立即
                </button>
                <button
                  type="button"
                  className="icon-btn"
                  title="删除"
                  onClick={() => {
                    deleteQueueItem(client, item.id).catch((err) =>
                      pushToast(`删除失败: ${err instanceof Error ? err.message : String(err)}`, "error")
                    );
                  }}
                >
                  <IconClose size={12} />
                </button>
              </div>
            ))}
          </div>
        )}

        {goalDrawerOpen && (
          <div className="goal-drawer">
            <div className="goal-drawer-row">
              <input
                style={{ flex: 2 }}
                type="text"
                value={goalText}
                onChange={(e) => setGoalText(e.target.value)}
                placeholder="目标描述，例如：修复全部单测并通过 build"
              />
              <input
                style={{ flex: 1 }}
                type="text"
                value={goalVerify}
                onChange={(e) => setGoalVerify(e.target.value)}
                placeholder="校验命令（可选，如 npm test）"
              />
              <input
                style={{ width: 68 }}
                type="number"
                min={1}
                max={20}
                value={goalMaxRounds}
                onChange={(e) => setGoalMaxRounds(e.target.value)}
                title="最大轮次"
              />
            </div>
            <div className="goal-drawer-row" style={{ justifyContent: "flex-end" }}>
              <button type="button" className="btn ghost sm" onClick={() => setGoalDrawerOpen(false)}>
                取消
              </button>
              <button type="button" className="btn primary sm" onClick={() => void handleSaveGoalDrawer()}>
                启动 Goal
              </button>
            </div>
          </div>
        )}

        {candidates.length > 0 && acTrigger && (
          <div className="autocomplete-popup" role="listbox">
            {candidates.map((cand, idx) => (
              <button
                key={`${cand.kind}:${cand.value}`}
                type="button"
                className={`ac-item ${idx === acIndex ? "selected" : ""}`}
                onMouseDown={(e) => {
                  e.preventDefault();
                  applyCandidate(cand);
                }}
              >
                <span className={`badge mono ${cand.kind === "command" ? "purple" : "blue"}`}>
                  {cand.kind === "command" ? "/" : "@"}
                </span>
                <span className="mono truncate">{cand.label}</span>
                {cand.description && (
                  <span className="faint truncate" style={{ marginLeft: "auto", fontSize: 11 }}>
                    {cand.description}
                  </span>
                )}
              </button>
            ))}
          </div>
        )}

        <div className="composer-card">
          {attachments.length > 0 && (
            <div className="composer-attachments">
              {attachments.map((att) => (
                <div key={att.id} className="attachment-chip" title={`${att.name} (${att.size} bytes)`}>
                  {att.previewUrl && (
                    <img src={att.previewUrl} alt={att.name} className="attachment-thumb" />
                  )}
                  <span className="truncate mono" style={{ maxWidth: 140 }}>{att.name}</span>
                  <button
                    type="button"
                    className="icon-btn"
                    style={{ width: 16, height: 16 }}
                    title="移除附件"
                    onClick={() => setAttachments((prev) => prev.filter((x) => x.id !== att.id))}
                  >
                    <IconClose size={10} />
                  </button>
                </div>
              ))}
            </div>
          )}

          <input
            ref={fileInputRef}
            type="file"
            multiple
            accept="image/*,.txt,.md,.json,.ts,.tsx,.js,.jsx,.mjs,.cjs,.py,.go,.rs,.css,.html,.yml,.yaml,.sql"
            style={{ display: "none" }}
            onChange={(e) => {
              if (e.target.files && e.target.files.length > 0) addFiles(e.target.files);
              e.target.value = "";
            }}
          />

          <textarea
            ref={textareaRef}
            className="composer-textarea"
            rows={1}
            value={draft}
            placeholder={
              isRunning
                ? "运行中，输入消息将加入排队…（@ 文件 · / 命令）"
                : "描述任务…（@ 引用文件 · / 命令 · Enter 发送）"
            }
            onChange={(e) => {
              setDraft(e.target.value);
              setAcDismissed(false);
              setAcIndex(0);
              setHistoryCursor(-1);
              resizeTextarea(e.target);
            }}
            onPaste={(e) => {
              if (e.clipboardData?.files && e.clipboardData.files.length > 0) {
                addFiles(e.clipboardData.files);
              }
            }}
            onKeyDown={handleKeyDown}
          />
          <div className="composer-toolbar">
            <div className="composer-tb-group">
              <button
                type="button"
                className="icon-btn"
                style={{ width: 26, height: 26 }}
                title="添加图片或文本附件（也支持直接粘贴图片）"
                onClick={() => fileInputRef.current?.click()}
              >
                <IconPaperclip size={13} />
              </button>

              <select
                className="tb-select"
                value={effectiveMode}
                title="权限模式（与设置弹窗双向同步）"
                onChange={(e) => {
                  switchMode(client, e.target.value as Mode, true).catch((err) =>
                    pushToast(`切换模式失败: ${err instanceof Error ? err.message : String(err)}`, "error")
                  );
                }}
              >
                <option value="plan">plan · 计划模式</option>
                <option value="ask">ask · 变更前确认</option>
                <option value="auto">auto · 工作区自主</option>
                <option value="full">full · 完全访问</option>
              </select>

              <select
                className="tb-select"
                value={activeProviderId}
                title="模型选择"
                disabled={providers.length === 0}
                onChange={(e) => {
                  switchModel(client, e.target.value).catch((err) =>
                    pushToast(`切换模型失败: ${err instanceof Error ? err.message : String(err)}`, "error")
                  );
                }}
              >
                {providers.length === 0 ? (
                  <option value="">未配置模型</option>
                ) : (
                  providers.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name} · {p.model}
                    </option>
                  ))
                )}
              </select>

              <button
                type="button"
                className={`btn ghost sm ${goalDrawerOpen ? "active" : ""}`}
                onClick={() => setGoalDrawerOpen((v) => !v)}
                title="/goal 长程自动校验目标"
              >
                <IconTarget size={12} />
                <span>/goal</span>
              </button>
            </div>

            <div className="composer-tb-group">
              <select
                className="tb-select"
                value={effectiveEffort}
                title="推理强度"
                onChange={(e) => {
                  setEffort(client, e.target.value as Effort).catch((err) =>
                    pushToast(`切换推理档位失败: ${err instanceof Error ? err.message : String(err)}`, "error")
                  );
                }}
              >
                <option value="low">低推理</option>
                <option value="medium">中推理</option>
                <option value="high">高推理</option>
              </select>

              {isRunning && (
                <button
                  type="button"
                  className="btn danger sm"
                  onClick={() => {
                    stopTurn(client).catch((err) =>
                      pushToast(`停止失败: ${err instanceof Error ? err.message : String(err)}`, "error")
                    );
                  }}
                >
                  停止
                </button>
              )}

              <button
                type="button"
                className="btn primary sm"
                disabled={!draft.trim() && attachments.length === 0}
                onClick={() => void handleSend()}
              >
                {isRunning ? "排队" : "发送"}
              </button>
            </div>
          </div>
        </div>
      </div>
    </footer>
  );
};
