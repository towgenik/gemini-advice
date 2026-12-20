# Install

This chapter installs the gemini-advice extension in Brave Origin, installs the local native messaging host that OpenCode talks to, and registers the Gemini MCP server in OpenCode.

gemini-advice is loaded unpacked: there is no browser-store package. Installation has four setup steps, followed by a restart and a first check; each step is repeated only when its files change.

## Prerequisites

- **Brave Origin 159 or newer** on Linux. Other Chromium browsers can use the same staged build; the native host installer has a `--browser chrome` option for Google Chrome.
- **Node.js 20 or newer** with npm. The bridge and the staging script are plain Node.js programs with no dependencies to install.
- **OpenCode v2.6.4 or newer**.
- **A Gemini account signed in** at <https://gemini.google.com/app> in Brave Origin. A Gemini Pro account is the tested target.
- **This repository checkout**, for example `/home/user/src/gemini-advice`.
- Optional: **Firefox 142 or newer** for the experimental target; see [Firefox (experimental)](#firefox-experimental).

Check the tool versions:

```bash
node --version
npm --version
opencode --version
```

Before starting, open <https://gemini.google.com/app> in Brave Origin and confirm you can send a prompt. Complete any sign-in, account chooser, consent or CAPTCHA yourself; the extension never solves a CAPTCHA or signs in for you.

## 1. Stage the extension

Browsers need a directory that contains both the runtime files and a `manifest.json`. The repository deliberately keeps the manifest templates un-staged, so build a loadable copy first:

```bash
cd /home/user/src/gemini-advice
npm run stage -- chrome
```

This writes `dist/chrome/` with `manifest.json` plus the extension files. `dist/` is generated output: never edit or commit it. Use `chrome` for Brave Origin; it is the Chromium manifest template.

## 2. Load the extension in Brave Origin

1. Open `brave://extensions`.
2. Turn on **Developer mode**.
3. Click **Load unpacked** and choose `dist/chrome` (the folder that contains `manifest.json`).
4. Optionally pin the extension from the toolbar's extensions menu so its popup is one click away.

Load the staged directory, not `extension/`; the source tree has no `manifest.json` at rest.

The extension card shows an ID. Compare it with the ID the bridge expects:

```bash
node bridge/install.mjs print-id
```

If the two differ, remove the loaded copy and load `dist/chrome` again. A copy without the manifest's pinned key gets a different ID, and the native host will refuse it.

## 3. Install the native messaging host

The local bridge needs a native messaging host: a small local process that Brave Origin starts and that the OpenCode MCP server connects to. Install it once per machine, from the repository root:

```bash
node bridge/install.mjs install
```

Without options it installs for Brave Origin, using the extension ID derived from `manifests/chrome.json`. Useful options:

| Option | Meaning |
| --- | --- |
| `--browser brave` | Brave Origin (default). |
| `--browser chrome` | Google Chrome. |
| `--browser firefox` | Firefox (experimental). |
| `--extension-id <id>` | Use an explicit 32-character extension ID instead of the derived one. |
| `--runtime-dir <path>` | Runtime directory for the bridge socket and token. Default `$XDG_RUNTIME_DIR/gemini-advice`, or a `run` directory under the data directory when `XDG_RUNTIME_DIR` is unset. |
| `--host-name <name>` | Native host name. Default `com.gemini.advice`. |
| `--rotate-token` | Replace the existing bridge token (install only). |

The installer is idempotent: re-running it leaves unchanged files alone. It creates:

- the browser host manifest at `~/.config/BraveSoftware/Brave-Origin/NativeMessagingHosts/com.gemini.advice.json` (under `$XDG_CONFIG_HOME` when set);
- the launcher at `~/.local/share/gemini-advice/launch-host.sh`;
- the runtime directory with mode `0700` and a bridge token with mode `0600`.

The token is generated locally and never printed. Nothing in this step talks to Google.

Verify the installation:

```bash
node bridge/install.mjs doctor
```

A healthy install ends with `doctor: all checks passed`. If it reports missing files, run the install command again; if that does not fix it, see [Troubleshooting](troubleshooting.md).

If your runtime directory is under `/run` (the normal `$XDG_RUNTIME_DIR` layout), it is cleared at logout or reboot. Re-run the install command after logging back in.

To remove the host later:

```bash
node bridge/install.mjs uninstall
```

It removes only the files it created and keeps anything else it finds.

## 4. Register the MCP server in OpenCode

Add the Gemini server to your OpenCode configuration: the global file at `~/.config/opencode/opencode.json`, or a project-level `opencode.json`.

```json
{
  "mcp": {
    "servers": {
      "gemini": {
        "type": "local",
        "command": ["node", "/home/user/src/gemini-advice/bridge/mcp-server.mjs"],
        "timeout": { "execution": 900000 },
        "pool": true,
        "codemode": true
      }
    }
  }
}
```

- Replace the script path with your checkout.
- `node` must be on the PATH OpenCode uses; use an absolute Node.js path if it is not.
- `timeout` must stay an object. A scalar timeout can silently shorten execution; `execution` is in milliseconds.
- `900000` ms (15 minutes) covers normal asks. Deep Research and Tasks can run much longer: raise it to `1800000` or more for those sessions. The platform's default hard limit is 12 hours. Keep `execution` above the `wait_s` you pass plus the transport safety margin, or OpenCode can cancel the call before it returns the job handle. The MCP soft timer fires at `wait_s` itself with no added grace; the extension still schedules up to 3 concurrent jobs in owned tabs by default.
- `pool` keeps the server available between calls; `codemode` exposes the tools in Code Mode.
- If you installed the host with a custom `--runtime-dir`, add `"environment": { "GEMINI_ADVICE_RUNTIME_DIR": "/your/runtime/dir" }` to the server entry.

The `servers` level is the OpenCode v2 shape used by v2.6.4. Some OpenCode builds expect the server entry directly under `mcp`; the timeout object is the same in both shapes.

The server exposes `gemini_ask`, `gemini_reply`, `gemini_task`, `gemini_approve`, `gemini_status` and `gemini_result`.

## 5. Restart and reload

Do this in order after the first install:

1. Reload the extension on `brave://extensions` (the circular arrow on its card), or restart Brave Origin.
2. Restart OpenCode so it starts the new MCP server.
3. If Gemini is not signed in, open the extension popup and click **Open Gemini**, then sign in.

Repeat only the matching step later: reload the extension after re-staging, restart OpenCode after editing the MCP configuration.

## 6. First check

Open the extension popup. The badges should read **Bridge on**, **Gemini tab** (hover for the owned tab-pool count) and **Gemini ready**. The Options page shows the same status plus sanitized diagnostics, including active/running job counts, concurrency limits and pool tabs.

Then ask an agent for a small Gemini call, or use `gemini_status` with `action: "health"`. See [Usage](usage.md) for the tool examples.

## Updating

```bash
git pull
npm run stage -- chrome
node bridge/install.mjs install
```

The install command is only needed when the repository moved or the host files changed; it is safe to re-run. Then reload the extension on `brave://extensions` and restart OpenCode.

## Uninstalling

1. Remove the Gemini server entry from the OpenCode configuration and restart OpenCode.
2. Remove the extension from `brave://extensions`.
3. Run `node bridge/install.mjs uninstall`.
4. Optionally delete `dist/`.

## Firefox (experimental)

Firefox support is experimental and not at parity. It uses the `sidebar_action` sidebar instead of a side panel and has no tab-group support (the owned tab pool still lives in one dedicated unfocused window). Generated-media capture is Chromium-only, because Firefox has no offscreen API and no download interception.

```bash
npm run stage -- firefox
node bridge/install.mjs install --browser firefox
```

Then open `about:debugging#/runtime/this-firefox`, choose **Load Temporary Add-on**, and select `dist/firefox/manifest.json`. The Firefox host manifest is written to `~/.mozilla/native-messaging-hosts/com.gemini.advice.json`. The manifest's Gecko ID is a development placeholder, so a temporary load is fine but signing is not possible until it is replaced. See [Firefox (experimental)](troubleshooting.md#firefox-experimental) for the common failures.
