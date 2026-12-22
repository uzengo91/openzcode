// Strict LF newline-delimited JSON-RPC 2.0 over any duplex stream.
// Uses @openzcode/shared NDJSON framing (no line.trim() corruption, CRLF-safe,
// resilient to malformed lines). Supports multicast notification listeners via
// on(method, fn) -> unsubscribe, while preserving single-handler request RPC.
"use strict";

const { encodeNdjsonFrame, createNdjsonDecoder } = require("../shared-ref");

function createRpc({ input, output, onEnd, onError }) {
  const listeners = new Map(); // method -> Array<fn> (last wins for requests; all fire for notifications)
  const pending = new Map();   // outgoing request id -> { resolve, reject, timer }
  let nextId = 1;
  let closed = false;
  let endFired = false;

  function safeOnError(err, rawLine) {
    if (typeof onError === "function") {
      try { onError(err, rawLine); } catch {}
    }
  }

  function write(obj) {
    if (closed) return;
    try {
      const frame = encodeNdjsonFrame(obj);
      output.write(frame);
    } catch (e) {
      safeOnError(e);
    }
  }

  function handleOne(msg) {
    if (!msg || typeof msg !== "object") return;
    const isRequest = typeof msg.method === "string" && msg.id !== undefined && msg.id !== null;
    const isResponse = msg.method === undefined && (msg.result !== undefined || msg.error !== undefined);

    if (isResponse) {
      const p = pending.get(msg.id);
      if (!p) return;
      pending.delete(msg.id);
      if (p.timer) clearTimeout(p.timer);
      if (msg.error) {
        p.reject(Object.assign(new Error(msg.error.message || "RPC error"), {
          code: msg.error.code,
          data: msg.error.data,
        }));
      } else {
        p.resolve(msg.result);
      }
      return;
    }

    if (isRequest) {
      const list = listeners.get(msg.method);
      const handler = list && list.length ? list[list.length - 1] : null;
      if (!handler) {
        write({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: `Method not found: ${msg.method}` } });
        return;
      }
      Promise.resolve()
        .then(() => handler(msg.params ?? {}))
        .then(
          (result) => {
            // Preserve explicit null (e.g. commands/expand returning null); only default undefined -> {}.
            const payload = result === undefined ? {} : result;
            write({ jsonrpc: "2.0", id: msg.id, result: payload });
          },
          (err) => {
            const code = err && typeof err.code === "number" ? err.code : -32000;
            const message = err && err.message ? err.message : String(err);
            write({ jsonrpc: "2.0", id: msg.id, error: { code, message } });
          }
        );
      return;
    }

    // Incoming notification: multicast to all listeners registered for this method.
    if (typeof msg.method === "string") {
      const list = listeners.get(msg.method);
      if (list && list.length) {
        const snapshot = list.slice();
        const params = msg.params ?? {};
        for (const fn of snapshot) {
          Promise.resolve().then(() => fn(params)).catch((err) => safeOnError(err));
        }
      }
    }
  }

  const decoder = createNdjsonDecoder(
    (msg) => {
      if (Array.isArray(msg)) {
        for (const item of msg) handleOne(item);
        return;
      }
      handleOne(msg);
    },
    (err, rawLine) => {
      safeOnError(err, rawLine);
    }
  );

  function finish() {
    if (endFired) return;
    endFired = true;
    closed = true;
    detach();
    for (const [, p] of pending) {
      if (p.timer) clearTimeout(p.timer);
      p.reject(new Error("RPC connection closed"));
    }
    pending.clear();
    if (typeof onEnd === "function") onEnd();
  }

  const onData = (chunk) => {
    if (closed) return;
    try {
      decoder.push(chunk);
    } catch (err) {
      safeOnError(err);
    }
  };
  const onInputEnd = () => {
    try { decoder.end(); } catch (err) { safeOnError(err); }
    finish();
  };
  const onInputClose = () => finish();
  const onInputError = (err) => safeOnError(err);

  function detach() {
    if (!input) return;
    try { input.off ? input.off("data", onData) : input.removeListener("data", onData); } catch {}
    try { input.off ? input.off("end", onInputEnd) : input.removeListener("end", onInputEnd); } catch {}
    try { input.off ? input.off("close", onInputClose) : input.removeListener("close", onInputClose); } catch {}
    try { input.off ? input.off("error", onInputError) : input.removeListener("error", onInputError); } catch {}
  }

  if (input) {
    input.on("data", onData);
    input.on("end", onInputEnd);
    input.on("close", onInputClose);
    input.on("error", onInputError);
  }

  function off(method, handler) {
    const list = listeners.get(method);
    if (!list) return false;
    const idx = list.indexOf(handler);
    if (idx < 0) return false;
    list.splice(idx, 1);
    if (list.length === 0) listeners.delete(method);
    return true;
  }

  function on(method, handler) {
    if (typeof handler !== "function") {
      throw new TypeError("rpc.on handler must be a function");
    }
    let list = listeners.get(method);
    if (!list) {
      list = [];
      listeners.set(method, list);
    }
    list.push(handler);
    return () => off(method, handler);
  }

  return {
    on,
    off,
    notify(method, params) {
      write({ jsonrpc: "2.0", method, params: params ?? {} });
    },
    request(method, params, { timeoutMs = 60000 } = {}) {
      if (closed) {
        return Promise.reject(new Error("RPC connection closed"));
      }
      const rid = nextId++;
      return new Promise((resolve, reject) => {
        const timer = timeoutMs
          ? setTimeout(() => {
              pending.delete(rid);
              reject(new Error(`RPC timeout: ${method}`));
            }, timeoutMs)
          : null;
        if (timer && typeof timer.unref === "function") timer.unref();
        pending.set(rid, { resolve, reject, timer });
        write({ jsonrpc: "2.0", id: rid, method, params: params ?? {} });
      });
    },
    close() {
      finish();
    },
    isClosed() {
      return closed;
    },
  };
}

module.exports = { createRpc };
