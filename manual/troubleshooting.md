# Troubleshooting

Work from the top: check the bridge, then the extension, then Gemini itself. The Options page (Refresh status / Refresh diagnostics) and the toolbar popup show the same state in a friendlier form than an agent's error. Other chapters: [Manual](README.md), [Install](install.md), [Usage](usage.md), [FAQ](faq.md).

Commands below assume the release binary is at `~/.local/bin/gemini-advice`; use its actual path if you installed it elsewhere.

## First checks

```bash
~/.local/bin/gemini-advice doctor
# Chrome or Firefox:
# ~/.local/bin/gemini-advice doctor --browser chrome
# ~/.local/bin/gemini-advice doctor --browser firefox
```

Re-running `~/.local/bin/gemini-advice setup` with the same flags repairs the extracted extension, native host, runtime token and OpenCode MCP entry in one idempotent pass. Then:

- Popup badges: **Bridge on** means the local bridge is connected; **Gemini tab** means at least one owned Gemini tab is attached (hover for the owned tab-pool count); **Gemini ready** means Gemini is signed in and usable.
- Options → Diagnostics: bridge state, extension ID, version, native host path, active jobs (with running/max, long-lane cap, queued jobs and pool tab count) and last error.
- `opencode mcp list` should show `gemini connected` once OpenCode has started the MCP server.
- `gemini_status` with `action: "health"` from an agent gives the same picture in text (including active-job count/limit, queue length and pool tabs).

## The native host is not found

Symptoms: `bridge_down`, "Bridge off", a doctor report with `host manifest is missing`, or the extension never reconnects.

The host manifest must be at:

- Brave Origin: `~/.config/BraveSoftware/Brave-Origin/NativeMessagingHosts/com.gemini.advice.json`
- Google Chrome: `~/.config/google-chrome/NativeMessagingHosts/com.gemini.advice.json`
- Firefox: `~/.mozilla/native-messaging-hosts/com.gemini.advice.json`

Checks:

1. Run `~/.local/bin/gemini-advice doctor` with your browser/runtime flags and fix every `issue` line by re-running `~/.local/bin/gemini-advice setup` with the same flags.
2. Make sure the browser and setup see the same `HOME` and `XDG_CONFIG_HOME`. A browser started by a desktop launcher can have a different environment than your terminal; if they differ, run setup from the same environment or restart the browser from that shell.
3. Compare the extension ID on `brave://extensions` with `~/.local/bin/gemini-advice print-id`. If they differ, the loaded extension is not from the release build: remove it and load the extension directory setup printed again (for Chrome/Firefox, use its browser-specific directory/manifest).
4. If you moved `gemini-advice` to a different path, run `~/.local/bin/gemini-advice setup` from the new path: the launcher and OpenCode command contain absolute paths. Doctor reports a launcher mismatch if the binary moved.
5. If you rebooted or logged out, re-run `~/.local/bin/gemini-advice setup` with the same flags you originally used: the default runtime directory under `/run` is cleared and a bare command may target a different browser or path.
6. If `XDG_RUNTIME_DIR` is unset (unusual), use an explicit persistent `--runtime-dir` in setup; it writes the same path into the launcher and OpenCode environment.

## The extension is not connected

Symptoms: "Bridge off", `extension_disconnected`, "Receiving end does not exist", or the popup shows an error instead of status.

1. Reload the extension on `brave://extensions` (circular arrow), then reload the Gemini tab.
2. Confirm the MCP server entry in OpenCode has `command` `[~/.local/bin/gemini-advice, "mcp"]`, `cwd` the binary's directory, and `environment.GEMINI_ADVICE_RUNTIME_DIR` matching the runtime directory from setup/doctor. `timeout` must be an object, not a number.
3. Restart OpenCode so it starts the MCP server.
4. Check that setup was run for the browser you actually use (`--browser brave` is the default; use `--browser chrome` or `--browser firefox` if that is your target).

## The Gemini tab group is hidden

The extension opens its own normal window with an owned Gemini tab pool (up to 3 tabs as concurrency needs them), grouped under the purple `gemini-advice` group on Chromium. It deliberately never raises or focuses that window, so it can sit behind your windows, in another workspace or in the task switcher.

- Open the extension popup and click **Open Gemini** to bring a tab up intentionally.
- Or open the **Side panel**, which shows every active job, the tab-pool count and per-job Cancel buttons.
- If the group is collapsed, click its header in that window.
- Do not close, ungroup or move a pool tab into your own window while a job runs; the extension loses that tab and has to reopen a tab, and closing the window ends work in all pool tabs.
- On Firefox there is no tab group; look for a separate Gemini window instead.
- Hidden or background pool tabs can defer Gemini's completion DOM markers until woken, so they keep a conservative 3000 ms settle window; a visible foreground tab uses the 250 ms default settle.

## A call times out or returns a partial answer

A timeout is a bounded result, not a hang.

- `state: "generating"` (flag `soft_wait`) is not an error: the soft wait expired while the job is still running. Keep the `job_id`, do not resend, and make at most one `gemini_result` call with an explicit `wait_s`.
- `timeout` (error): the transport deadline expired or the turn stalled. The job may still be running server-side; do not resend. If you have a `job_id`, make at most one `gemini_result` call with an explicit `wait_s`, then continue locally.
- `state: "partial"` or `timed_out`: the answer is incomplete. Read what is there and collect more with `gemini_result` and `next_offset` if needed.
- `state: "ambiguous"` or flag `ambiguous_submit`: the prompt may or may not have been sent. Never resend automatically; check the Gemini conversation first.
- Default soft waits cover normal chat latency (30 s for asks, replies, tasks and approvals, 5 s with `detach` for ask/reply/task only, 20 s for `gemini_result`, and a 5 s transport deadline for `gemini_status` with no `wait_s` parameter, plus a 3 s minimum floor). The MCP soft timer fires at `wait_s` itself with no extra 2 s grace; only the separate transport deadline keeps a safety grace. Live logged-in Pro Temporary Chat baseline (6 samples): median first text 3.95 s, footer 7.18 s, settled 8.38 s, max settled 17.08 s.
- Completion acceptance adds a 250 ms visible-foreground settle window by default (Options range 50-3000 ms); hidden/background tabs keep 3000 ms for safety. A separate 5-prompt live study measured 0 ms answer-text lag after Gemini's complete footer/toolbar, so the visible default was lowered from 1200 ms.
- For long Deep Research or Tasks runs, raise `timeout.execution` in the OpenCode MCP config (for example `1800000`) and pass a larger `wait_s`.
- For ordinary asks, pass a larger `wait_s`; Options → Default wait timeout is the Chat job ceiling and the extension fallback when the bridge sends no deadline.
- `max_chars` controls the preview, not the wait: page the full answer with `gemini_result` `offset`/`max_chars`.
- If the tab was closed or discarded mid-job, the extension reopens or reattaches it when it can; a parked job can be picked up again when you reopen its conversation.

## Gemini asks for sign-in or a CAPTCHA

Symptoms: `login_required`, `captcha_required`, or the popup badges **Sign in** / **CAPTCHA**.

1. Open the popup and click **Open Gemini**.
2. Sign in, finish the account chooser or consent, or solve the CAPTCHA in that tab.
3. Return to the agent and retry the request once.

The extension never signs in for you and never solves a CAPTCHA, and it does not retry in a storm. If the page shows a block or rate-limit notice, stop and wait; repeated retries make it worse.

## Rate limits, busy, or stuck jobs

- Concurrency is bounded by default: up to 3 active jobs across up to 3 owned tabs (Options → Max concurrent jobs), one long-running Deep Research/Tasks lane of 1, one active turn per conversation, and one media capture at a time. A live 3-tab trial showed near-single-request latency (TTFT 4.09-4.64 s each; all done 7.38 s versus about 21.5 s serialized), but 3 is the tested ceiling.
- `rate_limited`: stop dispatching, pause the queue if needed, and wait before asking again; do not retry in a storm. `busy` can mean the host in-flight caps (8 total, 6 per client, 2 control-reserved slots), the MCP pending-call cap (32), a duplicate prompt, or one active turn in that conversation; wait for a job to finish or cancel one, and use `gemini_status`/`gemini_result` for control calls since they have reserved host slots.
- One ask in flight per conversation; a duplicate returns a typed `busy` error with `detail.job_id` and `detail.deduped: true`. Parallel asks must target separate new conversations.
- A stuck job: popup → **Cancel** for the oldest active job, the side panel → **Cancel** on that job card (or cancel queued jobs individually), or **Stop all**, then start a fresh ask.
- `requires_action`: a Task or Deep Research plan needs approval. Call `gemini_approve` with the result's `job_id` (`action: "approve"` or `"reject"`); it reattaches to the conversation, clicks the page control once and never resends the prompt. If approval keeps failing, resolve it in the Gemini UI or cancel the job, then reconcile with `gemini_result`.
- A conversation Gemini no longer has: `conversation_not_found`; start a new ask instead of replying.

## Generated media is not saved

- Capture is opt-in: enable **Capture generated media** on Options (Chromium only). On Firefox the checkbox is disabled, because Firefox has no offscreen API and no download interception; URL-only media stays flagged `media_unavailable`/`media_not_materialized`.
- A saved item appears in `media[]` as a local path under `Downloads/gemini-advice/<job>/`. If the answer has media but the field is empty, read the flags: `media_capture_timeout`, `media_download_failed`, `media_too_large`, `media_host_rejected` or `media_mime_rejected` name the failing stage.
- Files are written by the browser's downloads system and stay until you delete them; the extension never overwrites an existing file, so repeated runs get unique names.

## Wrong or empty answers

- Confirm the Gemini tab really shows the answer; the extension extracts the rendered turn, not a hidden draft.
- Check that you are on `https://gemini.google.com/app` and signed in.
- Stop all, reload the tab, and retry once.
- An empty preview with `truncated: true` or a `next_offset` is not an empty answer: page the rest with `gemini_result`.

## Firefox (experimental)

Firefox support is experimental and not at parity: it uses the sidebar rather than a side panel and has no tab-group support. To try it:

```bash
~/.local/bin/gemini-advice setup --browser firefox
```

Then open `about:debugging#/runtime/this-firefox`, choose **Load Temporary Add-on**, and select the `manifest.json` path setup printed (usually `~/.local/share/gemini-advice/extension/firefox/manifest.json`). The host manifest lives in `~/.mozilla/native-messaging-hosts/`. The Gecko ID is a development placeholder, so the add-on cannot be signed until it is replaced. If the sidebar does not appear, open it from Firefox's sidebar menu; if the bridge does not connect, run `~/.local/bin/gemini-advice doctor --browser firefox`.

## OpenCode does not list the gemini tools

Symptoms: no `gemini_*` tools in a fresh OpenCode session, or `opencode mcp list` does not show `gemini connected`.

1. Check the config shape: OpenCode v2 uses `mcp.servers.gemini` with an object `timeout` (see [Install](install.md)); a legacy config may keep `mcp.gemini` directly under `mcp`. `gemini-advice setup` writes the matching shape automatically and keeps a backup.
2. Run `opencode mcp list` once. If the config is right but the server is not listed yet, restart OpenCode so it reloads the MCP configuration.
3. If `gemini-advice setup` failed on the OpenCode config, it refuses symlinks and invalid JSON rather than overwriting them. Fix the JSON or symlink, or run `gemini-advice setup --no-opencode` and merge the printed `mcp.servers.gemini` entry by hand (or `mcp.gemini` for a legacy top-level shape); your previous file was not modified.
4. Make sure `timeout` is an object, not a number, and that `command` points to the absolute `gemini-advice` binary path plus `mcp` (`cwd` its directory, `environment.GEMINI_ADVICE_RUNTIME_DIR` matching setup's printed runtime directory).
5. If OpenCode still reports the server as failed, check OpenCode's own logs; the MCP server logs metadata-only errors to stderr.

## Setup failed partway

`gemini-advice setup` validates an existing OpenCode config before extracting the extension or installing host files, so invalid JSON or a symlinked config fails without changing anything. If a later step fails, fix the reported path, JSON syntax, symlink or permission and re-run `gemini-advice setup` with the same flags; every step is idempotent. Extraction refuses foreign non-empty directories and symlinked targets, and a failed native host install rolls back its own partial files. If you need to skip OpenCode config entirely, pass `--no-opencode`.

## Diagnostics and logs

- Options → **Refresh diagnostics** shows a sanitized summary: bridge, extension ID, version, native host path, active jobs (total, running/max, long-lane cap, queued, pool tabs), last error.
- The bridge and MCP server log metadata-only lines to stderr (IDs, stages, durations and fixed error codes; never prompts, answers or the token). There is no bridge log file by default: inspect OpenCode's MCP/extension logs, or start OpenCode with `GEMINI_ADVICE_DEBUG=1` in the MCP server's environment for more detail. For the browser side, inspect the service worker console on `brave://extensions` (Inspect views → service worker).

## Reinstall from scratch

Re-download the release binary over `~/.local/bin/gemini-advice`, then run setup with the flags you originally used:

```bash
~/.local/bin/gemini-advice setup --browser brave
# For Chrome or a custom runtime, reuse the flags from your original install.
```

Then reload the extension on `brave://extensions`, restart OpenCode, and open Gemini once to sign in. From a source checkout, `node bridge/install.mjs uninstall` followed by `npm run setup` performs the equivalent source-based reinstall.

## Uninstall completely

1. Remove the Gemini server from the OpenCode config; restart OpenCode.
2. Remove the extension from `brave://extensions` (or `about:debugging` for temporary Firefox add-ons).
3. Run `~/.local/bin/gemini-advice uninstall` (add `--browser chrome` or `--browser firefox`, and `--runtime-dir <path>` if you used a custom runtime).
4. Optionally delete `~/.local/share/gemini-advice/extension/`, the runtime/data directories, OpenCode backups you no longer need, and `~/.local/bin/gemini-advice`.
