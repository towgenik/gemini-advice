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
import test from "node:test";

import {
  findBrowser,
  launchBrowser,
  resolveRepoRoot,
  waitFor,
} from "./harness.mjs";
import { startMockGeminiServer } from "./mock-gemini.mjs";

const GEMINI_URL = "https://gemini.google.com/app";
const PROMPT = "What is 2 + 2? Answer briefly.";
const TERMINAL_TIMEOUT_MS = 60_000;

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
      page.on("Fetch.requestPaused", (params) => {
        void (async () => {
          const replacement = await forwardToMock(params.request, mock, requests);
          await page.send("Fetch.fulfillRequest", {
            requestId: params.requestId,
            responseCode: replacement.status,
            responseHeaders: Object.entries(replacement.headers).map(([name, value]) => ({ name, value: String(value) })),
            body: Buffer.from(String(replacement.body), "utf8").toString("base64"),
          });
        })().catch(() => {});
      });
      await page.send("Fetch.enable", {
        patterns: [{ urlPattern: "https://gemini.google.com/*", requestStage: "Request" }],
      });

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
    } finally {
      if (session) await session.terminate();
      await mock.close();
    }
  },
);
