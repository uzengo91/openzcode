import { TOPICS, workspaceKey } from "./shared";
import type {
  ChannelBindingSummary,
  ChannelPairingResult,
  ChannelStatusResult,
  UpdateCheckResult,
} from "../types";

export const CONVERSATION_TOPIC_PREFIX = TOPICS.conversationTopic("x").slice(0, -1);
export const SESSIONS_INDEX_TOPIC_PREFIX = TOPICS.sessionsIndexTopic("x").slice(0, -1);
export const WORKSPACE_CONFIG_TOPIC_PREFIX = TOPICS.workspaceConfigTopic("x").slice(0, -1);

const REMOTE_URI_RE = /^(ssh|wsl|docker):\/\//i;
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

export type ParsedTopic =
  | { kind: "conversation"; sessionId: string }
  | { kind: "sessions-index"; wsKey: string }
  | { kind: "workspace-config"; wsKey: string }
  | { kind: "unknown"; raw: string };

/**
 * Parse a projection topic string using prefixes derived from `@openzcode/shared` TOPICS builders.
 */
export function parseProjectionTopic(topic: string): ParsedTopic {
  if (typeof topic !== "string" || !topic) {
    return { kind: "unknown", raw: String(topic ?? "") };
  }
  if (topic.startsWith(CONVERSATION_TOPIC_PREFIX)) {
    const sessionId = topic.slice(CONVERSATION_TOPIC_PREFIX.length);
    return sessionId ? { kind: "conversation", sessionId } : { kind: "unknown", raw: topic };
  }
  if (topic.startsWith(SESSIONS_INDEX_TOPIC_PREFIX)) {
    const key = workspaceKey(topic.slice(SESSIONS_INDEX_TOPIC_PREFIX.length));
    return key ? { kind: "sessions-index", wsKey: key } : { kind: "unknown", raw: topic };
  }
  if (topic.startsWith(WORKSPACE_CONFIG_TOPIC_PREFIX)) {
    const key = workspaceKey(topic.slice(WORKSPACE_CONFIG_TOPIC_PREFIX.length));
    return key ? { kind: "workspace-config", wsKey: key } : { kind: "unknown", raw: topic };
  }
  return { kind: "unknown", raw: topic };
}

/**
 * Validate a remote workspace URI before sending `remote/connect`.
 */
export function validateRemoteUri(raw: string): { ok: true; uri: string } | { ok: false; message: string } {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed) {
    return { ok: false, message: "请输入远程工作区 URI（支持 ssh://、wsl://、docker://）" };
  }
  if (CONTROL_CHAR_RE.test(trimmed)) {
    return { ok: false, message: "远程 URI 不能包含控制字符" };
  }
  if (!REMOTE_URI_RE.test(trimmed)) {
    return { ok: false, message: "仅支持 ssh://、wsl:// 或 docker:// 协议前缀" };
  }
  return { ok: true, uri: trimmed };
}

export interface ClassifiedControlError {
  kind: "disabled" | "unsupported" | "error";
  message: string;
}

function readErrorMeta(err: unknown): { code: string; message: string } {
  if (!err) return { code: "", message: "" };
  if (typeof err === "string") return { code: "", message: err };
  if (typeof err === "object") {
    const rec = err as { code?: unknown; message?: unknown };
    const code = rec.code !== undefined && rec.code !== null ? String(rec.code) : "";
    const message = typeof rec.message === "string" ? rec.message : String(err);
    return { code, message };
  }
  return { code: "", message: String(err) };
}

/**
 * Map `remote/*` errors (notably 403 / REMOTE_DISABLED) to user-friendly guidance.
 */
export function classifyRemoteError(err: unknown): ClassifiedControlError {
  const { code, message } = readErrorMeta(err);
  const upperCode = code.toUpperCase();
  if (
    upperCode === "REMOTE_DISABLED" ||
    code === "403" ||
    code === "-32003" ||
    /REMOTE_DISABLED|remote workspaces are disabled|allow-remote|\b403\b/i.test(message)
  ) {
    return {
      kind: "disabled",
      message: "远程工作区已禁用（allowRemote 关闭）。请在启动服务端时附加 --allow-remote 参数后重试。",
    };
  }
  if (
    upperCode === "METHOD_NOT_FOUND" ||
    upperCode === "NOT_SUPPORTED" ||
    code === "-32601" ||
    /METHOD_NOT_FOUND|method not found|not supported|not implemented/i.test(message)
  ) {
    return {
      kind: "unsupported",
      message: "当前运行模式暂不支持远程工作区管理接口。",
    };
  }
  return {
    kind: "error",
    message: message || "远程工作区操作失败",
  };
}

/**
 * Mask platform user/chat identifiers so UI and screenshots never expose full raw IDs.
 */
export function maskIdentifier(raw: unknown): string {
  const str = typeof raw === "string" ? raw.trim() : raw !== null && raw !== undefined ? String(raw).trim() : "";
  if (!str) return "-";
  if (str.length <= 2) return "*".repeat(str.length);
  if (str.length <= 6) return `${str[0]}…${str[str.length - 1]}`;
  return `${str.slice(0, 2)}…${str.slice(-3)}`;
}

/**
 * Strictly sanitize `channels/status` output so no token, digest, secret, or pairing code can ever render.
 */
export function sanitizeChannelStatus(raw: unknown): ChannelStatusResult {
  const rec = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const rawBindings = Array.isArray(rec.bindings) ? rec.bindings : [];
  const bindings: ChannelBindingSummary[] = [];
  for (const item of rawBindings) {
    if (!item || typeof item !== "object") continue;
    const b = item as Record<string, unknown>;
    const channel = typeof b.channel === "string" && b.channel.trim() ? b.channel.trim() : "unknown";
    const boundAt =
      typeof b.boundAt === "number" && Number.isFinite(b.boundAt)
        ? b.boundAt
        : typeof b.pairedAt === "number" && Number.isFinite(b.pairedAt)
          ? b.pairedAt
          : null;
    const rawSessionId = typeof b.sessionId === "string" && b.sessionId.trim() ? b.sessionId.trim() : "";
    bindings.push({
      channel,
      maskedUserId: maskIdentifier(b.userId),
      maskedChatId: maskIdentifier(b.chatId),
      sessionIdShort: rawSessionId ? rawSessionId.slice(0, 8) : undefined,
      boundAt,
    });
  }
  const bindingCount =
    typeof rec.bindingCount === "number" && Number.isFinite(rec.bindingCount) && rec.bindingCount >= 0
      ? Math.floor(rec.bindingCount)
      : bindings.length;
  const activePairingCount =
    typeof rec.activePairingCount === "number" &&
    Number.isFinite(rec.activePairingCount) &&
    rec.activePairingCount >= 0
      ? Math.floor(rec.activePairingCount)
      : 0;
  return {
    bindingCount,
    bindings,
    activePairingCount,
  };
}

/**
 * Normalize `channels/pair` response into a safe one-time code payload.
 */
export function normalizePairingResult(raw: unknown, nowMs = Date.now()): ChannelPairingResult | null {
  if (!raw || typeof raw !== "object") return null;
  const rec = raw as Record<string, unknown>;
  const code = typeof rec.code === "string" ? rec.code.trim() : "";
  if (!code || CONTROL_CHAR_RE.test(code)) return null;
  const ttlMs =
    typeof rec.ttlMs === "number" && Number.isFinite(rec.ttlMs) && rec.ttlMs > 0
      ? Math.floor(rec.ttlMs)
      : 5 * 60 * 1000;
  const expiresAt =
    typeof rec.expiresAt === "number" && Number.isFinite(rec.expiresAt)
      ? rec.expiresAt
      : nowMs + ttlMs;
  return {
    code,
    expiresAt,
    ttlMs,
    maxAttempts:
      typeof rec.maxAttempts === "number" && Number.isInteger(rec.maxAttempts) && rec.maxAttempts >= 1
        ? rec.maxAttempts
        : undefined,
    channel: typeof rec.channel === "string" && rec.channel.trim() ? rec.channel.trim() : null,
  };
}

/**
 * Format remaining TTL milliseconds as `m:ss` (or `已过期` when elapsed).
 */
export function formatCountdown(remainingMs: number): string {
  if (!Number.isFinite(remainingMs) || remainingMs <= 0) {
    return "已过期";
  }
  const totalSec = Math.ceil(remainingMs / 1000);
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${mins}:${String(secs).padStart(2, "0")}`;
}

/**
 * Classify `channels/*` errors for graceful inline display on servers without channel APIs.
 */
export function classifyChannelsError(err: unknown): ClassifiedControlError {
  const { code, message } = readErrorMeta(err);
  const upperCode = code.toUpperCase();
  if (
    upperCode === "METHOD_NOT_FOUND" ||
    upperCode === "NOT_SUPPORTED" ||
    upperCode === "NOT_IMPLEMENTED" ||
    code === "-32601" ||
    code === "404" ||
    /METHOD_NOT_FOUND|method not found|not supported|not implemented|channels.*unavailable/i.test(message)
  ) {
    return {
      kind: "unsupported",
      message: "当前运行环境未启用 Bot 频道管理接口。",
    };
  }
  if (code === "403" || upperCode === "FORBIDDEN") {
    return {
      kind: "disabled",
      message: "当前会话无权访问 Bot 频道管理接口。",
    };
  }
  return {
    kind: "error",
    message: message || "读取 Bot 频道状态失败",
  };
}

/**
 * Strictly permit only `https://` URLs for update release links (blocks http, javascript, data, file, etc.).
 */
export function sanitizeHttpsReleaseUrl(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || CONTROL_CHAR_RE.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol.toLowerCase() !== "https:") return null;
    return parsed.href;
  } catch {
    return null;
  }
}

/**
 * Normalize `app/checkUpdate` response and validate `releaseUrl` strictly as `https://`.
 */
export function normalizeUpdateResult(raw: unknown): UpdateCheckResult {
  const rec = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const rawReleaseUrl = typeof rec.releaseUrl === "string" ? rec.releaseUrl.trim() : "";
  const safeReleaseUrl = rawReleaseUrl ? sanitizeHttpsReleaseUrl(rawReleaseUrl) : null;
  return {
    updateAvailable: Boolean(rec.updateAvailable),
    currentVersion: typeof rec.currentVersion === "string" ? rec.currentVersion : "",
    latestVersion: typeof rec.latestVersion === "string" ? rec.latestVersion : null,
    tagName: typeof rec.tagName === "string" ? rec.tagName : undefined,
    releaseUrl: safeReleaseUrl,
    blockedUnsafeUrl: Boolean(rawReleaseUrl && !safeReleaseUrl),
    notes: typeof rec.notes === "string" ? rec.notes : undefined,
    error: typeof rec.error === "string" && rec.error.trim() ? rec.error.trim() : undefined,
  };
}

/**
 * Gracefully classify `app/checkUpdate` errors (especially Web mode where desktop updater is unavailable).
 */
export function classifyUpdateError(
  err: unknown,
  mode: "electron" | "web"
): ClassifiedControlError {
  const { code, message } = readErrorMeta(err);
  const upperCode = code.toUpperCase();
  const isUnsupported =
    upperCode === "METHOD_NOT_FOUND" ||
    upperCode === "NOT_SUPPORTED" ||
    upperCode === "NOT_IMPLEMENTED" ||
    code === "-32601" ||
    code === "404" ||
    /METHOD_NOT_FOUND|method not found|not supported|not implemented|unknown method|checkUpdate/i.test(
      message
    );
  if (isUnsupported || mode === "web") {
    return {
      kind: "unsupported",
      message:
        mode === "web"
          ? "Web 模式暂不支持桌面端自动检查更新，请在 OpenZCode Desktop 客户端中执行检查。"
          : "当前桌面宿主暂不支持检查更新接口。",
    };
  }
  return {
    kind: "error",
    message: message || "检查更新失败",
  };
}
