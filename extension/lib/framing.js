// Native-messaging framing, chunking, and WebSocket text-frame helpers.
//
// Pure ESM with no Node built-ins and no browser-extension APIs, so the same
// module runs in the MV3 service worker, in content pages, and in the Node
// bridge. Native messaging is a 4-byte native-endian length prefix followed by
// UTF-8 JSON. Chromium caps host -> browser messages at 1 MiB, so larger
// payloads are split into base64 chunk frames by chunkPayload() and rebuilt by
// createReassembler().
//
// Only standard ECMAScript globals are used: TextEncoder, TextDecoder,
// DataView, Uint8Array, JSON, and Math.

/** Bytes in the native-messaging length prefix. */
export const NATIVE_HEADER_BYTES = 4;

/** Chromium's host -> browser native-message cap (1 MiB). */
export const NATIVE_MAX_BYTES = 1024 * 1024;

/** Chromium's browser -> host native-message cap (64 MiB). */
export const NATIVE_BROWSER_MAX_BYTES = 64 * 1024 * 1024;

/** Default raw bytes per chunk frame (base64 expands this by 4/3). */
export const NATIVE_CHUNK_BYTES = 256 * 1024;

/** Default cap while reassembling one chunked payload (8 MiB). */
export const NATIVE_REASSEMBLY_MAX_BYTES = 8 * 1024 * 1024;

/** Default application-payload cap for WebSocket text frames (64 MiB). */
export const WS_MAX_MESSAGE_BYTES = NATIVE_BROWSER_MAX_BYTES;

const endianProbe = new Uint16Array([1]);

/**
 * True when the platform is little-endian (x86, x86-64, ARM in LE mode,
 * RISC-V), which is what native messaging uses on Linux. Native messaging
 * uses the host's native byte order, not a fixed one.
 */
export const NATIVE_LITTLE_ENDIAN = new Uint8Array(endianProbe.buffer)[0] === 1;

/** Error codes carried by FramingError instances. */
export const FRAMING_ERROR_CODES = Object.freeze({
  INVALID_ARGUMENT: "INVALID_ARGUMENT",
  INVALID_INPUT: "INVALID_INPUT",
  FRAME_TOO_LARGE: "FRAME_TOO_LARGE",
  JSON_STRINGIFY_FAILED: "JSON_STRINGIFY_FAILED",
  INVALID_JSON: "INVALID_JSON",
  INVALID_UTF8: "INVALID_UTF8",
  TRUNCATED_FRAME: "TRUNCATED_FRAME",
  INVALID_CHUNK: "INVALID_CHUNK",
  CHUNK_MISMATCH: "CHUNK_MISMATCH",
  REASSEMBLY_TOO_LARGE: "REASSEMBLY_TOO_LARGE",
  HASH_MISMATCH: "HASH_MISMATCH",
});

/**
 * Typed framing error. Every failure raised by this module is a
 * FramingError with a stable `code` from FRAMING_ERROR_CODES.
 */
export class FramingError extends Error {
  constructor(code, message, options) {
    super(message, options);
    this.name = "FramingError";
    this.code = code;
  }
}

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

function assertPositiveInteger(value, name) {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new FramingError(
      FRAMING_ERROR_CODES.INVALID_ARGUMENT,
      `${name} must be a positive safe integer`,
    );
  }
}

function assertOptionalFunction(value, name) {
  if (value !== undefined && typeof value !== "function") {
    throw new FramingError(
      FRAMING_ERROR_CODES.INVALID_ARGUMENT,
      `${name} must be a function when provided`,
    );
  }
}

function toUint8Array(value) {
  if (value instanceof Uint8Array) {
    // Node's Buffer is a Uint8Array subclass and passes through here.
    return value;
  }
  if (value instanceof ArrayBuffer) {
    return new Uint8Array(value);
  }
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  throw new FramingError(
    FRAMING_ERROR_CODES.INVALID_INPUT,
    "expected a Uint8Array, Buffer, ArrayBuffer, or ArrayBuffer view",
  );
}

function utf8Encode(text) {
  return utf8Encoder.encode(text);
}

function utf8Decode(bytes) {
  try {
    return utf8Decoder.decode(bytes);
  } catch (cause) {
    throw new FramingError(
      FRAMING_ERROR_CODES.INVALID_UTF8,
      "frame payload is not valid UTF-8",
      { cause },
    );
  }
}

function stringifyJson(value, context) {
  let text;
  try {
    text = JSON.stringify(value);
  } catch (cause) {
    throw new FramingError(
      FRAMING_ERROR_CODES.JSON_STRINGIFY_FAILED,
      `${context}: value is not JSON-serializable`,
      { cause },
    );
  }
  if (typeof text !== "string") {
    throw new FramingError(
      FRAMING_ERROR_CODES.JSON_STRINGIFY_FAILED,
      `${context}: value is not JSON-serializable`,
    );
  }
  return text;
}

function parseJson(text, context) {
  try {
    return JSON.parse(text);
  } catch (cause) {
    throw new FramingError(
      FRAMING_ERROR_CODES.INVALID_JSON,
      `${context} is not valid JSON`,
      { cause },
    );
  }
}

/**
 * Encode one native-messaging frame: 4-byte native-endian length prefix plus
 * UTF-8 JSON.
 *
 * @param {unknown} value JSON-serializable value.
 * @param {{maxFrameBytes?: number}} [options]
 * @returns {Uint8Array}
 */
export function encodeNativeFrame(value, { maxFrameBytes = NATIVE_MAX_BYTES } = {}) {
  assertPositiveInteger(maxFrameBytes, "maxFrameBytes");

  const payload = utf8Encode(stringifyJson(value, "encodeNativeFrame"));
  if (payload.byteLength > maxFrameBytes) {
    throw new FramingError(
      FRAMING_ERROR_CODES.FRAME_TOO_LARGE,
      `native frame payload is ${payload.byteLength} bytes, above the ${maxFrameBytes}-byte limit`,
    );
  }

  const frame = new Uint8Array(NATIVE_HEADER_BYTES + payload.byteLength);
  new DataView(frame.buffer).setUint32(0, payload.byteLength, NATIVE_LITTLE_ENDIAN);
  frame.set(payload, NATIVE_HEADER_BYTES);
  return frame;
}

/**
 * Incremental native-messaging frame decoder. Handles length prefixes and
 * UTF-8 sequences split across writes as well as several frames in one write.
 *
 * Malformed frame payloads (invalid UTF-8 or JSON) throw by default; pass
 * `onError` to observe them and keep decoding the following frames. Stream
 * corruption (a declared length above `maxFrameBytes`) always throws and
 * poisons the decoder until reset().
 *
 * @param {{maxFrameBytes?: number, onError?: (error: FramingError, payload: Uint8Array) => void}} [options]
 */
export function createNativeFrameDecoder({
  maxFrameBytes = NATIVE_BROWSER_MAX_BYTES,
  onError,
} = {}) {
  assertPositiveInteger(maxFrameBytes, "maxFrameBytes");
  assertOptionalFunction(onError, "onError");

  const chunks = [];
  let headOffset = 0;
  let buffered = 0;
  let failed = null;

  function peekUint32() {
    const header = new Uint8Array(NATIVE_HEADER_BYTES);
    let copied = 0;
    let chunkIndex = 0;
    let offset = headOffset;

    while (copied < NATIVE_HEADER_BYTES) {
      const chunk = chunks[chunkIndex];
      const take = Math.min(chunk.byteLength - offset, NATIVE_HEADER_BYTES - copied);
      header.set(chunk.subarray(offset, offset + take), copied);
      copied += take;
      chunkIndex += 1;
      offset = 0;
    }

    return new DataView(header.buffer).getUint32(0, NATIVE_LITTLE_ENDIAN);
  }

  function readBytes(length) {
    const output = new Uint8Array(length);
    let written = 0;

    while (written < length) {
      const chunk = chunks[0];
      const take = Math.min(chunk.byteLength - headOffset, length - written);
      output.set(chunk.subarray(headOffset, headOffset + take), written);
      written += take;
      headOffset += take;

      if (headOffset === chunk.byteLength) {
        chunks.shift();
        headOffset = 0;
      }
    }

    buffered -= length;
    return output;
  }

  /**
   * Feed bytes and return every frame completed by this write.
   * @param {Uint8Array|ArrayBuffer|ArrayBufferView} chunk
   * @returns {unknown[]}
   */
  function push(chunk) {
    if (failed !== null) {
      throw failed;
    }

    const bytes = toUint8Array(chunk);
    if (bytes.byteLength === 0) {
      return [];
    }

    chunks.push(bytes);
    buffered += bytes.byteLength;

    const frames = [];
    while (buffered >= NATIVE_HEADER_BYTES) {
      const length = peekUint32();
      if (length > maxFrameBytes) {
        failed = new FramingError(
          FRAMING_ERROR_CODES.FRAME_TOO_LARGE,
          `native frame declares ${length} bytes, above the ${maxFrameBytes}-byte limit`,
        );
        throw failed;
      }
      if (buffered < NATIVE_HEADER_BYTES + length) {
        break;
      }

      readBytes(NATIVE_HEADER_BYTES);
      const payload = readBytes(length);

      try {
        frames.push(parseJson(utf8Decode(payload), "native frame payload"));
      } catch (error) {
        if (onError === undefined) {
          throw error;
        }
        onError(error, payload);
      }
    }

    return frames;
  }

  function reset() {
    chunks.length = 0;
    headOffset = 0;
    buffered = 0;
    failed = null;
  }

  return {
    push,
    reset,
    get bufferedBytes() {
      return buffered;
    },
    get failed() {
      return failed;
    },
    get maxFrameBytes() {
      return maxFrameBytes;
    },
  };
}

/**
 * Decode a complete native-messaging byte stream (or an array of writes).
 * Throws TRUNCATED_FRAME when the input ends inside a frame.
 *
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView|Array<Uint8Array|ArrayBuffer|ArrayBufferView>} buffer
 * @param {Parameters<typeof createNativeFrameDecoder>[0]} [options]
 */
export function decodeNativeFrames(buffer, options = {}) {
  const decoder = createNativeFrameDecoder(options);
  const writes = Array.isArray(buffer) ? buffer : [buffer];
  const frames = [];

  for (const write of writes) {
    frames.push(...decoder.push(write));
  }

  if (decoder.bufferedBytes !== 0) {
    throw new FramingError(
      FRAMING_ERROR_CODES.TRUNCATED_FRAME,
      `native frame stream ends with ${decoder.bufferedBytes} trailing byte(s)`,
    );
  }

  return frames;
}

const BASE64_ALPHABET =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const BASE64_LOOKUP = (() => {
  const table = new Int16Array(128).fill(-1);
  for (let index = 0; index < BASE64_ALPHABET.length; index += 1) {
    table[BASE64_ALPHABET.charCodeAt(index)] = index;
  }
  return table;
})();
const BASE64_PATTERN =
  /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

/**
 * Encode bytes as canonical base64 (no line breaks).
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView} bytes
 * @returns {string}
 */
export function bytesToBase64(bytes) {
  const input = toUint8Array(bytes);
  let output = "";
  let index = 0;

  for (; index + 2 < input.length; index += 3) {
    const value = (input[index] << 16) | (input[index + 1] << 8) | input[index + 2];
    output +=
      BASE64_ALPHABET[(value >> 18) & 63] +
      BASE64_ALPHABET[(value >> 12) & 63] +
      BASE64_ALPHABET[(value >> 6) & 63] +
      BASE64_ALPHABET[value & 63];
  }

  const remaining = input.length - index;
  if (remaining === 1) {
    const value = input[index] << 16;
    output +=
      BASE64_ALPHABET[(value >> 18) & 63] +
      BASE64_ALPHABET[(value >> 12) & 63] +
      "==";
  } else if (remaining === 2) {
    const value = (input[index] << 16) | (input[index + 1] << 8);
    output +=
      BASE64_ALPHABET[(value >> 18) & 63] +
      BASE64_ALPHABET[(value >> 12) & 63] +
      BASE64_ALPHABET[(value >> 6) & 63] +
      "=";
  }

  return output;
}

/**
 * Decode canonical base64. Rejects whitespace, non-canonical trailing bits,
 * misplaced padding, and invalid characters.
 * @param {string} text
 * @returns {Uint8Array}
 */
export function base64ToBytes(text) {
  if (typeof text !== "string") {
    throw new FramingError(
      FRAMING_ERROR_CODES.INVALID_INPUT,
      "base64 value must be a string",
    );
  }
  if (!BASE64_PATTERN.test(text)) {
    throw new FramingError(
      FRAMING_ERROR_CODES.INVALID_INPUT,
      "value is not canonical base64",
    );
  }

  const padding = text.endsWith("==") ? 2 : text.endsWith("=") ? 1 : 0;
  const output = new Uint8Array((text.length / 4) * 3 - padding);
  let offset = 0;

  for (let index = 0; index < text.length; index += 4) {
    const a = BASE64_LOOKUP[text.charCodeAt(index)];
    const b = BASE64_LOOKUP[text.charCodeAt(index + 1)];
    const cChar = text.charCodeAt(index + 2);
    const dChar = text.charCodeAt(index + 3);
    const last = index + 4 === text.length;
    const c = last && padding === 2 ? 0 : BASE64_LOOKUP[cChar];
    const d = last && padding >= 1 ? 0 : BASE64_LOOKUP[dChar];

    if (last && ((padding === 2 && (b & 0x0f) !== 0) || (padding === 1 && (c & 0x03) !== 0))) {
      throw new FramingError(
        FRAMING_ERROR_CODES.INVALID_INPUT,
        "value has non-canonical base64 trailing bits",
      );
    }

    const value = (a << 18) | (b << 12) | (c << 6) | d;
    if (offset < output.length) {
      output[offset] = (value >> 16) & 0xff;
      offset += 1;
    }
    if (offset < output.length) {
      output[offset] = (value >> 8) & 0xff;
      offset += 1;
    }
    if (offset < output.length) {
      output[offset] = value & 0xff;
      offset += 1;
    }
  }

  return output;
}

/**
 * Lowercase hex encoding.
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView} bytes
 * @returns {string}
 */
export function bytesToHex(bytes) {
  const input = toUint8Array(bytes);
  let output = "";
  for (const byte of input) {
    output += byte.toString(16).padStart(2, "0");
  }
  return output;
}

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1,
  0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
  0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
  0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147,
  0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
  0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
  0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
  0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

const SHA256_H = new Uint32Array([
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c,
  0x1f83d9ab, 0x5be0cd19,
]);

const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/i;

function rotateRight(value, shift) {
  return ((value >>> shift) | (value << (32 - shift))) >>> 0;
}

/**
 * Synchronous SHA-256 digest. crypto.subtle is async and absent in some
 * contexts, so this pure implementation keeps chunk verification synchronous.
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView} bytes
 * @returns {Uint8Array} 32-byte digest.
 */
export function sha256(bytes) {
  const input = toUint8Array(bytes);
  const bitLength = input.length * 8;
  const paddedLength = Math.ceil((input.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLength);
  padded.set(input);
  padded[input.length] = 0x80;

  const paddedView = new DataView(padded.buffer);
  paddedView.setUint32(paddedLength - 8, Math.floor(bitLength / 0x100000000));
  paddedView.setUint32(paddedLength - 4, bitLength >>> 0);

  const state = new Uint32Array(SHA256_H);
  const schedule = new Uint32Array(64);

  for (let offset = 0; offset < paddedLength; offset += 64) {
    for (let index = 0; index < 16; index += 1) {
      schedule[index] = paddedView.getUint32(offset + index * 4);
    }
    for (let index = 16; index < 64; index += 1) {
      const previous15 = schedule[index - 15];
      const previous2 = schedule[index - 2];
      const s0 =
        rotateRight(previous15, 7) ^
        rotateRight(previous15, 18) ^
        (previous15 >>> 3);
      const s1 =
        rotateRight(previous2, 17) ^
        rotateRight(previous2, 19) ^
        (previous2 >>> 10);
      schedule[index] =
        (schedule[index - 16] + s0 + schedule[index - 7] + s1) >>> 0;
    }

    let a = state[0];
    let b = state[1];
    let c = state[2];
    let d = state[3];
    let e = state[4];
    let f = state[5];
    let g = state[6];
    let h = state[7];

    for (let index = 0; index < 64; index += 1) {
      const s1 = rotateRight(e, 6) ^ rotateRight(e, 11) ^ rotateRight(e, 25);
      const choice = (e & f) ^ (~e & g);
      const temp1 = (h + s1 + choice + SHA256_K[index] + schedule[index]) >>> 0;
      const s0 = rotateRight(a, 2) ^ rotateRight(a, 13) ^ rotateRight(a, 22);
      const majority = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (s0 + majority) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    state[0] = (state[0] + a) >>> 0;
    state[1] = (state[1] + b) >>> 0;
    state[2] = (state[2] + c) >>> 0;
    state[3] = (state[3] + d) >>> 0;
    state[4] = (state[4] + e) >>> 0;
    state[5] = (state[5] + f) >>> 0;
    state[6] = (state[6] + g) >>> 0;
    state[7] = (state[7] + h) >>> 0;
  }

  const digest = new Uint8Array(32);
  const digestView = new DataView(digest.buffer);
  for (let index = 0; index < 8; index += 1) {
    digestView.setUint32(index * 4, state[index]);
  }
  return digest;
}

/**
 * SHA-256 as lowercase hex.
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView} bytes
 * @returns {string}
 */
export function sha256Hex(bytes) {
  return bytesToHex(sha256(bytes));
}

let chunkCounter = 0;

function defaultChunkId() {
  const cryptoObject = globalThis.crypto;
  if (cryptoObject && typeof cryptoObject.randomUUID === "function") {
    return cryptoObject.randomUUID();
  }
  chunkCounter = (chunkCounter + 1) % Number.MAX_SAFE_INTEGER;
  return `chunk-${Date.now().toString(36)}-${chunkCounter.toString(36)}`;
}

/**
 * Split a JSON payload into base64 chunk frames small enough for the
 * host -> browser native-messaging cap.
 *
 * Each frame is `{type: "chunk", id, index, total, data}`; frame 0 also carries
 * `sha256` and `bytes` so the reassembler can verify the payload. `data` is
 * base64 of the UTF-8 JSON text, and `maxChunkBytes` counts raw bytes before
 * base64 expansion (4/3), so each frame's JSON is checked against
 * `maxFrameBytes` before it is returned.
 *
 * @param {unknown} payload JSON-serializable value.
 * @param {{id?: string, maxChunkBytes?: number, maxFrameBytes?: number}} [options]
 * @returns {{id: string, totalChunks: number, totalBytes: number, sha256: string, chunks: Array<{type: "chunk", id: string, index: number, total: number, data: string, sha256?: string, bytes?: number}>}}
 */
export function chunkPayload(
  payload,
  { id = defaultChunkId(), maxChunkBytes = NATIVE_CHUNK_BYTES, maxFrameBytes = NATIVE_MAX_BYTES } = {},
) {
  assertPositiveInteger(maxChunkBytes, "maxChunkBytes");
  assertPositiveInteger(maxFrameBytes, "maxFrameBytes");
  if (typeof id !== "string" || id.length === 0) {
    throw new FramingError(
      FRAMING_ERROR_CODES.INVALID_ARGUMENT,
      "id must be a non-empty string",
    );
  }

  const bytes = utf8Encode(stringifyJson(payload, "chunkPayload"));
  const totalChunks = Math.max(1, Math.ceil(bytes.byteLength / maxChunkBytes));
  const digest = sha256Hex(bytes);
  const chunks = [];

  for (let index = 0; index < totalChunks; index += 1) {
    const start = index * maxChunkBytes;
    const end = Math.min(start + maxChunkBytes, bytes.byteLength);
    const frame = {
      type: "chunk",
      id,
      index,
      total: totalChunks,
      data: bytesToBase64(bytes.subarray(start, end)),
    };
    if (index === 0) {
      frame.sha256 = digest;
      frame.bytes = bytes.byteLength;
    }

    const frameBytes = utf8Encode(JSON.stringify(frame)).byteLength;
    if (frameBytes > maxFrameBytes) {
      throw new FramingError(
        FRAMING_ERROR_CODES.FRAME_TOO_LARGE,
        `chunk frame ${index} is ${frameBytes} bytes, above the ${maxFrameBytes}-byte limit; lower maxChunkBytes`,
      );
    }
    chunks.push(frame);
  }

  return {
    id,
    totalChunks,
    totalBytes: bytes.byteLength,
    sha256: digest,
    chunks,
  };
}

/**
 * Reassemble chunk frames produced by chunkPayload().
 *
 * One transfer id is active at a time; chunks may arrive out of order.
 * Non-chunk frames are ignored so the reassembler can sit in a frame router.
 * On success `onComplete(value)` runs and the parsed value is returned. On a
 * bad chunk, any transfer error resets the transfer; it throws unless
 * `onError` is supplied, in which case the handler observes the error and the
 * reassembler stays usable for the next transfer.
 *
 * `format` is "json" (default), "text", or "bytes". SHA-256 verification is
 * synchronous (no crypto.subtle); it runs whenever frame 0 carried a digest or
 * `expectedSha256` was supplied.
 *
 * @param {{maxTotalBytes?: number, format?: "json"|"text"|"bytes", expectedSha256?: string, onComplete?: (value: unknown) => void, onError?: (error: FramingError) => void}} [options]
 */
export function createReassembler({
  maxTotalBytes = NATIVE_REASSEMBLY_MAX_BYTES,
  format = "json",
  expectedSha256,
  onComplete,
  onError,
} = {}) {
  assertPositiveInteger(maxTotalBytes, "maxTotalBytes");
  if (format !== "json" && format !== "text" && format !== "bytes") {
    throw new FramingError(
      FRAMING_ERROR_CODES.INVALID_ARGUMENT,
      'format must be "json", "text", or "bytes"',
    );
  }
  if (expectedSha256 !== undefined && !SHA256_HEX_PATTERN.test(expectedSha256)) {
    throw new FramingError(
      FRAMING_ERROR_CODES.INVALID_ARGUMENT,
      "expectedSha256 must be 64 hex characters",
    );
  }
  assertOptionalFunction(onComplete, "onComplete");
  assertOptionalFunction(onError, "onError");

  const expectedDigest =
    expectedSha256 === undefined ? null : expectedSha256.toLowerCase();
  const maxBase64Length = Math.ceil(maxTotalBytes / 3) * 4 + 4;
  let active = null;

  function reset() {
    active = null;
  }

  function fail(error) {
    reset();
    if (onError !== undefined) {
      onError(error);
      return undefined;
    }
    throw error;
  }

  function complete() {
    const { id, total, parts, byteLength, digest, declaredBytes } = active;
    const joined = new Uint8Array(byteLength);
    let offset = 0;

    for (let index = 0; index < total; index += 1) {
      const part = parts.get(index);
      joined.set(part, offset);
      offset += part.byteLength;
    }

    if (declaredBytes !== null && declaredBytes !== joined.byteLength) {
      return fail(
        new FramingError(
          FRAMING_ERROR_CODES.INVALID_CHUNK,
          `chunk stream ${id} declares ${declaredBytes} bytes but carries ${joined.byteLength}`,
        ),
      );
    }

    const actualDigest = sha256Hex(joined);
    if (digest !== null && actualDigest !== digest) {
      return fail(
        new FramingError(
          FRAMING_ERROR_CODES.HASH_MISMATCH,
          `chunk stream ${id} failed SHA-256 verification`,
        ),
      );
    }
    if (expectedDigest !== null && actualDigest !== expectedDigest) {
      return fail(
        new FramingError(
          FRAMING_ERROR_CODES.HASH_MISMATCH,
          `chunk stream ${id} does not match expectedSha256`,
        ),
      );
    }

    let value;
    try {
      if (format === "bytes") {
        value = joined;
      } else {
        const text = utf8Decode(joined);
        value = format === "text" ? text : parseJson(text, "reassembled chunk stream");
      }
    } catch (error) {
      return fail(error);
    }

    reset();
    if (onComplete !== undefined) {
      onComplete(value);
    }
    return value;
  }

  /**
   * Feed one frame. Returns the completed value when this frame finishes a
   * transfer, otherwise undefined.
   * @param {unknown} frame
   */
  function accept(frame) {
    if (frame === null || typeof frame !== "object" || Array.isArray(frame)) {
      return fail(
        new FramingError(
          FRAMING_ERROR_CODES.INVALID_CHUNK,
          "chunk frame must be an object",
        ),
      );
    }
    if (frame.type !== "chunk") {
      return undefined;
    }

    const { id, index, total, data } = frame;
    if (typeof id !== "string" || id.length === 0) {
      return fail(
        new FramingError(FRAMING_ERROR_CODES.INVALID_CHUNK, "chunk id must be a non-empty string"),
      );
    }
    if (!Number.isSafeInteger(total) || total < 1) {
      return fail(
        new FramingError(FRAMING_ERROR_CODES.INVALID_CHUNK, "chunk total must be a positive integer"),
      );
    }
    if (!Number.isSafeInteger(index) || index < 0 || index >= total) {
      return fail(
        new FramingError(
          FRAMING_ERROR_CODES.INVALID_CHUNK,
          `chunk index must be an integer in [0, ${total})`,
        ),
      );
    }
    if (typeof data !== "string") {
      return fail(
        new FramingError(FRAMING_ERROR_CODES.INVALID_CHUNK, "chunk data must be a base64 string"),
      );
    }

    let digest = null;
    if (frame.sha256 !== undefined) {
      if (typeof frame.sha256 !== "string" || !SHA256_HEX_PATTERN.test(frame.sha256)) {
        return fail(
          new FramingError(
            FRAMING_ERROR_CODES.INVALID_CHUNK,
            "chunk sha256 must be 64 hex characters",
          ),
        );
      }
      digest = frame.sha256.toLowerCase();
    }

    let declaredBytes = null;
    if (frame.bytes !== undefined) {
      if (!Number.isSafeInteger(frame.bytes) || frame.bytes < 0) {
        return fail(
          new FramingError(
            FRAMING_ERROR_CODES.INVALID_CHUNK,
            "chunk bytes must be a non-negative integer",
          ),
        );
      }
      declaredBytes = frame.bytes;
    }

    if (active === null) {
      active = {
        id,
        total,
        digest,
        declaredBytes,
        parts: new Map(),
        received: 0,
        byteLength: 0,
      };
    } else if (active.id !== id) {
      return fail(
        new FramingError(
          FRAMING_ERROR_CODES.CHUNK_MISMATCH,
          `chunk frame for ${id} arrived while ${active.id} is incomplete`,
        ),
      );
    } else {
      if (active.total !== total) {
        return fail(
          new FramingError(
            FRAMING_ERROR_CODES.CHUNK_MISMATCH,
            `chunk stream ${id} changed total from ${active.total} to ${total}`,
          ),
        );
      }
      if (digest !== null) {
        if (active.digest !== null && active.digest !== digest) {
          return fail(
            new FramingError(
              FRAMING_ERROR_CODES.CHUNK_MISMATCH,
              `chunk stream ${id} changed its SHA-256 digest`,
            ),
          );
        }
        active.digest = digest;
      }
      if (declaredBytes !== null) {
        if (active.declaredBytes !== null && active.declaredBytes !== declaredBytes) {
          return fail(
            new FramingError(
              FRAMING_ERROR_CODES.CHUNK_MISMATCH,
              `chunk stream ${id} changed its declared byte length`,
            ),
          );
        }
        active.declaredBytes = declaredBytes;
      }
    }

    if (active.parts.has(index)) {
      return fail(
        new FramingError(
          FRAMING_ERROR_CODES.INVALID_CHUNK,
          `duplicate chunk ${index} for ${id}`,
        ),
      );
    }
    if (data.length > maxBase64Length) {
      return fail(
        new FramingError(
          FRAMING_ERROR_CODES.REASSEMBLY_TOO_LARGE,
          `chunk ${index} for ${id} exceeds the ${maxTotalBytes}-byte reassembly limit`,
        ),
      );
    }

    let part;
    try {
      part = base64ToBytes(data);
    } catch (cause) {
      return fail(
        new FramingError(
          FRAMING_ERROR_CODES.INVALID_CHUNK,
          `chunk ${index} for ${id} is not valid base64`,
          { cause },
        ),
      );
    }

    if (active.byteLength + part.byteLength > maxTotalBytes) {
      return fail(
        new FramingError(
          FRAMING_ERROR_CODES.REASSEMBLY_TOO_LARGE,
          `chunk stream ${id} exceeds the ${maxTotalBytes}-byte reassembly limit`,
        ),
      );
    }
    if (
      active.declaredBytes !== null &&
      active.byteLength + part.byteLength > active.declaredBytes
    ) {
      return fail(
        new FramingError(
          FRAMING_ERROR_CODES.INVALID_CHUNK,
          `chunk stream ${id} carries more than its declared ${active.declaredBytes} bytes`,
        ),
      );
    }

    active.parts.set(index, part);
    active.received += 1;
    active.byteLength += part.byteLength;

    if (active.received === active.total) {
      return complete();
    }
    return undefined;
  }

  return {
    accept,
    reset,
    get state() {
      if (active === null) {
        return null;
      }
      return Object.freeze({
        id: active.id,
        total: active.total,
        received: active.received,
        bytes: active.byteLength,
      });
    },
  };
}

/**
 * Encode a JSON value as a WebSocket text-frame payload, enforcing a byte cap.
 * @param {unknown} value
 * @param {{maxBytes?: number}} [options]
 * @returns {string}
 */
export function encodeJsonText(value, { maxBytes = WS_MAX_MESSAGE_BYTES } = {}) {
  assertPositiveInteger(maxBytes, "maxBytes");

  const text = stringifyJson(value, "encodeJsonText");
  const byteLength = utf8Encode(text).byteLength;
  if (byteLength > maxBytes) {
    throw new FramingError(
      FRAMING_ERROR_CODES.FRAME_TOO_LARGE,
      `WebSocket text frame is ${byteLength} bytes, above the ${maxBytes}-byte limit`,
    );
  }
  return text;
}

/**
 * Parse a WebSocket text-frame payload as JSON, enforcing a byte cap.
 * @param {string} text
 * @param {{maxBytes?: number}} [options]
 * @returns {unknown}
 */
export function decodeJsonText(text, { maxBytes = WS_MAX_MESSAGE_BYTES } = {}) {
  assertPositiveInteger(maxBytes, "maxBytes");
  if (typeof text !== "string") {
    throw new FramingError(
      FRAMING_ERROR_CODES.INVALID_INPUT,
      "WebSocket text frame must be a string",
    );
  }

  const byteLength = utf8Encode(text).byteLength;
  if (byteLength > maxBytes) {
    throw new FramingError(
      FRAMING_ERROR_CODES.FRAME_TOO_LARGE,
      `WebSocket text frame is ${byteLength} bytes, above the ${maxBytes}-byte limit`,
    );
  }
  return parseJson(text, "WebSocket text frame");
}
