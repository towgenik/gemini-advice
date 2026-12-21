// Integration-style unit tests for the native-messaging host and the MCP stdio
// server. Zero dependencies, no browser: the host runs in-process with fake
// native stdio pipes, while the MCP server is spawned as a real child process
// that talks to the host over a real Unix-domain socket in a throwaway runtime
// directory. Every wait is bounded and every process/socket/temp dir is cleaned
// up by the test that created it.
//
// Run: node --test test/unit/native-host-mcp.test.mjs

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, stat } from "node:fs/promises";
import { createConnection } from "node:net";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import { generateToken, writeTokenAtomic } from "../../bridge/config.mjs";
import { createNativeFrameDecoder, encodeNativeFrame } from "../../bridge/framing.mjs";
import { TIMEOUTS, WAIT_DEFAULTS, extractAdvicePayload } from "../../bridge/protocol.mjs";
import {
  MCP_PROTOCOL_VERSIONS,
  buildSoftWaitResult,
  formatMediaMeta,
  formatResultText,
  formatToolResult,
} from "../../bridge/mcp-server.mjs";
import { startHost } from "../../bridge/native-host.mjs";

const TEST_ROOT = "/tmp/opencode";
const MCP_SERVER_PATH = fileURLToPath(new URL("../../bridge/mcp-server.mjs", import.meta.url));
const NATIVE_TIMEOUT_MS = 3000;
const MCP_TIMEOUT_MS = 10000;

const INIT_PARAMS = Object.freeze({
  protocolVersion: MCP_PROTOCOL_VERSIONS[0],
  capabilities: {},
  clientInfo: { name: "test108", version: "0.0.0" },
});

const HELLO = Object.freeze({
  v: 1,
  type: "hello",
  instanceId: "test108-instance",
  extensionVersion: "0.0.1",
  browser: "node-test",
});

// ---------------------------------------------------------------------------
// Bounded-wait helpers
// ---------------------------------------------------------------------------

function withTimeout(promise, timeoutMs, message) {
  let timer;
  const timeout = new Promise((resolve, reject) => {
    timer = setTimeout(() => reject(new Error(message)), timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function timeoutAfter(ms) {
  let timer;
  const promise = new Promise((resolve) => {
    timer = setTimeout(() => resolve("timeout"), ms);
  });
  return { promise, cancel: () => clearTimeout(timer) };
}

// ---------------------------------------------------------------------------
// Fake native-messaging pipe (browser side of the host's stdin/stdout)
// ---------------------------------------------------------------------------

function createNativePipe() {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const decoder = createNativeFrameDecoder();
  const frames = [];
  const waiters = [];

  function pump() {
    for (let index = 0; index < waiters.length; index += 1) {
      const waiter = waiters[index];
      const found = frames.findIndex((frame) => waiter.predicate(frame));
      if (found === -1) continue;
      const [frame] = frames.splice(found, 1);
      waiters.splice(index, 1);
      index -= 1;
      waiter.settle(frame);
    }
  }

  stdout.on("data", (chunk) => {
    frames.push(...decoder.push(chunk));
    pump();
  });

  return {
    stdin,
    stdout,
    frames,
    send(frame) {
      stdin.write(Buffer.from(encodeNativeFrame(frame)));
    },
    waitFor(predicate, { timeoutMs = NATIVE_TIMEOUT_MS, label = "native frame" } = {}) {
      const found = frames.findIndex(predicate);
      if (found !== -1) return Promise.resolve(frames.splice(found, 1)[0]);
      return new Promise((resolve, reject) => {
        const waiter = {
          predicate,
          settle(frame) {
            clearTimeout(timer);
            resolve(frame);
          },
        };
        const timer = setTimeout(() => {
          const index = waiters.indexOf(waiter);
          if (index !== -1) waiters.splice(index, 1);
          reject(new Error(`timed out waiting for ${label}; seen=${JSON.stringify(frames)}`));
        }, timeoutMs);
        waiters.push(waiter);
      });
    },
  };
}

// ---------------------------------------------------------------------------
// Newline-delimited readers (UDS socket lines, MCP child stdout)
// ---------------------------------------------------------------------------

function createLineQueue(stream, defaultLabel = "line") {
  let buffer = "";
  const lines = [];
  const waiters = [];

  function settle() {
    while (waiters.length > 0 && lines.length > 0) {
      const waiter = waiters.shift();
      waiter.settle(lines.shift());
    }
  }

  stream.setEncoding("utf8");
  stream.on("data", (chunk) => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf("\n")) !== -1) {
      lines.push(buffer.slice(0, index).replace(/\r$/, ""));
      buffer = buffer.slice(index + 1);
    }
    settle();
  });

  return {
    next(timeoutMs = 2000, description = defaultLabel) {
      if (lines.length > 0) return Promise.resolve(lines.shift());
      return new Promise((resolve, reject) => {
        const waiter = {
          settle(line) {
            clearTimeout(timer);
            resolve(line);
          },
        };
        const timer = setTimeout(() => {
          const index = waiters.indexOf(waiter);
          if (index !== -1) waiters.splice(index, 1);
          reject(new Error(`timed out waiting for ${description}; buffered=${JSON.stringify(buffer)}`));
        }, timeoutMs);
        waiters.push(waiter);
      });
    },
  };
}

function createJsonQueue(stream) {
  let buffer = "";
  const messages = [];
  const waiters = [];

  function settle() {
    for (let index = 0; index < waiters.length; index += 1) {
      const waiter = waiters[index];
      const found = messages.findIndex((message) => waiter.predicate(message));
      if (found === -1) continue;
      const [message] = messages.splice(found, 1);
      waiters.splice(index, 1);
      index -= 1;
      waiter.settle(message);
    }
  }

  stream.setEncoding("utf8");
  stream.on("data", (chunk) => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, index).replace(/\r$/, "");
      buffer = buffer.slice(index + 1);
      if (line.length === 0) continue;
      try {
        messages.push(JSON.parse(line));
      } catch {
        // A stray non-JSON line must not wedge the queue; the next bounded
        // wait will fail with the received messages in its message.
      }
    }
    settle();
  });

  return {
    messages,
    waitFor(predicate, { timeoutMs = MCP_TIMEOUT_MS, label = "MCP message" } = {}) {
      const found = messages.findIndex(predicate);
      if (found !== -1) return Promise.resolve(messages.splice(found, 1)[0]);
      return new Promise((resolve, reject) => {
        const waiter = {
          predicate,
          settle(message) {
            clearTimeout(timer);
            resolve(message);
          },
        };
        const timer = setTimeout(() => {
          const index = waiters.indexOf(waiter);
          if (index !== -1) waiters.splice(index, 1);
          reject(
            new Error(
              `timed out waiting for ${label}; received=${JSON.stringify(messages)}; buffer=${JSON.stringify(buffer)}`,
            ),
          );
        }, timeoutMs);
        waiters.push(waiter);
      });
    },
    expectNone(predicate, { timeoutMs = 300, label = "message" } = {}) {
      const found = messages.findIndex(predicate);
      if (found !== -1) {
        return Promise.reject(new Error(`unexpected ${label}: ${JSON.stringify(messages[found])}`));
      }
      return new Promise((resolve, reject) => {
        const waiter = {
          predicate,
          settle(message) {
            clearTimeout(timer);
            reject(new Error(`unexpected ${label}: ${JSON.stringify(message)}`));
          },
        };
        const timer = setTimeout(() => {
          const index = waiters.indexOf(waiter);
          if (index !== -1) waiters.splice(index, 1);
          resolve();
        }, timeoutMs);
        waiters.push(waiter);
      });
    },
  };
}

// ---------------------------------------------------------------------------
// UDS client (raw lines, so host frames are asserted as sent)
// ---------------------------------------------------------------------------

async function connectUds(socketPath) {
  const socket = createConnection({ path: socketPath });
  socket.on("error", () => {});
  await withTimeout(once(socket, "connect"), 3000, `timed out connecting to ${socketPath}`);
  const lines = createLineQueue(socket, "UDS line");
  return {
    socket,
    next: (timeoutMs, description) => lines.next(timeoutMs, description),
    async nextJson(timeoutMs, description) {
      return JSON.parse(await lines.next(timeoutMs, description));
    },
    send(frame) {
      socket.write(`${typeof frame === "string" ? frame : JSON.stringify(frame)}\n`);
    },
    close() {
      socket.destroy();
    },
  };
}

async function waitForSocketEnd(socket, timeoutMs = 3000) {
  if (socket.readableEnded || socket.destroyed) return;
  await withTimeout(once(socket, "end"), timeoutMs, "host did not close the connection");
}

// ---------------------------------------------------------------------------
// MCP stdio child
// ---------------------------------------------------------------------------

async function stopChild(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise((resolve) => child.once("exit", resolve));
  try {
    child.stdin.end();
  } catch {
    // stdin may already be gone
  }
  child.kill("SIGTERM");
  const first = timeoutAfter(2000);
  const outcome = await Promise.race([exited, first.promise]);
  first.cancel();
  if (outcome !== "timeout") return;
  if (child.exitCode !== null || child.signalCode !== null) return;
  const killed = new Promise((resolve) => child.once("exit", resolve));
  child.kill("SIGKILL");
  const second = timeoutAfter(2000);
  await Promise.race([killed, second.promise]);
  second.cancel();
}

function createMcpChild(runtimeDir, overrides = {}) {
  const env = { ...process.env };
  for (const key of [
    "GEMINI_ADVICE_RUNTIME_DIR",
    "GEMINI_ADVICE_SOCKET",
    "GEMINI_ADVICE_TOKEN_FILE",
    "GEMINI_ADVICE_TOKEN",
  ]) {
    delete env[key];
  }
  Object.assign(env, overrides, {
    GEMINI_ADVICE_RUNTIME_DIR: overrides.GEMINI_ADVICE_RUNTIME_DIR ?? runtimeDir,
  });

  const child = spawn(process.execPath, [MCP_SERVER_PATH], { env, stdio: ["pipe", "pipe", "pipe"] });
  child.stdin.on("error", () => {});
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  const queue = createJsonQueue(child.stdout);
  let nextId = 1;

  const mcp = {
    child,
    get stderr() {
      return stderr;
    },
    waitFor: (predicate, options) => queue.waitFor(predicate, options),
    expectNone: (predicate, options) => queue.expectNone(predicate, options),
    send(message) {
      if (child.stdin.destroyed || child.stdin.writableEnded) {
        throw new Error(`MCP child stdin is closed; stderr=${stderr}`);
      }
      child.stdin.write(`${JSON.stringify(message)}\n`);
    },
    async rpc(method, params, options = {}) {
      const id = nextId++;
      mcp.send({ jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) });
      return queue.waitFor(
        (message) => message.id === id && (message.result !== undefined || message.error !== undefined),
        { label: `${method} response`, ...options },
      );
    },
    async close() {
      await stopChild(child);
    },
  };
  return mcp;
}

// ---------------------------------------------------------------------------
// Harness: temp runtime dir + token (0600) + in-process host
// ---------------------------------------------------------------------------

async function createHarness(startOptions = {}) {
  await mkdir(TEST_ROOT, { recursive: true });
  const runtimeDir = await mkdtemp(join(TEST_ROOT, "test108-"));
  try {
    const socketPath = join(runtimeDir, "bridge.sock");
    const tokenPath = join(runtimeDir, "token");
    const token = generateToken();
    writeTokenAtomic({ tokenPath, token });

    const native = createNativePipe();
    const config = { runtimeDir, token, paths: { runtimeDir, socketPath, tokenPath } };
    const host = await startHost({
      stdin: native.stdin,
      stdout: native.stdout,
      config,
      runtimeDir,
      socketPath,
      token,
      log: () => {},
      ...startOptions,
    });

    const children = new Set();
    let cleaned = false;
    return {
      runtimeDir,
      socketPath,
      tokenPath,
      token,
      native,
      host,
      spawnMcp(overrides = {}) {
        const mcp = createMcpChild(runtimeDir, overrides);
        children.add(mcp);
        return mcp;
      },
      connectUds() {
        return connectUds(socketPath);
      },
      async cleanup() {
        if (cleaned) return;
        cleaned = true;
        for (const mcp of [...children]) {
          children.delete(mcp);
          await mcp.close();
        }
        await host.stop("test_cleanup");
        native.stdin.end();
        await rm(runtimeDir, { recursive: true, force: true });
      },
    };
  } catch (error) {
    await rm(runtimeDir, { recursive: true, force: true });
    throw error;
  }
}

// ---------------------------------------------------------------------------
// MCP result formatting (pure exported helpers)
// ---------------------------------------------------------------------------

describe("MCP compact result and soft-wait builders", () => {
  test("buildSoftWaitResult marks result waits with soft_wait and wait_timeout", () => {
    const result = buildSoftWaitResult({
      jobId: "gj_res",
      method: "gemini.result",
      surface: "task",
      startedAt: Date.now() - 25,
    });
    assert.equal(result.isError, undefined);
    assert.equal(result.content.length, 1);
    const parsed = extractAdvicePayload(result.content[0].text);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.meta.state, "generating");
    assert.equal(parsed.meta.job_id, "gj_res");
    assert.equal(parsed.meta.surface, "task");
    assert.deepEqual(parsed.meta.flags, ["soft_wait", "wait_timeout"]);
    assert.ok(parsed.meta.timing.elapsed_ms >= 20);
    assert.equal(parsed.answer, "");

    const ask = buildSoftWaitResult({ jobId: "gj_ask", method: "gemini.ask", startedAt: Date.now() });
    const askMeta = extractAdvicePayload(ask.content[0].text).meta;
    assert.equal(askMeta.state, "generating");
    assert.deepEqual(askMeta.flags, ["soft_wait"]);
  });

  test("formatToolResult preserves bounded media metadata objects", () => {
    const sha = "d".repeat(64);
    const tool = formatToolResult({
      schema: "gemini.result.v1",
      state: "complete",
      job_id: "gj_media",
      answer: "done",
      media: [
        {
          kind: "image",
          path: "/home/user/Downloads/gemini-advice/gj_media/00-image.png",
          mime: "image/png",
          width: 1024.9,
          height: 1024,
          bytes: 4096,
          sha256: sha,
          url: "https://lh3.googleusercontent.com/secret.png",
          filename: "page-name.png",
          extra: "drop-me",
        },
        {
          kind: "video",
          path: "/tmp/out/01-video.mp4",
          mime: "video/mp4",
          width: "bad",
          bytes: -5,
          sha256: "not-a-hash",
        },
        { kind: "image", path: "" },
        "not-an-object",
      ],
    });
    assert.equal(tool.isError, undefined);
    const parsed = extractAdvicePayload(tool.content[0].text);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.meta.media.length, 2);
    assert.deepEqual(parsed.meta.media[0], {
      kind: "image",
      path: "/home/user/Downloads/gemini-advice/gj_media/00-image.png",
      mime: "image/png",
      width: 1024,
      height: 1024,
      bytes: 4096,
      sha256: sha,
    });
    for (const forbidden of ["url", "filename", "extra"]) {
      assert.equal(Object.prototype.hasOwnProperty.call(parsed.meta.media[0], forbidden), false, forbidden);
    }
    assert.equal(parsed.meta.media[1].kind, "video");
    assert.equal(parsed.meta.media[1].mime, "video/mp4");
    assert.equal("width" in parsed.meta.media[1], false);
    assert.equal("bytes" in parsed.meta.media[1], false);
    assert.equal("sha256" in parsed.meta.media[1], false);

    const bounded = formatToolResult({
      state: "complete",
      media: Array.from({ length: 12 }, (_, index) => ({
        kind: "image",
        path: `/tmp/${index}-${"x".repeat(120)}.png`,
        mime: "image/png",
        width: 1,
        height: 1,
        bytes: 1,
        sha256: sha,
      })),
    });
    const boundedMeta = extractAdvicePayload(bounded.content[0].text).meta;
    assert.ok(boundedMeta.media.length > 0 && boundedMeta.media.length <= 10);
    assert.ok(
      new TextEncoder().encode(JSON.stringify(boundedMeta)).byteLength <= 1800,
      "compact media metadata stays inside the meta budget",
    );

    const dirty = formatMediaMeta({
      kind: "image\u001b[31m",
      path: "/tmp/a\u001b[31m\u0000.png",
      mime: "image/png\u0000",
      width: -4,
    });
    assert.equal(dirty.path.includes("\u001b"), false);
    assert.equal(dirty.path.includes("\u0000"), false);
    assert.equal(dirty.mime.includes("\u0000"), false);
    assert.equal(dirty.width, 0);
    assert.equal(formatMediaMeta({ kind: "image" }), undefined);
    const text = formatResultText({ state: "complete", media: [{ path: "/tmp/x.png" }] });
    assert.equal(extractAdvicePayload(text).meta.media[0].kind, "file");
    assert.equal(extractAdvicePayload(text).meta.media[0].mime, "application/octet-stream");
  });
});

// ---------------------------------------------------------------------------
// UDS authentication at the host
// ---------------------------------------------------------------------------

describe("native host UDS authentication", () => {
  test("accepts the runtime token and answers ping", { timeout: 15000 }, async (t) => {
    const harness = await createHarness();
    t.after(() => harness.cleanup());

    const tokenStats = await stat(harness.tokenPath);
    assert.equal(tokenStats.mode & 0o777, 0o600, "bridge token must be 0600");
    const dirStats = await stat(harness.runtimeDir);
    assert.equal(dirStats.mode & 0o777, 0o700, "runtime directory must be 0700");

    const client = await harness.connectUds();
    t.after(() => client.close());

    client.send({ v: 1, type: "auth", token: harness.token });
    const authOk = await client.nextJson(2000, "auth_ok");
    assert.equal(authOk.type, "auth_ok");
    assert.equal(authOk.protocol, 1);
    assert.equal(authOk.maxInflight, 8);
    assert.equal(authOk.maxInflightPerClient, 6);
    assert.equal(authOk.controlReserveSlots, 2);

    client.send({ v: 1, type: "ping" });
    const pong = await client.nextJson(2000, "pong");
    assert.equal(pong.type, "pong");
  });

  test("rejects a wrong token with unauthorized and closes the connection", { timeout: 15000 }, async (t) => {
    const harness = await createHarness();
    t.after(() => harness.cleanup());

    const client = await harness.connectUds();
    t.after(() => client.close());

    client.send({ v: 1, type: "auth", token: `${harness.token}-wrong` });
    const frame = await client.nextJson(2000, "unauthorized error");
    assert.equal(frame.type, "error");
    assert.equal(frame.code, "unauthorized");
    assert.equal(frame.id, undefined, "auth errors are not request-scoped");
    await waitForSocketEnd(client.socket);
  });

  test("closes a connection that never authenticates", { timeout: 15000 }, async (t) => {
    const harness = await createHarness({ authTimeoutMs: 100 });
    t.after(() => harness.cleanup());

    const client = await harness.connectUds();
    t.after(() => client.close());

    const frame = await client.nextJson(3000, "auth timeout error");
    assert.equal(frame.type, "error");
    assert.equal(frame.code, "unauthorized");
    assert.match(String(frame.message ?? ""), /auth timeout/);
  });
});

// ---------------------------------------------------------------------------
// MCP server against a live host
// ---------------------------------------------------------------------------

describe("MCP server over stdio against a live native host", () => {
  test("initialize and tools/list work; tools/call fails fast with extension_disconnected", { timeout: 20000 }, async (t) => {
    const harness = await createHarness();
    t.after(() => harness.cleanup());
    const mcp = harness.spawnMcp();

    const init = await mcp.rpc("initialize", INIT_PARAMS);
    assert.equal(init.error, undefined);
    assert.equal(init.result.serverInfo.name, "gemini-advice");
    assert.ok(MCP_PROTOCOL_VERSIONS.includes(init.result.protocolVersion));
    assert.equal(init.result.capabilities.tools.listChanged, false);

    const list = await mcp.rpc("tools/list", {});
    assert.deepEqual(
      list.result.tools.map((tool) => tool.name).sort(),
      ["approve", "ask", "reply", "result", "status", "task"],
    );
    for (const tool of list.result.tools) {
      assert.equal(tool.inputSchema.type, "object");
      assert.equal(typeof tool.description, "string");
    }

    const approve = list.result.tools.find((tool) => tool.name === "approve");
    assert.deepEqual(approve.inputSchema.required, ["job_id"]);
    assert.deepEqual(approve.inputSchema.properties.action.enum, ["approve", "reject"]);
    assert.equal(approve.inputSchema.properties.job_id.type, "string");
    assert.equal(approve.inputSchema.additionalProperties, false);
    assert.equal(approve.inputSchema.properties.wait_s.type, "number");
    assert.equal(approve.inputSchema.properties.wait_s.minimum, 0);
    assert.equal(approve.inputSchema.properties.wait_s.maximum, TIMEOUTS.hardCeiling / 1000);
    assert.equal(approve.inputSchema.properties.wait_s.maximum, 3600);
    assert.match(approve.inputSchema.properties.wait_s.description, /default 30/i);
    assert.match(approve.inputSchema.properties.wait_s.description, /wait_timeout/);

    const ask = list.result.tools.find((tool) => tool.name === "ask");
    assert.equal(ask.inputSchema.properties.wait_s.maximum, TIMEOUTS.hardCeiling / 1000);
    assert.match(ask.inputSchema.properties.wait_s.description, /Default 30 s/i);
    const resultTool = list.result.tools.find((tool) => tool.name === "result");
    assert.equal(resultTool.inputSchema.properties.wait_s.maximum, WAIT_DEFAULTS.resultMax / 1000);
    assert.equal(resultTool.inputSchema.properties.wait_s.maximum, 180);
    assert.match(resultTool.inputSchema.properties.wait_s.description, /default 20/i);
    assert.match(resultTool.inputSchema.properties.wait_s.description, /soft_wait and wait_timeout/);

    const started = Date.now();
    const call = await mcp.rpc("tools/call", { name: "ask", arguments: { prompt: "is anyone there?" } });
    const elapsed = Date.now() - started;

    assert.equal(call.result, undefined);
    assert.equal(call.error.code, -32000);
    assert.equal(call.error.data.code, "extension_disconnected");
    assert.ok(elapsed < 5000, `fail-fast took ${elapsed}ms`);
    assert.equal(harness.host.stats().extensionReady, false);
    assert.equal(
      harness.native.frames.filter((frame) => frame.type === "request").length,
      0,
      "nothing may be forwarded to a disconnected extension",
    );
  });

  test("routes a native-fed request through progress to a result envelope", { timeout: 20000 }, async (t) => {
    const harness = await createHarness();
    t.after(() => harness.cleanup());
    const mcp = harness.spawnMcp();

    await mcp.rpc("initialize", INIT_PARAMS);

    harness.native.send(HELLO);
    const welcome = await harness.native.waitFor((frame) => frame.type === "welcome", { label: "welcome" });
    assert.equal(welcome.protocol, 1);
    assert.equal(typeof welcome.bridgeId, "string");
    assert.equal(harness.host.stats().extensionReady, true);

    const callPromise = mcp.rpc("tools/call", {
      name: "ask",
      arguments: { prompt: "What is 2+2?", wait_s: 30 },
      _meta: { progressToken: "tok-108" },
    });

    const request = await harness.native.waitFor((frame) => frame.type === "request", {
      label: "extension request",
    });
    assert.equal(request.method, "gemini.ask");
    assert.equal(request.params.prompt, "What is 2+2?");
    assert.equal(request.params.surface, "chat");
    assert.equal(request.params.mode, "Auto");
    assert.ok(request.deadlineMs > 0);

    harness.native.send({ v: 1, type: "progress", id: request.id, state: "thinking" });
    harness.native.send({
      v: 1,
      type: "result",
      id: request.id,
      result: {
        schema: "gemini.result.v1",
        state: "complete",
        answer: "The answer is 4.",
        job_id: "job-108",
        conversation_id: "conv-108",
      },
    });

    const ack = await harness.native.waitFor(
      (frame) => frame.type === "ack" && frame.id === request.id,
      { label: "terminal ack" },
    );
    assert.equal(ack.terminal, true);

    const progress = await mcp.waitFor(
      (message) => message.method === "notifications/progress" && message.params?.progressToken === "tok-108",
      { label: "progress notification" },
    );
    assert.match(String(progress.params.message), /thinking/);

    const response = await callPromise;
    assert.equal(response.error, undefined);
    assert.equal(response.result.isError, undefined);
    const text = response.result.content[0].text;
    const envelope = extractAdvicePayload(text);
    assert.equal(envelope.ok, true, JSON.stringify(envelope));
    assert.match(envelope.answer, /The answer is 4\./);
    assert.equal(envelope.meta.state, "complete");
    assert.equal(envelope.meta.job_id, "job-108");
    assert.equal(envelope.meta.conversation_id, "conv-108");
  });

  test("returns a typed timeout when no job handle arrives before the soft release", { timeout: 20000 }, async (t) => {
    const harness = await createHarness();
    t.after(() => harness.cleanup());
    const mcp = harness.spawnMcp();

    await mcp.rpc("initialize", INIT_PARAMS);
    harness.native.send(HELLO);
    await harness.native.waitFor((frame) => frame.type === "welcome", { label: "welcome" });

    const started = Date.now();
    const callPromise = mcp.rpc("tools/call", { name: "ask", arguments: { prompt: "never answered", wait_s: 0 } });
    const request = await harness.native.waitFor((frame) => frame.type === "request", {
      label: "extension request",
    });

    const call = await callPromise;
    const elapsed = Date.now() - started;
    assert.equal(call.result, undefined);
    assert.equal(call.error.code, -32000);
    assert.equal(call.error.data.code, "timeout");
    assert.equal(call.error.data.detail.reason, "job_id_unavailable");
    assert.ok(elapsed < 10000, `timeout took ${elapsed}ms`);

    // The soft release closes the request but must not look like a hard kill.
    const cancel = await harness.native.waitFor(
      (frame) => frame.type === "cancel" && frame.id === request.id,
      { label: "soft release cancel", timeoutMs: 8000 },
    );
    assert.equal(cancel.reason, "soft_wait");
  });

  test("a soft wait returns a generating handle and leaves the job collectable", { timeout: 30000 }, async (t) => {
    const harness = await createHarness();
    t.after(() => harness.cleanup());
    const mcp = harness.spawnMcp();

    await mcp.rpc("initialize", INIT_PARAMS);
    harness.native.send(HELLO);
    await harness.native.waitFor((frame) => frame.type === "welcome", { label: "welcome" });

    const callPromise = mcp.rpc("tools/call", {
      name: "ask",
      arguments: { prompt: "long running", wait_s: 0 },
      _meta: { progressToken: "tok-soft" },
    });
    const request = await harness.native.waitFor((frame) => frame.type === "request", {
      label: "extension request",
    });
    assert.equal(request.method, "gemini.ask");
    // The transport deadline is the job ceiling, never wait_s.
    assert.ok(
      request.deadlineMs >= TIMEOUTS.hardCeiling - 1000,
      `transport deadline ${request.deadlineMs} must be the job ceiling`,
    );

    harness.native.send({
      v: 1,
      type: "progress",
      id: request.id,
      state: "thinking",
      seq: 1,
      detail: { job_id: "gj_soft_1", job_state: "thinking", answer: "SECRET-PROGRESS" },
    });
    const progress = await mcp.waitFor(
      (message) => message.method === "notifications/progress" && message.params?.progressToken === "tok-soft",
      { label: "progress notification" },
    );
    assert.equal(progress.params.message, "state: thinking");
    // Progress detail is not forwarded; only the validated job id is kept internally.
    assert.equal(JSON.stringify(progress).includes("SECRET-PROGRESS"), false);
    assert.equal(JSON.stringify(progress).includes("gj_soft_1"), false);

    // wait_s:0 has a 3 s minimum floor: the MCP soft timer fires at that floor
    // itself (no added 2 s grace) instead of waiting for the one-hour transport
    // deadline.
    const cancel = await harness.native.waitFor(
      (frame) => frame.type === "cancel" && frame.id === request.id,
      { label: "soft release cancel", timeoutMs: 8000 },
    );
    assert.equal(cancel.reason, "soft_wait", "a soft release must not look like a hard timeout");

    const response = await callPromise;
    assert.equal(response.error, undefined);
    assert.equal(response.result.isError, undefined);
    const envelope = extractAdvicePayload(response.result.content[0].text);
    assert.equal(envelope.ok, true, JSON.stringify(envelope));
    assert.equal(envelope.meta.state, "generating");
    assert.equal(envelope.meta.job_id, "gj_soft_1");
    assert.deepEqual(envelope.meta.flags, ["soft_wait"]);
    assert.equal(envelope.answer, "");

    // The job keeps running: its late terminal is acked as an orphan and never
    // becomes a second MCP response for the closed request.
    harness.native.send({
      v: 1,
      type: "result",
      id: request.id,
      result: { schema: "gemini.result.v1", state: "complete", job_id: "gj_soft_1", answer: "final answer" },
    });
    const ack = await harness.native.waitFor(
      (frame) => frame.type === "ack" && frame.id === request.id && frame.terminal === true,
      { label: "orphan terminal ack" },
    );
    assert.equal(ack.terminal, true);
    await mcp.expectNone(
      (message) => message.id === response.id && (message.result !== undefined || message.error !== undefined),
      { label: "second response for the closed request" },
    );

    // The host slot was released by the soft release, so gemini.result is
    // forwarded (not busy) and returns the job's durable answer.
    const resultPromise = mcp.rpc("tools/call", {
      name: "result",
      arguments: { job_id: "gj_soft_1", wait_s: 10 },
    });
    const resultRequest = await harness.native.waitFor((frame) => frame.type === "request", {
      label: "result request",
    });
    assert.equal(resultRequest.method, "gemini.result");
    assert.equal(resultRequest.params.job_id, "gj_soft_1");
    assert.equal(resultRequest.params.wait_s, 10);

    harness.native.send({
      v: 1,
      type: "result",
      id: resultRequest.id,
      result: {
        schema: "gemini.result.v1",
        state: "complete",
        job_id: "gj_soft_1",
        answer: "final answer",
        flags: [],
      },
    });
    const resultResponse = await resultPromise;
    assert.equal(resultResponse.error, undefined);
    assert.equal(resultResponse.result.isError, undefined);
    const resultEnvelope = extractAdvicePayload(resultResponse.result.content[0].text);
    assert.equal(resultEnvelope.meta.state, "complete");
    assert.match(resultEnvelope.answer, /final answer/);
  });

  test("the MCP soft timer fires at wait_s without adding the transport grace", { timeout: 18000 }, async (t) => {
    const harness = await createHarness();
    t.after(() => harness.cleanup());
    const mcp = harness.spawnMcp();

    await mcp.rpc("initialize", INIT_PARAMS);
    harness.native.send(HELLO);
    await harness.native.waitFor((frame) => frame.type === "welcome", { label: "welcome" });

    const callPromise = mcp.rpc("tools/call", {
      name: "ask",
      // Above the 3 s minimum floor so the distinction from wait_s + 2 s grace is observable.
      arguments: { prompt: "soft timer prompt", wait_s: 3.5 },
    });
    const request = await harness.native.waitFor((frame) => frame.type === "request", {
      label: "ask request",
    });
    // Start the clock once the request is on the wire; the soft timer starts
    // after send, so it can fire a hair before this timestamp.
    const started = Date.now();
    harness.native.send({
      v: 1,
      type: "progress",
      id: request.id,
      state: "thinking",
      seq: 1,
      detail: { job_id: "gj_timer_1" },
    });
    const cancel = await harness.native.waitFor(
      (frame) => frame.type === "cancel" && frame.id === request.id,
      { label: "soft release cancel", timeoutMs: 6000 },
    );
    const elapsed = Date.now() - started;
    assert.equal(cancel.reason, "soft_wait");
    assert.ok(elapsed >= 3000, `soft release fired before wait_s (${elapsed}ms)`);
    assert.ok(
      elapsed < 4600,
      `soft release added the 2 s transport grace (${elapsed}ms for wait_s=3.5, expected ~3500ms)`,
    );

    const response = await callPromise;
    assert.equal(response.error, undefined);
    const envelope = extractAdvicePayload(response.result.content[0].text);
    assert.equal(envelope.meta.state, "generating");
    assert.equal(envelope.meta.job_id, "gj_timer_1");
    assert.deepEqual(envelope.meta.flags, ["soft_wait"]);
  });

  test("prompt calls use the job ceiling as transport deadline regardless of wait_s", { timeout: 30000 }, async (t) => {
    const harness = await createHarness();
    t.after(() => harness.cleanup());
    const mcp = harness.spawnMcp();

    await mcp.rpc("initialize", INIT_PARAMS);
    harness.native.send(HELLO);
    await harness.native.waitFor((frame) => frame.type === "welcome", { label: "welcome" });

    const cases = [
      { prompt: "no wait" },
      { prompt: "short wait", wait_s: 30 },
      { prompt: "detached", detach: true },
    ];
    for (const args of cases) {
      const callPromise = mcp.rpc("tools/call", { name: "ask", arguments: args });
      const request = await harness.native.waitFor((frame) => frame.type === "request", {
        label: `request for ${JSON.stringify(args)}`,
      });
      assert.ok(
        request.deadlineMs >= TIMEOUTS.hardCeiling - 1000,
        `${JSON.stringify(args)}: transport deadline ${request.deadlineMs} must be the job ceiling`,
      );
      harness.native.send({
        v: 1,
        type: "result",
        id: request.id,
        result: { schema: "gemini.result.v1", state: "complete", answer: "done" },
      });
      const response = await callPromise;
      assert.equal(response.error, undefined);
    }
  });

  test("result forwards its wait defaults and cap", { timeout: 20000 }, async (t) => {
    const harness = await createHarness();
    t.after(() => harness.cleanup());
    const mcp = harness.spawnMcp();

    await mcp.rpc("initialize", INIT_PARAMS);
    harness.native.send(HELLO);
    await harness.native.waitFor((frame) => frame.type === "welcome", { label: "welcome" });

    const cases = [
      { args: { job_id: "gj_r1" }, wait_s: WAIT_DEFAULTS.result / 1000, minDeadline: 31000, maxDeadline: 33000 },
      {
        args: { job_id: "gj_r1", wait_s: 600 },
        wait_s: WAIT_DEFAULTS.resultMax / 1000,
        minDeadline: 191000,
        maxDeadline: 193000,
      },
      { args: { job_id: "gj_r1", wait_s: 0 }, wait_s: WAIT_DEFAULTS.minimum / 1000, minDeadline: 14000, maxDeadline: 16000 },
    ];
    for (const { args, wait_s, minDeadline, maxDeadline } of cases) {
      const callPromise = mcp.rpc("tools/call", { name: "result", arguments: args });
      const request = await harness.native.waitFor((frame) => frame.type === "request", {
        label: `result request for ${JSON.stringify(args)}`,
      });
      assert.equal(request.method, "gemini.result");
      assert.equal(request.params.job_id, "gj_r1");
      assert.equal(request.params.wait_s, wait_s, JSON.stringify(args));
      assert.ok(
        request.deadlineMs >= minDeadline && request.deadlineMs <= maxDeadline,
        `${JSON.stringify(args)}: deadline ${request.deadlineMs} not in [${minDeadline}, ${maxDeadline}]`,
      );
      harness.native.send({
        v: 1,
        type: "result",
        id: request.id,
        result: { schema: "gemini.result.v1", state: "complete", job_id: "gj_r1", answer: "done" },
      });
      const response = await callPromise;
      assert.equal(response.error, undefined);
    }
  });

  test("routes approve with metadata and returns a sanitized approval envelope", { timeout: 20000 }, async (t) => {
    const harness = await createHarness();
    t.after(() => harness.cleanup());
    const mcp = harness.spawnMcp();

    await mcp.rpc("initialize", INIT_PARAMS);

    // Missing job_id and over-cap wait_s are rejected locally: nothing reaches the bridge.
    const invalid = await mcp.rpc("tools/call", { name: "approve", arguments: {} });
    assert.equal(invalid.result, undefined);
    assert.equal(invalid.error.code, -32602);
    assert.equal(invalid.error.data.code, "bad_request");
    const overCap = await mcp.rpc("tools/call", {
      name: "approve",
      arguments: { job_id: "gj_1", wait_s: TIMEOUTS.hardCeiling / 1000 + 1 },
    });
    assert.equal(overCap.result, undefined);
    assert.equal(overCap.error.code, -32602);
    assert.equal(overCap.error.data.code, "bad_request");
    assert.equal(harness.native.frames.filter((frame) => frame.type === "request").length, 0);

    harness.native.send(HELLO);
    await harness.native.waitFor((frame) => frame.type === "welcome", { label: "welcome" });

    const callPromise = mcp.rpc("tools/call", {
      name: "approve",
      arguments: { job_id: "gj_1", action: "approve", wait_s: 5 },
    });
    const request = await harness.native.waitFor((frame) => frame.type === "request", {
      label: "approve request",
    });
    assert.equal(request.method, "gemini.approve");
    assert.equal(request.params.job_id, "gj_1");
    assert.equal(request.params.action, "approve");
    assert.equal(request.params.wait_s, 5);
    assert.ok(request.deadlineMs > 5000 && request.deadlineMs <= 7000);

    harness.native.send({ v: 1, type: "progress", id: request.id, state: "requires_action", seq: 3 });
    harness.native.send({
      v: 1,
      type: "result",
      id: request.id,
      result: {
        schema: "gemini.result.v1",
        state: "requires_action",
        job_id: "gj_1",
        answer: "",
        flags: ["needs_user_action"],
        approval: {
          kind: "deep_research_plan",
          action: "start_research",
          start_enabled: true,
          auto_start: false,
          plan: `Plan\u001b[31m step ${"x".repeat(400)}`,
          secret: "dropped",
        },
      },
    });

    const response = await callPromise;
    assert.equal(response.error, undefined);
    assert.equal(response.result.isError, undefined);
    const envelope = extractAdvicePayload(response.result.content[0].text);
    assert.equal(envelope.meta.state, "requires_action");
    assert.equal(envelope.meta.job_id, "gj_1");
    assert.deepEqual(Object.keys(envelope.meta.approval).sort(), [
      "action",
      "auto_start",
      "kind",
      "plan",
      "start_enabled",
    ]);
    assert.equal(envelope.meta.approval.kind, "deep_research_plan");
    assert.equal(envelope.meta.approval.action, "start_research");
    assert.equal(envelope.meta.approval.start_enabled, true);
    assert.equal(envelope.meta.approval.auto_start, false);
    assert.ok(envelope.meta.approval.plan.startsWith("Plan step"));
    assert.ok(new TextEncoder().encode(envelope.meta.approval.plan).byteLength <= 200);

    // The schema maximum is accepted and the transport deadline is bounded by
    // the hard ceiling (the background approval cap is aligned with it).
    const maxCall = mcp.rpc("tools/call", {
      name: "approve",
      arguments: { job_id: "gj_max", action: "approve", wait_s: TIMEOUTS.hardCeiling / 1000 },
    });
    const maxRequest = await harness.native.waitFor((frame) => frame.type === "request", {
      label: "max approve request",
    });
    assert.equal(maxRequest.method, "gemini.approve");
    assert.equal(maxRequest.params.wait_s, TIMEOUTS.hardCeiling / 1000);
    assert.ok(
      maxRequest.deadlineMs > TIMEOUTS.hardCeiling - 1000 &&
        maxRequest.deadlineMs <= TIMEOUTS.hardCeiling,
      `max approve deadline ${maxRequest.deadlineMs} must be bounded by the hard ceiling`,
    );
    harness.native.send({
      v: 1,
      type: "result",
      id: maxRequest.id,
      result: { schema: "gemini.result.v1", state: "complete", job_id: "gj_max", answer: "approved done" },
    });
    const maxResponse = await maxCall;
    assert.equal(maxResponse.error, undefined);
    const maxEnvelope = extractAdvicePayload(maxResponse.result.content[0].text);
    assert.equal(maxEnvelope.meta.state, "complete");
  });

  test("host error detail is allowlisted before it reaches the MCP client", { timeout: 20000 }, async (t) => {
    const harness = await createHarness();
    t.after(() => harness.cleanup());
    const mcp = harness.spawnMcp();

    await mcp.rpc("initialize", INIT_PARAMS);
    harness.native.send(HELLO);
    await harness.native.waitFor((frame) => frame.type === "welcome", { label: "welcome" });

    const callPromise = mcp.rpc("tools/call", { name: "ask", arguments: { prompt: "fails" } });
    const request = await harness.native.waitFor((frame) => frame.type === "request", {
      label: "extension request",
    });
    harness.native.send({
      v: 1,
      type: "error",
      id: request.id,
      code: "busy",
      message: "try later",
      detail: {
        job_id: "gj_1",
        job_state: "thinking",
        retryable: true,
        reason: "busy",
        prompt: "SECRET-PROMPT",
        answer: "SECRET-ANSWER",
        nested: { secret: "SECRET-NESTED" },
      },
    });

    const response = await callPromise;
    assert.equal(response.result, undefined);
    assert.equal(response.error.code, -32000);
    assert.equal(response.error.data.code, "busy");
    assert.deepEqual(response.error.data.detail, {
      job_id: "gj_1",
      job_state: "thinking",
      retryable: true,
      reason: "busy",
    });
    assert.equal(JSON.stringify(response).includes("SECRET"), false);
  });
});

// ---------------------------------------------------------------------------
// Host deadline handling on the UDS leg
// ---------------------------------------------------------------------------

describe("native host request deadlines", () => {
  test("expires a request, reports timeout to the client, and cancels the extension", { timeout: 15000 }, async (t) => {
    const harness = await createHarness();
    t.after(() => harness.cleanup());

    harness.native.send(HELLO);
    await harness.native.waitFor((frame) => frame.type === "welcome", { label: "welcome" });

    const client = await harness.connectUds();
    t.after(() => client.close());
    client.send({ v: 1, type: "auth", token: harness.token });
    assert.equal((await client.nextJson(2000, "auth_ok")).type, "auth_ok");

    const started = Date.now();
    client.send({
      v: 1,
      type: "request",
      id: "local-timeout",
      method: "gemini.ask",
      params: { prompt: "slow" },
      deadlineMs: 100,
    });

    const request = await harness.native.waitFor((frame) => frame.type === "request", {
      label: "extension request",
    });
    const errorFrame = await client.nextJson(3000, "timeout error");
    assert.equal(errorFrame.type, "error");
    assert.equal(errorFrame.id, "local-timeout");
    assert.equal(errorFrame.code, "timeout");

    const cancel = await harness.native.waitFor(
      (frame) => frame.type === "cancel" && frame.id === request.id,
      { label: "extension cancel" },
    );
    assert.equal(cancel.reason, "timeout");
    assert.ok(Date.now() - started < 2000, "deadline must fire promptly");
  });
});
