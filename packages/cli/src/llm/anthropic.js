// Anthropic Messages-compatible client (SSE streaming + tool_use), mirroring
// the protocol ZCode uses for its coding-plan endpoints.
"use strict";

const { parseError } = require("./openai");
const { normalizeEffort } = require("../shared-ref");

const THINKING_BUDGET_BY_EFFORT = {
  low: 2048,
  medium: 8192,
  high: 16384,
};

function toAnthropicMessages(messages, { imageWindow = 3, cacheControl = false } = {}) {
  const lastImgIdx = (() => {
    for (let i = messages.length - 1; i >= 0; i--) {
      if ((messages[i].parts || []).some((p) => p.type === "image") || (messages[i].parts || []).some((p) => (p.images || []).length)) return i;
    }
    return -1;
  })();
  const keepFrom = lastImgIdx === -1 ? messages.length : Math.max(0, messages.length - imageWindow);
  const out = [];
  const pushUser = (blocks) => {
    const last = out[out.length - 1];
    if (last && last.role === "user") last.content.push(...blocks);
    else out.push({ role: "user", content: blocks });
  };
  messages.forEach((m, i) => {
    const keep = i >= keepFrom;
    if (m.role === "user") {
      const blocks = [];
      for (const p of m.parts || []) {
        if (p.type === "text" && p.text) blocks.push({ type: "text", text: p.text });
        else if (p.type === "image" && keep) blocks.push({ type: "image", source: { type: "base64", media_type: p.mime || "image/png", data: p.data } });
      }
      if (blocks.length) pushUser(blocks);
    } else if (m.role === "assistant") {
      const content = [];
      for (const p of m.parts || []) {
        if (p.type === "thinking" && (p.thinking || p.text) && typeof p.signature === "string" && p.signature.length > 0) {
          content.push({ type: "thinking", thinking: p.thinking ?? p.text, signature: p.signature });
        } else if (p.type === "redacted_thinking" && typeof p.data === "string" && p.data.length > 0) {
          content.push({ type: "redacted_thinking", data: p.data });
        } else if (p.type === "text" && p.text) {
          content.push({ type: "text", text: p.text });
        } else if (p.type === "tool_use") {
          content.push({ type: "tool_use", id: p.id, name: p.name, input: p.input ?? {} });
        }
      }
      if (content.length) out.push({ role: "assistant", content });
    } else if (m.role === "tool") {
      const blocks = [];
      for (const p of m.parts || []) {
        if (p.type === "tool_result") {
          const inner = [];
          const txt = typeof p.content === "string" ? p.content : JSON.stringify(p.content);
          if (txt) inner.push({ type: "text", text: txt });
          for (const img of p.images || []) {
            inner.push(keep
              ? { type: "image", source: { type: "base64", media_type: img.mime || "image/png", data: img.data } }
              : { type: "text", text: "[截图已省略]" });
          }
          blocks.push({ type: "tool_result", tool_use_id: p.tool_use_id, content: inner, is_error: !!p.is_error });
        }
      }
      for (const p of m.parts || []) {
        if (p.type === "image") {
          blocks.push(keep
            ? { type: "image", source: { type: "base64", media_type: p.mime || "image/png", data: p.data } }
            : { type: "text", text: "[截图已省略]" });
        }
      }
      if (blocks.length) pushUser(blocks);
    }
  });

  if (cacheControl && out.length > 0) {
    for (let i = out.length - 1; i >= 0; i--) {
      if (out[i].role === "user" && out[i].content.length > 0) {
        const lastBlock = out[i].content[out[i].content.length - 1];
        if (lastBlock && typeof lastBlock === "object") {
          lastBlock.cache_control = { type: "ephemeral" };
        }
        break;
      }
    }
  }
  return out;
}

function messagesUrl(baseUrl) {
  const base = baseUrl.replace(/\/+$/, "");
  return base.endsWith("/v1") ? `${base}/messages` : `${base}/v1/messages`;
}

function resolveThinkingConfig({ effort, thinking, baseMaxTokens = 8192 }) {
  let thinkingBody = null;
  let maxTokens = baseMaxTokens;

  if (thinking && typeof thinking === "object") {
    if (thinking.type === "disabled") return { thinkingBody: null, maxTokens };
    const rawBudget = Number(thinking.budget_tokens ?? thinking.budgetTokens ?? 0);
    if (Number.isFinite(rawBudget) && rawBudget > 0) {
      const budget = Math.floor(rawBudget);
      thinkingBody = { type: "enabled", budget_tokens: budget };
    }
  } else if (thinking === true) {
    const eff = normalizeEffort(effort) || "high";
    const budget = THINKING_BUDGET_BY_EFFORT[eff] || THINKING_BUDGET_BY_EFFORT.high;
    thinkingBody = { type: "enabled", budget_tokens: budget };
  }

  if (thinkingBody && maxTokens <= thinkingBody.budget_tokens) {
    maxTokens = thinkingBody.budget_tokens + 4096;
  }
  return { thinkingBody, maxTokens };
}

async function streamAnthropic({ provider, system, messages, tools, signal, onDelta, openConnection, effort, thinking, cacheControl }) {
  const enableCache = cacheControl !== false;
  const { thinkingBody, maxTokens } = resolveThinkingConfig({
    effort,
    thinking,
    baseMaxTokens: 8192,
  });

  const body = {
    model: provider.model,
    max_tokens: maxTokens,
    stream: true,
    messages: toAnthropicMessages(messages, { cacheControl: enableCache }),
  };

  if (thinkingBody) {
    body.thinking = thinkingBody;
  }

  if (system) {
    if (Array.isArray(system)) {
      body.system = system;
    } else if (enableCache) {
      body.system = [{ type: "text", text: String(system), cache_control: { type: "ephemeral" } }];
    } else {
      body.system = String(system);
    }
  }

  if (tools && tools.length) {
    body.tools = tools.map((t, idx) => {
      const def = {
        name: t.name,
        description: t.description,
        input_schema: t.parameters,
      };
      if (enableCache && idx === tools.length - 1) {
        def.cache_control = { type: "ephemeral" };
      }
      return def;
    });
  }

  const headers = {
    "content-type": "application/json",
    "anthropic-version": "2023-06-01",
  };
  if (provider.apiKey) {
    headers["x-api-key"] = provider.apiKey;
    headers.authorization = `Bearer ${provider.apiKey}`;
  }

  const send = () => fetch(messagesUrl(provider.baseUrl), {
    method: "POST", headers, body: JSON.stringify(body), signal,
  });
  const res = openConnection ? await openConnection(send, signal) : await send();
  if (!res.ok) throw new Error(await parseError(res));

  const textChunks = [];
  const reasoningChunks = [];
  const blocks = new Map(); // index -> {type, id, name, json, thinking, signature, data}
  const usage = {
    promptTokens: 0,
    completionTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    totalTokens: 0,
  };
  let stopReason = null;

  let buf = "";

  function processLine(rawLine) {
    const line = rawLine.replace(/\r$/, "");
    if (!line.startsWith("data:")) return;
    const dataStr = line.slice(5).trim();
    if (!dataStr || dataStr === "[DONE]") return;
    let ev;
    try { ev = JSON.parse(dataStr); } catch { return; }

    if (ev.type === "message_start" && ev.message?.usage) {
      const u = ev.message.usage;
      usage.promptTokens = u.input_tokens ?? 0;
      usage.cacheReadTokens = u.cache_read_input_tokens ?? 0;
      usage.cacheWriteTokens = u.cache_creation_input_tokens ?? 0;
    } else if (ev.type === "content_block_start") {
      const cb = ev.content_block || {};
      blocks.set(ev.index, {
        type: cb.type,
        id: cb.id,
        name: cb.name,
        json: "",
        thinking: cb.thinking || "",
        signature: cb.signature || "",
        data: cb.data || "",
      });
    } else if (ev.type === "content_block_delta") {
      const b = blocks.get(ev.index);
      const d = ev.delta || {};
      if (d.type === "text_delta" && d.text) {
        textChunks.push(d.text);
        onDelta && onDelta({ type: "text", text: d.text });
      } else if (d.type === "input_json_delta" && b) {
        b.json += d.partial_json || "";
      } else if (d.type === "thinking_delta" && d.thinking) {
        if (b) b.thinking += d.thinking;
        reasoningChunks.push(d.thinking);
        onDelta && onDelta({ type: "reasoning", text: d.thinking });
      } else if (d.type === "signature_delta" && b) {
        b.signature += d.signature || "";
      }
    } else if (ev.type === "message_delta") {
      if (ev.delta?.stop_reason) stopReason = ev.delta.stop_reason;
      if (ev.usage?.output_tokens != null) usage.completionTokens = ev.usage.output_tokens;
      if (ev.usage?.cache_read_input_tokens != null) usage.cacheReadTokens = ev.usage.cache_read_input_tokens;
      if (ev.usage?.cache_creation_input_tokens != null) usage.cacheWriteTokens = ev.usage.cache_creation_input_tokens;
    }
  }

  function processLines(flush) {
    let idx;
    while ((idx = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, idx);
      buf = buf.slice(idx + 1);
      processLine(line);
    }
    if (flush && buf.length > 0) {
      const tail = buf;
      buf = "";
      processLine(tail);
    }
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  const idleMs = Number(process.env.OPENZCODE_STREAM_IDLE_TIMEOUT_MS) || 90000;

  for (;;) {
    const idle = setTimeout(() => reader.cancel(new Error(`流空闲超时 (${idleMs}ms 无数据)`)), idleMs);
    let value, done;
    try {
      ({ done, value } = await reader.read());
    } catch (e) {
      clearTimeout(idle);
      // Recover partial stream if we received text, reasoning, or tool blocks.
      if (textChunks.length || reasoningChunks.length || blocks.size) break;
      throw new Error(`模型流中断: ${e.message || e}`);
    }
    clearTimeout(idle);
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    processLines(false);
  }
  buf += decoder.decode();
  processLines(true);

  const sortedBlocks = [...blocks.entries()].sort((a, b) => a[0] - b[0]);

  const toolCalls = sortedBlocks
    .filter(([, b]) => b.type === "tool_use")
    .map(([i, b]) => {
      let input = {};
      try { input = b.json ? JSON.parse(b.json) : {}; } catch { input = { _raw: b.json }; }
      return { id: b.id || `toolu_${i}`, name: b.name, input };
    });

  const thinkingBlocks = sortedBlocks
    .filter(([, b]) => (b.type === "thinking" && b.thinking && b.signature) || (b.type === "redacted_thinking" && b.data))
    .map(([, b]) => (
      b.type === "redacted_thinking"
        ? { type: "redacted_thinking", data: b.data }
        : { type: "thinking", thinking: b.thinking, signature: b.signature }
    ));

  usage.totalTokens = usage.promptTokens + usage.completionTokens;

  return {
    text: textChunks.join(""),
    reasoning: reasoningChunks.join(""),
    thinkingBlocks,
    toolCalls,
    finishReason: stopReason,
    usage,
  };
}

async function testAnthropic(provider, signal) {
  // Minimal real request: 1-token completion proves endpoint+key+model work.
  const res = await fetch(messagesUrl(provider.baseUrl), {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "anthropic-version": "2023-06-01",
      "x-api-key": provider.apiKey || "",
      authorization: `Bearer ${provider.apiKey || ""}`,
    },
    body: JSON.stringify({ model: provider.model, max_tokens: 8, messages: [{ role: "user", content: "ping" }] }),
    signal,
  });
  if (!res.ok) throw new Error(await parseError(res));
  return { ok: true, models: [] };
}

module.exports = { streamAnthropic, testAnthropic, toAnthropicMessages, messagesUrl, resolveThinkingConfig };
