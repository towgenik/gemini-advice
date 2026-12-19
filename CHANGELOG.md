# Changelog

All notable changes to gemini-advice are recorded here. The format follows [Keep a Changelog](https://keepachangelog.com/) and versions follow [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added

- **Extension runtime modules:** canonical protocol with the `gemini.result.v1` envelope, `GEMINI-ADVICE/1` untrusted-advice wrapper, sanitizing and validators; native-messaging framing and chunking; native-port bridge client; durable job store with `storage.local` snapshots and an IndexedDB event journal; one-shot watchdog deadlines; and a pure job reducer/turn state machine with write-ahead submit intent, at-most-once send, `ambiguous` instead of resend, monotonic cancellation, fencing and dedupe.
- **Non-intrusive Gemini tab:** one owned Gemini tab in its own never-focused normal window, grouped on Chromium as a purple `gemini-advice` tab group. User tabs are never adopted, reordered or raised.
- **Gemini content scripts:** selector ladders for both live frontends (Angular/Quill and React/Lexical), a passive MAIN-world `fetch`/XHR observer for `StreamGenerate`, `processSession` and `batchexecute`, a turn-scoped completion predicate with settle windows and stopped/error detection, block-aware composer insertion with a single send click, cloned-DOM Markdown extraction with citations and media metadata, and DataTransfer file attachments with a MAIN-world fallback.
- **Operator UI:** toolbar popup (connection badges, active job, pause/cancel/stop-all, last result), side-panel live console (connection legs, queue, active job, result, activity), and options page (wait/settle/surface/media settings, diagnostics, native-host and MCP commands). Rendering is CSP-safe and writes dynamic text through `textContent` only.
- **Bridge:** `bridge/native-host.mjs` native-messaging host and Unix-domain-socket broker with a 0700 runtime directory, 0600 socket and token, constant-time auth, request-id remapping, per-request deadlines, chunking for Chromium's 1 MiB host-to-browser cap, typed errors and no request replay across reconnects; `bridge/mcp-server.mjs` zero-dependency MCP stdio server; shared protocol/framing modules; XDG-aware configuration; and metadata-only redacted logging.
- **MCP tools:** `gemini_ask`, `gemini_reply`, `gemini_task`, `gemini_status` and `gemini_result` (Code Mode `tools.gemini.*`), with Chat/Task/auto surfaces, soft bounded waits that return a job handle, detached jobs with paging, and compact results carrying a preview, full-answer path, citations and media paths.
- **Task surface:** `gemini_task` plus `surface:"task"|"auto"` on `gemini_ask`, agent guidance for choosing Chat versus Task, and result states for approval and parked jobs.
- **Bounded, no-hang calls:** deadlines at the MCP client, native host, service-worker watchdog and turn state machine; expiry cancels the request and returns a typed error or a partial/generating job handle; cancellation propagates; no completion polling.
- **Native-host installer:** `bridge/install.mjs` with `install`, `uninstall`, `doctor` and `print-id`. It derives the pinned Chromium extension ID from the manifest public key, writes atomically with `O_EXCL|O_NOFOLLOW`, refuses symlinks and unsafe parent directories, preserves or rotates the token deliberately, and prints the OpenCode MCP configuration.
- **Local security posture:** no TCP listener, a same-user UDS with token auth, only `https://gemini.google.com/*` host access, no `cookies`/`identity`/`webRequest`/`debugger` permissions, no secrets in storage, redacted logs, and Gemini output treated as untrusted advisory data.
- **Agent skill:** `skills/gemini-advice/SKILL.md` covering when to consult Gemini, Chat versus Task routing, bounded-wait/no-poll rules, the skeptical ASK -> AUDIT -> CHALLENGE -> TEST -> JUDGE -> STOP loop, prompt templates, budgets and output-envelope safety.
- **Unit tests:** zero-dependency `node --test` suites for protocol/envelope, framing, Gemini frame parser, completion predicate/editor, watchdog/job reducer, and durable store.

### Changed

- **Manifests (version 0.2.0):** real MV3 permissions and content scripts. Brave Origin/Chromium declares `storage`, `alarms`, `nativeMessaging`, `sidePanel`, `downloads`, `tabs` and `tabGroups`; Firefox declares the same set minus `tabGroups` and `sidePanel` and keeps `sidebar_action`. Both restrict host access to `https://gemini.google.com/*`, and the pinned Chromium `key` is committed (the private key never is).
- **Firefox is experimental:** the template is kept for parity work but is not the v1 target. `data_collection_permissions.required` is now `["websiteContent"]` (was `["none"]`) because prompts and page content leave the browser; the `.invalid` gecko ID must still be replaced before signing.
- **Blank-scaffold validator retired:** `scripts/check-scaffold.mjs` now validates the implemented tree (manifest shapes, permission allowlist, MAIN/ISOLATED content scripts, referenced files, pinned key, icon structure) instead of enforcing blank placeholders. A `manifest.json` at rest is still rejected.
- **Verification:** `./test/all` now runs the static suite and the unit suite; static checks and tooling fixtures cover the real manifests, staging, Markdown links and shell scripts. The version is kept equal across `package.json` and both manifest templates.
