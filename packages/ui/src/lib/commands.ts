import {
  COMMAND_TYPES,
  createCommandEnvelope,
  normalizeEffort,
  normalizeMode,
  normalizeWorkspacePath,
  workspaceKey,
  type CommandEnvelope,
  type Effort,
  type InteractionKind,
  type LegacyMode,
  type Mode,
} from "./shared";
import type { GoalState, GoalStatus } from "../types";

export const DEFAULT_CLIENT_ID = "openzcode-ade-ui";

export function normalizeClientMode(mode: unknown, fallback: Mode = "ask"): Mode {
  return normalizeMode(mode) || fallback;
}

export function normalizeClientEffort(effort: unknown, fallback: Effort = "high"): Effort {
  return normalizeEffort(effort) || fallback;
}

/**
 * Normalize `snapshot.goal` from string, structured object, or null into a consistent GoalState.
 */
export function normalizeGoalState(raw: unknown): GoalState | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === "string") {
    const text = raw.trim();
    if (!text) return null;
    return { text, active: true, status: "active" };
  }
  if (typeof raw === "object") {
    const obj = raw as Record<string, unknown>;
    const text = typeof obj.text === "string" ? obj.text.trim() : "";
    if (!text) return null;
    const validStatuses: GoalStatus[] = ["active", "paused", "completed", "failed", "cancelled"];
    const rawStatus = typeof obj.status === "string" ? obj.status : "";
    const status: GoalStatus = validStatuses.includes(rawStatus as GoalStatus)
      ? (rawStatus as GoalStatus)
      : obj.active === false
        ? "paused"
        : "active";
    const active = typeof obj.active === "boolean" ? obj.active : status === "active";
    const result: GoalState = { text, active, status };
    if (typeof obj.verifyCommand === "string" && obj.verifyCommand.trim()) {
      result.verifyCommand = obj.verifyCommand.trim();
    }
    if (typeof obj.maxRounds === "number" && Number.isFinite(obj.maxRounds)) {
      result.maxRounds = obj.maxRounds;
    }
    if (typeof obj.currentRound === "number" && Number.isFinite(obj.currentRound)) {
      result.currentRound = obj.currentRound;
    }
    if (obj.lastVerification !== undefined) {
      result.lastVerification = obj.lastVerification as GoalState["lastVerification"];
    }
    if (typeof obj.updatedAt === "number" && Number.isFinite(obj.updatedAt)) {
      result.updatedAt = obj.updatedAt;
    }
    return result;
  }
  return null;
}

export function buildSwitchModeCommand(
  sessionId: string,
  mode: LegacyMode,
  clientId = DEFAULT_CLIENT_ID
): CommandEnvelope<"switchMode"> {
  return createCommandEnvelope({
    clientId,
    sessionId,
    type: COMMAND_TYPES.SWITCH_MODE,
    payload: { mode: normalizeClientMode(mode) },
  });
}

export function buildSetEffortCommand(
  sessionId: string,
  effort: Effort,
  clientId = DEFAULT_CLIENT_ID
): CommandEnvelope<"setEffort"> {
  return createCommandEnvelope({
    clientId,
    sessionId,
    type: COMMAND_TYPES.SET_EFFORT,
    payload: { effort: normalizeClientEffort(effort) },
  });
}

export function buildSetGoalCommand(
  sessionId: string,
  goal: {
    text: string;
    active?: boolean;
    verifyCommand?: string;
    maxRounds?: number;
    status?: GoalStatus;
  } | null,
  clientId = DEFAULT_CLIENT_ID
): CommandEnvelope<"setGoal"> {
  if (goal === null) {
    return createCommandEnvelope({
      clientId,
      sessionId,
      type: COMMAND_TYPES.SET_GOAL,
      payload: { goal: null },
    });
  }
  const status: GoalStatus = goal.status || (goal.active === false ? "paused" : "active");
  const active = goal.active !== undefined ? goal.active : status === "active";
  const structured: Record<string, unknown> = {
    text: goal.text.trim(),
    active,
    status,
  };
  if (goal.verifyCommand && goal.verifyCommand.trim()) {
    structured.verifyCommand = goal.verifyCommand.trim();
  }
  if (typeof goal.maxRounds === "number" && Number.isFinite(goal.maxRounds) && goal.maxRounds >= 1) {
    structured.maxRounds = Math.floor(goal.maxRounds);
  }
  // Wraps under payload.goal to satisfy @openzcode/shared protocol.js validation.
  return createCommandEnvelope({
    clientId,
    sessionId,
    type: COMMAND_TYPES.SET_GOAL,
    payload: { goal: structured },
  });
}

export function buildQueueCommand(
  sessionId: string,
  action:
    | { type: "sendQueuedNow"; itemId: string }
    | { type: "deleteQueueItem"; itemId: string }
    | { type: "setAutoDrain"; enabled: boolean },
  clientId = DEFAULT_CLIENT_ID
): CommandEnvelope {
  if (action.type === "setAutoDrain") {
    return createCommandEnvelope({
      clientId,
      sessionId,
      type: COMMAND_TYPES.SET_AUTO_DRAIN,
      payload: { enabled: Boolean(action.enabled) },
    });
  }
  if (action.type === "sendQueuedNow") {
    return createCommandEnvelope({
      clientId,
      sessionId,
      type: COMMAND_TYPES.SEND_QUEUED_NOW,
      payload: { itemId: action.itemId },
    });
  }
  return createCommandEnvelope({
    clientId,
    sessionId,
    type: COMMAND_TYPES.DELETE_QUEUE_ITEM,
    payload: { itemId: action.itemId },
  });
}

export function buildRewindCommand(
  sessionId: string,
  checkpointId: string,
  options?: { dryRun?: boolean; files?: string[] },
  clientId = DEFAULT_CLIENT_ID
): CommandEnvelope<"applyFileRewind"> {
  const payload: { checkpointId: string; dryRun?: boolean; files?: string[] } = {
    checkpointId,
  };
  if (options?.dryRun !== undefined) payload.dryRun = Boolean(options.dryRun);
  if (Array.isArray(options?.files)) payload.files = options.files;
  return createCommandEnvelope({
    clientId,
    sessionId,
    type: COMMAND_TYPES.APPLY_FILE_REWIND,
    payload,
  });
}

export function buildResolveInteractionCommand(
  sessionId: string,
  input: {
    interactionId: string;
    kind: InteractionKind;
    allow?: boolean;
    always?: boolean;
    answer?: string;
    answers?: string[];
    cancelled?: boolean;
  },
  clientId = DEFAULT_CLIENT_ID
): CommandEnvelope<"resolveInteraction"> {
  return createCommandEnvelope({
    clientId,
    sessionId,
    type: COMMAND_TYPES.RESOLVE_INTERACTION,
    payload: { ...input },
  });
}

export interface ImageAttachmentPayload {
  type: "image";
  name?: string;
  mime: string;
  data: string;
}

const ALLOWED_IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
const BASE64_PATTERN = /^[A-Za-z0-9+/=]+$/;

export function isAllowedImageMime(mime: string): boolean {
  return ALLOWED_IMAGE_MIMES.has(String(mime || "").trim().toLowerCase());
}

export function isValidImageBase64(data: string): boolean {
  const clean = String(data || "").replace(/\s+/g, "");
  return clean.length > 0 && BASE64_PATTERN.test(clean);
}

/**
 * Parse a `data:image/<mime>;base64,<payload>` URL into a validated multimodal image attachment.
 * Rejects SVG/HTML and invalid base64 payloads.
 */
export function parseDataUrlImage(dataUrl: string, name?: string): ImageAttachmentPayload | null {
  if (typeof dataUrl !== "string") return null;
  const match = dataUrl.trim().match(/^data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)$/i);
  if (!match) return null;
  const mime = match[1].toLowerCase();
  if (!ALLOWED_IMAGE_MIMES.has(mime)) return null;
  const data = match[2].replace(/\s+/g, "");
  if (!data || !BASE64_PATTERN.test(data)) return null;
  return {
    type: "image",
    mime,
    data,
    ...(name && name.trim() ? { name: name.trim().slice(0, 120) } : {}),
  };
}

/**
 * Returns true when a provider base URL targets a local loopback service (e.g. Ollama / LM Studio)
 * where API keys are optional.
 */
export function isLoopbackProviderUrl(url: string): boolean {
  try {
    const parsed = new URL(String(url || "").trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    const host = parsed.hostname.toLowerCase();
    return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]";
  } catch {
    return false;
  }
}

/**
 * Render a conversation snapshot's items into a portable Markdown transcript.
 */
export function formatSessionAsMarkdown(
  title: string,
  items: Array<Record<string, unknown>>
): string {
  const lines: string[] = [`# ${String(title || "OpenZCode 会话").trim()}`, ""];
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    const kind = String(item.kind || "");
    if (kind === "user") {
      const text = typeof item.text === "string" ? item.text.trim() : "";
      const parts = Array.isArray(item.parts) ? (item.parts as Array<Record<string, unknown>>) : [];
      const imgCount = parts.filter((p) => p?.type === "image").length;
      lines.push("## 用户", "");
      if (text) lines.push(text);
      if (imgCount > 0) lines.push(`${text ? "\n" : ""}_[附加 ${imgCount} 张图片]_`);
      lines.push("");
    } else if (kind === "assistant") {
      const parts = Array.isArray(item.parts) ? (item.parts as Array<Record<string, unknown>>) : [];
      let body = "";
      if (parts.length > 0) {
        body = parts
          .filter((p) => p?.type === "text" && typeof p.text === "string")
          .map((p) => String(p.text).trim())
          .filter(Boolean)
          .join("\n\n");
      } else if (typeof item.text === "string") {
        body = item.text.trim();
      }
      if (body) {
        lines.push("## 助手", "", body, "");
      }
    } else if (kind === "reasoning") {
      const text = typeof item.text === "string" ? item.text.trim() : "";
      if (text) {
        lines.push("<details><summary>思考过程</summary>", "", text, "", "</details>", "");
      }
    } else if (kind === "tool_call") {
      const name = String(item.name || "tool");
      const status = String(item.status || "completed");
      lines.push(`> 工具 \`${name}\` (${status})`, "");
    }
  }
  return lines.join("\n").trimEnd() + "\n";
}

export function buildSendTextCommand(
  sessionId: string,
  input: {
    text: string;
    mode?: LegacyMode;
    effort?: Effort;
    attachments?: ImageAttachmentPayload[];
  },
  clientId = DEFAULT_CLIENT_ID
): CommandEnvelope<"sendText"> {
  const payload: {
    text: string;
    mode?: Mode;
    effort?: Effort;
    attachments?: ImageAttachmentPayload[];
  } = { text: input.text };
  if (input.mode) payload.mode = normalizeClientMode(input.mode);
  if (input.effort) payload.effort = normalizeClientEffort(input.effort);
  if (Array.isArray(input.attachments) && input.attachments.length > 0) {
    payload.attachments = input.attachments;
  }
  return createCommandEnvelope({
    clientId,
    sessionId,
    type: COMMAND_TYPES.SEND_TEXT,
    payload,
  });
}

/**
 * Compute next workspace selection state when switching workspaces.
 */
export function resolveWorkspaceSwitch(currentPath: string, nextPath: string): {
  changed: boolean;
  workspace: string;
  key: string;
} {
  const normalizedNext = normalizeWorkspacePath(nextPath);
  const currentKey = workspaceKey(currentPath);
  const nextKey = workspaceKey(normalizedNext);
  return {
    changed: Boolean(nextKey) && nextKey !== currentKey,
    workspace: normalizedNext,
    key: nextKey,
  };
}
