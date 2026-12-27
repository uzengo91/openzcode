import React, { useEffect, useMemo, useRef, useState } from "react";
import type { OpenZCodeClient } from "../transport/client";
import type { PendingInteraction, ProjectionItem } from "../lib/shared";
import { usePlatformStore } from "../store/platform";
import { useSessionStore } from "../store/session";
import { useWorkbenchStore } from "../store/workbench";
import {
  formatSessionAsMarkdown,
  isAllowedImageMime,
  isValidImageBase64,
  type ImageAttachmentPayload,
} from "../lib/commands";
import { MarkdownView } from "./MarkdownView";
import {
  IconCheck,
  IconChevronDown,
  IconChevronRight,
  IconCopy,
  IconDownload,
  IconRotateCcw,
} from "./Icons";

interface ConversationPaneProps {
  client: OpenZCodeClient;
}

function summarizeToolInput(name: string, input: unknown): string {
  if (!input || typeof input !== "object") return "";
  const rec = input as Record<string, unknown>;
  if (name === "bash" && rec.command) return String(rec.command).slice(0, 120);
  if (rec.path) return String(rec.path);
  if (rec.pattern) return String(rec.pattern);
  if (rec.url) return String(rec.url);
  try {
    return JSON.stringify(rec).slice(0, 100);
  } catch {
    return "";
  }
}

const ReasoningCard: React.FC<{ item: ProjectionItem }> = ({ item }) => {
  const [open, setOpen] = useState(Boolean(item.streaming));
  const text = typeof item.text === "string" ? item.text : "";
  if (!text) return null;
  return (
    <div className="disclosure-card reasoning-card">
      <button type="button" className="disclosure-head reasoning-head" onClick={() => setOpen((v) => !v)}>
        {open ? <IconChevronDown size={13} /> : <IconChevronRight size={13} />}
        <span className="reasoning-title">
          {Boolean(item.streaming) ? "正在思考…" : "思考过程"}
        </span>
        {Boolean(item.streaming) && <span className="status-dot starting" />}
        {!open && <span className="faint truncate">{text.slice(0, 72)}</span>}
      </button>
      {open && (
        <div className="reasoning-body-wrap">
          <div className="reasoning-body">{text}</div>
        </div>
      )}
    </div>
  );
};

const ToolCard: React.FC<{ item: ProjectionItem }> = ({ item }) => {
  const [open, setOpen] = useState(false);
  const name = String(item.name || "tool");
  const status = String(item.status || "completed");
  const ms = typeof item.ms === "number" ? item.ms : null;
  const badgeTone =
    status === "running"
      ? "yellow"
      : status === "completed" || status === "ok"
        ? "green"
        : status === "failed" || status === "error"
          ? "red"
          : "blue";
  const label =
    status === "running"
      ? "运行中"
      : status === "completed" || status === "ok"
        ? ms !== null
          ? `${ms}ms`
          : "完成"
        : status === "failed" || status === "error"
          ? "失败"
          : status;

  return (
    <div className="disclosure-card">
      <button type="button" className="disclosure-head" onClick={() => setOpen((v) => !v)}>
        {open ? <IconChevronDown size={13} /> : <IconChevronRight size={13} />}
        <span className="mono" style={{ color: "var(--text)", fontWeight: 600 }}>
          {name}
        </span>
        <span className="mono faint truncate" style={{ flex: 1 }}>
          {summarizeToolInput(name, item.input)}
        </span>
        <span className={`badge tabular ${badgeTone}`}>{label}</span>
      </button>
      {open && (
        <div className="disclosure-body">
          <div className="tool-label">参数</div>
          <pre>{JSON.stringify(item.input ?? {}, null, 2)}</pre>
          {item.output !== undefined && item.output !== "" && (
            <>
              <div className="tool-label">输出</div>
              <pre>
                {typeof item.output === "string"
                  ? item.output
                  : JSON.stringify(item.output, null, 2)}
              </pre>
            </>
          )}
        </div>
      )}
    </div>
  );
};

const InteractionCard: React.FC<{
  client: OpenZCodeClient;
  interaction: PendingInteraction;
}> = ({ client, interaction }) => {
  const resolveInteraction = useSessionStore((s) => s.resolveInteraction);
  const pushToast = useWorkbenchStore((s) => s.pushToast);
  const [customAnswer, setCustomAnswer] = useState("");
  const [busy, setBusy] = useState(false);

  const kind = interaction.kind || "permission";

  const submit = async (payload: Parameters<typeof resolveInteraction>[1]) => {
    setBusy(true);
    try {
      await resolveInteraction(client, payload);
    } catch (err) {
      pushToast(`操作失败: ${err instanceof Error ? err.message : String(err)}`, "error");
    } finally {
      setBusy(false);
    }
  };

  if (kind === "permission") {
    const tool = String(interaction.tool || "tool");
    return (
      <div className="interaction-card permission">
        <div className="interaction-title">
          <span className="badge waiting">等待确认</span>
          <span>
            权限审批 · <code className="md-inline-code">{tool}</code>
          </span>
        </div>
        <div className="interaction-detail">
          {JSON.stringify(interaction.input ?? {}, null, 2)}
        </div>
        <div className="interaction-actions">
          <button
            type="button"
            className="btn primary sm"
            disabled={busy}
            onClick={() =>
              void submit({
                interactionId: interaction.id,
                kind: "permission",
                allow: true,
                always: false,
              })
            }
          >
            允许一次
          </button>
          <button
            type="button"
            className="btn sm"
            disabled={busy}
            onClick={() =>
              void submit({
                interactionId: interaction.id,
                kind: "permission",
                allow: true,
                always: true,
              })
            }
          >
            本会话总是允许
          </button>
          <button
            type="button"
            className="btn danger sm"
            disabled={busy}
            onClick={() =>
              void submit({
                interactionId: interaction.id,
                kind: "permission",
                allow: false,
                always: false,
              })
            }
          >
            拒绝
          </button>
        </div>
      </div>
    );
  }

  if (kind === "question") {
    const options = Array.isArray(interaction.options) ? interaction.options : [];
    const header = String(interaction.header || "请选择");
    const question = String(interaction.question || "");
    return (
      <div className="interaction-card question">
        <div className="interaction-title">
          <span className="badge waiting">等待回答</span>
          <span>
            {header} — {question}
          </span>
        </div>
        <div className="question-options">
          {options.map((opt, idx) => {
            const label =
              typeof opt === "string"
                ? opt
                : String((opt as Record<string, unknown>)?.label || "");
            const desc =
              typeof opt === "object" && opt
                ? String((opt as Record<string, unknown>)?.description || "")
                : "";
            return (
              <button
                key={idx}
                type="button"
                className="question-option-btn"
                disabled={busy}
                onClick={() =>
                  void submit({
                    interactionId: interaction.id,
                    kind: "question",
                    answers: [label],
                  })
                }
              >
                <span style={{ fontWeight: 600, fontSize: 12 }}>{label}</span>
                {desc && <span className="faint" style={{ fontSize: 11 }}>{desc}</span>}
              </button>
            );
          })}
        </div>
        <div className="question-other-row">
          <input
            type="text"
            value={customAnswer}
            onChange={(e) => setCustomAnswer(e.target.value)}
            placeholder="自定义回答…"
            onKeyDown={(e) => {
              if (e.key === "Enter" && customAnswer.trim()) {
                void submit({
                  interactionId: interaction.id,
                  kind: "question",
                  answers: [customAnswer.trim()],
                });
              }
            }}
          />
          <button
            type="button"
            className="btn primary sm"
            disabled={busy || !customAnswer.trim()}
            onClick={() =>
              void submit({
                interactionId: interaction.id,
                kind: "question",
                answers: [customAnswer.trim()],
              })
            }
          >
            提交
          </button>
          <button
            type="button"
            className="btn ghost sm"
            disabled={busy}
            onClick={() =>
              void submit({
                interactionId: interaction.id,
                kind: "question",
                cancelled: true,
              })
            }
          >
            取消
          </button>
        </div>
      </div>
    );
  }

  // ExitPlanMode plan approval card
  const planText = typeof interaction.plan === "string" ? interaction.plan : "";
  return (
    <div className="interaction-card plan">
      <div className="interaction-title">
        <span className="badge waiting">等待确认</span>
        <span>实施计划（ExitPlanMode）等待批准</span>
      </div>
      <div className="interaction-detail" style={{ fontFamily: "var(--sans)", maxHeight: 300 }}>
        <MarkdownView content={planText} />
      </div>
      <div className="interaction-actions">
        <button
          type="button"
          className="btn primary sm"
          disabled={busy}
          onClick={() =>
            void submit({
              interactionId: interaction.id,
              kind: "plan",
              allow: true,
            })
          }
        >
          批准并开始执行
        </button>
        <button
          type="button"
          className="btn danger sm"
          disabled={busy}
          onClick={() =>
            void submit({
              interactionId: interaction.id,
              kind: "plan",
              allow: false,
            })
          }
        >
          拒绝并继续规划
        </button>
      </div>
    </div>
  );
};

export const ConversationPane: React.FC<ConversationPaneProps> = ({ client }) => {
  const snapshot = useSessionStore((s) => s.getCurrentSnapshot());
  const effectiveMode = useSessionStore((s) => s.getEffectiveMode());
  const config = useSessionStore((s) => s.config);
  const sendText = useSessionStore((s) => s.sendText);
  const checkpoints = usePlatformStore((s) => s.checkpoints);
  const setActiveSideTab = useWorkbenchStore((s) => s.setActiveSideTab);
  const openSettingsSection = useWorkbenchStore((s) => s.openSettingsSection);
  const pushToast = useWorkbenchStore((s) => s.pushToast);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [usageOpen, setUsageOpen] = useState(false);
  const [todoOpen, setTodoOpen] = useState(false);
  const [expandedSubagents, setExpandedSubagents] = useState<Record<string, boolean>>({});
  const [copiedMsgId, setCopiedMsgId] = useState<string | null>(null);

  const items = snapshot?.items ?? [];
  const liveText = snapshot?.liveText ?? "";
  const pendingInteractions = snapshot?.pendingInteractions ?? [];
  const usage = snapshot?.usage;
  const todos = snapshot?.todos ?? [];
  const todoDoneCount = todos.filter((t) => t.status === "completed").length;
  const lastError = snapshot?.lastError;
  const isRunning =
    snapshot?.phase === "running" ||
    snapshot?.phase === "waiting_interaction" ||
    snapshot?.phase === "compacting";

  const { toolItemsById, toolResultsByUseId } = useMemo(() => {
    const byId = new Map<string, ProjectionItem>();
    const results = new Map<string, { output: string; isError: boolean }>();
    for (const item of items) {
      if (item.kind === "tool_call") {
        const key = String(item.toolCallId || item.id).replace(/^tool_/, "");
        byId.set(key, item);
        byId.set(item.id, item);
      } else if (item.kind === "tool") {
        if (Array.isArray(item.parts)) {
          for (const p of item.parts as Array<Record<string, unknown>>) {
            if (p?.type === "tool_result" && typeof p.tool_use_id === "string") {
              const out =
                typeof p.content === "string"
                  ? p.content
                  : JSON.stringify(p.content ?? "", null, 2);
              results.set(p.tool_use_id, { output: out, isError: Boolean(p.is_error) });
            }
          }
        } else {
          const key = String(item.toolCallId || item.id).replace(/^tool_/, "");
          byId.set(key, item);
          byId.set(item.id, item);
        }
      }
    }
    return { toolItemsById: byId, toolResultsByUseId: results };
  }, [items]);

  // Track which tool_call IDs are embedded inside an assistant message's parts to avoid duplication.
  const embeddedToolIds = useMemo(() => {
    const set = new Set<string>();
    for (const item of items) {
      if (item.kind === "assistant" && Array.isArray(item.parts)) {
        for (const p of item.parts as Array<Record<string, unknown>>) {
          if (p?.type === "tool_use" && typeof p.id === "string") {
            set.add(p.id);
            set.add(`tool_${p.id}`);
          }
        }
      }
    }
    return set;
  }, [items]);

  const checkpointByTurn = useMemo(() => {
    const map = new Map<string, string>();
    for (const cp of checkpoints) {
      if (cp.turnId) map.set(cp.turnId, cp.id);
    }
    return map;
  }, [checkpoints]);

  const lastUserTurn = useMemo<{ text: string; images: ImageAttachmentPayload[] } | null>(() => {
    for (let i = items.length - 1; i >= 0; i--) {
      const item = items[i];
      if (item.kind !== "user") continue;
      const text = typeof item.text === "string" ? item.text : "";
      const parts = Array.isArray(item.parts) ? (item.parts as Array<Record<string, unknown>>) : [];
      const images: ImageAttachmentPayload[] = [];
      for (const p of parts) {
        if (p?.type !== "image") continue;
        const mime = typeof p.mime === "string" ? p.mime.toLowerCase() : "";
        const data = typeof p.data === "string" ? p.data.replace(/\s+/g, "") : "";
        if (isAllowedImageMime(mime) && isValidImageBase64(data)) {
          images.push({
            type: "image",
            mime,
            data,
            ...(typeof p.name === "string" && p.name ? { name: p.name } : {}),
          });
        }
      }
      if (text.trim() || images.length > 0) return { text, images };
    }
    return null;
  }, [items]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
    if (dist < 140) {
      el.scrollTop = el.scrollHeight;
    }
  }, [items.length, liveText, pendingInteractions.length]);

  const providers = config?.providers ?? [];
  const defaultProvider =
    providers.find((p) => p.id === (snapshot?.providerId || config?.defaultProviderId)) ??
    providers[0];
  const hasProvider = Boolean(defaultProvider);
  const modelLabel = snapshot?.model || defaultProvider?.model || "未配置模型";

  const copyText = async (id: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedMsgId(id);
      setTimeout(() => setCopiedMsgId((cur) => (cur === id ? null : cur)), 1500);
    } catch {
      pushToast("复制失败，请手动选中文本", "warn");
    }
  };

  const handleExportMarkdown = () => {
    if (items.length === 0) return;
    try {
      const md = formatSessionAsMarkdown(
        snapshot?.title || "OpenZCode 会话",
        items as unknown as Array<Record<string, unknown>>
      );
      const blob = new Blob([md], { type: "text/markdown;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      const safeName = (snapshot?.title || "session")
        .replace(/[^a-zA-Z0-9\u4e00-\u9fa5_-]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 48) || "session";
      a.href = url;
      a.download = `${safeName}.md`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      pushToast(`已导出 ${safeName}.md`, "success");
    } catch (err) {
      pushToast(`导出失败: ${err instanceof Error ? err.message : String(err)}`, "error");
    }
  };

  const totalBreakdown = usage ? Math.max(1, usage.inputTokens + usage.outputTokens + (usage.cacheReadTokens || 0) + (usage.cacheWriteTokens || 0)) : 1;

  return (
    <>
      <div className="chat-header">
        <div className="chat-header-left">
          <span className="chat-title">{snapshot?.title || "新会话"}</span>
          <span
            className={`badge mono ${
              effectiveMode === "full"
                ? "yellow"
                : effectiveMode === "plan"
                  ? "blue"
                  : effectiveMode === "auto"
                    ? "green"
                    : ""
            }`}
          >
            {effectiveMode}
          </span>
        </div>
        <div className="chat-header-right">
          {hasProvider ? (
            <span className="badge mono">{modelLabel}</span>
          ) : (
            <button
              type="button"
              className="badge mono chat-header-btn warning"
              data-testid="configure-provider-chip"
              title="点击前往设置配置模型服务"
              onClick={() => openSettingsSection("providers")}
            >
              未配置模型 · 去配置
            </button>
          )}
          {items.length > 0 && (
            <button
              type="button"
              className="btn ghost sm chat-header-export"
              title="导出当前会话为 Markdown"
              onClick={handleExportMarkdown}
            >
              <IconDownload size={12} />
              <span>导出</span>
            </button>
          )}
          {usage && usage.totalTokens > 0 && (
            <div className="usage-popover-wrap">
              <button
                type="button"
                className="badge tabular usage-badge-btn"
                title="点击查看上下文 Token 构成"
                onClick={() => setUsageOpen((v) => !v)}
              >
                {usage.totalTokens.toLocaleString()} tok
              </button>
              {usageOpen && (
                <div className="usage-popover">
                  <div className="goal-popover-title">上下文与 Token 构成</div>
                  <div className="ctx-bar">
                    <span style={{ width: `${(usage.inputTokens / totalBreakdown) * 100}%`, background: "#0b7fff" }} />
                    <span style={{ width: `${(usage.outputTokens / totalBreakdown) * 100}%`, background: "#5ca7ff" }} />
                    <span style={{ width: `${((usage.cacheReadTokens || 0) / totalBreakdown) * 100}%`, background: "#46bf72" }} />
                    <span style={{ width: `${((usage.cacheWriteTokens || 0) / totalBreakdown) * 100}%`, background: "#9e77ed" }} />
                  </div>
                  <div className="usage-kv tabular">
                    <span>输入 (input)</span><span>{usage.inputTokens.toLocaleString()}</span>
                    <span>输出 (output)</span><span>{usage.outputTokens.toLocaleString()}</span>
                    <span>缓存命中 (cache read)</span><span>{(usage.cacheReadTokens || 0).toLocaleString()}</span>
                    <span>缓存写入 (cache write)</span><span>{(usage.cacheWriteTokens || 0).toLocaleString()}</span>
                    <strong>总计</strong><strong>{usage.totalTokens.toLocaleString()}</strong>
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      {todos.length > 0 && (
        <div className="todo-banner">
          <button
            type="button"
            className="todo-banner-head"
            onClick={() => setTodoOpen((v) => !v)}
          >
            {todoOpen ? <IconChevronDown size={12} /> : <IconChevronRight size={12} />}
            <span>任务清单 Todo</span>
            <span className="todo-progress-track">
              <span
                className="todo-progress-fill"
                style={{ width: `${Math.round((todoDoneCount / Math.max(1, todos.length)) * 100)}%` }}
              />
            </span>
            <span className="tabular faint">{todoDoneCount}/{todos.length}</span>
          </button>
          {todoOpen && (
            <div className="todo-banner-list">
              {todos.map((t, idx) => (
                <div key={t.id || idx} className={`todo-row ${t.status === "completed" ? "completed" : ""}`}>
                  <span>{t.status === "completed" ? "☑" : t.status === "in_progress" ? "◐" : "○"}</span>
                  <span>{t.content}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      <div ref={scrollRef} className="transcript-scroll">
        <div className="transcript-inner">
          {items.length === 0 && !liveText && pendingInteractions.length === 0 ? (
            <div className="empty-hero">
              <div className="empty-hero-mark">Z</div>
              <h1>OpenZCode</h1>
              <p>面向本地与远程工作区的 AI 编程工作台 · 桌面与浏览器共享同一内核</p>
              {!hasProvider && (
                <button
                  type="button"
                  className="btn primary hero-cta-btn"
                  data-testid="empty-configure-provider-btn"
                  onClick={() => openSettingsSection("providers")}
                >
                  配置模型服务（支持 OpenAI / Anthropic / DeepSeek / Ollama）
                </button>
              )}
              <div className="empty-hints">
                <span className="hero-chip mono">@file 引用文件</span>
                <span className="hero-chip mono">/goal 长程目标</span>
                <span className="hero-chip">Files · Diff · Terminal · Preview</span>
              </div>
            </div>
          ) : (
            <>
              {items.map((item) => {
                if (item.kind === "user") {
                  const text = typeof item.text === "string" ? item.text : "";
                  const parts = Array.isArray(item.parts)
                    ? (item.parts as Array<Record<string, unknown>>)
                    : [];
                  const images = parts.filter((p) => {
                    if (p?.type !== "image") return false;
                    const mime = typeof p.mime === "string" ? p.mime.toLowerCase() : "";
                    const data = typeof p.data === "string" ? p.data.replace(/\s+/g, "") : "";
                    return isAllowedImageMime(mime) && isValidImageBase64(data);
                  });
                  return (
                    <div key={item.id} className="msg-row user">
                      <article className="msg-card user">
                        {images.length > 0 && (
                          <div className="msg-image-grid">
                            {images.map((img, iIdx) => {
                              const mime = String(img.mime).toLowerCase();
                              const cleanData = String(img.data).replace(/\s+/g, "");
                              const alt = typeof img.name === "string" && img.name ? img.name : `附加图片 ${iIdx + 1}`;
                              return (
                                <img
                                  key={iIdx}
                                  src={`data:${mime};base64,${cleanData}`}
                                  alt={alt}
                                  className="msg-image-thumb"
                                />
                              );
                            })}
                          </div>
                        )}
                        {text && <MarkdownView content={text} />}
                      </article>
                    </div>
                  );
                }

                if (item.kind === "reasoning") {
                  return <ReasoningCard key={item.id} item={item} />;
                }

                if (item.kind === "tool_call" || item.kind === "tool") {
                  if (item.kind === "tool" && Array.isArray(item.parts)) {
                    return null;
                  }
                  if (embeddedToolIds.has(item.id) || (item.toolCallId && embeddedToolIds.has(String(item.toolCallId)))) {
                    return null;
                  }
                  return <ToolCard key={item.id} item={item} />;
                }

                if (item.kind === "assistant") {
                  const parts = Array.isArray(item.parts)
                    ? (item.parts as Array<Record<string, unknown>>)
                    : [];
                  const cpId =
                    (typeof item.checkpointId === "string" && item.checkpointId) ||
                    (typeof item.turnId === "string" && checkpointByTurn.get(item.turnId)) ||
                    null;

                  return (
                    <article key={item.id} className="msg-card assistant">
                      {parts.length > 0 ? (
                        <div className="assistant-parts">
                          {parts.map((part, pIdx) => {
                            if (part.type === "text" && typeof part.text === "string" && part.text) {
                              return <MarkdownView key={pIdx} content={part.text} />;
                            }
                            if (part.type === "tool_use" && typeof part.id === "string") {
                              const liveItem =
                                toolItemsById.get(part.id) ||
                                toolItemsById.get(`tool_${part.id}`);
                              const histResult = toolResultsByUseId.get(part.id);
                              const resolved: ProjectionItem = liveItem
                                ? {
                                    ...liveItem,
                                    output: liveItem.output ?? histResult?.output,
                                  }
                                : {
                                    id: part.id,
                                    kind: "tool_call",
                                    name: part.name,
                                    input: part.input,
                                    status: histResult?.isError ? "failed" : "completed",
                                    output: histResult?.output,
                                  };
                              return <ToolCard key={part.id} item={resolved} />;
                            }
                            return null;
                          })}
                        </div>
                      ) : typeof item.text === "string" && item.text ? (
                        <MarkdownView content={item.text} />
                      ) : null}
                      <div className="msg-footer">
                        <div className="msg-actions">
                          <button
                            type="button"
                            className="btn ghost sm"
                            title="复制回复文本"
                            onClick={() => {
                              const fullText = parts.length > 0
                                ? parts
                                    .filter((p) => p.type === "text" && typeof p.text === "string")
                                    .map((p) => String(p.text))
                                    .join("\n\n")
                                : typeof item.text === "string"
                                  ? item.text
                                  : "";
                              if (fullText) void copyText(item.id, fullText);
                            }}
                          >
                            {copiedMsgId === item.id ? <IconCheck size={11} /> : <IconCopy size={11} />}
                            <span>{copiedMsgId === item.id ? "已复制" : "复制"}</span>
                          </button>
                          {cpId && (
                            <button
                              type="button"
                              className="btn ghost sm"
                              title="在 Diff / Checkpoint 面板查看回滚快照"
                              onClick={() => setActiveSideTab("diff")}
                            >
                              <IconRotateCcw size={11} />
                              <span>快照回滚</span>
                            </button>
                          )}
                        </div>
                      </div>
                    </article>
                  );
                }

                if (item.kind === "subagent") {
                  const st = String(item.status || "running");
                  const isOpen = Boolean(expandedSubagents[item.id]);
                  return (
                    <div key={item.id} className="disclosure-card subagent-drill-card">
                      <button
                        type="button"
                        className="disclosure-head"
                        onClick={() =>
                          setExpandedSubagents((s) => ({ ...s, [item.id]: !isOpen }))
                        }
                      >
                        {isOpen ? <IconChevronDown size={12} /> : <IconChevronRight size={12} />}
                        <span
                          className={`status-dot ${
                            st === "running" ? "starting" : st === "done" || st === "completed" ? "ready" : "error"
                          }`}
                        />
                        <span style={{ color: "var(--color-foreground)", fontWeight: 500 }}>
                          子代理 [{String(item.agentType || "general")}]
                        </span>
                        <span className="truncate" style={{ flex: 1 }}>
                          {String(item.description || "")}
                        </span>
                        <span className={`badge ${st === "running" ? "yellow" : st === "done" || st === "completed" ? "green" : "red"}`}>
                          {st}
                        </span>
                      </button>
                      {isOpen && (
                        <div className="disclosure-body">
                          <div className="tool-label">状态详情</div>
                          <pre>{JSON.stringify(item, null, 2)}</pre>
                        </div>
                      )}
                    </div>
                  );
                }

                if (item.kind === "compact") {
                  return (
                    <div key={item.id} className="compact-divider">
                      {item.status === "running" ? "正在压缩上下文…" : "上下文已压缩，历史消息已摘要"}
                    </div>
                  );
                }

                return null;
              })}

              {pendingInteractions.map((interaction) => (
                <InteractionCard
                  key={interaction.id}
                  client={client}
                  interaction={interaction}
                />
              ))}

              {liveText && (
                <article className="msg-card assistant">
                  <MarkdownView content={liveText} />
                  <span className="stream-cursor" />
                </article>
              )}

              {lastError && (
                <div className="turn-error-banner">
                  <span className="turn-error-text">
                    {typeof lastError === "string"
                      ? lastError
                      : String((lastError as Record<string, unknown>).message || JSON.stringify(lastError))}
                  </span>
                  {lastUserTurn && !isRunning && (
                    <button
                      type="button"
                      className="btn ghost sm"
                      onClick={() => {
                        void sendText(client, lastUserTurn.text, lastUserTurn.images).catch((err) =>
                          pushToast(`重试失败: ${err instanceof Error ? err.message : String(err)}`, "error")
                        );
                      }}
                    >
                      <IconRotateCcw size={11} />
                      <span>重试上一条</span>
                    </button>
                  )}
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </>
  );
};
