"use strict";

const crypto = require("node:crypto");

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0C50A511";
const DEFAULT_MAX_PAYLOAD_BYTES = 8 * 1024 * 1024; // 8 MiB
const CLOSE_HANDSHAKE_TIMEOUT_MS = 1_500;

const OPCODES = Object.freeze({
  CONTINUATION: 0x0,
  TEXT: 0x1,
  BINARY: 0x2,
  CLOSE: 0x8,
  PING: 0x9,
  PONG: 0xa,
});

function computeAcceptKey(secWebSocketKey) {
  return crypto
    .createHash("sha1")
    .update(String(secWebSocketKey).trim() + WS_GUID, "utf8")
    .digest("base64");
}

function isValidCloseCode(code) {
  if (typeof code !== "number" || !Number.isInteger(code)) return false;
  if (code >= 1000 && code <= 1014 && code !== 1004 && code !== 1005 && code !== 1006) {
    return true;
  }
  return code >= 3000 && code <= 4999;
}

function encodeFrame(opcode, payload) {
  const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(payload || "", "utf8");
  const len = buf.length;
  let header;

  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = len;
  } else if (len <= 0xffff) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }

  return len === 0 ? header : Buffer.concat([header, buf]);
}

function encodeClosePayload(code, reason) {
  const reasonBuf = reason ? Buffer.from(String(reason), "utf8").subarray(0, 123) : Buffer.alloc(0);
  if (code === undefined || code === null) {
    return Buffer.alloc(0);
  }
  const safeCode = isValidCloseCode(code) ? code : 1000;
  const payload = Buffer.allocUnsafe(2 + reasonBuf.length);
  payload.writeUInt16BE(safeCode, 0);
  if (reasonBuf.length > 0) reasonBuf.copy(payload, 2);
  return payload;
}

function sendHttpUpgradeError(socket, statusCode, statusText, bodyObj) {
  if (!socket || socket.destroyed) return;
  const body = bodyObj !== undefined ? JSON.stringify(bodyObj) : `${statusCode} ${statusText}\n`;
  const contentType = bodyObj !== undefined ? "application/json; charset=utf-8" : "text/plain; charset=utf-8";
  const bodyBuf = Buffer.from(body, "utf8");
  const response = [
    `HTTP/1.1 ${statusCode} ${statusText}`,
    `Content-Type: ${contentType}`,
    `Content-Length: ${bodyBuf.length}`,
    "Connection: close",
    "",
    "",
  ].join("\r\n");
  try {
    socket.write(response);
    socket.write(bodyBuf);
    socket.end();
  } catch {
    try {
      socket.destroy();
    } catch {}
  }
}

/**
 * Zero-dependency RFC 6455 WebSocket server connection.
 * Supports text, binary, fragmented continuation frames, 7/16/64-bit lengths,
 * strict client masking enforcement, maxPayloadBytes OOM protection, ping/pong,
 * strict UTF-8 decoding, and graceful close handshakes.
 */
class WebSocketConnection {
  constructor(socket, { maxPayloadBytes = DEFAULT_MAX_PAYLOAD_BYTES, initialBuffer } = {}) {
    this.socket = socket;
    this.maxPayloadBytes =
      typeof maxPayloadBytes === "number" && Number.isFinite(maxPayloadBytes) && maxPayloadBytes > 0
        ? Math.floor(maxPayloadBytes)
        : DEFAULT_MAX_PAYLOAD_BYTES;

    this._chunks = [];
    this._bufferedBytes = 0;
    this._fragOpcode = null;
    this._fragChunks = [];
    this._fragBytes = 0;

    this._utf8Decoder = new TextDecoder("utf-8", { fatal: true });
    this._messageListeners = new Set();
    this._closeListeners = new Set();
    this._errorListeners = new Set();
    this._pingListeners = new Set();

    this._closeSent = false;
    this._closeReceived = false;
    this._closed = false;
    this._closeTimer = null;
    this._closeInfo = { code: 1006, reason: "" };

    socket.on("data", (chunk) => this._onData(chunk));
    socket.on("error", (err) => this._onSocketError(err));
    socket.on("close", () => this._finalizeClose());
    socket.on("end", () => {
      if (!this._closed) {
        try {
          if (!socket.destroyed) socket.end();
        } catch {}
        this._finalizeClose();
      }
    });

    if (initialBuffer && initialBuffer.length > 0) {
      this._onData(initialBuffer);
    }
  }

  get isOpen() {
    return !this._closed && !this._closeSent && !this.socket.destroyed && this.socket.writable;
  }

  onMessage(cb) {
    if (typeof cb !== "function") throw new TypeError("onMessage requires a function");
    this._messageListeners.add(cb);
    return () => this._messageListeners.delete(cb);
  }

  onClose(cb) {
    if (typeof cb !== "function") throw new TypeError("onClose requires a function");
    this._closeListeners.add(cb);
    return () => this._closeListeners.delete(cb);
  }

  onError(cb) {
    if (typeof cb !== "function") throw new TypeError("onError requires a function");
    this._errorListeners.add(cb);
    return () => this._errorListeners.delete(cb);
  }

  onPing(cb) {
    if (typeof cb !== "function") throw new TypeError("onPing requires a function");
    this._pingListeners.add(cb);
    return () => this._pingListeners.delete(cb);
  }

  _emitMessage(message, isBinary) {
    for (const listener of Array.from(this._messageListeners)) {
      try {
        listener(message, { isBinary });
      } catch (err) {
        this._emitError(err);
      }
    }
  }

  _emitError(err) {
    for (const listener of Array.from(this._errorListeners)) {
      try {
        listener(err);
      } catch {}
    }
  }

  _emitPing(payload) {
    for (const listener of Array.from(this._pingListeners)) {
      try {
        listener(payload);
      } catch {}
    }
  }

  _sendRaw(frame) {
    if (this._closed || this.socket.destroyed || !this.socket.writable) return false;
    try {
      this.socket.write(frame);
      return true;
    } catch (err) {
      this._emitError(err);
      return false;
    }
  }

  sendText(text) {
    if (!this.isOpen) return false;
    const buf = Buffer.from(String(text), "utf8");
    return this._sendRaw(encodeFrame(OPCODES.TEXT, buf));
  }

  sendJson(obj) {
    if (!this.isOpen) return false;
    return this.sendText(JSON.stringify(obj));
  }

  sendBinary(data) {
    if (!this.isOpen) return false;
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
    return this._sendRaw(encodeFrame(OPCODES.BINARY, buf));
  }

  ping(payload) {
    if (!this.isOpen) return false;
    const buf = payload ? Buffer.from(payload).subarray(0, 125) : Buffer.alloc(0);
    return this._sendRaw(encodeFrame(OPCODES.PING, buf));
  }

  close(code = 1000, reason = "") {
    if (this._closed) return;
    if (!this._closeSent) {
      this._closeSent = true;
      this._closeInfo = { code: isValidCloseCode(code) ? code : 1000, reason: String(reason || "") };
      const payload = encodeClosePayload(code, reason);
      this._sendRaw(encodeFrame(OPCODES.CLOSE, payload));
      if (!this._closeReceived && !this.socket.destroyed) {
        this._closeTimer = setTimeout(() => {
          this._closeTimer = null;
          if (!this.socket.destroyed) {
            try {
              this.socket.destroy();
            } catch {}
          }
          this._finalizeClose();
        }, CLOSE_HANDSHAKE_TIMEOUT_MS);
        if (typeof this._closeTimer.unref === "function") this._closeTimer.unref();
      } else {
        try {
          this.socket.end();
        } catch {}
        this._finalizeClose();
      }
    }
  }

  _failProtocol(code, reason) {
    this._emitError(Object.assign(new Error(reason), { code }));
    if (!this._closeSent) {
      this._closeSent = true;
      this._closeInfo = { code, reason };
      const payload = encodeClosePayload(code, reason);
      this._sendRaw(encodeFrame(OPCODES.CLOSE, payload));
    }
    this._clearCloseTimer();
    try {
      this.socket.end();
    } catch {}
    // Ensure abusive/malformed peers cannot keep the socket open.
    setImmediate(() => {
      if (!this.socket.destroyed) {
        try {
          this.socket.destroy();
        } catch {}
      }
      this._finalizeClose();
    });
  }

  _clearCloseTimer() {
    if (this._closeTimer !== null) {
      clearTimeout(this._closeTimer);
      this._closeTimer = null;
    }
  }

  _finalizeClose() {
    if (this._closed) return;
    this._closed = true;
    this._clearCloseTimer();
    this._chunks = [];
    this._bufferedBytes = 0;
    this._fragChunks = [];
    this._fragBytes = 0;
    this._fragOpcode = null;
    for (const listener of Array.from(this._closeListeners)) {
      try {
        listener({ code: this._closeInfo.code, reason: this._closeInfo.reason });
      } catch {}
    }
  }

  _onSocketError(err) {
    this._emitError(err);
    this._finalizeClose();
  }

  _appendChunk(chunk) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if (buf.length === 0) return;
    this._chunks.push(buf);
    this._bufferedBytes += buf.length;
  }

  _readBuffer() {
    if (this._chunks.length === 1) return this._chunks[0];
    const merged = Buffer.concat(this._chunks, this._bufferedBytes);
    this._chunks = merged.length > 0 ? [merged] : [];
    return merged;
  }

  _consumeBytes(count) {
    if (count === 0) return;
    if (count >= this._bufferedBytes) {
      this._chunks = [];
      this._bufferedBytes = 0;
      return;
    }
    const buf = this._readBuffer();
    const rest = buf.subarray(count);
    this._chunks = [rest];
    this._bufferedBytes = rest.length;
  }

  _onData(chunk) {
    if (this._closed || this._closeReceived) return;
    this._appendChunk(chunk);

    while (!this._closed && !this._closeReceived && this._bufferedBytes >= 2) {
      const buf = this._readBuffer();
      const b0 = buf[0];
      const b1 = buf[1];

      const fin = (b0 & 0x80) !== 0;
      const rsv = b0 & 0x70;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      if (rsv !== 0) {
        this._failProtocol(1002, "Reserved WebSocket bits must be 0");
        return;
      }
      if (!masked) {
        this._failProtocol(1002, "Client WebSocket frames must be masked");
        return;
      }

      const isControl = opcode >= 0x8;
      if (isControl && (!fin || payloadLen > 125)) {
        this._failProtocol(1002, "Invalid WebSocket control frame");
        return;
      }

      if (payloadLen === 126) {
        if (this._bufferedBytes < offset + 2) return;
        payloadLen = buf.readUInt16BE(offset);
        offset += 2;
      } else if (payloadLen === 127) {
        if (this._bufferedBytes < offset + 8) return;
        const bigLen = buf.readBigUInt64BE(offset);
        offset += 8;
        if (bigLen > BigInt(this.maxPayloadBytes)) {
          this._failProtocol(1009, `WebSocket frame exceeds max payload (${this.maxPayloadBytes} bytes)`);
          return;
        }
        payloadLen = Number(bigLen);
      }

      if (!isControl && payloadLen > this.maxPayloadBytes) {
        this._failProtocol(1009, `WebSocket frame exceeds max payload (${this.maxPayloadBytes} bytes)`);
        return;
      }

      const totalFrameLen = offset + 4 + payloadLen;
      if (this._bufferedBytes < totalFrameLen) return;

      const mask0 = buf[offset];
      const mask1 = buf[offset + 1];
      const mask2 = buf[offset + 2];
      const mask3 = buf[offset + 3];
      const masks = [mask0, mask1, mask2, mask3];
      const dataStart = offset + 4;

      const payload = Buffer.allocUnsafe(payloadLen);
      for (let i = 0; i < payloadLen; i++) {
        payload[i] = buf[dataStart + i] ^ masks[i & 3];
      }

      this._consumeBytes(totalFrameLen);
      this._handleFrame(opcode, fin, payload);
    }
  }

  _handleFrame(opcode, fin, payload) {
    switch (opcode) {
      case OPCODES.PING: {
        this._emitPing(payload);
        if (!this._closed && !this._closeSent) {
          this._sendRaw(encodeFrame(OPCODES.PONG, payload));
        }
        return;
      }

      case OPCODES.PONG: {
        return;
      }

      case OPCODES.CLOSE: {
        this._closeReceived = true;
        let code = 1005;
        let reason = "";
        if (payload.length === 1) {
          this._failProtocol(1002, "Invalid close frame payload length");
          return;
        }
        if (payload.length >= 2) {
          code = payload.readUInt16BE(0);
          if (!isValidCloseCode(code)) {
            this._failProtocol(1002, `Invalid close code: ${code}`);
            return;
          }
          if (payload.length > 2) {
            try {
              reason = this._utf8Decoder.decode(payload.subarray(2));
            } catch {
              this._failProtocol(1007, "Invalid UTF-8 in close reason");
              return;
            }
          }
        }
        this._closeInfo = { code, reason };
        if (!this._closeSent) {
          this._closeSent = true;
          const replyCode = payload.length >= 2 ? code : 1000;
          this._sendRaw(encodeFrame(OPCODES.CLOSE, encodeClosePayload(replyCode, "")));
        }
        this._clearCloseTimer();
        try {
          this.socket.end();
        } catch {}
        this._finalizeClose();
        return;
      }

      case OPCODES.TEXT:
      case OPCODES.BINARY: {
        if (this._fragOpcode !== null) {
          this._failProtocol(1002, "Unexpected new data frame during fragmentation");
          return;
        }
        if (fin) {
          this._deliverCompleteMessage(opcode, payload);
        } else {
          this._fragOpcode = opcode;
          this._fragChunks = [payload];
          this._fragBytes = payload.length;
        }
        return;
      }

      case OPCODES.CONTINUATION: {
        if (this._fragOpcode === null) {
          this._failProtocol(1002, "Unexpected continuation frame");
          return;
        }
        this._fragBytes += payload.length;
        if (this._fragBytes > this.maxPayloadBytes) {
          this._failProtocol(1009, `Fragmented WebSocket message exceeds max payload (${this.maxPayloadBytes} bytes)`);
          return;
        }
        this._fragChunks.push(payload);
        if (fin) {
          const fullOpcode = this._fragOpcode;
          const fullPayload = Buffer.concat(this._fragChunks, this._fragBytes);
          this._fragOpcode = null;
          this._fragChunks = [];
          this._fragBytes = 0;
          this._deliverCompleteMessage(fullOpcode, fullPayload);
        }
        return;
      }

      default:
        this._failProtocol(1002, `Unsupported WebSocket opcode: ${opcode}`);
    }
  }

  _deliverCompleteMessage(opcode, payload) {
    if (opcode === OPCODES.BINARY) {
      this._emitMessage(payload, true);
      return;
    }
    let text;
    try {
      text = this._utf8Decoder.decode(payload);
    } catch {
      this._failProtocol(1007, "Invalid UTF-8 in WebSocket text frame");
      return;
    }
    this._emitMessage(text, false);
  }
}

function handleUpgrade(req, socket, head, options = {}) {
  const method = String(req.method || "").toUpperCase();
  const upgrade = String(req.headers.upgrade || "").toLowerCase();
  const connection = String(req.headers.connection || "").toLowerCase();
  const version = String(req.headers["sec-websocket-version"] || "").trim();
  const key = req.headers["sec-websocket-key"];

  if (
    method !== "GET" ||
    upgrade !== "websocket" ||
    !connection.split(",").some((part) => part.trim() === "upgrade") ||
    version !== "13" ||
    typeof key !== "string" ||
    !key.trim()
  ) {
    sendHttpUpgradeError(socket, 400, "Bad Request", {
      ok: false,
      error: { code: "BAD_WEBSOCKET_HANDSHAKE", message: "Invalid WebSocket upgrade request" },
    });
    return null;
  }

  const accept = computeAcceptKey(key);
  const headers = [
    "HTTP/1.1 101 Switching Protocols",
    "Upgrade: websocket",
    "Connection: Upgrade",
    `Sec-WebSocket-Accept: ${accept}`,
    "",
    "",
  ].join("\r\n");

  if (typeof socket.setNoDelay === "function") {
    socket.setNoDelay(true);
  }
  socket.write(headers);
  return new WebSocketConnection(socket, {
    maxPayloadBytes: options.maxPayloadBytes,
    initialBuffer: head,
  });
}

module.exports = {
  WS_GUID,
  OPCODES,
  DEFAULT_MAX_PAYLOAD_BYTES,
  computeAcceptKey,
  encodeFrame,
  sendHttpUpgradeError,
  handleUpgrade,
  WebSocketConnection,
};
