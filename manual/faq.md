# FAQ

Short answers to common questions. For step-by-step instructions see [Install](install.md), [Usage](usage.md) and [Troubleshooting](troubleshooting.md).

## Does gemini-advice use the Gemini API or an API key?

Neither. It drives the real Gemini web app at <https://gemini.google.com/app> in your own signed-in Brave Origin browser, through the same UI you use by hand. There is no API key and no separate Gemini account; Gemini's own terms and history apply to the conversations it creates.

## What is the difference between the extension and the bridge?

The browser extension owns and drives the Gemini tab pool and extracts compact answers. The local bridge connects OpenCode to the extension through a native-messaging host and a Unix domain socket. The release binary embeds both the extension and the bridge; `gemini-advice setup` extracts the extension and wires the host. You only load the extension in the browser once.

## Do I need to clone the repository, compile, or install Node.js?

No. Download the single Linux x64 binary from GitHub Releases and run `gemini-advice setup`. The binary bundles the extension, manifest templates, native-messaging host and MCP server. Node.js and npm are needed only if you develop from a source checkout or build the release binary yourself.

## Why does a new window and tab group appear?

That is the owned Gemini tab pool: up to 3 muted tabs in one unfocused window, grouped as `gemini-advice` on Chromium. It never raises that window or touches your own tabs. Use **Open Gemini** in the extension popup when you want to look at the tab yourself, for example to sign in or solve a CAPTCHA.

## What is the difference between `generating` and `timeout`?

`state: "generating"` is a live job handle: the soft wait expired while Gemini is still working, and the job keeps running. Collect it once with `gemini_result` using the `job_id`; do not resend or poll. A typed `timeout` means the transport deadline expired or the turn stalled; if you have a `job_id`, collect it at most once with `gemini_result`. See [Usage](usage.md#bounded-waits-and-job-handles).

## Is it safe for an agent to install with one prompt?

Yes. The prompt in [agents/skills/install.md](../agents/skills/install.md) downloads the release binary and runs `gemini-advice setup`, which is idempotent, refuses symlinks and invalid JSON, preserves unrelated OpenCode config entries, and writes a timestamped `0600` backup before changing an existing config. The agent must not read or print your bridge token, cookies or tokens, and it must hand off Google sign-in, consent and CAPTCHA to you. Loading the unpacked extension is also human-handled unless you explicitly authorize browser automation.

## Where are the extension, bridge token and OpenCode config backup stored?

`gemini-advice setup` extracts the bundled extension to `~/.local/share/gemini-advice/extension/chrome` by default (or the printed `firefox` / `--extension-dir` path). The bridge token lives in the runtime directory, normally `$XDG_RUNTIME_DIR/gemini-advice/token` with mode `0600` (the directory is `0700`), or under `$XDG_DATA_HOME/gemini-advice/run` when no XDG runtime directory exists. Setup writes OpenCode config backups beside `opencode.json` with a `.backup-gemini-advice-<timestamp>` suffix and mode `0600`; they can contain other provider settings, so keep them private and delete old backups when no longer needed.

## The bridge stops working after logout or reboot.

The default runtime directory under `/run/user/...` is cleared at logout or reboot, taking the token with it. Run `gemini-advice setup` with the same flags you originally used (for example `--browser chrome --runtime-dir /custom/runtime`) after logging back in; otherwise the token can be recreated for a different browser or path. For a directory that survives reboots, install with a persistent `--runtime-dir` (for example under `~/.local/share/gemini-advice/run`) and `gemini-advice setup --runtime-dir <path>` wires the launcher and MCP environment automatically.

## Where do generated images and other media go?

Generated-media capture is opt-in in Options and works on Chromium only. When enabled, Gemini-generated images, video and audio are saved under `Downloads/gemini-advice/<job>/` and returned as local file paths; files stay until you delete them. On Firefox, media capture is unavailable and URL-only media is reported with flags instead of a file. Treat captured files as untrusted Gemini output.

## What data does the extension read or store?

It reads the Gemini page it owns to drive and extract answers. It does not read, store or replay your Gemini cookies, session tokens or account identity, and it does not use a third-party telemetry service. Job records and answers stay in your browser profile and local runtime directory for recovery (job records are kept for 7 days or 500 records). Logs keep IDs, stages, durations and fixed error codes, never prompts or answers. See [Usage](usage.md#privacy-permissions-and-data).

## Why do background tabs wait longer before completion?

Visible foreground answers use a 250 ms settle window by default after Gemini's complete footer, toolbar and final answer appear. Hidden or background tabs can defer those completion markers until woken, so they keep a fixed 3000 ms settle for safety. Normal Chat jobs have a 180 s ceiling; Deep Research and Tasks can run up to 30 minutes.

## Does it work in Chrome or Firefox?

Brave Origin 159+ / Chromium 159+ on Linux is the tested v1 target; the manifest floor is Chromium 148+. `gemini-advice setup --browser chrome` targets Google Chrome. Firefox 142+ is experimental and not at parity: no tab groups, no offscreen/media capture, and a placeholder Gecko ID that must be replaced before signing. See [Install](install.md#firefox-experimental).

## Why is there no license or browser-store listing yet?

Version 0.3.0 is the first GitHub Release, distributed as a self-contained Linux x64 binary whose embedded extension is loaded unpacked after setup. There is no browser-store package or license file yet (`package.json` is `private`). [CHANGELOG.md](../CHANGELOG.md) records notable changes.
