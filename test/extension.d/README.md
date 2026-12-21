# Extension e2e harness

[`harness.mjs`](harness.mjs) is the zero-dependency Node ESM harness for browser-level extension tests, alongside the gated suite [`e2e-mock.test.mjs`](e2e-mock.test.mjs) and the richer Gemini-shaped fixture [`mock-gemini.mjs`](mock-gemini.mjs). It stages the extension with [scripts/stage.mjs](../../scripts/stage.mjs), launches a disposable headless Brave/Chromium, speaks CDP over the Node global WebSocket, and removes every process, profile and scratch directory it creates. It is deliberately not registered in `./test/all`; run it explicitly.

## Requirements

- Node >= 22 for the global `WebSocket`. The repository's runtime `engines` field allows Node 20, but this harness checks for WebSocket and fails with `unsupported_node` instead of guessing.
- A Chromium-family browser >= 148: Brave Origin, Brave, Chromium or Chrome. Firefox is not supported because it has no CDP endpoint.
- Linux. Process-group cleanup and the scratch layout assume POSIX.

## Commands

```bash
node --check test/extension.d/harness.mjs
node test/extension.d/harness.mjs --self-check
node test/extension.d/harness.mjs --mock
GEMINI_ADVICE_E2E=1 node --test test/extension.d/e2e-mock.test.mjs
npm run test:e2e:mock
node test/extension.d/harness.mjs --mock --browser /opt/brave-origin-bin/brave
node test/extension.d/harness.mjs --mock --keep-scratch --timeout 180000
```

- `--self-check` runs pure checks only: extension id derivation, `DevToolsActivePort` parsing, port 9222 refusal, argv isolation, scratch path guards, browser environment isolation, service-worker target matching, CDP command/event correlation over an in-process socket, and mock markup markers. It never launches a browser.
- `--mock` runs the harness-level `runMockE2E` smoke: the real staged extension in a disposable browser against the basic mock Gemini page, checking wiring and isolation.
- `GEMINI_ADVICE_E2E=1 node --test test/extension.d/e2e-mock.test.mjs` runs the full 31-scenario extension e2e against the richer mock Gemini page (streaming completion, soft-wait continuation, tools and Temporary Chat, approvals, media capture, settle overrides, concurrent pool/queue/long-lane scheduling). It is gated on purpose so `./test/all` stays browser-free. Set `GEMINI_ADVICE_E2E=1`; use `GEMINI_ADVICE_BROWSER=/path/to/browser` to override browser discovery. Expect roughly 75 seconds and one disposable headless browser; all scratch and browser processes are removed afterward.
- `--browser <path>` overrides browser discovery; `--keep-scratch` keeps the scratch directory for debugging (the browser is still killed); `--timeout <ms>` bounds the whole mock run.

Live `/app` smoke against a logged-in Gemini account is manual and separate (no built-in gate script and no CI) with a disposable logged-in profile; see [docs/testing.md](../../docs/testing.md#browser-verification).

## Safety and isolation

- Scratch root: `GEMINI_ADVICE_SCRATCH`, else `/tmp/opencode` when present, else `TMPDIR`, else `os.tmpdir()`. Each run gets one `mkdtemp` directory (mode 0700) containing `stage/`, `profile/`, `home/`, `tmp/`, `logs/` and `xdg/`.
- The browser environment points `HOME`, `TMPDIR`, `XDG_CONFIG_HOME`, `XDG_CACHE_HOME`, `XDG_DATA_HOME`, `XDG_STATE_HOME` and `XDG_RUNTIME_DIR` at that scratch directory. Headless runs also drop `DISPLAY`, `WAYLAND_DISPLAY`, `XAUTHORITY`, the D-Bus session address and desktop session markers.
- CDP is exposed with `--remote-debugging-port=0`; the real port is read from `DevToolsActivePort`. Port 9222 is refused while parsing and while building argv, and `extraArgs` may not override `--user-data-dir`, `--remote-debugging-port`, `--remote-debugging-pipe`, `--load-extension` or `--disable-extensions-except`.
- One browser at a time: an exclusive lock file in the scratch base with stale-pid reclaim. A second run fails fast with `busy` unless `lockWaitMs` is passed.
- Cleanup: the browser is spawned as a process-group leader, gets `SIGTERM` then `SIGKILL`, and the scratch directory is removed. `installCleanupTrap` covers `exit`, `SIGINT`, `SIGTERM` and `SIGHUP`. `keepScratch` (or `GEMINI_ADVICE_KEEP_SCRATCH=1`) keeps files for debugging but still kills the browser and releases the lock.

## Library API

```js
import { launchBrowser, withBrowser, runMockE2E } from "./harness.mjs";

const session = await launchBrowser();
try {
  await session.waitForServiceWorker();
  const page = await session.navigate("https://gemini.google.com/app");
  await page.eval("document.title");
  await session.sendMessage({ type: "ping" });
} finally {
  await session.terminate();
}
```

- `launchBrowser(options)` returns a session with `navigate`, `eval`, `sendMessage`, `findTab`, `waitForServiceWorker`, `newPage`, `terminate` and `cleanupSync`. Options include `browserPath`, `extensionDir` (skip staging when debugging), `headless`, `extraArgs`, `env`, `keepScratch`, `lockWaitMs`, `timeouts`, `minMajor` and `repoRoot`.
- `withBrowser(options, callback)` launches, runs the callback and always terminates the session.
- `navigate(url, options)` opens a tab (or reuses `options.page`), enables the Page and Runtime domains, and optionally intercepts requests with `requestInterceptor`. Interception matches `https://gemini.google.com/*` by default and is disabled after the navigation.
- `eval(expression, { target })` evaluates in the current page main world, or in the service worker with `target: "worker"`.
- `sendMessage(message, { tabId, tabUrlPrefix })` runs `chrome.runtime.sendMessage` in the service worker, or `chrome.tabs.sendMessage` when a tab is selected. It rejects when nothing listens.
- `runMockE2E(options)` returns a report `{ ok, checks, browser, extensionId, debugPort, scratchDir, durationMs }`. Failed checks are collected in the report instead of thrown, so one run reports everything; `ok` requires at least one pass and no failure.

## Limits

- Headless by default; headful runs need a real X/Wayland session and are only for debugging.
- One browser per machine because of the lock; no parallel browser fleet.
- Firefox cannot be driven by this harness.
- The mock page is not Gemini. The e2e suite proves wiring, isolation, selectors, completion, streaming, tools, approvals, media capture and concurrency against Gemini-shaped fixtures; it cannot prove live account behavior. Use the manual live smoke path in [docs/testing.md](../../docs/testing.md) for real `/app` verification, and keep it separate from CI.
