// Unit tests for the shared native-messaging/WebSocket framing module.
//
// Pure Node: no browser, no child processes, no network. The bridge module is
// exercised too because it is the bridge's stable import surface.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, test } from "node:test";

import * as framing from "../../extension/lib/framing.js";
import * as bridge from "../../bridge/framing.mjs";

const {
  FRAMING_ERROR_CODES,
  FramingError,
  NATIVE_BROWSER_MAX_BYTES,
  NATIVE_CHUNK_BYTES,
  NATIVE_HEADER_BYTES,
  NATIVE_LITTLE_ENDIAN,
  NATIVE_MAX_BYTES,
  NATIVE_REASSEMBLY_MAX_BYTES,
  WS_MAX_MESSAGE_BYTES,
  base64ToBytes,
  bytesToBase64,
  bytesToHex,
  chunkPayload,
  createNativeFrameDecoder,
  createReassembler,
  decodeJsonText,
  decodeNativeFrames,
  encodeJsonText,
  encodeNativeFrame,
  sha256,
  sha256Hex,
} = framing;

const encoder = new TextEncoder();

function capture(fn) {
  try {
    fn();
  } catch (error) {
    return error;
  }
  assert.fail("expected the call to throw");
}

function throwsCode(fn, code) {
  const error = capture(fn);
  assert.ok(error instanceof FramingError, `expected a FramingError, got ${error}`);
  assert.equal(error.name, "FramingError");
  assert.equal(error.code, code);
  assert.ok(Object.values(FRAMING_ERROR_CODES).includes(error.code));
  return error;
}

function concatBytes(...arrays) {
  const total = arrays.reduce((sum, array) => sum + array.byteLength, 0);
  const output = new Uint8Array(total);
  let offset = 0;
  for (const array of arrays) {
    output.set(array, offset);
    offset += array.byteLength;
  }
  return output;
}

function frameWithPayload(payload) {
  const bytes = typeof payload === "string" ? encoder.encode(payload) : payload;
  const frame = new Uint8Array(NATIVE_HEADER_BYTES + bytes.byteLength);
  new DataView(frame.buffer).setUint32(0, bytes.byteLength, NATIVE_LITTLE_ENDIAN);
  frame.set(bytes, NATIVE_HEADER_BYTES);
  return frame;
}

function pseudoRandomBytes(length, seed = 1) {
  const bytes = new Uint8Array(length);
  let state = seed >>> 0;
  for (let index = 0; index < length; index += 1) {
    state = (state * 1664525 + 1013904223) >>> 0;
    bytes[index] = state >>> 24;
  }
  return bytes;
}

function permutations(items) {
  if (items.length <= 1) {
    return [items];
  }
  return items.flatMap((item, index) =>
    permutations([...items.slice(0, index), ...items.slice(index + 1)]).map((rest) => [item, ...rest]),
  );
}

function manualChunk(text, overrides = {}) {
  return {
    type: "chunk",
    id: "manual",
    index: 0,
    total: 1,
    data: bytesToBase64(encoder.encode(text)),
    ...overrides,
  };
}

describe("constants and typed errors", () => {
  test("exposes the native-messaging protocol constants", () => {
    assert.equal(NATIVE_HEADER_BYTES, 4);
    assert.equal(NATIVE_MAX_BYTES, 1024 * 1024);
    assert.equal(NATIVE_BROWSER_MAX_BYTES, 64 * 1024 * 1024);
    assert.equal(NATIVE_CHUNK_BYTES, 256 * 1024);
    assert.equal(NATIVE_REASSEMBLY_MAX_BYTES, 8 * 1024 * 1024);
    assert.equal(WS_MAX_MESSAGE_BYTES, NATIVE_BROWSER_MAX_BYTES);
    assert.equal(typeof NATIVE_LITTLE_ENDIAN, "boolean");
    assert.equal(createNativeFrameDecoder({ maxFrameBytes: 1234 }).maxFrameBytes, 1234);
  });

  test("FramingError carries a stable name, code, and cause", () => {
    const cause = new Error("root cause");
    const error = new FramingError("CUSTOM_CODE", "boom", { cause });
    assert.ok(error instanceof Error);
    assert.equal(error.name, "FramingError");
    assert.equal(error.code, "CUSTOM_CODE");
    assert.equal(error.message, "boom");
    assert.equal(error.cause, cause);
  });

  test("FRAMING_ERROR_CODES is frozen with unique non-empty codes", () => {
    assert.ok(Object.isFrozen(FRAMING_ERROR_CODES));
    const entries = Object.entries(FRAMING_ERROR_CODES);
    assert.ok(entries.length >= 10);
    for (const [key, value] of entries) {
      assert.equal(key, value);
      assert.equal(typeof value, "string");
      assert.ok(value.length > 0);
    }
    assert.equal(new Set(entries.map(([, value]) => value)).size, entries.length);
  });

  test("every failure is a FramingError with a known code", () => {
    const cases = [
      () => encodeNativeFrame(undefined),
      () => createNativeFrameDecoder({ maxFrameBytes: 0 }),
      () => base64ToBytes("!"),
      () => decodeJsonText("{"),
    ];
    for (const run of cases) {
      const error = capture(run);
      assert.ok(error instanceof FramingError);
      assert.ok(Object.values(FRAMING_ERROR_CODES).includes(error.code));
    }
    assert.ok(capture(() => decodeJsonText("{")).cause instanceof SyntaxError);
  });
});

describe("native frames", () => {
  test("round-trips JSON values through encode and decode", () => {
    const values = [
      null,
      true,
      false,
      42,
      "plain text",
      "héllo 🌍",
      [],
      {},
      [1, "two", null],
      { nested: { list: [1, 2, 3], ok: true } },
    ];
    for (const value of values) {
      assert.deepEqual(decodeNativeFrames(encodeNativeFrame(value)), [value]);
    }
    const stream = concatBytes(...values.map((value) => encodeNativeFrame(value)));
    assert.deepEqual(decodeNativeFrames(stream), values);
  });

  test("writes the payload length in native byte order", () => {
    const value = { a: 1 };
    const frame = encodeNativeFrame(value);
    const payload = frame.subarray(NATIVE_HEADER_BYTES);
    const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
    assert.equal(view.getUint32(0, NATIVE_LITTLE_ENDIAN), payload.byteLength);
    assert.deepEqual(payload, encoder.encode(JSON.stringify(value)));
  });

  test("accepts Uint8Array, ArrayBuffer, and ArrayBufferView inputs", () => {
    const value = { source: true };
    const frame = encodeNativeFrame(value);
    assert.deepEqual(decodeNativeFrames(frame), [value]);
    assert.deepEqual(decodeNativeFrames(frame.buffer), [value]);
    assert.deepEqual(decodeNativeFrames(new DataView(frame.buffer)), [value]);
    assert.deepEqual(decodeNativeFrames([frame.subarray(0, 2), frame.buffer.slice(2)]), [value]);
  });

  test("decodes a stream split at every byte boundary", () => {
    const values = [null, { greeting: "héllo" }, ["🌍", 0, true]];
    const stream = concatBytes(...values.map((value) => encodeNativeFrame(value)));

    for (let split = 0; split <= stream.byteLength; split += 1) {
      const frames = decodeNativeFrames([stream.subarray(0, split), stream.subarray(split)]);
      assert.deepEqual(frames, values, `split at byte ${split}`);
    }

    const decoder = createNativeFrameDecoder();
    const frames = [];
    for (const byte of stream) {
      frames.push(...decoder.push(new Uint8Array([byte])));
    }
    assert.equal(decoder.bufferedBytes, 0);
    assert.deepEqual(frames, values);
  });

  test("decodes coalesced frames and ignores empty writes", () => {
    const stream = concatBytes(encodeNativeFrame(1), encodeNativeFrame("two"), encodeNativeFrame({ three: 3 }));
    const decoder = createNativeFrameDecoder();
    assert.deepEqual(decoder.push(stream.subarray(0, 3)), []);
    assert.deepEqual(decoder.push(new Uint8Array(0)), []);
    assert.equal(decoder.bufferedBytes, 3);
    assert.deepEqual(decoder.push(stream.subarray(3)), [1, "two", { three: 3 }]);
    assert.equal(decoder.bufferedBytes, 0);
    assert.deepEqual(decodeNativeFrames(stream), [1, "two", { three: 3 }]);
  });

  test("reports a truncated frame stream", () => {
    const frame = encodeNativeFrame({ ok: true });
    throwsCode(() => decodeNativeFrames(frame.subarray(0, frame.byteLength - 1)), FRAMING_ERROR_CODES.TRUNCATED_FRAME);
    throwsCode(() => decodeNativeFrames(frame.subarray(0, NATIVE_HEADER_BYTES)), FRAMING_ERROR_CODES.TRUNCATED_FRAME);
    assert.deepEqual(decodeNativeFrames([]), []);
    assert.deepEqual(decodeNativeFrames(new Uint8Array(0)), []);
  });

  test("surfaces invalid JSON payloads", () => {
    const bad = frameWithPayload("not json");
    const good = encodeNativeFrame({ good: true });
    const stream = concatBytes(bad, good);

    throwsCode(() => decodeNativeFrames(stream), FRAMING_ERROR_CODES.INVALID_JSON);
    throwsCode(() => decodeNativeFrames(frameWithPayload(new Uint8Array(0))), FRAMING_ERROR_CODES.INVALID_JSON);

    const errors = [];
    const frames = decodeNativeFrames(stream, {
      onError: (error, payload) => errors.push({ error, payload }),
    });
    assert.deepEqual(frames, [{ good: true }]);
    assert.equal(errors.length, 1);
    assert.equal(errors[0].error.code, FRAMING_ERROR_CODES.INVALID_JSON);
    assert.deepEqual(errors[0].payload, encoder.encode("not json"));

    const decoder = createNativeFrameDecoder();
    throwsCode(() => decoder.push(bad), FRAMING_ERROR_CODES.INVALID_JSON);
    assert.deepEqual(decoder.push(good), [{ good: true }]);
  });

  test("surfaces invalid UTF-8 payloads", () => {
    const invalid = new Uint8Array([0xff, 0xfe]);
    const bad = frameWithPayload(invalid);
    throwsCode(() => decodeNativeFrames(bad), FRAMING_ERROR_CODES.INVALID_UTF8);

    const errors = [];
    const decoder = createNativeFrameDecoder({ onError: (error, payload) => errors.push({ error, payload }) });
    assert.deepEqual(decoder.push(bad), []);
    assert.equal(errors.length, 1);
    assert.equal(errors[0].error.code, FRAMING_ERROR_CODES.INVALID_UTF8);
    assert.deepEqual(errors[0].payload, invalid);
  });

  test("rejects frames above maxFrameBytes and stays poisoned until reset", () => {
    const decoder = createNativeFrameDecoder({ maxFrameBytes: 4 });
    const header = new Uint8Array(NATIVE_HEADER_BYTES);
    new DataView(header.buffer).setUint32(0, 5, NATIVE_LITTLE_ENDIAN);

    const first = capture(() => decoder.push(header));
    assert.equal(first.code, FRAMING_ERROR_CODES.FRAME_TOO_LARGE);
    assert.equal(decoder.failed, first);
    assert.equal(capture(() => decoder.push(encodeNativeFrame(null))), first);

    decoder.reset();
    assert.equal(decoder.failed, null);
    assert.equal(decoder.bufferedBytes, 0);
    assert.deepEqual(decoder.push(encodeNativeFrame({})), [{}]);

    const exact = createNativeFrameDecoder({ maxFrameBytes: 2 });
    assert.deepEqual(exact.push(frameWithPayload("{}")), [{}]);
  });

  test("enforces maxFrameBytes when encoding", () => {
    const value = { message: "boundary ✓" };
    const size = encoder.encode(JSON.stringify(value)).byteLength;
    assert.deepEqual(decodeNativeFrames(encodeNativeFrame(value, { maxFrameBytes: size })), [value]);
    throwsCode(() => encodeNativeFrame(value, { maxFrameBytes: size - 1 }), FRAMING_ERROR_CODES.FRAME_TOO_LARGE);
    throwsCode(() => encodeNativeFrame(value, { maxFrameBytes: 0 }), FRAMING_ERROR_CODES.INVALID_ARGUMENT);
    throwsCode(() => encodeNativeFrame(value, { maxFrameBytes: 1.5 }), FRAMING_ERROR_CODES.INVALID_ARGUMENT);
  });
});

describe("base64 and hashing", () => {
  test("encodes the RFC 4648 vectors", () => {
    const vectors = [
      ["", ""],
      ["f", "Zg=="],
      ["fo", "Zm8="],
      ["foo", "Zm9v"],
      ["foob", "Zm9vYg=="],
      ["fooba", "Zm9vYmE="],
      ["foobar", "Zm9vYmFy"],
    ];
    for (const [text, base64] of vectors) {
      const bytes = encoder.encode(text);
      assert.equal(bytesToBase64(bytes), base64);
      assert.deepEqual(base64ToBytes(base64), bytes);
    }
  });

  test("round-trips every byte length", () => {
    for (let length = 0; length <= 33; length += 1) {
      const bytes = pseudoRandomBytes(length, length + 1);
      const base64 = bytesToBase64(bytes);
      assert.equal(base64, Buffer.from(bytes).toString("base64"));
      assert.deepEqual(base64ToBytes(base64), bytes);
    }
  });

  test("accepts buffers and views with offsets", () => {
    const bytes = new Uint8Array([0x00, 0x01, 0x02, 0x03, 0x04, 0x05]);
    assert.equal(bytesToBase64(bytes.buffer), bytesToBase64(bytes));
    assert.equal(bytesToBase64(new DataView(bytes.buffer, 1, 4)), bytesToBase64(bytes.subarray(1, 5)));
    assert.equal(bytesToBase64(new Uint16Array(bytes.buffer)), bytesToBase64(bytes));
    assert.throws(() => bytesToBase64("not bytes"), (error) => error.code === FRAMING_ERROR_CODES.INVALID_INPUT);
  });

  test("rejects non-canonical or malformed base64", () => {
    const invalid = ["Zg=", "Zg===", "====", "Zh==", "Zm9=", "Zm 9v", "Zm9v\n", "not-base64!", "-_-_", 42, null];
    for (const value of invalid) {
      throwsCode(() => base64ToBytes(value), FRAMING_ERROR_CODES.INVALID_INPUT);
    }
    assert.deepEqual(base64ToBytes(""), new Uint8Array(0));
  });

  test("computes known SHA-256 vectors", () => {
    const vectors = [
      ["", "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"],
      ["abc", "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"],
      [
        "The quick brown fox jumps over the lazy dog",
        "d7a8fbb307d7809469ca9abcb0082e4f8d5651e46d3cdb762d02d0bf37c9e592",
      ],
      [
        "abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq",
        "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1",
      ],
    ];
    for (const [text, digest] of vectors) {
      assert.equal(sha256Hex(encoder.encode(text)), digest);
      assert.equal(sha256Hex(text.length === 0 ? new Uint8Array(0) : encoder.encode(text)), digest);
    }
  });

  test("matches node:crypto across block boundaries", () => {
    const lengths = [0, 1, 2, 3, 31, 32, 55, 56, 57, 63, 64, 65, 127, 128, 129, 1000];
    for (const length of lengths) {
      const bytes = pseudoRandomBytes(length, length + 7);
      const expected = createHash("sha256").update(bytes).digest("hex");
      assert.equal(sha256Hex(bytes), expected, `length ${length}`);
    }
  });

  test("returns 32-byte digests and lowercase hex", () => {
    const bytes = encoder.encode("digest shape");
    const digest = sha256(bytes);
    assert.ok(digest instanceof Uint8Array);
    assert.equal(digest.byteLength, 32);
    assert.match(sha256Hex(bytes), /^[0-9a-f]{64}$/);
    assert.equal(sha256Hex(bytes), bytesToHex(digest));
    assert.equal(bytesToHex(new Uint8Array([0, 1, 15, 16, 255])), "00010f10ff");
    assert.equal(bytesToHex(new Uint8Array(0)), "");
  });
});

describe("chunking", () => {
  test("splits payloads into indexed base64 chunks", () => {
    const payload = { note: "x".repeat(300), list: [1, 2, 3] };
    const expected = encoder.encode(JSON.stringify(payload));
    const result = chunkPayload(payload, { id: "transfer-1", maxChunkBytes: 64 });

    assert.equal(result.id, "transfer-1");
    assert.equal(result.totalBytes, expected.byteLength);
    assert.equal(result.sha256, sha256Hex(expected));
    assert.equal(result.totalChunks, Math.ceil(expected.byteLength / 64));
    assert.equal(result.chunks.length, result.totalChunks);

    const assembled = concatBytes(...result.chunks.map((chunk) => base64ToBytes(chunk.data)));
    assert.deepEqual(assembled, expected);

    result.chunks.forEach((chunk, index) => {
      assert.equal(chunk.type, "chunk");
      assert.equal(chunk.id, "transfer-1");
      assert.equal(chunk.index, index);
      assert.equal(chunk.total, result.totalChunks);
      if (index === 0) {
        assert.equal(chunk.sha256, result.sha256);
        assert.equal(chunk.bytes, result.totalBytes);
      } else {
        assert.equal(chunk.sha256, undefined);
        assert.equal(chunk.bytes, undefined);
      }
    });
  });

  test("keeps a single chunk for small payloads", () => {
    const result = chunkPayload(null);
    assert.equal(result.totalChunks, 1);
    assert.equal(result.totalBytes, 4);
    assert.equal(result.chunks.length, 1);
    assert.equal(result.chunks[0].index, 0);
    assert.equal(result.chunks[0].total, 1);
    assert.equal(result.chunks[0].data, bytesToBase64(encoder.encode("null")));
  });

  test("honours the transfer id and defaults to a non-empty id", () => {
    assert.equal(chunkPayload({}, { id: "explicit" }).id, "explicit");
    const defaultId = chunkPayload({}).id;
    assert.equal(typeof defaultId, "string");
    assert.ok(defaultId.length > 0);
  });

  test("enforces the frame byte cap per chunk", () => {
    const payload = { data: "y".repeat(120) };
    const options = { id: "cap", maxChunkBytes: 48 };
    const chunks = chunkPayload(payload, options).chunks;
    const largest = Math.max(...chunks.map((chunk) => encoder.encode(JSON.stringify(chunk)).byteLength));
    assert.ok(chunkPayload(payload, { ...options, maxFrameBytes: largest }).chunks.length > 0);
    throwsCode(
      () => chunkPayload(payload, { ...options, maxFrameBytes: largest - 1 }),
      FRAMING_ERROR_CODES.FRAME_TOO_LARGE,
    );
  });

  test("rejects invalid chunking arguments", () => {
    throwsCode(() => chunkPayload({}, { maxChunkBytes: 0 }), FRAMING_ERROR_CODES.INVALID_ARGUMENT);
    throwsCode(() => chunkPayload({}, { maxChunkBytes: -4 }), FRAMING_ERROR_CODES.INVALID_ARGUMENT);
    throwsCode(() => chunkPayload({}, { maxChunkBytes: 2.5 }), FRAMING_ERROR_CODES.INVALID_ARGUMENT);
    throwsCode(() => chunkPayload({}, { maxFrameBytes: 0 }), FRAMING_ERROR_CODES.INVALID_ARGUMENT);
    throwsCode(() => chunkPayload({}, { id: "" }), FRAMING_ERROR_CODES.INVALID_ARGUMENT);
    throwsCode(() => chunkPayload({}, { id: 7 }), FRAMING_ERROR_CODES.INVALID_ARGUMENT);
    throwsCode(() => chunkPayload(undefined), FRAMING_ERROR_CODES.JSON_STRINGIFY_FAILED);
    const circular = {};
    circular.self = circular;
    throwsCode(() => chunkPayload(circular), FRAMING_ERROR_CODES.JSON_STRINGIFY_FAILED);
  });
});

describe("reassembly", () => {
  test("reassembles in-order chunks into the original value", () => {
    const payload = { message: "héllo", n: 3 };
    const { chunks } = chunkPayload(payload, { id: "in-order", maxChunkBytes: 8 });
    assert.ok(chunks.length > 1);

    const completed = [];
    const reassembler = createReassembler({ onComplete: (value) => completed.push(value) });
    let value;
    for (const chunk of chunks) {
      value = reassembler.accept(chunk);
    }
    assert.deepEqual(value, payload);
    assert.deepEqual(completed, [payload]);
    assert.equal(reassembler.state, null);
  });

  test("reassembles out-of-order frames in every permutation", () => {
    const payload = { order: "any", text: "abcdefghijklmnopqrstuvwxyz" };
    const bytes = encoder.encode(JSON.stringify(payload));
    const { chunks } = chunkPayload(payload, { id: "permuted", maxChunkBytes: Math.ceil(bytes.byteLength / 3) });
    assert.equal(chunks.length, 3);

    for (const order of permutations(chunks)) {
      const reassembler = createReassembler();
      let value;
      for (const chunk of order) {
        value = reassembler.accept(chunk);
      }
      assert.deepEqual(value, payload);
    }
  });

  test("ignores non-chunk frames", () => {
    const reassembler = createReassembler();
    assert.equal(reassembler.accept({ type: "log", text: "hello" }), undefined);
    assert.equal(reassembler.accept({ type: "ready" }), undefined);
    assert.equal(reassembler.state, null);
  });

  test("rejects duplicate chunks", () => {
    const { chunks } = chunkPayload({ a: "x".repeat(50) }, { maxChunkBytes: 8 });
    const reassembler = createReassembler();
    assert.equal(reassembler.accept(chunks[0]), undefined);
    throwsCode(() => reassembler.accept(chunks[0]), FRAMING_ERROR_CODES.INVALID_CHUNK);
    assert.equal(reassembler.state, null);
  });

  test("rejects a different transfer id mid-stream", () => {
    const first = chunkPayload({ a: "x".repeat(20) }, { id: "one", maxChunkBytes: 4 }).chunks[0];
    const second = chunkPayload({ b: "y".repeat(20) }, { id: "two", maxChunkBytes: 4 }).chunks[0];
    const reassembler = createReassembler();
    assert.equal(reassembler.accept(first), undefined);
    throwsCode(() => reassembler.accept(second), FRAMING_ERROR_CODES.CHUNK_MISMATCH);
    assert.equal(reassembler.state, null);
  });

  test("rejects inconsistent metadata for one stream", () => {
    const base = { type: "chunk", id: "meta", index: 0, total: 2, data: "YQ==" };

    const totalChanged = createReassembler();
    totalChanged.accept(base);
    throwsCode(() => totalChanged.accept({ ...base, index: 1, total: 3 }), FRAMING_ERROR_CODES.CHUNK_MISMATCH);

    const digestChanged = createReassembler();
    digestChanged.accept({ ...base, sha256: "a".repeat(64) });
    throwsCode(
      () => digestChanged.accept({ ...base, index: 1, sha256: "b".repeat(64) }),
      FRAMING_ERROR_CODES.CHUNK_MISMATCH,
    );

    const bytesChanged = createReassembler();
    bytesChanged.accept({ ...base, bytes: 1 });
    throwsCode(
      () => bytesChanged.accept({ ...base, index: 1, bytes: 2 }),
      FRAMING_ERROR_CODES.CHUNK_MISMATCH,
    );
  });

  test("detects SHA-256 mismatches", () => {
    const payload = "hash me";
    const bytes = encoder.encode(JSON.stringify(payload));
    const frame = {
      type: "chunk",
      id: "hash",
      index: 0,
      total: 1,
      data: bytesToBase64(bytes),
      sha256: sha256Hex(bytes),
      bytes: bytes.byteLength,
    };
    const corruptedBytes = new Uint8Array(bytes);
    corruptedBytes[corruptedBytes.length - 1] ^= 0x01;
    throwsCode(
      () => createReassembler().accept({ ...frame, data: bytesToBase64(corruptedBytes) }),
      FRAMING_ERROR_CODES.HASH_MISMATCH,
    );

    const text = encoder.encode("expected");
    const plain = { type: "chunk", id: "expected", index: 0, total: 1, data: bytesToBase64(text) };
    assert.equal(createReassembler({ format: "text", expectedSha256: sha256Hex(text) }).accept(plain), "expected");
    assert.equal(
      createReassembler({ format: "text", expectedSha256: sha256Hex(text).toUpperCase() }).accept(plain),
      "expected",
    );
    throwsCode(
      () => createReassembler({ format: "text", expectedSha256: "0".repeat(64) }).accept(plain),
      FRAMING_ERROR_CODES.HASH_MISMATCH,
    );
  });

  test("enforces the reassembly size cap", () => {
    const fiveBytes = { type: "chunk", id: "big", index: 0, total: 1, data: bytesToBase64(encoder.encode("12345")) };
    throwsCode(() => createReassembler({ maxTotalBytes: 4 }).accept(fiveBytes), FRAMING_ERROR_CODES.REASSEMBLY_TOO_LARGE);

    const nineBytes = { type: "chunk", id: "big", index: 0, total: 1, data: bytesToBase64(encoder.encode("123456789")) };
    throwsCode(() => createReassembler({ maxTotalBytes: 3 }).accept(nineBytes), FRAMING_ERROR_CODES.REASSEMBLY_TOO_LARGE);
  });

  test("validates declared byte lengths", () => {
    const bytes = encoder.encode("abc");
    throwsCode(
      () =>
        createReassembler().accept({
          type: "chunk",
          id: "declared",
          index: 0,
          total: 1,
          data: bytesToBase64(bytes),
          bytes: 2,
        }),
      FRAMING_ERROR_CODES.INVALID_CHUNK,
    );
    throwsCode(
      () =>
        createReassembler().accept({
          type: "chunk",
          id: "declared",
          index: 0,
          total: 1,
          data: bytesToBase64(bytes),
          bytes: 4,
        }),
      FRAMING_ERROR_CODES.INVALID_CHUNK,
    );
  });

  test("rejects malformed chunk frames", () => {
    const badFrames = [
      null,
      [],
      "frame",
      42,
      { type: "chunk" },
      { type: "chunk", id: "", index: 0, total: 1, data: "" },
      { type: "chunk", id: "x", index: 0, total: 0, data: "" },
      { type: "chunk", id: "x", index: -1, total: 1, data: "" },
      { type: "chunk", id: "x", index: 1, total: 1, data: "" },
      { type: "chunk", id: "x", index: 0.5, total: 1, data: "" },
      { type: "chunk", id: "x", index: 0, total: 1, data: 5 },
      { type: "chunk", id: "x", index: 0, total: 1, data: "", sha256: "not-hex" },
      { type: "chunk", id: "x", index: 0, total: 1, data: "", bytes: -1 },
      { type: "chunk", id: "x", index: 0, total: 1, data: "no!" },
    ];
    for (const frame of badFrames) {
      throwsCode(() => createReassembler().accept(frame), FRAMING_ERROR_CODES.INVALID_CHUNK);
    }
    const cause = capture(() =>
      createReassembler().accept({ type: "chunk", id: "x", index: 0, total: 1, data: "no!" }),
    ).cause;
    assert.ok(cause instanceof FramingError);
    assert.equal(cause.code, FRAMING_ERROR_CODES.INVALID_INPUT);
  });

  test("supports text and bytes formats", () => {
    const text = "plain text ✓";
    const bytes = encoder.encode(text);
    const frame = {
      type: "chunk",
      id: "fmt",
      index: 0,
      total: 1,
      data: bytesToBase64(bytes),
      sha256: sha256Hex(bytes),
    };
    assert.equal(createReassembler({ format: "text" }).accept(frame), text);
    const result = createReassembler({ format: "bytes" }).accept(frame);
    assert.ok(result instanceof Uint8Array);
    assert.deepEqual(result, bytes);
  });

  test("surfaces decode failures at completion", () => {
    throwsCode(
      () => createReassembler().accept(manualChunk("not json")),
      FRAMING_ERROR_CODES.INVALID_JSON,
    );
    throwsCode(
      () =>
        createReassembler({ format: "text" }).accept({
          type: "chunk",
          id: "utf8",
          index: 0,
          total: 1,
          data: bytesToBase64(new Uint8Array([0xff])),
        }),
      FRAMING_ERROR_CODES.INVALID_UTF8,
    );
  });

  test("keeps the reassembler usable after an observed error", () => {
    const { chunks } = chunkPayload({ value: 1 }, { id: "retry", maxChunkBytes: 4 });
    assert.ok(chunks.length > 1);
    const errors = [];
    const reassembler = createReassembler({ onError: (error) => errors.push(error) });

    reassembler.accept(chunks[0]);
    assert.equal(reassembler.accept(chunks[0]), undefined);
    assert.equal(errors.length, 1);
    assert.equal(errors[0].code, FRAMING_ERROR_CODES.INVALID_CHUNK);
    assert.equal(reassembler.state, null);

    let value;
    for (const chunk of chunks) {
      value = reassembler.accept(chunk);
    }
    assert.deepEqual(value, { value: 1 });
  });

  test("exposes immutable progress state and resets", () => {
    const { chunks } = chunkPayload({ state: true }, { id: "state", maxChunkBytes: 4 });
    const reassembler = createReassembler();
    assert.equal(reassembler.state, null);
    reassembler.accept(chunks[0]);
    const state = reassembler.state;
    assert.deepEqual(state, {
      id: "state",
      total: chunks.length,
      received: 1,
      bytes: base64ToBytes(chunks[0].data).byteLength,
    });
    assert.ok(Object.isFrozen(state));
    reassembler.reset();
    assert.equal(reassembler.state, null);
  });

  test("rejects invalid reassembler options", () => {
    throwsCode(() => createReassembler({ maxTotalBytes: 0 }), FRAMING_ERROR_CODES.INVALID_ARGUMENT);
    throwsCode(() => createReassembler({ maxTotalBytes: 1.5 }), FRAMING_ERROR_CODES.INVALID_ARGUMENT);
    throwsCode(() => createReassembler({ format: "xml" }), FRAMING_ERROR_CODES.INVALID_ARGUMENT);
    throwsCode(() => createReassembler({ expectedSha256: "xyz" }), FRAMING_ERROR_CODES.INVALID_ARGUMENT);
    throwsCode(() => createReassembler({ onComplete: 42 }), FRAMING_ERROR_CODES.INVALID_ARGUMENT);
    throwsCode(() => createReassembler({ onError: "x" }), FRAMING_ERROR_CODES.INVALID_ARGUMENT);
  });
});

describe("WebSocket text helpers", () => {
  test("round-trips JSON text frames", () => {
    const value = { type: "prompt", text: "héllo 🌍", n: [1, 2, 3] };
    const text = encodeJsonText(value);
    assert.equal(typeof text, "string");
    assert.deepEqual(decodeJsonText(text), value);
    assert.equal(encodeJsonText(null), "null");
  });

  test("enforces the text-frame byte cap", () => {
    const value = { text: "é" };
    const size = encoder.encode(JSON.stringify(value)).byteLength;
    assert.equal(encodeJsonText(value, { maxBytes: size }), JSON.stringify(value));
    throwsCode(() => encodeJsonText(value, { maxBytes: size - 1 }), FRAMING_ERROR_CODES.FRAME_TOO_LARGE);
    throwsCode(() => decodeJsonText(JSON.stringify(value), { maxBytes: size - 1 }), FRAMING_ERROR_CODES.FRAME_TOO_LARGE);
    throwsCode(() => encodeJsonText(value, { maxBytes: 0 }), FRAMING_ERROR_CODES.INVALID_ARGUMENT);
    throwsCode(() => decodeJsonText("null", { maxBytes: 0 }), FRAMING_ERROR_CODES.INVALID_ARGUMENT);
  });

  test("rejects non-string and non-JSON text frames", () => {
    throwsCode(() => decodeJsonText(42), FRAMING_ERROR_CODES.INVALID_INPUT);
    throwsCode(() => decodeJsonText("not json"), FRAMING_ERROR_CODES.INVALID_JSON);
    throwsCode(() => encodeJsonText(undefined), FRAMING_ERROR_CODES.JSON_STRINGIFY_FAILED);
  });
});

describe("bridge surface", () => {
  test("re-exports the shared framing implementation", () => {
    assert.equal(bridge.FRAMING_ERROR_CODES, framing.FRAMING_ERROR_CODES);
    assert.equal(bridge.FramingError, framing.FramingError);
    assert.equal(bridge.encodeNativeFrame, framing.encodeNativeFrame);
    assert.equal(bridge.createReassembler, framing.createReassembler);

    const value = { bridge: true };
    assert.deepEqual(bridge.decodeNativeFrames(bridge.encodeNativeFrame(value)), [value]);
    const { chunks } = bridge.chunkPayload(value, { id: "bridge" });
    assert.deepEqual(bridge.createReassembler().accept(chunks[0]), value);
  });
});
