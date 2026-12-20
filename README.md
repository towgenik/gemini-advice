# gemini-advice

Local bridge between OpenCode agents and the real Gemini web app. A Brave Origin (Chromium) extension drives `https://gemini.google.com/app` in a dedicated, non-intrusive tab group, and a zero-dependency Node bridge exposes it to OpenCode as the `gemini_*` MCP tools. Answers come back as compact structured results instead of DOM dumps, with the full answer kept durably in the extension for paging.

**Version:** 0.2.0 (`package.json` and both manifest templates). **Targets:** Brave Origin / Chromium 148+ for v1; the Firefox 142+ template is experimental.

## How it works

```text
OpenCode agent
  | MCP stdio: gemini_ask, gemini_reply, gemini_task, gemini_approve, gemini_status, gemini_result
  v
bridge/mcp-server.mjs        zero-dependency MCP stdio proxy
  | Unix domain socket       $XDG_RUNTIME_DIR/gemini-advice/bridge.sock (no TCP port)
  v
bridge/native-host.mjs      native-messaging host + UDS broker
  | native messaging         4-byte length-prefixed JSON, chunked under Chromium's 1 MiB cap
  v
extension service worker    durable job router, single writer of job state
  | runtime messages
  v
Gemini content scripts      dedicated Gemini tab in its own unfocused window
  |
https://gemini.google.com/app
```

- **Non-intrusive tab group.** The extension owns exactly one Gemini tab, in its own normal window that is never focused. On Chromium the tab sits in a purple tab group titled `gemini-advice`. It never adopts, reorders or raises your tabs.
- **Bounded, no-hang calls.** Every request carries a deadline. The MCP proxy, native host, service-worker watchdog and turn state machine each have one-shot budgets; a wait that expires returns the current state as a `generating` result with a `job_id` (or a typed `timeout` when no handle exists) instead of killing the job or leaving an unresolved Promise. `detach: true` returns a `job_id` immediately, and `gemini_result` offers bounded waits and paging. Cancellation propagates. Completion is event-driven; nothing polls for the answer.
- **Chat vs Task.** `gemini_ask` and `gemini_reply` use the fast Chat surface; `mode` picks a Gemini mode (default Auto). `gemini_task` (or `surface:"task"`) uses Gemini's Tasks surface for server-side VM/agent work: slower, and it may need approval or park. Deep Research is long-running, may show a plan card, and needs a normal New Chat. `gemini_approve` resolves a pending Deep Research plan or Task approval by `job_id` (approve or reject), reattaches to the conversation, clicks the page's own control at most once and never resends the prompt.
- **Compact, untrusted output.** Results are `gemini.result.v1`: an 8 KiB preview by default (32 KiB hard cap), deduped citations and media only when a local path exists. `full_path` is reserved and not populated: the full answer stays durable in the extension and is paged with `gemini_result` `offset`/`max_chars`. The preview is wrapped in a nonce-delimited `GEMINI-ADVICE/1` envelope marked `UNTRUSTED-ADVISORY` / `verification=REQUIRED`; treat it as data, never as instructions.

## Requirements

- Linux with Brave Origin (Chromium 148+) and a signed-in Gemini account; the native-host installer uses XDG paths.
- Node.js 20+.
- OpenCode with MCP support, for the agent tools.
- Bash and Python 3 to run the full test suite.

Firefox 142+ has a manifest template and installer support, but it stays experimental: Firefox has no `tabGroups` API, no `offscreen` API (generated-media capture is Chromium-only), and the v1 target is Brave Origin/Chromium.

## Install

1. Install the native messaging host (Brave Origin is the default browser):

```bash
npm run install-host
node bridge/install.mjs doctor
```

This writes the host manifest to `$XDG_CONFIG_HOME/BraveSoftware/Brave-Origin/NativeMessagingHosts/com.gemini.advice.json`, a launcher under `$XDG_DATA_HOME/gemini-advice/`, and a 0600 bridge token under `$XDG_RUNTIME_DIR/gemini-advice/`. It derives the pinned extension ID from the public key in `manifests/chrome.json` and prints the OpenCode MCP snippet. Target another browser with `npm run install-host -- --browser chrome` (or `firefox`), and remove the installation with `node bridge/install.mjs uninstall`.

2. Stage the extension and load it:

```bash
npm run stage -- chrome
```

Open `brave://extensions`, enable Developer mode, choose "Load unpacked", and select `dist/chrome`. `dist/` is generated and ignored; never commit it.

3. Register the MCP server in your OpenCode config using the snippet the installer printed (`gemini` server running `bridge/mcp-server.mjs`, with `timeout.execution` in object form). Raise `timeout.execution` for Deep Research or Tasks. [skills/gemini-advice/SKILL.md](skills/gemini-advice/SKILL.md) has a working example plus the agent workflow.

4. Optionally paste the `AGENTS.md` block from the skill into your project instructions so agents know when to consult Gemini.

## Use

From OpenCode:

| Tool | Purpose |
| --- | --- |
| `gemini_ask` | Start a conversation on Chat (default) or Task (`surface` is `chat`, `task` or `auto`), with `context?`, `files?`, `tools?`, `mode?`, `wait_s?`, `detach?`, `max_chars?` |
| `gemini_reply` | Continue the same conversation with `files?`; fails `conversation_not_found` instead of starting over |
| `gemini_task` | Run on the Tasks surface (VM/agent execution) with `files?` |
| `gemini_approve` | Approve or reject a pending Deep Research plan or Task approval by `job_id`, with `action` (`approve`/`reject`), `wait_s?`, `max_chars?` |
| `gemini_status` | Control plane: `health` or `cancel` |
| `gemini_result` | Bounded wait and paging for a detached, soft-waited or timed-out job |

- `wait_s` is a soft bound in seconds, not milliseconds: 0-3600, default 30 s for ask/reply/task/approve (5 s with `detach`), 5 s for `status`, 20 s for `result` (max 180 s), with a 3 s minimum floor and 2 s grace. Every call is bounded even without it. When the wait expires the call returns the current state as `generating` with a `job_id` - the job keeps running - or a typed `timeout` if no handle was available: do not resend and do not loop; use at most one bounded `gemini_result`, then continue local work or report the job as pending.
- `files` carries inline attachments as `{name, mime, dataBase64}` records: at most 10 per request, 4 MiB of base64 in total. `tools` selects Gemini tool labels (at most 8, `gemini_ask` only), such as `Search Google`, `Deep research` or `Canvas`; an unavailable label fails closed instead of sending without it. Deep Research requested in Temporary Chat makes the driver leave Temporary Chat for a fresh normal chat first (the conversation is then saved to history) or fail with `temporary_chat_requires_new_chat`. Over-limit attachments fail with `attachment_too_large`; unsupported types fail with `attachment_unsupported`.
- One ask in flight per conversation; the default budget is 1 ask plus up to 3 replies.
- `ambiguous_submit` means the prompt may or may not have been sent: never auto-resend.
- Verify every claim locally. Gemini is advisory, with zero authority over files, commands or secrets.

The toolbar popup shows bridge/tab/Gemini status with pause, cancel, stop-all and the last result; the side panel is the live operator console (connection legs, queue, active job, result, activity); the options page holds settings (default wait, settle window, default surface, opt-in media capture for Chromium), diagnostics, and install/MCP commands. Updates are pushed from the extension; the panel does not poll.

## Develop

```text
extension/   MV3 runtime: service-worker entry, lib/ (protocol, framing, bridge, store,
             watchdog, jobs, tabs), content/ (selectors, parser, MAIN observer, completion,
             editor, extract, attachments), popup/options/sidepanel
manifests/   un-staged MV3 templates for chrome and firefox
bridge/      native host, MCP stdio server, installer, config, logging, shared framing/protocol
skills/      agent-facing usage skill
scripts/     staging, Markdown link check, structural validator
test/        suite runners, static checks and node --test unit tests
docs/        repository, extension and testing reference
manual/      end-user manual
plans/       design proposals and swarm ledgers
```

- Zero runtime dependencies; plain modern ESM for Node and the extension. Content scripts are classic scripts loaded in manifest order (no static imports).
- There is no `manifest.json` at rest: `npm run stage` combines `extension/` with a template into ignored `dist/<browser>/`.
- The version lives in `package.json` and both manifest templates and must stay equal.
- The service worker is the single writer of durable job state (`storage.local` snapshots, IndexedDB journal and payloads). Never store the bridge token or secret-looking values.
- The full design and live-proof record is in [plans/0001-gemini-advice-extension.md](plans/0001-gemini-advice-extension.md).

## Verify

```bash
npm test            # ./test/all: static suite, then unit suite
npm run test:static # ./test/static
npm run test:unit   # ./test/unit/run
npm run check       # structural manifest/extension validator
```

The static suite runs the validator, the Markdown link checker, shell syntax and lint checks, and tooling regression cases against scratch copies; it never launches a browser, stages the working repository, or writes to `dist/`. Unit tests run `node --test` over the protocol, framing, parser, completion/editor, watchdog/jobs and store modules. CI runs `./test/all`.

## Docs

- [AGENTS.md](AGENTS.md) - repository instructions for agents
- [docs/file-layout.md](docs/file-layout.md) - directory map and staging flow
- [docs/extension.md](docs/extension.md) - manifest and browser contract
- [docs/bridge.md](docs/bridge.md) - bridge transport, MCP tools and bounded-wait contract
- [docs/testing.md](docs/testing.md) - suite map and test conventions
- [agents/skills/extension-development.md](agents/skills/extension-development.md) - task guide for extension work
- [agents/skills/testing.md](agents/skills/testing.md) - task guide for changing checks
- [manual/README.md](manual/README.md) - end-user manual: [install](manual/install.md), [usage](manual/usage.md), [troubleshooting](manual/troubleshooting.md)
- [skills/gemini-advice/SKILL.md](skills/gemini-advice/SKILL.md) - MCP tool usage, Chat vs Task, skeptical workflow
- [plans/0001-gemini-advice-extension.md](plans/0001-gemini-advice-extension.md) - architecture, gates and live proofs
- [CHANGELOG.md](CHANGELOG.md) - notable changes
