// extension/lib/bridge.js
//
// Native-messaging client for the MV3 service worker.
//
// `runtime.connectNative(hostName)` starts the native host and returns a Port.
// Chromium deserializes the host's length-prefixed native frames into plain JS
// values before they reach `port.onMessage`, so this module never re-encodes
// port messages: it validates objects with protocol.js, reassembles chunk
// frames with framing.js, and posts plain objects back with `port.postMessage`.
// Outbound frames above NATIVE_MAX_CHUNK are split with chunkPayload() for
// symmetry with the host, even though the browser->host cap is 64 MiB.
//
// The bridge is deliberately not a reconnect loop. A dead port is reported
// once through `callbacks.onDisconnect` and `onStateChange`, and background.js
// decides when to call `connect()` again (an alarm or a browser event). Every
// send is synchronous and throws a typed BridgeError when the port is gone, so
// no caller can wait forever on a dead transport.

import {
  NATIVE_MAX_BYTES,
  chunkPayload,
  createReassembler,
} from "./framing.js";
import {
  MAX_INFLIGHT,
  MAX_WS_FRAME,
  NATIVE_MAX_CHUNK,
  PROTOCOL_VERSION,
  byteLengthUtf8,
  isObject,
  validateBridgeFrame,
} from "./protocol.js";

/** Connection states reported by `state` and `onStateChange`. */
export const BRIDGE_STATES = Object.freeze({
  CONNECTING: "connecting",
  CONNECTED: "connected",
  DISCONNECTED: "disconnected",
});

/** Default native host name, matching the installed host manifest. */
export const DEFAULT_HOST_NAME = "com.gemini.advice";

/** Default extension version sent in hello. */
export const DEFAULT_EXTENSION_VERSION = "0.2.0";

/**
 * Concurrent host requests allowed before a welcome says otherwise. Matches
 * the native host/config default (three prompt slots plus control headroom).
 */
export const DEFAULT_MAX_INFLIGHT = 8;

/** Protocol validator's upper bound for welcome.maxInflight. */
export const MAX_INFLIGHT_LIMIT = MAX_INFLIGHT;

/** hello.inflight is capped by the protocol validator at this many ids. */
export const MAX_INFLIGHT_IDS = 1000;

/** Default ping interval when `keepalive: true` is passed. */
export const DEFAULT_KEEPALIVE_MS = 20_000;

/** One-shot handshake watchdog; 0 or null disables it. */
export const DEFAULT_HANDSHAKE_TIMEOUT_MS = 15_000;

const REQUEST_ID_RE = /^[\x21-\x7e]{1,128}$/;

/**
 * Typed bridge failure. `code` is a protocol ERROR_CODES value where one
 * applies (`bridge_down`, `bad_request`, `protocol_mismatch`, `busy`,
 * `timeout`, `internal_error`), so callers can branch on it without parsing
 * messages.
 */
export class BridgeError extends Error {
  constructor(code, message, { cause, fatal = false } = {}) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "BridgeError";
    this.code = typeof code === "string" && code.length > 0 ? code : "internal_error";
    this.fatal = fatal;
  }
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function assertNonEmptyString(value, name, max = Number.MAX_SAFE_INTEGER) {
  if (typeof value !== "string" || value.length === 0 || value.length > max) {
    throw new TypeError(`${name} must be a non-empty string of at most ${max} characters`);
  }
  return value;
}

function normalizeProtocols(value) {
  const list = value === undefined ? [PROTOCOL_VERSION] : value;
  if (!Array.isArray(list) || list.length === 0) {
    throw new TypeError("protocols must be a non-empty array of protocol versions");
  }
  const out = [];
  for (const item of list) {
    if (!Number.isSafeInteger(item) || item < 1) {
      throw new TypeError("protocols entries must be positive integers");
    }
    if (!out.includes(item)) out.push(item);
  }
  return Object.freeze(out);
}

function normalizeCallbacks(value) {
  if (value === undefined || value === null) return Object.freeze({});
  if (!isObject(value)) throw new TypeError("callbacks must be an object");
  const out = {};
  for (const [name, callback] of Object.entries(value)) {
    if (callback === undefined) continue;
    if (typeof callback !== "function") {
      throw new TypeError(`callbacks.${name} must be a function`);
    }
    out[name] = callback;
  }
  return Object.freeze(out);
}

function normalizeKeepalive(value) {
  if (value === undefined || value === null || value === false) return null;
  if (value === true) {
    return Object.freeze({ intervalMs: DEFAULT_KEEPALIVE_MS, frame: null, start: null });
  }
  if (typeof value === "function") {
    return Object.freeze({ intervalMs: 0, frame: null, start: value });
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value <= 0) {
      throw new TypeError("keepalive interval must be a positive number of milliseconds");
    }
    return Object.freeze({ intervalMs: value, frame: null, start: null });
  }
  if (isObject(value)) {
    const intervalMs = value.intervalMs ?? DEFAULT_KEEPALIVE_MS;
    if (!Number.isFinite(intervalMs) || intervalMs <= 0) {
      throw new TypeError("keepalive.intervalMs must be a positive number of milliseconds");
    }
    const frame = value.frame ?? null;
    if (frame !== null && typeof frame !== "function" && !isObject(frame)) {
      throw new TypeError("keepalive.frame must be a frame object or a function returning one");
    }
    if (value.start !== undefined && typeof value.start !== "function") {
      throw new TypeError("keepalive.start must be a function");
    }
    return Object.freeze({ intervalMs, frame, start: value.start ?? null });
  }
  throw new TypeError("keepalive must be a boolean, number, function, or object");
}

function normalizeInflightIds(value) {
  const items =
    value instanceof Set ? [...value] : Array.isArray(value) ? value : [];
  const out = [];
  const seen = new Set();
  for (const item of items) {
    if (typeof item !== "string" || !REQUEST_ID_RE.test(item) || seen.has(item)) continue;
    seen.add(item);
    out.push(item);
    if (out.length >= MAX_INFLIGHT_IDS) break;
  }
  return out;
}

/**
 * Clamp a welcome maxInflight to the protocol range. The host is authoritative
 * once it speaks, but a malformed or missing value must never disable the cap
 * or make it unbounded: fall back to DEFAULT_MAX_INFLIGHT (the config/host
 * default) and never exceed MAX_INFLIGHT_LIMIT.
 */
function normalizeMaxInflight(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return DEFAULT_MAX_INFLIGHT;
  return Math.min(MAX_INFLIGHT_LIMIT, Math.max(1, Math.trunc(value)));
}

function detectBrowserLabel() {
  const nav = globalThis.navigator;
  const ua = nav !== undefined && typeof nav.userAgent === "string" ? nav.userAgent : "";
  if (ua.length === 0) return "unknown";
  if (/\bFirefox\//.test(ua)) return "firefox";
  if (/\bEdg\//.test(ua)) return "edge";
  if (/\bOPR\//.test(ua)) return "opera";
  if (/\bNode\.js\//.test(ua)) return "node";
  if (/\bChrome\//.test(ua) || /\bChromium\//.test(ua)) return "chromium";
  if (/\bSafari\//.test(ua)) return "safari";
  return "unknown";
}

function readLastError(runtime) {
  try {
    const lastError = runtime?.lastError;
    if (!lastError) return null;
    const message = typeof lastError.message === "string" ? lastError.message : String(lastError);
    return message.length > 0 ? message : "native port disconnected";
  } catch {
    return null;
  }
}

function frameBytes(frame) {
  try {
    return byteLengthUtf8(JSON.stringify(frame));
  } catch {
    return Infinity;
  }
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

/**
 * Create and connect a native-messaging bridge.
 *
 * The factory connects immediately: it calls `runtime.connectNative(hostName)`
 * (synchronously, so it works from an MV3 event listener), attaches port
 * listeners, sends the hello frame and installs the optional keepalive and
 * handshake watchdog. A failed connect is reported through `onDisconnect` and
 * `onStateChange` instead of throwing, so the service worker keeps running.
 *
 * @param {object} options
 * @param {object} options.runtime Browser runtime API (`browser.runtime` /
 *   `chrome.runtime`); only `connectNative` and `lastError` are touched.
 * @param {string} [options.hostName] Native host name.
 * @param {boolean|number|Function|object} [options.keepalive] Optional liveness
 *   plumbing, never answer polling: `true` pings every 20 s, a number is a ping
 *   interval in ms, a function is started on connect and its return value is
 *   called on disconnect, and `{intervalMs, frame?, start?}` customizes both.
 * @param {string} [options.extensionVersion] Version reported in hello.
 * @param {string} options.instanceId Stable id of this extension instance;
 *   required because a fresh random id on every worker wake would break
 *   host-side resume.
 * @param {number[]} [options.protocols] Accepted wire protocol versions,
 *   sent in hello.caps and checked against welcome.protocol. Defaults to [1].
 * @param {object} [options.callbacks] Optional event sinks: `onRequest`,
 *   `onWelcome`, `onProgress`, `onResult`, `onError`, `onCancel`,
 *   `onCancelled`, `onAck`, `onPing`, `onPong`, `onHello`, `onFrame`,
 *   `onDisconnect`, `onProtocolError`, `onCallbackError`.
 * @param {Function} [options.onStateChange] Called with
 *   `{state, previous, connected, welcomed, reason, error?}` on transitions.
 * @param {Function} [options.getInflight] Returns the durable in-flight request
 *   ids (array or Set) at connect time, for hello.inflight.
 * @param {boolean} [options.releaseOnCancel] When true, a host `cancel` frame
 *   frees the inbound request slot before `onCancel` runs, because the host has
 *   already settled that request. Default false: a cancel alone does not
 *   release.
 * @param {number} [options.handshakeTimeoutMs] One-shot watchdog for a host
 *   that opens a port but never sends welcome; 0 disables it.
 * @returns {object} Bridge API (frozen).
 */
export function createNativeBridge(options = {}) {
  if (!isObject(options)) throw new TypeError("createNativeBridge: options must be an object");

  const {
    runtime,
    hostName = DEFAULT_HOST_NAME,
    keepalive,
    extensionVersion = DEFAULT_EXTENSION_VERSION,
    instanceId,
    protocols,
    callbacks,
    onStateChange,
    getInflight,
    releaseOnCancel = false,
    handshakeTimeoutMs = DEFAULT_HANDSHAKE_TIMEOUT_MS,
  } = options;

  if (!isObject(runtime) || typeof runtime.connectNative !== "function") {
    throw new TypeError("runtime.connectNative must be a function");
  }
  assertNonEmptyString(hostName, "hostName", 512);
  assertNonEmptyString(extensionVersion, "extensionVersion", 32);
  assertNonEmptyString(instanceId, "instanceId", 128);
  if (getInflight !== undefined && typeof getInflight !== "function") {
    throw new TypeError("getInflight must be a function");
  }
  if (typeof releaseOnCancel !== "boolean") {
    throw new TypeError("releaseOnCancel must be a boolean");
  }
  if (onStateChange !== undefined && typeof onStateChange !== "function") {
    throw new TypeError("onStateChange must be a function");
  }
  if (
    handshakeTimeoutMs !== null &&
    (typeof handshakeTimeoutMs !== "number" || !Number.isFinite(handshakeTimeoutMs) || handshakeTimeoutMs < 0)
  ) {
    throw new TypeError("handshakeTimeoutMs must be a finite number >= 0, or null");
  }

  const sinks = normalizeCallbacks(callbacks);
  const acceptedProtocols = normalizeProtocols(protocols);
  const keepaliveSpec = normalizeKeepalive(keepalive);

  let state = BRIDGE_STATES.DISCONNECTED;
  let port = null;
  let portHandlers = null;
  let welcomed = false;
  let bridgeId = null;
  let maxInflight = DEFAULT_MAX_INFLIGHT;
  let inflight = new Set();
  let keepaliveCleanup = null;
  let handshakeTimer = null;

  const reassembler = createReassembler({
    maxTotalBytes: MAX_WS_FRAME,
    format: "json",
  });

  // -------------------------------------------------------------------------
  // Event plumbing
  // -------------------------------------------------------------------------

  function emit(name, ...args) {
    const callback = sinks[name];
    if (typeof callback !== "function") return;
    try {
      callback(...args);
    } catch (error) {
      if (name === "onCallbackError") return;
      const reporter = sinks.onCallbackError;
      if (typeof reporter !== "function") return;
      try {
        reporter(error, name);
      } catch {
        // A failing error reporter must not break the native message pump.
      }
    }
  }

  function setState(next, detail = {}) {
    if (state === next) return;
    const previous = state;
    state = next;
    if (typeof onStateChange !== "function") return;
    try {
      onStateChange({
        state: next,
        previous,
        connected: port !== null,
        welcomed,
        ...detail,
      });
    } catch (error) {
      emit("onCallbackError", error, "onStateChange");
    }
  }

  function readProviderInflight() {
    if (typeof getInflight !== "function") return [];
    let value;
    try {
      value = getInflight();
    } catch (error) {
      emit("onCallbackError", error, "getInflight");
      return [];
    }
    return normalizeInflightIds(value);
  }

  // -------------------------------------------------------------------------
  // Timers (liveness plumbing only, never answer polling)
  // -------------------------------------------------------------------------

  function clearHandshakeTimer() {
    if (handshakeTimer === null) return;
    const timer = handshakeTimer;
    handshakeTimer = null;
    try {
      globalThis.clearTimeout?.(timer);
    } catch {
      // best effort
    }
  }

  function armHandshakeTimer() {
    clearHandshakeTimer();
    if (typeof handshakeTimeoutMs !== "number" || handshakeTimeoutMs <= 0) return;
    if (typeof globalThis.setTimeout !== "function") return;

    handshakeTimer = globalThis.setTimeout(() => {
      handshakeTimer = null;
      if (port === null || welcomed) return;
      closePort({
        reason: "handshake_timeout",
        error: new BridgeError(
          "timeout",
          `native host did not send welcome within ${handshakeTimeoutMs} ms`,
        ),
        fatal: false,
        report: true,
      });
    }, handshakeTimeoutMs);
    if (handshakeTimer && typeof handshakeTimer.unref === "function") handshakeTimer.unref();
  }

  function stopKeepalive() {
    const cleanup = keepaliveCleanup;
    keepaliveCleanup = null;
    if (typeof cleanup !== "function") return;
    try {
      cleanup();
    } catch (error) {
      emit("onCallbackError", error, "keepalive");
    }
  }

  function startKeepalive() {
    stopKeepalive();
    if (keepaliveSpec === null) return;

    if (typeof keepaliveSpec.start === "function") {
      try {
        const cleanup = keepaliveSpec.start(api);
        if (port === null) {
          // The keepalive callback disconnected synchronously; clean up now.
          if (typeof cleanup === "function") cleanup();
          return;
        }
        keepaliveCleanup = typeof cleanup === "function" ? cleanup : null;
      } catch (error) {
        emit("onCallbackError", error, "keepalive");
      }
      return;
    }

    if (typeof globalThis.setInterval !== "function") return;
    const timer = globalThis.setInterval(() => {
      if (port === null) {
        stopKeepalive();
        return;
      }
      try {
        const frame =
          typeof keepaliveSpec.frame === "function"
            ? keepaliveSpec.frame(api)
            : keepaliveSpec.frame ?? { v: PROTOCOL_VERSION, type: "ping" };
        send(frame);
      } catch {
        // A dead or rejected keepalive ping is not a reason to keep ticking.
        stopKeepalive();
      }
    }, keepaliveSpec.intervalMs);
    if (timer && typeof timer.unref === "function") timer.unref();
    keepaliveCleanup = () => {
      try {
        globalThis.clearInterval(timer);
      } catch {
        // best effort
      }
    };
  }

  // -------------------------------------------------------------------------
  // Port lifecycle
  // -------------------------------------------------------------------------

  /**
   * Remove the listeners this bridge attached to `target`, when the Port API
   * supports it. Detaching on every close keeps a dead port from holding the
   * bridge alive or delivering late frames after a reconnect.
   */
  function detachPortListeners(target) {
    const attached = portHandlers;
    if (attached === null || attached.port !== target) return;
    portHandlers = null;
    try {
      target.onMessage?.removeListener?.(attached.onMessage);
    } catch {
      // best effort
    }
    try {
      target.onDisconnect?.removeListener?.(attached.onDisconnect);
    } catch {
      // best effort
    }
  }

  function closePort({ reason, error = null, fatal = false, intentional = false, report = true }) {
    const closing = port;
    if (closing === null) return false;

    port = null;
    welcomed = false;
    bridgeId = null;
    clearHandshakeTimer();
    stopKeepalive();
    reassembler.reset();
    detachPortListeners(closing);

    try {
      closing.disconnect();
    } catch {
      // The port may already be gone; the state transition below still holds.
    }

    setState(BRIDGE_STATES.DISCONNECTED, { reason, error, fatal, intentional });
    if (report) {
      emit("onDisconnect", {
        reason,
        error,
        code: error instanceof BridgeError ? error.code : "bridge_down",
        fatal,
        intentional,
        hostName,
      });
    }
    return true;
  }

  function failClosed(error, frame) {
    const bridgeError =
      error instanceof BridgeError
        ? error
        : new BridgeError("internal_error", "bridge protocol failure", { cause: error });
    bridgeError.fatal = true;
    closePort({ reason: "protocol_error", error: bridgeError, fatal: true, report: true });
    emit("onProtocolError", bridgeError, frame);
  }

  function handlePortDisconnect(deadPort) {
    if (deadPort !== port) return; // already closed intentionally or replaced

    const lastError = readLastError(runtime);
    port = null;
    welcomed = false;
    bridgeId = null;
    clearHandshakeTimer();
    stopKeepalive();
    reassembler.reset();
    detachPortListeners(deadPort);

    const error = lastError === null ? null : new BridgeError("bridge_down", lastError);
    setState(BRIDGE_STATES.DISCONNECTED, { reason: "port_disconnected", error });
    emit("onDisconnect", {
      reason: "port_disconnected",
      error,
      code: error?.code ?? "bridge_down",
      fatal: false,
      intentional: false,
      hostName,
    });
  }

  // -------------------------------------------------------------------------
  // Outbound
  // -------------------------------------------------------------------------

  function postNative(value) {
    if (port === null) {
      throw new BridgeError("bridge_down", "native bridge is not connected");
    }
    try {
      port.postMessage(value);
    } catch (cause) {
      const error = new BridgeError("bridge_down", "native port rejected the message", { cause });
      closePort({ reason: "send_failed", error, fatal: false, report: true });
      throw error;
    }
  }

  function send(frame) {
    if (port === null) {
      throw new BridgeError("bridge_down", "native bridge is not connected");
    }
    if (!isObject(frame)) {
      throw new BridgeError("bad_request", "frame must be an object");
    }
    // Size the frame once and hand the result to the validator so a large
    // outbound request (for example with attachments) is not JSON-encoded and
    // UTF-8-measured twice.
    const bytes = frameBytes(frame);
    const validation = validateBridgeFrame(
      frame,
      Number.isFinite(bytes) ? { bytes } : undefined,
    );
    if (!validation.ok) {
      throw new BridgeError(validation.error, validation.message);
    }
    if (!Number.isFinite(bytes)) {
      throw new BridgeError("bad_request", "frame is not JSON-serializable");
    }

    if (bytes <= NATIVE_MAX_CHUNK) {
      postNative(frame);
      return { bytes, chunks: 1 };
    }

    let transfer;
    try {
      transfer = chunkPayload(frame, {
        maxChunkBytes: NATIVE_MAX_CHUNK,
        maxFrameBytes: NATIVE_MAX_BYTES,
      });
    } catch (cause) {
      throw new BridgeError("bad_request", "could not chunk outbound frame", { cause });
    }
    for (const chunk of transfer.chunks) postNative(chunk);
    return { bytes, chunks: transfer.totalChunks };
  }

  function sendHello() {
    const frame = {
      v: PROTOCOL_VERSION,
      type: "hello",
      instanceId,
      extensionVersion,
      browser: detectBrowserLabel(),
      inflight: [...inflight],
      caps: {
        protocols: [...acceptedProtocols],
        framing: "native-message-objects",
        inboundChunking: true,
        outboundChunking: true,
        maxChunkBytes: NATIVE_MAX_CHUNK,
      },
    };
    return send(frame);
  }

  function sendProgress({ id, state: progressState, seq, detail } = {}) {
    const frame = { v: PROTOCOL_VERSION, type: "progress", id, state: progressState };
    if (seq !== undefined) frame.seq = seq;
    if (detail !== undefined) frame.detail = detail;
    return send(frame);
  }

  function sendResult({ id, result } = {}) {
    return send({ v: PROTOCOL_VERSION, type: "result", id, result });
  }

  function sendError({ id, code, message, detail } = {}) {
    const frame = { v: PROTOCOL_VERSION, type: "error", code };
    if (id !== undefined) frame.id = id;
    if (message !== undefined) frame.message = message;
    if (detail !== undefined) frame.detail = detail;
    return send(frame);
  }

  function sendCancel({ id, reason } = {}) {
    const frame = { v: PROTOCOL_VERSION, type: "cancel", id };
    if (reason !== undefined) frame.reason = reason;
    return send(frame);
  }

  function sendAck({ id, terminal } = {}) {
    const frame = { v: PROTOCOL_VERSION, type: "ack", id };
    if (terminal !== undefined) frame.terminal = terminal;
    return send(frame);
  }

  function sendPong(id) {
    const frame = { v: PROTOCOL_VERSION, type: "pong" };
    if (id !== undefined) frame.id = id;
    return send(frame);
  }

  function ping(id) {
    const frame = { v: PROTOCOL_VERSION, type: "ping" };
    if (id !== undefined) frame.id = id;
    return send(frame);
  }

  // -------------------------------------------------------------------------
  // Inbound
  // -------------------------------------------------------------------------

  function releaseInflight(id) {
    return inflight.delete(id);
  }

  function trackInflight(id) {
    if (typeof id !== "string" || !REQUEST_ID_RE.test(id)) return false;
    if (inflight.has(id)) return true;
    if (inflight.size >= maxInflight) return false;
    inflight.add(id);
    return true;
  }

  /**
   * Reconcile tracked request ids with `welcome.resume`.
   *
   * The host sends the intersection of its pending wire ids and the ids this
   * extension reported in hello.inflight. An id we track that is missing from
   * that list is no longer tracked host-side (host restart, lost state, or a
   * terminal frame that never reached us), so keeping it would occupy an
   * in-flight slot forever and leave its job waiting for a result that will
   * never arrive. Included ids are preserved; a welcome without `resume`
   * (older host) leaves the set untouched.
   */
  function reconcileResume(frame) {
    if (!Array.isArray(frame.resume)) return;
    const resumed = new Set(frame.resume);
    for (const id of [...inflight]) {
      if (!resumed.has(id)) inflight.delete(id);
    }
  }

  function handleWelcome(frame) {
    if (!acceptedProtocols.includes(frame.protocol)) {
      failClosed(
        new BridgeError(
          "protocol_mismatch",
          `host protocol ${frame.protocol} is not supported (accepted: ${acceptedProtocols.join(", ")})`,
        ),
        frame,
      );
      return;
    }
    welcomed = true;
    bridgeId = frame.bridgeId;
    maxInflight = normalizeMaxInflight(frame.maxInflight);
    reconcileResume(frame);
    clearHandshakeTimer();
    setState(BRIDGE_STATES.CONNECTED, { reason: "welcome", bridgeId });
    emit("onWelcome", frame);
  }

  function handleRequest(frame) {
    if (!welcomed) {
      failClosed(new BridgeError("protocol_mismatch", "request arrived before welcome"), frame);
      return;
    }
    if (inflight.has(frame.id)) {
      sendError({ id: frame.id, code: "busy", message: "request id is already in flight" });
      return;
    }
    if (inflight.size >= maxInflight) {
      sendError({
        id: frame.id,
        code: "busy",
        message: `native bridge allows at most ${maxInflight} in-flight request(s)`,
      });
      return;
    }
    if (typeof sinks.onRequest !== "function") {
      sendError({ id: frame.id, code: "internal_error", message: "no request handler is registered" });
      return;
    }
    inflight.add(frame.id);
    emit("onRequest", frame);
  }

  function route(frame) {
    switch (frame.type) {
      case "welcome":
        handleWelcome(frame);
        break;
      case "request":
        handleRequest(frame);
        break;
      case "progress":
        emit("onProgress", frame);
        break;
      case "result":
        if (frame.id !== undefined) releaseInflight(frame.id);
        emit("onResult", frame);
        break;
      case "error":
        // A host error with an id is terminal for that request. An id-less
        // error is host-level (it can never be matched to one request): do not
        // touch the in-flight set, but still surface it. The port stays usable
        // because a dead transport is reported through onDisconnect, not this
        // frame; callers therefore never wait on an id that this frame could
        // silently have released.
        if (typeof frame.id === "string") releaseInflight(frame.id);
        emit("onError", frame);
        break;
      case "cancel":
        // The host has already settled this request; with releaseOnCancel the
        // inbound slot is freed before the async cancel handler runs, so an
        // immediate follow-up call (for example gemini.result) is not busy.
        if (releaseOnCancel && frame.id !== undefined) releaseInflight(frame.id);
        emit("onCancel", frame);
        break;
      case "cancelled":
        if (frame.id !== undefined) releaseInflight(frame.id);
        emit("onCancelled", frame);
        break;
      case "ack":
        if (frame.id !== undefined && frame.terminal === true) releaseInflight(frame.id);
        emit("onAck", frame);
        break;
      case "ping":
        try {
          sendPong(frame.id);
        } catch {
          // sendPong already reported a dead port; still surface the ping.
        }
        emit("onPing", frame);
        break;
      case "pong":
        emit("onPong", frame);
        break;
      case "hello":
        // A host hello is unexpected but valid on the wire; expose it.
        emit("onHello", frame);
        break;
      default:
        failClosed(new BridgeError("bad_request", `unexpected frame type: ${String(frame.type)}`), frame);
        break;
    }
  }

  function acceptChunk(frame, depth) {
    let value;
    try {
      value = reassembler.accept(frame);
    } catch (cause) {
      failClosed(
        new BridgeError("bad_request", "chunk reassembly failed", { cause }),
        frame,
      );
      return;
    }
    if (value === undefined) return;
    dispatch(value, depth + 1);
  }

  function dispatch(frame, depth = 0) {
    if (depth > 4) {
      failClosed(new BridgeError("bad_request", "nested chunk frames exceed the depth limit"), frame);
      return;
    }
    if (!isObject(frame)) {
      failClosed(new BridgeError("bad_request", "native frame must be a JSON object"), frame);
      return;
    }
    if (frame.type === "chunk") {
      acceptChunk(frame, depth);
      return;
    }

    const validation = validateBridgeFrame(frame);
    if (!validation.ok) {
      failClosed(new BridgeError(validation.error, validation.message), frame);
      return;
    }

    emit("onFrame", frame);
    route(frame);
  }

  function handleNativeMessage(sourcePort, message) {
    if (sourcePort !== port) return; // stale port from a previous connection
    try {
      dispatch(message, 0);
    } catch (error) {
      failClosed(
        error instanceof BridgeError
          ? error
          : new BridgeError("internal_error", "bridge frame handling failed", { cause: error }),
        message,
      );
    }
  }

  // -------------------------------------------------------------------------
  // Connection
  // -------------------------------------------------------------------------

  function connect() {
    if (port !== null) return false;

    let nextPort;
    try {
      nextPort = runtime.connectNative(hostName);
    } catch (cause) {
      const error = new BridgeError("bridge_down", `could not start native host ${hostName}`, {
        cause,
      });
      setState(BRIDGE_STATES.DISCONNECTED, { reason: "connect_failed", error });
      emit("onDisconnect", {
        reason: "connect_failed",
        error,
        code: error.code,
        fatal: false,
        intentional: false,
        hostName,
      });
      return false;
    }

    const usable =
      nextPort !== null &&
      typeof nextPort === "object" &&
      typeof nextPort.postMessage === "function" &&
      nextPort.onMessage !== undefined &&
      typeof nextPort.onMessage.addListener === "function" &&
      nextPort.onDisconnect !== undefined &&
      typeof nextPort.onDisconnect.addListener === "function";

    if (!usable) {
      try {
        nextPort?.disconnect?.();
      } catch {
        // best effort
      }
      const error = new BridgeError("bridge_down", "connectNative returned an unusable port");
      setState(BRIDGE_STATES.DISCONNECTED, { reason: "connect_failed", error });
      emit("onDisconnect", {
        reason: "connect_failed",
        error,
        code: error.code,
        fatal: false,
        intentional: false,
        hostName,
      });
      return false;
    }

    port = nextPort;
    welcomed = false;
    bridgeId = null;
    maxInflight = DEFAULT_MAX_INFLIGHT;
    inflight = new Set(readProviderInflight());
    reassembler.reset();

    const onMessage = (message) => handleNativeMessage(nextPort, message);
    const onDisconnect = () => handlePortDisconnect(nextPort);
    portHandlers = { port: nextPort, onMessage, onDisconnect };
    nextPort.onMessage.addListener(onMessage);
    nextPort.onDisconnect.addListener(onDisconnect);

    setState(BRIDGE_STATES.CONNECTING, { reason: "connect", hostName });
    if (port !== nextPort) return false; // an onStateChange callback disconnected us

    startKeepalive();
    if (port !== nextPort) return false; // a keepalive start callback disconnected us
    armHandshakeTimer();

    try {
      sendHello();
    } catch (error) {
      if (port === nextPort) {
        closePort({ reason: "hello_failed", error, fatal: false, report: true });
      }
      return false;
    }

    return port === nextPort;
  }

  function disconnect(reason = "client_disconnect") {
    if (port === null) return false;
    closePort({ reason, error: null, fatal: false, intentional: true, report: false });
    return true;
  }

  // -------------------------------------------------------------------------
  // Public API
  // -------------------------------------------------------------------------

  const api = Object.freeze({
    connect,
    disconnect,
    send,
    sendHello,
    sendProgress,
    sendResult,
    sendError,
    sendCancel,
    sendAck,
    sendPong,
    ping,
    inflightIds: () => [...inflight],
    hasInflight: (id) => inflight.has(id),
    trackInflight,
    releaseInflight,
    get state() {
      return state;
    },
    get connected() {
      return port !== null;
    },
    get welcomed() {
      return welcomed;
    },
    get bridgeId() {
      return bridgeId;
    },
    get maxInflight() {
      return maxInflight;
    },
    get inflightCount() {
      return inflight.size;
    },
    get hostName() {
      return hostName;
    },
    get instanceId() {
      return instanceId;
    },
    get extensionVersion() {
      return extensionVersion;
    },
    get protocols() {
      return [...acceptedProtocols];
    },
  });

  connect();
  return api;
}
