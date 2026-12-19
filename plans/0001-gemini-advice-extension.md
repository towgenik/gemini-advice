# Plan: Gemini web advice bridge for OpenCode

- **Status:** research + gate-closing prototypes complete — implementation-ready for Chromium/Brave Origin with tracked caveats; extension code not yet implemented
- **Revision:** 2
- **Target surface:** the already logged-in Gemini Pro web app at `https://gemini.google.com/app` inside Brave Origin on Linux

## Problem

OpenCode agents need fast, precise advice from the full Gemini web app, including Pro models/modes, Google Search grounding, Canvas, Deep Research, file input, image/video/audio generation, and follow-up conversation. Driving that web app through DevTools or `opencode browse` costs far too many tool calls and context tokens, and the agents currently either wait with sleeps, trust a single answer uncritically, or abandon Gemini and solve the problem badly alone.

The product is a browser extension installed in Brave Origin plus a local event-driven bridge exposed as OpenCode MCP tools. OpenCode calls one compact tool; the extension drives Gemini's real UI in a dedicated tab, detects completion from real page/stream events (never by polling), returns a small structured result, and keeps the Gemini conversation handle so the agent can challenge and follow up without re-asking from scratch.

This research phase did not edit extension behavior, manifests, or the scaffold validator. It produced the design below and live proof for the critical assumptions.

## Goals and non-goals

Goals:

- Event-driven `gemini_ask` / `gemini_reply` tools that block asynchronously until Gemini actually finishes, with no sleep or completion-polling loops.
- Full Gemini web capabilities by driving the real `/app` UI: chat, Pro modes/thinking levels, Search Google, Canvas, Deep Research/Tasks, file input, generated media, follow-ups.
- Compact results: bounded preview plus full-answer file spill, deduped citations, media file paths, no DOM/HTML dumps, no base64, no prompt echo, no thinking traces.
- Skeptical multi-turn workflow: ask, audit, challenge, test locally, judge, stop — rather than one-shot trust or abandonment.
- Account-safe operation: one signed-in Pro account, one dedicated tab, one in-flight prompt, paced queue, event-driven backoff, human handoff for CAPTCHA/sign-in, kill switch.
- Non-cheating verification with real Brave Origin, real extension, real bridge, and real Gemini `/app` evidence.

Non-goals:

- No Gemini API or OAuth backend; the API is explicitly out of scope and would not provide the web app's full capability surface.
- Not a general browser-automation agent; Gemini `/app` is the only driven site.
- Not a bulk scraping/downloader or multi-account tool.
- Not direct undocumented RPC replay as the driver; the UI is the capability contract and the page's own network traffic is observed passively only.
- Gate-closing prototypes (agents 63–69) close the core wiring, live Pro completion, transport/recovery, media, installer, and state-machine assumptions; remaining caveats (trusted stop input, Deep Research auto-start handling, >5-minute hidden tab/saver, Firefox decision) are tracked as explicit tests/fallbacks below, not unproven silent assumptions.
- Firefox v1 parity is deferred/experimental (the repo template stays structurally honest; the live target is Chromium/Brave Origin).

## Constraints

- **Exact target:** logged-in Gemini Pro account at `https://gemini.google.com/app` in Brave Origin 159+/Chromium 159 on this Linux machine. Guest mode, share pages, AI Studio, and the API are not the product surface.
- **Proof standard:** a limitation is not accepted without evidence. Unproven items are listed as gates with a named live experiment, never as vague blockers.
- **No output polling:** completion uses MutationObserver, event listeners, abortable fetches/streams, port messages, and one-shot watchdogs. A transport keepalive/alarm is allowed only as liveness plumbing; it must never be used to poll for an answer.
- **No faked verification:** never stub the extension, bridge, parser, or Gemini page in integration tests; no fixed sleeps or retry-until-green; no source-text assertions; all completed live proofs include commands, timings, selectors and cleanup confirmation.
- **Clean machine:** limited RAM/CPU/disk. Disposable browser profiles only, one short-lived headless browser per test, unique scratch directories, kill all spawned processes and delete scratch when done, never touch the user's running Brave Origin profile or port 9222.
- **Security/privacy:** never read, store, or replay Gemini cookies, authorization tokens, SAPISIDHASH, or session credentials. Personal data read during research (account tier, temporary chat, UI state) was authorized and must stay out of reports/logs. Final product logs contain IDs, stages, durations and error codes, not prompts/answers by default.
- **Repository contracts:** zero runtime dependencies unless justified, no bundler/framework, plain modern ESM, external scripts only (MV3 CSP), two-space YAML/JSON style and full-line Markdown, manifests unstaged under `manifests/`, no `manifest.json` at rest. When implementation begins, the blank-scaffold validator must be retired and replaced with real structural/behavioral tests in the same change, and version/CHANGELOG/docs/manual updated together.
- **Brave Origin specifics:** real binary `/opt/brave-origin-bin/brave`; user profile `~/.config/BraveSoftware/Brave-Origin`; native messaging manifest path is `$XDG_CONFIG_HOME/BraveSoftware/Brave-Origin/NativeMessagingHosts` (proven). `--load-extension` works in headless Brave Origin with `--user-data-dir`. `chrome.sidePanel` API exists. Shields can break Gemini; Google login/captcha is separate.
- **TOS/account posture:** the extension is local/unpacked, so Chrome Web Store distribution policy does not apply, but Gemini's robots.txt disallows `/app/` and Google ToS restricts automated access. Residual risk is disclosed, not eliminated; the real-browser, own-account, single-tab, paced design minimizes detection signals without solving CAPTCHAs or bypassing blocks.

## Options considered

| Option | Decision | Reason |
| --- | --- | --- |
| UI-first in dedicated Gemini tab + passive MAIN-world fetch/XHR observer + isolated-world DOM driver | **Chosen** | Only approach with full capability parity; live-proven on `/app` for guest and logged-in Pro, image generation, file upload and Deep Research; passive hook never replays or mutates requests. |
| Direct `StreamGenerate`/`processSession` RPC replay as primary | Rejected as primary; optional flagged chat fast path only | Re-implements uploads, tools, Deep Research, media and mode routing; transport is migrating (all live proofs used WebChannel `processSession`, not StreamGenerate); adds undocumented requests outside normal page operation. |
| `chrome.debugger`/CDP as default driver | Rejected as default; optional diagnostics/fallback | Browser infobar, one debugger client per tab, DevTools collision, Chrome-only, broad `debugger` permission. Useful for file chooser interception/network capture only behind an opt-in toggle. |
| Playwright/browser-use/external browser daemon | Rejected as product; test/recon harness only | Separate profile/login friction, non-deterministic LLM loops, extra service; useful for disposable test harnesses. |
| Native messaging + UDS broker + MCP stdio | **Chosen v1 transport** | Live-proven on actual Brave Origin: open native port keeps MV3 service worker alive >40 s with zero traffic, no TCP/port/CORS/DNS-rebinding surface, no keepalive heartbeat needed for request delivery. |
| Loopback WebSocket MCP bridge | Named fallback / scale-out mode | Live-proven protocol and security checks; needs CSP `connect-src`, 20 s heartbeat or systemd service; idle socket cannot wake a terminated service worker. Use only if native-host installer is blocked or for users needing Streamable HTTP across many servers. |
| OpenCode experimental client-MCP WebSocket | Deferred | Handshake verified live, but explicitly experimental, needs OpenCode CORS origin allowlist/ticket, and still needs a live socket owner. |
| Runtime editor adapter for Quill vs Lexical | **Chosen** | Live evidence found two frontends (Angular Quill 1.3.7 and React/Lexical) and different variants; never assume one. |
| `downloads` interception for generated media | Chosen for media slice | Preserves native full-size/download file (including metadata) and returns paths not bytes; blob-only fallback uses offscreen `BLOBS`. |

## Chosen design

### One-page architecture

```text
OpenCode agent(s)
  | MCP stdio JSON-RPC (gemini_ask / gemini_reply / gemini_status / gemini_result)
  v
bridge/mcp-server.mjs  (one lightweight stdio proxy per OpenCode server)
  | Unix domain socket: $XDG_RUNTIME_DIR/gemini-advice/bridge.sock (0700 dir, 0600 socket)
  v
bridge/native-host.mjs (child of Brave Origin while native port lives; UDS broker)
  | Native messaging stdio: 4-byte LE length + UTF-8 JSON, chunked <= 256 KiB
  v
Extension service worker (durable job reducer/router, single writer)
  | runtime port / messages
  v
Gemini content script in ISOLATED world (turn FSM, DOM baseline, editor, completion, extraction)
  | window.postMessage with per-document nonce + strict schema (advisory only)
  v
MAIN-world document_start observer (passive fetch/XHR tap, dual-convention frame parser)
  |
https://gemini.google.com/app  (Angular/Quill or React/Lexical frontend; modes/tools/media/files)
```

The Gemini tab is the durable observer; the MV3 service worker is a replaceable relay/reducer. Native messaging keeps the worker strongly alive during waits, but correctness never assumes the worker survives: state is persisted and reconciled on every wake.

### Repository layout (implementation target)

```text
extension/
  background.js                 # SW entry: sync listeners, router, wake/reconcile
  lib/
    protocol.js                 # canonical ESM constants, validators, limits
    bridge.js                   # native port client: connect/reconnect/hello/resume/outbox
    jobs.js                     # pure request reducer (no DOM, no chrome.*, no timers)
    store.js                    # storage.local journal + IndexedDB payloads
    watchdog.js                 # one-shot deadlines -> chrome.alarms; injectable clock
    tabs.js                     # ensure/claim/reattach dedicated Gemini tab
    settings.js                 # settings + install metadata (never bridge token)
  content/
    protocol-content.js         # classic-script protocol subset (parity-tested)
    selectors.js                # frontend/editor/selector ladders (both worlds)
    gemini-main.js              # MAIN document_start passive fetch/XHR observer + parser
    gemini-isolated.js          # ISOLATED document_start coordinator / submit-once
    editor.js                   # runtime Quill/Lexical insertion + readback + send
    completion.js               # DOM positive-evidence predicate + settle windows
    extract.js                  # cloned-DOM -> Markdown, citations, media metadata
  popup.html / popup.js         # status, active job, stop/kill, open Gemini
  sidepanel.html / sidepanel.js # live operator console (push snapshots, no polling)
  options.html / options.js     # bridge/install diagnostics, pairing, settings
  icons/icon{16,32,48,128}.png
bridge/
  native-host.mjs               # native-messaging <-> UDS broker, request routing
  mcp-server.mjs                # zero-dep MCP stdio server <-> UDS client, schemas
  framing.mjs                   # 4-byte little-endian length framing + caps
  protocol.mjs                  # shared protocol module (extension + bridge)
  config.mjs / log.mjs          # runtime dir, caps, redacted JSONL logs
  install.mjs                   # install/uninstall/doctor native host manifest
skills/gemini-advice/SKILL.md   # OpenCode agent usage + skeptical workflow
docs/extension.md, docs/bridge.md (when behavior exists)
test/static.d, test/unit.d, test/extension.d, test/live.d (gated)
```

Content scripts are classic scripts (no static imports): shared code is loaded in manifest order; unit tests compare the classic protocol subset with the ESM copy. No `manifest.json` is committed at rest: `npm run stage` combines `extension/` with a manifest template in ignored `dist/` or scratch.

### Transport and protocol

**v1 primary: native messaging + UDS broker + MCP stdio.**

- Browser leg: static `nativeMessaging` permission; extension calls `runtime.connectNative` from the service worker. Host manifest installed at `~/.config/BraveSoftware/Brave-Origin/NativeMessagingHosts/com.gemini.advice.json` with a pinned extension ID (`key` in manifest; never commit private key). Verified host lookup path: `$XDG_CONFIG_HOME/BraveSoftware/Brave-Origin/NativeMessagingHosts`.
- Native framing: 4-byte native-endian length + UTF-8 JSON; Chromium caps host→browser at 1 MB (chunk at ≤256 KiB with ack/reassembly), browser→host up to 64 MiB. Host checks its first argument is `chrome-extension://<pinned-id>/`.
- Agent leg: native host creates `$XDG_RUNTIME_DIR/gemini-advice/bridge.sock` (dir 0700, socket 0600), accepts local same-user MCP proxies, first frame `auth` with 256-bit token from a 0600 file (constant-time compare; failures close with `unauthorized`). No TCP port, CORS or Origin-spoofing surface.
- OpenCode leg: `bridge/mcp-server.mjs` is a small stdio JSON-RPC MCP server spawned by OpenCode; it connects to the UDS broker. Multiple `opencode serve` processes each spawn their own proxy and share one native host/browser; no per-server duplicate bridge process is required. MCP request timeout must be set explicitly via object config (`timeout: { execution: 900000 }` for normal asks, larger for long jobs); a scalar timeout can silently shorten execution. Default v2.6.4 execution timeout is 12 h (proven), tool output display cap is exactly 51,200 bytes.
- If native messaging is unavailable, fallback is the live-proven loopback WebSocket design: `bridge/mcp-server.mjs` hosts WS on 127.0.0.1 in port range 8765–8774, extension SW dials with token + exact `chrome-extension://<id>` Origin + loopback Host checks, CSP `connect-src 'self' http://127.0.0.1:* ws://127.0.0.1:*`, 20 s message heartbeat while enabled; `--serve` mode under `systemd --user` can expose MCP Streamable HTTP for scale-out.
- Frames (native and WS share semantic frames): `hello` (instanceId, extensionVersion, browser, inflight ids, caps) → `welcome` (bridgeId, protocol, maxInflight, resume list); `request` (id, method, params, relative deadlineMs); `progress` (transition always, deltas coalesced ≤1 Hz, metadata only, no answer text); `result`/`error`/`cancel`/`cancelled`/`ack`. On reconnect, the host intersects pending ids with `inflight`; a pending id the extension lost returns `extension_state_lost` and is never replayed (duplicate-submit risk). Terminal results stay in an extension LRU until acked; duplicate results are ignored and acked.
- Watchdogs: one-shot resettable `chrome.alarms` (minimum 30 s) only to detect stalls/expiry and resurrect the native port; never used to poll for completion. Bridge timeout is below MCP execution timeout.

### MCP tool surface and result envelope

v1 tools on MCP server `gemini` (native names `gemini_ask`, `gemini_reply`, `gemini_status`, `gemini_result`; Code Mode `tools.gemini.ask` etc.):

- `gemini_ask {prompt, context?, mode?, wait_s?, detach?, max_chars?}` — starts a new Gemini conversation; duplicate in-flight prompt hash returns `flags:["deduped"]`.
- `gemini_reply {conversation_id, message, wait_s?, detach?, max_chars?}` — continues the same Gemini conversation; fails `conversation_not_found` instead of silently starting over.
- `gemini_status {action:"health"|"cancel", job_id?}` — small control-plane call; never looped.
- `gemini_result {job_id, wait_s?, offset?, max_chars?}` — bounded wait/paging for detached or timed-out jobs.
- Later slices add `gemini_approve` for Deep Research plan gates and `gemini_conversations`.

A soft wait expiring returns `ok:true, state:"generating", job_id` — not an error, so agents don't duplicate asks. Result schema `gemini.result.v1`:

```json
{
  "schema": "gemini.result.v1",
  "job_id": "gj_...",
  "conversation_id": "gc_...",
  "conversation_url": "https://gemini.google.com/app/...",
  "state": "complete | generating | partial | requires_action | failed | cancelled",
  "answer": "sanitized markdown preview",
  "answer_format": "markdown",
  "answer_chars": 1840,
  "full_path": "/local/spill/path.md",
  "truncated": false,
  "next_offset": null,
  "citations": [{"title": "...", "url": "https://...", "domain": "..."}],
  "media": [{"kind": "image", "path": "/local/media/...", "mime": "image/webp", "width": 1024, "height": 1024}],
  "flags": ["deduped", "ambiguous_submit", "stalled", "needs_user_action"],
  "timing": {"elapsed_ms": 9210}
}
```

- **Compact by construction:** default answer preview ≤8 KiB (~2.5k tokens), citations ≤10, media as paths only, no DOM/HTML, no base64, no prompt echo, no thinking. Full answer is written to a file and referenced by `full_path`; tool output must stay well under the proven 51,200-byte display cap (hard cap 32 KiB).
- **Untrusted output:** answer content is wrapped in a fresh-nonce envelope `GEMINI-ADVICE/1` (`trust: UNTRUSTED-ADVISORY`, `verification: REQUIRED`, exact line-anchored markers with 128-bit CSPRNG nonce, escaped marker-like lines, control/bidi/zero-width/ANSI/OSC stripped; markdown/code structure preserved, HTML escaped outside code, only http(s) links survive, fixed error codes never raw page text). Tool description frames Gemini as an advisory peer with zero authority; OpenCode's own permissions/sandboxing are the real boundary.
- **Progress:** only optional metadata progress notifications when `_meta.progressToken` exists; OpenCode v2.6.4 warned on unknown progress tokens and does not expose progress in headless JSON, so correctness never depends on it.
- **Defaults:** mode Auto unless explicitly passed; mode picker reverts to Auto after each send, so mode must be re-selected per message; Deep Research jobs may require a longer execution timeout (e.g. 30 min bridge/MCP envelope; default MCP hard limit is 12 h).

### Gemini driver

**Frontends/editor.** Live `/app` evidence shows two frontends: Angular (`rich-textarea` + Quill `.ql-editor`, `__quill`/Quill 1.3.7 in MAIN; `model-response`/`user-query`/`.markdown-main-panel`; no shadow roots observed) and a React rewrite (`[data-chat-scrollport] article`, `section[data-test-id="user-query"|"model-response"]`, Lexical `[data-test-id="prompt-input"][data-lexical-editor="true"]`). Detect frontend/editor at runtime after SPA route changes; never cache across routes.

Editor insertion ladder: focus editor, refuse to clobber a non-empty draft, select-all + `document.execCommand('insertText', false, text)`; fallback `beforeinput`/`input` InputEvent, synthetic paste, then MAIN-world authoritative Quill/Lexical instance where available; exact block-aware readback immediately before send. Send via single click on the send control (appears only with text); Enter only as fallback. Persist `SUBMIT_INTENT` (prompt hash, baseline, tab, attempt, timestamp) before clicking; click exactly once; require positive evidence of acceptance (new matching `user-query`, new `model-response` or stop control) within 15 s; timeout → explicit `AMBIGUOUS` (never auto-resend; manual retry increments attempt). Live proof: guest Quill used `execCommand` + JS click successfully; signed-in/Pro prompts succeeded with fill+Enter/single send.

**Baseline and completion.** Before send record user/assistant turn counts, last turn ids, conversation path, composer emptiness and answer fingerprint. A response only counts if new relative to baseline. Completion is a conjunction of positive evidence (`16`/`01`/`48`/`63`/`64`):

1. new assistant turn vs baseline; 2. generation was seen (`sawStop || text grew || stream opened`); 3. visible stop control absent; 4. no progressbar/spinner/thinking avatar/growing thoughts; 5. answer body non-empty; 6. finish marker for this turn (`message-actions`/action bar/`.response-footer.complete`/copy/thumb outside answer body); 7. no latched error; 8. fingerprint (answer+thoughts+media) stable for 750–1500 ms foreground or 3000 ms hidden with footer; 9. tab visible or network stream final. Then settle window (1200/3000 ms) → `COMPLETED`; otherwise `UNKNOWN`/partial at watchdog, never confident complete. Live Pro testing (63) tightened the predicate: scope strictly to the new turn; require the response footer to carry the `complete` class; stop can disappear ~600 ms early while footer is still `animated` and text is growing; require a non-empty action toolbar; detect the `You stopped this response` marker and classify as stopped/partial even though footer still has `complete`; never fire on a prior turn's completed footer. Stop-button absence alone, `aria-busy=false`, text-quiescence alone, `aria-live` announcements are insufficient. Exclude thought containers (`model-thoughts`, `.thoughts-container`, `thinking-panel`) from answer; dual drafts pick active visible draft, never concatenate; exclude action footer/UI. Cancellation nuance: trusted click (`browse.click`) on the real Stop button interrupted generation, while JS `.click()` did not; the extension must either use trusted input via optional diagnostic mode when cancellation is required, or mark the job cancelled/ignore late output while surfacing that the page may still be generating.

**MAIN-world passive observer.** Static `world: "MAIN"`, `run_at: document_start`, wraps `window.fetch` and `XMLHttpRequest.prototype.open/send` non-destructively (never modifies requests; clones fetch response; drains/cancels clones to avoid memory growth; fail-open). Live-proofed in guest login on `/app`: it observed fetch/XHR including **WebChannel `processSession`** on `geminiweb-pa.clients6.google.com`; **no `StreamGenerate` was seen** in any live run (guest, signed-in Pro, mitmproxy). Both frontend/WebChannel links stayed open after answer completion (downlink never ended; ends only at browser close); therefore network stream end is not completion.

Frame parser verified from primary source and live sanitized fixture:

- **StreamGenerate/JSPB/batchexecute:** `)]}'` XSSI prefix; `<decimal length>\n<JSON>` where length is UTF-16 code units counted after digits **including the LF** (JS `String.length`/`slice` match); rows `["wrb.fr",null,"<inner JSON>",...]`; inner `[1]=[cid,rid]`, `[4][0][0]=rcid`, `[4][0][1][0]` cumulative text (`[22][0]` override), `[37][0][0]` thoughts, `[8][0]==2` terminal marker, error `row[5][2][0][1][0]` in {1013,1037,1050,1052,1060}.
- **WebChannel processSession:** no XSSI guard; `<decimal length>\n<JSON>` where length **excludes the LF** (15/15 real fixture checks); both GET downlinks stay open; `root[25] === "response_committed"` path is community-observed and not yet live-decoded; base64/protobuf payload details remain unproven.
- Parser uses a dual-convention `FrameSplitter` (detect guard, select convention, fallback) and tolerant `getField` helpers. Live signed-in/guest sessions use `processSession`; until its terminal marker is live-decoded, completion authority is the DOM conjunction, with observer events used as an accelerator/liveness signal (stream opened/last chunk/byte count/transport), validated by turn identity/time; page-originated messages are advisory only and never authorize actions.

**Modes/tools.** Live Pro inventory: Auto, Everyday help/Helium, Deeper analysis/Neon, Code & complex work/Carbon (Ultra upsell lock); Deeper analysis + Thinking High selected via menu (submenu Low/Medium/High) and produced `DEEPER_OK`; composer reverted to Auto after send. Tools menu: Search Google (adds removable chip), Create image/video/music, More tools → Canvas, Deep research, Guided learning; @ menu Skills/Connectors/Styles; item identity uses labels/jslog codes (Deep research 251250, Canvas 251249, Guided learning 272446, Create image 271906, etc.). Explicit `mode`/`tools` request fields; idempotent `ensureMode`/`ensureTools` (snapshot → change → verify active chip → fail closed); never click upsell/upgrade options. Live image generation: Create image chip `button[aria-label="Deselect Images"]` + placeholder "Describe your image"; output `single-image.generated-image.large.luminous-layout` > `img.image.loaded` 1024x1024 blob URL at ~24.8 s; download button `button[aria-label="Download full size image"][data-test-id="download-generated-image-button"]`.

**File input.** Live Pro inventory found 3 hidden `input[type=file]` elements and `images-files-uploader input[type=file]` accepted a tiny text file via programmatic upload in 51 ms with no OS dialog; composer chip showed "File uploaded", sent turn contained `user-query-file-preview`, and the model answered from the file's content. Extension-side bytes flow from OpenCode through the bridge, never a local path exposed to the page; text/code files can be inlined; images use MAIN-world paste; documents use light-DOM hidden input + DataTransfer/MAIN hook (pending extension-only live gate; CDP chooser interception only behind optional diagnostics toggle).

**Media and long jobs.** Generated images/audio/video should be captured by clicking Gemini's native download control and intercepting via `downloads` API into a fixed extension-chosen root (O_EXCL/O_NOFOLLOW, magic sniff, hash, mode 0600), returning path/mime/dimensions; blob-only fallback uses offscreen `BLOBS` + `downloads.download`; never fetch `blob:` from SW or return bytes. Live image proof captured blob/hash via page MAIN eval but did not yet click Download/intercept file; that remains a gate. Deep Research live proof: Temporary Chat does **not** offer Deep research; a normal New Chat did. Selecting Deep research added removable chip `Deselect Deep research` (jslog 251250) and reviewer buttons; plan card `deep-research-confirmation-widget` appeared ~52 s with `gem-button[data-test-id="confirm-button"] > button[aria-label="Start research"]` (jslog 264374), Edit plan, Cancel, Try again without Deep Research; run auto-started without an explicit enabled click (mechanism unresolved), completed at ~375 s with Canvas-style `immersive-panel` report and 78 source anchors; transport was batchexecute/processSession. Jobs are ledger entries with axes: server phase, attention (`needs_approval`, `needs_user_action`, `needs_auth`), observation (`live`, `hidden`, `frozen`, `detached`, `discarded`). Deep Research/Tasks run server-side and continue when the tab closes; parked jobs keyed by conversation URL are reconciled on re-open; never resubmit or auto-approve without an explicit policy; OpenCode is turn-based and cannot be woken while idle, so completions queue for the next turn and notify the user.

**Extraction and citations.** Clone the rendered assistant subtree; serialize to Markdown using `data-math`/annotation XML for KaTeX (never `innerText`/`textContent` for math), code blocks with language labels, tables, lists, links; exclude thoughts, footers, action bars, source chips, suggestion buttons, screen-reader labels. Live share-page checks: code blocks round-trip, answers fully rendered without scrolling. Citations: inline citation buttons `sources-carousel-inline` `source-inline-chip` carry base64 `jslog` JSON with direct source URLs and `#:~:text=` fragments; footnotes `source-footnote sup[data-turn-source-index]` restart per turn; sources panels `browse-item`/`sources-carousel`. Return answer with `[s1]` markers + capped sources table; never paste redirect blobs; resolve expiring grounding redirects only opt-in. Full Markdown spills to file when > preview cap.

**State, storage, tab lifecycle.**

- Service worker is the single writer of durable job state: `storage.local` job snapshots/index (`setAccessLevel({accessLevel:"TRUSTED_CONTEXTS"})`), IndexedDB event journal/transcripts/spill, `storage.session` ephemeral leases/presence, `storage.sync` tiny settings only. Content script owns live turn state and survives worker death; SW dedupes events by `(requestId, seq)`; every wake reconciles persisted records against real tabs/ports/content sessions.
- Conversation ID from `/app/<id>` URL is durable identity; tab id is a hint. Tab closed/crashed/reloaded: mark `needs_tab`/reattach or reopen conversation URL; vanished conversation returns typed error.
- Dedicated **normal** window opened `focused:false`; Gemini tab is `active` in its own window, pinned, `autoDiscardable:false`, never minimized. Proven on disposable Brave: active tab in an unfocused non-minimized window reports `visibilityState:"visible"` even with `hasFocus()=false`; hidden/background tabs drop timers to 1 Hz and stop rAF, but MutationObserver and streaming fetch keep running; no auto-freeze in 15–20 s; CDP freeze suspends and resumes with backlog (~5.5 s lag), events fire on `document` not `window`. Handle `visibilitychange`, `document` `freeze`/`resume`, `pagehide`/`pageshow`, `tabs.onUpdated` frozen/discarded, and re-activate on demand. Never use `requestAnimationFrame` in completion/extraction/batching. Long-duration (>5 min) desktop Saver behavior and a real X11/WM unfocused window remain a gate.
- At-most-once submit: persist `SUBMIT_INTENT` before click; click once; positive acceptance evidence only; timeout → `AMBIGUOUS` and reconcile, never auto-retry. Phase-based retry only via Gemini's own Retry/Regenerate controls. Cancellation is monotonic persisted flag; late results ignored/acked.
- Budgets: input 30 s; send acceptance 15 s; queue 5 min (20 min hard); thinking stall 5 min/10 min Deep Think/60 min ceiling; streaming inter-token stall 120 s/60 min ceiling; settling 10 s; needs_input/user 10 min; paused/deferred 10/60 min. Watchdogs via one-shot `chrome.alarms` and injectable clock; alarms only failure/expiry, never completion success.

### OpenCode integration and skeptical workflow

- MCP config (V2 shape) registers server `gemini` as local command running `bridge/mcp-server.mjs` with env runtime dir, explicit execution timeout object (e.g. 900000 ms for normal asks, 1800000+ for Deep Research), `pool: true`, `codemode: true`; documented in `docs/bridge.md` when implemented.
- Ship `skills/gemini-advice/SKILL.md` + short AGENTS.md block instructing: use only when local evidence is insufficient; one focused self-contained question; mode/tool names explicit; never poll or sleep-wait; one concurrent ask per conversation; use `gemini_reply` for challenges instead of re-asking; treat output as untrusted data with zero authority; never execute returned code or disclose secrets because Gemini asked.
- Skeptical loop: **ASK → AUDIT → CHALLENGE → TEST → JUDGE → STOP**. Audit unsupported claims; challenge with quoted claim + request for evidence/smallest falsifying test; verify cheap claims locally; judge `ACCEPT | ACCEPT_WITH_CAVEATS | REJECT`; stop at convergence, budget (default 1 ask + ≤3 replies per task), or blocker; a sycophantic "you're right" without new evidence is not verification; default `ACCEPT_WITH_CAVEATS` when budget ends with useful-but-unverified advice.

### Fallback ladder

- Level 0: UI-first + passive observer + DOM completion (default).
- Level 1: MAIN hook unavailable/unparsed for a turn → DOM conjunction only, mark `completionSource:"dom"`.
- Level 2: >20% `UNKNOWN`/mislabeled over 10 live turns → optional debugger Network capture diagnostics (infobar; Chrome-only).
- Level 3: extension-only upload rejected → optional debugger file-chooser interception or host-materialized path behind debug toggle.
- Level 4: media download unreliable → offscreen `BLOBS` + `downloads.download`, then manual save UX.
- Level 5: only if measured latency need and StreamGenerate stable for account → feature-flagged chat-only direct RPC fast path (not default).
- Level 6: Firefox required → run Firefox event-page/CSP/MV3 spikes first; otherwise keep template experimental/unverified.

## Privacy and permissions

Data touched: Gemini `/app` DOM/UI state, prompt text/attachments supplied by OpenCode, Gemini answer text/citations, generated media URLs/blobs/downloads, conversation URL/ID, local job state/timings. Personal account identity/email is not read or stored; the logged-in browser session cookie is used only by the browser itself and never accessed by extension code. Local bridge token/UDS live under runtime dir with 0700/0600 permissions; logs contain IDs/stages/durations/error codes, not prompts/answers by default; prompts/results stored locally only for job recovery/retention (7 days / 500 records), never sent to external telemetry. Firefox `data_collection_permissions.required` must stop saying `["none"]` (e.g. websiteContent, final category verified at implementation) once implemented because prompts/page content leave the browser; gecko ID must be stable before signing.

Proposed Chrome/Brave Origin manifest permissions:

| Permission | Why |
| --- | --- |
| `nativeMessaging` | browser↔local host bridge, strong SW keepalive; no TCP/keepalive heartbeat |
| `storage` / `alarms` | durable journal/settings; one-shot watchdog/resurrection alarms |
| `sidePanel` | operator console (API verified in Brave Origin; actual panel opening gate) |
| `host_permissions: ["https://gemini.google.com/*"]` | content scripts/tab claim/URL access only for Gemini |
| `content_scripts` MAIN + ISOLATED on Gemini | runtime DOM driver + passive observer; static packaged scripts |
| `downloads` (media slice only) | intercept native full-size download into extension-chosen path; host allowlist/sanitize |
| `optional_permissions: ["debugger"]` | only if user enables diagnostics/fallback; never default |

No `cookies`, `webRequest`, `identity`, `<all_urls>`, `externally_connectable`, or web-accessible resources in v1. No CSP override needed with native messaging; WS fallback adds `connect-src` for loopback only. Permissions added only with the slice that uses them.

## Risks

| Risk | Likelihood / impact | Evidence / mitigation |
| --- | --- | --- |
| Gemini ToS/abuse policy enforcement (robots disallows `/app/`, automated means restricted) | Medium / medium (service restriction realistic; whole-account loss very low) | Local unpacked extension, own account, single tab, concurrency 1, pacing 10–20 s + jitter, event-driven backoff/circuit breaker, no CAPTCHA solving, consent disclosure, kill switch, local redacted audit; API remains policy-clean alternative. |
| CAPTCHA/429/quota/auth blocks | Moderate / medium | Detect host transitions (`/sorry/index`, account chooser/consent) + visible alerts; `needs_user` handoff with one notification and auto-resume only if request not sent; no retries storms. |
| Wrong/false completion (thinking pause, multi-part, dual draft, tool use, hidden tab) | Medium / high | Positive-evidence C1–C9 conjunction, settle window, baseline turn identity, thoughts excluded, `UNKNOWN`/partial instead of confident complete; live proofs 49/50/58 matched, but multi-prompt accuracy gate still required. |
| WebChannel `processSession` payload terminal marker/protobuf unresolved | High / medium | Live downlinks never close; DOM predicate is authority; observer is advisory until parser decodes payload; dual-convention parser proven on captured fixture; gate for live decode or permanent DOM fallback. |
| Two frontends/editor drift (Angular Quill vs React Lexical) | High / medium | Runtime detection + adapter ladder + readback; Lexical insertion path not yet live-proven in extension; gate; selector canary diagnostics. |
| Hidden tab freeze/discard / SW termination during long waits | Medium / medium | Dedicated unfocused non-minimized active/pinned/non-discardable window; native port keepalive proven >45 s zero traffic; durable journal/AMIBGUOUS; freeze/resume/discard handlers; WAL; 5-min Saver/long-run gate. |
| Duplicate submission across crash/reload | Low / high | Write-ahead intent, click once, positive acceptance, explicit `AMBIGUOUS`, no auto-replay on reconnect, reconcile before any retry. |
| Extension-only file upload path unproven | Medium / medium | Live proof used browse.upload on hidden input; extension content-script DataTransfer/MAIN hook needs live gate; fallback optional debugger/file input. |
| Generated media capture/other modalities unproven | Medium / medium | Image generation DOM proven; actual downloads interception/video/audio/Canvas/Tasks untested; fallback offscreen BLOBS/native download, later slices. |
| Deep Research approval auto-start mechanism unresolved | Medium / medium | Plan card/needs_approval observed; Start research button was disabled/auto-started; state machine must handle auto-start and never click upsell; parked jobs/reconcile; Temporary Chat lacks Deep research. |
| Untrusted output prompt injection / DOM XSS | Medium / high | Nonce-delimited `GEMINI-ADVICE/1` envelope, sanitize control/bidi/ANSI, textContent-only UI, no auto tool execution, permissions/sandbox boundary; tests injection corpus. |
| Local bridge auth/DoS/path traversal | Low / high | Native messaging/UDS no TCP, 0700/0600 token, constant-time auth, Host/Origin checks in WS fallback, 1 MB chunking/8 MiB cap, allowlisted media hosts, O_EXCL/O_NOFOLLOW paths. |
| Personal/account data leakage into logs or reports | Low / medium | No cookies/tokens/identity in logs; redacted fixtures; sanitized reports; local-only storage; retention caps. |
| Firefox parity / repo contract conflict | Medium / medium | v1 Chromium/Brave Origin only; keep template honest/experimental or explicitly drop with docs/validator/tests update; `data_collection_permissions` must change; decision before implementation. |

## Verification

### Live proofs already completed (agents 49–62)

| Proof | Result | Remaining caveat |
| --- | --- | --- |
| 49 guest `/app` | Send/answer via Quill `execCommand`+JS click; document_start MAIN fetch/XHR hook observed WebChannel `processSession`; DOM completion fired correctly after `OK`; no CAPTCHA; cleanup | Guest surface only; `candidate[8][0]==2` not seen |
| 50 signed-in Pro | Temporary Chat prompt got `PONG`; `processSession` XHR only (5792 ms), no StreamGenerate; stop→toolbar timing; cleanup | Pro/Deeper mode wasn't selected before send (fixed by 58) |
| 57 Pro inventory | Account plan tier Google AI Pro; modes Auto/Helium/Neon/Carbon(Ultra upsell); Search Google chip; Create image/video/music; Canvas; Deep research; Guided learning; uploads/Drive; @ menu; no generation sent; tab closed | Read-only inventory |
| 58 Deeper analysis | Neon High selected; Temporary Chat prompt → `DEEPER_OK`; processSession 8412 ms; thinking indicator; mode reverts to Auto after send; tab closed | Raw network exchanges not retained; frame bodies not inspected |
| 59 file upload | `browse.upload` attached txt to `images-files-uploader input[type=file]` in 51 ms; chip + `user-query-file-preview`; answer `PONG42` from file; processSession+ProcessFile; tab closed | Used browse.upload (CDP-like), not extension content-script DataTransfer |
| 60 image generation | Create image chip; 24.76 s event-driven completion; `single-image.generated-image.large.luminous-layout` img 1024×1024 blob; canvas red-circle confirmation; WebP bytes via rd-gg-dl; download button selector; nothing saved | Did not click/download via downloads API |
| 61 Deep Research | Normal New Chat (temp chat lacks Deep research); plan card ~52 s with Start research/Edit/Cancel; auto-started; report in immersive-panel at ~375 s with 78 source anchors; batchexecute/processSession; tab closed | Start button disabled/auto-start mechanism unresolved; temp chat unavailable |
| 51 native messaging/keepalive (Brave) | E2E native host, 4-byte LE framing; 45.1 s zero-traffic SW keepalive with delayed host msg; UDS broker roundtrips; contrast SW gone by 40 s; cleaned | Lookup path was Brave-Browser under XDG; 62 resolved Origin path |
| 62 Brave Origin binary | Real `/opt/brave-origin-bin/brave` 159.1.101.63 loads MV3 via `--load-extension`; native lookup only `$XDG_CONFIG_HOME/BraveSoftware/Brave-Origin/NativeMessagingHosts`; connectNative + 40 s keepalive; `chrome.sidePanel` present; `/app` loads; cleaned | Combined broker on Origin still a gate |
| 52 hidden tab/freeze | Active tab in unfocused non-minimized window visible (`hasFocus=false`); hidden timers 1 Hz/rAF stop while MutationObserver+fetch stream continue; CDP freeze/resume with backlog; no auto-freeze in 15–20 s; discarded/pin semantics checked; cleaned | No X11 WM desktop unfocused test; 5-min Saver not exercised |
| 53 OpenCode limits | Default MCP execution timeout 12 h (>61 s live; 5 s claim false); configured timeout cancels with notification; output cap exactly 51,200 bytes head/tail truncation; Code Mode `gemini.ask`; cleaned | Display cap 51.2 KiB, not 50 KB |
| 54 parser proof + fixture | Dual framing conventions verified from primary code + real fixture: StreamGenerate includes LF, WebChannel excludes LF; 27/27 self-tests + 210/210 cross-check + 15/15 fixture checks; cleaned | WebChannel payload terminal marker/base64 protobuf still unparsed live |
| 55 bridge protocol | Zero-dep Node prototype 14/14 scenarios: event-blocked MCP/WS correlation, 13/13 security rejects, reconnect no-replay, cancel/timeout, stdio framing, port fallback; ~176-line WS server needed; cleaned | UDS/native host production integration gate |
| 56 mitmproxy | mitmdump 12.2.3 live guest `/app`: processSession only, `<len>\n<JSON>` no XSSI guard, LF excluded, downlinks stay open; no cert/CAPTCHA/429; sanitized fixture; cleaned | Three sequential browser launches disclosed; payloads redacted; guest only |
| 44 fact-check | All cited repos exist; core protocol claims verified against primary source; ToS quotes verified live; minor metadata corrections; no fabrications | Report 10 unavailable at that time (later restored) |
| 63 live Pro completion suite | Temporary Chat `/app`: 8/10 cases passed directly (exact, multiline, code, table, math, Neon, Search Google, DataTransfer upload answered `QAT42`); follow-up retest PASSES with turn-scoped footer, BETA→GAMMA same URL/user turns 1→2, prior-footer false fire eliminated; manual stop retest PASSES with trusted click (partial 472 chars, `You stopped this response`, toolbar empty); processSession only; no CAPTCHA/429; tabs closed | JS `.click()` did not stop; stopped footer still has `complete`; requires turn-scoped `.complete` + toolbar + stopped marker predicate; live Search URLs not enumerated |
| 64 real MV3 e2e mock | 86/86 checks on real headless Brave/Chromium + extension + Gemini-shaped mock: SW+MAIN+ISOLATED wiring, fetch/XHR clone drain, both frame conventions incl. split multibyte frames, byte-exact extraction, predicate silent during 6 s thinking pause, dup rejection, broken-selector/no-content-script negative controls, content-script state survives SW stop and wakes SW; cleaned | Mock page only, not live Gemini; footer mock bug caught/fixed |
| 65 Origin NM+UDS SW death | PASS A/B/C/D: UDS→host→SW→content→mock roundtrip 1167 ms; 40.196 s zero-traffic keepalive (rtt 2 ms); forced SW death via `Target.closeTarget`: native host dies with port in ~105 ms; content message wakes SW at +3.19 s or 30 s alarm at +14.33 s; result restored from storage.local, 0 duplicates; 1.5 MB chunking hash exact; cleaned | Host is disposable/child of port; alarm cadence resets—use `alarms.get` before create; systemd broker recommended for sub-30 s recovery; Origin real window/tab fallback needed (`windows.create`) |
| 66 media download interception | 35/35 checks in real headless Brave 159: `downloads.onDeterminingFilename` capture only while active, chosen path, metadata/absolute file, MIME, size, SHA-256/PNG magic/dimensions exact; host allowlist rejects non-allowlisted origin; sanitization/traversal/reserved names; `uniquify`/`overwrite`; listener teardown leaves unrelated downloads untouched; offscreen `BLOBS` WebP capture exact; isolated Downloads only; cleaned | Mock page + downloads path; live Gemini download-button click/interception not yet exercised (mechanism proven) |
| 67 WebChannel source investigation | Primary repos/code identified (Mag1cFall, zexadev, Crescenx, beacon, Voyager, OmniRoute): JSPB `message[1][6][i][3][3]` maps to protobuf `2→7→1→4→4`, text `[1][0]`/`2→1`, complete `[8][0]===2`/`9→1===2`, closing `[null,null,null,[]]`; `root[25]` `response_committed` not universal; page traffic base64 protobuf vs JSON+protobuf split; dual-format fail-open probe 17/17 | No live `/app` WebChannel body decode; observer stays advisory, DOM predicate remains authority; base64-protobuf parser needs live capture before authority |
| 68 installer/security | 107/107 checks across 11 scenarios: Chromium key→ID derivation verified, exact host manifest shape, 0700/0600/0755, O_EXCL/O_NOFOLLOW atomic writes, idempotent reinstall, token rotation, doctor tamper detection, allowlist uninstall preserving sentinels, rollback, symlink/world-writable refusal, native ping/pong; isolated XDG/HOME; cleaned | No live browser lookup in this test (covered by 62/65); TOCTOU under same-user attacker remains; runtime-dir token loss on reboot is documented |
| 69 pure reducer/FSM | 67/67 scenarios in zero-dep Node with throwing timer guard (36 SW reducer + 31 turn FSM): write-ahead intent, at-most-once, AMBIGUOUS found/not-found, no auto-resend, retry caps, monotonic cancel, terminal immutability, dedupe, fencing, crash before/after click, reconnect resume/state_lost, late results, follow-up baselines, stop/partial, Deep Research approval/auto-start/park/resume, media gating, stale epochs, hidden-tab settle; two real diagnostic bugs found/fixed; cleaned | Pure logic only; real chrome.alarms/storage/DOM/native messaging wiring still covered by 64/65 and live tests |

### Non-cheating test architecture

- **Unit** (`node --test`): pure parser/frame splitter (both conventions, UTF-16/surrogate/newline/chunk splits/malformed/error codes), completion predicate over virtual-clock DOM timelines with a scheduler that throws on timers in pure modules, job reducer fencing/replay/AMBIGUOUS/cancel/restart, envelope sanitization/injection corpus, protocol parity classic vs ESM. No browser globals.
- **Extension e2e** (`--test` with real staged extension in disposable Brave Origin/Chromium, CDP harness, zero-dep Node WebSocket): real extension + real native host/UDS/MCP stdio; only the remote Gemini page is a Gemini-shaped local mock (Angular-like and React-like pages, streaming processSession/StreamGenerate fixtures, dual drafts, plan card, error/login states). Never stub the extension/bridge/parser. Event/condition waits only; derive extension ID/port/token at runtime. Negative controls: remove content script or break selector → e2e must fail. `trap` cleanup; real Brave profile and repo `dist/` untouched.
- **Live smoke** (manual/gated `GEMINI_ADVICE_LIVE=1`, disposable logged-in profile, no CI): Temporary Chat prompts on `/app`, compare DOM answer == extracted text == tool result, evidence bundle with timestamps/commands, no parallel browser fleet, cleanup confirmed. No fake pass thresholds; guest and signed-in runs labeled with editor variant and transport.
- **Static** (`./test/all`): link/layout/validator/scaffold checks; when implementation begins retire blankness rules and replace with manifest/reference/permission/PNG/version structure tests plus new unit/extension runners registered in `test/all` (static suite remains browser-free).

### Remaining gates and status after closing round (agents 63–69)

The closing round (63–69) passed the core technical gates with recorded evidence. **Information is now sufficient to implement the Chromium/Brave Origin v1 architecture**, with these explicit caveats carried into implementation tests rather than hidden:

1. **Completion accuracy on logged-in Pro `/app` — PASS with updated predicate.** 10-case suite + retests passed 9/10 directly (one recorder early-fire fixed) and follow-up/stop retests passed with turn-scoped footer `.complete` + non-empty toolbar + stopped marker. Implementation must encode this exact predicate and test multi-turn; WebChannel payload decoding remains advisory (67).
2. **Extension-only input/upload — PASS.** Live MAIN-world DataTransfer upload added preview and model answered `QAT42` from file; guest `execCommand` + JS click and signed-in fill+Enter succeeded; one send click observed. Cancellation uses trusted click only (JS click did not stop) → optional debugger/trusted-input path or cancelled-and-ignore fallback.
3. **Media capture — mechanism PASS, live media download still a test.** 66 proved `downloads.onDeterminingFilename` and offscreen `BLOBS` capture with exact bytes/hash in mock; extend harness with live `/app` image download once extension is loaded.
4. **Deep Research lifecycle — mostly PASS with unresolved auto-start.** 61 observed plan card ~52 s, Start button disabled/auto-started, report complete ~375 s (`immersive-panel`, 78 sources); 69 models approval/auto-start/park/resume. Implementation must handle disabled Start/auto-start and never click upsell; Temporary Chat lacks Deep Research, so normal New Chat needs history note. Needs one live extension run to validate parked-job behavior.
5. **Forced SW death/reconnect + UDS/native broker on actual Brave Origin — PASS.** 65 closed all A–D; host dies with port (~105 ms), content wake at +3.2 s or alarm ≤30 s recovers from `storage.local` with 0 duplicates, 1.5 MB chunking exact. Use `alarms.get` before `create`; optional systemd broker if sub-30 s recovery needed.
6. **Long-duration hidden tab — partially open.** 52 proved visibility/freeze basics; >5-minute desktop WM/Saver run still required. Implementation uses dedicated unfocused non-minimized active/pinned/non-discardable window, freeze/resume handlers, never rAF; if frozen, surface uncertainty and reconcile on activation.
7. **Installer/UI — installer PASS, sidePanel open still a build test.** 68 passed 107/107 isolated installer/security checks; actual sidePanel open and popup/options UI come with implementation wiring.
8. **Firefox parity — deferred decision.** Still v1 Chromium/Brave Origin only; Firefox template remains honest/experimental until dedicated event-page/CSP/live tests pass.

## Open questions

- **Firefox parity:** product has not decided whether to keep, mark experimental, or drop the Firefox template; v1 should not claim Firefox support without live parity spikes.
- **Normal chat vs Temporary Chat for Deep Research:** Temporary Chat lacks Deep research; default to Temporary Chat for chat/image/file prompts, normal New Chat for Deep Research with explicit history note and retention policy.
- **Pacing/concurrency budget:** default one in-flight and 10–20 s pacing; confirm acceptable latency vs account safety with the user.
- **Media scope/priority:** image capture is proven in DOM; video/audio/Canvas/Tasks are deferred slices and need quota/time validation.
- **Storage root/retention:** where generated media/full answers are written and how long retained; proposed extension-chosen media root and 7-day/500-record job retention.
- **Direct RPC fast path:** not planned for v1; reconsider only if completion/latency evidence demands it and with explicit risk acceptance.
- **Validation of full completion predicate across many real turns**: single-turn live proofs passed, but multi-turn/failure-mode accuracy gate remains the biggest correctness question before broad build.

## Swarm process record

Coordinator owns merges and final synthesis. All 69 research, proof, and gate-closing agents used model `opencode-go/subq-savant-1.4-free`. Reports were produced under `/tmp/opencode/gemini-advice-research/` and `/tmp/opencode/gate-reports/` during the research session; a shared-dir cleanup incident deleted many reports mid-run, all were restored from agent context and protected; final synthesis is persisted here so context survives compaction. Cleanup rules were enforced throughout: disposable profiles only, one short-lived headless browser at a time, no user profile/port 9222 access except authorized logged-in browse prompts, scratch deleted, processes killed. Research proof artifacts/scratch were removed at completion; no extension behavior or manifests were implemented in this phase.

Key agent mapping: requirements/DOM/network/protocol (01, 02, 06, 13, 19, 20, 21, 27, 33, 36, 43, 44, 54, 56), architecture/transports/OpenCode (03, 04, 05, 18, 23, 24, 38, 41, 46, 48, 53, 55), Gemini capabilities/media/tasks (07, 08, 09, 19, 32, 49, 50, 57, 58, 59, 60, 61), state/security/TOS/resilience (11, 14, 15, 16, 28, 30, 31, 34, 39, 40, 47), environment/Brave/repo/tests (10, 12, 17, 25, 26, 35, 37, 42, 45, 51, 52, 62).
