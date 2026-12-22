"use strict";

const { encodeNdjsonFrame, createNdjsonDecoder } = require("./shared-ref");

const DEFAULT_TIMEOUT_MS = 30_000;

function toError(err, fallbackMessage) {
  if (err instanceof Error) return err;
  if (err && typeof err === "object") {
    const out = new Error(typeof err.message === "string" ? err.message : fallbackMessage);
    if (err.code !== undefined) out.code = err.code;
    if (err.data !== undefined) out.data = err.data;
    return out;
  }
  return new Error(typeof err === "string" ? err : fallbackMessage);
}

/**
 * Strict LF NDJSON JSON-RPC 2.0 client built on @openzcode/shared framing.
 * Supports multicast notification listeners, request timeouts, AbortSignal,
 * and clean rejection of all pending requests on stream close or `close()`.
 */
class RpcClient {
  constructor({ input, output, onError, defaultTimeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
    if (!input || typeof input.on !== "function") {
      throw new TypeError("RpcClient requires a readable input stream");
    }
    if (!output || typeof output.write !== "function") {
      throw new TypeError("RpcClient requires a writable output stream");
    }

    this._input = input;
    this._output = output;
    this._onError = typeof onError === "function" ? onError : null;
    this._defaultTimeoutMs = defaultTimeoutMs;
    this._nextId = 1;
    this._closed = false;
    this._pending = new Map();
    this._listeners = new Map();
    this._anyListeners = new Set();

    this._decoder = createNdjsonDecoder(
      (msg) => this._handleMessage(msg),
      (err, rawLine) => this._emitError(err, { stage: "decode", rawLine })
    );

    this._onData = (chunk) => {
      if (this._closed) return;
      try {
        this._decoder.push(chunk);
      } catch (err) {
        this._emitError(err, { stage: "decoder_push" });
      }
    };

    this._onEnd = () => {
      if (this._closed) return;
      try {
        this._decoder.end();
      } catch (err) {
        this._emitError(err, { stage: "decoder_end" });
      }
      this.close(new Error("RPC input stream ended"));
    };

    this._onInputClose = () => {
      if (this._closed) return;
      this.close(new Error("RPC input stream closed"));
    };

    this._onInputError = (err) => {
      this._emitError(err, { stage: "input_stream" });
      if (!this._closed) {
        this.close(toError(err, "RPC input stream error"));
      }
    };

    this._onOutputError = (err) => {
      this._emitError(err, { stage: "output_stream" });
    };

    this._input.on("data", this._onData);
    this._input.on("end", this._onEnd);
    this._input.on("close", this._onInputClose);
    this._input.on("error", this._onInputError);
    if (typeof this._output.on === "function") {
      this._output.on("error", this._onOutputError);
    }
  }

  get isClosed() {
    return this._closed;
  }

  get pendingCount() {
    return this._pending.size;
  }

  _emitError(err, meta) {
    if (this._onError) {
      try {
        this._onError(err, meta);
      } catch {
        // Never allow user error handler exceptions to break stream processing.
      }
    }
  }

  _detachStreamListeners() {
    const off = (stream, event, handler) => {
      if (!stream || !handler) return;
      if (typeof stream.off === "function") stream.off(event, handler);
      else if (typeof stream.removeListener === "function") stream.removeListener(event, handler);
    };
    off(this._input, "data", this._onData);
    off(this._input, "end", this._onEnd);
    off(this._input, "close", this._onInputClose);
    off(this._input, "error", this._onInputError);
    off(this._output, "error", this._onOutputError);
  }

  _handleMessage(msg) {
    if (!msg || typeof msg !== "object" || Array.isArray(msg)) {
      return;
    }

    const hasId = Object.prototype.hasOwnProperty.call(msg, "id") && msg.id !== null && msg.id !== undefined;
    const isNotification = typeof msg.method === "string" && !hasId;
    if (isNotification) {
      this._dispatchNotification(msg.method, msg.params);
      return;
    }

    if (hasId && !("method" in msg)) {
      const entry = this._pending.get(msg.id);
      if (!entry) return;
      this._pending.delete(msg.id);
      entry.cleanup();
      if (msg.error !== undefined && msg.error !== null) {
        entry.reject(toError(msg.error, "RPC error"));
      } else {
        entry.resolve(msg.result);
      }
    }
  }

  _dispatchNotification(method, params) {
    const specific = this._listeners.get(method);
    if (specific && specific.size > 0) {
      for (const listener of Array.from(specific)) {
        try {
          listener(params);
        } catch (err) {
          this._emitError(err, { stage: "notification_listener", method });
        }
      }
    }
    if (this._anyListeners.size > 0) {
      for (const listener of Array.from(this._anyListeners)) {
        try {
          listener(method, params);
        } catch (err) {
          this._emitError(err, { stage: "any_notification_listener", method });
        }
      }
    }
  }

  /**
   * Register a multicast listener for a specific notification method.
   * Returns an unsubscribe function.
   */
  on(method, listener) {
    if (typeof method !== "string" || !method) {
      throw new TypeError("RpcClient.on requires a non-empty method string");
    }
    if (typeof listener !== "function") {
      throw new TypeError("RpcClient.on requires a listener function");
    }
    let set = this._listeners.get(method);
    if (!set) {
      set = new Set();
      this._listeners.set(method, set);
    }
    set.add(listener);
    return () => this.off(method, listener);
  }

  off(method, listener) {
    const set = this._listeners.get(method);
    if (!set) return;
    set.delete(listener);
    if (set.size === 0) {
      this._listeners.delete(method);
    }
  }

  /**
   * Register a multicast listener receiving every `(method, params)` notification.
   * Returns an unsubscribe function.
   */
  onAny(listener) {
    if (typeof listener !== "function") {
      throw new TypeError("RpcClient.onAny requires a listener function");
    }
    this._anyListeners.add(listener);
    return () => {
      this._anyListeners.delete(listener);
    };
  }

  /**
   * Send a fire-and-forget JSON-RPC notification.
   */
  notify(method, params = {}) {
    if (this._closed) {
      throw new Error("RPC client is closed");
    }
    const frame = encodeNdjsonFrame({ jsonrpc: "2.0", method, params });
    this._output.write(frame);
  }

  /**
   * Send a JSON-RPC request and await its response.
   */
  request(method, params = {}, opts = {}) {
    if (this._closed) {
      return Promise.reject(new Error("RPC client is closed"));
    }
    if (typeof method !== "string" || !method) {
      return Promise.reject(new TypeError("RPC request method must be a non-empty string"));
    }
    const signal = opts && opts.signal ? opts.signal : null;
    if (signal && signal.aborted) {
      const reason = signal.reason instanceof Error ? signal.reason : new Error(`RPC request aborted: ${method}`);
      return Promise.reject(reason);
    }

    const id = this._nextId++;
    const timeoutMs =
      opts && opts.timeoutMs !== undefined ? opts.timeoutMs : this._defaultTimeoutMs;

    let frame;
    try {
      frame = encodeNdjsonFrame({ jsonrpc: "2.0", id, method, params });
    } catch (err) {
      return Promise.reject(err);
    }

    return new Promise((resolve, reject) => {
      let timer = null;
      let onAbort = null;

      const cleanup = () => {
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        if (signal && onAbort) {
          signal.removeEventListener("abort", onAbort);
          onAbort = null;
        }
      };

      const fail = (err) => {
        if (!this._pending.has(id)) return;
        this._pending.delete(id);
        cleanup();
        reject(err);
      };

      this._pending.set(id, { resolve, reject, cleanup });

      if (typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0) {
        timer = setTimeout(() => {
          const err = new Error(`RPC request timed out after ${timeoutMs}ms: ${method}`);
          err.code = "RPC_TIMEOUT";
          fail(err);
        }, timeoutMs);
      }

      if (signal) {
        onAbort = () => {
          const err =
            signal.reason instanceof Error
              ? signal.reason
              : Object.assign(new Error(`RPC request aborted: ${method}`), { code: "ABORT_ERR" });
          fail(err);
        };
        signal.addEventListener("abort", onAbort, { once: true });
      }

      try {
        this._output.write(frame, (writeErr) => {
          if (writeErr) {
            fail(toError(writeErr, `RPC write failed: ${method}`));
          }
        });
      } catch (writeErr) {
        fail(toError(writeErr, `RPC write failed: ${method}`));
      }
    });
  }

  /**
   * Close the RPC client, detach stream listeners, clear timers, and reject all pending requests.
   */
  close(reason) {
    if (this._closed) return;
    this._closed = true;
    this._detachStreamListeners();

    const err = reason
      ? toError(reason, "RPC client closed")
      : new Error("RPC client closed");

    const pendingEntries = Array.from(this._pending.values());
    this._pending.clear();
    for (const entry of pendingEntries) {
      entry.cleanup();
      entry.reject(err);
    }
  }
}

function createRpcClient(options) {
  return new RpcClient(options);
}

module.exports = {
  RpcClient,
  createRpcClient,
  DEFAULT_TIMEOUT_MS,
};
