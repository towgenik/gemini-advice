# Extension e2e harness

[`harness.mjs`](harness.mjs) is the zero-dependency Node ESM harness for browser-level extension tests, the future `test/extension` suite described in [docs/testing.md](../../docs/testing.md). It stages the extension with [scripts/stage.mjs](../../scripts/stage.mjs), launches a disposable headless Brave/Chromium, speaks CDP over the Node global WebSocket, and removes every process, profile and scratch directory it creates. It is not registered in `./test/all` yet: this change adds the harness, not a browser test runner.

## Requirements

- Node >= 22 for the global `WebSocket`. The repository `engines` field allows 20, but this harness checks for WebSocket and fails with `unsupported_node` instead of guessing.
- A Chromium-family browser >= 148: Brave Origin, Brave, Chromium or Chrome. Firefox is not supported because it has no CDP endpoint.
- Linux. Process-group cleanup and the scratch layout assume POSIX.

## Commands

```bash
node --check test/extension.d/harness.mjs
node test/extension.d/harness.mjs --self-check
node test/extension.d/harness.mjs --mock
node test/extension.d/harness.mjs --mock --browser /opt/brave-origin-bin/brave
node test/extension.d/harness.mjs --mock --keep-scratch --timeout 180000
```

- `--self-check` runs pure checks only: extension id derivation, `DevToolsActivePort` parsing, port 9222 refusal, argv isolation, scratch path guards, browser environment isolation, service-worker target matching, CDP command/event correlation over an in-process socket, and mock markup markers. It never launches a browser.
- `--mock` runs `runMockE2E`: the real staged extension in a disposable browser against the mock Gemini page.
- `--browser <path>` overrides browser discovery; `--keep-scratch` keeps the scratch directory for debugging (the browser is still killed); `--timeout <ms>` bounds the whole mock run.

Status: the harness in this change was syntax-checked with `node --check` and exercised with `--self-check`. The browser path (`--mock`) has not been executed yet because the extension runtime is still landing. Do not report browser e2e as passing until `--mock` has actually run.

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

## What `runMockE2E` checks

The extension and the browser are real; only the Gemini page is mocked.

- Pass: the service worker target exists; the CDP port is ephemeral and not 9222; the staged manifest is MV3; content scripts declare MAIN and ISOLATED worlds and match only `https://gemini.google.com/*`; the mock document loads at the real Gemini origin through CDP Fetch interception; the extension's ISOLATED-world execution context exists, attributed by world name or extension id.
- Skip: MAIN-world attribution until `gemini-main.js` exposes an observable marker (add `pageProbes` to check it), and the runtime message round-trip unless `messageProbe` is configured.
- A missing browser or a Node without WebSocket is a skip, never a pass; an all-skip report has `ok: false`.

`MOCK_GEMINI_HTML` is deliberately Gemini-shaped but small: `rich-textarea`/`.ql-editor`, `user-query`, `model-response` and `.response-footer.complete`. `startMockServer` serves it on loopback, and `runMockE2E` proxies it into the intercepted Gemini origin so content scripts actually match. Extend a run with `pageProbes: [{ name, expression, expected }]` and `messageProbe: { message, tabUrlPrefix }`.

## Limits

- Headless by default; headful runs need a real X/Wayland session and are only for debugging.
- One browser per machine because of the lock; no parallel browser fleet.
- Firefox cannot be driven by this harness.
- The service worker normally starts when the extension loads. If it does not, `waitForServiceWorker` best-effort opens `popup.html` and sends a wake message after `nudgeAfterMs`; that nudge only works once the extension registers a message listener.
- The mock page is not Gemini. It proves wiring, isolation and content-script injection; it cannot prove selectors, the completion predicate, streaming, login or Deep Research behavior. Those need richer fixtures or the gated live tests from [plans/0001-gemini-advice-extension.md](../../plans/0001-gemini-advice-extension.md).
