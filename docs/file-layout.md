# File layout

How `gemini-advice/` is organized. The layout follows Omarchy's split between instructions, reference docs, end-user manual, plans, source, automation, and tests. Start at the [documentation map](README.md) for the canonical document per topic.

## Top-level map

| Path | Responsibility |
| --- | --- |
| [README.md](../README.md) | Human quick start, value proposition, safety summary and project status; the bottom section is the navigation map for agents. |
| [AGENTS.md](../AGENTS.md), [CLAUDE.md](../CLAUDE.md) | Canonical agent contract; `CLAUDE.md` is only `@AGENTS.md` |
| [agents/skills/](../agents/skills/) | Task procedures read before working in an area: [install](../agents/skills/install.md), [extension development](../agents/skills/extension-development.md), [testing](../agents/skills/testing.md) |
| [docs/](README.md) | Reference on repository shape, extension contract, bridge and testing; index at [docs/README.md](README.md) |
| [manual/](../manual/README.md) | End-user manual: [install](../manual/install.md), [usage](../manual/usage.md), [troubleshooting](../manual/troubleshooting.md), [FAQ](../manual/faq.md) |
| [plans/](../plans/0000-template.md) | Substantial design proposals, copied from [plans/0000-template.md](../plans/0000-template.md), plus swarm/build ledgers |
| [manifests/](../manifests/chrome.json) | Un-staged MV3 manifest templates, one per browser target |
| [extension/](../extension) | Extension runtime: background entry, shared modules, content scripts, UI pages, theme, icons |
| [bridge/](../bridge) | Node bridge: native-messaging host, MCP stdio server, installer, config, logging |
| [scripts/](../scripts) | Release CLI and build automation, source setup orchestration, structural validation, link-checking and staging automation |
| [skills/](../skills/gemini-advice/SKILL.md) | OpenCode skill that teaches agents to use the Gemini MCP tools |
| [test/](../test/all) | Static checks and Node unit tests run by `test/all`; gated browser e2e lives in `test/extension.d/` |
| [.github/workflows/test.yml](../.github/workflows/test.yml) | CI: installs ShellCheck and Node.js 22, then runs `./test/all` |
| [package.json](../package.json), [CHANGELOG.md](../CHANGELOG.md) | npm scripts/version and notable changes under `[Unreleased]` |

## Extension, release and staging flow

Normal users download the self-contained Linux x64 release binary from GitHub Releases. `scripts/build-release.mjs` embeds the `extension/` tree and both manifest templates into that executable; `gemini-advice setup` unpacks them under the user's data directory and installs the native host/MCP configuration without a source clone, compiler, Node.js or npm.

`extension/` contains the source runtime tree and no `manifest.json`. Browsers load a directory containing both runtime files and a manifest, so keeping manifests under `manifests/` means nothing at rest is accidentally loadable and the browser differences stay explicit.

For source development, `npm run setup` (via [`scripts/setup.mjs`](../scripts/setup.mjs)) orchestrates staging, native host installation, OpenCode config merge and doctor. `npm run stage` combines `extension/` with a manifest template for each selected browser (`all` by default):

```text
manifests/<browser>.json + extension/**  ->  dist/<browser>/manifest.json + runtime files
```

`dist/` is gitignored generated output. Never edit or commit it. `scripts/stage.mjs` accepts a browser name (`chrome`, `firefox`, or `all`) and `--out <dir>` to stage under `<dir>/<browser>` in a scratch location outside the repository. Files named `.gitkeep` are excluded when staging.

The manifest templates register content scripts as classic scripts (no static `import`/`export`) in manifest order, in two worlds: a MAIN-world passive observer at `document_start` and an ISOLATED-world DOM driver at `document_start`. Shared content-script code is therefore loaded by manifest order, not by module imports; the unit suite compares the classic protocol subset against the ESM copy. Neither template declares web-accessible resources.

## Extension runtime

- `extension/background.js` - ES module entry Chrome loads as the MV3 service worker and Firefox loads as the event page; owns the bounded job queue, active slots/legacy `activeJob` alias, owned tab pool, request routing, soft-wait release, media-capture serialization, and durable job state.
- `extension/lib/protocol.js` - canonical wire protocol: constants (including shared wait defaults and the soft-release reason), frame validators, limits, and result-envelope helpers (approval and media sanitization included) shared by extension and bridge.
- `extension/lib/framing.js` - native-messaging length framing, chunking/reassembly, and WebSocket text-frame helpers; the bridge re-exports it.
- `extension/lib/bridge.js` - native-messaging port client for the service worker: connect and handshake (hello/welcome), frame routing, outbox, inbound slot release on cancel, and chunk reassembly; no reconnect loop.
- `extension/lib/jobs.js` - pure durable job reducer and turn state machine, including approval, parking/resume, and cancellation transitions; no DOM, browser APIs, I/O, or timers.
- `extension/lib/store.js` - durable storage: `storage.local` job snapshots/index/outbox, `storage.session` leases, `storage.sync` settings, and the IndexedDB journal/payloads.
- `extension/lib/watchdog.js` - one-shot failure deadlines backed by alarms or an injectable clock; it never reports completion success.
- `extension/lib/tabs.js` - owns the dedicated Gemini tab pool (lazy up to 3 tabs), its single unfocused window, and the purple `gemini-advice` tab group; grouped tabs are muted and non-discardable but never pinned, with pinning only as the no-tabGroups fallback.
- `extension/lib/media.js` - pure media-capture planner: sanitized `gemini-advice/<job>/<index>-<kind>.<ext>` names, media-URL allowlist, download claim and metadata tracking, size caps, and fixed capture flags; no browser APIs or timers.
- `extension/offscreen.html`, `extension/offscreen.js` - Chrome-only offscreen BLOBS document that sniffs and hashes blob-backed generated media and creates/revokes the object URLs the service worker downloads; it never touches downloads itself.

### Content scripts

- `extension/content/selectors.js` - runtime selectors and DOM helpers for the Angular/Quill and React/Lexical frontends, including tool-menu/chip identity, approval controls, Temporary Chat evidence, and media controls; loaded in the ISOLATED world only.
- `extension/content/gemini-parser.js` - StreamGenerate/WebChannel frame parser with both length conventions.
- `extension/content/gemini-main.js` - MAIN-world passive `fetch`/XHR observer and page-world bridge; never drives the UI or replays requests.
- `extension/content/protocol-content.js` - classic-script subset of the protocol, parity-tested against `extension/lib/protocol.js`.
- `extension/content/editor.js` - composer insertion ladder, block-aware readback, and the single send click in the ISOLATED world.
- `extension/content/completion.js` - turn-scoped completion predicate over positive DOM evidence and settle windows (250 ms visible foreground default, 3000 ms hidden).
- `extension/content/extract.js` - cloned assistant DOM to Markdown, citations, and media metadata (with optional live download handles for capture).
- `extension/content/attachments.js` - file attachment plumbing through the hidden file input and MAIN-world paste.
- `extension/content/gemini-isolated.js` - ISOLATED-world coordinator that owns live turn state, tool activation and Temporary Chat exit, approval reattachment, the media-capture handshake, trailing microtask mutation coalescing with lightweight streaming snapshots, per-job settle windows, and the conversation with the background worker.

### UI pages

- `extension/popup.html`, `extension/popup.css`, `extension/popup.js` - toolbar popup: bridge status, tab pool count, oldest active job plus per-job cancel list when multiple jobs run, queue/running counts, stop/kill, and open-Gemini.
- `extension/sidepanel.html`, `extension/sidepanel.css`, `extension/sidepanel.js` - operator console in Chrome's side panel or Firefox's sidebar: all active jobs with per-job cancel buttons, queue, tab pool count, result, activity.
- `extension/options.html`, `extension/options.css`, `extension/options.js` - full-tab options: connection and bridge/install diagnostics plus settings (default wait, settle window 50-3000 ms default 250, max concurrent jobs 1-3 default 3, max concurrent long jobs 1-3 default 1, default surface, opt-in media capture), with capture disabled and explained when the browser lacks the APIs; diagnostics include running jobs, concurrency limits, queued jobs and pool tabs.
- `extension/theme.css` - shared design tokens loaded first by popup, side panel and options: teal accent palette, semantic status soft backgrounds, automatic light/dark scheme values, typography, radii and elevation.
- `extension/icons/icon{16,32,48,128}.png` - Signal Bridge extension icons referenced by both templates; `extension/icons/icon.svg` - vector master used as the extension-page favicon; `extension/icons/empty-bridge.svg` - empty-state illustration used by the popup and side panel.

## Bridge

- `bridge/native-host.mjs` - native-messaging host and Unix-domain-socket broker launched by the browser; routes requests between MCP proxies and the extension, forwards soft-wait releases, and owns per-request deadlines.
- `bridge/mcp-server.mjs` - zero-dependency MCP stdio server that OpenCode spawns; exposes the six `gemini_*` tools (`ask`, `reply`, `task`, `approve`, `status`, `result`), plans the soft wait separately from the transport deadline, and forwards calls over the broker socket.
- `bridge/install.mjs` - install, uninstall, doctor, and print-id for the native host manifest, launcher, and runtime token.
- `bridge/config.mjs` - runtime directories, caps, secure path helpers, and token handling.
- `bridge/log.mjs` - structured, redacted, metadata-only logging.
- `bridge/framing.mjs` - bridge import surface for `extension/lib/framing.js`.
- `bridge/protocol.mjs` - bridge import surface for `extension/lib/protocol.js`.

## Scripts

- `scripts/release-cli.mjs` - logic compiled into the single release binary: subcommands `setup`, `doctor`, `install`, `uninstall`, `print-id`, `mcp`, `native-host`; extracts embedded extension files atomically, invokes the in-process installer/MCP/native-host and writes the binary-based OpenCode entry.
- `scripts/build-release.mjs` - maintainer build with Bun (`npm run release:build`): embeds `extension/` and both manifest templates, compiles `dist-release/gemini-advice-linux-x64`, and writes its `.sha256`. Not needed by users.
- `scripts/setup.mjs` - source-checkout setup orchestrator (`npm run setup`): stages the extension, installs the native host, merges `mcp.servers.gemini` into the OpenCode config with a timestamped `0600` backup (refusing symlinks and invalid JSON), runs doctor, and prints the browser handoff. Supports `--browser`, `--opencode-config`, `--no-opencode`, `--runtime-dir` and `--stage-out`.
- `scripts/stage.mjs` - materializes `extension/` plus one manifest template into ignored `dist/<browser>/` (or an explicit scratch `--out` outside the repository).
- `scripts/check-scaffold.mjs` - structural validator for manifests, extension tree, PNG icons, HTML/CSP and script syntax.
- `scripts/check-doc-links.py` - offline Markdown local-link checker.

## Skills and task guides

- [skills/gemini-advice/SKILL.md](../skills/gemini-advice/SKILL.md) - when and how OpenCode agents consult Gemini: the six-tool surface, Chat versus Tasks, soft-wait and approval rules, media notes, budgets, the skeptical workflow, and treating every answer as untrusted advisory output.
- [agents/skills/install.md](../agents/skills/install.md) - single copy-paste prompt and safe agent procedure for installing and verifying the whole project.
- [agents/skills/extension-development.md](../agents/skills/extension-development.md) - procedure before changing manifests, content scripts, background code, the tab pool or bridge coupling.
- [agents/skills/testing.md](../agents/skills/testing.md) - procedure before changing checks, tests or the verification harness.

## Tests

- `test/all` - aggregate runner for `test/static` and `test/unit/run`.
- `test/static`, `test/static.d/*-test.sh` - Bash static suite: layout, structural validation (including the Chrome-only offscreen permission/page pairing), Markdown links, shell syntax/lint, and tooling regressions.
- `test/static.d/base-test.sh` - shared pass/skip/fail helpers sourced by every static test.
- `test/static.d/fixtures/tooling-cases.mjs` - validator, staging, link-checker and shell-scanner regression cases against scratch copies only.
- `test/unit/run`, `test/unit/*.test.mjs` - zero-dependency `node --test` suites for attachments, completion/editor, selectors/extraction, protocol/framing, parser, native bridge, native host/MCP, watchdog/jobs, store, tabs/tab pool, installer, source setup orchestration, release CLI core, media tools and the background URL-fallback fixes.
- `test/extension.d/README.md`, `harness.mjs`, `mock-gemini.mjs`, `e2e-mock.test.mjs` - gated real-browser extension e2e harness, Gemini-shaped mock fixture and 31-scenario suite; not registered in `./test/all`.
