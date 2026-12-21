#!/usr/bin/env node
/**
 * gemini-advice native-messaging host and Unix-domain-socket broker.
 *
 * The browser launches this process as a native-messaging host while the
 * extension keeps a `connectNative()` port open. Local MCP proxies connect to
 * the broker socket and multiplex Gemini requests over it:
 *
 *   MCP proxy (many) --NDJSON over UDS--> native host --native frames--> extension
 *
 * Native leg
 * ----------
 * stdin/stdout carry 4-byte native-endian length-prefixed UTF-8 JSON frames
 * (`createNativeFrameDecoder` / `encodeNativeFrame` from ./framing.mjs).
 * Browser -> host frames may be up to 64 MiB. Host -> browser frames are capped
 * at 1 MiB by Chromium, so anything above the chunk threshold is split with
 * `chunkPayload()` into base64 `chunk` frames and reassembled by the extension.
 * The optional first argument is the caller origin `chrome-extension://<id>/`;
 * when the config names an extension id it must match exactly.
 *
 * UDS leg
 * -------
 * Newline-delimited JSON: one JSON object per line, UTF-8, no embedded
 * newlines, at most MAX_UDS_FRAME_BYTES bytes per line. The socket lives at
 * `<runtimeDir>/bridge.sock` in a 0700 directory and is chmodded 0600.
 *
 *   client -> host
 *     {v:1,type:"auth",token}                       first line, always
 *     {v:1,type:"request",id,method,params,deadlineMs?}
 *     {v:1,type:"cancel",id,reason?}
 *     {v:1,type:"ping"}
 *
 *   host -> client
 *     {v:1,type:"auth_ok",protocol:1,maxInflight,maxInflightPerClient,controlReserveSlots}
 *     {v:1,type:"progress",id,state,seq?,detail?}
 *     {v:1,type:"result",id,result}
 *     {v:1,type:"error",id?,code,message?,detail?}
 *     {v:1,type:"cancelled",id,reason?}
 *     {v:1,type:"cancel",id,reason?}
 *     {v:1,type:"pong"}
 *
 * Local UDS error codes: unauthorized, bad_frame, frame_too_large, busy,
 * bad_request, protocol_mismatch, extension_disconnected, extension_state_lost,
 * timeout, cancelled, internal_error.
 *
 * Routing rules
 * -------------
 * - Every request id is remapped to a host-generated wire id (`r1`, `r2`, ...)
 *   before it reaches the extension, so two MCP proxies may reuse the same
 *   local id. Responses are mapped back to the owning client.
 * - A request is accepted only while the extension is connected (a valid
 *   `hello` has been received), within the global `maxInflight` and per-client
 *   `maxInflightPerClient` caps, and within the prompt-lane budget reserved by
 *   `controlReserveSlots` for status/result/approve. Otherwise the client gets
 *   an immediate typed error; nothing waits.
 * - Each request owns one deadline timer. Expiry sends `cancel` to the
 *   extension and `timeout` to the client. Client disconnect sends `cancel`
 *   with reason `client_disconnected`. A client `cancel` with reason
 *   `soft_wait` closes the request but the extension keeps the job running.
 * - Nothing is buffered across extension disconnects: pending requests fail
 *   with `extension_state_lost` (or `extension_disconnected` when the port was
 *   never ready). On a re-`hello`, requests the extension still reports in
 *   `inflight` are resumed and the rest fail with `extension_state_lost`;
 *   requests are never replayed to Gemini.
 * - Terminal extension frames (`result`, `error`, `cancelled`, `cancel`) are
 *   delivered to the client and then acknowledged to the extension with
 *   `{type:"ack",id,terminal:true}`; late terminals for unknown ids are acked
 *   too so the extension can drop them.
 *
 * Privacy
 * -------
 * Logs go to stderr only and carry ids, stages, durations and error codes.
 * Tokens, prompts, params and answers are never logged.
 *
 * Sibling module contract (bridge/config.mjs and bridge/log.mjs are owned by
 * other agents; this file only depends on these exports):
 *   config.mjs: loadConfig(env?) -> config
 *               runtimePaths(config) -> {runtimeDir, socketPath, tokenPath}
 *               readToken(config) -> string
 *               config fields used here: runtimeDir, extensionId?,
 *               maxConnections?, maxInflight?, maxInflightPerClient?,
 *               controlReserveSlots?, limits?.maxInflight?,
 *               limits?.maxInflightPerClient?, limits?.controlReserveSlots?,
 *               defaultDeadlineMs?, authTimeoutMs?, maxUdsFrameBytes?,
 *               chunkThresholdBytes?
 *   log.mjs:    log(event, fields?) -> void  (one redacted line on stderr)
 */

import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { realpathSync } from "node:fs";
import { chmod, lstat, mkdir, unlink } from "node:fs/promises";
import { createServer as createNetServer, connect as connectNet } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  NATIVE_BROWSER_MAX_BYTES,
  NATIVE_HEADER_BYTES,
  NATIVE_LITTLE_ENDIAN,
  NATIVE_MAX_BYTES,
  chunkPayload,
  createNativeFrameDecoder,
  createReassembler,
  encodeNativeFrame,
} from "./framing.mjs";
import {
  MAX_INFLIGHT,
  MAX_WS_FRAME,
  METHODS,
  PROTOCOL_VERSION,
  SOFT_RELEASE_REASON,
  TIMEOUTS,
  isObject,
  validateBridgeFrame,
} from "./protocol.mjs";
import { loadConfig, readToken, runtimePaths } from "./config.mjs";
import { log } from "./log.mjs";

/** Broker socket file name inside the runtime directory. */
export const UDS_SOCKET_NAME = "bridge.sock";

/** Default cap on concurrent UDS connections (authenticated or not). */
export const DEFAULT_MAX_CONNECTIONS = 16;

/**
 * Default cap on requests pending a terminal frame from the extension.
 * Eight global slots cover three prompt lanes plus control headroom; the
 * extension client and `config.mjs` `LIMITS.maxInflight` use the same value.
 */
export const DEFAULT_MAX_INFLIGHT = 8;

/** Default per-client in-flight cap (authenticated UDS connection). */
export const DEFAULT_MAX_INFLIGHT_PER_CLIENT = 6;

/** Global control-plane slots reserved from the prompt lane. */
export const CONTROL_RESERVE_SLOTS = 2;

/** Prompt-producing methods that share the reserved control headroom. */
const JOB_METHODS = Object.freeze(new Set([METHODS.ASK, METHODS.REPLY, METHODS.TASK]));

/**
 * Raw bytes per host -> browser chunk frame. 640 KiB expands to ~874 KiB in
 * base64, safely under Chromium's 1 MiB host-message cap.
 */
export const HOST_CHUNK_BYTES = 640 * 1024;

/** Direct-frame threshold for host -> browser frames (under the 1 MiB cap). */
export const HOST_CHUNK_THRESHOLD_BYTES = 768 * 1024;

/**
 * Upper bound on bytes queued for the native (host -> browser) stdout while it
 * is applying backpressure. Exceeding it means the browser stopped reading, so
 * the native leg is failed closed instead of growing without limit.
 */
const MAX_OUTPUT_QUEUE_BYTES = MAX_WS_FRAME;

/** How long a new UDS connection has to present its auth frame. */
export const DEFAULT_AUTH_TIMEOUT_MS = 5000;

/** Deadline applied to a request that carries no deadlineMs. */
export const DEFAULT_REQUEST_DEADLINE_MS = 15 * 60 * 1000;

/** Maximum bytes in one newline-delimited UDS frame. */
export const MAX_UDS_FRAME_BYTES = MAX_WS_FRAME;

const TERMINAL_EXTENSION_TYPES = Object.freeze(["result", "error", "cancelled", "cancel"]);
const ROUTED_EXTENSION_TYPES = Object.freeze([
  "progress",
  ...TERMINAL_EXTENSION_TYPES,
  "ack",
  "ping",
  "pong",
  "welcome",
]);

function positiveInteger(value, fallback, maximum = Number.MAX_SAFE_INTEGER) {
  if (!Number.isSafeInteger(value) || value <= 0) return fallback;
  return Math.min(value, maximum);
}

function nonNegativeInteger(value, fallback, maximum = Number.MAX_SAFE_INTEGER) {
  if (!Number.isSafeInteger(value) || value < 0) return fallback;
  return Math.min(value, maximum);
}

function normalizeDeadline(value, fallback) {
  if (!Number.isSafeInteger(value) || value <= 0) return fallback;
  return Math.min(value, TIMEOUTS.hardCeiling);
}

/**
 * Length-independent constant-time string comparison: both inputs are hashed
 * to a fixed 32 bytes before `timingSafeEqual`.
 */
function constantTimeEqual(left, right) {
  const leftDigest = createHash("sha256").update(String(left), "utf8").digest();
  const rightDigest = createHash("sha256").update(String(right), "utf8").digest();
  return timingSafeEqual(leftDigest, rightDigest);
}

function errorCode(error) {
  return isObject(error) && typeof error.code === "string" ? error.code : "internal_error";
}

/**
 * Start the native host and UDS broker.
 *
 * @param {{
 *   stdin?: NodeJS.ReadableStream,
 *   stdout?: NodeJS.WritableStream,
 *   config?: object,
 *   env?: object,
 *   runtimeDir?: string,
 *   socketPath?: string,
 *   token?: string,
 *   log?: Function | object,
 *   timers?: {setTimeout: Function, clearTimeout: Function},
 *   createServer?: (onConnection: Function) => import("node:net").Server,
 *   authTimeoutMs?: number,
 *   maxConnections?: number,
 *   maxInflight?: number,
 *   defaultDeadlineMs?: number,
 *   chunkThresholdBytes?: number,
 *   probeTimeoutMs?: number,
 * }} [options]
 * @returns {Promise<{
 *   socketPath: string,
 *   runtimeDir: string,
 *   bridgeId: string,
 *   stop: (reason?: string) => Promise<void>,
 *   whenClosed: Promise<void>,
 *   stats: () => {inflight: number, clients: number, extensionReady: boolean, socketPath: string},
 * }>}
 */
export async function startHost(options = {}) {
  const stdin = options.stdin ?? process.stdin;
  const stdout = options.stdout ?? process.stdout;
  if (!stdin || typeof stdin.on !== "function") {
    throw new TypeError("startHost: stdin must be a readable stream");
  }
  if (!stdout || typeof stdout.write !== "function") {
    throw new TypeError("startHost: stdout must be a writable stream");
  }

  const config = options.config ?? loadConfig(options.env);
  const paths = runtimePaths(config) ?? {};
  const runtimeDir = options.runtimeDir ?? paths.runtimeDir ?? config.runtimeDir;
  if (typeof runtimeDir !== "string" || runtimeDir.length === 0) {
    throw new Error("startHost: no runtime directory configured");
  }
  const socketPath = options.socketPath ?? paths.socketPath ?? join(runtimeDir, UDS_SOCKET_NAME);
  const token = options.token ?? readToken(config);
  if (typeof token !== "string" || token.length === 0) {
    throw new Error("startHost: bridge token is missing");
  }

  const timers = options.timers ?? { setTimeout, clearTimeout };
  const maxConnections = positiveInteger(
    options.maxConnections ?? config.maxConnections,
    DEFAULT_MAX_CONNECTIONS,
  );
  const maxInflight = positiveInteger(
    options.maxInflight ?? config.maxInflight ?? config.limits?.maxInflight,
    DEFAULT_MAX_INFLIGHT,
    MAX_INFLIGHT,
  );
  const maxInflightPerClient = Math.min(
    maxInflight,
    positiveInteger(
      options.maxInflightPerClient ??
        config.maxInflightPerClient ??
        config.limits?.maxInflightPerClient,
      DEFAULT_MAX_INFLIGHT_PER_CLIENT,
      MAX_INFLIGHT,
    ),
  );
  // Reserve control capacity only when it leaves room for at least three
  // prompt requests (or the whole configured capacity when smaller).
  const configuredControlReserve = nonNegativeInteger(
    options.controlReserveSlots ??
      config.controlReserveSlots ??
      config.limits?.controlReserveSlots,
    CONTROL_RESERVE_SLOTS,
    MAX_INFLIGHT,
  );
  const controlReserveSlots = Math.min(configuredControlReserve, Math.max(0, maxInflight - 3));
  const jobInflightLimit = Math.max(1, maxInflight - controlReserveSlots);
  const clientControlReserve = Math.min(
    controlReserveSlots,
    Math.max(0, maxInflightPerClient - 3),
  );
  const clientJobInflightLimit = Math.max(1, maxInflightPerClient - clientControlReserve);
  const authTimeoutMs = positiveInteger(
    options.authTimeoutMs ?? config.authTimeoutMs,
    DEFAULT_AUTH_TIMEOUT_MS,
  );
  const defaultDeadlineMs = normalizeDeadline(
    options.defaultDeadlineMs ?? config.defaultDeadlineMs,
    DEFAULT_REQUEST_DEADLINE_MS,
  );
  const maxUdsFrameBytes = positiveInteger(
    config.maxUdsFrameBytes,
    MAX_UDS_FRAME_BYTES,
    MAX_UDS_FRAME_BYTES,
  );
  const chunkThreshold = positiveInteger(
    config.chunkThresholdBytes,
    HOST_CHUNK_THRESHOLD_BYTES,
    NATIVE_MAX_BYTES,
  );
  const probeTimeoutMs = positiveInteger(options.probeTimeoutMs, 500);
  const maxTokenBytes = positiveInteger(config.limits?.maxTokenBytes, 4096);
  const bridgeId = `bridge-${randomUUID()}`;

  const logImpl = options.log ?? log;

  // -------------------------------------------------------------------------
  // Logging
  // -------------------------------------------------------------------------

  function emit(level, event, fields = {}) {
    try {
      if (typeof logImpl === "function") {
        logImpl(event, { level, ...fields });
      } else if (logImpl && typeof logImpl[level] === "function") {
        logImpl[level](event, fields);
      } else if (logImpl && typeof logImpl.log === "function") {
        logImpl.log(level, event, fields);
      }
    } catch {
      // Logging failures must never take the host down.
    }
  }

  // -------------------------------------------------------------------------
  // State
  // -------------------------------------------------------------------------

  const clients = new Set();
  const inflight = new Map(); // wire id -> record
  let extensionReady = false;
  let extensionInstanceId = null;
  let wireSeq = 0;
  let clientSeq = 0;
  let nativeClosed = false;
  let outputBlocked = false;
  const outputQueue = [];
  let outputQueueBytes = 0;
  let server = null;
  let socketStat = null;
  let stopped = false;
  let stopPromise = null;
  let closedResolve = null;
  const whenClosed = new Promise((resolve) => {
    closedResolve = resolve;
  });

  // -------------------------------------------------------------------------
  // Native output (host -> browser)
  // -------------------------------------------------------------------------

  /** Encode one already-serialized JSON value as a native-messaging frame. */
  function encodeNativeJsonFrame(text) {
    const payload = Buffer.from(text, "utf8");
    const frame = Buffer.allocUnsafe(NATIVE_HEADER_BYTES + payload.length);
    if (NATIVE_LITTLE_ENDIAN) frame.writeUInt32LE(payload.length, 0);
    else frame.writeUInt32BE(payload.length, 0);
    payload.copy(frame, NATIVE_HEADER_BYTES);
    return frame;
  }

  /**
   * Serialize and encode one host -> browser value. Direct frames are JSON
   * encoded and sized once instead of being encoded for measurement and then
   * encoded again for the write; frames above the threshold are chunked with
   * the larger host chunk size while keeping the same SHA-256 verification and
   * 1 MiB frame cap.
   */
  function encodeNativeFrames(value) {
    if (isObject(value) && value.type === "chunk") return [encodeNativeFrame(value)];
    let text;
    try {
      text = JSON.stringify(value);
    } catch (error) {
      error.code ??= "JSON_STRINGIFY_FAILED";
      throw error;
    }
    if (typeof text !== "string") {
      const error = new Error("value is not JSON-serializable");
      error.code = "JSON_STRINGIFY_FAILED";
      throw error;
    }
    const payloadBytes = Buffer.byteLength(text, "utf8");
    if (payloadBytes <= chunkThreshold && payloadBytes <= NATIVE_MAX_BYTES) {
      return [encodeNativeJsonFrame(text)];
    }
    const transfer = chunkPayload(value, {
      maxChunkBytes: HOST_CHUNK_BYTES,
      maxFrameBytes: NATIVE_MAX_BYTES,
    });
    return transfer.chunks.map((chunk) => encodeNativeFrame(chunk));
  }

  function flushOutputQueue() {
    while (!outputBlocked && outputQueue.length > 0) {
      const bytes = outputQueue.shift();
      outputQueueBytes -= bytes.length;
      try {
        if (!stdout.write(bytes)) outputBlocked = true;
      } catch (error) {
        emit("error", "native_write_failed", { code: errorCode(error) });
        outputQueue.length = 0;
        outputQueueBytes = 0;
        return;
      }
    }
  }

  function writeNative(value) {
    if (nativeClosed || stdout.destroyed || stdout.writableEnded) return false;
    let encodedFrames;
    try {
      encodedFrames = encodeNativeFrames(value);
    } catch (error) {
      emit("error", "native_encode_failed", {
        type: isObject(value) ? String(value.type) : "unknown",
        code: errorCode(error),
      });
      return false;
    }
    try {
      for (const bytes of encodedFrames) {
        if (outputBlocked || outputQueue.length > 0) {
          if (outputQueueBytes + bytes.length > MAX_OUTPUT_QUEUE_BYTES) {
            emit("error", "native_output_overflow", {
              queuedBytes: outputQueueBytes,
              frameBytes: bytes.length,
            });
            closeNative("output_backpressure");
            return false;
          }
          outputQueue.push(bytes);
          outputQueueBytes += bytes.length;
        } else if (!stdout.write(bytes)) {
          outputBlocked = true;
        }
      }
    } catch (error) {
      emit("error", "native_write_failed", { code: errorCode(error) });
      return false;
    }
    return true;
  }

  const onStdoutDrain = () => {
    outputBlocked = false;
    flushOutputQueue();
  };
  const onStdoutError = (error) => {
    emit("error", "native_stdout_error", { code: errorCode(error) });
    closeNative("stdout_error");
  };
  stdout.on("drain", onStdoutDrain);
  stdout.on("error", onStdoutError);

  // -------------------------------------------------------------------------
  // Requests
  // -------------------------------------------------------------------------

  function clearRecordTimer(record) {
    if (record.timer !== null) {
      timers.clearTimeout(record.timer);
      record.timer = null;
    }
  }

  function settleRecord(record, { reason, cancelExtension = false, clientFrame = null }) {
    if (!inflight.has(record.wireId)) return;
    inflight.delete(record.wireId);
    record.client.requests.delete(record.localId);
    clearRecordTimer(record);
    if (cancelExtension) {
      writeNative({ v: 1, type: "cancel", id: record.wireId, reason });
    }
    if (clientFrame !== null) sendToClient(record.client, clientFrame);
    emit("info", "request_settled", {
      id: record.wireId,
      reason,
      durationMs: Date.now() - record.startedAt,
    });
  }

  function deliverTerminal(record, clientFrame, stage) {
    inflight.delete(record.wireId);
    record.client.requests.delete(record.localId);
    clearRecordTimer(record);
    const delivered = sendToClient(record.client, clientFrame);
    if (
      delivered ||
      record.client.closed ||
      record.client.socket.destroyed ||
      record.client.socket.writableEnded
    ) {
      writeNative({ v: 1, type: "ack", id: record.wireId, terminal: true });
    } else {
      // The client socket is still open but the write failed. Keep the
      // extension's terminal copy instead of discarding the only copy, and ack
      // it when the client connection finally closes.
      record.client.unackedTerminals.add(record.wireId);
      emit("warn", "terminal_undelivered", { id: record.wireId, stage });
    }
    emit("info", "request_terminal", {
      id: record.wireId,
      stage,
      durationMs: Date.now() - record.startedAt,
    });
  }

  function ackOrphan(wireId) {
    if (typeof wireId === "string" && wireId.length > 0) {
      writeNative({ v: 1, type: "ack", id: wireId, terminal: true });
    }
  }

  function onDeadline(record) {
    record.timer = null;
    settleRecord(record, {
      reason: "timeout",
      cancelExtension: true,
      clientFrame: {
        v: 1,
        type: "error",
        id: record.localId,
        code: "timeout",
        message: "request deadline exceeded",
      },
    });
  }

  function failAllPending(code, message) {
    for (const record of [...inflight.values()]) {
      inflight.delete(record.wireId);
      record.client.requests.delete(record.localId);
      clearRecordTimer(record);
      sendToClient(record.client, { v: 1, type: "error", id: record.localId, code, message });
      emit("warn", "request_failed", {
        id: record.wireId,
        code,
        durationMs: Date.now() - record.startedAt,
      });
    }
  }

  // -------------------------------------------------------------------------
  // Native input (browser -> host)
  // -------------------------------------------------------------------------

  function handleHello(frame) {
    const check = validateBridgeFrame(frame);
    if (!check.ok) {
      emit("warn", "hello_rejected", { code: check.error });
      return;
    }
    const previousInstance = extensionInstanceId;
    extensionInstanceId = frame.instanceId;
    extensionReady = true;

    const reported = new Set(Array.isArray(frame.inflight) ? frame.inflight : []);
    const resume = [];
    for (const record of [...inflight.values()]) {
      if (reported.has(record.wireId)) {
        resume.push(record.wireId);
      } else {
        settleRecord(record, {
          reason: "extension_state_lost",
          clientFrame: {
            v: 1,
            type: "error",
            id: record.localId,
            code: "extension_state_lost",
            message: "extension no longer tracks this request",
          },
        });
      }
    }

    writeNative({
      v: 1,
      type: "welcome",
      bridgeId,
      protocol: PROTOCOL_VERSION,
      maxInflight,
      resume,
    });
    emit("info", "extension_hello", {
      instanceId: frame.instanceId,
      reconnect: previousInstance !== null,
      reportedInflight: reported.size,
      resumed: resume.length,
    });
  }

  function routeExtensionFrame(frame) {
    const check = validateBridgeFrame(frame);
    if (!check.ok) {
      emit("warn", "extension_frame_rejected", {
        type: String(frame.type),
        code: check.error,
        id: typeof frame.id === "string" ? frame.id : undefined,
      });
      const record = typeof frame.id === "string" ? inflight.get(frame.id) : undefined;
      if (record) {
        settleRecord(record, {
          reason: "protocol_mismatch",
          clientFrame: {
            v: 1,
            type: "error",
            id: record.localId,
            code: "protocol_mismatch",
            message: "extension sent an invalid frame",
          },
        });
      }
      return;
    }

    if (frame.type === "error" && frame.id === undefined) {
      // An unscoped error cannot be correlated with one request. Fail every
      // pending request with the typed code instead of letting each one run
      // until its deadline.
      emit("warn", "extension_error_unscoped", { code: frame.code });
      failAllPending(
        frame.code,
        typeof frame.message === "string" && frame.message.length > 0
          ? frame.message
          : "extension reported an error",
      );
      return;
    }

    if (frame.type === "ping") {
      const pong = { v: 1, type: "pong" };
      if (frame.id !== undefined) pong.id = frame.id;
      writeNative(pong);
      return;
    }
    if (frame.type === "pong" || frame.type === "ack" || frame.type === "welcome") {
      emit("debug", "extension_frame_ignored", { type: frame.type });
      return;
    }

    const record = frame.id === undefined ? undefined : inflight.get(frame.id);
    if (frame.type === "progress") {
      if (!record) return; // late or unknown progress is dropped
      const forwarded = { v: 1, type: "progress", id: record.localId, state: frame.state };
      if (frame.seq !== undefined) forwarded.seq = frame.seq;
      if (frame.detail !== undefined) forwarded.detail = frame.detail;
      sendToClient(record.client, forwarded);
      return;
    }

    if (frame.type === "result") {
      if (!record) {
        ackOrphan(frame.id);
        emit("debug", "late_terminal_acked", { id: frame.id, stage: "result" });
        return;
      }
      deliverTerminal(record, { v: 1, type: "result", id: record.localId, result: frame.result }, "result");
      return;
    }

    if (frame.type === "error") {
      if (!record) {
        ackOrphan(frame.id);
        emit("debug", "late_terminal_acked", { id: frame.id, stage: "error" });
        return;
      }
      const forwarded = { v: 1, type: "error", id: record.localId, code: frame.code };
      if (frame.message !== undefined) forwarded.message = frame.message;
      if (frame.detail !== undefined) forwarded.detail = frame.detail;
      deliverTerminal(record, forwarded, "error");
      return;
    }

    if (frame.type === "cancelled" || frame.type === "cancel") {
      if (!record) {
        ackOrphan(frame.id);
        emit("debug", "late_terminal_acked", { id: frame.id, stage: frame.type });
        return;
      }
      const forwarded = { v: 1, type: frame.type, id: record.localId };
      if (frame.reason !== undefined) forwarded.reason = frame.reason;
      deliverTerminal(record, forwarded, frame.type);
    }
  }

  function handleNativeFrame(frame) {
    if (!isObject(frame) || frame.type === undefined) {
      emit("warn", "native_frame_rejected", { code: "bad_request" });
      return;
    }
    if (frame.type === "hello") {
      handleHello(frame);
      return;
    }
    if (ROUTED_EXTENSION_TYPES.includes(frame.type)) {
      routeExtensionFrame(frame);
      return;
    }
    emit("debug", "native_frame_ignored", { type: String(frame.type) });
  }

  const incomingReassembler = createReassembler({
    maxTotalBytes: NATIVE_BROWSER_MAX_BYTES,
    onError: (error) => emit("warn", "native_reassembly_failed", { code: errorCode(error) }),
  });

  const decoder = createNativeFrameDecoder({
    maxFrameBytes: NATIVE_BROWSER_MAX_BYTES,
    onError: (error) => emit("warn", "native_frame_invalid", { code: errorCode(error) }),
  });

  function onStdinData(chunk) {
    if (nativeClosed) return;
    const bytes = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
    let frames;
    try {
      frames = decoder.push(bytes);
    } catch (error) {
      emit("error", "native_stream_corrupt", { code: errorCode(error) });
      closeNative("corrupt_stream");
      return;
    }
    for (const frame of frames) {
      if (isObject(frame) && frame.type === "chunk") {
        let value;
        try {
          value = incomingReassembler.accept(frame);
        } catch (error) {
          emit("warn", "native_reassembly_failed", { code: errorCode(error) });
          continue;
        }
        if (value !== undefined) handleNativeFrame(value);
      } else {
        handleNativeFrame(frame);
      }
    }
  }

  const onStdinEnd = () => closeNative("stdin_end");
  const onStdinError = (error) => {
    emit("error", "native_stdin_error", { code: errorCode(error) });
    closeNative("stdin_error");
  };

  function attachNativeInput() {
    stdin.on("data", onStdinData);
    stdin.on("end", onStdinEnd);
    stdin.on("close", onStdinEnd);
    stdin.on("error", onStdinError);
  }

  function detachNativeInput() {
    stdin.off?.("data", onStdinData);
    stdin.off?.("end", onStdinEnd);
    stdin.off?.("close", onStdinEnd);
    stdin.off?.("error", onStdinError);
  }

  function closeNative(reason) {
    if (nativeClosed) return;
    nativeClosed = true;
    extensionReady = false;
    emit("info", "native_closed", { reason });
    failAllPending("extension_state_lost", "extension disconnected");
    void stop(reason);
  }

  // -------------------------------------------------------------------------
  // UDS clients
  // -------------------------------------------------------------------------

  function sendToClient(client, frame) {
    if (!client || client.closed || client.socket.destroyed || client.socket.writableEnded) {
      return false;
    }
    let line;
    try {
      line = `${JSON.stringify(frame)}\n`;
    } catch (error) {
      emit("warn", "uds_encode_failed", { type: String(frame?.type), code: errorCode(error) });
      return false;
    }
    if (Buffer.byteLength(line, "utf8") > maxUdsFrameBytes) {
      emit("warn", "uds_frame_too_large", { type: String(frame?.type), bytes: Buffer.byteLength(line) });
      return false;
    }
    try {
      client.socket.write(line);
      return true;
    } catch (error) {
      emit("warn", "uds_write_failed", { code: errorCode(error) });
      return false;
    }
  }

  function sendError(client, id, code, message, detail) {
    const frame = { v: 1, type: "error", code };
    if (typeof id === "string" && id.length > 0) frame.id = id;
    if (typeof message === "string" && message.length > 0) frame.message = message;
    if (detail !== undefined) frame.detail = detail;
    return sendToClient(client, frame);
  }

  function closeClient(client, code, message) {
    if (client.closed) return;
    if (code !== undefined) sendError(client, undefined, code, message);
    client.closed = true;
    if (client.authTimer !== null) {
      timers.clearTimeout(client.authTimer);
      client.authTimer = null;
    }
    try {
      client.socket.end();
    } catch {
      // already gone
    }
    const destroyTimer = timers.setTimeout(() => client.socket.destroy(), 2000);
    destroyTimer.unref?.();
  }

  function onClientClosed(client) {
    clients.delete(client);
    if (client.authTimer !== null) {
      timers.clearTimeout(client.authTimer);
      client.authTimer = null;
    }
    client.closed = true;
    client.chunks.length = 0;
    client.bufferedBytes = 0;
    for (const record of [...client.requests.values()]) {
      settleRecord(record, { reason: "client_disconnected", cancelExtension: true });
    }
    client.requests.clear();
    for (const wireId of client.unackedTerminals) ackOrphan(wireId);
    client.unackedTerminals.clear();
    emit("info", "client_closed", { client: client.index });
  }

  function countJobRecords(records) {
    let count = 0;
    for (const record of records) {
      if (JOB_METHODS.has(record.method)) count += 1;
    }
    return count;
  }

  function handleRequest(client, frame) {
    const candidate = { v: 1, type: "request", id: frame.id, method: frame.method, params: frame.params };
    if (frame.deadlineMs !== undefined) candidate.deadlineMs = frame.deadlineMs;
    const check = validateBridgeFrame(candidate);
    if (!check.ok) {
      sendError(client, typeof frame.id === "string" ? frame.id : undefined, check.error, check.message);
      return;
    }
    if (client.requests.has(frame.id)) {
      sendError(client, frame.id, "busy", "duplicate request id");
      return;
    }
    if (!extensionReady) {
      sendError(client, frame.id, "extension_disconnected", "extension is not connected");
      return;
    }
    if (client.requests.size >= maxInflightPerClient) {
      sendError(client, frame.id, "busy", "too many in-flight requests for this client");
      return;
    }
    if (inflight.size >= maxInflight) {
      sendError(client, frame.id, "busy", "too many in-flight requests");
      return;
    }
    if (JOB_METHODS.has(frame.method)) {
      if (countJobRecords(client.requests.values()) >= clientJobInflightLimit) {
        sendError(client, frame.id, "busy", "too many in-flight job requests for this client");
        return;
      }
      if (countJobRecords(inflight.values()) >= jobInflightLimit) {
        sendError(client, frame.id, "busy", "too many in-flight job requests");
        return;
      }
    }

    const now = Date.now();
    const deadlineMs = normalizeDeadline(frame.deadlineMs, defaultDeadlineMs);
    const record = {
      wireId: `r${(wireSeq += 1)}`,
      localId: frame.id,
      method: frame.method,
      client,
      startedAt: now,
      deadlineAt: now + deadlineMs,
      timer: null,
    };
    inflight.set(record.wireId, record);
    client.requests.set(record.localId, record);

    const remaining = Math.max(1, Math.min(TIMEOUTS.hardCeiling, record.deadlineAt - Date.now()));
    const forwarded = writeNative({
      v: 1,
      type: "request",
      id: record.wireId,
      method: frame.method,
      params: frame.params,
      deadlineMs: remaining,
    });
    if (!forwarded) {
      settleRecord(record, {
        reason: "extension_disconnected",
        clientFrame: {
          v: 1,
          type: "error",
          id: record.localId,
          code: "extension_disconnected",
          message: "extension is not connected",
        },
      });
      return;
    }

    record.timer = timers.setTimeout(() => onDeadline(record), deadlineMs);
    record.timer?.unref?.();
    emit("info", "request_forwarded", {
      id: record.wireId,
      method: frame.method,
      deadlineMs,
    });
  }

  function handleClientFrame(client, frame) {
    if (!isObject(frame) || frame.v !== PROTOCOL_VERSION) {
      closeClient(client, "bad_frame", "frame must be an object with v:1");
      return;
    }

    if (!client.authed) {
      if (frame.type !== "auth") {
        closeClient(client, "unauthorized", "auth frame required first");
        return;
      }
      const provided = typeof frame.token === "string" ? frame.token : "";
      if (provided.length > maxTokenBytes || !constantTimeEqual(provided, token)) {
        closeClient(client, "unauthorized", "invalid token");
        emit("warn", "client_unauthorized", { client: client.index });
        return;
      }
      client.authed = true;
      if (client.authTimer !== null) {
        timers.clearTimeout(client.authTimer);
        client.authTimer = null;
      }
      sendToClient(client, {
        v: 1,
        type: "auth_ok",
        protocol: PROTOCOL_VERSION,
        maxInflight,
        maxInflightPerClient,
        controlReserveSlots,
      });
      emit("info", "client_authorized", { client: client.index });
      return;
    }

    switch (frame.type) {
      case "request":
        handleRequest(client, frame);
        return;
      case "cancel": {
        if (typeof frame.id !== "string") {
          sendError(client, undefined, "bad_request", "cancel requires an id");
          return;
        }
        const record = client.requests.get(frame.id);
        if (record) {
          // `soft_wait` is a reserved reason: the caller stopped waiting, so
          // close this request but let the extension keep the job running.
          const requestedReason = typeof frame.reason === "string" ? frame.reason : "client_cancel";
          const cancelReason = requestedReason === SOFT_RELEASE_REASON ? SOFT_RELEASE_REASON : "client_cancel";
          settleRecord(record, {
            reason: cancelReason,
            cancelExtension: true,
            clientFrame: {
              v: 1,
              type: "cancelled",
              id: record.localId,
              reason: requestedReason,
            },
          });
        }
        return;
      }
      case "ping":
        sendToClient(client, { v: 1, type: "pong" });
        return;
      case "auth":
        sendError(client, undefined, "bad_request", "already authenticated");
        return;
      default:
        sendError(client, frame.id, "bad_request", `unsupported frame type: ${String(frame.type)}`);
    }
  }

  function drainClientLines(client) {
    while (!client.closed) {
      let newlineChunk = -1;
      let newlineOffset = -1;
      for (let index = 0; index < client.chunks.length; index += 1) {
        const found = client.chunks[index].indexOf(0x0a);
        if (found !== -1) {
          newlineChunk = index;
          newlineOffset = found;
          break;
        }
      }
      if (newlineChunk === -1) {
        if (client.bufferedBytes > maxUdsFrameBytes) {
          closeClient(client, "frame_too_large", "frame exceeds the UDS size cap");
        }
        return;
      }

      let line;
      if (newlineChunk === 0) {
        line = client.chunks[0].subarray(0, newlineOffset);
        const rest = client.chunks[0].subarray(newlineOffset + 1);
        if (rest.length > 0) client.chunks[0] = rest;
        else client.chunks.shift();
        client.bufferedBytes -= newlineOffset + 1;
      } else {
        const parts = [];
        for (let index = 0; index < newlineChunk; index += 1) parts.push(client.chunks[index]);
        parts.push(client.chunks[newlineChunk].subarray(0, newlineOffset));
        line = Buffer.concat(parts);
        const rest = client.chunks[newlineChunk].subarray(newlineOffset + 1);
        client.chunks.splice(0, newlineChunk + 1);
        if (rest.length > 0) client.chunks.unshift(rest);
        client.bufferedBytes -= line.length + 1;
      }

      if (line.length === 0) continue;
      if (line.length > maxUdsFrameBytes) {
        closeClient(client, "frame_too_large", "frame exceeds the UDS size cap");
        return;
      }
      let text = line.toString("utf8");
      if (text.endsWith("\r")) text = text.slice(0, -1);
      let frame;
      try {
        frame = JSON.parse(text);
      } catch {
        closeClient(client, "bad_frame", "frame is not valid JSON");
        return;
      }
      handleClientFrame(client, frame);
    }
  }

  function handleConnection(socket) {
    if (clients.size >= maxConnections) {
      try {
        socket.end(`${JSON.stringify({ v: 1, type: "error", code: "busy", message: "too many connections" })}\n`);
      } catch {
        // peer already gone
      }
      const destroyTimer = timers.setTimeout(() => socket.destroy(), 2000);
      destroyTimer.unref?.();
      emit("warn", "connection_rejected", { reason: "max_connections" });
      return;
    }

    const client = {
      index: (clientSeq += 1),
      socket,
      authed: false,
      closed: false,
      chunks: [],
      bufferedBytes: 0,
      requests: new Map(),
      unackedTerminals: new Set(),
      authTimer: null,
    };
    clients.add(client);
    emit("debug", "client_connected", { client: client.index });

    client.authTimer = timers.setTimeout(() => {
      client.authTimer = null;
      if (!client.authed) closeClient(client, "unauthorized", "auth timeout");
    }, authTimeoutMs);
    client.authTimer?.unref?.();

    socket.on("data", (chunk) => {
      if (client.closed) return;
      const bytes = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      if (bytes.length === 0) return;
      client.chunks.push(bytes);
      client.bufferedBytes += bytes.length;
      drainClientLines(client);
    });
    socket.on("error", (error) => {
      emit("debug", "client_socket_error", { client: client.index, code: errorCode(error) });
    });
    socket.on("close", () => onClientClosed(client));
  }

  // -------------------------------------------------------------------------
  // Server lifecycle
  // -------------------------------------------------------------------------

  function probeSocket(path, timeoutMs) {
    return new Promise((resolve) => {
      const probe = connectNet(path);
      const timer = timers.setTimeout(() => {
        probe.destroy();
        resolve(false);
      }, timeoutMs);
      timer.unref?.();
      probe.once("connect", () => {
        timers.clearTimeout(timer);
        probe.destroy();
        resolve(true);
      });
      probe.once("error", () => {
        timers.clearTimeout(timer);
        probe.destroy();
        resolve(false);
      });
    });
  }

  async function removeStaleSocket(path) {
    let stats;
    try {
      stats = await lstat(path);
    } catch (error) {
      if (errorCode(error) === "ENOENT") return;
      throw error;
    }
    if (!stats.isSocket()) {
      throw new Error(`refusing to replace non-socket path: ${path}`);
    }
    if (await probeSocket(path, probeTimeoutMs)) {
      throw new Error(`another bridge host is already listening at ${path}`);
    }
    await unlink(path);
    emit("info", "stale_socket_removed", {});
  }

  async function unlinkOwnSocket() {
    if (socketStat === null) return;
    try {
      const current = await lstat(socketPath);
      if (current.dev === socketStat.dev && current.ino === socketStat.ino) {
        await unlink(socketPath);
      } else {
        emit("warn", "socket_not_ours", {});
      }
    } catch (error) {
      if (errorCode(error) !== "ENOENT") {
        emit("warn", "socket_unlink_failed", { code: errorCode(error) });
      }
    }
    socketStat = null;
  }

  async function doStop(reason) {
    emit("info", "host_stopping", { reason });
    for (const record of [...inflight.values()]) {
      inflight.delete(record.wireId);
      record.client.requests.delete(record.localId);
      clearRecordTimer(record);
      writeNative({ v: 1, type: "cancel", id: record.wireId, reason: "shutdown" });
      sendToClient(record.client, {
        v: 1,
        type: "error",
        id: record.localId,
        code: "cancelled",
        message: "bridge host shutting down",
      });
    }

    const closePromise = server ? new Promise((resolve) => server.close(() => resolve())) : Promise.resolve();

    for (const client of [...clients]) {
      client.closed = true;
      if (client.authTimer !== null) {
        timers.clearTimeout(client.authTimer);
        client.authTimer = null;
      }
      try {
        client.socket.end();
      } catch {
        // already gone
      }
      const destroyTimer = timers.setTimeout(() => client.socket.destroy(), 2000);
      destroyTimer.unref?.();
    }
    clients.clear();

    // Let queued error frames flush; force-close anything still open after a
    // short grace period so shutdown is always bounded.
    const graceTimer = timers.setTimeout(() => server?.closeAllConnections?.(), 1000);
    graceTimer.unref?.();
    await closePromise;
    timers.clearTimeout(graceTimer);
    server = null;
    await unlinkOwnSocket();

    detachNativeInput();
    stdout.off?.("drain", onStdoutDrain);
    stdout.off?.("error", onStdoutError);
    nativeClosed = true;
    extensionReady = false;
    outputQueue.length = 0;
    outputQueueBytes = 0;
    emit("info", "host_stopped", { reason });
    closedResolve?.();
  }

  function stop(reason = "stop") {
    if (stopPromise !== null) return stopPromise;
    stopped = true;
    stopPromise = doStop(reason);
    return stopPromise;
  }

  async function closeServer() {
    const current = server;
    server = null;
    if (current === null) return;
    await new Promise((resolve) => {
      try {
        current.close(() => resolve());
      } catch {
        resolve();
      }
    });
    try {
      current.closeAllConnections?.();
    } catch {
      // best effort
    }
  }

  /** Release every resource acquired before a startup step failed. */
  async function cleanupFailedStartup({ listening }) {
    detachNativeInput();
    stdout.off?.("drain", onStdoutDrain);
    stdout.off?.("error", onStdoutError);
    await closeServer();
    if (listening) {
      if (socketStat !== null) {
        await unlinkOwnSocket();
      } else {
        try {
          await unlink(socketPath);
        } catch (error) {
          if (errorCode(error) !== "ENOENT") {
            emit("warn", "socket_unlink_failed", { code: errorCode(error) });
          }
        }
      }
    }
    nativeClosed = true;
    extensionReady = false;
    outputQueue.length = 0;
    outputQueueBytes = 0;
    closedResolve?.();
  }

  // -------------------------------------------------------------------------
  // Startup
  // -------------------------------------------------------------------------

  let listening = false;
  try {
    await mkdir(runtimeDir, { recursive: true, mode: 0o700 });
    await chmod(runtimeDir, 0o700);
    await removeStaleSocket(socketPath);

    const serverFactory = options.createServer ?? createNetServer;
    server = serverFactory(handleConnection);
    await new Promise((resolve, reject) => {
      const onError = (error) => {
        server.off("listening", onListening);
        reject(error);
      };
      const onListening = () => {
        server.off("error", onError);
        resolve();
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(socketPath);
    });
    listening = true;
    server.on("error", (error) => {
      emit("error", "uds_server_error", { code: errorCode(error) });
    });
    // Record the inode before any later step can fail so cleanup unlinks only
    // the socket this process created.
    socketStat = await lstat(socketPath);
    await chmod(socketPath, 0o600);
  } catch (error) {
    await cleanupFailedStartup({ listening });
    throw error;
  }

  if (stopped) {
    // stdin ended while the server was starting.
    await unlinkOwnSocket();
    await closeServer();
    closedResolve?.();
    return {
      socketPath,
      runtimeDir,
      bridgeId,
      stop,
      whenClosed,
      stats: () => ({ inflight: 0, clients: 0, extensionReady: false, socketPath }),
    };
  }

  attachNativeInput();
  emit("info", "host_started", {
    bridgeId,
    maxInflight,
    maxInflightPerClient,
    controlReserveSlots,
    jobInflightLimit,
    maxConnections,
  });

  return {
    socketPath,
    runtimeDir,
    bridgeId,
    stop,
    whenClosed,
    stats: () => ({
      inflight: inflight.size,
      clients: clients.size,
      extensionReady,
      socketPath,
    }),
  };
}

// ---------------------------------------------------------------------------
// CLI entry
// ---------------------------------------------------------------------------

function findExtensionOrigin(argv) {
  for (const arg of argv.slice(1)) {
    if (typeof arg === "string" && arg.startsWith("chrome-extension://")) return arg;
  }
  return null;
}

function isMainModule() {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(entry);
  } catch {
    return false;
  }
}

function normalizeExtensionId(value) {
  if (typeof value !== "string") return "";
  return value
    .trim()
    .replace(/^chrome-extension:\/\//i, "")
    .replace(/\/.*$/, "")
    .toLowerCase();
}

function normalizeExtensionOrigin(value) {
  const id = normalizeExtensionId(value);
  return id.length === 0 ? null : `chrome-extension://${id}/`;
}

async function runMain() {
  const config = loadConfig();
  const nativeBrowser = process.env.GEMINI_ADVICE_NATIVE_BROWSER;
  if (nativeBrowser === "firefox") {
    const expectedGecko = process.env.GEMINI_ADVICE_FIREFOX_GECKO_ID ?? "";
    if (
      expectedGecko.length === 0 ||
      !process.argv.slice(1).includes(expectedGecko)
    ) {
      emitMain("error", "native_origin_rejected", {
        expected: expectedGecko.length > 0 ? expectedGecko : "(missing)",
      });
      process.exitCode = 2;
      return;
    }
  } else {
    const origin = findExtensionOrigin(process.argv);
    const pinnedId = normalizeExtensionId(config.extensionId);
    if (pinnedId.length > 0) {
      const expected = `chrome-extension://${pinnedId}/`;
      const normalized = normalizeExtensionOrigin(origin);
      if (normalized !== expected) {
        emitMain("error", "native_origin_rejected", { expected: pinnedId });
        process.exitCode = 2;
        return;
      }
    } else if (origin === null) {
      emitMain("warn", "native_origin_missing", {});
    }
  }

  const host = await startHost({ config });
  const shutdown = (signal) => {
    host.stop(signal).finally(() => process.exit(0));
  };
  process.once("SIGTERM", () => shutdown("SIGTERM"));
  process.once("SIGINT", () => shutdown("SIGINT"));
  await host.whenClosed;
  process.exit(0);
}

function emitMain(level, event, fields) {
  try {
    if (typeof log === "function") {
      log(event, { level, ...fields });
    } else if (log && typeof log[level] === "function") {
      log[level](event, fields);
    }
  } catch {
    // stderr logging is best effort
  }
}

async function runNativeHost() {
  try {
    await runMain();
  } catch (error) {
    emitMain("error", "host_crashed", { code: errorCode(error), message: String(error?.message ?? "") });
    process.exitCode = 1;
    // Startup may have failed with the browser's stdin pipe still open; do not
    // let that handle keep a crashed host alive.
    try {
      process.stdin.pause();
      process.stdin.destroy?.();
    } catch {
      // best effort
    }
  }
}

export { runNativeHost };

if (isMainModule()) {
  void runNativeHost();
}
