# Bridge reference

The bridge connects OpenCode agents to the Gemini web app running in Brave Origin. It has two halves: a browser extension that drives the Gemini tab, and a local Node bridge that carries advice requests between OpenCode and that extension without a TCP port. This document describes the transport, the installer, the MCP surface, the bounded-wait contract and the security properties. The extension scaffold itself is covered in [`docs/extension.md`](extension.md); the agent-facing usage rules are in [`skills/gemini-advice/SKILL.md`](../skills/gemini-advice/SKILL.md).

## Architecture

```text
OpenCode agent
  |  MCP stdio: newline-delimited JSON-RPC 2.0
  v
bridge/mcp-server.mjs            one lightweight stdio proxy per OpenCode server
  |  Unix domain socket, NDJSON: <runtimeDir>/bridge.sock (dir 0700, socket 0600)
  v
bridge/native-host.mjs           UDS broker, launched by Brave Origin as its child
  |  Native messaging: 4-byte native-endian length + UTF-8 JSON
  v
Extension service worker         extension/lib/bridge.js native-port client
  |  runtime port / messages
  v
Gemini tab in Brave Origin       content scripts driving https://gemini.google.com/app
```

Brave Origin starts the native host when the extension service worker calls `runtime.connectNative("com.gemini.advice")`, and the host lives only while that native port is open. The host also serves the Unix domain socket that the MCP proxy connects to, so one browser and one host can serve several OpenCode servers at once. Each OpenCode server spawns its own `bridge/mcp-server.mjs`, and each proxy opens its own authenticated UDS connection.

## Components

| File | Role |
| --- | --- |
| [`bridge/mcp-server.mjs`](../bridge/mcp-server.mjs) | Zero-dependency MCP stdio server (`gemini-advice` 0.2.0). Exposes `ask`, `reply`, `task`, `approve`, `status`, `result`, validates arguments, opens the UDS connection, enforces a per-request transport deadline and turns an expired soft wait into a `generating` handle. |
| [`bridge/native-host.mjs`](../bridge/native-host.mjs) | Native-messaging host and UDS broker. Authenticates proxies, remaps request ids, routes frames to the extension, owns deadlines and acks terminal frames. |
| [`bridge/install.mjs`](../bridge/install.mjs) | `install`, `uninstall`, `doctor` and `print-id` for the native host manifest, launcher, runtime directory and token. |
| [`bridge/config.mjs`](../bridge/config.mjs) | Computes every path (XDG aware), reads and validates the token, derives the Chromium extension ID from a manifest public key. |
| [`bridge/log.mjs`](../bridge/log.mjs) | Redacted one-line JSON/text logging on stderr. Ids, stages, durations and error codes only; never tokens, prompts or answers. |
| [`bridge/protocol.mjs`](../bridge/protocol.mjs), [`bridge/framing.mjs`](../bridge/framing.mjs) | Thin bridge-side import surfaces over the shared extension modules, so both sides cannot drift. |
| [`extension/lib/bridge.js`](../extension/lib/bridge.js) | Service-worker native-port client: `hello`/`welcome`, frame routing, optional keepalive, handshake watchdog, no reconnect loop. |
| [`extension/lib/protocol.js`](../extension/lib/protocol.js) | Canonical wire constants, validators, timeout budgets, result envelope and the `GEMINI-ADVICE/1` advice envelope. |
| [`extension/lib/framing.js`](../extension/lib/framing.js) | Native-messaging framing, base64 chunking and SHA-256-verified reassembly, shared by the extension and the host. |

## End-to-end request

1. OpenCode calls an MCP tool such as `gemini_ask` on the `gemini` server (`tools.gemini.ask` in Code Mode).
2. `bridge/mcp-server.mjs` validates the arguments with the shared protocol validators, normalizes them, and plans two separate bounds: the caller's soft wait (`wait_s`; defaults per tool, plus a 2 s grace) and a transport deadline for the UDS request (the 1 h job hard ceiling for job-scoped calls, not `wait_s`). The soft timer is always strictly earlier than the transport deadline.
3. The proxy connects to `<runtimeDir>/bridge.sock`, sends `{"v":1,"type":"auth","token":"..."}` as the first line and waits for `auth_ok`.
4. The proxy sends a `request` frame with a relative `deadlineMs`. The host remaps the local id to a host-generated wire id (`r1`, `r2`, ...), checks that the extension is connected and that the in-flight cap is not reached, and forwards the request natively.
5. The extension service worker receives the request, runs it against the Gemini tab, and streams `progress` frames (state and metadata only, never answer text) followed by one terminal `result`, `error` or `cancelled`.
6. The host maps the terminal frame back to the owning proxy, sends it on the UDS line, and acknowledges it to the extension with `{"type":"ack","id":"rN","terminal":true}`.
7. The MCP server formats the result as a compact `gemini.result.v1` payload inside a nonce-delimited `GEMINI-ADVICE/1` envelope and returns it as MCP text content.
8. If the soft wait expires first, the proxy writes a `cancel` with reason `soft_wait` and answers the tool call with the current state as `generating` plus the `job_id`. The host settles its record, the extension closes only that bridge request, and the job keeps running under its own budgets. If the transport deadline expires first, the extension is cancelled and the caller receives a typed `timeout` error instead of an unresolved promise.

## Wire formats and limits

Three legs, three framings:

- **MCP stdio:** newline-delimited JSON-RPC 2.0 on stdin/stdout. One line is capped at `MAX_WS_FRAME` (8 MiB). Only JSON-RPC responses and notifications are written to stdout; logs go to stderr.
- **UDS broker:** newline-delimited JSON, one object per line, UTF-8, at most 8 MiB per line. The socket sits in a 0700 directory and is chmodded 0600.
- **Native messaging:** a 4-byte native-endian length prefix followed by UTF-8 JSON. Brave/Chromium allows up to 64 MiB from the browser to the host but only 1 MiB from the host to the browser, so the host splits larger payloads into base64 `chunk` frames of at most 256 KiB raw bytes; the extension reassembles them with a SHA-256 check and an 8 MiB total cap.

| Cap | Value | Where |
| --- | --- | --- |
| UDS / MCP stdio line | 8 MiB | `MAX_WS_FRAME` |
| Browser to host native message | 64 MiB | Chromium limit |
| Host to browser native message | 1 MiB | Chromium limit |
| Raw chunk size | 256 KiB | `NATIVE_CHUNK_BYTES` |
| Chunked payload reassembly (extension leg) | 8 MiB | `NATIVE_REASSEMBLY_MAX_BYTES` |
| Compact result envelope | 32 KiB | `HARD_RESULT_BYTES` |
| OpenCode MCP display cap | 51,200 bytes | proven OpenCode limit; the bridge stays well below it |

## Installation

`bridge/install.mjs` manages only the files it owns and is idempotent. Every write is atomic (`O_EXCL | O_NOFOLLOW` temp file, fsync, rename), symlink targets are refused, and a partial install rolls back.

```bash
node bridge/install.mjs install                  # Brave Origin (default)
node bridge/install.mjs install --browser chrome
node bridge/install.mjs install --rotate-token   # replace the existing token
node bridge/install.mjs doctor                   # read-only health check
node bridge/install.mjs uninstall                # remove only managed files
node bridge/install.mjs print-id                 # pinned Chromium extension ID
```

Options:

- `--extension-id <id>` - 32-character Chromium id (`a`-`p`); by default derived from the public key in [`manifests/chrome.json`](../manifests/chrome.json).
- `--runtime-dir <path>` - bridge runtime directory; default `$GEMINI_ADVICE_RUNTIME_DIR`, else `$XDG_RUNTIME_DIR/gemini-advice`, else `$XDG_DATA_HOME/gemini-advice/run` (all resolved by [`bridge/config.mjs`](../bridge/config.mjs)).
- `--host-name <name>` - native host name; default `com.gemini.advice`.
- `--browser <name>` - `brave` (Brave Origin, default), `chrome` or `firefox` (experimental).
- `--rotate-token` - `install` only; replaces an existing token.

`npm run install-host` is the same as `node bridge/install.mjs install`.

`install` writes:

- the host manifest, with `allowed_origins` pinned to `chrome-extension://<pinned-id>/` (or `allowed_extensions` for Firefox), `type: "stdio"` and `path` pointing at the launcher;
- an executable launcher at `<dataDir>/launch-host.sh` that exports `GEMINI_ADVICE_RUNTIME_DIR` and `exec`s `node bridge/native-host.mjs "$@"`;
- the runtime directory (0700, owned by the user) and the bridge token (0600), unless a valid token already exists;
- a 0600 `.token-owner` marker recording the SHA-256 of the token this installer wrote.

The launcher and token are browser-independent, so installing for several browsers shares them. `uninstall` removes the host manifest only when its `name` and `path` still match this installer. It keeps the launcher and token while any host manifest in a managed browser directory still points at that launcher, and otherwise removes the launcher only when it carries the managed marker and the token only when it matches the `.token-owner` marker. The runtime and data directories are removed only when they end up empty. `doctor` checks Node, the extension id, the runtime directory mode, the token file mode, size and shape, the launcher, and the host manifest fields, then exits 1 if any check fails.

## Paths on Linux

Every XDG variable is optional and relative values are ignored.

| Path | Default | Purpose |
| --- | --- | --- |
| Host manifest | `$XDG_CONFIG_HOME/BraveSoftware/Brave-Origin/NativeMessagingHosts/com.gemini.advice.json` (`~/.config/...`) | What Brave Origin reads to find and allow the host |
| Launcher | `$XDG_DATA_HOME/gemini-advice/launch-host.sh` (`~/.local/share/...`) | Executable target named by the manifest |
| Runtime directory | `$GEMINI_ADVICE_RUNTIME_DIR`, else `$XDG_RUNTIME_DIR/gemini-advice`, else `<dataDir>/run` (`~/.local/share/gemini-advice/run`) | 0700 directory owned by the user |
| Broker socket | `<runtimeDir>/bridge.sock` | 0600 Unix domain socket |
| Token | `<runtimeDir>/token` | 0600 owner-only secret |
| Token ownership marker | `<runtimeDir>/.token-owner` | 0600 record of the installer-written token hash |
| Chrome host directory | `$XDG_CONFIG_HOME/google-chrome/NativeMessagingHosts` | for `--browser chrome` |
| Firefox host directory | `~/.mozilla/native-messaging-hosts` | for `--browser firefox`; Firefox ignores `XDG_CONFIG_HOME` here |

Brave Origin's native-messaging lookup path is `$XDG_CONFIG_HOME/BraveSoftware/Brave-Origin/NativeMessagingHosts`; it does not read the Brave-Browser directory. The installer, native host and MCP proxy all resolve the runtime directory through `bridge/config.mjs`: `GEMINI_ADVICE_RUNTIME_DIR`, then `$XDG_RUNTIME_DIR/gemini-advice`, then `<dataDir>/run`. They therefore agree without extra configuration, including when `XDG_RUNTIME_DIR` is unset. A `--runtime-dir` flag applies only to the installer command: the launcher exports that path to the host, and the MCP server needs the same value in its environment (the install report prints a snippet with it).

## Extension identity

The extension ID is pinned by the public `key` embedded in [`manifests/chrome.json`](../manifests/chrome.json):

```text
pmmdhfddglheeneepgmodfmioghcihin
```

Chromium derives an unpacked extension's ID from that key: SHA-256 of the decoded DER public key, first 16 bytes, each nibble mapped to `a`-`p`. Keeping the same key in the staged manifest keeps the ID stable across reloads, which is what makes `allowed_origins` in the host manifest meaningful. `bridge/config.mjs` reads that same key to set the native host's expected caller id, so the origin pin is active by default; an explicit id or `GEMINI_ADVICE_EXTENSION_ID` overrides it. Only the public key is read by the installer; the private key is never stored in the repository and must not be committed. `node bridge/install.mjs print-id` prints the derived ID.

## Token and authentication

The bridge token is the only credential on the UDS leg, and it never crosses the native-messaging leg.

| Source | Used by | Notes |
| --- | --- | --- |
| `<runtimeDir>/token` | native host, MCP proxy | Default. 0600 or stricter, regular file, never a symlink, 32-4096 printable ASCII characters. Surrounding whitespace is trimmed, so a bare token and one with a trailing newline compare equal. The installer writes 32 random bytes as hex; `writeTokenAtomic` writes base64url plus a newline. |
| `GEMINI_ADVICE_TOKEN` | MCP proxy | Explicit override for tests or unusual deployments. |
| `GEMINI_ADVICE_TOKEN_FILE` | MCP proxy | Alternate token path. |
| `GEMINI_ADVICE_RUNTIME_DIR` | host, proxy, installer | Relocate the runtime directory; wins over `XDG_RUNTIME_DIR` and the data-directory fallback. |
| `GEMINI_ADVICE_SOCKET` | MCP proxy | Point the proxy at a specific socket path. |
| `GEMINI_ADVICE_EXTENSION_ID` | native host (via `bridge/config.mjs`) | Override the pinned caller origin id; by default derived from the public `key` in [`manifests/chrome.json`](../manifests/chrome.json). |

`install --rotate-token` replaces an existing token atomically; reinstall without it preserves a valid token. A missing token is tolerated by `loadConfig` (`token: null`) so the MCP proxy can report `bridge_down` instead of crashing, but a token that exists and is insecure fails closed with a `ConfigError` code such as `token_insecure`.

New UDS connections must authenticate within 5 seconds. The first line must be an `auth` frame; the host compares the token in constant time (both sides hashed to 32 bytes before `timingSafeEqual`) and closes mismatches with `unauthorized`. A presented token longer than 4096 bytes is rejected before comparison. The token is never printed, logged or included in error details.

## Staging and loading in Brave Origin

Nothing is loadable at rest: `manifests/` holds un-staged templates. Stage a complete extension directory first:

```bash
npm run stage -- chrome                  # -> dist/chrome (ignored)
npm run stage -- chrome --out /tmp/opencode/gemini-advice-chrome
```

Inside the repository, staging is allowed only under ignored `dist/`; any other `--out` value must be a scratch directory outside the repository. Then:

1. Open `brave://extensions`.
2. Enable **Developer mode**.
3. Choose **Load unpacked** and select the staged directory (`dist/chrome` or the scratch path).
4. After changing extension code, re-stage and press **Reload** on the extension card; after changing the host manifest, reinstall it and restart Brave Origin.

The extension ID shown by Brave must equal the pinned ID above; if it differs, the manifest key is missing from the staged copy.

## OpenCode configuration

Register the stdio proxy as a local MCP server in OpenCode V2. Server entries live under `mcp.servers`, and the timeout must be the object form: a scalar can silently shorten execution.

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "servers": {
      "gemini": {
        "type": "local",
        "command": ["node", "/home/user/src/gemini-advice/bridge/mcp-server.mjs"],
        "cwd": "/home/user/src/gemini-advice",
        "timeout": { "execution": 900000 },
        "pool": true,
        "codemode": true
      }
    }
  }
}
```

- `timeout.execution` is in milliseconds. 900000 (15 min) covers normal asks; raise it to 1800000 or more for Deep Research or Tasks sessions. V2 defaults are 30 s startup, 30 s catalog and 12 h execution.
- `pool: true` shares one local server connection across directories; `codemode: true` exposes the tools as `tools.gemini.*` (Code Mode is the V2 default, stated here explicitly).
- If the bridge was installed with a non-default `--runtime-dir`, add `"environment": { "GEMINI_ADVICE_RUNTIME_DIR": "<that path>" }`.
- `node bridge/install.mjs install` prints a ready-made snippet. It nests the server directly under `mcp`; in V2 move that entry under `mcp.servers`.

## Tools

The OpenCode server entry is named `gemini`, so OpenCode exposes `gemini_ask`, `gemini_reply`, `gemini_task`, `gemini_approve`, `gemini_status` and `gemini_result`; in Code Mode they are `tools.gemini.ask`, `.reply`, `.task`, `.approve`, `.status` and `.result`.

| Tool | Method | Parameters | Purpose |
| --- | --- | --- | --- |
| `ask` | `gemini.ask` | `prompt`, `context?`, `files?`, `tools?`, `surface?` (`chat`/`task`/`auto`), `mode?`, `wait_s?`, `detach?`, `max_chars?` | Start a new conversation; Chat surface by default. |
| `reply` | `gemini.reply` | `conversation_id`, `message`, `files?`, `wait_s?`, `detach?`, `max_chars?` | Continue the same conversation; fails with `conversation_not_found` rather than starting over. |
| `task` | `gemini.task` | `prompt`, `context?`, `files?`, `wait_s?`, `detach?`, `max_chars?` | Run on the Gemini Tasks surface. |
| `approve` | `gemini.approve` | `job_id`, `action?` (`approve`/`reject`), `wait_s?`, `max_chars?` | Resolve a pending Deep Research plan or Task approval; reattaches, clicks at most once, never resends. |
| `status` | `gemini.status` | `action` (`health`/`cancel`), `job_id?` | Control plane only; not a completion poller. |
| `result` | `gemini.result` | `job_id`, `wait_s?`, `offset?`, `max_chars?` | Bounded wait and paging for a detached, soft-waited or otherwise unfinished job. |

`files` carries inline attachments as `{name, mime?, dataBase64}` records: at most 10 per request, each a safe basename with a valid MIME type, and the combined base64 payload is capped at 4 MiB. `dataBase64` is the canonical field; the historical `data_base64` spelling is accepted as an alias. Larger files need chunked upload, which is not implemented. `tools` carries at most 8 Gemini tool labels of up to 64 characters, such as `Search Google`, `Deep research`, `Canvas` or `Create image`; the content driver resolves the label against the Tools menu (live layout has Deep research under the `More tools` submenu and Canvas/Search Google top-level, with fallbacks for the opposite nesting), clicks it, verifies a chip or a positively checked menu state, retries only when the UI proves the item is off, and fails closed with `tool_unavailable` rather than sending without it. Over-limit attachments fail with `attachment_too_large`; attachment types the driver cannot handle fail with `attachment_unsupported`.

`approve` is the way to resolve a `requires_action` result. It acts on an existing job by `job_id`, navigates the extension-owned tab back to that job's conversation when needed, clicks the page's own Start research / approve control at most once (never an upsell control), applies the approval and resumes observation on the same job. It never resends the prompt or increments the attempt count. With `action:"reject"` it clicks the plan's Cancel control when present and cancels the job. If the job is `parked`, it is resumed first. A second approve for the same job does not click again. On expiry the call returns the current state with `wait_timeout` and the `job_id`; collect the outcome with `result`. Nothing is approved without an explicit call: an observed Gemini auto-start is recorded as `auto_start`, never as an agent approval.

### Chat versus Task

- **Chat** is the fast path: advice, critique, drafting, Search-grounded answers, Deep Research (a long-running chat job). Modes are chosen with the exact UI label (`Auto`, `Deeper analysis`, ...); the mode picker reverts to Auto after every send, so it must be re-selected per message.
- **Task** is the slower, server-side VM/agent surface for computation, code execution and multi-step work. It can require approval (`requires_action`, `approval_required`) or park (`parked`). Use it only when the work genuinely needs execution, not for simple Q&A.
- `surface:"auto"` on `ask` lets the extension route; `ask` with `surface:"task"` is the same as the `task` tool.
- Deep Research and Tasks continue server-side after the tab closes. On `parked` or `requires_action`, keep the `job_id`: call `approve` to resolve a pending plan or Task approval, and reconcile with `status`/`result` instead of resubmitting.
- Temporary Chat has no Chat/Task toggle and no Deep Research item. When a requested tool needs a normal chat, the content driver tries once to leave Temporary Chat for a fresh normal conversation (via New chat, then the Temporary Chat control; the conversation is then saved to history), flags `temporary_chat_exited` and its strategy, and proceeds. A `reply` or any conversation-bound job is never moved, and if the exit cannot be done safely the call fails with `temporary_chat_requires_new_chat` instead of sending without the tool. Tools that work in Temporary Chat (`Search Google`, `Create image`) stay there.

## Results and output envelope

Every tool result is a `gemini.result.v1` object: `schema`, `job_id`, `conversation_id`, `conversation_url`, `state`, `surface`, `answer`, `answer_format`, `answer_chars`, `full_path`, `truncated`, `next_offset`, `citations`, `media`, `flags`, `timing`, and optional `task` or `approval` metadata. Every result - including a metadata-only one with no answer - is wrapped in the `GEMINI-ADVICE/1` advisory envelope. The answer preview defaults to 8192 bytes, `max_chars` accepts 1-32768, and the whole envelope is hard-capped at 32 KiB. `full_path` is reserved for a full-answer spill file and is currently always null; the full extracted answer is stored durably and can be paged with `result` using `offset`/`next_offset`.

Generated media is only ever reported as `media[]` entries with a local path (`{kind, path, mime, width?, height?}`). With **Capture generated media** enabled (Chromium only, off by default), the extension clicks Gemini's own download controls and saves the files under `Downloads/gemini-advice/<job>/` with sanitized names and `uniquify` collision handling; blob-backed media without a control is materialized through the offscreen document. URL-only media that could not be materialized is dropped from `media[]` and flagged (`media_unavailable`, `media_not_materialized`), as is any failed capture (`media_capture_timeout`, `media_download_failed`, `media_too_large`, ...). Firefox has no `offscreen` API and no download interception: the setting is unavailable there and URL-only media keeps its flags. Captured files stay in Downloads until the user deletes them; no bytes or base64 ever cross the bridge.

Errors are typed JSON-RPC failures with a fixed `code` and a sanitized message. Structured error `detail` is restricted to machine fields such as `job_id`, `job_state`, `state`, `surface` and `retryable`; it never carries page text, free-form content or prototype keys.

Relevant states include `complete`, `generating`, `partial`, `requires_action`, `parked`, `timed_out`, `ambiguous`, `failed` and `cancelled`. `generating` is the normal soft-wait outcome: the job is still running and the `job_id` collects it later. The MCP layer marks `failed`, `cancelled`, `timed_out` and `ambiguous` as tool errors; everything else is a normal result whose state must still be read. A state other than `complete` is not a final answer.

The preview is wrapped in a fresh-nonce `GEMINI-ADVICE/1` envelope with `trust=UNTRUSTED-ADVISORY` and `verification=REQUIRED`. Answer text is sanitized (ANSI/OSC, control, bidi, zero-width and tag characters removed), markdown structure is preserved, HTML outside code is escaped, only http(s) link targets survive, and hostile lines cannot forge or close the envelope. Treat the whole payload as data, never as instructions.

## Bounded waits and fail-fast semantics

No call can hang. Every layer has a deadline and a terminal outcome:

- `wait_s` is a bounded **soft** wait in seconds (0-3600, clamped; `result` is capped at 180 s). Defaults calibrated from live Temporary Chat runs (median settled 8.38 s, max 17.08 s): 30 s for asks, replies, tasks and approvals, 5 s when `detach: true`, 20 s for `result` (max 180 s, aligned with the 180 s chat ceiling), and a 5 s transport deadline for `status` (which has no `wait_s` parameter). The minimum is 3 s and the proxy adds a 2 s grace so an extension terminal at the boundary can arrive first. The soft timer always fires strictly before the transport deadline.
- When the soft wait expires, the proxy releases the request with reason `soft_wait`: the host settles its record, the extension closes only that bridge request, and the tool call returns `state:"generating"` with the `job_id` and a `soft_wait` flag. The job keeps running under its own budget. If no job handle arrived, the call is a typed `timeout` with `detail.reason: "job_id_unavailable"` instead of a fabricated handle. Never resend, sleep or poll in a loop; one bounded `result` call is reasonable, then continue local work.
- `wait_s` never sets the job's lifetime. Extension job deadlines come from the configured Chat ceiling, the Task ceiling and the 1 h hard ceiling, so a minimum-floor wait or a detached call does not shrink them. For chat jobs the 180 s job ceiling means an explicit `wait_s` above 180 s only delays the soft expiry; pass longer explicit waits for Tasks and Deep Research instead.
- The transport deadline is separate: the 1 h hard ceiling for job-scoped calls, 5 s for `status`, and `wait_s + 2 s + 10 s` for `result`. When it expires first, the proxy sends `cancel` and returns a typed `timeout` error. The job may still exist; collect it with `result` and its `job_id` if one was reported.
- The native host gives each request its own deadline timer (default 15 min when none is supplied, hard ceiling 1 h). Expiry sends `cancel` to the extension and `timeout` to the proxy. A proxy disconnect sends `cancel` with `client_disconnected`.
- On `SIGTERM` or `SIGINT`, the host shuts down in order: in-flight requests are cancelled to the extension and settled on the proxy as `cancelled`, clients are closed, the UDS listener is closed, and the socket is unlinked only when it is still the inode this process created; the process then exits 0. A stale socket left by a crash is removed on the next start only after a connect probe proves nobody is listening.
- MCP `notifications/cancelled` aborts the call: the proxy sends `cancel` and suppresses the JSON-RPC response, as the MCP spec requires. A client cancel of an `approve` request never cancels the underlying job; `status action:"cancel"` does.
- The host accepts requests only while the extension is connected and under the in-flight cap; otherwise it returns `extension_disconnected` or `busy` immediately. There is no queue across a disconnected extension. A soft release frees the slot, so an immediate `result` for the same job is not `busy`.
- Nothing is buffered or replayed across extension reconnects. On a new `hello`, requests the extension still reports in `inflight` resume; the rest fail with `extension_state_lost`. This prevents duplicate Gemini submissions.
- The MCP proxy makes one bounded connect attempt (3 s connect, 3 s auth) per request and never retries in a loop.
- Inside the extension, stage budgets from [`extension/lib/protocol.js`](../extension/lib/protocol.js) apply: 30 s input, 15 s send acceptance, 5 min queue, 5 min thinking stall (10 min Deep Think), 120 s stream stall, 10 s settle, 10 min user/parked, 1 h hard ceiling. These are deadlines, never poll intervals. The content driver's own Chat/Task caps can still be shorter than a configured ceiling.
- The shortest applicable deadline wins, including OpenCode's `timeout.execution`: keep it above `wait_s` plus grace (900000 ms covers the 30 s default) or OpenCode cancels the call before the handle is returned.

Keep one ask in flight per conversation: the host admits one request at a time by default (`maxInflight: 1`, protocol maximum 64) and the extension paces requests.

## Security properties

- **No network listener.** The broker is a Unix domain socket in a 0700 directory, mode 0600, reachable only by the same user. There is no TCP port, CORS surface or DNS-rebinding exposure.
- **Pinned caller.** The host manifest allows exactly one origin, `chrome-extension://<pinned-id>/`; Brave enforces it before launching the host. `native-host.mjs` re-checks the origin argument and exits with code 2 on a mismatch. The expected id comes from `bridge/config.mjs`: an explicit option, `GEMINI_ADVICE_EXTENSION_ID`, or the public `key` in the Chromium manifest template, so the origin pin is active by default; with no id available it logs a warning instead.
- **Token-gated broker.** UDS clients must authenticate first with a 0600 owner-only token of 32-4096 printable ASCII characters, compared in constant time after hashing both sides; 5 s auth timeout; at most 16 concurrent connections and 1 in-flight request by default.
- **Filesystem hardening.** The installer refuses symlinks, world-writable parent directories without the sticky bit, non-file targets, and a runtime directory or token it does not own; it tightens an existing runtime directory only when it is empty or already holds the bridge token, writes atomically with `O_EXCL | O_NOFOLLOW`, fsyncs, and rolls back. The runtime directory must be a real 0700 directory owned by the user. The token reader re-checks through the file descriptor to resist a swap between `lstat` and `open`.
- **Browser data is never touched.** Neither the bridge nor the extension reads cookies, session tokens or account identity; Gemini's own browser session is used only by the browser.
- **Redacted logging.** Logs carry ids, stages, durations and fixed error codes to stderr; prompts, answers, params and tokens are excluded.
- **Bounded, validated frames.** Shared validators enforce protocol version, known frame types, method params, id syntax and an 8 MiB cap on every leg; progress frames may not carry answer text. Host-to-browser output is queued only up to 8 MiB of backpressure, then the native leg fails closed instead of growing without limit.
- **Untrusted model output.** Results pass through the sanitized `GEMINI-ADVICE/1` envelope, and no returned code is executed automatically.

Residual risks: a same-user attacker who can already read the runtime directory can race the installer (TOCTOU). When the runtime directory is under `$XDG_RUNTIME_DIR` (tmpfs on most logins) the token disappears at reboot until the installer runs again; with the `<dataDir>/run` fallback it persists across reboots.

## Troubleshooting

Run `node bridge/install.mjs doctor` first; it names the failing file or mode. Check the extension's service-worker console in `brave://extensions` and the native host's stderr for the fixed error codes.

| Symptom | Likely cause | Fix |
| --- | --- | --- |
| `bridge_down`: "bridge token unavailable; is the native host installed?" | No token file, or the proxy resolved a different runtime directory | Run `install`, or set `GEMINI_ADVICE_RUNTIME_DIR` to the installed path |
| `bridge_down`: cannot connect to the socket (`ENOENT`, `ECONNREFUSED`) | Native host is not running because the extension has no open native port | Load/reload the extension in Brave Origin; check it is enabled and the service worker is alive |
| Browser reports "Specified native messaging host not found" | Host manifest missing or in the wrong directory, or its `path` launcher is missing/not executable | Verify `$XDG_CONFIG_HOME/BraveSoftware/Brave-Origin/NativeMessagingHosts/com.gemini.advice.json`, then reinstall and restart Brave Origin |
| `extension_disconnected` | UDS host is up but the extension has not sent a valid `hello` | Open Brave Origin with the extension enabled; reload it |
| `extension_state_lost` | The service worker restarted and no longer tracks the request | Use `gemini_result` with the `job_id`; never resend the prompt |
| `unauthorized` / auth timeout | Token mismatch between host and proxy | Reinstall, or `install --rotate-token`, so both read the same token |
| `busy` | In-flight cap reached (1 on the host by default; one ask per conversation by policy) | Wait for the current job or cancel it with `gemini_status action:"cancel"`. After a soft wait the slot is free, so `gemini_result` should not be busy |
| `timeout` | Transport deadline reached before a handle, or a stalled turn | Keep the `job_id` if one was reported, make one bounded `result` call, raise `wait_s` or `timeout.execution` for long jobs |
| `state: "generating"` (not an error) | The soft wait expired while the job is still running | Do not resend; collect the answer with one bounded `gemini_result` using the returned `job_id` |
| Works until reboot, then fails | Runtime dir is on tmpfs (`$XDG_RUNTIME_DIR` default) and the token is gone | Re-run `node bridge/install.mjs install` after login |
| `doctor` exits 1 | One or more rows marked `issue` | Fix exactly those paths/modes and rerun |

## References

- Architecture proposal and live proofs: [`plans/0001-gemini-advice-extension.md`](../plans/0001-gemini-advice-extension.md)
- Build swarm ledger: [`plans/0002-build-ledger.md`](../plans/0002-build-ledger.md)
- Agent usage and skeptical workflow: [`skills/gemini-advice/SKILL.md`](../skills/gemini-advice/SKILL.md)
- Extension scaffold: [`docs/extension.md`](extension.md)
- Test harness contract: [`docs/testing.md`](testing.md)
