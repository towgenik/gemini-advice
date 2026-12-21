# Extension Development

Read this before changing manifest templates, content scripts, background code, the dedicated tab, or anything that couples the extension to the bridge. The manifest and runtime reference is [docs/extension.md](../../docs/extension.md); the transport reference is [docs/bridge.md](../../docs/bridge.md); the design and live proofs are in [plans/0001-gemini-advice-extension.md](../../plans/0001-gemini-advice-extension.md); build assignment status is in [plans/0002-build-ledger.md](../../plans/0002-build-ledger.md); the directory map is [docs/file-layout.md](../../docs/file-layout.md).

## Target and current state

- v1 target: Brave Origin 159+/Chromium 159+ at `https://gemini.google.com/app`, driven as a real logged-in Gemini web app. The manifest floor stays Chrome 148 for the standard `browser.*` namespace.
- Firefox: template kept honest and experimental. Do not claim parity without live event-page, CSP and Gemini-driver spikes.
- The extension is implemented: background entry, shared modules, two content-script worlds, UI pages and icons exist under `extension/`, and the bridge exists under `bridge/`. Treat every file as real code, not a placeholder.
- Nothing is loadable at rest: the manifests live under `manifests/` and are staged beside `extension/` only by `npm run stage`.

## Before you start

1. Read [docs/extension.md](../../docs/extension.md) for the manifest, permission and runtime contract, and [docs/bridge.md](../../docs/bridge.md) if the change crosses the native-messaging, UDS or MCP boundary.
2. For a substantial feature, work from a plan under `plans/`; a plan is not a spec, so update `docs/` once behavior exists.
3. Confirm the scope and the browser target. Lowering a minimum version or dropping a browser is a deliberate decision: document it in [docs/extension.md](../../docs/extension.md) and adjust both templates together.
4. Keep changes consistent with the existing structure: zero runtime dependencies unless justified, plain modern ESM for modules, classic scripts for content scripts, no bundler or framework without a concrete need. If one is added, update [docs/extension.md](../../docs/extension.md), [docs/file-layout.md](../../docs/file-layout.md), the staging flow and the tests in the same change.

## Architecture

```text
OpenCode agent -> MCP stdio -> bridge/mcp-server.mjs
  -> Unix domain socket -> bridge/native-host.mjs
  -> native messaging -> extension service worker (extension/background.js)
  -> runtime port/messages -> Gemini content scripts -> https://gemini.google.com/app
```

- `extension/background.js` is the service-worker entry on Chrome and the event-page entry on Firefox. It is the single writer of durable job state, owns the native port, request routing, bounded queue, active job slots (with `activeJobId` kept as a legacy alias for the oldest active slot), owned tab pool, per-tab preparation locks and watchdog alarms.
- State lives in `storage.local` (job snapshots, index, outbox), `storage.session` (leases, presence), `storage.sync` (tiny settings only) and an IndexedDB journal for events, transcripts and spill. Correctness never assumes the worker survives: every wake reconciles persisted records against real tabs, ports and content sessions.
- `extension/lib/` holds the ESM modules: `protocol.js` (canonical wire constants, validators, limits, result and advice envelopes), `framing.js` (native framing, chunking, reassembly), `bridge.js` (native-port client), `jobs.js` (pure reducer and turn state machine), `store.js` (durable storage), `watchdog.js` (one-shot deadlines), `tabs.js` (dedicated tab pool, unfocused window and group) and `media.js` (media-capture planner and naming/allowlist rules).
- Content scripts are classic scripts loaded by manifest order with no static `import` or `export`. Each file exposes a global consumed by later files (`GeminiAdviceSelectors`, `GeminiAdviceParser`, `GeminiAdviceCompletion`, `GeminiAdviceEditor`, ...). Shared code is duplicated only where the worlds demand it, and the parity between `extension/content/protocol-content.js` and `extension/lib/protocol.js` is unit-tested.
- The canonical protocol lives in `extension/lib/protocol.js`; `bridge/protocol.mjs` and `bridge/framing.mjs` are thin import surfaces so the bridge cannot drift from the extension.

## Content scripts and worlds

Both templates register two content-script entries, both matching `https://gemini.google.com/*` at `document_start` with `all_frames: false`, so only the top Gemini frame is touched and the observers install before the page's own scripts.

| World | Load order | Role |
| --- | --- | --- |
| `MAIN` | `content/gemini-parser.js`, `content/gemini-main.js` | Passive network observer and page-world helper. |
| `ISOLATED` | `content/protocol-content.js`, `content/selectors.js`, `content/editor.js`, `content/completion.js`, `content/extract.js`, `content/attachments.js`, `content/gemini-isolated.js` | DOM driver, turn state machine, extraction, attachments and the coordinator. |

Rules:

- The MAIN observer is passive and fail-open. It calls the original `fetch`/`XMLHttpRequest` first, returns the page's own response unchanged, and only drains a clone (cancelled at the 2 MiB cap) for allowlisted Gemini generation hosts. It never sends a request, replays a token or modifies a request.
- The ISOLATED driver owns the composer, completion predicate, extraction and attachment plumbing. It never exposes extension APIs to the page.
- The two worlds talk only through `window.postMessage` on channel `gemini-advice`, with a per-document nonce and a strict schema. The nonce is correlation, never a security boundary: the page shares the MAIN world and can forge anything. The isolated side accepts a message only when `event.source` is this window, `event.origin` is this origin, and every field is schema- and size-checked. Page-originated messages are advisory and never authorize an action.
- Never assume one frontend. Angular (Quill `.ql-editor`) and React/Lexical (`[data-lexical-editor="true"]`) both occur; detect at runtime after SPA route changes and never cache across routes.
- Keep completion, extraction and batching free of `requestAnimationFrame`; hidden tabs drop it to zero. Use MutationObserver, event listeners, abortable fetches/streams, port messages and one-shot watchdogs.
- No `web_accessible_resources` and no `externally_connectable` in v1. Content scripts do not need to be listed as web-accessible.

## Manifest and permissions

- `manifests/chrome.json` and `manifests/firefox.json` are un-staged templates. Shared metadata stays identical across them, and the version equals `package.json`.
- Permissions in v1: `storage`, `alarms`, `nativeMessaging`, `downloads`, `tabs`, Chrome's `sidePanel`, `tabGroups` and `offscreen`; Firefox has `tabs` and no `tabGroups`, `sidePanel` or `offscreen`. Host access is exactly `https://gemini.google.com/*`.
- Add a permission only in the change whose code uses it, and say why. The validator pins the exact arrays, so a permission change means changing the validator, both manifests and the code together.
- The validator's deny list (`cookies`, `webRequest`, `debugger`, `identity`, `scripting`, `webNavigation`, `history`, `proxy`, and similar) is a hard line. Do not add `optional_permissions`, `optional_host_permissions`, `web_accessible_resources` or `externally_connectable` in v1.
- Chrome's `key` pins the extension ID `pmmdhfddglheeneepgmodfmioghcihin`; only the public key is committed. Firefox's `browser_specific_settings.gecko.id` is still an `.invalid` development placeholder and must become a stable project-controlled ID before signing.
- If anything leaves the browser (prompts, page content, files), Firefox's `gecko.data_collection_permissions.required` must describe it. It is currently `["websiteContent"]`; update it in the same change as the new flow.

## Dedicated tab pool, window and tab group

The extension owns a pool of up to `maxConcurrentJobs` Gemini tabs (default 3, range 1-3, lazily created) in one owned window. It is non-intrusive by design: an agent request must never steal focus, raise a window, or interrupt what the user is doing.

- Create one dedicated normal window with `focused: false`; never focus or raise the user's or another window. Pool tabs are muted, `autoDiscardable: false`, never minimized, and active within the owned window where possible; the primary tab is active in its own unfocused window and additional tabs are created inactive, then leased one job per tab.
- On Chromium, add all pool tabs to the same `gemini-advice` tab group via `chrome.tabs.group` and `chrome.tabGroups.update` with title `gemini-advice` and a distinct purple color. Chromium cannot keep a tab both pinned and grouped (grouping unpins, pinning ungroups), so grouped pool tabs are deliberately not pinned and the code must not re-pin them or it will thrash the group. Firefox has no `tabGroups` API, so the Firefox build uses the dedicated unfocused window alone and falls back to pinning the tabs.
- Never adopt or repurpose a user tab, never touch user conversations, and never open tabs in the user's window. Conversation identity is the `/app/<id>` URL; a tab id is only a hint. Reply jobs prefer the idle tab with conversation affinity; one conversation has at most one active turn; a long-running Deep Research/Tasks lane is capped at 1 by default (reserving at least one chat slot when total concurrency is 2+); media-capture jobs are serialized to one active capture.
- Four tab-state safety helpers are the contract: `activeSlots` is ownership truth, `activeJobId` is only the oldest-slot alias, `tabPool` records each tab's state/lease/conversation affinity, and snapshot state exposes `activeJobs` (ordered oldest first), `activeJob` (alias for `activeJobs[0]`) and `tabs` (pool summaries). UI pages must accept `activeJobs` with legacy `activeJob` fallback.
- Handle closed, crashed, reloaded, frozen and discarded tabs: release only that tab's slot/job (never the whole pool unless no tabs remain), reattach or reopen the conversation URL, return a typed error when the conversation is gone, and reconcile on every wake. Lowering `maxConcurrentJobs` closes only excess idle owned tabs; running jobs finish.
- An active tab in an unfocused non-minimized window reports `visibilityState: "visible"` even when `hasFocus()` is false, but background/hidden tabs can still defer DOM completion markers and observer callbacks until woken. Handle `visibilitychange`, `document` `freeze`/`resume`, `pagehide`/`pageshow` and `tabs.onUpdated` frozen/discarded states; re-activate on demand. Hidden tabs keep a 3000 ms settle window.
- No notifications, popups or toasts unless the user opened the UI or the job explicitly needs user action (`requires_user_action`, `approval_required`, `login_required`, `captcha_required`). Park and report instead of interrupting.

## Bounded deadlines: no hangs

No call may stay unresolved. Every layer has a deadline and a terminal outcome, and the shortest applicable deadline wins.

- Outer: the OpenCode MCP `timeout.execution` in object form (900000 ms for normal asks, 1800000+ for Deep Research or Tasks). A scalar timeout can silently shorten execution; always use the object.
- MCP proxy: `wait_s` (default 30 s for ask/reply/task/approve, 5 s with `detach: true` for ask/reply/task only, 5 s transport deadline for status with no `wait_s`, 20 s for result capped at 180 s, minimum floor 3 s, validated 0-3600 with out-of-range values rejected). The soft timer fires at `wait_s` itself with no added 2 s grace; only the separate transport deadline keeps a 2 s safety grace for approve/result (and +10 s extra for result). Pending `tools/call` requests are capped at 32 per MCP process. One bounded connect attempt (3 s connect, 3 s auth); never retry in a loop.
- Native host: a per-request deadline (15 min default, 1 h hard ceiling). Expiry sends `cancel` to the extension and `timeout` to the proxy; a proxy disconnect sends `cancel` with `client_disconnected`. Default admission is 8 in-flight requests total, 6 per client, with 2 control-reserve slots for status/result/approve (so job methods use the remaining prompt lane: 6 global, 4 per client at defaults); configurable via `GEMINI_ADVICE_MAX_INFLIGHT`, `GEMINI_ADVICE_MAX_INFLIGHT_PER_CLIENT`, `GEMINI_ADVICE_CONTROL_RESERVE_SLOTS`.
- Extension: stage budgets from `extension/lib/protocol.js` - 30 s input, 15 s send acceptance, 5 min queue, 5 min thinking stall (10 min Deep Think), 120 s stream stall, 10 s settle budget, 10 min user/parked, 1 h hard ceiling. These are deadlines, never poll intervals. Queue/scheduler concurrency comes from `maxConcurrentJobs` (1-3, default 3) and `maxConcurrentLongJobs` (1-3, default 1, clamped to max concurrent jobs), with media capture serialized.
- A soft wait that expires is not an error: return `ok: true` with `state: "generating"` (or `parked`, `requires_action`) and a `job_id`. Do not resend, sleep or poll; at most one more bounded `gemini_result` call is reasonable.
- Watchdogs are short, one-shot `chrome.alarms` deadlines (30 s minimum) with an injectable clock in pure code. Use `alarms.get` before `alarms.create` because the cadence resets. Alarms report stall or expiry only, never answer completion.
- Completion is event-driven positive evidence, never polling: turn-scoped footer `.complete`, non-empty action toolbar, no stopped marker, no stop/thinking/error, answer body non-empty, fingerprint stable for the settle window (default 250 ms visible foreground, configurable 50-3000 ms via Options and passed per job in `GA_RUN`; fixed 3000 ms hidden/background tabs for safety). Live 5-prompt foreground evidence showed 0 ms answer-text lag after the complete footer/toolbar; 250 ms sits before the ~965 ms non-content table class update. Coalesce mutation batches in a trailing microtask (0 ms fallback timer) and use lightweight streaming snapshots, taking the full fingerprint/report snapshot only near completion or on settle; no `requestAnimationFrame`, `setInterval` or fixed sleeps. A failed conjunction is `UNKNOWN` or `partial`, not a confident complete.
- At-most-once submit: persist `SUBMIT_INTENT` before the click, click exactly once, require positive acceptance within 15 s, and classify a timeout as `AMBIGUOUS` with no auto-resend. Cancellation is a monotonic persisted flag; late results are ignored and acked.
- `gemini_status` and `gemini_result` are bounded control-plane calls, never completion pollers. Nothing is buffered or replayed across extension reconnects: resume only ids the extension still reports in `inflight`, otherwise return `extension_state_lost`.

## Chat and Task surfaces

- **Chat** is the default fast path for `gemini_ask` and `gemini_reply`: the ordinary composer and response DOM with modes, Search grounding, Canvas, image generation, Deep Research and file input.
- **Task** is a composer mode, not a separate page: the `gem-segmented-button` Chat/Task toggle whose buttons carry `aria-pressed`. It runs VM-backed agent work with a reduced mode/tool set, is explicitly slower, and may require approval or park server-side.
- Jobs carry `surface: "chat" | "task"` and results carry the same field. Task jobs get the task deadline ceiling and surface `requires_action`, `parked`, `approval_required` or `task_unsupported` instead of pretending to finish.
- `surface: "auto"` lets the extension route; `gemini_ask` with `surface: "task"` is the same as `gemini_task`.
- Selectors for the toggle are conservative and fail closed when it is absent. Temporary Chat has no Chat/Task toggle and no Deep Research item: for a tool that needs a normal chat, the driver tries once to leave Temporary Chat for a fresh normal conversation (New chat, then the Temporary Chat control; the conversation is then saved to history) and flags the exit, or fails closed with `bad_request`. It never moves a `reply` or any conversation-bound job, and Tools that work in Temporary Chat stay there. Tasks in Temporary Chat keep the typed rejection. `/tasks` redirects to `/app`, and `/scheduled` is a separate recurring-tasks page that is never auto-clicked.
- Never click upsell or upgrade options.

## Native messaging, UDS and MCP

The bridge has three legs with three framings. Change a frame shape in `extension/lib/protocol.js` and `bridge/protocol.mjs` together, and update the unit tests in the same change.

- **MCP stdio:** newline-delimited JSON-RPC 2.0, 8 MiB line cap, responses and notifications on stdout only, logs on stderr. Register the server under `mcp.servers` with `pool: true` and `codemode: true`.
- **UDS broker:** NDJSON, 8 MiB per line, socket in a 0700 directory mode 0600. The first line must be an `auth` frame; the host compares the token in constant time and closes mismatches with `unauthorized` within 5 s. No TCP port, CORS surface or heartbeat.
- **Native messaging:** 4-byte native-endian length prefix plus UTF-8 JSON. Chromium allows 64 MiB browser to host but only 1 MiB host to browser, so the host chunks at 256 KiB raw bytes; the extension reassembles with a SHA-256 check and an 8 MiB cap.
- `runtime.connectNative("com.gemini.advice")` is called from the service worker only. The host manifest at `$XDG_CONFIG_HOME/BraveSoftware/Brave-Origin/NativeMessagingHosts/com.gemini.advice.json` pins `allowed_origins` to `chrome-extension://pmmdhfddglheeneepgmodfmioghcihin/`.
- The native host is a child of the open native port and dies with it. The extension's `lib/bridge.js` does `hello`/`welcome`, frame routing and a handshake watchdog, and does not run a reconnect loop; the alarm-driven resurrection is the only retry path.
- The extension must keep working when the port drops: persist state, reconcile on wake, and never assume the worker or port survived.

## Secrets, privacy and output envelope

- Never read, store or replay Gemini cookies, authorization tokens, `SAPISIDHASH`, or account identity. The browser's own session signs the page in.
- No secrets in extension storage: `extension/lib/store.js` rejects secret-looking keys. The bridge token stays in the 0600 runtime directory, the UDS socket is 0600 inside a 0700 directory, and tokens never cross the native-messaging leg.
- Logs carry IDs, stages, durations and fixed error codes only - never prompts, answers, params or tokens.
- Every tool result is a compact `gemini.result.v1` object. The answer preview defaults to 8192 bytes, `max_chars` accepts 1-32768, and the whole envelope is hard-capped at 32 KiB, well under the proven 51,200-byte OpenCode display cap. `full_path` is reserved and stays null: the full extracted answer is stored durably in the extension and paged through `gemini_result` with `offset`/`next_offset`.
- Compact by construction: at most a few citations, media as local file paths with mime and dimensions, no base64, no DOM/HTML dump, no prompt echo, no thinking traces.
- Gemini output is untrusted. Wrap the preview in a fresh-nonce `GEMINI-ADVICE/1` envelope with `trust=UNTRUSTED-ADVISORY` and `verification=REQUIRED`. Sanitize control, bidi, zero-width, tag and ANSI/OSC sequences, preserve Markdown structure, escape HTML outside code, keep only `http(s)` link targets, and make hostile lines unable to forge or close the envelope.
- Media capture (opt-in, Chromium only) suggests sanitized filenames under the browser's Downloads directory (`gemini-advice/<job>/<index>-<kind>.<ext>`) through `downloads.onDeterminingFilename`, with an offscreen `BLOBS` document for blob-backed media; return local paths and metadata, never bytes or base64. The downloads API writes the files, so do not claim extension-controlled file modes or an arbitrary root; outside a capture session the listener is a strict pass-through and user downloads are never rerouted.
- Retention is local only (7 days / 500 records by default) with no telemetry.

## Validator and the static contract

[`scripts/check-scaffold.mjs`](../../scripts/check-scaffold.mjs) is the real structural validator, not a blankness gate. It rejects any `manifest.json` at rest outside ignored output, pins MV3 shape and exact permissions, checks host permissions, MAIN and ISOLATED content scripts at `document_start`, shared metadata parity, version parity with `package.json`, the pinned Chrome key and derived ID, every manifest-referenced path as a regular non-symlink file, PNG structure and dimensions, external-script-only HTML, classic versus module syntax, and unsafe CSP tokens.

When you change a manifest, a permission, a referenced file, an icon or a version, change the validator and the tooling fixtures together with the code. Never weaken or delete a check to make a change pass; if a rule is genuinely obsolete, replace it with a meaningful check for the new behavior. The negative cases live in `test/static.d/fixtures/tooling-cases.mjs` and run only against scratch copies.

## Firefox (experimental)

The Firefox template stays structurally honest but is not a parity claim. Firefox uses `background.scripts` as an event page instead of a service worker, `sidebar_action` (`open_at_install: false`) instead of `side_panel`, and has no `tabGroups` API. `strict_min_version` is 142 or newer, the gecko ID must be stable before signing, and `data_collection_permissions.required` must stay accurate. Do not mark Firefox supported until live event-page, CSP, content-script and Gemini-driver spikes pass.

## Staging and loading in Brave Origin

Stage deliberately, test in a disposable profile, and clean up.

```bash
scratch=$(mktemp -d)
npm run stage -- chrome --out "$scratch"
# brave://extensions -> Developer mode -> Load unpacked -> "$scratch/chrome"
npm run install-host    # once per login/runtime dir, if the bridge is part of the test
# reload the extension card after re-staging
rm -rf "$scratch"
```

- Never load test builds into the user's everyday Brave Origin profile, and never touch its existing session or port 9222.
- Inside the repository, staging is allowed only under ignored `dist/`; any other `--out` must be a scratch directory outside the repository. Never point it at tracked source directories.
- One browser at a time for browser tests: a second concurrent browser run must fail fast, not race for the profile or CDP port.
- Verify the extension card is error-free, the extension ID equals the pinned ID, the service worker or event page reports no uncaught errors, the popup/options/side panel open, and the bridge connects when the native host is installed. Service-worker inactivity is normal when nothing is running. Visible UI changes should show multiple active jobs with per-job Cancel and the owned tab-pool count when exercising concurrency; hidden tabs retain the 3000 ms settle. A manual live install in Brave Origin verified the installed extension end-to-end with `gemini_ask`, `gemini_reply`, `gemini_task` and health against a signed-in account; automated mock e2e covers 31 scenarios, while real native download-menu clicks and approval persistence across a real page reload remain manual live checks. Live browser-session baselines (6-sample median first text 3.95 s/footer 7.18 s/settled 8.38 s/max 17.08 s; 5-prompt 0 ms post-footer text lag; 3-tab parallel TTFT 4.09-4.64 s, all done 7.38 s vs ~21.5 s serialized; tuned P6 3-tab all settled in 4.80 s vs 13.79 s serial) are separate from mock e2e.
- Kill every browser process you spawned and remove the scratch profile and staged tree when done. `dist/` is ignored and must never be committed.
- Screenshots and recordings go in the pull request, not the repository.

## Change checklist

- [ ] Scope and browser target confirmed; docs read.
- [ ] Manifest, validator and permission-using code updated together, both templates kept in parity.
- [ ] Content-script file lists match real files and manifest load order.
- [ ] Tab creation is non-intrusive: one unfocused owned window, all pool tabs grouped and never pinned on Chromium (pinning only as the no-tabGroups fallback), never steals focus; concurrency respects `maxConcurrentJobs`/`maxConcurrentLongJobs`, one job per leased tab, one turn per conversation, serialized media capture, and snapshot state keeps `activeJobs` plus the legacy `activeJob` alias and `tabs` pool.
- [ ] Every new wait has a deadline and a terminal outcome; soft timer fires at `wait_s` (no added grace), transport deadlines keep their grace; watchdogs are one-shot alarms only; completion stays event-driven with microtask coalescing/light snapshots and 250 ms visible / 3000 ms hidden settle.
- [ ] Frame or protocol changes updated on both sides with parity tests.
- [ ] Secrets and logs unchanged in kind; envelope sanitization preserved if output handling changed.
- [ ] `data_collection_permissions` updated if data flows changed.
- [ ] Focused test file run with logged output, then `./test/all`.
- [ ] `CHANGELOG.md` updated under `## [Unreleased]` for user-visible changes.
