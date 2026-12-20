// Unit tests for the native-messaging bridge client (extension/lib/bridge.js).
//
// Pure Node, no browser: a fake runtime connects a fake Port that mimics the
// native-messaging surface (postMessage, onMessage, onDisconnect, disconnect),
// so every branch of the bridge can be driven synchronously and deterministically.
//
// Run: node --test test/unit/native-bridge.test.mjs

import assert from "node:assert/strict";
import { describe, test } from "node:test";

import {
  BRIDGE_STATES,
  BridgeError,
  DEFAULT_EXTENSION_VERSION,
  DEFAULT_HOST_NAME,
  DEFAULT_KEEPALIVE_MS,
  DEFAULT_MAX_INFLIGHT,
  MAX_INFLIGHT_LIMIT,
  createNativeBridge,
} from "../../extension/lib/bridge.js";
import { NATIVE_MAX_BYTES, chunkPayload, createReassembler } from "../../extension/lib/framing.js";
import { NATIVE_MAX_CHUNK, PROTOCOL_VERSION } from "../../extension/lib/protocol.js";

const V = PROTOCOL_VERSION;
const encoder = new TextEncoder();

// ---------------------------------------------------------------------------
// Fakes and helpers
// ---------------------------------------------------------------------------

function capture(fn) {
  try {
    fn();
  } catch (error) {
    return error;
  }
  assert.fail("expected the call to throw");
}

function bridgeDown(fn) {
  const error = capture(fn);
  assert.ok(error instanceof BridgeError, `expected a BridgeError, got ${error}`);
  assert.equal(error.code, "bridge_down");
  return error;
}

/**
 * Fake native Port: records outbound messages and lets a test deliver inbound
 * messages or a disconnect to the listeners the bridge registered.
 */
function createFakePort(hostName) {
  const messageListeners = [];
  const disconnectListeners = [];
  const sent = [];
  let disconnected = false;
  let postError = null;

  return {
    hostName,
    sent,
    get disconnected() {
      return disconnected;
    },
    get messageListenerCount() {
      return messageListeners.length;
    },
    get disconnectListenerCount() {
      return disconnectListeners.length;
    },
    postMessage(value) {
      if (postError !== null) {
        const error = postError;
        postError = null;
        throw error;
      }
      if (disconnected) throw new Error("fake native port is disconnected");
      sent.push(value);
    },
    onMessage: {
      addListener(listener) {
        messageListeners.push(listener);
      },
    },
    onDisconnect: {
      addListener(listener) {
        disconnectListeners.push(listener);
      },
    },
    disconnect() {
      disconnected = true;
    },
    emit(message) {
      for (const listener of [...messageListeners]) listener(message);
    },
    emitDisconnect() {
      for (const listener of [...disconnectListeners]) listener();
    },
    failNextPost(error = new Error("native port write failed")) {
      postError = error;
    },
  };
}

/**
 * Build a bridge over a fake runtime and collect every callback it emits.
 * Defaults keep it fast and deterministic (handshake watchdog off).
 */
function createHarness(overrides = {}) {
  const { callbacks: extraCallbacks, connectNative, ...bridgeOptions } = overrides;
  const ports = [];

  const runtime = {
    lastError: undefined,
    connectNative:
      connectNative ??
      ((hostName) => {
        const port = createFakePort(hostName);
        ports.push(port);
        return port;
      }),
  };

  const events = {
    states: [],
    disconnects: [],
    welcomes: [],
    requests: [],
    progress: [],
    results: [],
    errors: [],
    cancels: [],
    cancelled: [],
    acks: [],
    pings: [],
    pongs: [],
    hellos: [],
    frames: [],
    protocolErrors: [],
    callbackErrors: [],
  };

  const callbacks = {
    onWelcome: (frame) => events.welcomes.push(frame),
    onRequest: (frame) => events.requests.push(frame),
    onProgress: (frame) => events.progress.push(frame),
    onResult: (frame) => events.results.push(frame),
    onError: (frame) => events.errors.push(frame),
    onCancel: (frame) => events.cancels.push(frame),
    onCancelled: (frame) => events.cancelled.push(frame),
    onAck: (frame) => events.acks.push(frame),
    onPing: (frame) => events.pings.push(frame),
    onPong: (frame) => events.pongs.push(frame),
    onHello: (frame) => events.hellos.push(frame),
    onFrame: (frame) => events.frames.push(frame),
    onDisconnect: (event) => events.disconnects.push(event),
    onProtocolError: (error) => events.protocolErrors.push(error),
    onCallbackError: (error, name) => events.callbackErrors.push({ error, name }),
    ...extraCallbacks,
  };

  const bridge = createNativeBridge({
    runtime,
    instanceId: "test-instance",
    handshakeTimeoutMs: 0,
    callbacks,
    onStateChange: (change) => events.states.push(change),
    ...bridgeOptions,
  });

  return { bridge, runtime, ports, port: ports[0], events };
}

function welcomeFrame(overrides = {}) {
  return { v: V, type: "welcome", bridgeId: "bridge-1", protocol: V, ...overrides };
}

function welcome(port, overrides = {}) {
  const frame = welcomeFrame(overrides);
  port.emit(frame);
  return frame;
}

function requestFrame(id, overrides = {}) {
  return {
    v: V,
    type: "request",
    id,
    method: "gemini.ask",
    params: { prompt: `prompt for ${id}` },
    ...overrides,
  };
}

function resultFrame(id, overrides = {}) {
  return {
    v: V,
    type: "result",
    id,
    result: { schema: "gemini.result.v1", state: "complete" },
    ...overrides,
  };
}

/** A valid request frame whose JSON is exactly `targetBytes` bytes. */
function sizedRequest(id, targetBytes) {
  const base = { v: V, type: "request", id, method: "gemini.ask", params: { prompt: "" } };
  const overhead = encoder.encode(JSON.stringify(base)).byteLength;
  assert.ok(targetBytes > overhead, "targetBytes must leave room for a prompt");
  return { ...base, params: { prompt: "x".repeat(targetBytes - overhead) } };
}

/**
 * Run `fn` with fake global timers so timer plumbing can be inspected without
 * waiting. Everything the bridge schedules while `fn` runs is captured.
 */
function withFakeTimers(fn) {
  const real = {
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
    setInterval: globalThis.setInterval,
    clearInterval: globalThis.clearInterval,
  };
  const timeouts = [];
  const intervals = [];
  const clearedTimeouts = [];
  const clearedIntervals = [];

  globalThis.setTimeout = (callback, ms) => {
    const handle = { callback, ms, unref() {} };
    timeouts.push(handle);
    return handle;
  };
  globalThis.clearTimeout = (handle) => {
    clearedTimeouts.push(handle);
  };
  globalThis.setInterval = (callback, ms) => {
    const handle = { callback, ms, unref() {} };
    intervals.push(handle);
    return handle;
  };
  globalThis.clearInterval = (handle) => {
    clearedIntervals.push(handle);
  };

  try {
    const value = fn({ timeouts, intervals, clearedTimeouts, clearedIntervals });
    return { timeouts, intervals, clearedTimeouts, clearedIntervals, value };
  } finally {
    globalThis.setTimeout = real.setTimeout;
    globalThis.clearTimeout = real.clearTimeout;
    globalThis.setInterval = real.setInterval;
    globalThis.clearInterval = real.clearInterval;
  }
}

/**
 * Drive frames into a welcomed bridge and assert the protocol-failure path:
 * port closed, state disconnected, fatal error reported once.
 */
function failClosedCase(act, { code } = {}) {
  const h = createHarness();
  welcome(h.port);
  act(h);

  assert.equal(h.events.protocolErrors.length, 1, "expected exactly one protocol error");
  const error = h.events.protocolErrors[0];
  assert.ok(error instanceof BridgeError);
  assert.equal(error.fatal, true);
  if (code !== undefined) assert.equal(error.code, code);

  assert.equal(h.bridge.connected, false);
  assert.equal(h.bridge.state, BRIDGE_STATES.DISCONNECTED);
  assert.equal(h.port.disconnected, true);

  const disconnect = h.events.disconnects.at(-1);
  assert.equal(disconnect.reason, "protocol_error");
  assert.equal(disconnect.code, error.code);
  assert.equal(disconnect.fatal, true);

  // A closed port must never deliver another frame into the bridge.
  const frames = h.events.frames.length;
  h.port.emit(requestFrame("after-close"));
  assert.equal(h.events.frames.length, frames);

  return { h, error };
}

// ---------------------------------------------------------------------------
// Connection and handshake
// ---------------------------------------------------------------------------

describe("connection and handshake", () => {
  test("connects with hello and reports welcome", () => {
    const h = createHarness();

    assert.equal(h.ports.length, 1);
    assert.equal(h.port.hostName, DEFAULT_HOST_NAME);
    assert.equal(h.port.messageListenerCount, 1);
    assert.equal(h.port.disconnectListenerCount, 1);
    assert.equal(h.bridge.connected, true);
    assert.equal(h.bridge.welcomed, false);
    assert.equal(h.bridge.state, BRIDGE_STATES.CONNECTING);

    const hello = h.port.sent[0];
    assert.equal(hello.v, V);
    assert.equal(hello.type, "hello");
    assert.equal(hello.instanceId, "test-instance");
    assert.equal(hello.extensionVersion, DEFAULT_EXTENSION_VERSION);
    assert.equal(typeof hello.browser, "string");
    assert.ok(hello.browser.length > 0);
    assert.deepEqual(hello.inflight, []);
    assert.deepEqual(hello.caps.protocols, [V]);
    assert.equal(hello.caps.inboundChunking, true);
    assert.equal(hello.caps.outboundChunking, true);
    assert.equal(hello.caps.maxChunkBytes, NATIVE_MAX_CHUNK);

    const frame = welcome(h.port, { maxInflight: 3, bridgeId: "abc" });
    assert.equal(h.bridge.welcomed, true);
    assert.equal(h.bridge.bridgeId, "abc");
    assert.equal(h.bridge.maxInflight, 3);
    assert.equal(h.bridge.state, BRIDGE_STATES.CONNECTED);
    assert.deepEqual(h.events.welcomes, [frame]);

    assert.deepEqual(
      h.events.states.map((change) => change.state),
      ["connecting", "connected"],
    );
    const last = h.events.states.at(-1);
    assert.equal(last.previous, "connecting");
    assert.equal(last.reason, "welcome");
    assert.equal(last.connected, true);
    assert.equal(last.welcomed, true);
  });

  test("hello reflects the configured identity and accepted protocols", () => {
    const h = createHarness({
      hostName: "com.example.host",
      instanceId: "instance-42",
      extensionVersion: "9.9.9",
      protocols: [2, 1, 2],
    });

    assert.equal(h.port.hostName, "com.example.host");
    assert.equal(h.bridge.hostName, "com.example.host");
    assert.equal(h.bridge.instanceId, "instance-42");
    assert.equal(h.bridge.extensionVersion, "9.9.9");
    assert.deepEqual(h.bridge.protocols, [2, 1]);

    const hello = h.port.sent[0];
    assert.equal(hello.instanceId, "instance-42");
    assert.equal(hello.extensionVersion, "9.9.9");
    assert.deepEqual(hello.caps.protocols, [2, 1]);

    welcome(h.port);
    assert.equal(h.bridge.welcomed, true);
  });

  test("rejects a welcome whose protocol is not accepted", () => {
    const h = createHarness({ protocols: [2] });
    welcome(h.port);

    assert.equal(h.bridge.connected, false);
    assert.equal(h.events.protocolErrors.length, 1);
    assert.equal(h.events.protocolErrors[0].code, "protocol_mismatch");
    assert.match(h.events.protocolErrors[0].message, /host protocol 1 is not supported/);
  });

  test("handshake watchdog fires once for a silent host", () => {
    const { timeouts, value: h } = withFakeTimers(({ timeouts }) => {
      assert.equal(timeouts.length, 0);
      const harness = createHarness({ handshakeTimeoutMs: 25 });
      assert.equal(timeouts.length, 1);
      assert.equal(timeouts[0].ms, 25);
      timeouts[0].callback();
      timeouts[0].callback(); // a second firing must be a no-op
      return harness;
    });

    assert.equal(h.bridge.connected, false);
    assert.equal(h.events.disconnects.length, 1);
    const event = h.events.disconnects[0];
    assert.equal(event.reason, "handshake_timeout");
    assert.equal(event.code, "timeout");
    assert.equal(event.fatal, false);
    assert.ok(event.error instanceof BridgeError);
    assert.equal(event.error.code, "timeout");
    assert.match(event.error.message, /did not send welcome/);
    assert.equal(h.port.disconnected, true);
    assert.equal(h.bridge.state, BRIDGE_STATES.DISCONNECTED);
  });

  test("welcome cancels the handshake watchdog", () => {
    const { timeouts, clearedTimeouts, value: h } = withFakeTimers(
      ({ timeouts, clearedTimeouts }) => {
        const harness = createHarness({ handshakeTimeoutMs: 25 });
        welcome(harness.port);
        assert.deepEqual(clearedTimeouts, [timeouts[0]]);
        timeouts[0].callback(); // a late firing after welcome is ignored
        return harness;
      },
    );

    assert.equal(h.bridge.connected, true);
    assert.equal(h.events.disconnects.length, 0);
  });

  test("intentional disconnect clears the handshake watchdog", () => {
    const { clearedTimeouts } = withFakeTimers(({ clearedTimeouts }) => {
      const h = createHarness({ handshakeTimeoutMs: 25 });
      h.bridge.disconnect();
    });
    assert.equal(clearedTimeouts.length, 1);
  });

  test("handshakeTimeoutMs 0 disables the watchdog", () => {
    const { timeouts } = withFakeTimers(() => createHarness({ handshakeTimeoutMs: 0 }));
    assert.equal(timeouts.length, 0);
  });

  test("reconnect after a handshake timeout arms a fresh watchdog", () => {
    const { timeouts, value: h } = withFakeTimers(({ timeouts }) => {
      const harness = createHarness({ handshakeTimeoutMs: 10 });
      timeouts[0].callback();
      assert.equal(harness.bridge.connected, false);

      assert.equal(harness.bridge.connect(), true);
      assert.equal(timeouts.length, 2);

      welcome(harness.ports[1]);
      timeouts[1].callback(); // welcomed, so the second firing is ignored
      return harness;
    });

    assert.equal(h.bridge.connected, true);
    assert.equal(h.events.disconnects.length, 1); // only the first timeout
  });
});

// ---------------------------------------------------------------------------
// Request and response routing
// ---------------------------------------------------------------------------

describe("request and response routing", () => {
  test("routes requests, progress, results, acks, cancels and pongs", () => {
    const h = createHarness();
    welcome(h.port, { maxInflight: 2 });

    const request = requestFrame("req-1");
    h.port.emit(request);
    assert.deepEqual(h.events.requests, [request]);
    assert.equal(h.bridge.inflightCount, 1);
    assert.deepEqual(h.bridge.inflightIds(), ["req-1"]);

    h.port.emit({ v: V, type: "progress", id: "req-1", state: "thinking", seq: 1 });
    assert.equal(h.events.progress.length, 1);
    assert.equal(h.events.progress[0].state, "thinking");

    h.port.emit({ v: V, type: "ack", id: "req-1", terminal: false });
    assert.equal(h.events.acks.length, 1);
    assert.equal(h.bridge.hasInflight("req-1"), true);

    h.port.emit({ v: V, type: "ack", id: "req-1", terminal: true });
    assert.equal(h.bridge.hasInflight("req-1"), false);

    h.port.emit(requestFrame("req-2"));
    h.port.emit(resultFrame("req-2"));
    assert.equal(h.events.results.length, 1);
    assert.equal(h.bridge.hasInflight("req-2"), false);

    h.port.emit(requestFrame("req-3"));
    h.port.emit({ v: V, type: "cancel", id: "req-3", reason: "user" });
    assert.equal(h.events.cancels.length, 1);
    assert.equal(h.bridge.hasInflight("req-3"), true, "cancel alone does not release");
    h.port.emit({ v: V, type: "cancelled", id: "req-3", reason: "user" });
    assert.equal(h.events.cancelled.length, 1);
    assert.equal(h.bridge.hasInflight("req-3"), false);

    h.port.emit(requestFrame("req-4"));
    h.port.emit({ v: V, type: "error", id: "req-4", code: "internal_error", message: "boom" });
    assert.equal(h.events.errors.length, 1);
    assert.equal(h.bridge.hasInflight("req-4"), false);

    h.port.emit({ v: V, type: "pong", id: "pong-1" });
    assert.equal(h.events.pongs.length, 1);
    assert.equal(h.events.pongs[0].id, "pong-1");

    // Every valid frame was also surfaced verbatim through onFrame.
    assert.deepEqual(
      h.events.frames.map((frame) => frame.type),
      [
        "welcome",
        "request",
        "progress",
        "ack",
        "ack",
        "request",
        "result",
        "request",
        "cancel",
        "cancelled",
        "request",
        "error",
        "pong",
      ],
    );
  });

  test("a cancel alone keeps the inbound slot unless releaseOnCancel is set", () => {
    const h = createHarness();
    // Explicit welcome override to the single-slot legacy cap.
    welcome(h.port, { maxInflight: 1 });
    h.port.emit(requestFrame("hold-1"));
    assert.equal(h.bridge.hasInflight("hold-1"), true);

    h.port.emit({ v: V, type: "cancel", id: "hold-1", reason: "soft_wait" });
    assert.equal(h.events.cancels.length, 1);
    assert.equal(h.events.cancels[0].reason, "soft_wait");
    assert.equal(h.bridge.hasInflight("hold-1"), true, "the default keeps the slot");

    h.port.emit(requestFrame("hold-2"));
    const busy = h.port.sent.at(-1);
    assert.equal(busy.type, "error");
    assert.equal(busy.code, "busy");
    assert.equal(busy.id, "hold-2");

    assert.equal(h.bridge.releaseInflight("hold-1"), true);
    h.port.emit(requestFrame("hold-3"));
    assert.equal(h.bridge.hasInflight("hold-3"), true);
  });

  test("releaseOnCancel frees the inbound slot before onCancel runs", () => {
    let seenAtCancel = null;
    const h = createHarness({
      releaseOnCancel: true,
      callbacks: {
        onCancel: (frame) => {
          seenAtCancel = { frame, inflight: h.bridge.hasInflight(frame.id) };
        },
      },
    });
    welcome(h.port);
    h.port.emit(requestFrame("soft-1"));
    assert.equal(h.bridge.hasInflight("soft-1"), true);

    h.port.emit({ v: V, type: "cancel", id: "soft-1", reason: "soft_wait" });
    assert.equal(seenAtCancel.frame.reason, "soft_wait");
    assert.equal(seenAtCancel.inflight, false, "the slot is free before the handler runs");
    assert.equal(h.bridge.hasInflight("soft-1"), false);

    // An immediate follow-up call (the gemini_result after a soft wait) fits.
    h.port.emit(requestFrame("next-1"));
    assert.equal(h.bridge.hasInflight("next-1"), true);
    assert.equal(h.events.requests.length, 2);
  });

  test("answers host pings with pong and surfaces them", () => {
    const h = createHarness();
    welcome(h.port);

    h.port.emit({ v: V, type: "ping", id: "ping-7" });
    assert.deepEqual(h.port.sent.at(-1), { v: V, type: "pong", id: "ping-7" });
    assert.equal(h.events.pings.length, 1);

    h.port.emit({ v: V, type: "ping" });
    assert.deepEqual(h.port.sent.at(-1), { v: V, type: "pong" });
    assert.equal(h.events.pings.length, 2);
  });

  test("surfaces a host hello without changing bridge state", () => {
    const h = createHarness();
    welcome(h.port, { bridgeId: "mine" });
    const hostHello = { v: V, type: "hello", instanceId: "host", extensionVersion: "1.0.0", browser: "node" };
    h.port.emit(hostHello);

    assert.deepEqual(h.events.hellos, [hostHello]);
    assert.equal(h.bridge.bridgeId, "mine");
    assert.equal(h.bridge.welcomed, true);
  });

  test("posts validated frames through the outbound helpers", () => {
    const h = createHarness();
    welcome(h.port);
    const sent = h.port.sent;

    h.bridge.sendProgress({ id: "job-1", state: "streaming", seq: 2, detail: { note: "x" } });
    assert.deepEqual(sent.at(-1), {
      v: V,
      type: "progress",
      id: "job-1",
      state: "streaming",
      seq: 2,
      detail: { note: "x" },
    });

    h.bridge.sendProgress({ id: "job-1", state: "thinking" });
    assert.deepEqual(sent.at(-1), { v: V, type: "progress", id: "job-1", state: "thinking" });

    h.bridge.sendResult({ id: "job-1", result: { schema: "gemini.result.v1", state: "complete" } });
    assert.deepEqual(sent.at(-1), {
      v: V,
      type: "result",
      id: "job-1",
      result: { schema: "gemini.result.v1", state: "complete" },
    });

    h.bridge.sendAck({ id: "job-1", terminal: true });
    assert.deepEqual(sent.at(-1), { v: V, type: "ack", id: "job-1", terminal: true });

    h.bridge.sendCancel({ id: "job-1", reason: "user" });
    assert.deepEqual(sent.at(-1), { v: V, type: "cancel", id: "job-1", reason: "user" });

    h.bridge.sendPong("p-1");
    assert.deepEqual(sent.at(-1), { v: V, type: "pong", id: "p-1" });

    h.bridge.ping("p-2");
    assert.deepEqual(sent.at(-1), { v: V, type: "ping", id: "p-2" });

    h.bridge.sendError({ id: "job-1", code: "busy", message: "nope" });
    assert.deepEqual(sent.at(-1), { v: V, type: "error", code: "busy", id: "job-1", message: "nope" });
  });

  test("rejects invalid outbound frames without posting", () => {
    const h = createHarness();
    welcome(h.port);
    const sent = h.port.sent.length;

    assert.equal(capture(() => h.bridge.send("nope")).code, "bad_request");
    assert.equal(capture(() => h.bridge.send({ type: "ping" })).code, "protocol_mismatch");
    assert.equal(
      capture(() => h.bridge.send({ v: V, type: "progress", id: "x", state: "bogus" })).code,
      "bad_request",
    );
    assert.equal(
      capture(() => h.bridge.send({ v: V, type: "ack", id: "x", terminal: "yes" })).code,
      "bad_request",
    );
    assert.equal(h.port.sent.length, sent);
  });

  test("reports a missing request handler without tracking the request", () => {
    const h = createHarness({ callbacks: { onRequest: undefined } });
    welcome(h.port);
    h.port.emit(requestFrame("no-handler"));

    const error = h.port.sent.at(-1);
    assert.equal(error.type, "error");
    assert.equal(error.id, "no-handler");
    assert.equal(error.code, "internal_error");
    assert.match(error.message, /no request handler/i);
    assert.equal(h.bridge.inflightCount, 0);
  });

  test("a throwing request handler is reported but does not kill the bridge", () => {
    const boom = new Error("handler exploded");
    const h = createHarness({
      callbacks: {
        onRequest: () => {
          throw boom;
        },
      },
    });
    welcome(h.port);
    h.port.emit(requestFrame("explodes"));

    assert.equal(h.events.callbackErrors.length, 1);
    assert.equal(h.events.callbackErrors[0].error, boom);
    assert.equal(h.events.callbackErrors[0].name, "onRequest");
    assert.equal(h.bridge.connected, true);
    assert.equal(h.bridge.hasInflight("explodes"), true);
  });
});

// ---------------------------------------------------------------------------
// In-flight limits
// ---------------------------------------------------------------------------

describe("inflight limits", () => {
  test("defaults to eight in-flight requests until welcome says otherwise", () => {
    const h = createHarness();
    assert.equal(DEFAULT_MAX_INFLIGHT, 8);
    welcome(h.port);
    assert.equal(h.bridge.maxInflight, DEFAULT_MAX_INFLIGHT);

    for (let index = 1; index <= DEFAULT_MAX_INFLIGHT; index += 1) {
      h.port.emit(requestFrame(`req-${index}`));
    }
    assert.equal(h.events.requests.length, 8);
    assert.equal(h.bridge.inflightCount, 8);

    h.port.emit(requestFrame("req-9"));
    const busy = h.port.sent.at(-1);
    assert.equal(busy.type, "error");
    assert.equal(busy.code, "busy");
    assert.equal(busy.id, "req-9");
    assert.match(busy.message, /at most 8 in-flight/);
    assert.equal(h.events.requests.length, 8);

    // Releasing one slot admits the next request at the new boundary.
    h.port.emit(resultFrame("req-1"));
    h.port.emit(requestFrame("req-10"));
    assert.equal(h.events.requests.length, 9);
    assert.equal(h.bridge.hasInflight("req-10"), true);
  });

  test("welcome can raise or lower the cap and explicit override 1 restores single-slot busy", () => {
    const h = createHarness();
    welcome(h.port, { maxInflight: 1 });
    assert.equal(h.bridge.maxInflight, 1);

    h.port.emit(requestFrame("solo-1"));
    h.port.emit(requestFrame("solo-2"));
    const busy = h.port.sent.at(-1);
    assert.equal(busy.type, "error");
    assert.equal(busy.code, "busy");
    assert.equal(busy.id, "solo-2");
    assert.equal(h.events.requests.length, 1);

    // A later welcome with a higher cap is authoritative.
    welcome(h.port, { maxInflight: 3 });
    assert.equal(h.bridge.maxInflight, 3);
    h.port.emit(requestFrame("solo-3"));
    h.port.emit(requestFrame("solo-4"));
    assert.equal(h.events.requests.length, 3);
  });

  test("enforces the welcome cap and rejects duplicate ids", () => {
    const h = createHarness();
    welcome(h.port, { maxInflight: 2 });

    h.port.emit(requestFrame("a"));
    h.port.emit(requestFrame("b"));
    assert.equal(h.bridge.inflightCount, 2);
    assert.equal(h.events.requests.length, 2);

    h.port.emit(requestFrame("a"));
    const duplicate = h.port.sent.at(-1);
    assert.equal(duplicate.type, "error");
    assert.equal(duplicate.code, "busy");
    assert.equal(duplicate.id, "a");
    assert.match(duplicate.message, /already in flight/);

    h.port.emit(requestFrame("c"));
    const capped = h.port.sent.at(-1);
    assert.equal(capped.type, "error");
    assert.equal(capped.code, "busy");
    assert.equal(capped.id, "c");
    assert.match(capped.message, /at most 2 in-flight/);

    assert.equal(h.events.requests.length, 2);

    h.port.emit(resultFrame("a"));
    h.port.emit(requestFrame("c"));
    assert.equal(h.events.requests.length, 3);
    assert.equal(h.bridge.hasInflight("c"), true);
  });

  test("trackInflight and releaseInflight follow the same cap", () => {
    const h = createHarness();
    welcome(h.port, { maxInflight: 1 });

    assert.equal(h.bridge.trackInflight("api-1"), true);
    assert.equal(h.bridge.trackInflight("api-1"), true, "duplicates are already tracked");
    assert.equal(h.bridge.trackInflight("api-2"), false, "cap reached");
    assert.equal(h.bridge.trackInflight("bad id"), false, "invalid ids are not tracked");
    assert.equal(h.bridge.releaseInflight("api-1"), true);
    assert.equal(h.bridge.releaseInflight("api-1"), false);
    assert.equal(h.bridge.trackInflight("api-2"), true);
  });
});

// ---------------------------------------------------------------------------
// Chunking
// ---------------------------------------------------------------------------

describe("chunking", () => {
  test("sends large outbound frames as chunk frames that reassemble", () => {
    const h = createHarness();
    welcome(h.port);
    const before = h.port.sent.length;

    const frame = sizedRequest("big-out", 300_000);
    const outcome = h.bridge.send(frame);

    assert.ok(outcome.bytes > NATIVE_MAX_CHUNK);
    assert.ok(outcome.chunks > 1);

    const posted = h.port.sent.slice(before);
    assert.equal(posted.length, outcome.chunks);

    const reassembler = createReassembler();
    let value;
    posted.forEach((chunk, index) => {
      assert.equal(chunk.type, "chunk");
      assert.equal(chunk.index, index);
      assert.equal(chunk.total, outcome.chunks);
      assert.equal(typeof chunk.id, "string");
      assert.ok(chunk.id.length > 0);
      assert.ok(encoder.encode(JSON.stringify(chunk)).byteLength <= NATIVE_MAX_BYTES);
      value = reassembler.accept(chunk);
    });
    assert.deepEqual(value, frame);
    assert.equal(new Set(posted.map((chunk) => chunk.id)).size, 1);
  });

  test("only chunks frames above the native chunk size", () => {
    const h = createHarness();
    welcome(h.port);
    const before = h.port.sent.length;

    const exact = sizedRequest("exact", NATIVE_MAX_CHUNK);
    assert.equal(encoder.encode(JSON.stringify(exact)).byteLength, NATIVE_MAX_CHUNK);
    assert.deepEqual(h.bridge.send(exact), { bytes: NATIVE_MAX_CHUNK, chunks: 1 });
    assert.equal(h.port.sent.length, before + 1);

    const over = sizedRequest("over", NATIVE_MAX_CHUNK + 1);
    const outcome = h.bridge.send(over);
    assert.equal(outcome.bytes, NATIVE_MAX_CHUNK + 1);
    assert.equal(outcome.chunks, 2);
    assert.equal(h.port.sent.length, before + 3);
  });

  test("reassembles an inbound chunk stream in any order", () => {
    const h = createHarness();
    const welcomeSent = welcome(h.port, { maxInflight: 2 });

    const frame = sizedRequest("chunked-in", 200_000);
    const { chunks } = chunkPayload(frame, { id: "transfer-1", maxChunkBytes: 60_000 });
    assert.ok(chunks.length > 1);

    for (const chunk of [...chunks].reverse()) h.port.emit(chunk);

    assert.deepEqual(h.events.requests, [frame]);
    assert.deepEqual(h.events.frames, [welcomeSent, frame]);
    assert.equal(h.bridge.hasInflight("chunked-in"), true);
  });

  test("fails closed on a corrupt inbound chunk", () => {
    const frame = sizedRequest("corrupt", 1000);
    const { chunks } = chunkPayload(frame, { id: "corrupt-transfer", maxChunkBytes: 100 });
    const { error } = failClosedCase((h) => {
      h.port.emit(chunks[0]);
      h.port.emit({ ...chunks[1], data: "!!!" });
    });
    assert.equal(error.code, "bad_request");
    assert.match(error.message, /chunk reassembly failed/);
  });

  test("fails closed on interleaved transfer ids", () => {
    const first = chunkPayload(sizedRequest("stream-a", 500), { id: "stream-a", maxChunkBytes: 100 }).chunks;
    const second = chunkPayload(sizedRequest("stream-b", 500), { id: "stream-b", maxChunkBytes: 100 }).chunks;
    failClosedCase((h) => {
      h.port.emit(first[0]);
      h.port.emit(second[0]);
    });
  });

  test("fails closed when a chunk stream reassembles to a non-object", () => {
    const { chunks } = chunkPayload("just a string", { id: "text-transfer", maxChunkBytes: 4 });
    const { error } = failClosedCase((h) => {
      for (const chunk of chunks) h.port.emit(chunk);
    });
    assert.equal(error.code, "bad_request");
    assert.match(error.message, /must be a JSON object/);
  });
});

// ---------------------------------------------------------------------------
// Fail-closed malformed frames
// ---------------------------------------------------------------------------

describe("malformed frames fail closed", () => {
  const cases = [
    ["a non-object frame", "not a frame", "bad_request"],
    ["a null frame", null, "bad_request"],
    ["an array frame", [], "bad_request"],
    ["a frame with the wrong protocol version", { v: 2, type: "ping" }, "protocol_mismatch"],
    ["a frame without a type", { v: V }, "bad_request"],
    ["a frame with an unknown type", { v: V, type: "mystery" }, "bad_request"],
    ["a welcome with an empty bridge id", welcomeFrame({ bridgeId: "" }), "bad_request"],
    [
      "a welcome with an out-of-range maxInflight",
      welcomeFrame({ maxInflight: MAX_INFLIGHT_LIMIT + 1 }),
      "bad_request",
    ],
    ["a welcome with the wrong protocol", welcomeFrame({ protocol: 2 }), "protocol_mismatch"],
    [
      "a progress frame with an unknown state",
      { v: V, type: "progress", id: "p-1", state: "unknown" },
      "bad_request",
    ],
    [
      "a progress frame carrying answer text",
      { v: V, type: "progress", id: "p-1", state: "thinking", answer: "leak" },
      "bad_request",
    ],
    [
      "a request with an empty prompt",
      { v: V, type: "request", id: "r-1", method: "gemini.ask", params: { prompt: "" } },
      "bad_request",
    ],
    [
      "a request with an unknown method",
      { v: V, type: "request", id: "r-1", method: "gemini.nope", params: {} },
      "bad_request",
    ],
    ["a result without the schema", { v: V, type: "result", id: "r-1", result: {} }, "protocol_mismatch"],
    ["an error with an unknown code", { v: V, type: "error", code: "not_a_code" }, "bad_request"],
    ["a cancel without an id", { v: V, type: "cancel" }, "bad_request"],
    [
      "an ack with a non-boolean terminal",
      { v: V, type: "ack", id: "r-1", terminal: "yes" },
      "bad_request",
    ],
    ["a ping with an invalid id", { v: V, type: "ping", id: "bad id" }, "bad_request"],
  ];

  for (const [name, frame, code] of cases) {
    test(`fails closed on ${name}`, () => {
      const { error } = failClosedCase((h) => h.port.emit(frame), { code });
      assert.equal(error.code, code);
    });
  }

  test("fails closed when a request arrives before welcome", () => {
    const h = createHarness();
    h.port.emit(requestFrame("early"));

    assert.equal(h.events.protocolErrors.length, 1);
    assert.equal(h.events.protocolErrors[0].code, "protocol_mismatch");
    assert.match(h.events.protocolErrors[0].message, /before welcome/);
    assert.equal(h.bridge.connected, false);
    assert.equal(h.port.disconnected, true);
  });
});

// ---------------------------------------------------------------------------
// Disconnected transport
// ---------------------------------------------------------------------------

describe("disconnected transport", () => {
  test("every send helper throws bridge_down after disconnect", () => {
    const h = createHarness();
    welcome(h.port);
    h.bridge.disconnect();

    const senders = [
      () => h.bridge.send({ v: V, type: "ping" }),
      () => h.bridge.sendHello(),
      () => h.bridge.sendProgress({ id: "x", state: "thinking" }),
      () => h.bridge.sendResult({ id: "x", result: { schema: "gemini.result.v1" } }),
      () => h.bridge.sendError({ id: "x", code: "busy" }),
      () => h.bridge.sendCancel({ id: "x" }),
      () => h.bridge.sendAck({ id: "x" }),
      () => h.bridge.sendPong("p"),
      () => h.bridge.ping(),
    ];
    for (const send of senders) bridgeDown(send);
  });

  test("a port disconnect reports bridge_down with lastError", () => {
    const h = createHarness();
    welcome(h.port);
    h.runtime.lastError = { message: "native host exited" };
    h.port.emitDisconnect();

    assert.equal(h.bridge.connected, false);
    const event = h.events.disconnects.at(-1);
    assert.equal(event.reason, "port_disconnected");
    assert.equal(event.code, "bridge_down");
    assert.equal(event.intentional, false);
    assert.ok(event.error instanceof BridgeError);
    assert.equal(event.error.code, "bridge_down");
    assert.equal(event.error.message, "native host exited");

    bridgeDown(() => h.bridge.ping());
  });

  test("a port disconnect without lastError still reports bridge_down", () => {
    const h = createHarness();
    welcome(h.port);
    h.port.emitDisconnect();

    const event = h.events.disconnects.at(-1);
    assert.equal(event.reason, "port_disconnected");
    assert.equal(event.code, "bridge_down");
    assert.equal(event.error, null);
    assert.equal(h.bridge.state, BRIDGE_STATES.DISCONNECTED);
  });

  test("a failing postMessage closes the bridge and throws bridge_down", () => {
    const h = createHarness();
    welcome(h.port);
    h.port.failNextPost(new Error("host gone"));

    const error = bridgeDown(() => h.bridge.send({ v: V, type: "ping" }));
    assert.equal(h.bridge.connected, false);
    assert.equal(h.port.disconnected, true);

    const event = h.events.disconnects.at(-1);
    assert.equal(event.reason, "send_failed");
    assert.equal(event.code, "bridge_down");
    assert.equal(event.error, error);
    assert.ok(error.cause instanceof Error);

    bridgeDown(() => h.bridge.send({ v: V, type: "ping" }));
  });

  test("connectNative failure is reported without throwing", () => {
    const cause = new Error("host missing");
    const h = createHarness({
      connectNative: () => {
        throw cause;
      },
    });

    assert.equal(h.bridge.connected, false);
    assert.equal(h.bridge.state, BRIDGE_STATES.DISCONNECTED);
    assert.equal(h.events.disconnects.length, 1);
    const event = h.events.disconnects[0];
    assert.equal(event.reason, "connect_failed");
    assert.equal(event.code, "bridge_down");
    assert.equal(event.error.code, "bridge_down");
    assert.equal(event.error.cause, cause);

    bridgeDown(() => h.bridge.ping());
  });

  test("an unusable port is disconnected and reported", () => {
    let closed = false;
    const h = createHarness({
      connectNative: () => ({
        postMessage() {},
        disconnect() {
          closed = true;
        },
      }),
    });

    assert.equal(closed, true);
    assert.equal(h.bridge.connected, false);
    const event = h.events.disconnects[0];
    assert.equal(event.reason, "connect_failed");
    assert.match(event.error.message, /unusable port/);
  });

  test("a null port from connectNative is reported", () => {
    const h = createHarness({ connectNative: () => null });
    assert.equal(h.bridge.connected, false);
    assert.equal(h.events.disconnects[0].reason, "connect_failed");
    assert.match(h.events.disconnects[0].error.message, /unusable port/);
  });
});

// ---------------------------------------------------------------------------
// Reconnect
// ---------------------------------------------------------------------------

describe("reconnect", () => {
  test("reconnect sends a fresh hello with durable inflight ids", () => {
    const durable = ["req-1", "req-2"];
    const h = createHarness({ getInflight: () => durable });

    assert.equal(h.ports.length, 1);
    assert.deepEqual(h.port.sent[0].inflight, durable);
    welcome(h.port);
    assert.equal(h.bridge.welcomed, true);

    assert.equal(h.bridge.connect(), false, "a live port is not replaced");
    assert.equal(h.ports.length, 1);

    h.port.emitDisconnect();
    assert.equal(h.bridge.connected, false);
    assert.equal(h.bridge.welcomed, false);
    assert.equal(h.events.disconnects.at(-1).reason, "port_disconnected");

    assert.equal(h.bridge.connect(), true);
    assert.equal(h.ports.length, 2);
    const secondHello = h.ports[1].sent[0];
    assert.equal(secondHello.type, "hello");
    assert.equal(secondHello.instanceId, "test-instance");
    assert.deepEqual(secondHello.inflight, durable);

    welcome(h.ports[1], { bridgeId: "bridge-2" });
    assert.equal(h.bridge.welcomed, true);
    assert.equal(h.bridge.bridgeId, "bridge-2");
  });

  test("hello inflight ids are filtered and deduplicated", () => {
    const h = createHarness({
      getInflight: () => new Set(["req-1", "bad id", "req-1", 7, "req-2", "x".repeat(200)]),
    });
    assert.deepEqual(h.port.sent[0].inflight, ["req-1", "req-2"]);
  });

  test("a failing getInflight is reported and hello still goes out", () => {
    const boom = new Error("store unavailable");
    const h = createHarness({
      getInflight: () => {
        throw boom;
      },
    });

    assert.deepEqual(h.port.sent[0].inflight, []);
    assert.equal(h.events.callbackErrors.length, 1);
    assert.equal(h.events.callbackErrors[0].error, boom);
    assert.equal(h.events.callbackErrors[0].name, "getInflight");
  });

  test("messages from a stale port are ignored after reconnect", () => {
    const h = createHarness();
    welcome(h.port);
    h.port.emitDisconnect();
    h.bridge.connect();

    const oldPort = h.ports[0];
    const requests = h.events.requests.length;
    oldPort.emit(requestFrame("stale"));
    oldPort.emitDisconnect();

    assert.equal(h.events.requests.length, requests);
    assert.equal(h.bridge.connected, true);
    assert.equal(h.events.disconnects.length, 1);
  });
});

// ---------------------------------------------------------------------------
// Intentional disconnect
// ---------------------------------------------------------------------------

describe("intentional disconnect", () => {
  test("disconnect cleans up the port, keepalive, and state without reporting", () => {
    let cleanup = 0;
    let startedWith = null;
    const h = createHarness({
      keepalive: (api) => {
        startedWith = api;
        return () => {
          cleanup += 1;
        };
      },
    });

    assert.equal(startedWith, h.bridge);
    welcome(h.port);
    const disconnects = h.events.disconnects.length;

    assert.equal(h.bridge.disconnect("client_done"), true);
    assert.equal(h.port.disconnected, true);
    assert.equal(h.bridge.connected, false);
    assert.equal(h.bridge.welcomed, false);
    assert.equal(h.bridge.bridgeId, null);
    assert.equal(h.bridge.state, BRIDGE_STATES.DISCONNECTED);
    assert.equal(cleanup, 1);
    assert.equal(h.events.disconnects.length, disconnects);

    const lastState = h.events.states.at(-1);
    assert.equal(lastState.state, "disconnected");
    assert.equal(lastState.previous, "connected");
    assert.equal(lastState.reason, "client_done");
    assert.equal(lastState.intentional, true);
    assert.equal(lastState.connected, false);

    assert.equal(h.bridge.disconnect(), false);

    // Late events from the closed port are ignored.
    h.port.emit(requestFrame("late"));
    h.port.emitDisconnect();
    assert.equal(h.events.requests.length, 0);
    assert.equal(h.events.disconnects.length, disconnects);
  });

  test("keepalive cleanup runs again for a reconnected port", () => {
    let cleanup = 0;
    const h = createHarness({ keepalive: () => () => (cleanup += 1) });

    welcome(h.port);
    h.port.emitDisconnect();
    assert.equal(cleanup, 1);

    h.bridge.connect();
    welcome(h.ports[1]);
    h.bridge.disconnect();
    assert.equal(cleanup, 2);
  });
});

// ---------------------------------------------------------------------------
// Keepalive and timers
// ---------------------------------------------------------------------------

describe("keepalive and timers", () => {
  test("creates no timers or polling intervals without keepalive", () => {
    const { timeouts, intervals } = withFakeTimers(() => {
      const h = createHarness(); // handshakeTimeoutMs 0, no keepalive
      welcome(h.port);
      h.port.emit(requestFrame("req-1"));
      h.port.emit(resultFrame("req-1"));
      h.bridge.disconnect();
    });

    assert.equal(timeouts.length, 0);
    assert.equal(intervals.length, 0);
  });

  test("keepalive uses one interval, sends pings, and is cleared on disconnect", () => {
    const { intervals, clearedIntervals, value: h } = withFakeTimers(
      ({ intervals }) => {
        const harness = createHarness({ keepalive: true });
        welcome(harness.port);
        assert.equal(intervals.length, 1);
        assert.equal(intervals[0].ms, DEFAULT_KEEPALIVE_MS);

        intervals[0].callback();
        assert.deepEqual(harness.port.sent.at(-1), { v: V, type: "ping" });

        harness.bridge.disconnect();
        return harness;
      },
    );

    assert.equal(clearedIntervals.length, 1);
    assert.equal(clearedIntervals[0], intervals[0]);
    assert.equal(h.bridge.connected, false);
  });

  test("a custom keepalive frame is used for each tick", () => {
    const { value: h } = withFakeTimers(({ intervals }) => {
      const harness = createHarness({
        keepalive: { intervalMs: 5, frame: () => ({ v: V, type: "ping", id: "custom" }) },
      });
      assert.equal(intervals.length, 1);
      assert.equal(intervals[0].ms, 5);
      intervals[0].callback();
      return harness;
    });

    assert.deepEqual(h.port.sent.at(-1), { v: V, type: "ping", id: "custom" });
  });

  test("a failing keepalive tick stops the interval", () => {
    const { clearedIntervals } = withFakeTimers(({ intervals, clearedIntervals }) => {
      const h = createHarness({ keepalive: true });
      h.port.failNextPost(new Error("gone"));
      intervals[0].callback(); // send throws -> stopKeepalive
      assert.equal(clearedIntervals.length, 1);
    });
    assert.equal(clearedIntervals.length, 1);
  });
});

// ---------------------------------------------------------------------------
// API surface and option validation
// ---------------------------------------------------------------------------

describe("API surface and option validation", () => {
  test("returns a frozen API with state getters", () => {
    const h = createHarness();
    assert.ok(Object.isFrozen(h.bridge));
    assert.equal(h.bridge.hostName, DEFAULT_HOST_NAME);
    assert.equal(h.bridge.instanceId, "test-instance");
    assert.equal(h.bridge.connected, true);
    assert.equal(h.bridge.welcomed, false);
    assert.equal(h.bridge.bridgeId, null);
    assert.equal(h.bridge.maxInflight, DEFAULT_MAX_INFLIGHT);
    assert.equal(h.bridge.inflightCount, 0);
  });

  test("rejects invalid options before connecting", () => {
    assert.throws(() => createNativeBridge(), TypeError);
    assert.throws(() => createNativeBridge({ instanceId: "i" }), /connectNative/);
    assert.throws(() => createNativeBridge({ runtime: {}, instanceId: "i" }), /connectNative/);
    assert.throws(() => createNativeBridge({ runtime: { connectNative() {} } }), /instanceId/);
    assert.throws(
      () => createNativeBridge({ runtime: { connectNative() {} }, instanceId: "i", hostName: "" }),
      /hostName/,
    );
    assert.throws(
      () =>
        createNativeBridge({
          runtime: { connectNative() {} },
          instanceId: "i",
          callbacks: { onRequest: 42 },
        }),
      /callbacks\.onRequest/,
    );
    assert.throws(
      () =>
        createNativeBridge({
          runtime: { connectNative() {} },
          instanceId: "i",
          handshakeTimeoutMs: -1,
        }),
      /handshakeTimeoutMs/,
    );
    assert.throws(
      () => createNativeBridge({ runtime: { connectNative() {} }, instanceId: "i", protocols: [] }),
      /protocols/,
    );
    assert.throws(
      () => createNativeBridge({ runtime: { connectNative() {} }, instanceId: "i", keepalive: 0 }),
      /keepalive/,
    );
    assert.throws(
      () => createNativeBridge({ runtime: { connectNative() {} }, instanceId: "i", releaseOnCancel: "yes" }),
      /releaseOnCancel/,
    );
  });
});
