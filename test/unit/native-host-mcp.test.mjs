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
import { extractAdvicePayload } from "../../bridge/protocol.mjs";
import { MCP_PROTOCOL_VERSIONS } from "../../bridge/mcp-server.mjs";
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
    assert.equal(typeof authOk.maxInflight, "number");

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
      ["ask", "reply", "result", "status", "task"],
    );
    for (const tool of list.result.tools) {
      assert.equal(tool.inputSchema.type, "object");
      assert.equal(typeof tool.description, "string");
    }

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

  test("returns a typed timeout when the extension never answers", { timeout: 20000 }, async (t) => {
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
    assert.equal(call.error.data.code, "timeout");
    assert.ok(elapsed < 8000, `timeout took ${elapsed}ms`);

    // The pending extension request must be cancelled, never left running.
    await harness.native.waitFor((frame) => frame.type === "cancel" && frame.id === request.id, {
      label: "extension cancel",
    });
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
