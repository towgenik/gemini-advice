# Troubleshooting

Work from the top: check the bridge, then the extension, then Gemini itself. The Options page (Refresh status / Refresh diagnostics) and the toolbar popup show the same state in a friendlier form than an agent's error.

## First checks

```bash
cd /home/user/src/gemini-advice
node bridge/install.mjs doctor
```

Then:

- Popup badges: **Bridge on** means the local bridge is connected; **Gemini tab** means the dedicated tab is attached; **Gemini ready** means Gemini is signed in and usable.
- Options → Diagnostics: bridge state, extension ID, version, native host path, active jobs and last error.
- `gemini_status` with `action: "health"` from an agent gives the same picture in text.

## The native host is not found

Symptoms: `bridge_down`, "Bridge off", a doctor report with `host manifest is missing`, or the extension never reconnects.

The host manifest must be at:

- Brave Origin: `~/.config/BraveSoftware/Brave-Origin/NativeMessagingHosts/com.gemini.advice.json`
- Google Chrome: `~/.config/google-chrome/NativeMessagingHosts/com.gemini.advice.json`
- Firefox: `~/.mozilla/native-messaging-hosts/com.gemini.advice.json`

Checks:

1. Run `node bridge/install.mjs doctor` and fix every `issue` line by re-running `node bridge/install.mjs install`.
2. Make sure the browser and the install command see the same `HOME` and `XDG_CONFIG_HOME`. A browser started by a desktop launcher can have a different environment than your terminal; if they differ, install from the same environment or restart the browser from that shell.
3. Compare the extension ID on `brave://extensions` with `node bridge/install.mjs print-id`. If they differ, you loaded a copy without the manifest's pinned key: load `dist/chrome` again, or reinstall with `--extension-id <id>`.
4. If the repository moved, re-run the install command: the launcher contains absolute paths.
5. If you rebooted or logged out, re-run the install command: the default runtime directory under `/run` is cleared.
6. If `XDG_RUNTIME_DIR` is unset (unusual), pass an explicit `--runtime-dir` to the install command and set the same path as `GEMINI_ADVICE_RUNTIME_DIR` in the MCP server's environment.

## The extension is not connected

Symptoms: "Bridge off", `extension_disconnected`, "Receiving end does not exist", or the popup shows an error instead of status.

1. Reload the extension on `brave://extensions` (circular arrow), then reload the Gemini tab.
2. Confirm the MCP server path in the OpenCode config is correct and the `timeout` is an object, not a number.
3. Restart OpenCode.
4. Check that the native host is installed for the browser you actually use (`--browser brave` is the default).

## The Gemini tab group is hidden

The extension opens its own normal window with the Gemini tab, grouped under the purple `gemini-advice` group on Chromium. It deliberately never raises or focuses that window, so it can sit behind your windows, in another workspace or in the task switcher.

- Open the extension popup and click **Open Gemini** to bring the tab up intentionally.
- Or open the **Side panel**, which shows the same job state.
- If the group is collapsed, click its header in that window.
- Do not close the tab, ungroup it or move it into your own window while a job runs; the extension loses the tab and has to reopen it.
- On Firefox there is no tab group; look for a separate Gemini window instead.

## A call times out or returns a partial answer

A timeout is a bounded result, not a hang.

- `state: "generating"` (flag `soft_wait`) is not an error: the soft wait expired while the job is still running. Keep the `job_id`, do not resend, and make at most one `gemini_result` call with an explicit `wait_s`.
- `timeout` (error): the transport deadline expired or the turn stalled. The job may still be running server-side; do not resend. If you have a `job_id`, make at most one `gemini_result` call with an explicit `wait_s`, then continue locally.
- `state: "partial"` or `timed_out`: the answer is incomplete. Read what is there and collect more with `gemini_result` and `next_offset` if needed.
- `state: "ambiguous"` or flag `ambiguous_submit`: the prompt may or may not have been sent. Never resend automatically; check the Gemini conversation first.
- Default soft waits cover normal chat latency (30 s for asks, replies, tasks and approvals, 5 s with `detach`, 20 s for `gemini_result`, 5 s for `gemini_status`, with a 3 s minimum floor and a 2 s grace).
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

- `rate_limited` or `busy`: wait before asking again; do not parallelize.
- One ask in flight per conversation; a duplicate returns `deduped`.
- A stuck job: popup → **Cancel** for the active job or **Stop all**, then start a fresh ask.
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
npm run stage -- firefox
node bridge/install.mjs install --browser firefox
```

Then load `dist/firefox/manifest.json` from `about:debugging#/runtime/this-firefox` with **Load Temporary Add-on**. The host manifest lives in `~/.mozilla/native-messaging-hosts/`. The Gecko ID is a development placeholder, so the add-on cannot be signed until it is replaced. If the sidebar does not appear, open it from Firefox's sidebar menu; if the bridge does not connect, run the doctor command with `--browser firefox`.

## Diagnostics and logs

- Options → **Refresh diagnostics** shows a sanitized summary: bridge, extension ID, version, native host path, active jobs, last error.
- The bridge log, when present, is at `~/.local/state/gemini-advice/bridge.log` (under `$XDG_STATE_HOME` when set). It contains IDs, stages, durations and error codes, not prompts or answers.
- For more detail, start OpenCode with `GEMINI_ADVICE_DEBUG=1` in the MCP server's environment.

## Reinstall from scratch

```bash
cd /home/user/src/gemini-advice
node bridge/install.mjs uninstall
npm run stage -- chrome
node bridge/install.mjs install
```

Then reload the extension on `brave://extensions`, restart OpenCode, and open Gemini once to sign in.

## Uninstall completely

1. Remove the Gemini server from the OpenCode config; restart OpenCode.
2. Remove the extension from `brave://extensions`.
3. Run `node bridge/install.mjs uninstall` (add `--browser chrome` or `--browser firefox` if you installed those too).
4. Optionally delete `dist/`.
