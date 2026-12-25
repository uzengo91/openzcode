import React, { useEffect, useMemo, useRef, useState } from "react";
import type { OpenZCodeClient } from "../transport/client";
import type { PendingInteraction, ProjectionItem } from "../lib/shared";
import { usePlatformStore } from "../store/platform";
import { useSessionStore } from "../store/session";
import { useWorkbenchStore } from "../store/workbench";
import { MarkdownView } from "./MarkdownView";
import { IconChevronDown, IconChevronRight, IconRotateCcw } from "./Icons";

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
      <button type="button" className="disclosure-head" onClick={() => setOpen((v) => !v)}>
        {open ? <IconChevronDown size={13} /> : <IconChevronRight size={13} />}
        <span style={{ color: "var(--purple)", fontWeight: 600 }}>
          思考过程{item.streaming ? "…" : ""}
        </span>
        <span className="faint truncate">{text.slice(0, 80)}</span>
      </button>
      {open && (
        <div className="disclosure-body">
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
        <div className="interaction-title" style={{ color: "var(--yellow)" }}>
          权限审批 · <code className="md-inline-code">{tool}</code>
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
        <div className="interaction-title" style={{ color: "var(--purple)" }}>
          {header} — {question}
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
      <div className="interaction-title" style={{ color: "var(--accent)" }}>
        实施计划（ExitPlanMode）等待批准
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
  const checkpoints = usePlatformStore((s) => s.checkpoints);
  const setActiveSideTab = useWorkbenchStore((s) => s.setActiveSideTab);
  const scrollRef = useRef<HTMLDivElement | null>(null);

  const items = snapshot?.items ?? [];
  const liveText = snapshot?.liveText ?? "";
  const pendingInteractions = snapshot?.pendingInteractions ?? [];
  const usage = snapshot?.usage;
  const lastError = snapshot?.lastError;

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

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
    if (dist < 140) {
      el.scrollTop = el.scrollHeight;
    }
  }, [items.length, liveText, pendingInteractions.length]);

  const defaultProvider =
    config?.providers?.find((p) => p.id === (snapshot?.providerId || config.defaultProviderId)) ??
    config?.providers?.[0];
  const modelLabel = snapshot?.model || defaultProvider?.model || "未配置模型";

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
          <span className="badge mono">{modelLabel}</span>
          {usage && usage.totalTokens > 0 && (
            <span className="badge tabular" title="累计 Token 用量">
              {usage.inputTokens} in / {usage.outputTokens} out
            </span>
          )}
        </div>
      </div>

      <div ref={scrollRef} className="transcript-scroll">
        <div className="transcript-inner">
          {items.length === 0 && !liveText && pendingInteractions.length === 0 ? (
            <div className="empty-hero">
              <div className="empty-hero-mark">Z</div>
              <h1>OpenZCode ADE 工作台</h1>
              <p>共享三栏编码工作台 · 统一 v2.0 投影协议 · 桌面端与浏览器无缝复用</p>
              <div className="empty-hints">
                <span className="badge">@file 引用工作区文件</span>
                <span className="badge">/goal 启动自动校验长程目标</span>
                <span className="badge">右侧 Files / Diff / Terminal / Preview</span>
              </div>
            </div>
          ) : (
            <>
              {items.map((item) => {
                if (item.kind === "user") {
                  const text = typeof item.text === "string" ? item.text : "";
                  return (
                    <article key={item.id} className="msg-card user">
                      <div className="msg-head">
                        <span className="msg-role">你</span>
                      </div>
                      <MarkdownView content={text} />
                    </article>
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
                      <div className="msg-head">
                        <span className="msg-role">OpenZCode</span>
                        <div className="msg-actions">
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
                      {parts.length > 0 ? (
                        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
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
                    </article>
                  );
                }

                if (item.kind === "subagent") {
                  const st = String(item.status || "running");
                  return (
                    <div key={item.id} className="subagent-card">
                      <span
                        className={`status-dot ${
                          st === "running" ? "starting" : st === "done" || st === "completed" ? "ready" : "error"
                        }`}
                      />
                      <span>
                        <strong>子代理</strong> [{String(item.agentType || "general")}]{" "}
                        {String(item.description || "")}
                      </span>
                      {item.lastTool ? <span className="mono faint">· {String(item.lastTool)}…</span> : null}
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
                  <div className="msg-head">
                    <span className="msg-role">OpenZCode · 生成中</span>
                  </div>
                  <MarkdownView content={liveText} />
                  <span className="stream-cursor" />
                </article>
              )}

              {lastError && (
                <div className="turn-error-banner">
                  {typeof lastError === "string"
                    ? lastError
                    : String((lastError as Record<string, unknown>).message || JSON.stringify(lastError))}
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </>
  );
};
