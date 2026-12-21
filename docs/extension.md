# Extension reference

`gemini-advice` is an MV3 browser extension that lets OpenCode agents consult the real Gemini web app at `https://gemini.google.com/app` through a local native-messaging bridge. It drives Gemini's own UI in an owned pool of dedicated tabs (default up to 3 in one unfocused window and group) and returns compact, structured answers; it never calls the Gemini API. This document is the extension and manifest reference. The bridge process, Unix domain socket and MCP server are documented in [`docs/bridge.md`](bridge.md); their source lives under [`bridge/`](../bridge/).

Read [`agents/skills/extension-development.md`](../agents/skills/extension-development.md) before changing manifests, content scripts or browser code. The architecture rationale and live-proof record are in [`plans/0001-gemini-advice-extension.md`](../plans/0001-gemini-advice-extension.md); build assignment status is in [`plans/0002-build-ledger.md`](../plans/0002-build-ledger.md).

## Targets

| Concern | Chrome / Chromium (Brave Origin) | Firefox (experimental) |
| --- | --- | --- |
| Template | [`manifests/chrome.json`](../manifests/chrome.json) | [`manifests/firefox.json`](../manifests/firefox.json) |
| Status | v1 target; live-tested on Brave Origin 159 | Template kept honest, not a parity claim |
| Minimum version | Chrome 148 (`minimum_chrome_version`) | Firefox 142 (`strict_min_version`) |
| Background | `background.service_worker`, ES module | `background.scripts`, ES module event page |
| Toolbar popup | `action.default_popup` | `action.default_popup` |
| Options | `options_ui`, full tab | `options_ui`, full tab |
| Side UI | `side_panel` plus the `sidePanel` permission | `sidebar_action`, `open_at_install: false`, no permission |
| Tab grouping | `tabs` plus `tabGroups` | `tabs` only; Firefox has no `tabGroups` API |
| Extension identity | `key` pins the Chromium extension ID | `browser_specific_settings.gecko.id` |
| Data declaration | no key | `gecko.data_collection_permissions.required: ["websiteContent"]` |
| Extension APIs | standard `browser.*` namespace | standard `browser.*` namespace |

The live product target is Brave Origin 159+/Chromium 159+ on Linux; the manifest floor is Chrome 148 because that is the oldest baseline on which the extension's pages and service worker use the standard `browser.*` namespace without a DevTools page. Chrome withholds `browser.*` from extensions that declare `devtools_page` until Chrome 152, so adding a DevTools page means raising `minimum_chrome_version` or adding an alias. Firefox uses an event page instead of a service worker because Firefox does not support `background.service_worker`; the same `background.js` module is loaded either way, and the side-panel HTML is shared even though the APIs behind it differ (`sidePanel` on Chrome, `sidebar_action` on Firefox). Firefox parity still needs live event-page, CSP and Gemini-driver spikes before it can be called supported.

## Identity and version

- The Chromium extension ID is `pmmdhfddglheeneepgmodfmioghcihin`. It is derived from the `key` in [`manifests/chrome.json`](../manifests/chrome.json) exactly as Chromium derives it: SHA-256 of the base64-decoded DER SubjectPublicKeyInfo, first 16 bytes, each nibble mapped to `a`-`p`. `node bridge/install.mjs print-id` prints the same value.
- `key` is the public key only. The matching private key is never committed, and the native host manifest accepts only `chrome-extension://pmmdhfddglheeneepgmodfmioghcihin/` as the caller origin, so a different unpacked build cannot impersonate the extension.
- Firefox requires `browser_specific_settings.gecko.id` for MV3 signing. The current `gemini-advice@example.invalid` is a development placeholder and must be replaced with a stable ID the project controls before submitting to addons.mozilla.org.
- The version is `0.3.0` in `package.json` and in both templates, and the same string is embedded in `extension/background.js`, `extension/lib/bridge.js` and `bridge/mcp-server.mjs`. The manifest/package copies must stay a three-part numeric version (browsers reject pre-release tags) and match; the validator enforces the package/manifest parity.

## Permissions and host access

Permissions are granted only for behavior that uses them. [`scripts/check-scaffold.mjs`](../scripts/check-scaffold.mjs) pins the exact arrays, so adding a permission means changing the validator, the manifests and the code that uses it together.

| Permission | Chrome / Brave Origin | Firefox | Why |
| --- | --- | --- | --- |
| `storage` | yes | yes | Durable job snapshots and index, ephemeral leases, tiny settings; payloads and the event journal live in IndexedDB. Access levels are set to `TRUSTED_CONTEXTS` where the API exists. |
| `alarms` | yes | yes | One-shot watchdog deadlines (minimum 30 s) and native-port resurrection after service-worker death. Alarms report expiry only, never answer completion. |
| `nativeMessaging` | yes | yes | `runtime.connectNative` to the `com.gemini.advice` host. The open native port keeps the MV3 service worker strongly alive while a request waits, without a TCP port or heartbeat. |
| `sidePanel` | yes | no | Chrome/Brave operator console. Firefox uses `sidebar_action`, which needs no permission. |
| `downloads` | yes | yes | Intercept Gemini's own media download controls for opt-in generated-media capture. Outside a capture session the `downloads.onDeterminingFilename` listener is a strict pass-through that never reroutes a user download. Firefox keeps the permission for the pass-through listener but cannot capture (no interception event). |
| `offscreen` | yes | no | Chrome-only BLOBS document that materializes blob-backed generated media into a downloadable file. Firefox has no offscreen API, so blob capture is unsupported there. |
| `tabs` | yes | yes | Own, query and create the dedicated Gemini tab pool (default up to 3 tabs, created lazily); detect frozen/discarded/closed tabs; read the conversation URL; tab-group bookkeeping. |
| `tabGroups` | yes | no | Put all owned pool tabs in one non-intrusive `gemini-advice` group inside the unfocused window. Firefox has no tabGroups API, so the Firefox build uses the dedicated window alone. |

Host access is exactly `https://gemini.google.com/*` in both templates: no `<all_urls>`, no `activeTab`, no `scripting`, and no host pattern hidden in `permissions`. The content scripts, tab claim, URL checks and downloads listener are all scoped to Gemini.

The validator keeps a fixed deny list (for example `cookies`, `webRequest`, `debugger`, `identity`, `scripting`, `webNavigation`, `history`, `proxy`) and rejects `optional_permissions`, `optional_host_permissions`, `web_accessible_resources` and `externally_connectable` in v1. The extension never reads Gemini cookies, authorization tokens or account identity; the browser's own session is what signs the page in.

## Content scripts

Both templates register two content-script entries with the same order. Both match `https://gemini.google.com/*`, run at `document_start`, and set `all_frames: false`, so only the top Gemini frame is touched and the observers install before the page's own scripts.

| World | Files in load order | Role |
| --- | --- | --- |
| `MAIN` | `content/gemini-parser.js`, `content/gemini-main.js` | Passive network observer and page-world helper. |
| `ISOLATED` | `content/protocol-content.js`, `content/selectors.js`, `content/editor.js`, `content/completion.js`, `content/extract.js`, `content/attachments.js`, `content/gemini-isolated.js` | DOM driver, turn state machine, extraction and the coordinator. |

Order is load order: static content scripts are classic scripts with no `import` or `export`, and each file exposes a global consumed by later files (`GeminiAdviceSelectors`, `GeminiAdviceParser`, `GeminiAdviceCompletion`, `GeminiAdviceEditor`, and so on). A URL must appear in exactly one world: Chromium injects a duplicate content-script URL only once per frame, so listing `selectors.js` in both worlds would run it in MAIN only and leave the isolated driver without `GeminiAdviceSelectors` (`GA_PING` reports a null `editorKind`, `GA_RUN` fails with `internal_error`). The classic protocol subset loads first in the isolated bundle, shared selectors load next, and the coordinator (`gemini-isolated.js`) loads last. The canonical protocol lives in `extension/lib/protocol.js` as ESM; `content/protocol-content.js` is the parity-tested classic subset.

The MAIN entry hooks `window.fetch` and `XMLHttpRequest.prototype.open/send` non-destructively: it calls the original first, returns the page's own response unchanged, and only drains a clone (cancelled at a 2 MiB cap) for allowlisted Gemini generation hosts. It never sends a request, replays a token or modifies a request. It also joins the page's own `postMessage` channel to help the isolated driver attach already-materialized files to Gemini's hidden file input.

The two worlds talk only through `window.postMessage` on channel `gemini-advice`, with a per-document nonce and a strict schema. The nonce is correlation, never a security boundary: the page shares the MAIN world and can forge anything. The isolated side accepts a message only when `event.source` is this window, `event.origin` is this origin, and every field is schema- and size-checked. Page-originated messages are advisory and never authorize an action.

## Security and CSP

- Neither template declares `content_security_policy`, so MV3's default applies (`script-src 'self'; object-src 'self'`). All JavaScript is external files inside the staged extension; the HTML pages contain no inline script, no inline event handlers and no `javascript:` URLs, and no page uses `eval` or remote code.
- If a CSP override is ever added, [`scripts/check-scaffold.mjs`](../scripts/check-scaffold.mjs) allows only `extension_pages` and rejects `unsafe-eval`, `unsafe-inline`, wildcards, `http:`, `https:`, `data:` and remote script origins. Native messaging needs no `connect-src`; a loopback WebSocket fallback would add `connect-src` for `127.0.0.1` only, and that fallback is not enabled in v1.
- There are no web-accessible resources and no `externally_connectable` entry, so pages and other extensions cannot reach extension files or message the extension directly.
- The Gemini page is untrusted input. The MAIN observer is passive and fail-open; the isolated world never exposes extension APIs to the page; extracted text is sanitized (control, bidi, zero-width and ANSI sequences stripped, HTML escaped outside code, only `http(s)` links kept) and wrapped by `extension/lib/protocol.js` in the nonce-delimited `GEMINI-ADVICE/1` envelope with `trust=UNTRUSTED-ADVISORY` and `verification=REQUIRED`.
- Results are compact by construction: an 8 KiB answer preview by default (32 KiB hard cap, below the proven 51,200-byte MCP display cap), at most a few citations, media only when a local path exists, no prompt echo, no DOM dump and no thinking traces. `full_path` is reserved and never populated because no full-answer file is written: the complete answer is stored durably as an extension payload and paged through `gemini_result` with `offset`/`max_chars`. URL-only media from the page is dropped and flagged `media_unavailable`/`media_not_materialized` instead of being mislabelled as a file path.
- No secrets are stored in the extension. `extension/lib/store.js` rejects secret-looking keys, the bridge token stays in the bridge runtime directory (0600), and the Unix socket lives in a 0700 directory with a 0600 socket. Logs carry IDs, stages, durations and error codes, never prompts or answers by default.

## Runtime architecture

```text
OpenCode agent
  -> MCP stdio JSON-RPC          bridge/mcp-server.mjs
  -> Unix domain socket         $XDG_RUNTIME_DIR/gemini-advice/bridge.sock
  -> native-messaging broker    bridge/native-host.mjs
  -> native messaging           com.gemini.advice
  -> extension service worker   extension/background.js
  -> content scripts            MAIN observer + ISOLATED driver
  -> https://gemini.google.com/app
```

- **Background:** `background.js` is the service-worker (Chrome) or event-page (Firefox) entry. It is the single writer of durable job state and owns the native port, request routing, the active job slots, the owned tab pool, the bounded queue, per-tab preparation locks, per-job watchdogs and alarms. `activeJobId` remains a legacy alias for the oldest active slot; ownership truth is the `activeSlots` map and each leased `tabPool` entry. State lives in `storage.local` (job snapshots and outbox), `storage.session` (leases/pool presence), `storage.sync` (settings only) and an IndexedDB journal; correctness never assumes the worker survives, and every wake reconciles persisted records against real tabs, ports and content sessions.
- **Dedicated tab pool:** the extension owns up to `maxConcurrentJobs` Gemini tabs (default 3, range 1-3, lazily created) in one normal window that is never focused or raised. Pool tabs are muted and `autoDiscardable: false`; on Chromium all pool tabs are grouped under the purple `gemini-advice` tab group and are deliberately not pinned, because Chromium cannot keep a tab both pinned and grouped (grouping unpins, pinning ungroups). The primary tab is active in its own unfocused window and additional tabs are created inactive; on Firefox (no `tabGroups` API) the tabs stay in the dedicated window and fall back to pinning. Each active job leases exactly one tab; reply jobs prefer the idle tab with conversation affinity; one conversation has at most one active turn; long-running Deep Research/Tasks jobs share a long-job lane capped by `maxConcurrentLongJobs` (default 1, with at least one chat slot reserved when total concurrency is 2+); media-capture jobs are serialized to one active capture. Lowering concurrency closes only excess idle owned tabs. It never adopts a user tab, never touches user conversations, never opens tabs in the user's window and never steals focus.
- **Toolbar popup:** connection badges (bridge, tab plus owned pool count, Gemini), the oldest active job with a per-job list and Cancel buttons when multiple jobs run, queue count with concurrent running count, the last result, and pause/cancel/stop controls plus shortcuts to Gemini, the side panel and options. The canonical state carries `activeJobs` (ordered oldest first), `activeJob` (legacy alias for `activeJobs[0]`) and `tabs` (owned pool summaries); the popup accepts both and falls back to `activeJob` for older snapshots.
- **UI theme and assets:** popup, side panel and options share `extension/theme.css` teal design tokens with automatic light/dark palettes, brand marks, soft status pills, visible focus rings and the Signal Bridge icon set (`icon16/32/48/128.png`, `icon.svg` favicon) plus concise empty-state artwork. The popup also styles its multi-job list and scrolls within the browser popup height limit.
- **Side panel / sidebar:** the live operator console. It is push-driven over a runtime port (snapshot then patches, no polling) and shows connection legs including pool count, every active job card with its own Cancel button, queue with per-job cancel, last result, activity counts and pause/stop/clear controls. Firefox renders the same page through `sidebar_action`.
- **Options:** settings for the default wait (15 s to 30 min, default 180 s; the Chat job ceiling and fallback soft bound when the bridge sends no shorter deadline), settle window (50-3000 ms, default 250 ms visible foreground; hidden/background tabs keep a fixed 3000 ms settle), max concurrent jobs (1-3, default 3), max concurrent long jobs (1-3 and <= max concurrent jobs, default 1), default surface (`chat`, `task` or `auto`), opt-in media capture (Chromium only; disabled with an explanation when the browser lacks download interception or offscreen) and pause, plus bridge diagnostics (connection, extension ID, version, native host path, active jobs with running/max and long-lane counts, queued jobs, pool tabs, last error). `SAVE_SETTINGS` normalizes and clamps every field; `settleMs` is no longer dead and travels in `GA_RUN` to the content driver per job. The page also has a **Pause/Resume advice** control, **Reset to defaults** (pause state unchanged), refresh controls for status and diagnostics, and copyable native-host and `mcp.servers.gemini` setup snippets; `gemini-advice setup` (or `npm run setup` in a source checkout) can perform the host install and OpenCode merge automatically.
- **Tools:** the MCP server exposes `ask`, `reply`, `task`, `approve`, `status` and `result` (wire methods `gemini.ask`, `gemini.reply`, `gemini.task`, `gemini.approve`, `gemini.status`, `gemini.result`). `ask`, `reply` and `task` accept inline `files` records (`{name, mime, dataBase64}`; `data_base64` is accepted as an MCP-layer alias only), `ask` also accepts `tools` Gemini tool labels, `context` is appended to the prompt, and `wait_s` is a soft bound in seconds. MCP defaults are a 30 s soft wait for ask/reply/task/approve (5 s with `detach: true` for ask/reply/task only), 20 s for `result` (max 180 s, aligned with the 180 s chat ceiling), a 5 s transport deadline for `status` (which has no `wait_s`), and a 3 s minimum floor. The soft timer fires at `wait_s` with no added grace; only the separate transport deadline keeps a 2 s safety grace (and +10 s for result). The shared values live in `WAIT_DEFAULTS` in `extension/lib/protocol.js` and `extension/content/protocol-content.js`. The native host defaults to 8 in-flight requests total, 6 per client and 2 control-reserved slots for status/result/approve; the MCP process caps pending tool calls at 32. Tool labels are switched on in the Gemini UI; the driver resolves labels through aliases, the `More tools` submenu and checked-state evidence, and if one cannot be enabled the call fails closed (`tool_unavailable` in the driver, surfaced as `bad_request`) rather than sending without it. `approve` resolves a pending Deep Research plan or Task approval by `job_id` (`action` defaults to `approve`, or `reject`), reattaches to the job's conversation and clicks the page control at most once; it never resends the prompt. The parameter table, error codes and attachment caps are in [`docs/bridge.md`](bridge.md). The background also forwards an internal `inlineText` flag for text attachments, but it is not an MCP argument.

Bridge internals (native framing, chunking, UDS authentication, request routing) belong to [`docs/bridge.md`](bridge.md); the entry points are [`bridge/native-host.mjs`](../bridge/native-host.mjs), [`bridge/mcp-server.mjs`](../bridge/mcp-server.mjs), [`bridge/config.mjs`](../bridge/config.mjs) and [`bridge/install.mjs`](../bridge/install.mjs).

## Task vs chat surface

Gemini offers two surfaces and the extension routes between them:

- **Chat** is the default and the fast path for `gemini_ask` and `gemini_reply`: the ordinary Gemini chat composer and response DOM, with modes, Search grounding, Canvas, image generation and file input.
- **Task** is a composer mode, not a separate page: a `gem-segmented-button` Chat/Task toggle whose buttons carry `aria-pressed`. It runs VM-backed agent work, has a reduced mode/tool set, is explicitly slower, and may ask for approval or park server-side. Jobs carry `surface: "task"`, get the task deadline ceiling, and surface `requires_action`, `parked`, `approval_required` or `task_unsupported` rather than pretending to finish. `approve` is the way back: it resumes a parked job, clicks the approval control once and reattaches observation.
- `surface: "auto"` lets the extension route (to the configured default surface); `gemini_task` is the dedicated tool; `gemini_ask` accepts `surface: "task"`.
- Temporary Chat has no Chat/Task toggle and no Deep Research item. When a requested tool needs a normal chat, the driver tries once to leave Temporary Chat for a fresh normal conversation (New chat first, then the Temporary Chat control), flags the exit and continues; the conversation is then saved to history. Conversation-bound jobs (`reply`) are never moved, and a failed exit fails closed with `bad_request` instead of sending without the tool. Tools that work in Temporary Chat stay there. Tasks in Temporary Chat keep the typed rejection before any surface toggle. `/tasks` redirects to `/app`, and `/scheduled` is a separate recurring-tasks page that is never auto-clicked.
- Task selectors are conservative and fail closed when the toggle is absent; the live markup is still the least-proven part of the driver.

Choose Chat for advice, explanation, critique, drafting, current facts and images; choose Task only for computation, code execution, multi-step or VM-like work. The agent-facing decision table and budgets live in [`skills/gemini-advice/SKILL.md`](../skills/gemini-advice/SKILL.md).

## Latency, completion and concurrency

Measured live Gemini baseline on logged-in Pro Temporary Chat (6 samples): median first text 3.95 s, footer complete 7.18 s, settled result 8.38 s, max settled 17.08 s. A follow-up live foreground settle study (5 prompts: exact text, sentence, code block, Markdown table, ~150 words) found the answer text already final at the first strong-evidence callback in 5/5 prompts, with **0 ms post-footer answer-text lag**; the only later answer-body mutation was non-content table scroll/export classes at about 965 ms. The extension therefore defaults to a **250 ms visible foreground settle** (Options range 50-3000 ms), after Gemini's positive completion conjunction (turn-scoped footer `.complete`, non-empty toolbar, no stop/thinking/error, non-empty answer, stable fingerprint) and passes `settleMs` per job in `GA_RUN` into the content driver. Hidden or background tabs always use a **3000 ms settle** because live parallel testing showed background `MutationObserver` callbacks and footer/toolbar markers can be deferred until the tab is woken; the foreground millisecond window is not used there.

Completion stays event-driven with no polling, `setInterval` or `requestAnimationFrame`: mutation batches coalesce in a trailing microtask (0 ms fallback timer), and the coordinator uses a lightweight evidence snapshot while the turn is streaming/active, taking the full fingerprint/report snapshot only when the completion conjunction looks satisfied, the settle timer fires, or report tracking needs it. Transport and background costs are small next to Gemini's own generation: pre-tuning mock e2e measured `GA_RUN` to result at 1.38 s p50 despite a ~110 ms mock stream, because ~1.265 s was the old 1200 ms settle plus 60 ms debounce; post-tuning mock e2e measured a visible foreground footer-complete to result at 254 ms with the default 250 ms settle (`GA_RUN` to result 358 ms) and 604 ms with a per-job `settleMs: 600` override, with a background reference `GA_RUN` to result of 364 ms and host request to result of 382 ms versus the 1380 ms pre-tuning baseline. Background pipeline overhead outside the content driver was ~42 ms (~30 ms before `GA_RUN`, ~10 ms after the result event) with ~30 ms cumulative wrapped storage time across 15 gets and 14 sets; MCP/native-host/UDS status calls, parser, completion evaluation and mock extraction were sub-millisecond to low-single-digit milliseconds. Those overhead figures are diagnostic, not a promise: hidden background pool tabs still pay the 3000 ms settle, DOM-heavy long reports and large attachments cost more. A live 3-tab P6 run on the logged-in Pro account measured tuned settled completion at 4.47-4.79 s per tab and 4.80 s batch wall time versus 13.79 s theoretical serial (about 2.87x speedup). A manual live install in Brave Origin verified the installed extension end-to-end with `gemini_ask`, `gemini_reply`, `gemini_task` and health; automated browser e2e still drives the mock Gemini page.

Concurrency defaults to **3 active jobs and up to 3 owned tabs** in one unfocused window/group, with a separate long-job lane of 1 (Deep Research/Tasks), one active turn per conversation, and serialized media capture. A live 3-tab parallel trial in Temporary Chat measured individual TTFT 4.09-4.64 s (single baseline 3.95 s) and all three reaching stop-gone in 7.38 s versus about 21.5 s serialized, so short parallel prompts run near single-request latency; 3 is the tested ceiling, not a guarantee beyond it, and any rate-limit/CAPTCHA/busy signal should pause dispatch. Post-tuning mock e2e measured three concurrent background asks at 776-783 ms each with an 828 ms batch wall (about 2.82x overlap versus serialized), a fourth ask sent 30 ms after the first slot freed, and the second long-lane job sent 15 ms after the first long job completed while a short job ran alongside. The native host bounds transport admission at 8 in-flight total, 6 per client, with 2 slots reserved for control calls; one MCP process caps pending tool calls at 32. Snapshot state exposes `activeJobs` (ordered oldest first), the legacy `activeJob` alias, `tabs` pool summaries and counts; the popup and side panel render all active jobs with per-job cancel buttons and the owned-tab pool count.

## Staging and loading

There is deliberately no `manifest.json` at rest. Browsers can only load a directory that contains runtime files and a manifest together, so keeping the templates under `manifests/` means nothing in the repository is accidentally loadable and the browser differences stay explicit. The release binary embeds the extension tree plus both manifest templates and `gemini-advice setup` extracts the selected one; the staging commands below are for source development and browser tests.

```bash
npm run stage                 # dist/chrome and dist/firefox
npm run stage -- chrome       # dist/chrome only
npm run stage -- firefox --out /tmp/opencode/staged  # -> /tmp/opencode/staged/firefox
```

[`scripts/stage.mjs`](../scripts/stage.mjs) copies `extension/` (skipping `.gitkeep` and `.DS_Store`) beside the selected template renamed to `manifest.json`. Default output is gitignored `dist/<browser>/`; `--out` may only name a scratch directory outside the repository, and scratch targets are never overwritten. Staging is assembled in temporary sibling directories and published by rename, so a failed run leaves no half-staged tree. Never edit or commit `dist/`.

Load the extension directory printed by `gemini-advice setup` (default `~/.local/share/gemini-advice/extension/chrome`, or the printed `firefox` directory) as an unpacked extension in Brave Origin/Chromium, or from a source checkout load `dist/chrome` (or `<scratch>/chrome`) in a disposable profile; for Firefox source testing load `dist/firefox/manifest.json` from `about:debugging` in a disposable Firefox profile. Never use the everyday browser profile. For a user install, `npm run setup` performs staging, native host installation, OpenCode MCP merge and doctor in one command; the host can also be installed separately with `npm run install-host` (default `bridge/install.mjs install --browser brave`) and removed with `node bridge/install.mjs uninstall --browser brave`; on Linux the host manifest goes to `$XDG_CONFIG_HOME/BraveSoftware/Brave-Origin/NativeMessagingHosts/com.gemini.advice.json`, or `~/.mozilla/native-messaging-hosts` for Firefox. Clean up scratch profiles and staged directories when done.

## Data collection declaration

Firefox's `browser_specific_settings.gecko.data_collection_permissions.required` is `["websiteContent"]`, not `["none"]`: prompt text supplied by OpenCode and Gemini page content are processed by the extension and sent to `gemini.google.com` through the user's browser session, and Gemini's answers, citations and media references come back. Captured media is written locally through the downloads API (Chromium only) and only its local path travels in the result, so the declaration does not change. The declaration describes data leaving the browser, even though the project itself runs no telemetry or server. Keep it accurate when data flows change, and replace the `.invalid` gecko ID with a stable project-controlled ID before signing. Chrome has no equivalent manifest key.

## Validation

[`scripts/check-scaffold.mjs`](../scripts/check-scaffold.mjs) validates both un-staged templates against `extension/` without launching a browser or executing extension code. `npm run check` runs it alone; `./test/all` runs it with the rest of the static suite. It enforces:

- No `manifest.json` anywhere in the repository outside ignored output and cache directories; staging is the only way to produce one.
- MV3 in both templates, exact top-level key allowlists, and identical shared metadata (`name`, `version`, `description`, `icons`, `action`, `options_ui`, `content_scripts`); the three-part version must equal `package.json`.
- Exact `background` shapes (Chrome service worker module, Firefox event-page module), `side_panel` pointing at `sidepanel.html`, and `sidebar_action` with `open_at_install: false`.
- The exact per-browser permission arrays, the forbidden-permission deny list, `host_permissions` exactly `https://gemini.google.com/*`, and no optional permissions, web-accessible resources, externally connectable entry or unsafe CSP token.
- Content scripts that run at `document_start`, match only Gemini, and register both a `MAIN` entry (passive observer) and an `ISOLATED` entry (DOM driver), with the exact bundles and load order pinned per world, no URL registered in more than one world, and non-empty `.js` file lists.
- Chrome's `key` as canonical base64 DER RSA SubjectPublicKeyInfo (at least 2048-bit modulus, odd exponent) and that it derives the pinned extension ID `pmmdhfddglheeneepgmodfmioghcihin`; Firefox's gecko ID as an email-like ID or GUID of at most 80 characters, minimum version 142 or newer, and a non-empty `data_collection_permissions.required` that does not say `["none"]`.
- Every manifest-referenced path as a regular non-symlink file under `extension/`, with no absolute paths, `..` segments or URL schemes; every runtime file reachable from a manifest, extension page or module import (the Chrome-only offscreen document is rooted by its permission, and the permission fails validation without the page); and no symlinks anywhere in the extension tree.
- Full PNG structural validation of every icon at its declared size: signature, chunk CRCs, IHDR fields, IDAT zlib data, scanline filter bytes, Adam7 interlace and exact 16/32/48/128 dimensions.
- HTML pages with external `.js` scripts only, no inline code, no inline handlers or `javascript:` URLs, no `iframe`/`object`/`embed`/`base`, no remote page assets, and no unsafe meta CSP.
- Script syntax: classic scripts (content scripts and classic page scripts) through `vm.Script`, ES modules through `node --check --input-type=module`.

Markdown links are checked separately by [`scripts/check-doc-links.py`](../scripts/check-doc-links.py) (run by the static suite as well): it walks every Markdown file, skips fenced code, inline code and HTML comments, resolves inline links and reference definitions relative to the document, allows directory targets, rejects root-relative or escaping paths, skips external schemes and makes no network requests.

## Related documents

- [`docs/file-layout.md`](file-layout.md) - repository map and staging layout
- [`docs/bridge.md`](bridge.md) - bridge transport, installer, MCP surface and bounded-wait contract
- [`docs/testing.md`](testing.md) - suite organization and how to add checks
- [`agents/skills/install.md`](../agents/skills/install.md) - one-prompt agent installation and human/agent handoff
- [`agents/skills/extension-development.md`](../agents/skills/extension-development.md) - procedure before changing manifests or browser code
- [`skills/gemini-advice/SKILL.md`](../skills/gemini-advice/SKILL.md) - agent-facing usage, surface choice, budgets and the skeptical workflow
- [`manual/README.md`](../manual/README.md) - end-user manual index
- [`test/extension.d/README.md`](../test/extension.d/README.md) - gated browser e2e harness
- [`docs/README.md`](README.md) - documentation map
- [`plans/0001-gemini-advice-extension.md`](../plans/0001-gemini-advice-extension.md) - design, options, risks and live proofs
- [`plans/0002-build-ledger.md`](../plans/0002-build-ledger.md) - build waves and file ownership
