export const INBOUND_MAX = 16 * 1024 * 1024;
export const OUTBOUND_MAX = 1 * 1024 * 1024;

export function sanitizeJsonText(text) {
  return text.replace(/[\r\n]/g, " ");
}

export function encodeFrameBytes(body) {
  const bytes = Buffer.isBuffer(body) ? body : Buffer.from(body);
  if (bytes.length > OUTBOUND_MAX) {
    const error = new Error(`outbound frame is ${bytes.length} bytes`);
    error.code = "frame_too_large";
    throw error;
  }
  const header = Buffer.alloc(4);
  header.writeUInt32LE(bytes.length, 0);
  return Buffer.concat([header, bytes]);
}

export function encodeFrame(value) {
  return encodeFrameBytes(JSON.stringify(value));
}

export function rpcRequest(id, method, params = {}) {
  return { jsonrpc: "2.0", id, method, params };
}

export function rpcResult(id, result) {
  return { jsonrpc: "2.0", id, result };
}

export function rpcError(id, { code = -32000, message, data }) {
  return { jsonrpc: "2.0", id, error: { code, message, data } };
}

/**
 * Chrome native-messaging frames: 4-byte little-endian length, then UTF-8 JSON.
 * A frame over `max` is skipped so the following frame stays aligned.
 */
export function createFrameParser({ max = INBOUND_MAX, onMessage, onOversize, onError } = {}) {
  let buffer = Buffer.alloc(0);
  let skip = 0;
  return function push(chunk) {
    const incoming = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    buffer = buffer.length === 0 ? incoming : Buffer.concat([buffer, incoming]);
    while (buffer.length > 0) {
      if (skip > 0) {
        const take = Math.min(skip, buffer.length);
        buffer = buffer.subarray(take);
        skip -= take;
        continue;
      }
      if (buffer.length < 4) return;
      const length = buffer.readUInt32LE(0);
      if (length > max) {
        onOversize?.(length);
        skip = length;
        buffer = buffer.subarray(4);
        continue;
      }
      if (buffer.length < 4 + length) return;
      const text = sanitizeJsonText(buffer.subarray(4, 4 + length).toString("utf8"));
      buffer = buffer.subarray(4 + length);
      if (buffer.byteOffset > 65536) buffer = Buffer.from(buffer);
      try {
        onMessage?.(JSON.parse(text), text);
      } catch (error) {
        onError?.(error);
      }
    }
  };
}

export function createLineParser(onLine, { max = INBOUND_MAX } = {}) {
  let buffer = "";
  return function push(chunk) {
    buffer += Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
    while (true) {
      const index = buffer.indexOf("\n");
      if (index < 0) {
        if (buffer.length > max) {
          buffer = "";
          throw Object.assign(new Error("bridge line exceeds the inbound cap"), { code: "frame_too_large" });
        }
        return;
      }
      const line = buffer.slice(0, index).replace(/\r$/, "");
      buffer = buffer.slice(index + 1);
      if (line.trim()) onLine(line);
    }
  };
}
