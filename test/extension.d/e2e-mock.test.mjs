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
      chrome.runtime.onMessage.addListener((message, sender) => {
        if (!message || message.type !== "GA_EVENT") return;
        globalThis.${E2E_EVENTS_KEY}.events.push({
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
      globalThis.__softProbe = {sent: [], port: null, listeners: null};
      globalThis.__softSend = (frame) => {
        for (const listener of globalThis.__softProbe.listeners.message.slice()) listener(frame);
      };
      chrome.runtime.connectNative = function (hostName) {
        const listeners = {message: [], disconnect: []};
        const port = {
          name: hostName,
          postMessage(message) { globalThis.__softProbe.sent.push(message); },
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

const readHostFrames = (session) => session.eval("globalThis.__softProbe.sent", { target: "worker" });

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
    } finally {
      if (session) await session.terminate();
      await mock.close();
    }
  },
);
