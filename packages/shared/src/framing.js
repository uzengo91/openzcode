"use strict";

const NDJSON_DELIMITER = "\n";

/**
 * Encode a single message as a strict LF-terminated NDJSON frame.
 */
function encodeNdjsonFrame(msg) {
  if (msg === undefined) {
    throw new TypeError("NDJSON frame payload cannot be undefined");
  }
  const json = JSON.stringify(msg);
  if (typeof json !== "string") {
    throw new TypeError("NDJSON frame payload is not JSON-serializable");
  }
  return json + NDJSON_DELIMITER;
}

/**
 * Create an incremental NDJSON decoder safe across arbitrary chunk boundaries.
 * - Accepts string, Uint8Array, or Buffer chunks (with streaming UTF-8 decoding).
 * - Strips only a single trailing CR before LF (CRLF compatibility) without trimming frame content.
 * - Malformed JSON lines invoke `onError(err, rawLine)` without breaking subsequent frames.
 */
function createNdjsonDecoder(onMessage, onError) {
  let buffer = "";
  let utf8Decoder = typeof TextDecoder === "function" ? new TextDecoder("utf-8") : null;

  function processLine(rawLine) {
    let line = rawLine;
    if (line.endsWith("\r")) {
      line = line.slice(0, -1);
    }
    if (line.length === 0) return;

    let msg;
    try {
      msg = JSON.parse(line);
    } catch (err) {
      if (typeof onError === "function") {
        onError(err, line);
      }
      return;
    }

    if (typeof onMessage === "function") {
      onMessage(msg);
    }
  }

  function appendChunk(chunk) {
    if (chunk === null || chunk === undefined) return;
    if (typeof chunk === "string") {
      if (utf8Decoder) {
        buffer += utf8Decoder.decode();
      }
      buffer += chunk;
      return;
    }
    if (chunk instanceof Uint8Array || ArrayBuffer.isView(chunk)) {
      const bytes =
        chunk instanceof Uint8Array
          ? chunk
          : new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
      if (utf8Decoder) {
        buffer += utf8Decoder.decode(bytes, { stream: true });
      } else {
        buffer += String.fromCharCode.apply(null, bytes);
      }
      return;
    }
    if (chunk instanceof ArrayBuffer) {
      const bytes = new Uint8Array(chunk);
      if (utf8Decoder) {
        buffer += utf8Decoder.decode(bytes, { stream: true });
      } else {
        buffer += String.fromCharCode.apply(null, bytes);
      }
      return;
    }
    throw new TypeError("NDJSON decoder chunk must be a string, Uint8Array, Buffer, or ArrayBuffer");
  }

  function drainLines() {
    let start = 0;
    while (true) {
      const nl = buffer.indexOf(NDJSON_DELIMITER, start);
      if (nl === -1) break;
      const line = buffer.slice(start, nl);
      start = nl + 1;
      processLine(line);
    }
    if (start > 0) {
      buffer = buffer.slice(start);
    }
  }

  function push(chunk) {
    appendChunk(chunk);
    drainLines();
  }

  function end() {
    if (utf8Decoder) {
      buffer += utf8Decoder.decode();
    }
    drainLines();
    if (buffer.length > 0) {
      const tail = buffer;
      buffer = "";
      processLine(tail);
    }
  }

  function reset() {
    buffer = "";
    if (typeof TextDecoder === "function") {
      utf8Decoder = new TextDecoder("utf-8");
    }
  }

  return {
    push,
    end,
    reset,
  };
}

module.exports = {
  NDJSON_DELIMITER,
  encodeNdjsonFrame,
  createNdjsonDecoder,
};
