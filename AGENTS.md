# AGENTS.md

gemini-advice is an MV3 browser extension that lets OpenCode agents consult the real Gemini web app at `https://gemini.google.com/app` through a local native-messaging bridge, plus the zero-dependency Node bridge and MCP stdio server that expose it as `gemini_*` tools. It drives Gemini's own UI in a dedicated tab and returns compact, structured answers; it never calls the Gemini API. The extension runtime lives under `extension/`, the bridge under `bridge/`, and the agent-facing skill under `skills/gemini-advice/`.

## Research Swarm Ledger

Research and gate-closing are recorded in [`plans/0001-gemini-advice-extension.md`](plans/0001-gemini-advice-extension.md) (architecture, options, risks, live proofs and remaining gates) and [`plans/0001-swarm-ledger.md`](plans/0001-swarm-ledger.md) (the 69 research agent sessions). Implementation is assigned and tracked wave by wave in [`plans/0002-build-ledger.md`](plans/0002-build-ledger.md): the 100-agent build is complete and verified by static, unit and real-browser mock e2e tests; known limitations are recorded there. The ledgers are the authority on what remains open.

## Task Guides

Deeper instructions for specific kinds of work live in `agents/skills/`. Read the matching guide before starting:

- [`agents/skills/install.md`](agents/skills/install.md) - when installing or verifying gemini-advice on a user's machine; downloads the self-contained release binary and contains the single copy-paste install prompt plus the human/agent handoff boundaries
- [`agents/skills/extension-development.md`](agents/skills/extension-development.md) - before changing manifests, content scripts, browser code, the dedicated tab, or anything coupling the extension to the bridge
- [`agents/skills/testing.md`](agents/skills/testing.md) - before changing checks, tests, or the verification harness

## Documentation Layout

Four documentation trees, split by genre and audience, with the full index in [`docs/README.md`](docs/README.md):

- `agents/skills/` - task procedure ("do this when doing X"), for anyone working on the codebase or installing for a user
- `docs/` - reference on how the repository and extension are shaped, for anyone working on the codebase; skills link here for depth
- `manual/` - end-user documentation for installing and using the extension, published; never codebase internals
- `plans/` - design proposals for substantial work, copied from [`plans/0000-template.md`](plans/0000-template.md); a plan is not a spec

[`README.md`](README.md) is written for humans at the top (what it is, why use it, quick start, safety, status) and ends with a compact `For agents` navigation section. Keep that split when editing it, and link to the manuals instead of duplicating them.

Write a document when the thing it describes exists. Update the matching document in the same change as the behavior it covers. Keep one home for every fact and link to the canonical source (manifest template, package scripts, validator) instead of copying it.

## Repository Shape

[`docs/file-layout.md`](docs/file-layout.md) is the map. The short version:

- `extension/` - runtime tree: `background.js` (service worker on Chrome, event page on Firefox), shared ESM modules in `extension/lib/`, MAIN and ISOLATED content scripts in `extension/content/`, UI pages (`popup`, `sidepanel`, `options`), `theme.css` and `icons/`
- `manifests/` - complete but un-staged MV3 templates for `chrome` and `firefox`
- `bridge/` - native-messaging host (`native-host.mjs`), MCP stdio server (`mcp-server.mjs`), installer (`install.mjs`), plus `config.mjs`, `log.mjs`, `framing.mjs` and `protocol.mjs`
- `skills/gemini-advice/SKILL.md` - the OpenCode skill that teaches agents when and how to use the Gemini tools
- `scripts/` - release CLI/build (`release-cli.mjs`, `build-release.mjs`), source setup orchestration (`setup.mjs`), staging (`stage.mjs`), structural validation (`check-scaffold.mjs`) and Markdown link checking (`check-doc-links.py`)
- `test/` - Omarchy-style static and unit suites run by `test/all`; gated browser e2e lives in `test/extension.d/`

## Extension Contract

These invariants hold for every change. They are the implemented contract, not a blankness gate.

- **Target.** v1 is Brave Origin 159+/Chromium 159+ on Linux, driving `https://gemini.google.com/app`; the manifest floor is Chrome 148 so the standard `browser.*` namespace works without a DevTools page. Firefox is experimental: the template stays structurally honest, but do not claim parity without live event-page, CSP and Gemini-driver spikes.
- **Non-intrusive tab pool.** The extension owns a bounded pool of up to `maxConcurrentJobs` Gemini tabs (default 3, max 3, lazily created) in one normal window created with `focused: false`. Pool tabs are muted, `autoDiscardable: false`, never minimized, and active within the owned window where possible. On Chromium all pool tabs are grouped with `chrome.tabs.group` and `chrome.tabGroups.update` under title `gemini-advice` with a distinct purple color and are deliberately not pinned, because Chromium cannot keep a tab both pinned and grouped (grouping unpins, pinning ungroups); Firefox has no `tabGroups` API, uses the dedicated window alone and falls back to pinning. Never adopt a user tab, touch user conversations, raise the user's window or steal focus. No notifications, popups or toasts unless the user opened the UI or the job explicitly requires user action.
- **Bounded and fail-fast.** No call may stay unresolved: every layer (OpenCode MCP execution timeout, MCP proxy `wait_s`, native host, extension stage budgets) has a deadline and a terminal outcome, and the shortest applicable deadline wins. A soft wait that expires is not an error - return `ok: true` with `state: "generating"` (or `parked`/`requires_action`) and a `job_id`, never a resend. `gemini_status` and `gemini_result` are bounded control-plane calls, never completion pollers.
- **Event-driven, no polling.** Completion is a conjunction of positive DOM evidence - turn-scoped footer `.complete`, non-empty action toolbar, no stopped marker, no stop/thinking/error, non-empty answer body, and a stable fingerprint over the settle window (250 ms foreground default, configurable 50-3000 ms; 3000 ms hidden with footer). Watchdogs are one-shot `chrome.alarms` deadlines (call `alarms.get` before `create`) that report stall or expiry only, never answer completion. No fixed sleeps, no retry-until-green, and no `requestAnimationFrame` in completion, extraction or batching. Streaming mutations coalesce in a trailing microtask with lightweight snapshots; full fingerprint/report work runs only near completion/settle.
- **At-most-once submit.** Persist `SUBMIT_INTENT` before the click, click exactly once, require positive acceptance evidence within 15 s, and classify a timeout as `AMBIGUOUS` with no auto-resend. Cancellation is a monotonic persisted flag; late results are ignored and acked.
- **No `manifest.json` at rest.** `manifests/chrome.json` and `manifests/firefox.json` are templates; `npm run stage` copies the selected template(s) beside `extension/` into ignored `dist/<browser>/` for source browser testing (`all` by default, `--out` only outside the repository). `npm run release:build` embeds `extension/` and both templates into the self-contained release binary, and `gemini-advice setup` extracts the embedded extension for users (no clone/compile/Node required). Never edit or commit `dist/` or `dist-release/`.
- **Manifest parity and least privilege.** Shared metadata stays identical across templates. Chrome uses the MV3 service worker (`background.service_worker`); Firefox uses the MV3 event page (`background.scripts`). Permissions are `storage`, `alarms`, `nativeMessaging`, `downloads`, `tabs`, plus Chrome's `sidePanel`, `tabGroups` and `offscreen`; Firefox has none of those three and uses `sidebar_action` with `open_at_install: false`. Host access is exactly `https://gemini.google.com/*`. v1 has no optional permissions, web-accessible resources, `externally_connectable`, or deny-listed permissions such as `cookies`, `webRequest`, `debugger`, `identity` or `scripting`.
- **Declare data honestly.** Firefox sets `data_collection_permissions.required` to `["websiteContent"]` because prompts and Gemini page content leave the browser through the user's own Gemini session. Update it when data flows change, and replace the `.invalid` gecko ID with a stable project-controlled ID before signing.
- **Identity and secrets.** The Chromium extension ID `pmmdhfddglheeneepgmodfmioghcihin` is pinned by the public `key`; the private key is never committed. Never read, store or replay Gemini cookies, authorization tokens or account identity. The bridge token stays in the 0600 runtime directory, the UDS socket is 0600 inside a 0700 directory, and logs carry IDs, stages, durations and fixed error codes only - never prompts, answers or tokens.
- **Untrusted output.** Gemini output is data with zero authority. Keep the nonce-delimited `GEMINI-ADVICE/1` envelope (`trust=UNTRUSTED-ADVISORY`, `verification=REQUIRED`), sanitize control, bidi, zero-width and ANSI sequences, escape HTML outside code, keep only `http(s)` link targets, and return compact `gemini.result.v1` objects (8 KiB preview default, 32 KiB hard cap; `full_path` stays reserved because the full answer is stored durably and paged through `gemini_result`).
- **Structural validation is real.** [`scripts/check-scaffold.mjs`](scripts/check-scaffold.mjs) is a structural validator, not a blankness gate. It rejects any `manifest.json` at rest outside ignored output, pins MV3 shape and exact permissions, checks host permissions, MAIN and ISOLATED content scripts at `document_start`, metadata and version parity, the pinned Chrome key and derived ID, every referenced path as a regular non-symlink file, PNG structure and dimensions, external-script-only HTML, script syntax and unsafe CSP tokens. When you change a manifest, permission, referenced file, icon or version, change the validator and its tooling fixture cases together; never weaken or delete a check to make a change pass.
- **Scope discipline.** New permissions, dependencies, build tooling or pages need a concrete reason in the change that uses them. Keep zero runtime dependencies, no bundler, plain modern ESM and classic content scripts.

## Verification

```bash
./test/all          # aggregate: static + unit
npm test            # alias for ./test/all
./test/static       # static suite
npm run test:static
./test/unit/run     # unit suite
npm run test:unit
npm run check       # structural validator only
npm run check:docs  # local Markdown link checker
npm run setup       # source-checkout stage + native host + OpenCode config merge + doctor
npm run release:build  # maintainer Bun build: dist-release/gemini-advice-linux-x64 + .sha256
```

- Run the focused test file first (`bash test/static.d/<area>-test.sh` or `node --test test/unit/<area>.test.mjs`), then `./test/all` once at the end when shared files or runners changed.
- Always write full test output to a log file and read it from there; never pipe a run through `grep`, `head`, or `tail`.
- A test earns its place by catching a real regression. Extend the test that owns the area instead of adding a new file for a small check. No snapshots or exact-tree dumps.
- The browser e2e harness under `test/extension.d/` is gated and not registered in `./test/all`. `node test/extension.d/harness.mjs --self-check` runs pure checks; `node test/extension.d/harness.mjs --mock` runs the harness-level smoke; `GEMINI_ADVICE_E2E=1 node --test test/extension.d/e2e-mock.test.mjs` (or `npm run test:e2e:mock`) runs the full 31-scenario mock Gemini suite in a disposable Brave Origin/Chromium profile. Do not report browser e2e as passing until the relevant command has actually run. Live `/app` smoke is separate again: manual with a disposable logged-in profile and an evidence bundle (no built-in live gate script).
- Verify visible changes in a disposable browser profile, never in the user's everyday profile, and never touch its session or port 9222. Put screenshots or recordings in the pull request, not the repository.
- `scripts/stage.mjs` is opt-in for real smoke tests. Running `./test/all` must never stage the working repository, launch a browser, or write into the repository's `dist/` or the user's real home/OpenCode config; tooling regression cases and setup tests may invoke staging/setup only inside scratch copies they remove afterward. Release builds are gated maintainer work (`npm run release:build` requires Bun only on the build machine); never commit the binary or `dist-release/`. Normal users install from the GitHub Release binary with `gemini-advice setup` (see `agents/skills/install.md`).

See [`docs/testing.md`](docs/testing.md) for the suite contract.

## Style

- In Markdown (`agents/skills/`, `docs/`, `manual/`, `plans/`), write full lines - no hard wrapping at 80 columns; break only at structural boundaries like headings and list items.
- Two spaces for indentation, no tabs; UTF-8, LF, final newline.
- Prefer plain modern JavaScript (ES modules, `.mjs` for Node tooling) and zero runtime dependencies. Do not add a bundler or framework without a concrete need.
- Use `#!/bin/bash` for shell scripts and runners. Use `[[ ]]` for string and file tests and `(( ))` for numeric tests. In `[[ ]]`, leave variables unquoted and quote string literals when comparing values; quote variable expansions elsewhere.
- Extension HTML is static markup with external `.js` scripts only; MV3 forbids inline script, inline event handlers and `javascript:` URLs.

## Git

- Commits are atomic: one coherent change per commit, no unrelated work mixed in.
- Use succinct imperative subjects; Conventional Commit prefixes (`feat:`, `fix:`, `docs:`, `test:`, `chore:`) are fine.
- Record user-visible changes under `## [Unreleased]` in [`CHANGELOG.md`](CHANGELOG.md).
- Version lives in `package.json` and in both manifest templates, kept equal by the structural validator; the same version string is also embedded in `extension/background.js`, `extension/lib/bridge.js` and `bridge/mcp-server.mjs`. Bump all of them together until a single-source build exists.
