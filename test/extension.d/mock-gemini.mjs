#!/usr/bin/env node
/*
 * Gemini-shaped mock server for extension e2e tests.
 *
 * Zero dependencies, Node ESM. It serves two Gemini-like frontends and streams
 * length-prefixed JSON frames using both framing conventions observed on the
 * real product:
 *
 *   WebChannel/processSession  "<utf16 length>\n<json>"   length excludes LF
 *   StreamGenerate             ")]}'\n" guard, then
 *                              "<utf16 length>\n<json>"   length includes LF
 *
 * Angular-like page (/app): rich-textarea + Quill `.ql-editor`, send button,
 * model-response / message-content / markdown-main-panel, response-footer with
 * animated -> complete class, message-actions toolbar, stop button and error
 * snackbar. React-like page (/app/react): data-chat-scrollport articles,
 * section[data-test-id] turns and a Lexical composer.
 *
 * HTTP API
 *   GET  /app                  Angular-like Gemini page
 *   GET  /app/react            React-like Gemini page
 *   GET  /mock/stream          streaming answer (POST JSON body also accepted)
 *   GET  /mock/state           config, counters, received prompts, streams
 *   GET  /mock/prompts         received prompts and stream records
 *   POST /mock/reset           clear prompts, streams and counters
 *   POST /mock/config          merge server defaults
 *   GET  /mock/health          liveness
 *   GET  /mock-client.js       page script (no dependencies, no eval)
 *   GET  /mock.css             page styles
 *
 * /mock/stream options (query string or JSON body; body wins over query):
 *   prompt        text to answer (also accepts Gemini-shaped contents)
 *   scenario      normal | thinking | freeze | stop | error | stopped
 *   framing       webchannel | streamgenerate | both
 *   thinkingMs    0..60000; the thinking scenario defaults to 2000..6000
 *   chunkDelayMs  delay between frames (default 60)
 *   chunkSize     characters per text frame (default 24)
 *   text          answer override
 *   freezeAfter   text frames before a freeze (default 2)
 *   stopAfter     text frames before a stopped marker (default 2)
 *   errorCode     StreamGenerate error code (default 1013)
 *   page          label recorded with the prompt (angular|react)
 *   promptRules   { [prefix]: { chunkDelayMs?, text?, scenario?, ... } } applied
 *                 when the prompt starts with prefix (explicit request fields win)
 *
 * The served pages expose window.__mock = {send, stop, reset, prompts,
 * streams, active, scenario, framing} for e2e drivers.
 *
 * CLI
 *   node test/extension.d/mock-gemini.mjs [--host 127.0.0.1] [--port 0]
 *   node test/extension.d/mock-gemini.mjs --smoke
 */

import { createServer } from "node:http";
import { pathToFileURL } from "node:url";

const DEFAULT_HOST = "127.0.0.1";
const BODY_LIMIT_BYTES = 1024 * 1024;

/** XSSI guard written once by StreamGenerate responses. */
export const XSSI_PREFIX = ")]}'\n";

/** Scenario names accepted by /mock/stream. */
export const SCENARIOS = Object.freeze(["normal", "thinking", "freeze", "stop", "error", "stopped"]);

/** Framing names accepted by /mock/stream. */
export const FRAMINGS = Object.freeze(["webchannel", "streamgenerate", "both"]);

/** Defaults for every stream option that can be set globally. */
export const DEFAULT_CONFIG = Object.freeze({
  scenario: "normal",
  framing: "webchannel",
  thinkingMs: null,
  chunkDelayMs: 60,
  chunkSize: 24,
  text: null,
  freezeAfter: 2,
  stopAfter: 2,
  errorCode: 1013,
  promptRules: null
});

const SCENARIO_ALIASES = Object.freeze({
  normal: "normal",
  answer: "normal",
  default: "normal",
  thinking: "thinking",
  think: "thinking",
  pause: "thinking",
  freeze: "freeze",
  frozen: "freeze",
  stop: "freeze",
  error: "error",
  failure: "error",
  fail: "error",
  stopped: "stopped",
  stop_marker: "stopped",
  stopped_marker: "stopped"
});

/**
 * Normalize a scenario name or alias. Throws a TypeError for unknown names so
 * tests notice typos instead of silently getting "normal".
 * @param {unknown} value
 * @returns {"normal"|"thinking"|"freeze"|"error"|"stopped"}
 */
export function normalizeScenario(value) {
  if (value === null || value === undefined || value === "") return "normal";
  const key = String(value).trim().toLowerCase().replace(/[\s-]+/g, "_");
  const scenario = SCENARIO_ALIASES[key];
  if (!scenario) throw new TypeError("unknown scenario: " + value);
  return scenario;
}

/**
 * Normalize a framing name or alias.
 * @param {unknown} value
 * @returns {"webchannel"|"streamgenerate"|"both"}
 */
export function normalizeFraming(value) {
  if (value === null || value === undefined || value === "") return "webchannel";
  const key = String(value).trim().toLowerCase().replace(/[\s_-]+/g, "");
  if (key === "webchannel" || key === "web" || key === "processsession") return "webchannel";
  if (key === "streamgenerate" || key === "stream" || key === "jspb") return "streamgenerate";
  if (key === "both" || key === "mixed" || key === "dual") return "both";
  throw new TypeError("unknown framing: " + value);
}

function clampInteger(value, min, max, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, Math.round(number)));
}

function normalizeConfig(patch) {
  const config = {};
  if (!patch || typeof patch !== "object") return config;
  if (patch.scenario !== undefined) config.scenario = normalizeScenario(patch.scenario);
  if (patch.framing !== undefined) config.framing = normalizeFraming(patch.framing);
  if (patch.thinkingMs !== undefined) {
    config.thinkingMs = patch.thinkingMs === null || patch.thinkingMs === ""
      ? null
      : clampInteger(patch.thinkingMs, 0, 60000, null);
  }
  if (patch.chunkDelayMs !== undefined) config.chunkDelayMs = clampInteger(patch.chunkDelayMs, 0, 5000, DEFAULT_CONFIG.chunkDelayMs);
  if (patch.chunkSize !== undefined) config.chunkSize = clampInteger(patch.chunkSize, 1, 1000, DEFAULT_CONFIG.chunkSize);
  if (patch.text !== undefined) config.text = typeof patch.text === "string" && patch.text !== "" ? patch.text : null;
  if (patch.freezeAfter !== undefined) config.freezeAfter = clampInteger(patch.freezeAfter, 0, 1000, DEFAULT_CONFIG.freezeAfter);
  if (patch.stopAfter !== undefined) config.stopAfter = clampInteger(patch.stopAfter, 0, 1000, DEFAULT_CONFIG.stopAfter);
  if (patch.errorCode !== undefined) config.errorCode = clampInteger(patch.errorCode, 1, 99999, DEFAULT_CONFIG.errorCode);
  if (patch.promptRules !== undefined) {
    if (patch.promptRules === null) {
      config.promptRules = null;
    } else if (patch.promptRules && typeof patch.promptRules === "object" && !Array.isArray(patch.promptRules)) {
      const rules = {};
      for (const [prefix, rule] of Object.entries(patch.promptRules)) {
        if (typeof prefix !== "string" || prefix.length === 0) continue;
        if (!rule || typeof rule !== "object" || Array.isArray(rule)) continue;
        const cleaned = Object.assign({}, rule);
        delete cleaned.promptRules;
        const normalized = normalizeConfig(cleaned);
        if (Object.keys(normalized).length > 0) rules[prefix] = normalized;
      }
      config.promptRules = Object.keys(rules).length > 0 ? rules : null;
    }
  }
  return config;
}

/**
 * Split an answer into fixed-size text chunks.
 * @param {unknown} text
 * @param {number} [size]
 * @returns {string[]}
 */
export function splitTextChunks(text, size = DEFAULT_CONFIG.chunkSize) {
  const value = text === null || text === undefined ? "" : String(text);
  const width = Math.max(1, Math.round(Number(size) || DEFAULT_CONFIG.chunkSize));
  const chunks = [];
  for (let index = 0; index < value.length; index += width) {
    chunks.push(value.slice(index, index + width));
  }
  return chunks;
}

/**
 * Pick the framing convention for one frame index. "both" alternates
 * WebChannel first so a single stream exercises both parsers.
 * @param {unknown} framing
 * @param {number} index
 * @returns {"webchannel"|"streamgenerate"}
 */
export function conventionForFrame(framing, index) {
  const normalized = normalizeFraming(framing);
  if (normalized === "both") return index % 2 === 0 ? "webchannel" : "streamgenerate";
  return normalized;
}

/**
 * Encode one length-prefixed Gemini frame. WebChannel declares the JSON length
 * (LF excluded); StreamGenerate declares JSON length + 1 (LF included).
 * @param {"webchannel"|"streamgenerate"|string} convention
 * @param {unknown} value
 * @returns {string}
 */
export function encodeGeminiFrame(convention, value) {
  const json = JSON.stringify(value);
  const length = convention === "streamgenerate" ? json.length + 1 : json.length;
  return length + "\n" + json;
}

/**
 * Build a WebChannel/processSession JSPB payload. The candidate lives at the
 * documented [1][6][i][3][3] path and carries text at [1][0], thoughts at
 * [37][0][0], and terminal flags at [8][0] / [9][0].
 * @param {{text?: string, thoughts?: string, complete?: boolean, stopped?: boolean, error?: boolean}} [info]
 * @returns {unknown[]}
 */
export function webChannelPayload(info = {}) {
  const terminal = info.complete === true || info.stopped === true || info.error === true;
  const candidate = [];
  candidate[1] = [typeof info.text === "string" ? info.text : ""];
  if (info.thoughts) candidate[37] = [[String(info.thoughts)]];
  candidate[8] = [terminal ? 2 : 1];

  const root = [];
  root[1] = [];
  root[1][6] = [];
  root[1][6][0] = [];
  root[1][6][0][3] = [];
  root[1][6][0][3][3] = candidate;
  if (info.stopped) root[25] = "stopped";
  else if (info.error) root[25] = "error";
  else if (info.complete) root[25] = "response_committed";
  return root;
}

/**
 * Build a StreamGenerate/JSPB payload: one ["wrb.fr", ...] row whose inner JSON
 * carries text at [4][0][1][0], thoughts at [37][0][0], the terminal flag at
 * [8][0] and an application error code at row[5][2][0][1][0].
 * @param {{text?: string, thoughts?: string, complete?: boolean, stopped?: boolean, error?: boolean, errorCode?: number, responseId?: string}} [info]
 * @returns {unknown[]}
 */
export function streamGeneratePayload(info = {}) {
  const terminal = info.complete === true || info.stopped === true || info.error === true;
  const inner = [];
  inner[1] = ["mock-conversation", info.responseId || "mock-response"];
  inner[4] = [["mock-rcid", [typeof info.text === "string" ? info.text : ""]]];
  if (info.thoughts) inner[37] = [[String(info.thoughts)]];
  inner[8] = [terminal ? 2 : 1];
  if (info.stopped) inner[25] = "stopped";

  const row = ["wrb.fr", null, JSON.stringify(inner), null, null, null, "generic"];
  if (info.error) row[5] = [null, null, [[null, [Number(info.errorCode) || 1013]]]];
  return [row];
}

function defaultAnswer(prompt) {
  const quoted = prompt ? 'You said: "' + prompt + '". ' : "";
  return quoted +
    "This is a mock Gemini response from the local test server. " +
    "It streams in small chunks so the page can render each piece as it arrives, " +
    "then marks the response footer complete.";
}

function randomThinkingMs() {
  return Math.floor(2000 + Math.random() * 4001);
}

function extractPromptFromBody(body) {
  if (!body || typeof body !== "object") return null;
  if (typeof body.prompt === "string") return body.prompt;
  if (typeof body.text === "string") return body.text;
  const contents = body.contents;
  if (Array.isArray(contents)) {
    for (const content of contents) {
      const parts = content && content.parts;
      if (!Array.isArray(parts)) continue;
      for (const part of parts) {
        if (part && typeof part.text === "string") return part.text;
      }
    }
  }
  return null;
}

function createEmptyState() {
  return {
    prompts: [],
    streams: [],
    counters: { requests: 0, prompts: 0, streams: 0 },
    lastRequestAt: null
  };
}

function nowIso() {
  return new Date().toISOString();
}

function createSession() {
  let resolveCanceled = null;
  const canceled = new Promise((resolve) => { resolveCanceled = resolve; });
  const timers = new Set();
  const session = {
    canceled: false,
    wait(ms) {
      const delay = Number(ms);
      if (session.canceled || !(delay > 0)) return Promise.resolve();
      return new Promise((resolve) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          timers.delete(timer);
          resolve();
        };
        const timer = setTimeout(finish, delay);
        timers.add(timer);
        canceled.then(finish);
      });
    },
    hold() {
      return canceled;
    },
    cancel() {
      if (session.canceled) return;
      session.canceled = true;
      if (resolveCanceled) resolveCanceled();
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
    }
  };
  return session;
}

function readRequestBody(request, limit = BODY_LIMIT_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    request.on("data", (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error("request body exceeds " + limit + " bytes"));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    request.on("error", reject);
  });
}

function sendJson(response, status, value, headers = {}) {
  if (response.writableEnded || response.destroyed) return;
  const body = JSON.stringify(value, null, 2) + "\n";
  response.writeHead(status, Object.assign({
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
    "Access-Control-Allow-Origin": "*"
  }, headers));
  response.end(body);
}

function sendText(response, status, body, contentType, headers = {}) {
  if (response.writableEnded || response.destroyed) return;
  response.writeHead(status, Object.assign({
    "Content-Type": contentType,
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Access-Control-Allow-Origin": "*"
  }, headers));
  response.end(body);
}

function sendMethodNotAllowed(response, allowed) {
  sendJson(response, 405, { error: "method_not_allowed", allowed }, { Allow: allowed.join(", ") });
}

function escapeAttribute(value) {
  return String(value === null || value === undefined ? "" : value)
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function listen(server, port, host) {
  return new Promise((resolve, reject) => {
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
    server.listen(port, host);
  });
}

/**
 * Local Gemini-shaped mock server.
 *
 * @example
 * const mock = await startMockGeminiServer();
 * // open mock.url + "/app" in the e2e browser
 * await mock.close();
 */
export class MockGeminiServer {
  /**
   * @param {Record<string, unknown>} [options] host, port, and DEFAULT_CONFIG keys.
   */
  constructor(options = {}) {
    this.host = typeof options.host === "string" && options.host ? options.host : DEFAULT_HOST;
    this.requestedPort = options.port === undefined || options.port === null ? 0 : Number(options.port);
    this.config = Object.assign({}, DEFAULT_CONFIG, normalizeConfig(options));
    this.state = createEmptyState();
    this.startedAt = null;
    this.activeResponses = new Set();
    this.sockets = new Set();

    this.server = createServer((request, response) => {
      this.handle(request, response).catch((error) => {
        if (!response.headersSent) {
          sendJson(response, 500, { error: "internal_error", message: String((error && error.message) || error) });
        } else {
          try {
            response.destroy(error);
          } catch (_) {
            // The response is already gone.
          }
        }
      });
    });

    this.server.on("connection", (socket) => {
      this.sockets.add(socket);
      socket.on("close", () => this.sockets.delete(socket));
    });
  }

  /** Actual bound address, or a placeholder before start(). */
  address() {
    const address = this.server.address();
    if (!address || typeof address === "string") return { host: this.host, port: null, url: null };
    return { host: address.address, port: address.port, url: "http://" + address.address + ":" + address.port };
  }

  /** Base URL once listening, otherwise null. */
  get url() {
    return this.address().url;
  }

  /** Actual port once listening, otherwise null. */
  get port() {
    return this.address().port;
  }

  /**
   * Listen on an ephemeral port unless one was requested.
   * @param {{host?: string, port?: number}} [options]
   */
  async start(options = {}) {
    if (this.server.listening) return this.address();
    const host = typeof options.host === "string" && options.host ? options.host : this.host;
    const port = options.port === undefined || options.port === null ? this.requestedPort : Number(options.port);
    await listen(this.server, port, host);
    this.host = host;
    this.startedAt = nowIso();
    return this.address();
  }

  /** Destroy open streams and stop listening. Safe to call more than once. */
  async close() {
    for (const response of this.activeResponses) {
      try {
        response.destroy();
      } catch (_) {
        // Already gone.
      }
    }
    this.activeResponses.clear();
    if (!this.server.listening) return;
    await new Promise((resolve) => {
      this.server.close(() => resolve());
      if (typeof this.server.closeAllConnections === "function") {
        this.server.closeAllConnections();
      } else {
        for (const socket of this.sockets) socket.destroy();
      }
    });
  }

  /** Clear prompts, streams and counters. Config is kept. */
  reset() {
    this.state.prompts.length = 0;
    this.state.streams.length = 0;
    this.state.counters.requests = 0;
    this.state.counters.prompts = 0;
    this.state.counters.streams = 0;
    this.state.lastRequestAt = null;
    return this.snapshot();
  }

  /** Merge validated defaults into the config. */
  configure(patch) {
    Object.assign(this.config, normalizeConfig(patch));
    return Object.assign({}, this.config);
  }

  /** Copy of config, counters, prompts and stream records. */
  snapshot() {
    return {
      config: Object.assign({}, this.config),
      counts: Object.assign({}, this.state.counters),
      prompts: this.state.prompts.map((item) => Object.assign({}, item)),
      streams: this.state.streams.map((item) => Object.assign({}, item))
    };
  }

  resolveStreamOptions(url, body) {
    const merged = Object.assign({}, this.config);
    delete merged.promptRules;
    const keys = [
      "prompt", "scenario", "framing", "thinkingMs", "chunkDelayMs", "chunkSize",
      "text", "freezeAfter", "stopAfter", "errorCode", "page"
    ];
    const explicit = new Set();
    for (const key of keys) {
      if (url.searchParams.has(key)) {
        merged[key] = url.searchParams.get(key);
        explicit.add(key);
      }
    }
    if (body && typeof body === "object" && !Array.isArray(body)) {
      for (const key of keys) {
        if (body[key] !== undefined && body[key] !== null) {
          merged[key] = body[key];
          explicit.add(key);
        }
      }
    }

    let prompt = typeof merged.prompt === "string" ? merged.prompt : "";
    if (!prompt) {
      const extracted = extractPromptFromBody(body);
      if (typeof extracted === "string") prompt = extracted;
    }

    // Per-prompt rules let one mock server hold a slow response for one tab
    // while another prompt streams normally; explicit request fields win.
    const rules = this.config.promptRules;
    if (prompt && rules && typeof rules === "object") {
      const prefixes = Object.keys(rules).sort((a, b) => b.length - a.length);
      for (const prefix of prefixes) {
        if (!prompt.startsWith(prefix)) continue;
        for (const [key, value] of Object.entries(rules[prefix])) {
          if (!explicit.has(key)) merged[key] = value;
        }
        break;
      }
    }

    const scenario = normalizeScenario(merged.scenario);
    const framing = normalizeFraming(merged.framing);
    const thinkingMs = merged.thinkingMs === null || merged.thinkingMs === undefined || merged.thinkingMs === ""
      ? null
      : clampInteger(merged.thinkingMs, 0, 60000, null);

    return {
      prompt,
      scenario,
      framing,
      thinkingMs,
      chunkDelayMs: clampInteger(merged.chunkDelayMs, 0, 5000, DEFAULT_CONFIG.chunkDelayMs),
      chunkSize: clampInteger(merged.chunkSize, 1, 1000, DEFAULT_CONFIG.chunkSize),
      text: typeof merged.text === "string" && merged.text !== "" ? merged.text : null,
      freezeAfter: clampInteger(merged.freezeAfter, 0, 1000, DEFAULT_CONFIG.freezeAfter),
      stopAfter: clampInteger(merged.stopAfter, 0, 1000, DEFAULT_CONFIG.stopAfter),
      errorCode: clampInteger(merged.errorCode, 1, 99999, DEFAULT_CONFIG.errorCode),
      page: typeof merged.page === "string" ? merged.page.slice(0, 40) : "unknown"
    };
  }

  async handle(request, response) {
    this.state.counters.requests += 1;
    this.state.lastRequestAt = nowIso();

    const url = new URL(request.url || "/", "http://" + (request.headers.host || this.host));
    const path = url.pathname.replace(/\/+$/, "") || "/";
    const method = request.method || "GET";

    if (method === "OPTIONS") {
      response.writeHead(204, {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
        "Access-Control-Allow-Headers": "content-type"
      });
      response.end();
      return;
    }

    if (path === "/") {
      if (method !== "GET") return sendMethodNotAllowed(response, ["GET"]);
      response.writeHead(302, { Location: "/app", "Cache-Control": "no-store" });
      response.end();
      return;
    }

    if (path === "/app" || path === "/app/react") {
      if (method !== "GET") return sendMethodNotAllowed(response, ["GET"]);
      const react = path === "/app/react";
      return sendText(response, 200, react ? renderReactPage(this.config) : renderAngularPage(this.config), "text/html; charset=utf-8");
    }

    if (path === "/mock-client.js") {
      if (method !== "GET") return sendMethodNotAllowed(response, ["GET"]);
      return sendText(response, 200, CLIENT_JS, "text/javascript; charset=utf-8");
    }

    if (path === "/mock.css") {
      if (method !== "GET") return sendMethodNotAllowed(response, ["GET"]);
      return sendText(response, 200, CLIENT_CSS, "text/css; charset=utf-8");
    }

    if (path === "/favicon.ico") {
      response.writeHead(204);
      response.end();
      return;
    }

    if (path === "/mock/health") {
      if (method !== "GET") return sendMethodNotAllowed(response, ["GET"]);
      return sendJson(response, 200, {
        ok: true,
        name: "mock-gemini",
        pid: process.pid,
        startedAt: this.startedAt,
        uptimeMs: this.startedAt ? Date.now() - Date.parse(this.startedAt) : 0
      });
    }

    if (path === "/mock/state") {
      if (method !== "GET") return sendMethodNotAllowed(response, ["GET"]);
      return sendJson(response, 200, this.snapshot());
    }

    if (path === "/mock/prompts") {
      if (method !== "GET") return sendMethodNotAllowed(response, ["GET"]);
      return sendJson(response, 200, {
        counts: Object.assign({}, this.state.counters),
        prompts: this.state.prompts.map((item) => Object.assign({}, item)),
        streams: this.state.streams.map((item) => Object.assign({}, item))
      });
    }

    if (path === "/mock/reset") {
      if (method !== "POST" && method !== "DELETE") return sendMethodNotAllowed(response, ["POST", "DELETE"]);
      return sendJson(response, 200, { ok: true, state: this.reset() });
    }

    if (path === "/mock/config") {
      if (method === "GET") return sendJson(response, 200, { config: Object.assign({}, this.config) });
      if (method !== "POST") return sendMethodNotAllowed(response, ["GET", "POST"]);
      const raw = await readRequestBody(request);
      let patch = {};
      if (raw.trim()) {
        try {
          patch = JSON.parse(raw);
        } catch (_) {
          return sendJson(response, 400, { error: "invalid_json" });
        }
      }
      try {
        return sendJson(response, 200, { ok: true, config: this.configure(patch) });
      } catch (error) {
        return sendJson(response, 400, { error: "invalid_config", message: String((error && error.message) || error) });
      }
    }

    if (path === "/mock/stream") {
      return this.stream(request, response, url);
    }

    return sendJson(response, 404, { error: "not_found", path });
  }

  async stream(request, response, url) {
    const method = request.method || "GET";
    if (method !== "GET" && method !== "POST") return sendMethodNotAllowed(response, ["GET", "POST"]);

    let body = {};
    if (method === "POST") {
      const raw = await readRequestBody(request);
      if (raw.trim()) {
        try {
          body = JSON.parse(raw);
        } catch (_) {
          return sendJson(response, 400, { error: "invalid_json" });
        }
      }
    }

    let options;
    try {
      options = this.resolveStreamOptions(url, body);
    } catch (error) {
      return sendJson(response, 400, { error: "invalid_option", message: String((error && error.message) || error) });
    }

    const promptId = "prompt-" + (++this.state.counters.prompts);
    this.state.prompts.push({
      id: promptId,
      prompt: options.prompt,
      scenario: options.scenario,
      framing: options.framing,
      page: options.page,
      at: nowIso()
    });

    const record = {
      id: "stream-" + (++this.state.counters.streams),
      promptId,
      prompt: options.prompt,
      scenario: options.scenario,
      framing: options.framing,
      status: "open",
      aborted: false,
      chunks: 0,
      bytes: 0,
      startedAt: nowIso(),
      endedAt: null
    };
    this.state.streams.push(record);
    this.activeResponses.add(response);

    const session = createSession();
    response.on("close", () => {
      session.cancel();
      if (!record.endedAt) {
        record.aborted = true;
        record.endedAt = nowIso();
      }
      if (record.status === "open" || record.status === "frozen") record.status = "aborted";
    });

    response.writeHead(200, {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "X-Mock-Scenario": options.scenario,
      "X-Mock-Framing": options.framing,
      "Access-Control-Allow-Origin": "*"
    });
    response.flushHeaders();

    let frameIndex = 0;
    const emit = (info) => {
      if (session.canceled || response.writableEnded || response.destroyed) return false;
      const convention = conventionForFrame(options.framing, frameIndex);
      frameIndex += 1;
      const payload = convention === "streamgenerate" ? streamGeneratePayload(info) : webChannelPayload(info);
      const frame = encodeGeminiFrame(convention, payload);
      response.write(frame);
      record.chunks += 1;
      record.bytes += Buffer.byteLength(frame);
      return true;
    };

    const answer = options.text !== null ? options.text : defaultAnswer(options.prompt);
    const chunks = splitTextChunks(answer, options.chunkSize);
    let streamedText = "";
    const emitText = (chunk) => {
      streamedText += chunk;
      return emit({ text: streamedText, responseId: record.id });
    };

    try {
      if (options.framing !== "webchannel") response.write(XSSI_PREFIX);

      if (options.scenario === "thinking") {
        emit({ thoughts: "Thinking about the prompt...", responseId: record.id });
        await session.wait(options.thinkingMs === null ? randomThinkingMs() : options.thinkingMs);
      }

      if (session.canceled) return;

      if (options.scenario === "error") {
        if (chunks.length) {
          emitText(chunks[0]);
          await session.wait(options.chunkDelayMs);
        }
        emit({ text: streamedText, error: true, errorCode: options.errorCode, complete: true, responseId: record.id });
        record.status = "error";
        return;
      }

      if (options.scenario === "stopped") {
        const count = Math.min(options.stopAfter, chunks.length);
        for (let index = 0; index < count; index += 1) {
          emitText(chunks[index]);
          await session.wait(options.chunkDelayMs);
          if (session.canceled) return;
        }
        emit({ text: streamedText, stopped: true, complete: true, responseId: record.id });
        record.status = "stopped";
        return;
      }

      if (options.scenario === "freeze") {
        const count = Math.min(options.freezeAfter, chunks.length);
        for (let index = 0; index < count; index += 1) {
          emitText(chunks[index]);
          await session.wait(options.chunkDelayMs);
          if (session.canceled) return;
        }
        record.status = "frozen";
        await session.hold();
        return;
      }

      for (let index = 0; index < chunks.length; index += 1) {
        emitText(chunks[index]);
        await session.wait(options.chunkDelayMs);
        if (session.canceled) return;
      }
      emit({ text: streamedText, complete: true, responseId: record.id });
      record.status = "completed";
    } finally {
      if (!response.writableEnded && !response.destroyed) response.end();
      if (!record.endedAt) record.endedAt = nowIso();
      if (record.status === "open") record.status = record.aborted ? "aborted" : "incomplete";
      if (record.status === "frozen" && record.aborted) record.status = "aborted";
      this.activeResponses.delete(response);
    }
  }
}

/**
 * Create a mock server without starting it.
 * @param {Record<string, unknown>} [options]
 * @returns {MockGeminiServer}
 */
export function createMockGeminiServer(options = {}) {
  return new MockGeminiServer(options);
}

/**
 * Create and start a mock server on an ephemeral port by default.
 * @param {Record<string, unknown>} [options]
 * @returns {Promise<MockGeminiServer>}
 */
export async function startMockGeminiServer(options = {}) {
  const mock = new MockGeminiServer(options);
  await mock.start();
  return mock;
}

function renderAngularPage(config) {
  const scenario = escapeAttribute(config.scenario);
  const framing = escapeAttribute(config.framing);
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Mock Gemini - Angular surface</title>
  <link rel="stylesheet" href="/mock.css">
  <script src="/mock-client.js" defer></script>
</head>
<body data-frontend="angular" data-scenario="${scenario}" data-framing="${framing}" data-mock-mode="normal" data-temporary="false">
  <header class="top-bar">
    <span class="brand">Gemini</span>
    <span class="mock-badge">mock</span>
    <gem-segmented-button class="surface-toggle" data-test-id="surface-toggle" aria-label="Chat or Task">
      <button type="button" role="tab" data-surface="chat" aria-pressed="true">Chat</button>
      <button type="button" role="tab" data-surface="task" aria-pressed="false">Task</button>
    </gem-segmented-button>
    <nav class="surface-nav" aria-label="Mock surfaces">
      <a href="/app" aria-current="page">Angular</a>
      <a href="/app/react">React</a>
    </nav>
  </header>
  <main class="app-shell">
    <div class="temporary-banner" data-test-id="temporary-chat-banner" hidden>
      <span class="temporary-label">Temporary chat</span>
      <button type="button" data-test-id="temporary-exit" aria-label="Turn off temporary chat">Turn off</button>
    </div>
    <div class="mock-toolbar">
      <button type="button" class="new-chat" data-test-id="new-chat-button" aria-label="New chat" hidden>New chat</button>
      <span class="mock-mode" data-test-id="mock-mode">normal</span>
    </div>
    <section class="chat-history" id="chat-history" aria-live="polite" aria-label="Chat history"></section>
    <div class="tool-chips" data-test-id="tool-chips" aria-label="Active tools"></div>
    <form class="composer" id="composer" autocomplete="off">
      <rich-textarea class="composer-box" aria-label="Enter a prompt here">
        <div class="ql-editor" contenteditable="true" role="textbox" aria-label="Enter a prompt here" data-placeholder="Ask Gemini"></div>
      </rich-textarea>
      <button class="tool-menu-button" type="button" aria-label="Upload &amp; tools" aria-haspopup="menu" aria-expanded="false">
        <mat-icon fonticon="add" aria-hidden="true">add</mat-icon>
      </button>
      <button class="send-button submit" type="button" aria-label="Send message">
        <mat-icon fonticon="send" aria-hidden="true">send</mat-icon>
      </button>
      <button class="send-button stop" type="button" aria-label="Stop response" hidden>
        <mat-icon fonticon="stop" aria-hidden="true">stop</mat-icon>
      </button>
    </form>
    <div class="tool-menu" role="menu" data-test-id="tool-menu" hidden>
      <button type="button" role="menuitem" data-tool="Search Google">Search Google</button>
      <button type="button" role="menuitem" data-tool="Deep research">Deep research</button>
      <button type="button" role="menuitem" data-tool="Create image">Create image</button>
      <button type="button" role="menuitem" data-tool="More tools" data-submenu="more">More tools</button>
      <button type="button" role="menuitem" data-tool="Try Ultra" data-upsell="true">Try Ultra</button>
      <button type="button" role="menuitem" data-tool="Create music" disabled>Create music</button>
    </div>
    <div class="tool-menu tool-submenu" role="menu" data-test-id="tool-submenu" hidden>
      <button type="button" role="menuitem" data-tool="Canvas">Canvas</button>
    </div>
  </main>
</body>
</html>`;
}

function renderReactPage(config) {
  const scenario = escapeAttribute(config.scenario);
  const framing = escapeAttribute(config.framing);
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Mock Gemini - React surface</title>
  <link rel="stylesheet" href="/mock.css">
  <script src="/mock-client.js" defer></script>
</head>
<body data-frontend="react" data-scenario="${scenario}" data-framing="${framing}">
  <header class="top-bar">
    <span class="brand">Gemini</span>
    <span class="mock-badge">mock</span>
    <nav class="surface-nav" aria-label="Mock surfaces">
      <a href="/app">Angular</a>
      <a href="/app/react" aria-current="page">React</a>
    </nav>
  </header>
  <main class="app-shell">
    <div class="chat-scrollport" data-chat-scrollport aria-live="polite" aria-label="Chat history"></div>
    <form class="composer" id="composer" autocomplete="off">
      <section class="lexical-input" data-test-id="prompt-input" data-lexical-editor="true" contenteditable="true" role="textbox" aria-label="Enter a prompt here" data-placeholder="Ask Gemini"></section>
      <button class="send-button submit" type="button" data-test-id="send-button" aria-label="Send message">Send</button>
      <button class="send-button stop" type="button" data-test-id="stop-button" aria-label="Stop response" hidden>Stop</button>
    </form>
  </main>
</body>
</html>`;
}

/*
 * The page script is written as a normal function and serialized with
 * toString(). It is parsed (and linted) as part of this module, but only ever
 * executes in the browser, where it uses DOM APIs alone: no dependencies, no
 * eval, no timers driving rendering.
 */
function clientMain() {
  "use strict";

  const FRONTEND = document.body.dataset.frontend === "react" ? "react" : "angular";
  const history = FRONTEND === "react"
    ? document.querySelector("[data-chat-scrollport]")
    : document.querySelector("#chat-history");
  const composer = FRONTEND === "react"
    ? document.querySelector('[data-test-id="prompt-input"]')
    : document.querySelector("rich-textarea .ql-editor");
  const sendButton = document.querySelector('button[aria-label="Send message"]');
  const stopButton = document.querySelector('button[aria-label="Stop response"]');
  const form = document.querySelector("#composer");

  // Optional Gemini UI fixtures: the Angular page carries the Chat/Task
  // toggle, the "Upload & tools" menu, removable tool chips, the Temporary
  // Chat banner, the Deep Research plan card and generated media. The React
  // page has none of them, so every access below is guarded.
  const surfaceToggle = document.querySelector("[data-test-id='surface-toggle']");
  const temporaryBanner = document.querySelector("[data-test-id='temporary-chat-banner']");
  const temporaryExit = document.querySelector("[data-test-id='temporary-exit']");
  const newChatButton = document.querySelector("[data-test-id='new-chat-button']");
  const toolMenuButton = document.querySelector(".tool-menu-button");
  const toolMenu = document.querySelector("[data-test-id='tool-menu']");
  const toolSubmenu = document.querySelector("[data-test-id='tool-submenu']");
  const chipHost = document.querySelector("[data-test-id='tool-chips']");
  const modeLabel = document.querySelector("[data-test-id='mock-mode']");

  let active = null;
  let turnCount = 0;
  const state = { prompts: [], streams: [] };
  // Page-level fixture switches, independent of the HTTP stream scenario:
  // mode is normal | approval | approval_disabled | media | media_blob,
  // temporary is off | on | locked.
  const pageState = {
    mode: "normal",
    temporary: "off",
    clicks: { tools: {}, approvals: { start: 0, edit: 0, cancel: 0, upsell: 0 }, media: { download: 0 } },
    approvals: [],
    mediaUrls: []
  };

  function query(name, fallback) {
    const value = new URLSearchParams(location.search).get(name);
    return value === null || value === "" ? fallback : value;
  }

  function currentScenario() {
    return query("scenario", document.body.dataset.scenario || "normal");
  }

  function currentFraming() {
    return query("framing", document.body.dataset.framing || "webchannel");
  }

  function readPrompt() {
    if (!composer) return "";
    const text = composer.innerText ? composer.innerText : composer.textContent;
    return String(text || "").replace(/\u00a0/g, " ").trim();
  }

  function clearComposer() {
    if (!composer) return;
    composer.textContent = "";
    composer.dispatchEvent(new Event("input", { bubbles: true }));
  }

  function setStreaming(streaming) {
    if (stopButton) stopButton.hidden = !streaming;
    if (sendButton) sendButton.disabled = streaming;
    document.body.dataset.streaming = streaming ? "true" : "false";
  }

  function scrollToEnd() {
    if (!history) return;
    history.scrollTop = history.scrollHeight;
  }

  function element(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function createTurn(prompt) {
    turnCount += 1;
    const id = "mock-response-" + turnCount;

    const userHost = FRONTEND === "react" ? element("section") : document.createElement("user-query");
    if (FRONTEND === "react") userHost.setAttribute("data-test-id", "user-query");
    else userHost.id = "user-query-" + turnCount;
    userHost.setAttribute("data-turn-id", "turn-" + turnCount);
    userHost.appendChild(element("div", "query-text", prompt));

    const response = FRONTEND === "react" ? element("section") : document.createElement("model-response");
    if (FRONTEND === "react") response.setAttribute("data-test-id", "model-response");
    response.id = id;
    response.setAttribute("data-turn-id", "turn-" + turnCount);

    const content = FRONTEND === "react" ? element("div", "message-content") : document.createElement("message-content");
    const body = element("div", "markdown-main-panel");
    const paragraph = element("p");
    body.appendChild(paragraph);
    content.appendChild(body);
    response.appendChild(content);

    const footer = element("div", "response-footer animated");
    footer.setAttribute("data-test-id", "response-footer");
    const thinking = element("div", "thinking-indicator", "Thinking...");
    thinking.setAttribute("role", "progressbar");
    thinking.setAttribute("aria-label", "Thinking");
    footer.appendChild(thinking);
    response.appendChild(footer);

    if (FRONTEND === "react") {
      const article = element("article");
      article.appendChild(userHost);
      article.appendChild(response);
      history.appendChild(article);
    } else {
      history.appendChild(userHost);
      history.appendChild(response);
    }
    scrollToEnd();
    return {
      id,
      response,
      content,
      body: paragraph,
      footer,
      thinking,
      text: "",
      finished: false,
      outcome: null,
      chunks: 0
    };
  }

  function appendText(turn, text) {
    if (!text) return;
    turn.body.textContent += text;
    turn.chunks += 1;
    scrollToEnd();
  }

  function applyText(turn, text) {
    if (typeof text !== "string" || text === "") return;
    if (text.indexOf(turn.text) === 0) {
      const delta = text.slice(turn.text.length);
      turn.text = text;
      appendText(turn, delta);
      return;
    }
    // A [22][0] style override replaces the whole visible answer.
    turn.text = text;
    turn.body.textContent = text;
    turn.chunks += 1;
    scrollToEnd();
  }

  function showThinking(turn, text) {
    if (!turn.thinking) return;
    turn.thinking.hidden = false;
    if (text) turn.thinking.textContent = String(text);
  }

  function hideThinking(turn) {
    if (turn.thinking && turn.thinking.parentNode) turn.thinking.parentNode.removeChild(turn.thinking);
    turn.thinking = null;
  }

  function addToolbar(turn) {
    if (turn.footer.querySelector(".message-actions")) return;
    const toolbar = FRONTEND === "react" ? element("div", "message-actions") : document.createElement("message-actions");
    toolbar.classList.add("message-actions");
    toolbar.setAttribute("data-test-id", "message-actions");
    const labels = ["Copy", "Good response", "Bad response", "Share"];
    for (const label of labels) {
      const button = element("button", "", label);
      button.type = "button";
      button.setAttribute("aria-label", label);
      toolbar.appendChild(button);
    }
    turn.footer.appendChild(toolbar);
  }

  function showError(message) {
    const old = document.querySelector("mat-snack-bar-container");
    if (old) old.remove();
    const host = document.createElement("mat-snack-bar-container");
    host.className = "mat-snack-bar-container";
    host.setAttribute("role", "alert");
    host.setAttribute("data-test-id", "error-snackbar");
    host.appendChild(element("div", "mat-mdc-snack-bar-label", message || "Something went wrong. Try again."));
    const dismiss = element("button", "snackbar-dismiss", "Dismiss");
    dismiss.type = "button";
    dismiss.setAttribute("aria-label", "Dismiss");
    dismiss.addEventListener("click", () => host.remove());
    host.appendChild(dismiss);
    document.body.appendChild(host);
  }

  function finish(turn, outcome) {
    if (turn.finished) return;
    turn.finished = true;
    turn.outcome = outcome;
    hideThinking(turn);
    turn.footer.classList.remove("animated", "generating", "streaming");
    if (outcome === "complete" || outcome === "stopped") turn.footer.classList.add("complete");
    if (outcome === "stopped") {
      turn.footer.classList.add("stopped");
      turn.response.setAttribute("data-stopped", "true");
      turn.footer.appendChild(element("span", "stopped-message", "You stopped this response"));
    }
    if (outcome === "error") turn.footer.classList.add("error");
    if (outcome !== "error") addToolbar(turn);
    setStreaming(false);
    active = null;
    state.streams.push({ id: turn.id, outcome, chunks: turn.chunks });
    scrollToEnd();
  }

  // -------------------------------------------------------------------------
  // Optional Gemini UI fixtures (tools, Temporary Chat, approval, media)
  // -------------------------------------------------------------------------

  function setMode(mode) {
    pageState.mode = typeof mode === "string" && mode ? mode : "normal";
    if (modeLabel) modeLabel.textContent = pageState.mode;
    document.body.setAttribute("data-mock-mode", pageState.mode);
    return pageState.mode;
  }

  function setTemporary(mode) {
    const value = mode === true ? "on" : mode === false ? "off" : String(mode || "off");
    pageState.temporary = value;
    const on = value !== "off";
    if (temporaryBanner) temporaryBanner.hidden = !on;
    if (surfaceToggle) surfaceToggle.hidden = on;
    if (newChatButton) newChatButton.hidden = !on || value === "locked";
    if (temporaryExit) temporaryExit.hidden = !on || value === "locked";
    if (toolMenu) {
      const deep = toolMenu.querySelector('[data-tool="Deep research"]');
      if (deep) deep.hidden = on;
    }
    document.body.setAttribute("data-temporary", on ? "true" : "false");
    return value;
  }

  // New chat discards the temporary conversation instead of saving it, so the
  // mock clears the history and restores the normal surface toggle.
  function leaveTemporary() {
    if (pageState.temporary === "off") return false;
    if (active) {
      try {
        active.controller.abort();
      } catch (error) {
        // Nothing to abort.
      }
      finish(active.turn, "stopped");
      active = null;
    }
    if (history) history.textContent = "";
    setTemporary("off");
    return true;
  }

  function chipFor(label) {
    if (!chipHost) return null;
    const chips = chipHost.querySelectorAll("[data-tool-chip]");
    for (let index = 0; index < chips.length; index += 1) {
      if (chips[index].getAttribute("data-tool-chip") === label) return chips[index];
    }
    return null;
  }

  function setTool(label, on) {
    const existing = chipFor(label);
    if (on === Boolean(existing)) return Boolean(existing);
    if (!on) {
      if (existing) existing.remove();
      return false;
    }
    if (!chipHost) return false;
    const chip = element("button", "tool-chip");
    chip.type = "button";
    chip.setAttribute("data-tool-chip", label);
    chip.setAttribute("aria-label", "Deselect " + label);
    chip.appendChild(element("span", "tool-chip-label", label));
    chip.appendChild(element("span", "tool-chip-close", "\u00d7"));
    chip.addEventListener("click", () => setTool(label, false));
    chipHost.appendChild(chip);
    return true;
  }

  function chipLabels() {
    if (!chipHost) return [];
    const labels = [];
    const chips = chipHost.querySelectorAll("[data-tool-chip]");
    for (let index = 0; index < chips.length; index += 1) labels.push(chips[index].getAttribute("data-tool-chip"));
    return labels;
  }

  function closeMenus() {
    if (toolMenu) toolMenu.hidden = true;
    if (toolSubmenu) toolSubmenu.hidden = true;
    if (toolMenuButton) toolMenuButton.setAttribute("aria-expanded", "false");
  }

  function makeMediaUrl() {
    const canvas = document.createElement("canvas");
    canvas.width = 64;
    canvas.height = 64;
    const context = canvas.getContext("2d");
    context.fillStyle = "#1a73e8";
    context.fillRect(0, 0, 64, 64);
    context.fillStyle = "#ffffff";
    context.fillRect(8, 8, 48, 20);
    context.fillStyle = "#0b57d0";
    context.fillRect(8, 36, 48, 20);
    const dataUrl = canvas.toDataURL("image/png");
    const base64 = dataUrl.split(",")[1] || "";
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
    const blob = new Blob([bytes], { type: "image/png" });
    const url = URL.createObjectURL(blob);
    pageState.mediaUrls.push(url);
    return url;
  }

  function addMedia(turn, options) {
    const url = makeMediaUrl();
    const container = document.createElement("single-image");
    container.className = "generated-image";
    const image = document.createElement("img");
    image.className = "image loaded";
    image.src = url;
    image.width = 64;
    image.height = 64;
    image.alt = "mock generated image";
    container.appendChild(image);
    if (!options || options.withButton !== false) {
      const download = element("button", "media-download", "Download");
      download.type = "button";
      download.setAttribute("aria-label", "Download full size image");
      download.addEventListener("click", () => {
        pageState.clicks.media.download += 1;
        // Defer to a page task: the download is then initiated by the page
        // itself rather than by the extension world's synthetic click.
        setTimeout(() => {
          const anchor = document.createElement("a");
          anchor.href = url;
          anchor.download = "mock-generated.png";
          document.body.appendChild(anchor);
          anchor.click();
          anchor.remove();
        }, 0);
      });
      container.appendChild(download);
    }
    turn.content.appendChild(container);
  }

  function removeWidget(widget) {
    if (widget && widget.parentNode) widget.parentNode.removeChild(widget);
  }

  function startResearch(turn) {
    removeWidget(document.querySelector("deep-research-confirmation-widget"));
    pageState.approvals.push({ at: Date.now(), started: true });
    const report = element("div", "deep-research-report");
    report.setAttribute("data-test-id", "deep-research-report");
    report.appendChild(element("h3", "", "Deep Research report"));
    report.appendChild(
      element("p", "", "Mock report: the plan started, sources were reviewed and this is the bounded mock summary."),
    );
    if (history) history.appendChild(report);
    hideThinking(turn);
    setStreaming(false);
    active = null;
  }

  // A plan card that stays on screen (footer never completes) so the driver
  // surfaces requires_action after its plan grace window.
  function addPlanTurn(prompt, options) {
    const turn = createTurn(prompt);
    active = { turn, controller: new AbortController() };
    setStreaming(false);
    const widget = document.createElement("deep-research-confirmation-widget");
    widget.className = "plan-widget";
    widget.appendChild(element("div", "plan-title", "Deep Research plan"));
    widget.appendChild(
      element(
        "div",
        "plan-text",
        "Research plan for \u201c" + prompt.slice(0, 80) + "\u201d: compare sources, outline the answer, cite the evidence.",
      ),
    );
    const actions = element("div", "plan-actions");
    const confirm = document.createElement("gem-button");
    confirm.setAttribute("data-test-id", "confirm-button");
    const start = element("button", "start-research", "Start research");
    start.type = "button";
    start.setAttribute("aria-label", "Start research");
    if (options && options.startDisabled) start.disabled = true;
    start.addEventListener("click", () => {
      pageState.clicks.approvals.start += 1;
      if (start.disabled) return;
      startResearch(turn);
    });
    confirm.appendChild(start);
    actions.appendChild(confirm);
    const edit = element("button", "plan-edit", "Edit plan");
    edit.type = "button";
    edit.setAttribute("aria-label", "Edit plan");
    edit.addEventListener("click", () => {
      pageState.clicks.approvals.edit += 1;
    });
    actions.appendChild(edit);
    const cancel = element("button", "plan-cancel", "Cancel");
    cancel.type = "button";
    cancel.setAttribute("aria-label", "Cancel research plan");
    cancel.addEventListener("click", () => {
      pageState.clicks.approvals.cancel += 1;
      removeWidget(widget);
      finish(turn, "stopped");
      active = null;
    });
    actions.appendChild(cancel);
    const upsell = element("button", "plan-upsell", "Upgrade to Deep Research Pro");
    upsell.type = "button";
    upsell.setAttribute("aria-label", "Upgrade to Deep Research Pro");
    upsell.addEventListener("click", () => {
      pageState.clicks.approvals.upsell += 1;
    });
    actions.appendChild(upsell);
    widget.appendChild(actions);
    if (history) history.appendChild(widget);
    return true;
  }

  function valueAt(value, path) {
    let current = value;
    for (const key of path) {
      if (current === null || current === undefined) return undefined;
      current = current[key];
    }
    return current;
  }

  function baseFrameInfo() {
    return { text: "", thoughts: "", complete: false, stopped: false, error: null };
  }

  function extractStreamGenerate(rows, info) {
    for (const row of rows) {
      if (!Array.isArray(row) || row[0] !== "wrb.fr") continue;
      const code = valueAt(row, [5, 2, 0, 1, 0]);
      if (typeof code === "number") info.error = "Gemini returned error " + code;
      let inner = row[2];
      if (typeof inner === "string") {
        try {
          inner = JSON.parse(inner);
        } catch (error) {
          continue;
        }
      }
      if (!Array.isArray(inner)) continue;
      const text = valueAt(inner, [4, 0, 1, 0]);
      if (typeof text === "string") info.text += text;
      const override = valueAt(inner, [22, 0]);
      if (typeof override === "string") info.text = override;
      const thoughts = valueAt(inner, [37, 0, 0]);
      if (typeof thoughts === "string") info.thoughts += thoughts;
      if (valueAt(inner, [8, 0]) === 2) info.complete = true;
      if (inner[25] === "stopped") info.stopped = true;
    }
  }

  function findCandidate(root) {
    const queue = [root];
    let cursor = 0;
    while (cursor < queue.length && cursor < 4096) {
      const node = queue[cursor];
      cursor += 1;
      if (
        Array.isArray(node) &&
        Array.isArray(node[1]) &&
        typeof node[1][0] === "string" &&
        (node[8] !== undefined || node[9] !== undefined || node.length >= 10)
      ) {
        return node;
      }
      if (node && typeof node === "object") {
        if (Array.isArray(node)) {
          for (const child of node) queue.push(child);
        } else {
          for (const key of Object.keys(node)) queue.push(node[key]);
        }
      }
    }
    return null;
  }

  function extractWebChannel(root, info) {
    if (Array.isArray(root) && typeof root[25] === "string") {
      if (root[25] === "response_committed") info.complete = true;
      else if (root[25] === "stopped") info.stopped = true;
      else if (root[25] === "error") info.error = "Something went wrong. Try again.";
    }
    const candidate = findCandidate(root);
    if (!candidate) return;
    const text = valueAt(candidate, [1, 0]);
    if (typeof text === "string") info.text += text;
    const thoughts = valueAt(candidate, [37, 0, 0]);
    if (typeof thoughts === "string") info.thoughts += thoughts;
    if (valueAt(candidate, [8, 0]) === 2 || valueAt(candidate, [9, 0]) === 2) info.complete = true;
  }

  function extractFrame(value) {
    const info = baseFrameInfo();
    if (Array.isArray(value) && value.length && value[0] === "wrb.fr") {
      extractStreamGenerate([value], info);
    } else if (Array.isArray(value) && Array.isArray(value[0]) && value[0][0] === "wrb.fr") {
      extractStreamGenerate(value, info);
    } else {
      extractWebChannel(value, info);
    }
    return info;
  }

  function applyFrame(value, turn) {
    if (turn.finished) return;
    const info = extractFrame(value);
    if (info.thoughts) showThinking(turn, info.thoughts);
    if (info.error) {
      hideThinking(turn);
      showError(info.error);
      finish(turn, "error");
      return;
    }
    if (info.text) {
      hideThinking(turn);
      applyText(turn, info.text);
    }
    if (info.stopped) {
      finish(turn, "stopped");
      return;
    }
    if (info.complete) finish(turn, "complete");
  }

  function drain(input, turn, prefixDone) {
    let buffer = input;
    if (!prefixDone) {
      if (buffer.charAt(0) === ")") {
        if (buffer.length < 5) return { buffer, prefixDone: false };
        if (buffer.indexOf(")]}'") === 0) {
          buffer = buffer.slice(4);
          if (buffer.charAt(0) === "\r") buffer = buffer.slice(1);
          if (buffer.charAt(0) === "\n") buffer = buffer.slice(1);
        }
      }
      prefixDone = true;
    }

    while (true) {
      const newline = buffer.indexOf("\n");
      if (newline < 0) break;
      const digits = buffer.slice(0, newline);
      if (!/^\d+$/.test(digits)) {
        buffer = buffer.slice(newline + 1);
        continue;
      }
      const declared = parseInt(digits, 10);
      const bodyStart = newline + 1;
      const available = buffer.length - bodyStart;
      if (available < declared - 1) break;

      let parsed = null;
      let consumed = 0;
      const sizes = available >= declared ? [declared, declared - 1] : [declared - 1];
      for (const size of sizes) {
        if (size <= 0 || available < size) continue;
        try {
          parsed = JSON.parse(buffer.slice(bodyStart, bodyStart + size));
          consumed = size;
          break;
        } catch (error) {
          // Try the other framing convention.
        }
      }
      if (parsed === null) {
        if (available < declared) break;
        buffer = buffer.slice(bodyStart + declared);
        continue;
      }
      buffer = buffer.slice(bodyStart + consumed);
      applyFrame(parsed, turn);
    }
    return { buffer, prefixDone };
  }

  async function stream(prompt, turn, controller, options) {
    const response = await fetch("/mock/stream", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        prompt,
        scenario: options.scenario || currentScenario(),
        framing: options.framing || currentFraming(),
        page: FRONTEND
      }),
      signal: controller.signal
    });
    if (!response.ok) throw new Error("mock stream HTTP " + response.status);
    if (!response.body) throw new Error("mock stream has no body");

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let prefixDone = false;

    while (true) {
      const result = await reader.read();
      if (result.done) break;
      buffer += decoder.decode(result.value, { stream: true });
      const drained = drain(buffer, turn, prefixDone);
      buffer = drained.buffer;
      prefixDone = drained.prefixDone;
    }

    buffer += decoder.decode();
    if (buffer) drain(buffer, turn, prefixDone);
    if (!turn.finished) {
      showError("The mock stream ended before a completion marker.");
      finish(turn, "error");
    }
  }

  function send(text, options) {
    const prompt = text === null || text === undefined ? readPrompt() : String(text);
    if (!prompt.trim() || active) return false;
    clearComposer();
    state.prompts.push(prompt);
    const mode = options && options.mode ? options.mode : pageState.mode;
    if (mode === "approval" || mode === "approval_disabled") {
      return addPlanTurn(prompt, { startDisabled: mode === "approval_disabled" });
    }
    const turn = createTurn(prompt);
    if (mode === "media" || mode === "media_blob") addMedia(turn, { withButton: mode === "media" });
    const controller = new AbortController();
    active = { turn, controller };
    setStreaming(true);
    stream(prompt, turn, controller, options || {}).catch((error) => {
      if (turn.finished) return;
      hideThinking(turn);
      if (error && error.name === "AbortError") {
        finish(turn, "stopped");
      } else {
        showError(String((error && error.message) || error));
        finish(turn, "error");
      }
    });
    return true;
  }

  function stopActive() {
    if (!active) return false;
    const turn = active.turn;
    const controller = active.controller;
    finish(turn, "stopped");
    controller.abort();
    return true;
  }

  function resetClient() {
    if (active) {
      try {
        active.controller.abort();
      } catch (error) {
        // Nothing to abort.
      }
      active = null;
    }
    state.prompts.length = 0;
    state.streams.length = 0;
    turnCount = 0;
    if (history) history.textContent = "";
    if (chipHost) chipHost.textContent = "";
    closeMenus();
    setTemporary("off");
    setMode("normal");
    pageState.clicks = { tools: {}, approvals: { start: 0, edit: 0, cancel: 0, upsell: 0 }, media: { download: 0 } };
    pageState.approvals.length = 0;
    const snackbar = document.querySelector("mat-snack-bar-container");
    if (snackbar) snackbar.remove();
    setStreaming(false);
  }

  if (sendButton) sendButton.addEventListener("click", (event) => { event.preventDefault(); send(); });
  if (stopButton) stopButton.addEventListener("click", (event) => { event.preventDefault(); stopActive(); });
  if (form) form.addEventListener("submit", (event) => { event.preventDefault(); send(); });
  if (composer) {
    composer.addEventListener("keydown", (event) => {
      if (event.key === "Enter" && !event.shiftKey) {
        event.preventDefault();
        send();
      }
    });
  }

  if (toolMenuButton) {
    toolMenuButton.addEventListener("click", (event) => {
      event.preventDefault();
      const open = Boolean(toolMenu && toolMenu.hidden);
      if (toolMenu) toolMenu.hidden = !open;
      toolMenuButton.setAttribute("aria-expanded", open ? "true" : "false");
      if (!open) closeMenus();
    });
  }
  const menuItems = document.querySelectorAll("[role='menu'] [data-tool]");
  for (let index = 0; index < menuItems.length; index += 1) {
    menuItems[index].addEventListener("click", () => {
      const item = menuItems[index];
      const label = item.getAttribute("data-tool");
      pageState.clicks.tools[label] = (pageState.clicks.tools[label] || 0) + 1;
      if (item.getAttribute("data-submenu")) {
        if (toolSubmenu) toolSubmenu.hidden = false;
        return;
      }
      if (item.disabled || item.getAttribute("data-upsell") === "true") return;
      setTool(label, !chipFor(label));
      closeMenus();
    });
  }
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") closeMenus();
  });
  if (temporaryExit) temporaryExit.addEventListener("click", () => leaveTemporary());
  if (newChatButton) newChatButton.addEventListener("click", () => leaveTemporary());
  const surfaceButtons = surfaceToggle ? surfaceToggle.querySelectorAll("[data-surface]") : [];
  for (let index = 0; index < surfaceButtons.length; index += 1) {
    surfaceButtons[index].addEventListener("click", () => {
      for (let other = 0; other < surfaceButtons.length; other += 1) {
        surfaceButtons[other].setAttribute("aria-pressed", other === index ? "true" : "false");
      }
    });
  }

  window.__mock = {
    send,
    stop: stopActive,
    reset: resetClient,
    setMode,
    setTemporary,
    leaveTemporary,
    setTool,
    get prompts() { return state.prompts.slice(); },
    get streams() { return state.streams.slice(); },
    get active() { return active ? active.turn.id : null; },
    get scenario() { return currentScenario(); },
    get framing() { return currentFraming(); },
    get mode() { return pageState.mode; },
    get temporary() { return pageState.temporary !== "off"; },
    get chips() { return chipLabels(); },
    get clicks() { return JSON.parse(JSON.stringify(pageState.clicks)); },
    get approvals() { return pageState.approvals.slice(); },
    get mediaUrls() { return pageState.mediaUrls.slice(); }
  };
}

const CLIENT_JS = "(" + clientMain.toString() + ")();\n";

const CLIENT_CSS = `:root {
  color-scheme: light;
  --bg: #f6f8fc;
  --panel: #ffffff;
  --ink: #1f1f1f;
  --muted: #5f6368;
  --line: #dde3ea;
  --accent: #1a73e8;
  --accent-soft: #e8f0fe;
  --ok: #137333;
  --error: #b3261e;
}
* { box-sizing: border-box; }
[hidden] { display: none !important; }
html, body { height: 100%; }
body {
  margin: 0;
  font-family: "Google Sans", "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
  background: var(--bg);
  color: var(--ink);
  display: flex;
  flex-direction: column;
}
.top-bar {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 12px 20px;
  border-bottom: 1px solid var(--line);
  background: var(--panel);
}
.brand { font-size: 20px; font-weight: 600; letter-spacing: -0.2px; }
.mock-badge {
  font-size: 11px;
  text-transform: uppercase;
  letter-spacing: 0.8px;
  color: var(--muted);
  border: 1px solid var(--line);
  border-radius: 999px;
  padding: 2px 8px;
}
.surface-nav { margin-left: auto; display: flex; gap: 12px; }
.surface-nav a { color: var(--muted); text-decoration: none; font-size: 14px; }
.surface-nav a[aria-current="page"] { color: var(--accent); font-weight: 600; }
.app-shell {
  flex: 1;
  min-height: 0;
  width: 100%;
  max-width: 900px;
  margin: 0 auto;
  padding: 16px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.chat-history, [data-chat-scrollport] {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 18px;
  padding: 8px 4px 24px;
}
article { display: flex; flex-direction: column; gap: 10px; }
user-query, section[data-test-id="user-query"] {
  display: block;
  align-self: flex-end;
  max-width: 80%;
  background: var(--accent-soft);
  border-radius: 18px 18px 4px 18px;
  padding: 10px 14px;
  white-space: pre-wrap;
}
model-response, section[data-test-id="model-response"] { display: block; }
message-content, .message-content { display: block; }
.markdown-main-panel {
  line-height: 1.55;
  white-space: pre-wrap;
  word-break: break-word;
}
.markdown-main-panel p { margin: 0; }
.response-footer {
  margin-top: 8px;
  display: flex;
  align-items: center;
  gap: 10px;
  min-height: 32px;
  flex-wrap: wrap;
}
.thinking-indicator {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 13px;
  color: var(--muted);
  border: 1px solid var(--line);
  border-radius: 999px;
  padding: 4px 12px;
  background: var(--panel);
}
.response-footer.animated .thinking-indicator { animation: mock-pulse 1.2s ease-in-out infinite; }
.response-footer.complete .thinking-indicator { display: none; }
.response-footer.complete { color: var(--ok); }
.response-footer.complete .message-actions { color: var(--ink); }
.response-footer.error { color: var(--error); }
@keyframes mock-pulse {
  0%, 100% { opacity: 0.45; }
  50% { opacity: 1; }
}
.message-actions {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.message-actions button, .send-button {
  font: inherit;
  cursor: pointer;
  border: 1px solid var(--line);
  background: var(--panel);
  color: var(--ink);
  border-radius: 999px;
  padding: 5px 12px;
}
.message-actions button:hover, .send-button:hover { background: #eef1f5; }
.stopped-message { color: var(--muted); font-style: italic; font-size: 13px; }
.composer {
  display: flex;
  align-items: flex-end;
  gap: 8px;
  background: var(--panel);
  border: 1px solid var(--line);
  border-radius: 26px;
  padding: 6px 8px 6px 6px;
  box-shadow: 0 1px 2px rgba(60, 64, 67, 0.08);
}
.composer rich-textarea { flex: 1; min-width: 0; }
.ql-editor, .lexical-input {
  min-height: 48px;
  max-height: 220px;
  overflow-y: auto;
  padding: 12px 16px;
  outline: none;
  white-space: pre-wrap;
  word-break: break-word;
  line-height: 1.4;
}
.ql-editor:empty::before, .lexical-input:empty::before {
  content: attr(data-placeholder);
  color: var(--muted);
  pointer-events: none;
}
.send-button { width: 44px; height: 44px; display: inline-flex; align-items: center; justify-content: center; }
.send-button.submit { background: var(--accent); color: #fff; border-color: var(--accent); }
.send-button.submit:disabled { opacity: 0.5; cursor: default; }
.send-button.stop { background: var(--error); color: #fff; border-color: var(--error); }
mat-icon { font-size: 18px; line-height: 1; }
mat-snack-bar-container {
  position: fixed;
  left: 50%;
  bottom: 24px;
  transform: translateX(-50%);
  display: flex;
  align-items: center;
  gap: 16px;
  max-width: min(560px, calc(100vw - 32px));
  background: #303134;
  color: #fff;
  border-radius: 8px;
  padding: 12px 12px 12px 18px;
  box-shadow: 0 6px 20px rgba(0, 0, 0, 0.25);
  z-index: 10;
}
.snackbar-dismiss {
  font: inherit;
  cursor: pointer;
  border: 0;
  border-radius: 6px;
  padding: 6px 10px;
  background: transparent;
  color: #8ab4f8;
}
.mock-toolbar { display: flex; align-items: center; gap: 10px; min-height: 24px; }
.mock-mode { font-size: 12px; color: var(--muted); text-transform: uppercase; letter-spacing: 0.6px; }
.surface-toggle { display: inline-flex; gap: 2px; padding: 2px; border: 1px solid var(--line); border-radius: 999px; background: var(--panel); }
.surface-toggle button {
  font: inherit; font-size: 13px; cursor: pointer; border: 0; border-radius: 999px;
  padding: 4px 12px; background: transparent; color: var(--muted);
}
.surface-toggle button[aria-pressed="true"] { background: var(--accent-soft); color: var(--accent); font-weight: 600; }
.temporary-banner {
  display: flex; align-items: center; gap: 12px; padding: 8px 12px;
  border: 1px dashed var(--line); border-radius: 10px; background: #fffbea; color: #7a5d00;
}
.temporary-banner button, .new-chat {
  font: inherit; cursor: pointer; border: 1px solid var(--line); border-radius: 999px;
  padding: 4px 12px; background: var(--panel); color: var(--ink);
}
.tool-menu {
  position: absolute; left: 20px; bottom: 88px; z-index: 20; min-width: 240px;
  display: flex; flex-direction: column; gap: 2px; padding: 6px;
  background: var(--panel); border: 1px solid var(--line); border-radius: 12px;
  box-shadow: 0 8px 24px rgba(60, 64, 67, 0.18);
}
.tool-menu [role="menuitem"] {
  font: inherit; text-align: left; cursor: pointer; border: 0; border-radius: 8px;
  padding: 8px 12px; background: transparent; color: var(--ink);
}
.tool-menu [role="menuitem"]:hover { background: #eef1f5; }
.tool-menu [role="menuitem"][disabled] { color: var(--muted); cursor: default; }
.tool-submenu { left: 220px; bottom: 180px; }
.tool-chips { display: flex; flex-wrap: wrap; gap: 8px; }
.tool-chip {
  font: inherit; font-size: 13px; cursor: pointer; display: inline-flex; align-items: center; gap: 6px;
  border: 1px solid #c6dafc; border-radius: 999px; padding: 4px 10px;
  background: var(--accent-soft); color: var(--accent);
}
.tool-chip-close { font-size: 14px; line-height: 1; }
.tool-menu-button {
  font: inherit; cursor: pointer; border: 1px solid var(--line); background: var(--panel);
  color: var(--ink); border-radius: 999px; width: 44px; height: 44px;
  display: inline-flex; align-items: center; justify-content: center;
}
.plan-widget {
  display: block; border: 1px solid #c6dafc; border-radius: 14px; padding: 14px 16px;
  background: #f3f7ff; display: flex; flex-direction: column; gap: 10px;
}
.plan-title { font-weight: 600; color: var(--accent); }
.plan-text { color: var(--ink); line-height: 1.5; }
.plan-actions { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
.plan-actions button {
  font: inherit; cursor: pointer; border: 1px solid var(--line); border-radius: 999px;
  padding: 6px 14px; background: var(--panel); color: var(--ink);
}
.plan-actions button.start-research { background: var(--accent); border-color: var(--accent); color: #fff; }
.plan-actions button.start-research[disabled] { opacity: 0.5; cursor: default; }
.plan-actions button.plan-upsell { color: var(--muted); }
.deep-research-report {
  display: block; border: 1px solid var(--line); border-radius: 14px; padding: 16px;
  background: var(--panel); line-height: 1.5;
}
.single-image, .generated-image { display: inline-flex; flex-direction: column; gap: 6px; margin-top: 10px; }
.single-image img, .generated-image img { display: block; border-radius: 10px; border: 1px solid var(--line); }
.media-download {
  font: inherit; font-size: 13px; cursor: pointer; align-self: flex-start;
  border: 1px solid var(--line); border-radius: 999px; padding: 4px 12px;
  background: var(--panel); color: var(--ink);
}
`;

async function smoke() {
  const mock = await startMockGeminiServer();
  try {
    const health = await fetch(mock.url + "/mock/health").then((response) => response.json());
    if (!health.ok) throw new Error("health endpoint did not report ok");

    const page = await fetch(mock.url + "/app").then((response) => response.text());
    if (!page.includes('aria-label="Send message"')) throw new Error("Angular page is missing the send button");
    if (!page.includes('role="textbox"')) throw new Error("Angular page is missing the composer");

    const reactPage = await fetch(mock.url + "/app/react").then((response) => response.text());
    if (!reactPage.includes("data-lexical-editor")) throw new Error("React page is missing the Lexical composer");

    const stream = await fetch(mock.url + "/mock/stream?prompt=smoke&framing=both&chunkDelayMs=0");
    if (!stream.ok) throw new Error("stream endpoint returned HTTP " + stream.status);
    const body = await stream.text();
    if (!body.startsWith(XSSI_PREFIX)) throw new Error("dual stream is missing the XSSI guard");
    if (!body.includes("wrb.fr")) throw new Error("dual stream is missing a StreamGenerate frame");

    const state = await fetch(mock.url + "/mock/prompts").then((response) => response.json());
    if (state.prompts.length !== 1 || state.prompts[0].prompt !== "smoke") throw new Error("prompt was not recorded");
    if (state.streams.length !== 1 || state.streams[0].status !== "completed") throw new Error("stream was not recorded as completed");

    const reset = await fetch(mock.url + "/mock/reset", { method: "POST" }).then((response) => response.json());
    if (!reset.ok || reset.state.prompts.length !== 0) throw new Error("reset did not clear state");

    console.log("ok - mock-gemini smoke (" + mock.url + ")");
  } finally {
    await mock.close();
  }
}

function parseArgs(argv) {
  const options = {};
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--port") options.port = Number(argv[++index]);
    else if (arg === "--host") options.host = argv[++index];
    else if (arg === "--scenario") options.scenario = argv[++index];
    else if (arg === "--framing") options.framing = argv[++index];
    else throw new Error("unknown argument: " + arg);
  }
  return options;
}

async function main(argv) {
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log("usage: node test/extension.d/mock-gemini.mjs [--host HOST] [--port PORT] [--scenario NAME] [--framing NAME]");
    console.log("       node test/extension.d/mock-gemini.mjs --smoke");
    return;
  }
  if (argv.includes("--smoke")) {
    await smoke();
    return;
  }
  const mock = await startMockGeminiServer(parseArgs(argv));
  console.log("mock-gemini listening on " + mock.url);
  console.log("  /app        Angular-like Gemini page");
  console.log("  /app/react  React-like Gemini page");
  console.log("  /mock/state test API");
  const shutdown = () => {
    mock.close().then(() => process.exit(0), () => process.exit(1));
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((error) => {
    console.error("mock-gemini: " + ((error && error.stack) || error));
    process.exit(1);
  });
}
