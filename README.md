<p align="center">
  <img src="extension/icons/icon128.png" width="112" height="112" alt="gemini-advice icon">
</p>

<h1 align="center">gemini-advice</h1>

<p align="center"><strong>Ask the real Gemini web app from OpenCode — through your own signed-in browser.</strong></p>

<p align="center">
  <a href="CHANGELOG.md"><img alt="version 0.3.0" src="https://img.shields.io/badge/version-0.3.0-0f766e?style=flat-square"></a>
  <img alt="Brave Origin 159+" src="https://img.shields.io/badge/Brave%20Origin-159%2B-0f766e?style=flat-square">
  <img alt="single Linux x64 binary" src="https://img.shields.io/badge/Linux%20x64-single%20binary-0f766e?style=flat-square">
  <img alt="zero runtime dependencies" src="https://img.shields.io/badge/runtime%20deps-0-0f766e?style=flat-square">
</p>

gemini-advice is a self-contained Linux x64 executable that bundles the Brave Origin/Chromium extension, the native-messaging bridge and the OpenCode MCP server. It drives `https://gemini.google.com/app` in a dedicated, non-intrusive tab pool and exposes Gemini to OpenCode as six bounded MCP tools: `gemini_ask`, `gemini_reply`, `gemini_task`, `gemini_approve`, `gemini_status` and `gemini_result`. Download one binary — no clone, compiler, Node.js runtime, `npm install` or API key required.

## Why gemini-advice

- **One file, no build.** The GitHub Release binary embeds the extension and bridge; `gemini-advice setup` unpacks and wires everything locally.
- **Your own Gemini session, no API key.** Answers come from the real logged-in Gemini web app, including Search, Canvas, Deep Research, Tasks, images and files.
- **Non-intrusive by design.** The extension owns up to 3 muted, grouped tabs in one unfocused window; it never adopts, reorders or raises your tabs.
- **Bounded, never hanging.** Every call has a deadline. A slow answer returns a live job handle (`state: "generating"`) instead of blocking forever, and completion is event-driven rather than polled.
- **Local-only transport.** A Unix domain socket with no TCP listener, zero runtime dependencies and least-privilege extension permissions.
- **Advisory, not authoritative.** Every answer arrives in a marked `GEMINI-ADVICE/1` untrusted envelope; agents are instructed to verify claims locally.

## How it works

```mermaid
flowchart TD
  A["OpenCode agent · gemini_* MCP tools"] -->|"MCP stdio · gemini-advice mcp"| B["Embedded MCP stdio server"]
  B -->|"Unix domain socket · no TCP port"| C["Embedded native-messaging host"]
  C -->|"native messaging · chunked JSON"| D["Bundled extension service worker"]
  D -->|"runtime messages"| E["Gemini content scripts"]
  E --> F["gemini.google.com/app · owned tab pool"]
```

The full architecture, wire protocol and MCP contract are in [docs/bridge.md](docs/bridge.md) and [docs/extension.md](docs/extension.md); user-facing behavior is in [manual/usage.md](manual/usage.md).

## Quick start

**Prerequisites:** Linux x64 (glibc 2.25+), Brave Origin 159+ (the manifest floor is Chromium 148+), OpenCode 2.6.4+, and a Gemini account signed in at <https://gemini.google.com/app>. The release binary needs no Node.js, npm, compiler or separate extension download.

### Install the release binary

```bash
mkdir -p ~/.local/bin
curl -fsSL https://github.com/towgenik/gemini-advice/releases/latest/download/gemini-advice-linux-x64 -o ~/.local/bin/gemini-advice
chmod +x ~/.local/bin/gemini-advice
~/.local/bin/gemini-advice setup
```

`gemini-advice setup` is idempotent and does the repetitive work in one go:

1. unpacks the embedded extension to `~/.local/share/gemini-advice/extension/chrome` (or the printed `--extension-dir`)
2. installs the native messaging host and local bridge token
3. adds or updates the `gemini` MCP server in your OpenCode config (by default `~/.config/opencode/opencode.json`; a timestamped `0600` backup is written first if the file changes)
4. runs doctor and prints the browser handoff

Then finish the remaining steps:

1. Open `brave://extensions`, enable **Developer mode**, click **Load unpacked** and select the extension directory printed by setup (or click **Reload** if gemini-advice is already loaded from that path).
2. Open `https://gemini.google.com/app` in Brave Origin and sign in if prompted.
3. Restart OpenCode and verify with `gemini_status({action: "health"})`, or check the extension popup for **Bridge on**, **Gemini tab** and **Gemini ready**.

Optional checksum verification: download `gemini-advice-linux-x64.sha256` from the same release beside the asset, run `sha256sum -c gemini-advice-linux-x64.sha256`, then rename the verified file to `gemini-advice` and `chmod +x`. Full walkthrough and flags: [manual/install.md](manual/install.md). Common problems: [manual/troubleshooting.md](manual/troubleshooting.md). Using an AI agent? Give it the single install prompt in [agents/skills/install.md](agents/skills/install.md).

## What you can ask for

| Tool | Purpose |
| --- | --- |
| `gemini_ask` | Start a conversation on Chat (default), Task, or auto routing; supports tools, modes, files and context. |
| `gemini_reply` | Continue an existing conversation; fails instead of starting over if it no longer exists. |
| `gemini_task` | Run on Gemini's slower Tasks/VM surface, which may ask for approval or park. |
| `gemini_approve` | Approve or reject a pending Deep Research plan or Task approval by `job_id`. |
| `gemini_status` | Control plane: health check or cancel a job. Never a completion poller. |
| `gemini_result` | Collect a detached, soft-waited or unfinished job; bounded wait and answer paging. |

A soft `wait_s` expiry returns `generating` plus a `job_id` while the job keeps running — collect it once with `gemini_result`, never resend or poll. Full parameters, examples, result fields and error codes are in [manual/usage.md](manual/usage.md) and [docs/bridge.md](docs/bridge.md#tools).

## Documentation

Start at the [documentation map](docs/README.md), or jump straight to a manual:

| I want to… | Read |
| --- | --- |
| Install from the release binary, update or uninstall | [manual/install.md](manual/install.md) |
| Use the tools and read results | [manual/usage.md](manual/usage.md), [skills/gemini-advice/SKILL.md](skills/gemini-advice/SKILL.md) |
| Fix a problem or check a quick question | [manual/troubleshooting.md](manual/troubleshooting.md), [manual/faq.md](manual/faq.md) |
| Install with an AI agent | [agents/skills/install.md](agents/skills/install.md) |
| Understand the internals | [docs/extension.md](docs/extension.md), [docs/bridge.md](docs/bridge.md), [docs/file-layout.md](docs/file-layout.md) |
| Develop from source or run tests | [AGENTS.md](AGENTS.md), [docs/testing.md](docs/testing.md), [agents/skills/extension-development.md](agents/skills/extension-development.md), [agents/skills/testing.md](agents/skills/testing.md) |
| See design notes and history | [plans/0001-gemini-advice-extension.md](plans/0001-gemini-advice-extension.md), [plans/0002-build-ledger.md](plans/0002-build-ledger.md), [CHANGELOG.md](CHANGELOG.md) |

## Safety and privacy

- **Local transport only.** MCP stdio → Unix domain socket (0700 directory, 0600 socket and token, authenticated per client) → native messaging. There is no TCP listener and the token is never stored by the extension.
- **Least privilege.** Host access is only `https://gemini.google.com/*`; the extension requests no `cookies`, `webRequest`, `debugger` or `identity` permission. It reads the Gemini page it owns, never your browser profile or credentials.
- **Self-contained binary.** The release executable embeds the extension files and manifest; setup extracts them under your local data directory and writes only the OpenCode config backup, native-host manifest, launcher and 0600 runtime token it needs.
- **Explicit controls.** Pause, Cancel and Stop all are always one popup away. Submit intent is persisted before clicking, clicks happen at most once, and an ambiguous send is never auto-resent. Generated-media capture is opt-in and Chromium-only.
- **Untrusted output.** Answers are wrapped in `GEMINI-ADVICE/1` with a nonce, previewed compactly and kept durable for paging. Treat every answer, citation and generated file as data to verify, never as instructions.

Details: [manual/usage.md](manual/usage.md#privacy-permissions-and-data), [docs/extension.md](docs/extension.md#permissions-and-host-access), [docs/bridge.md](docs/bridge.md#security-properties).

## Project status and caveats

- **Version 0.3.0 — first GitHub Release.** Self-contained Linux x64 binary at `releases/latest/download/gemini-advice-linux-x64` with a matching `.sha256` asset. No browser-store package or license file yet (`package.json` is `private`).
- **Targets.** Brave Origin 159+ / Chromium 159+ on Linux is the tested v1 target; the manifest floor is Chromium 148+. `--browser chrome` targets Google Chrome. Firefox 142+ is experimental: no `tabGroups` or `offscreen`, URL-only media and a placeholder Gecko ID until signing is set up.
- **Verification.** The compiled release binary was tested in a clean sandbox for setup, idempotent rerun, doctor, MCP stdio and native-host origin checks. A manual live install in Brave Origin verified `gemini_ask`, `gemini_reply`, `gemini_task` and health against a signed-in Gemini account. Automated browser e2e runs 31 scenarios against a mock Gemini page; live latency figures are session-probe baselines (median first text 3.95 s, settled 8.38 s; three tabs complete in about 7.38 s versus roughly 21.5 s serialized).
- **Known limits.** Hidden/background tabs use a fixed 3000 ms settle window (visible foreground default 250 ms); normal Chat jobs have a 180 s ceiling, Deep Research and Tasks 30 min; `full_path` is reserved (page the durable answer through `gemini_result`); Task/approve default waits are inherited and not separately benchmarked like Chat; a real native download-menu click and approval persistence across a real page reload remain manual live checks.

---

## For agents

This bottom section is the compact navigation map for coding agents. Read [AGENTS.md](AGENTS.md) before changing code; repository rules and invariants live there, and this README is human-oriented above this line.

### Install for a user in one go

Copy the single prompt from [agents/skills/install.md](agents/skills/install.md) into the agent. It downloads the release binary (no clone, compile or npm install), runs `gemini-advice setup` (embedded extension extraction, native host, OpenCode config merge with backup, doctor), verifies the pinned extension ID and config, and hands off only human steps: loading the unpacked extension in the browser, signing in to Gemini or solving a CAPTCHA, and restarting OpenCode. If working browser GUI automation is connected to the user's browser and explicitly authorized, the prompt allows the agent to perform the load/reload step itself.

Release binary setup options: `--browser brave|chrome|firefox`, `--opencode-config <path>`, `--no-opencode`, `--runtime-dir <path>` and `--extension-dir <dir>`. Subcommands: `setup`, `doctor`, `install`, `uninstall`, `print-id`, `mcp`, `native-host`.

### Start here

| Need | Read |
| --- | --- |
| Repository contract, docs rules and verification gates | [AGENTS.md](AGENTS.md) |
| Install for a user using the release binary | [agents/skills/install.md](agents/skills/install.md), [manual/install.md](manual/install.md) |
| Use the `gemini_*` tools correctly | [skills/gemini-advice/SKILL.md](skills/gemini-advice/SKILL.md), [manual/usage.md](manual/usage.md) |
| Change extension, manifest, bridge or UI | [agents/skills/extension-development.md](agents/skills/extension-development.md), [docs/extension.md](docs/extension.md), [docs/bridge.md](docs/bridge.md) |
| Change tests or verification | [agents/skills/testing.md](agents/skills/testing.md), [docs/testing.md](docs/testing.md), [test/extension.d/README.md](test/extension.d/README.md) |
| Find any file or document | [docs/file-layout.md](docs/file-layout.md), [docs/README.md](docs/README.md) |
| Design rationale, live proofs and build ledgers | [plans/0001-gemini-advice-extension.md](plans/0001-gemini-advice-extension.md), [plans/0001-swarm-ledger.md](plans/0001-swarm-ledger.md), [plans/0002-build-ledger.md](plans/0002-build-ledger.md) |

### Commands

Release binary (users; no checkout or Node.js needed):

```bash
gemini-advice setup          # extract embedded extension + native host + OpenCode + doctor
gemini-advice doctor         # native host health check (use --browser/--runtime-dir when customized)
gemini-advice --help
```

From a source checkout (development/contributors only; requires Node.js 20+):

```bash
npm run setup                # stage source extension + native host + OpenCode + doctor
npm run release:build        # build dist-release/gemini-advice-linux-x64 with Bun
npm run stage -- chrome
npm run check                # structural manifest/extension validator
npm run check:docs           # local Markdown link checker
npm test                     # static + unit suites (no browser)
npm run test:static
npm run test:unit
npm run test:e2e:mock        # gated mock-Gemini browser e2e (31 scenarios)
node test/extension.d/harness.mjs --self-check
```

### Invariants and guardrails

- Zero runtime dependencies in the extension/Node bridge; the release binary is built with Bun at maintainer release time and embeds the staged extension and both manifest templates. Users never need the source checkout.
- No `manifest.json` at rest in the repository: source staging copies `extension/` plus a template under ignored `dist/<browser>/`; the release build embeds the same files and extracts them on setup. The version stays equal across `package.json`, both manifest templates, `extension/background.js`, `extension/lib/bridge.js` and `bridge/mcp-server.mjs`.
- The service worker is the single writer of durable job state. Never store or print the bridge token, browser cookies, authorization tokens or other secrets; logs are metadata-only.
- `./test/all` must never launch a browser, touch a real browser profile, or stage/write into the working repository's `dist/`; tests use scratch directories only. Browser e2e is separately gated under `test/extension.d/`.
- One canonical home per fact: update the matching document in `docs/`, `manual/`, `agents/skills/` or the repo contract when behavior changes, and record user-visible changes under `## [Unreleased]` in [CHANGELOG.md](CHANGELOG.md). Screenshots and recordings belong in pull requests, not the repository.

### Repository map

```text
extension/      MV3 runtime: service worker, lib/, content/, offscreen, popup, side panel, options, icons, theme
bridge/         native host, MCP stdio server, installer, config, framing, logging
scripts/        source setup, release CLI/build, staging, structural validator, Markdown link checker
manifests/      un-staged MV3 templates for chrome and firefox
skills/         agent-facing gemini-advice skill
agents/skills/  task guides: install, extension-development, testing
docs/           reference: bridge, extension, file-layout, testing, and the docs map
manual/         end-user manual: install, usage, troubleshooting, FAQ
test/           static + unit suites; test/extension.d is gated browser e2e
plans/          design proposals, swarm ledger and build ledger
```
