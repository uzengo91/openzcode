// Protocol dispatcher + connection test.
"use strict";

const { streamOpenAI, testOpenAI } = require("./openai");
const { streamAnthropic, testAnthropic } = require("./anthropic");

function abortableSleep(ms, signal) {
  if (!signal) return new Promise((r) => setTimeout(r, ms));
  if (signal.aborted) return Promise.reject(signal.reason || Object.assign(new Error("已停止"), { name: "AbortError" }));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason || Object.assign(new Error("已停止"), { name: "AbortError" }));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/** retry helper for connection-stage failures (429/5xx): exp backoff, max 3 retries */
async function openConnectionWithRetry(send, signal, { maxRetries = 3 } = {}) {
  let attempt = 0;
  for (;;) {
    let res;
    try {
      res = await send();
    } catch (e) {
      if (signal?.aborted) throw e;
      if (attempt < maxRetries && (e?.cause || e?.message) && /fetch failed|ECONNRESET|EAI_AGAIN|ENOTFOUND|aborted|timeout/i.test(`${e.message} ${e.cause?.code || ""}`)) {
        attempt++;
        await abortableSleep(1500 * attempt + Math.random() * 800, signal);
        continue;
      }
      throw e;
    }
    if (res.ok) return res;
    if ((res.status === 429 || res.status >= 500) && attempt < maxRetries) {
      attempt++;
      await res.text().catch(() => "");
      await abortableSleep(Math.min(2000 * attempt + Math.random() * 1000, 15000), signal);
      continue;
    }
    return res; // let caller produce the error with body
  }
}

async function chatStream({ provider, system, messages, tools, signal, onDelta, effort, thinking, cacheControl }) {
  if (!provider) throw new Error("未配置模型 provider — 请先在设置中添加并启用一个模型服务");
  if (provider.protocol === "anthropic") {
    return streamAnthropic({
      provider, system, messages, tools, signal, onDelta,
      effort, thinking, cacheControl,
      openConnection: openConnectionWithRetry,
    });
  }
  return streamOpenAI({
    provider, system, messages, tools, signal, onDelta,
    effort, thinking, cacheControl,
    openConnection: openConnectionWithRetry,
  });
}

async function testProvider(provider, { timeoutMs = 30000 } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(new Error("连接测试超时")), timeoutMs);
  try {
    const fn = provider.protocol === "anthropic" ? testAnthropic : testOpenAI;
    return await fn(provider, ctrl.signal);
  } finally {
    clearTimeout(timer);
  }
}

module.exports = { chatStream, testProvider };
