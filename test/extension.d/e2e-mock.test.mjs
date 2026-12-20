#!/usr/bin/env node
// Real-browser e2e for the gemini-advice extension against a mock Gemini page.
//
// The extension and the browser are real; only the Gemini frontend is mocked.
// The mock runs on loopback and is proxied into https://gemini.google.com through
// CDP request interception, so the content scripts match the real origin.
//
// Gated on purpose (browser e2e is not part of ./test/all):
//   GEMINI_ADVICE_E2E=1 node --test test/extension.d/e2e-mock.test.mjs
//   GEMINI_ADVICE_BROWSER=/opt/brave-origin-bin/brave node --test test/extension.d/e2e-mock.test.mjs
//
// The harness stages the extension into a scratch directory, launches one
// disposable headless Brave/Chromium, and removes the browser, profile and
// scratch in its cleanup trap. Nothing here touches the user's profile or
// debugging port 9222.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import test from "node:test";

import {
  BrowserPage,
  assertInside,
  findBrowser,
  launchBrowser,
  resolveRepoRoot,
  waitFor,
} from "./harness.mjs";
import { startMockGeminiServer } from "./mock-gemini.mjs";

const GEMINI_URL = "https://gemini.google.com/app";
const PROMPT = "What is 2 + 2? Answer briefly.";
const TERMINAL_TIMEOUT_MS = 60_000;
const E2E_EVENTS_KEY = "__e2eEvents";

/**
 * Install one collector for GA_EVENT messages in the service worker. Every
 * later scenario reads from the same ordered log and filters by job id and by
 * the index captured before its own run.
 */
async function installEventCollector(session) {
  await session.eval(
    `(() => {
      globalThis.${E2E_EVENTS_KEY} = {events: []};
      globalThis.__e2eRunSends = {sends: []};
      if (!globalThis.__e2eOriginalTabsSendMessage) {
        globalThis.__e2eOriginalTabsSendMessage = chrome.tabs.sendMessage.bind(chrome.tabs);
        chrome.tabs.sendMessage = function (tabId, message, ...rest) {
          if (message && (message.type === "GA_RUN" || message.type === "GA_APPROVE")) {
            globalThis.__e2eRunSends.sends.push({
              type: message.type,
              jobId: message.jobId,
              tabId,
              at: Date.now(),
              params: message.params && typeof message.params === "object"
                ? { settleMs: message.params.settleMs, hiddenSettleMs: message.params.hiddenSettleMs, prompt: message.params.prompt }
                : null
            });
          }
          return globalThis.__e2eOriginalTabsSendMessage(tabId, message, ...rest);
        };
      }
      chrome.runtime.onMessage.addListener((message, sender) => {
        if (!message || message.type !== "GA_EVENT") return;
        globalThis.${E2E_EVENTS_KEY}.events.push({
          jobId: message.jobId,
          seq: message.seq,
          event: message.event,
          senderTabId: sender && sender.tab ? sender.tab.id : null,
          at: Date.now()
        });
      });
      return true;
    })()`,
    { target: "worker" },
  );
}

async function readCollectedEvents(session) {
  return session.eval(`globalThis.${E2E_EVENTS_KEY}?.events ?? []`, { target: "worker" });
}

/** Next terminal GA_EVENT for `jobId` after `after` (an index into the log). */
async function waitForTerminalEvent(session, jobId, { after = 0, timeoutMs = TERMINAL_TIMEOUT_MS } = {}) {
  return waitFor(
    `a terminal GA_EVENT for ${jobId}`,
    async () => {
      const events = await readCollectedEvents(session);
      return (
        events
          .slice(after)
          .find((entry) => entry.jobId === jobId && (entry.event?.kind === "result" || entry.event?.kind === "error")) ??
        false
      );
    },
    { timeoutMs, intervalMs: 100 },
  );
}

/** Send GA_RUN to the page tab and wait for its first terminal event. */
async function runContentJob(session, tabId, { jobId, params, method = "gemini.ask" }) {
  const before = (await readCollectedEvents(session)).length;
  const reply = await session.sendMessage({ type: "GA_RUN", jobId, method, params }, { tabId });
  assert.equal(reply?.ok, true, `GA_RUN was rejected: ${JSON.stringify(reply)}`);
  const terminal = await waitForTerminalEvent(session, jobId, { after: before });
  return { reply, terminal, before };
}

/**
 * Keep answering every Gemini-origin request of `page` from the mock server
 * after navigate() returns (the composer POSTs /mock/stream later).
 */
function armPersistentFetch(page, forward) {
  page.on("Fetch.requestPaused", (params) => {
    void (async () => {
      const replacement = await forward(params.request);
      await page.send("Fetch.fulfillRequest", {
        requestId: params.requestId,
        responseCode: replacement.status,
        responseHeaders: Object.entries(replacement.headers).map(([name, value]) => ({ name, value: String(value) })),
        body: Buffer.from(String(replacement.body), "utf8").toString("base64"),
      });
    })().catch(() => {});
  });
  return page.send("Fetch.enable", {
    patterns: [{ urlPattern: "https://gemini.google.com/*", requestStage: "Request" }],
  });
}

/**
 * Replace chrome.runtime.connectNative in the real service worker with an
 * in-memory port and expose `__softSend(frame)` to inject host frames. This
 * drives the background's actual bridge lifecycle without starting the native
 * host or the MCP proxy.
 */
async function installFakeNativePort(session) {
  await session.eval(
    `(() => {
      globalThis.__softProbe = {sent: [], timeline: [], port: null, listeners: null};
      globalThis.__softSend = (frame) => {
        globalThis.__softProbe.timeline.push({dir: "in", at: Date.now(), frame});
        for (const listener of globalThis.__softProbe.listeners.message.slice()) listener(frame);
      };
      globalThis.__softSendMany = (frames) => {
        for (const frame of frames) globalThis.__softSend(frame);
      };
      chrome.runtime.connectNative = function (hostName) {
        const listeners = {message: [], disconnect: []};
        const port = {
          name: hostName,
          postMessage(message) {
            globalThis.__softProbe.sent.push(message);
            globalThis.__softProbe.timeline.push({dir: "out", at: Date.now(), frame: message});
            // Mimic the real native host: terminal result/error frames are
            // acknowledged so the extension bridge releases its in-flight slot.
            if (message && (message.type === "result" || message.type === "error") && typeof message.id === "string") {
              queueMicrotask(() => {
                if (typeof globalThis.__softSend === "function") {
                  globalThis.__softSend({v: 1, type: "ack", id: message.id, terminal: true});
                }
              });
            }
          },
          disconnect() {},
          onMessage: {addListener(fn) { listeners.message.push(fn); }},
          onDisconnect: {addListener(fn) { listeners.disconnect.push(fn); }}
        };
        globalThis.__softProbe.port = port;
        globalThis.__softProbe.listeners = listeners;
        return port;
      };
      return true;
    })()`,
    { target: "worker" },
  );
}

const sendHostFrame = (session, frame) =>
  session.eval(`globalThis.__softSend(${JSON.stringify(frame)})`, { target: "worker" });

const sendHostFrames = (session, frames) =>
  session.eval(`globalThis.__softSendMany(${JSON.stringify(frames)})`, { target: "worker" });

const readHostFrames = (session) => session.eval("globalThis.__softProbe.sent", { target: "worker" });

const readHostTimeline = (session) =>
  session.eval("globalThis.__softProbe?.timeline ?? []", { target: "worker" });

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

/**
 * Extension pages opened as tabs carry sender.tab and the background rejects
 * them as UI senders; a real popup has no tab. An offscreen document is the
 * closest extension-page context with sender.tab === null, so UI commands are
 * sent from there to exercise the real trusted-UI path.
 */
async function ensureCommandContext(session) {
  if (session.__l3bCommandContext) return session.__l3bCommandContext;
  const existing = (await session.cdp.send("Target.getTargets")).targetInfos.find((info) =>
    String(info.url || "").endsWith("/offscreen.html"),
  );
  if (!existing) {
    await session.eval(
      `chrome.offscreen.createDocument({
        url: "offscreen.html",
        reasons: ["BLOBS"],
        justification: "e2e test command bridge"
      }).catch((error) => {
        if (!/single offscreen|already/i.test(String(error && error.message || error))) throw error;
      })`,
      { target: "worker" },
    );
  }
  const target = await waitFor(
    "the extension offscreen document target",
    async () => {
      const targets = (await session.cdp.send("Target.getTargets")).targetInfos;
      return targets.find((info) => String(info.url || "").endsWith("/offscreen.html")) ?? false;
    },
    { timeoutMs: 5000, intervalMs: 25 },
  );
  const { sessionId } = await session.cdp.send("Target.attachToTarget", {
    targetId: target.targetId,
    flatten: true,
  });
  await session.cdp.send("Runtime.enable", {}, sessionId);
  await waitFor(
    "the offscreen extension runtime bindings",
    async () => {
      try {
        const result = await session.cdp.send(
          "Runtime.evaluate",
          {
            expression: "Boolean(globalThis.chrome && chrome.runtime && chrome.runtime.sendMessage)",
            returnByValue: true,
          },
          sessionId,
        );
        return result?.result?.value === true;
      } catch {
        return false;
      }
    },
    { timeoutMs: 5000, intervalMs: 25, maxIntervalMs: 100 },
  );
  session.__l3bCommandContext = { targetId: target.targetId, sessionId };
  return session.__l3bCommandContext;
}

async function sendExtensionCommand(session, message) {
  const context = await ensureCommandContext(session);
  const result = await session.cdp.send(
    "Runtime.evaluate",
    {
      expression: `Promise.resolve(chrome.runtime.sendMessage(${JSON.stringify(message)})).catch((error) => ({ok: false, error: String((error && error.message) || error)}))`,
      awaitPromise: true,
      returnByValue: true,
      userGesture: true,
    },
    context.sessionId,
  );
  if (result.exceptionDetails) {
    throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text ?? "command failed");
  }
  return result.result?.value;
}

/**
 * Attach a flat CDP session to one Gemini page target, load the mock page when
 * needed, and force the isolated content-script world to report a visible
 * document. Extra pool tabs are inactive background tabs in the real browser;
 * this exercises the calibrated 250 ms foreground settle for concurrency tests
 * while the unit suite owns the 3000 ms hidden branch.
 */
async function attachGeminiPage(session, targetId, mock, requests) {
  const { sessionId } = await session.cdp.send("Target.attachToTarget", { targetId, flatten: true });
  const page = new BrowserPage(session, { targetId, sessionId });
  const contexts = [];
  page.on("Runtime.executionContextCreated", (params) => contexts.push(params.context));
  await page.enable();

  let initial = null;
  try {
    initial = await page.evaluate(
      "({origin: location.origin, mock: Boolean(window.__mock), url: location.href})",
    );
  } catch {
    initial = null;
  }
  if (!initial || initial.origin !== "https://gemini.google.com" || !initial.mock) {
    // The extension may be navigating its freshly created pool tab to the same
    // URL while we attach; a concurrent navigation aborts ours with
    // net::ERR_ABORTED. Retry that specific race a couple of times.
    let navigationError = null;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        await page.navigate(GEMINI_URL, {
          timeoutMs: 30_000,
          requestInterceptor: (request) => forwardToMock(request, mock, requests),
        });
        navigationError = null;
        break;
      } catch (error) {
        navigationError = error;
        if (!/net::ERR_ABORTED/.test(String(error?.message ?? error))) throw error;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
    if (navigationError) throw navigationError;
    await armPersistentFetch(page, (request) => forwardToMock(request, mock, requests));
    await waitFor(
      "the mock Gemini page in an owned pool tab",
      async () => {
        try {
          return await page.evaluate(
            "location.origin === 'https://gemini.google.com' && Boolean(window.__mock)",
          );
        } catch {
          return false;
        }
      },
      { timeoutMs: 10_000, intervalMs: 50 },
    );
  }

  const isolated = await waitFor(
    "the gemini-advice isolated execution context in a pool tab",
    () =>
      contexts.find(
        (context) =>
          context.auxData?.type === "isolated" && /gemini-advice/i.test(context.name ?? ""),
      ) ||
      contexts.find((context) => context.auxData?.type === "isolated") ||
      false,
    { timeoutMs: 8000, intervalMs: 50 },
  );
  const overridden = await page.send("Runtime.evaluate", {
    contextId: isolated.id,
    expression: `(() => {
      const define = (target, prop, value) => {
        try {
          Object.defineProperty(target, prop, { configurable: true, get() { return value; } });
        } catch (_) {}
      };
      define(Document.prototype, "visibilityState", "visible");
      define(Document.prototype, "hidden", false);
      define(document, "visibilityState", "visible");
      define(document, "hidden", false);
      return document.visibilityState + ":" + document.hidden;
    })()`,
    returnByValue: true,
  });
  assert.equal(
    overridden.result?.value,
    "visible:false",
    `could not force visible visibility in isolated world: ${JSON.stringify(overridden)}`,
  );
  return page;
}

/** Watch for new page targets created by the extension (its owned pool tabs). */
function watchNewGeminiTargets(session, excludedTargetIds, onTarget) {
  const seen = new Set(excludedTargetIds);
  const errors = [];
  const pending = new Set();
  const off = session.cdp.on("Target.targetCreated", (params) => {
    const info = params?.targetInfo;
    if (!info || info.type !== "page") return;
    if (seen.has(info.targetId)) return;
    const url = typeof info.url === "string" ? info.url : "";
    if (url.startsWith("chrome-extension://") || url === "about:blank") return;
    if (url.length > 0 && !url.startsWith("https://gemini.google.com/")) return;
    seen.add(info.targetId);
    const task = Promise.resolve()
      .then(() => onTarget(info.targetId))
      .catch((error) => errors.push({ targetId: info.targetId, error: String(error?.message ?? error) }))
      .finally(() => pending.delete(task));
    pending.add(task);
  });
  return {
    off,
    errors,
    async settle() {
      await Promise.allSettled([...pending]);
    },
  };
}

const E2E_ENABLED = process.env.GEMINI_ADVICE_E2E === "1" || Boolean(process.env.GEMINI_ADVICE_BROWSER);
const BROWSER = E2E_ENABLED && typeof WebSocket === "function" ? findBrowser() : null;
const SKIP_REASON = !E2E_ENABLED
  ? "real-browser e2e is gated: set GEMINI_ADVICE_E2E=1 (or GEMINI_ADVICE_BROWSER=<path>)"
  : typeof WebSocket !== "function"
    ? "the harness needs the Node global WebSocket (Node >= 22)"
    : BROWSER === null
      ? "no Chromium-family browser >= 148 found"
      : false;

/**
 * Proxy every request the page makes to the mock server. Used twice: during the
 * first navigation (through navigate's interceptor) and afterwards through a
 * persistent Fetch domain, because the mock composer POSTs /mock/stream when the
 * extension drives it.
 */
async function forwardToMock(request, mock, log) {
  const parsed = new URL(request.url);
  if (parsed.pathname === "/favicon.ico") return { status: 204, headers: {}, body: "" };
  let response;
  try {
    response = await fetch(`${mock.url}${parsed.pathname}${parsed.search}`, {
      method: request.method,
      headers: { "content-type": "application/json" },
      body: request.postData,
    });
  } catch (error) {
    log.push({ method: request.method, path: parsed.pathname, error: String(error) });
    return { status: 502, headers: { "content-type": "text/plain" }, body: String(error) };
  }
  const body = await response.text();
  log.push({ method: request.method, path: parsed.pathname + parsed.search, status: response.status, bytes: body.length });
  return {
    status: response.status,
    headers: { "content-type": response.headers.get("content-type") ?? "application/octet-stream" },
    body,
  };
}

test(
  "gemini-advice e2e: staged extension against a mock Gemini page in a real headless browser",
  { skip: SKIP_REASON, timeout: 240_000 },
  async (t) => {
    const requests = [];
    const mock = await startMockGeminiServer({ scenario: "normal", framing: "both", chunkDelayMs: 10 });
    let session = null;
    try {
      session = await launchBrowser({ repoRoot: resolveRepoRoot(), headless: true });
      const worker = await session.waitForServiceWorker();

      await t.test("the extension service worker target exists on an ephemeral CDP port", () => {
        assert.notEqual(session.extensionId, null);
        assert.equal(worker.url, `chrome-extension://${session.extensionId}/background.js`);
        assert.notEqual(session.debugPort, 9222, "the harness must never use the user's debugging port");
      });

      const manifest = await session.eval("chrome.runtime.getManifest()", { target: "worker" });

      await t.test("the staged manifest is MV3 with MAIN and ISOLATED Gemini content scripts", () => {
        assert.equal(manifest.manifest_version, 3);
        const scripts = Array.isArray(manifest.content_scripts) ? manifest.content_scripts : [];
        const worlds = [...new Set(scripts.map((entry) => entry.world).filter(Boolean))].sort();
        assert.deepEqual(worlds, ["ISOLATED", "MAIN"]);
        const matches = scripts.flatMap((entry) => (Array.isArray(entry.matches) ? entry.matches : []));
        assert.ok(matches.length > 0);
        for (const pattern of matches) assert.ok(pattern.startsWith("https://gemini.google.com/"), `unexpected match ${pattern}`);
      });

      const page = await session.newPage();
      const contexts = [];
      page.on("Runtime.executionContextCreated", (params) => contexts.push(params.context));
      await page.navigate(GEMINI_URL, {
        timeoutMs: 30_000,
        requestInterceptor: (request) => forwardToMock(request, mock, requests),
      });

      // navigate() disables interception when it returns. Re-arm it for the
      // requests the page makes when the extension submits the composer.
      await armPersistentFetch(page, (request) => forwardToMock(request, mock, requests));

      await t.test("the mock Gemini document loads at the real Gemini origin", async () => {
        assert.equal(await page.evaluate("location.origin"), "https://gemini.google.com");
        assert.equal(await page.evaluate("document.body.dataset.frontend"), "angular");
        assert.equal(await page.evaluate("Boolean(window.__mock)"), true);
      });

      await t.test("the MAIN content script executes and installs its hooks", async () => {
        const main = await page.evaluate(
          "({marker: globalThis.__geminiAdviceMain?.__geminiAdviceMain === true, installed: globalThis.__geminiAdviceMain?.installed === true, observer: globalThis.__geminiAdviceMain?.observerState?.() ?? null})",
        );
        assert.equal(main.marker, true, "gemini-main.js did not expose __geminiAdviceMain");
        assert.equal(main.installed, true, "gemini-main.js did not install");
        assert.equal(main.observer?.fetchInstalled, true, "fetch hook missing");
        assert.equal(main.observer?.xhrInstalled, true, "XHR hook missing");
        assert.equal(main.observer?.messageListenerInstalled, true, "window message listener missing");
      });

      const isolated = await waitFor(
        "the gemini-advice isolated-world execution context",
        () => contexts.find((context) => context.auxData?.type === "isolated" && /gemini-advice/i.test(context.name ?? "")),
        { timeoutMs: 10_000, intervalMs: 50 },
      );

      const evaluateIsolated = async (expression) => {
        const result = await page.send("Runtime.evaluate", { expression, contextId: isolated.id, returnByValue: true });
        if (result.exceptionDetails) {
          throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text ?? "isolated evaluation failed");
        }
        return result.result?.value;
      };

      const isolatedInfo = await evaluateIsolated(
        "({version: globalThis.GeminiAdviceIsolated?.VERSION ?? null, driver: Boolean(globalThis.GeminiAdviceIsolated?.getAutoDriver()), selectors: typeof globalThis.GeminiAdviceSelectors})",
      );

      await t.test("the ISOLATED content script executes and auto-installs its driver", () => {
        assert.equal(isolatedInfo.version, 1);
        assert.equal(isolatedInfo.driver, true, "GeminiAdviceIsolated.getAutoDriver() returned null");
      });

      await t.test("the ISOLATED world actually receives content/selectors.js", () => {
        assert.equal(
          isolatedInfo.selectors,
          "object",
          "content/selectors.js is listed in the ISOLATED manifest entry but did not run there. " +
            "Chromium injects a content script URL only once per frame, and the same file is also listed " +
            "in the MAIN entry (which runs first), so the isolated driver has no selectors.",
        );
      });

      const tabs = await session.findTab({ urlPrefix: "https://gemini.google.com/" });
      const tab = tabs.find((candidate) => candidate.url.startsWith(GEMINI_URL));
      assert.ok(tab, `no Gemini tab among ${JSON.stringify(tabs)}`);
      const tabId = tab.id;
      await installEventCollector(session);
      const ping = await session.sendMessage({ type: "GA_PING" }, { tabId });

      await t.test("GA_PING round-trips from the service worker through chrome.tabs.sendMessage", () => {
        assert.equal(ping?.ok, true, JSON.stringify(ping));
        assert.equal(ping?.health?.url, GEMINI_URL);
      });

      await t.test("GA_PING sees the mock composer", () => {
        assert.equal(ping?.health?.surface, "chat", `health=${JSON.stringify(ping?.health)}`);
        assert.equal(ping?.health?.editorKind, "quill", `health=${JSON.stringify(ping?.health)}`);
      });

      await t.test("GA_RUN drives the mock composer and reports a completed answer to the service worker", async () => {
        await session.eval(
          `(() => {
            globalThis.__e2e146 = {events: []};
            chrome.runtime.onMessage.addListener((message, sender) => {
              if (!message || message.type !== "GA_EVENT") return;
              __e2e146.events.push({
                jobId: message.jobId,
                seq: message.seq,
                event: message.event,
                senderTabId: sender && sender.tab ? sender.tab.id : null
              });
            });
            return true;
          })()`,
          { target: "worker" },
        );

        const runReply = await session.sendMessage(
          { type: "GA_RUN", jobId: "e2e146-job-1", method: "gemini.ask", params: { prompt: PROMPT, surface: "chat" } },
          { tabId },
        );
        assert.equal(runReply?.ok, true, JSON.stringify(runReply));
        assert.equal(runReply?.accepted, true, JSON.stringify(runReply));

        const terminal = await waitFor(
          "a terminal GA_EVENT from the content driver",
          async () => {
            const events = await session.eval("globalThis.__e2e146?.events ?? []", { target: "worker" });
            return events.find((entry) => entry.event?.kind === "result" || entry.event?.kind === "error") ?? false;
          },
          { timeoutMs: TERMINAL_TIMEOUT_MS, intervalMs: 100 },
        );

        assert.equal(
          terminal.event.kind,
          "result",
          `the content driver ended with an error instead of a result: ${JSON.stringify(terminal.event)}`,
        );
        assert.equal(terminal.event.result?.state, "complete");
        assert.match(terminal.event.result?.answer ?? "", /mock Gemini response/);

        const events = await session.eval("globalThis.__e2e146?.events ?? []", { target: "worker" });
        assert.ok(events.some((entry) => entry.event?.kind === "state" && entry.event.state === "submitted"), "no submitted state event");
        assert.ok(events.every((entry) => entry.senderTabId === tabId), "an event came from a different tab");

        const prompts = await page.evaluate("window.__mock.prompts");
        assert.deepEqual(prompts, [PROMPT], "the mock composer did not receive exactly the extension's prompt");
        const streams = await page.evaluate("window.__mock.streams");
        assert.equal(streams.at(-1)?.outcome, "complete", JSON.stringify(streams));
        assert.equal(await page.evaluate("document.querySelectorAll('model-response .response-footer.complete').length"), 1);
      });

      // -----------------------------------------------------------------------
      // Tools: the real driver opens the mock menu, verifies removable chips
      // and only then inserts/sends the prompt exactly once.
      // -----------------------------------------------------------------------

      await t.test("GA_RUN enables Search Google and Create image chips before sending once", async () => {
        await page.evaluate("window.__mock.reset()");
        const { terminal } = await runContentJob(session, tabId, {
          jobId: "e2e-tools-1",
          params: { prompt: "tools: search and image", surface: "chat", tools: ["Search Google", "Create image"] },
        });
        assert.equal(terminal.event.kind, "result", JSON.stringify(terminal.event));
        assert.equal(terminal.event.result?.state, "complete", JSON.stringify(terminal.event.result));
        assert.deepEqual(await page.evaluate("window.__mock.chips"), ["Search Google", "Create image"]);
        assert.deepEqual(await page.evaluate("window.__mock.prompts"), ["tools: search and image"]);
        const clicks = await page.evaluate("window.__mock.clicks");
        assert.equal(clicks.tools["Try Ultra"] ?? 0, 0, "the upsell item was clicked");
        assert.equal(clicks.tools["Search Google"], 1);
        assert.equal(clicks.tools["Create image"], 1);
        assert.ok(
          (terminal.event.result?.flags ?? []).includes("tools_applied"),
          `tools_applied missing from ${JSON.stringify(terminal.event.result?.flags)}`,
        );
      });

      await t.test("GA_RUN resolves a nested Canvas item under More tools", async () => {
        await page.evaluate("window.__mock.reset()");
        const { terminal } = await runContentJob(session, tabId, {
          jobId: "e2e-tools-2",
          params: { prompt: "tools: canvas", surface: "chat", tools: ["Canvas"] },
        });
        assert.equal(terminal.event.result?.state, "complete", JSON.stringify(terminal.event.result));
        assert.deepEqual(await page.evaluate("window.__mock.chips"), ["Canvas"]);
        assert.deepEqual(await page.evaluate("window.__mock.prompts"), ["tools: canvas"]);
        const clicks = await page.evaluate("window.__mock.clicks");
        assert.equal(clicks.tools["More tools"], 1, "the More tools parent was not opened exactly once");
      });

      await t.test("an unknown tool fails closed before any prompt is sent", async () => {
        await page.evaluate("window.__mock.reset()");
        const { terminal } = await runContentJob(session, tabId, {
          jobId: "e2e-tools-3",
          params: { prompt: "tools: unknown", surface: "chat", tools: ["Definitely Not A Tool"] },
        });
        assert.equal(terminal.event.kind, "error", JSON.stringify(terminal.event));
        assert.equal(terminal.event.code, "tool_unavailable", JSON.stringify(terminal.event));
        assert.equal(terminal.event.detail?.reason, "item_not_found", JSON.stringify(terminal.event));
        assert.deepEqual(await page.evaluate("window.__mock.prompts"), []);
        assert.equal(await page.evaluate("document.querySelector('.ql-editor').textContent"), "", "the prompt leaked into the composer");
      });

      await t.test("an active Create video chip does not verify Create image (cross-tool negative)", async () => {
        await page.evaluate("window.__mock.reset(); window.__mock.setTool('Create video', false)");
        // The mock menu has no Create video item; insert the chip directly.
        await page.evaluate(
          "(() => { const chip = document.createElement('button'); chip.type='button'; chip.setAttribute('data-tool-chip','Create video'); chip.setAttribute('aria-label','Deselect Create video'); chip.textContent='Create video'; document.querySelector(\"[data-test-id='tool-chips']\").appendChild(chip); })()",
        );
        const { terminal } = await runContentJob(session, tabId, {
          jobId: "e2e-tools-4",
          params: { prompt: "tools: image next to video", surface: "chat", tools: ["Create image"] },
        });
        assert.equal(terminal.event.result?.state, "complete", JSON.stringify(terminal.event.result));
        const chips = await page.evaluate("window.__mock.chips");
        assert.ok(chips.includes("Create video"), `chips=${JSON.stringify(chips)}`);
        assert.ok(chips.includes("Create image"), `Create image was not enabled next to the Video chip: ${JSON.stringify(chips)}`);
        assert.deepEqual(await page.evaluate("window.__mock.prompts"), ["tools: image next to video"]);
      });

      // -----------------------------------------------------------------------
      // Temporary Chat: Deep research leaves to a fresh normal chat; Search
      // Google stays; a locked temporary chat fails typed without a prompt.
      // -----------------------------------------------------------------------

      await t.test("Deep research exits Temporary Chat to a fresh normal chat before sending", async () => {
        await page.evaluate("window.__mock.reset(); window.__mock.setTemporary('on')");
        assert.equal(await page.evaluate("window.__mock.temporary"), true);
        const { terminal } = await runContentJob(session, tabId, {
          jobId: "e2e-temp-1",
          params: { prompt: "temp: deep research", surface: "chat", tools: ["Deep research"] },
        });
        assert.equal(terminal.event.kind, "result", JSON.stringify(terminal.event));
        assert.equal(terminal.event.result?.state, "complete", JSON.stringify(terminal.event.result));
        const flags = terminal.event.result?.flags ?? [];
        assert.ok(flags.includes("temporary_chat_exited"), `flags=${JSON.stringify(flags)}`);
        assert.ok(flags.includes("temporary_chat_exit_new_chat"), `flags=${JSON.stringify(flags)}`);
        assert.equal(await page.evaluate("window.__mock.temporary"), false, "the mock is still in Temporary Chat");
        assert.deepEqual(await page.evaluate("window.__mock.chips"), ["Deep research"]);
        assert.deepEqual(await page.evaluate("window.__mock.prompts"), ["temp: deep research"]);
      });

      await t.test("a locked Temporary Chat fails typed for Deep research with no prompt", async () => {
        await page.evaluate("window.__mock.reset(); window.__mock.setTemporary('locked')");
        const { terminal } = await runContentJob(session, tabId, {
          jobId: "e2e-temp-2",
          params: { prompt: "temp: locked", surface: "chat", tools: ["Deep research"] },
        });
        assert.equal(terminal.event.kind, "error", JSON.stringify(terminal.event));
        assert.equal(terminal.event.code, "temporary_chat_requires_new_chat", JSON.stringify(terminal.event));
        assert.equal(terminal.event.detail?.reason, "exit_not_found", JSON.stringify(terminal.event));
        assert.deepEqual(await page.evaluate("window.__mock.prompts"), []);
      });

      await t.test("Search Google stays in Temporary Chat (no over-trigger)", async () => {
        await page.evaluate("window.__mock.reset(); window.__mock.setTemporary('on')");
        const { terminal } = await runContentJob(session, tabId, {
          jobId: "e2e-temp-3",
          params: { prompt: "temp: search", surface: "chat", tools: ["Search Google"] },
        });
        assert.equal(terminal.event.result?.state, "complete", JSON.stringify(terminal.event.result));
        const flags = terminal.event.result?.flags ?? [];
        assert.ok(!flags.includes("temporary_chat_exited"), `unexpected exit flags=${JSON.stringify(flags)}`);
        assert.equal(await page.evaluate("window.__mock.temporary"), true);
        assert.deepEqual(await page.evaluate("window.__mock.chips"), ["Search Google"]);
        assert.deepEqual(await page.evaluate("window.__mock.prompts"), ["temp: search"]);
      });

      await t.test("a reply never leaves Temporary Chat for Deep research", async () => {
        await page.evaluate("window.__mock.reset(); window.__mock.setTemporary('on')");
        const { terminal } = await runContentJob(session, tabId, {
          jobId: "e2e-temp-4",
          method: "gemini.reply",
          params: {
            prompt: "temp: reply",
            surface: "chat",
            conversation_id: "mock-conversation",
            tools: ["Deep research"],
          },
        });
        assert.equal(terminal.event.kind, "error", JSON.stringify(terminal.event));
        assert.equal(terminal.event.code, "temporary_chat_requires_new_chat", JSON.stringify(terminal.event));
        assert.equal(terminal.event.detail?.reason, "reply_not_allowed", JSON.stringify(terminal.event));
        assert.deepEqual(await page.evaluate("window.__mock.prompts"), []);
      });

      // -----------------------------------------------------------------------
      // Approval: a plan card surfaces requires_action; GA_APPROVE clicks the
      // Start control at most once, resumes observation and the report ends
      // the same job as complete. Reject clicks Cancel, never Start.
      // -----------------------------------------------------------------------

      await t.test("a Deep Research plan surfaces requires_action with approval metadata", async () => {
        await page.evaluate("window.__mock.reset(); window.__mock.setMode('approval')");
        const { terminal } = await runContentJob(session, tabId, {
          jobId: "e2e-approval-1",
          params: { prompt: "approval: plan one", surface: "chat" },
        });
        assert.equal(terminal.event.kind, "result", JSON.stringify(terminal.event));
        assert.equal(terminal.event.result?.state, "requires_action", JSON.stringify(terminal.event.result));
        const approval = terminal.event.result?.approval;
        assert.equal(approval?.kind, "deep_research_plan", JSON.stringify(approval));
        assert.equal(approval?.start_enabled, true, JSON.stringify(approval));
        assert.match(approval?.plan ?? "", /Research plan/, JSON.stringify(approval));
        const flags = terminal.event.result?.flags ?? [];
        assert.ok(flags.includes("approval_required"), `flags=${JSON.stringify(flags)}`);
        assert.equal((await page.evaluate("window.__mock.clicks.approvals.start")), 0, "Start was clicked without an approve");
      });

      await t.test("GA_APPROVE clicks Start once, resumes observation and completes the report", async () => {
        const jobId = "e2e-approval-1";
        const events = await readCollectedEvents(session);
        const last = events.filter((entry) => entry.jobId === jobId).at(-1);
        const mark = events.length;
        const intent = {
          type: "GA_APPROVE",
          jobId,
          intentId: "intent-approve-1",
          action: "approve",
          approvalKind: "deep_research_plan",
          surface: "chat",
          seqBase: last?.seq ?? 0,
        };
        const reply = await session.sendMessage(intent, { tabId });
        assert.equal(reply?.ok, true, JSON.stringify(reply));
        assert.equal(reply?.clicked, true, JSON.stringify(reply));

        const terminal = await waitForTerminalEvent(session, jobId, { after: mark });
        assert.equal(terminal.event.kind, "result", JSON.stringify(terminal.event));
        assert.equal(terminal.event.result?.state, "complete", JSON.stringify(terminal.event.result));
        assert.match(terminal.event.result?.answer ?? "", /Mock report/, JSON.stringify(terminal.event.result));
        assert.equal(await page.evaluate("window.__mock.clicks.approvals.start"), 1);

        const repeat = await session.sendMessage(intent, { tabId });
        assert.equal(repeat?.ok, true, JSON.stringify(repeat));
        assert.equal(repeat?.clicked, false, `the same intent clicked again: ${JSON.stringify(repeat)}`);
        assert.equal(await page.evaluate("window.__mock.clicks.approvals.start"), 1, "Start was clicked twice");
      });

      await t.test("GA_APPROVE on a disabled Start never clicks and asks the caller to wait", async () => {
        await page.evaluate("window.__mock.reset(); window.__mock.setMode('approval_disabled')");
        const run = await runContentJob(session, tabId, {
          jobId: "e2e-approval-2",
          params: { prompt: "approval: disabled", surface: "chat" },
        });
        assert.equal(run.terminal.event.result?.state, "requires_action", JSON.stringify(run.terminal.event.result));
        assert.equal(run.terminal.event.result?.approval?.start_enabled, false);

        const reply = await session.sendMessage(
          {
            type: "GA_APPROVE",
            jobId: "e2e-approval-2",
            intentId: "intent-approve-2",
            action: "approve",
            approvalKind: "deep_research_plan",
            surface: "chat",
            seqBase: run.terminal.seq ?? 0,
          },
          { tabId },
        );
        assert.equal(reply?.ok, true, JSON.stringify(reply));
        assert.equal(reply?.clicked, false, JSON.stringify(reply));
        assert.equal(reply?.startDisabled, true, JSON.stringify(reply));
        assert.equal(await page.evaluate("window.__mock.clicks.approvals.start"), 0);

        const detached = await session.sendMessage({ type: "GA_DETACH", jobId: "e2e-approval-2" }, { tabId });
        assert.equal(detached?.detached, true, JSON.stringify(detached));
      });

      await t.test("a reject clicks Cancel, never Start", async () => {
        await page.evaluate("window.__mock.reset(); window.__mock.setMode('approval')");
        const run = await runContentJob(session, tabId, {
          jobId: "e2e-approval-3",
          params: { prompt: "approval: reject", surface: "chat" },
        });
        assert.equal(run.terminal.event.result?.state, "requires_action", JSON.stringify(run.terminal.event.result));

        const reply = await session.sendMessage(
          {
            type: "GA_APPROVE",
            jobId: "e2e-approval-3",
            intentId: "intent-reject-1",
            action: "reject",
            approvalKind: "deep_research_plan",
            surface: "chat",
            seqBase: run.terminal.seq ?? 0,
          },
          { tabId },
        );
        assert.equal(reply?.ok, true, JSON.stringify(reply));
        assert.equal(reply?.rejected, true, JSON.stringify(reply));
        const clicks = await page.evaluate("window.__mock.clicks.approvals");
        assert.equal(clicks.start, 0, "reject clicked Start");
        assert.equal(clicks.cancel, 1, "reject did not click Cancel");
        assert.equal(clicks.upsell, 0, "an upsell control was clicked");
      });

      // -----------------------------------------------------------------------
      // Media capture: the page's own download button is clicked, the real
      // downloads interception writes into the isolated scratch Downloads and
      // the result carries the local path. A blob-only image goes through the
      // offscreen document and carries a sha256.
      // -----------------------------------------------------------------------

      await t.test("captureMedia off keeps URL-only media and writes no file", async () => {
        await page.evaluate("window.__mock.reset(); window.__mock.setMode('media')");
        const { terminal } = await runContentJob(session, tabId, {
          jobId: "e2e-media-off",
          params: { prompt: "media: off", surface: "chat" },
        });
        assert.equal(terminal.event.result?.state, "complete", JSON.stringify(terminal.event.result));
        const media = terminal.event.result?.media ?? [];
        assert.equal(media.length, 1, JSON.stringify(media));
        assert.equal(typeof media[0].url, "string", JSON.stringify(media[0]));
        assert.equal(media[0].path, undefined, JSON.stringify(media[0]));
        const flags = terminal.event.result?.flags ?? [];
        assert.ok(flags.includes("media_url_only"), `flags=${JSON.stringify(flags)}`);
        assert.deepEqual(
          fs.existsSync(session.downloadsDir) ? fs.readdirSync(session.downloadsDir, { recursive: true }) : [],
          [],
          "a download was written while capture was off",
        );
      });

      await t.test("captureMedia claims a native download button into scratch Downloads", async () => {
        await page.evaluate("window.__mock.reset(); window.__mock.setMode('media')");
        const { terminal } = await runContentJob(session, tabId, {
          jobId: "e2e-media-native",
          params: { prompt: "media: native", surface: "chat", captureMedia: true },
        });
        const media = terminal.event.result?.media ?? [];
        const downloadItems = await session.eval(
          `chrome.downloads.search({}).then((items) => items.map((item) => ({id: item.id, url: item.url, filename: item.filename, mime: item.mime, state: item.state, exists: item.exists, fileSize: item.fileSize})))`,
          { target: "worker" },
        );
        const context = JSON.stringify({
          event: terminal.event,
          media,
          downloadItems,
          downloadFiles: fs.existsSync(session.downloadsDir) ? fs.readdirSync(session.downloadsDir, { recursive: true }) : [],
        });
        assert.equal(terminal.event.kind, "result", context);
        assert.equal(terminal.event.result?.state, "complete", context);
        assert.equal(media.length, 1, context);
        const entry = media[0];
        assert.equal(entry.kind, "image", context);
        assert.equal(entry.mime, "image/png", context);
        assert.equal(entry.width, 64, context);
        assert.equal(entry.height, 64, context);
        assert.match(entry.path ?? "", /gemini-advice[\\/]e2e-media-native[\\/]00-image\.png$/, context);
        const localPath = assertInside(session.downloadsDir, entry.path, context);
        assert.ok(fs.existsSync(localPath), `captured file does not exist: ${localPath} (${context})`);
        const bytes = fs.readFileSync(localPath);
        assert.equal(bytes.subarray(0, 8).toString("hex"), "89504e470d0a1a0a", `captured file is not a PNG (${context})`);
        assert.equal(bytes.readUInt32BE(16), entry.width, context);
        assert.equal(bytes.readUInt32BE(20), entry.height, context);
        assert.equal(bytes.length, entry.bytes, context);
        const matching = downloadItems.filter((item) => item.filename === localPath);
        assert.equal(matching.length, 1, context);
        assert.equal(matching[0].state, "complete", context);
        assert.equal(matching[0].mime, "image/png", context);
        assert.equal(matching[0].exists, true, context);
        assert.equal(matching[0].fileSize, bytes.length, context);
        const clicks = await page.evaluate("window.__mock.clicks");
        assert.equal(clicks.media.download, 1, "the mock download button was not clicked exactly once");
        assert.equal(
          fs.readdirSync(session.downloadsDir, { recursive: true }).includes("mock-generated.png"),
          false,
          "the native capture saved under the page-provided filename instead of the extension path",
        );
      });

      await t.test("captureMedia materializes a blob-only image through the offscreen document", async () => {
        await page.evaluate("window.__mock.reset(); window.__mock.setMode('media_blob')");
        const { terminal } = await runContentJob(session, tabId, {
          jobId: "e2e-media-2",
          params: { prompt: "media: blob", surface: "chat", captureMedia: true },
        });
        const media = terminal.event.result?.media ?? [];
        const downloadItems = await session.eval(
          `chrome.downloads.search({}).then((items) => items.map((item) => ({id: item.id, url: item.url, filename: item.filename, mime: item.mime, state: item.state, fileSize: item.fileSize})))`,
          { target: "worker" },
        );
        const context = JSON.stringify({
          event: terminal.event,
          media,
          downloadItems,
          downloadFiles: fs.existsSync(session.downloadsDir) ? fs.readdirSync(session.downloadsDir, { recursive: true }) : [],
        });
        assert.equal(terminal.event.kind, "result", context);
        assert.equal(terminal.event.result?.state, "complete", context);
        assert.equal(media.length, 1, context);
        const entry = media[0];
        assert.equal(entry.kind, "image", context);
        assert.equal(entry.mime, "image/png", context);
        assert.match(entry.sha256 ?? "", /^[0-9a-f]{64}$/, context);
        const localPath = assertInside(session.downloadsDir, entry.path, context);
        assert.ok(fs.existsSync(localPath), `captured file does not exist: ${localPath} (${context})`);
        const fileHash = createHash("sha256").update(fs.readFileSync(localPath)).digest("hex");
        assert.equal(fileHash, entry.sha256, "the file does not match the reported sha256");
      });

      // -----------------------------------------------------------------------
      // Soft wait at the background layer: drive the real bridge lifecycle
      // through an in-memory native port. A soft release must close only the
      // bridge request: the job keeps running and gemini.result returns it.
      // -----------------------------------------------------------------------

      await t.test("a soft release closes the request but the job stays collectable", async () => {
        await installFakeNativePort(session);

        // The bridge reconnects on a watchdog alarm. Re-arm the existing one
        // so the fake connectNative is picked up without waiting for backoff.
        const alarms = await session.eval("chrome.alarms.getAll()", { target: "worker" });
        const bridgeAlarm = (alarms ?? []).find((alarm) => String(alarm.name).includes("bridge"));
        if (bridgeAlarm) {
          await session.eval(
            `chrome.alarms.create(${JSON.stringify(bridgeAlarm.name)}, {when: Date.now() + 250})`,
            { target: "worker" },
          );
        }
        await waitFor("the bridge to reconnect through the fake native port", () => session.eval("globalThis.__softProbe?.port ?? null", { target: "worker" }), {
          timeoutMs: 70_000,
          intervalMs: 250,
        });
        await sendHostFrame(session, { v: 1, type: "welcome", protocol: 1, bridgeId: "e2e-fake-host", maxInflight: 1, resume: [] });

        // Warmup: the background creates and tracks its own Gemini tab. Cancel
        // it, then replace that tab's document with the mock page.
        await sendHostFrame(session, {
          v: 1,
          type: "request",
          id: "soft-warmup",
          method: "gemini.ask",
          params: { prompt: "warmup", surface: "chat" },
          deadlineMs: 60_000,
        });
        const ownedTab = await waitFor(
          "the extension-owned Gemini tab",
          async () => {
            const tabs = await session.findTab({ urlPrefix: "https://gemini.google.com/" });
            return tabs.find((candidate) => candidate.id !== tabId) ?? false;
          },
          { timeoutMs: 30_000, intervalMs: 100 },
        );
        await sendHostFrame(session, { v: 1, type: "cancel", id: "soft-warmup", reason: "client_cancel" });
        await waitFor(
          "the warmup ack",
          async () => (await readHostFrames(session)).find((frame) => frame.type === "ack" && frame.id === "soft-warmup") ?? false,
          { timeoutMs: 10_000, intervalMs: 100 },
        );

        const targets = (await session.cdp.send("Target.getTargets")).targetInfos;
        const ownedTarget = targets.find(
          (info) => info.type === "page" && info.url.startsWith("https://gemini.google.com") && info.targetId !== page.targetId,
        );
        assert.ok(ownedTarget, `no CDP target for the owned tab among ${JSON.stringify(targets.map((info) => [info.type, info.url]))}`);
        const { sessionId } = await session.cdp.send("Target.attachToTarget", { targetId: ownedTarget.targetId, flatten: true });
        const bridgePage = new BrowserPage(session, { targetId: ownedTarget.targetId, sessionId });
        await bridgePage.enable();
        await bridgePage.navigate(GEMINI_URL, {
          timeoutMs: 30_000,
          requestInterceptor: (request) => forwardToMock(request, mock, requests),
        });
        await armPersistentFetch(bridgePage, (request) => forwardToMock(request, mock, requests));
        const bridgePing = await session.sendMessage({ type: "GA_PING" }, { tabId: ownedTab.id });
        assert.equal(bridgePing?.ok, true, `the owned tab driver did not answer GA_PING: ${JSON.stringify(bridgePing)}`);

        // One ask with a long transport deadline. Its job budget is the chat
        // ceiling, not the caller's wait.
        await sendHostFrame(session, {
          v: 1,
          type: "request",
          id: "soft-ask",
          method: "gemini.ask",
          params: { prompt: "soft wait prompt", surface: "chat" },
          deadlineMs: 60_000,
        });
        const progress = await waitFor(
          "progress carrying the job id",
          async () =>
            (await readHostFrames(session)).find(
              (frame) => frame.type === "progress" && frame.id === "soft-ask" && typeof frame.detail?.job_id === "string",
            ) ?? false,
          { timeoutMs: 30_000, intervalMs: 100 },
        );
        const jobId = progress.detail.job_id;
        assert.match(jobId, /^gj_/, JSON.stringify(progress));

        // The turn is really running in the page before the soft release.
        await waitFor(
          "the mock to receive the prompt",
          async () => ((await bridgePage.evaluate("window.__mock.prompts.length")) ?? 0) === 1,
          { timeoutMs: 30_000, intervalMs: 100 },
        );

        // What the MCP soft timer sends when wait_s expires.
        await sendHostFrame(session, { v: 1, type: "cancel", id: "soft-ask", reason: "soft_wait" });
        await waitFor(
          "the soft release ack",
          async () => (await readHostFrames(session)).find((frame) => frame.type === "ack" && frame.id === "soft-ask") ?? false,
          { timeoutMs: 10_000, intervalMs: 100 },
        );

        // The released request slot allows gemini.result while the job runs.
        await sendHostFrame(session, {
          v: 1,
          type: "request",
          id: "soft-result",
          method: "gemini.result",
          params: { job_id: jobId, wait_s: 20 },
          deadlineMs: 40_000,
        });
        const collected = await waitFor(
          "the gemini.result answer",
          async () => (await readHostFrames(session)).find((frame) => frame.type === "result" && frame.id === "soft-result") ?? false,
          { timeoutMs: 40_000, intervalMs: 250 },
        );
        assert.equal(collected.result?.state, "complete", JSON.stringify(collected.result));
        assert.match(collected.result?.answer ?? "", /mock Gemini response/, JSON.stringify(collected.result));

        assert.deepEqual(await bridgePage.evaluate("window.__mock.prompts"), ["soft wait prompt"], "the prompt was resent");
        const frames = await readHostFrames(session);
        assert.equal(
          frames.filter((frame) => frame.id === "soft-ask" && (frame.type === "result" || frame.type === "error")).length,
          0,
          "the soft-released request received a second terminal frame",
        );
        const localKeys = await session.eval("chrome.storage.local.get(null).then((value) => Object.keys(value))", { target: "worker" });
        assert.ok(
          localKeys.some((key) => key.startsWith("outbox:result:soft-ask:late:")),
          `the late terminal was not stored durably: ${JSON.stringify(localKeys)}`,
        );
      });

      // -----------------------------------------------------------------------
      // Per-job settleMs wiring + foreground latency calibration.
      // -----------------------------------------------------------------------

      const metrics = { settle: {}, microtask: {}, concurrency: {} };
      let concurrencyContext = null;

      await t.test("per-job settleMs is wired from SAVE_SETTINGS through GA_RUN and content honors overrides", async () => {
        await page.evaluate("window.__mock.reset()");
        mock.configure({ scenario: "normal", framing: "both", chunkDelayMs: 10, chunkSize: 24, text: null, promptRules: null });
        await sendHostFrame(session, {
          v: 1,
          type: "welcome",
          protocol: 1,
          bridgeId: "e2e-concurrency-host",
          maxInflight: 8,
          resume: [],
        });

        const saved = await sendExtensionCommand(session, { type: "SAVE_SETTINGS", settings: { settleMs: 420 } });
        assert.equal(saved?.ok, true, JSON.stringify(saved));
        assert.equal(saved?.settings?.settleMs, 420, JSON.stringify(saved));

        const bgTimelineStart = (await readHostTimeline(session)).length;
        await sendHostFrame(session, {
          v: 1,
          type: "request",
          id: "settle-bg-1",
          method: "gemini.ask",
          params: { prompt: "background settle wiring prompt", surface: "chat" },
          deadlineMs: 60_000,
        });
        const bgTerminal = await waitFor(
          "the background settle-wiring result",
          async () =>
            (await readHostTimeline(session))
              .slice(bgTimelineStart)
              .find(
                (entry) =>
                  entry.dir === "out" &&
                  entry.frame?.id === "settle-bg-1" &&
                  (entry.frame.type === "result" || entry.frame.type === "error"),
              ) ?? false,
          { timeoutMs: 30_000, intervalMs: 100 },
        );
        assert.equal(bgTerminal.frame.type, "result", JSON.stringify(bgTerminal.frame));
        assert.equal(bgTerminal.frame.result?.state, "complete", JSON.stringify(bgTerminal.frame.result));
        const bgJobId = bgTerminal.frame.result?.job_id;
        assert.equal(typeof bgJobId, "string", JSON.stringify(bgTerminal.frame.result));
        const sendsAfterBg = await session.eval("globalThis.__e2eRunSends?.sends ?? []", { target: "worker" });
        const bgSend = [...sendsAfterBg].reverse().find((entry) => entry.type === "GA_RUN" && entry.jobId === bgJobId);
        assert.ok(bgSend, `no GA_RUN send recorded for ${bgJobId}`);
        assert.equal(bgSend.params?.settleMs, 420, JSON.stringify(bgSend));
        metrics.settle.backgroundGaRunParams = bgSend.params?.settleMs;

        const reset = await sendExtensionCommand(session, { type: "SAVE_SETTINGS", settings: { settleMs: 250 } });
        assert.equal(reset?.ok, true, JSON.stringify(reset));
        assert.equal(reset?.settings?.settleMs, 250, JSON.stringify(reset));

        const runVisibleContentJob = async ({ jobId, prompt, settleMs }) => {
          await page.evaluate("window.__mock.reset()");
          await page.evaluate(`(() => {
            window.__e2eFooterCompleteAt = null;
            if (window.__e2eFooterObserver) {
              try { window.__e2eFooterObserver.disconnect(); } catch (_) {}
            }
            const check = () => {
              if (window.__e2eFooterCompleteAt !== null) return;
              const footers = document.querySelectorAll("model-response .response-footer.complete, .response-footer.complete");
              if (footers.length > 0) window.__e2eFooterCompleteAt = Date.now();
            };
            const observer = new MutationObserver(check);
            observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["class"], characterData: true });
            window.__e2eFooterObserver = observer;
            check();
            return true;
          })()`);
          const before = (await readCollectedEvents(session)).length;
          const params = { prompt, surface: "chat" };
          if (settleMs !== undefined) params.settleMs = settleMs;
          const reply = await session.sendMessage(
            { type: "GA_RUN", jobId, method: "gemini.ask", params },
            { tabId },
          );
          assert.equal(reply?.ok, true, JSON.stringify(reply));
          const terminal = await waitFor(
            `the terminal event for ${jobId}`,
            async () =>
              (await readCollectedEvents(session))
                .slice(before)
                .find((entry) => entry.jobId === jobId && (entry.event?.kind === "result" || entry.event?.kind === "error")) ?? false,
            { timeoutMs: 15_000, intervalMs: 50 },
          );
          assert.equal(terminal.event.kind, "result", JSON.stringify(terminal.event));
          assert.equal(terminal.event.result?.state, "complete", JSON.stringify(terminal.event.result));
          const footerAt = await page.evaluate("window.__e2eFooterCompleteAt");
          assert.equal(typeof footerAt, "number");
          const sendsNow = await session.eval("globalThis.__e2eRunSends?.sends ?? []", { target: "worker" });
          const send = [...sendsNow].reverse().find((entry) => entry.type === "GA_RUN" && entry.jobId === jobId);
          assert.ok(send, `no GA_RUN send timestamp for ${jobId}`);
          if (settleMs !== undefined) assert.equal(send.params?.settleMs, settleMs, JSON.stringify(send));
          return {
            footerToResultMs: terminal.at - footerAt,
            gaRunToResultMs: terminal.at - send.at,
          };
        };

        const defaultTiming = await runVisibleContentJob({
          jobId: "settle-content-default",
          prompt: "default settle prompt",
        });
        const overrideTiming = await runVisibleContentJob({
          jobId: "settle-content-override",
          prompt: "override settle prompt",
          settleMs: 600,
        });
        assert.ok(defaultTiming.footerToResultMs >= 180, JSON.stringify(defaultTiming));
        assert.ok(defaultTiming.footerToResultMs < 650, JSON.stringify(defaultTiming));
        assert.ok(overrideTiming.footerToResultMs >= 500, JSON.stringify(overrideTiming));
        assert.ok(
          overrideTiming.footerToResultMs - defaultTiming.footerToResultMs >= 250,
          JSON.stringify({ defaultTiming, overrideTiming }),
        );
        assert.ok(defaultTiming.gaRunToResultMs < 900, `default GA_RUN->result ${defaultTiming.gaRunToResultMs}ms`);
        metrics.settle.contentDefault = defaultTiming;
        metrics.settle.contentOverride = overrideTiming;
        await page.evaluate("window.__mock.reset()");
      });

      // -----------------------------------------------------------------------
      // Trailing microtask coalescing in the completion watcher.
      // -----------------------------------------------------------------------

      await t.test("trailing microtask coalescing settles a synchronous 200-mutation burst once", async () => {
        await page.evaluate("window.__mock.reset()");
        mock.configure({
          scenario: "normal",
          framing: "both",
          chunkDelayMs: 30,
          chunkSize: 1,
          text: "microtask settling answer",
          promptRules: null,
        });
        await evaluateIsolated(`(() => {
          if (!globalThis.__e2eOriginalQueueMicrotask) {
            globalThis.__e2eOriginalQueueMicrotask = globalThis.queueMicrotask.bind(globalThis);
          }
          globalThis.__e2eMicrotaskCount = 0;
          globalThis.queueMicrotask = function (callback) {
            globalThis.__e2eMicrotaskCount += 1;
            return globalThis.__e2eOriginalQueueMicrotask(callback);
          };
          return typeof globalThis.__e2eOriginalQueueMicrotask;
        })()`);
        try {
          const before = (await readCollectedEvents(session)).length;
          const reply = await session.sendMessage(
            {
              type: "GA_RUN",
              jobId: "microtask-coalesce",
              method: "gemini.ask",
              params: { prompt: "microtask burst prompt", surface: "chat" },
            },
            { tabId },
          );
          assert.equal(reply?.ok, true, JSON.stringify(reply));
          await waitFor(
            "the mock stream to render its first text chunk",
            async () =>
              (await page.evaluate(
                "document.querySelector('model-response .markdown-main-panel')?.textContent?.length ?? 0",
              )) > 0,
            { timeoutMs: 10_000, intervalMs: 25 },
          );
          const countBefore = await evaluateIsolated("globalThis.__e2eMicrotaskCount");
          const appended = await page.evaluate(`(() => {
            const host = document.querySelector("#chat-history");
            for (let index = 0; index < 200; index += 1) {
              const span = document.createElement("span");
              span.setAttribute("data-burst", String(index));
              host.appendChild(span);
            }
            return host.querySelectorAll("[data-burst]").length;
          })()`);
          assert.equal(appended, 200);
          await waitFor(
            "a coalesced evaluation microtask after the mutation burst",
            async () => (await evaluateIsolated("globalThis.__e2eMicrotaskCount")) > countBefore,
            { timeoutMs: 3000, intervalMs: 10 },
          );
          const countAfter = await evaluateIsolated("globalThis.__e2eMicrotaskCount");
          const burstMicrotasks = countAfter - countBefore;
          assert.ok(burstMicrotasks >= 1, `expected a coalesced microtask, got ${burstMicrotasks}`);
          assert.ok(
            burstMicrotasks <= 5,
            `200 synchronous mutations scheduled ${burstMicrotasks} microtasks instead of coalescing`,
          );
          const terminal = await waitFor(
            "the microtask job result",
            async () =>
              (await readCollectedEvents(session))
                .slice(before)
                .find(
                  (entry) =>
                    entry.jobId === "microtask-coalesce" &&
                    (entry.event?.kind === "result" || entry.event?.kind === "error"),
                ) ?? false,
            { timeoutMs: 15_000, intervalMs: 50 },
          );
          assert.equal(terminal.event.kind, "result", JSON.stringify(terminal.event));
          assert.equal(terminal.event.result?.state, "complete", JSON.stringify(terminal.event.result));
          assert.match(terminal.event.result?.answer ?? "", /microtask settling answer/);
          metrics.microtask = {
            mutations: 200,
            burstMicrotasks,
            totalMicrotasks: await evaluateIsolated("globalThis.__e2eMicrotaskCount"),
          };
        } finally {
          await evaluateIsolated(`(() => {
            if (globalThis.__e2eOriginalQueueMicrotask) {
              globalThis.queueMicrotask = globalThis.__e2eOriginalQueueMicrotask;
              delete globalThis.__e2eOriginalQueueMicrotask;
            }
            return true;
          })()`).catch(() => {});
          await page.evaluate("window.__mock.reset()");
          mock.configure({
            scenario: "normal",
            framing: "both",
            chunkDelayMs: 10,
            chunkSize: 24,
            text: null,
            promptRules: null,
          });
        }
      });

      // -----------------------------------------------------------------------
      // Concurrent background jobs over the real tab pool.
      // -----------------------------------------------------------------------

      await t.test("background jobs: three concurrent asks run in parallel on three pooled tabs with sender routing", async () => {
        await sendHostFrame(session, {
          v: 1,
          type: "welcome",
          protocol: 1,
          bridgeId: "e2e-concurrency-host",
          maxInflight: 8,
          resume: [],
        });
        mock.configure({ scenario: "normal", framing: "both", chunkDelayMs: 10, chunkSize: 24, text: null, promptRules: null });
        await page.evaluate("window.__mock.reset()");

        const ownedPages = new Map();
        const existingTargets = (await session.cdp.send("Target.getTargets")).targetInfos.filter(
          (info) => info.type === "page",
        );
        for (const info of existingTargets) {
          if (info.targetId === page.targetId) continue;
          if (!String(info.url || "").startsWith("https://gemini.google.com/")) continue;
          const owned = await attachGeminiPage(session, info.targetId, mock, requests);
          ownedPages.set(info.targetId, owned);
        }
        assert.ok(ownedPages.size >= 1, "expected the existing owned Gemini tab from the soft-release test");

        const excluded = new Set([page.targetId, ...existingTargets.map((info) => info.targetId)]);
        const watcher = watchNewGeminiTargets(session, excluded, async (targetId) => {
          const owned = await attachGeminiPage(session, targetId, mock, requests);
          ownedPages.set(targetId, owned);
        });

        const warmIds = ["warm-1", "warm-2", "warm-3"];
        await sendHostFrames(
          session,
          warmIds.map((id, index) => ({
            v: 1,
            type: "request",
            id,
            method: "gemini.ask",
            params: { prompt: `warmup ${index + 1}`, surface: "chat" },
            deadlineMs: 60_000,
          })),
        );

        await waitFor(
          "the three-tab pool",
          async () => {
            if (watcher.errors.length > 0) {
              throw new Error(`tab watcher failed: ${JSON.stringify(watcher.errors)}`);
            }
            const response = await sendExtensionCommand(session, { type: "GET_STATE" });
            return (response?.state?.tabs?.length ?? 0) >= 3 && ownedPages.size >= 3 ? response : false;
          },
          { timeoutMs: 30_000, intervalMs: 100 },
        );

        const warmTerminalSeen = async (id) =>
          (await readHostTimeline(session)).some(
            (entry) =>
              entry.dir === "out" &&
              entry.frame?.id === id &&
              (entry.frame.type === "result" || entry.frame.type === "error"),
          );
        try {
          await waitFor(
            "the warmup requests to finish",
            async () => {
              for (const id of warmIds) {
                if (!(await warmTerminalSeen(id))) return false;
              }
              return true;
            },
            { timeoutMs: 12_000, intervalMs: 100 },
          );
        } catch {
          const pending = [];
          for (const id of warmIds) {
            if (!(await warmTerminalSeen(id))) {
              pending.push({ v: 1, type: "cancel", id, reason: "client_cancel" });
            }
          }
          if (pending.length > 0) await sendHostFrames(session, pending);
        }
        await waitFor(
          "the worker to become idle after warmup",
          async () => {
            const response = await sendExtensionCommand(session, { type: "GET_STATE" });
            const diagnostics = response?.diagnostics;
            return diagnostics && diagnostics.runningJobs === 0 && diagnostics.queuedJobs === 0 ? response : false;
          },
          { timeoutMs: 15_000, intervalMs: 100 },
        );
        await waitFor(
          "all pooled tabs to answer GA_PING",
          async () => {
            const response = await sendExtensionCommand(session, { type: "GET_STATE" });
            const tabs = response?.state?.tabs ?? [];
            if (tabs.length < 3) return false;
            for (const tab of tabs) {
              try {
                const pong = await session.sendMessage({ type: "GA_PING" }, { tabId: tab.tabId });
                if (pong?.ok !== true) return false;
              } catch {
                return false;
              }
            }
            return true;
          },
          { timeoutMs: 30_000, intervalMs: 150 },
        );
        await waitFor(
          "the tab watcher to finish attaching every new tab",
          async () => {
            await watcher.settle();
            if (watcher.errors.length > 0) {
              throw new Error(`tab watcher failed: ${JSON.stringify(watcher.errors)}`);
            }
            return ownedPages.size >= 3;
          },
          { timeoutMs: 15_000, intervalMs: 100 },
        );
        watcher.off();
        assert.equal(ownedPages.size, 3, `expected three owned pages, got ${ownedPages.size}`);
        for (const owned of ownedPages.values()) await owned.evaluate("window.__mock.reset()");

        // Reference foreground job at the default 250 ms settle: measures the
        // background GA_RUN -> content result latency against the 1380 ms
        // pre-tuning baseline (P3 profile).
        mock.configure({ scenario: "normal", framing: "both", chunkDelayMs: 10, chunkSize: 24, text: null, promptRules: null });
        const refTimelineStart = (await readHostTimeline(session)).length;
        const refEventStart = (await readCollectedEvents(session)).length;
        await sendHostFrame(session, {
          v: 1,
          type: "request",
          id: "ref-latency",
          method: "gemini.ask",
          params: { prompt: "reference latency prompt", surface: "chat" },
          deadlineMs: 60_000,
        });
        const refTerminal = await waitFor(
          "the reference latency result",
          async () =>
            (await readHostTimeline(session))
              .slice(refTimelineStart)
              .find(
                (entry) =>
                  entry.dir === "out" &&
                  entry.frame?.id === "ref-latency" &&
                  (entry.frame.type === "result" || entry.frame.type === "error"),
              ) ?? false,
          { timeoutMs: 30_000, intervalMs: 50 },
        );
        assert.equal(refTerminal.frame.type, "result", JSON.stringify(refTerminal.frame));
        assert.equal(refTerminal.frame.result?.state, "complete", JSON.stringify(refTerminal.frame.result));
        assert.match(refTerminal.frame.result?.answer ?? "", /reference latency prompt/);
        const refJobId = refTerminal.frame.result?.job_id;
        const refEvent = await waitFor(
          "the reference GA_EVENT result",
          async () =>
            (await readCollectedEvents(session))
              .slice(refEventStart)
              .find((entry) => entry.jobId === refJobId && entry.event?.kind === "result") ?? false,
          { timeoutMs: 5000, intervalMs: 50 },
        );
        const refSends = await session.eval("globalThis.__e2eRunSends?.sends ?? []", { target: "worker" });
        const refSend = [...refSends].reverse().find((entry) => entry.type === "GA_RUN" && entry.jobId === refJobId);
        assert.ok(refSend, `no GA_RUN send timestamp for ${refJobId}`);
        const refGaRunToResultMs = refEvent.at - refSend.at;
        const refRequestIn = (await readHostTimeline(session))
          .slice(refTimelineStart)
          .find((entry) => entry.dir === "in" && entry.frame?.id === "ref-latency");
        assert.ok(refRequestIn);
        const refHostToResultMs = refTerminal.at - refRequestIn.at;
        assert.ok(
          refGaRunToResultMs < 900,
          `GA_RUN->result ${refGaRunToResultMs}ms is not far below the old 1380ms baseline`,
        );
        metrics.concurrency.referenceLatency = {
          gaRunToResultMs: refGaRunToResultMs,
          hostRequestToResultMs: refHostToResultMs,
        };
        await waitFor(
          "the worker to become idle after the reference job",
          async () => {
            const response = await sendExtensionCommand(session, { type: "GET_STATE" });
            return response?.diagnostics?.runningJobs === 0 && response?.diagnostics?.queuedJobs === 0;
          },
          { timeoutMs: 10_000, intervalMs: 100 },
        );

        // Three concurrent background jobs on three pooled tabs.
        mock.configure({ scenario: "normal", framing: "both", chunkDelayMs: 55, chunkSize: 24, text: null, promptRules: null });
        for (const owned of ownedPages.values()) await owned.evaluate("window.__mock.reset()");
        const batchTimelineStart = (await readHostTimeline(session)).length;
        const batchEventStart = (await readCollectedEvents(session)).length;
        const prompts = {
          "conc-a": "parallel alpha prompt",
          "conc-b": "parallel beta prompt",
          "conc-c": "parallel gamma prompt",
        };
        await sendHostFrames(
          session,
          Object.entries(prompts).map(([id, prompt]) => ({
            v: 1,
            type: "request",
            id,
            method: "gemini.ask",
            params: { prompt, surface: "chat" },
            deadlineMs: 60_000,
          })),
        );

        const activeState = await waitFor(
          "three active background jobs",
          async () => {
            const response = await sendExtensionCommand(session, { type: "GET_STATE" });
            return (response?.state?.activeJobs?.length ?? 0) === 3 ? response : false;
          },
          { timeoutMs: 15_000, intervalMs: 50 },
        );
        assert.equal(activeState.state.counts.active, 3, JSON.stringify(activeState.state.counts));
        assert.equal(activeState.state.counts.queued, 0, JSON.stringify(activeState.state.counts));
        const activeJobs = activeState.state.activeJobs;
        assert.equal(new Set(activeJobs.map((job) => job.id)).size, 3);
        assert.equal(new Set(activeJobs.map((job) => job.tabId)).size, 3, JSON.stringify(activeJobs));
        assert.equal(activeState.state.activeJob?.id, activeJobs[0].id, "legacy activeJob alias must be the oldest active slot");
        assert.ok(activeState.state.tabs.length >= 3, JSON.stringify(activeState.state.tabs));
        const poolTabIds = new Set(activeState.state.tabs.map((tab) => tab.tabId));
        for (const job of activeJobs) assert.ok(poolTabIds.has(job.tabId), `active job tab ${job.tabId} is not pooled`);
        assert.equal(
          activeState.state.tabs.every((tab) => tab.windowId === activeState.state.tabs[0].windowId),
          true,
          "pool tabs must share one owned window",
        );
        const groupIds = activeState.state.tabs.map((tab) => tab.groupId).filter((id) => Number.isInteger(id));
        if (groupIds.length > 0) {
          assert.equal(new Set(groupIds).size, 1, "pool tabs must share one owned tab group");
        }
        const tabProperties = await session.eval(
          `(async () => {
            const ids = ${JSON.stringify(activeJobs.map((job) => job.tabId))};
            const out = [];
            for (const id of ids) {
              const tab = await chrome.tabs.get(id);
              const win = await chrome.windows.get(tab.windowId);
              const group =
                Number.isInteger(tab.groupId) && tab.groupId >= 0
                  ? await chrome.tabGroups.get(tab.groupId)
                  : null;
              out.push({
                id: tab.id,
                windowId: tab.windowId,
                windowFocused: win && win.focused === true,
                groupId: tab.groupId,
                groupTitle: group ? group.title : null,
                groupColor: group ? group.color : null,
                pinned: tab.pinned,
                muted: tab.mutedInfo ? tab.mutedInfo.muted === true : tab.muted === true,
                autoDiscardable: tab.autoDiscardable,
                active: tab.active
              });
            }
            return out;
          })()`,
          { target: "worker" },
        );
        for (const item of tabProperties) {
          // Chrome cannot keep a tab both pinned and grouped: grouping unpins a
          // pinned tab and pinning ungroups a grouped tab. tabs.js therefore
          // groups pool tabs and never pins grouped tabs; assert that real
          // contract (grouped, muted, non-discardable, unfocused window, no
          // pin conflict) instead of a contradictory pinned+grouped state.
          assert.ok(Number.isInteger(item.groupId) && item.groupId >= 0, JSON.stringify(item));
          assert.equal(item.groupTitle, "gemini-advice", JSON.stringify(item));
          assert.equal(item.groupColor, "purple", JSON.stringify(item));
          assert.equal(item.pinned, false, `grouped pool tab must not be pinned: ${JSON.stringify(item)}`);
          assert.equal(item.muted, true, JSON.stringify(item));
          assert.equal(item.autoDiscardable, false, JSON.stringify(item));
          assert.equal(item.windowFocused, false, `owned window must stay unfocused: ${JSON.stringify(item)}`);
        }
        assert.equal(new Set(tabProperties.map((item) => item.windowId)).size, 1, JSON.stringify(tabProperties));
        assert.equal(new Set(tabProperties.map((item) => item.groupId)).size, 1, JSON.stringify(tabProperties));
        assert.ok(
          tabProperties.some((item) => item.active === true),
          `owned window has no active tab: ${JSON.stringify(tabProperties)}`,
        );

        const batchTerminals = await waitFor(
          "three concurrent results",
          async () => {
            const timeline = (await readHostTimeline(session)).slice(batchTimelineStart);
            const out = [];
            for (const id of Object.keys(prompts)) {
              const terminal = timeline.find(
                (entry) =>
                  entry.dir === "out" &&
                  entry.frame?.id === id &&
                  (entry.frame.type === "result" || entry.frame.type === "error"),
              );
              if (!terminal) return false;
              out.push(terminal);
            }
            return out;
          },
          { timeoutMs: 30_000, intervalMs: 50 },
        );
        for (const terminal of batchTerminals) {
          assert.equal(terminal.frame.type, "result", JSON.stringify(terminal.frame));
          assert.equal(terminal.frame.result?.state, "complete", JSON.stringify(terminal.frame.result));
        }
        const eventsAfterBatch = (await readCollectedEvents(session)).slice(batchEventStart);
        const terminalByHost = new Map(batchTerminals.map((entry) => [entry.frame.id, entry]));
        const jobIdByHost = {};
        for (const [hostId, prompt] of Object.entries(prompts)) {
          const terminal = terminalByHost.get(hostId);
          const jobId = terminal.frame.result?.job_id;
          assert.equal(typeof jobId, "string", JSON.stringify(terminal.frame.result));
          jobIdByHost[hostId] = jobId;
          assert.match(terminal.frame.result?.answer ?? "", new RegExp(prompt));
          const active = activeJobs.find((job) => job.id === jobId);
          assert.ok(active, `no active-slot record for ${jobId}`);
          const terminalEvent = eventsAfterBatch.find(
            (entry) => entry.jobId === jobId && entry.event?.kind === "result",
          );
          assert.ok(terminalEvent, `no GA_EVENT result for ${jobId}`);
          assert.equal(
            terminalEvent.senderTabId,
            active.tabId,
            `sender routing mismatch for ${jobId}: event tab ${terminalEvent.senderTabId} vs bound ${active.tabId}`,
          );
          terminal.senderTabId = terminalEvent.senderTabId;
        }
        assert.equal(
          new Set(batchTerminals.map((entry) => entry.senderTabId)).size,
          3,
          "three jobs must be routed through three distinct sender tabs",
        );

        // Each pooled page saw exactly its own prompt and rendered its own answer.
        const pageInfos = [];
        for (const owned of ownedPages.values()) {
          pageInfos.push(
            await owned.evaluate(`({
              prompts: window.__mock.prompts,
              answers: [...document.querySelectorAll("model-response .markdown-main-panel")].map((node) => node.textContent)
            })`),
          );
        }
        assert.deepEqual(
          pageInfos.flatMap((info) => info.prompts).sort(),
          Object.values(prompts).sort(),
          "per-tab prompts were not independent",
        );
        for (const info of pageInfos) {
          assert.equal(info.prompts.length, 1, JSON.stringify(info));
          assert.match(info.answers.at(-1) ?? "", new RegExp(info.prompts[0]), JSON.stringify(info));
        }

        const sendsAfterBatch = await session.eval("globalThis.__e2eRunSends?.sends ?? []", { target: "worker" });
        const perJob = Object.values(jobIdByHost).map((jobId) => {
          const send = [...sendsAfterBatch].reverse().find((entry) => entry.type === "GA_RUN" && entry.jobId === jobId);
          assert.ok(send, `no GA_RUN send for ${jobId}`);
          const resultEvent = eventsAfterBatch.find(
            (entry) => entry.jobId === jobId && entry.event?.kind === "result",
          );
          assert.ok(resultEvent, `no result event for ${jobId}`);
          return {
            jobId,
            sendAt: send.at,
            resultAt: resultEvent.at,
            gaRunToResultMs: resultEvent.at - send.at,
          };
        });
        const batchTimeline = (await readHostTimeline(session)).slice(batchTimelineStart);
        const requestIns = Object.keys(prompts).map(
          (id) => batchTimeline.find((entry) => entry.dir === "in" && entry.frame?.id === id).at,
        );
        const resultOuts = batchTerminals.map((entry) => entry.at);
        const batchWallMs = Math.max(...resultOuts) - Math.min(...requestIns);
        const medianJobMs = median(perJob.map((entry) => entry.gaRunToResultMs));
        const concurrencyFactor =
          perJob.reduce((sum, entry) => sum + entry.gaRunToResultMs, 0) / batchWallMs;
        assert.ok(
          Math.max(...perJob.map((entry) => entry.sendAt)) < Math.min(...perJob.map((entry) => entry.resultAt)),
          `the three jobs did not overlap: ${JSON.stringify(perJob)}`,
        );
        assert.ok(
          batchWallMs < Math.max(2500, 2.2 * medianJobMs),
          `three parallel jobs took ${batchWallMs}ms vs median job ${medianJobMs}ms (serialized?)`,
        );
        assert.ok(
          concurrencyFactor > 1.7,
          `expected concurrent execution, got factor ${concurrencyFactor.toFixed(2)}`,
        );
        metrics.concurrency.batch = {
          perJob,
          batchWallMs,
          medianJobMs,
          concurrencyFactor,
          speedupVsSerial: (3 * medianJobMs) / batchWallMs,
        };
        await waitFor(
          "the worker to become idle after the concurrent batch",
          async () => {
            const response = await sendExtensionCommand(session, { type: "GET_STATE" });
            return response?.diagnostics?.runningJobs === 0 && response?.diagnostics?.queuedJobs === 0;
          },
          { timeoutMs: 10_000, intervalMs: 100 },
        );
        concurrencyContext = { ownedPages };
      });

      await t.test("background jobs: a fourth ask queues until one of the three slots frees", async () => {
        assert.ok(concurrencyContext, "concurrency pool setup did not run");
        const { ownedPages } = concurrencyContext;
        mock.configure({ scenario: "normal", framing: "both", chunkDelayMs: 55, chunkSize: 24, text: null, promptRules: null });
        for (const owned of ownedPages.values()) await owned.evaluate("window.__mock.reset()");
        const timelineStart = (await readHostTimeline(session)).length;
        const eventStart = (await readCollectedEvents(session)).length;
        const ids = ["queue-a", "queue-b", "queue-c", "queue-d"];
        const prompts = {
          "queue-a": "queued alpha prompt",
          "queue-b": "queued beta prompt",
          "queue-c": "queued gamma prompt",
          "queue-d": "queued delta prompt",
        };
        await sendHostFrames(
          session,
          ids.map((id) => ({
            v: 1,
            type: "request",
            id,
            method: "gemini.ask",
            params: { prompt: prompts[id], surface: "chat" },
            deadlineMs: 60_000,
          })),
        );
        const busyState = await waitFor(
          "three active jobs and one queued job",
          async () => {
            const response = await sendExtensionCommand(session, { type: "GET_STATE" });
            return response?.state?.activeJobs?.length === 3 && response?.state?.counts?.queued === 1
              ? response
              : false;
          },
          { timeoutMs: 12_000, intervalMs: 50 },
        );
        const activeJobIds = busyState.state.activeJobs.map((job) => job.id);
        const queuedJobId = busyState.state.queue[0]?.id;
        assert.ok(queuedJobId, JSON.stringify(busyState.state.queue));
        assert.equal(activeJobIds.includes(queuedJobId), false);
        assert.equal(new Set(busyState.state.activeJobs.map((job) => job.tabId)).size, 3);
        assert.ok(busyState.state.tabs.length <= 3, `pool grew beyond 3: ${busyState.state.tabs.length}`);
        const sendsWhileQueued = await session.eval("globalThis.__e2eRunSends?.sends ?? []", { target: "worker" });
        assert.equal(
          sendsWhileQueued.some((entry) => entry.type === "GA_RUN" && entry.jobId === queuedJobId),
          false,
          "the queued job was sent GA_RUN before a slot freed",
        );

        const terminals = await waitFor(
          "all four queued/concurrent results",
          async () => {
            const timeline = (await readHostTimeline(session)).slice(timelineStart);
            const out = [];
            for (const id of ids) {
              const terminal = timeline.find(
                (entry) =>
                  entry.dir === "out" &&
                  entry.frame?.id === id &&
                  (entry.frame.type === "result" || entry.frame.type === "error"),
              );
              if (!terminal) return false;
              out.push(terminal);
            }
            return out;
          },
          { timeoutMs: 35_000, intervalMs: 50 },
        );
        for (const terminal of terminals) {
          assert.equal(terminal.frame.type, "result", JSON.stringify(terminal.frame));
          assert.equal(terminal.frame.result?.state, "complete", JSON.stringify(terminal.frame.result));
          assert.match(terminal.frame.result?.answer ?? "", new RegExp(prompts[terminal.frame.id]));
        }
        const jobIdByHost = Object.fromEntries(
          terminals.map((terminal) => [terminal.frame.id, terminal.frame.result?.job_id]),
        );
        assert.equal(jobIdByHost["queue-d"], queuedJobId, "queue order changed unexpectedly");
        assert.deepEqual(new Set(activeJobIds), new Set(ids.slice(0, 3).map((id) => jobIdByHost[id])));
        const sendsAfter = await session.eval("globalThis.__e2eRunSends?.sends ?? []", { target: "worker" });
        const queuedSend = [...sendsAfter].reverse().find((entry) => entry.type === "GA_RUN" && entry.jobId === queuedJobId);
        assert.ok(queuedSend, "the queued job never reached GA_RUN");
        const events = (await readCollectedEvents(session)).slice(eventStart);
        const firstSlotResultAt = Math.min(
          ...activeJobIds.map((jobId) => {
            const event = events.find((entry) => entry.jobId === jobId && entry.event?.kind === "result");
            assert.ok(event, `missing active result event for ${jobId}`);
            return event.at;
          }),
        );
        assert.ok(
          queuedSend.at >= firstSlotResultAt,
          `queued job sent at ${queuedSend.at} before a slot's result at ${firstSlotResultAt}`,
        );
        metrics.concurrency.queue = {
          activeJobs: activeJobIds.length,
          queuedJobId,
          queuedSendAt: queuedSend.at,
          firstSlotResultAt,
          waitMs: queuedSend.at - firstSlotResultAt,
        };
        await waitFor(
          "the worker to become idle after the queue test",
          async () => {
            const response = await sendExtensionCommand(session, { type: "GET_STATE" });
            return response?.diagnostics?.runningJobs === 0 && response?.diagnostics?.queuedJobs === 0;
          },
          { timeoutMs: 10_000, intervalMs: 100 },
        );
      });

      await t.test("background jobs: long-job lane keeps one long job active and lets a short job run alongside", async () => {
        assert.ok(concurrencyContext, "concurrency pool setup did not run");
        const { ownedPages } = concurrencyContext;
        mock.configure({
          scenario: "normal",
          framing: "both",
          chunkDelayMs: 10,
          chunkSize: 24,
          text: null,
          promptRules: { "slow:": { chunkDelayMs: 140, chunkSize: 20 } },
        });
        for (const owned of ownedPages.values()) await owned.evaluate("window.__mock.reset()");
        const timelineStart = (await readHostTimeline(session)).length;
        const eventStart = (await readCollectedEvents(session)).length;
        await sendHostFrames(session, [
          {
            v: 1,
            type: "request",
            id: "long-a",
            method: "gemini.ask",
            params: { prompt: "slow: long first", surface: "chat", tools: ["Deep research"] },
            deadlineMs: 60_000,
          },
          {
            v: 1,
            type: "request",
            id: "long-b",
            method: "gemini.ask",
            params: { prompt: "slow: long second", surface: "chat", tools: ["Deep research"] },
            deadlineMs: 60_000,
          },
        ]);
        const oneLong = await waitFor(
          "one long job active and the second queued",
          async () => {
            const response = await sendExtensionCommand(session, { type: "GET_STATE" });
            const active = response?.state?.activeJobs ?? [];
            return active.length === 1 && active[0].lane === "long" && response?.state?.counts?.queued === 1
              ? response
              : false;
          },
          { timeoutMs: 15_000, intervalMs: 50 },
        );
        const firstLongJobId = oneLong.state.activeJobs[0].id;
        const secondLongJobId = oneLong.state.queue[0]?.id;
        assert.ok(secondLongJobId, JSON.stringify(oneLong.state.queue));

        await sendHostFrame(session, {
          v: 1,
          type: "request",
          id: "short-side",
          method: "gemini.ask",
          params: { prompt: "short side prompt", surface: "chat" },
          deadlineMs: 60_000,
        });
        const withShort = await waitFor(
          "a short job active alongside the long job",
          async () => {
            const response = await sendExtensionCommand(session, { type: "GET_STATE" });
            const active = response?.state?.activeJobs ?? [];
            const lanes = active.map((job) => job.lane).sort();
            return active.length === 2 && lanes.join(",") === "long,short" && response?.state?.counts?.queued === 1
              ? response
              : false;
          },
          { timeoutMs: 10_000, intervalMs: 50 },
        );
        assert.ok(withShort.state.activeJobs.some((job) => job.lane === "long"));
        assert.ok(withShort.state.activeJobs.some((job) => job.lane === "short"));
        assert.equal(
          withShort.state.queue[0]?.id,
          secondLongJobId,
          "the second long job must stay queued behind the long-job lane limit",
        );

        const shortTerminal = await waitFor(
          "the short job result while the long job is still running",
          async () =>
            (await readHostTimeline(session))
              .slice(timelineStart)
              .find(
                (entry) =>
                  entry.dir === "out" &&
                  entry.frame?.id === "short-side" &&
                  (entry.frame.type === "result" || entry.frame.type === "error"),
              ) ?? false,
          { timeoutMs: 20_000, intervalMs: 50 },
        );
        assert.equal(shortTerminal.frame.type, "result", JSON.stringify(shortTerminal.frame));
        assert.equal(shortTerminal.frame.result?.state, "complete", JSON.stringify(shortTerminal.frame.result));
        const afterShortState = await sendExtensionCommand(session, { type: "GET_STATE" });
        assert.ok(
          afterShortState?.state?.queue?.some((job) => job.id === secondLongJobId),
          "the second long job left the queue while the first long job was still running",
        );

        const longATerminal = await waitFor(
          "the first long job result",
          async () =>
            (await readHostTimeline(session))
              .slice(timelineStart)
              .find(
                (entry) =>
                  entry.dir === "out" &&
                  entry.frame?.id === "long-a" &&
                  (entry.frame.type === "result" || entry.frame.type === "error"),
              ) ?? false,
          { timeoutMs: 30_000, intervalMs: 100 },
        );
        assert.equal(longATerminal.frame.type, "result", JSON.stringify(longATerminal.frame));
        assert.equal(longATerminal.frame.result?.state, "complete", JSON.stringify(longATerminal.frame.result));
        assert.ok(
          longATerminal.at > shortTerminal.at,
          `short job (${shortTerminal.at}) did not finish while long job (${longATerminal.at}) was running`,
        );
        const longBTerminal = await waitFor(
          "the second long job result",
          async () =>
            (await readHostTimeline(session))
              .slice(timelineStart)
              .find(
                (entry) =>
                  entry.dir === "out" &&
                  entry.frame?.id === "long-b" &&
                  (entry.frame.type === "result" || entry.frame.type === "error"),
              ) ?? false,
          { timeoutMs: 30_000, intervalMs: 100 },
        );
        assert.equal(longBTerminal.frame.type, "result", JSON.stringify(longBTerminal.frame));
        assert.equal(longBTerminal.frame.result?.state, "complete", JSON.stringify(longBTerminal.frame.result));

        const longAJobId = longATerminal.frame.result?.job_id;
        const longBJobId = longBTerminal.frame.result?.job_id;
        assert.equal(longAJobId, firstLongJobId);
        assert.equal(longBJobId, secondLongJobId);
        const sendsAfter = await session.eval("globalThis.__e2eRunSends?.sends ?? []", { target: "worker" });
        const longBSend = [...sendsAfter].reverse().find((entry) => entry.type === "GA_RUN" && entry.jobId === longBJobId);
        assert.ok(longBSend, "the second long job never reached GA_RUN");
        const longAEvent = (await readCollectedEvents(session))
          .slice(eventStart)
          .find((entry) => entry.jobId === longAJobId && entry.event?.kind === "result");
        assert.ok(longAEvent, "missing first long job result event");
        assert.ok(
          longBSend.at >= longAEvent.at,
          `second long job started at ${longBSend.at} before the first finished at ${longAEvent.at}`,
        );
        metrics.concurrency.longLane = {
          shortResultAt: shortTerminal.at,
          firstLongResultAt: longATerminal.at,
          secondLongSendAt: longBSend.at,
          firstLongJobId: longAJobId,
          secondLongJobId: longBJobId,
        };
        await waitFor(
          "the worker to become idle after the long-job lane test",
          async () => {
            const response = await sendExtensionCommand(session, { type: "GET_STATE" });
            return response?.diagnostics?.runningJobs === 0 && response?.diagnostics?.queuedJobs === 0;
          },
          { timeoutMs: 10_000, intervalMs: 100 },
        );
        console.log("# L3B_METRICS " + JSON.stringify(metrics));
      });
    } finally {
      if (session) await session.terminate();
      await mock.close();
    }
  },
);
