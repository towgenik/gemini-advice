# Install

This chapter installs gemini-advice: the Brave Origin extension, the local native messaging host that OpenCode talks to, and the Gemini MCP server entry in OpenCode. The [manual index](README.md) lists the other chapters; the [agent install procedure](../agents/skills/install.md) is the one-prompt automated path for AI agents.

gemini-advice is loaded unpacked: there is no browser-store package. `npm run setup` performs the three machine-side steps (stage, native host, OpenCode config) and the installer doctor in one idempotent command; only loading the extension in the browser, signing in to Gemini, and restarting OpenCode remain manual.

## Prerequisites

- **Linux** with **Brave Origin 159 or newer** (the manifest floor is Chromium 148+). Google Chrome can be targeted with `--browser chrome`; the installer writes native-host manifests only for Brave Origin, Google Chrome and experimental Firefox, so other Chromium browsers can load the staged extension but need a manually configured native-host path.
- **Node.js 20 or newer** with npm. The bridge, setup and staging scripts are plain Node.js programs with no dependencies to install.
- **OpenCode v2.6.4 or newer**.
- **A Gemini account signed in** at <https://gemini.google.com/app> in Brave Origin. A Gemini Pro account is the tested target.
- **This repository checkout**, for example `/home/user/src/gemini-advice`. Replace `/path/to/gemini-advice` in commands below with your checkout path.
- Optional: **Firefox 142 or newer** for the experimental target; see [Firefox (experimental)](#firefox-experimental).

Check the tool versions:

```bash
node --version
npm --version
opencode --version
```

Before starting, open <https://gemini.google.com/app> in Brave Origin and confirm you can send a prompt. Complete any sign-in, account chooser, consent or CAPTCHA yourself; the extension never solves a CAPTCHA or signs in for you.

## Quick install (recommended)

From the repository root:

```bash
cd /path/to/gemini-advice
npm run setup
```

`npm run setup` is safe to re-run and does the following, in order:

1. stages the extension into `dist/chrome/`;
2. installs the native messaging host, launcher and bridge token;
3. adds or updates `mcp.servers.gemini` in your OpenCode config (default `~/.config/opencode/opencode.json`, or `$OPENCODE_CONFIG` / `--opencode-config <path>`; a timestamped `0600` backup is written beside it first if an existing file changes, and an existing legacy top-level `mcp.gemini` config keeps that shape);
4. runs `doctor` and prints the browser handoff with the exact staged directory.

Then finish the remaining steps:

1. Open `brave://extensions` (or `chrome://extensions` for Chrome), turn on **Developer mode**, click **Load unpacked** and choose `dist/chrome` (the folder that contains `manifest.json`). If gemini-advice is already loaded from that same path, click **Reload** on its card instead; if it came from another checkout, remove it and load from this path.
2. Open <https://gemini.google.com/app> in Brave Origin if it is not already signed in, or use the popup's **Open Gemini** button.
3. Restart OpenCode so it starts the Gemini MCP server.
4. Check the extension popup for **Bridge on**, **Gemini tab** and **Gemini ready**; or ask an agent to call `gemini_status` with `action: "health"` and expect `bridge: connected`. `opencode mcp list` should show `gemini connected` once the server is running.

To target Chrome, update a project-level config, skip OpenCode config editing, or use a custom runtime directory:

```bash
npm run setup -- --browser chrome
npm run setup -- --opencode-config /path/to/project/opencode.json
npm run setup -- --no-opencode
npm run setup -- --runtime-dir /custom/runtime
npm run setup -- --stage-out /scratch/gemini-advice-stage   # stages into <dir>/chrome
```

Run `npm run setup -- --help` for every option. `--stage-out` is an advanced/testing option: it must be a scratch directory outside the repository and stages under `<dir>/<browser>`; later setup runs replace only a target directory that contains a `gemini-advice` staged manifest. To install with an AI agent instead, use the single prompt in [agents/skills/install.md](../agents/skills/install.md).

## Manual installation

Use these steps when you want to run each phase yourself or customize paths beyond the setup options.

### 1. Stage the extension

Browsers need a directory that contains both the runtime files and a `manifest.json`. The repository deliberately keeps the manifest templates un-staged, so build a loadable copy first:

```bash
npm run stage -- chrome
```

This writes `dist/chrome/` with `manifest.json` plus the extension files. `dist/` is generated output: never edit or commit it. Use `chrome` for Brave Origin; it is the Chromium manifest template.

### 2. Load the extension in Brave Origin

1. Open `brave://extensions`.
2. Turn on **Developer mode**.
3. Click **Load unpacked** and choose `dist/chrome` (the folder that contains `manifest.json`).
4. Optionally pin the extension from the toolbar's extensions menu so its popup is one click away.

Load the staged directory, not `extension/`; the source tree has no `manifest.json` at rest.

The extension card shows an ID. Compare it with the ID the bridge expects:

```bash
node bridge/install.mjs print-id
```

The expected pinned ID is `pmmdhfddglheeneepgmodfmioghcihin`. If the two differ, remove the loaded copy and load `dist/chrome` again. A copy without the manifest's pinned key gets a different ID, and the native host will refuse it.

### 3. Install the native messaging host

The local bridge needs a native messaging host: a small local process that Brave Origin starts and that the OpenCode MCP server connects to. Install it once per machine, from the repository root:

```bash
node bridge/install.mjs install
# or: npm run install-host
```

Without options it installs for Brave Origin, using the extension ID derived from `manifests/chrome.json`. Useful options:

| Option | Meaning |
| --- | --- |
| `--browser brave` | Brave Origin (default). |
| `--browser chrome` | Google Chrome. |
| `--browser firefox` | Firefox (experimental). |
| `--extension-id <id>` | Use an explicit 32-character extension ID instead of the derived one. |
| `--runtime-dir <path>` | Runtime directory for the bridge socket and token. Default `$GEMINI_ADVICE_RUNTIME_DIR`, else `$XDG_RUNTIME_DIR/gemini-advice`, else a `run` directory under the data directory. |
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
# or: npm run doctor
```

A healthy install ends with `doctor: all checks passed`. If it reports missing files, run the install command again; if that does not fix it, see [Troubleshooting](troubleshooting.md).

If your runtime directory is under `/run` (the normal `$XDG_RUNTIME_DIR` layout), it is cleared at logout or reboot. Re-run `npm run setup` with the same flags you originally used (for example `--browser chrome --runtime-dir /custom/runtime`), or run `node bridge/install.mjs install` with the same `--browser` and `--runtime-dir`; otherwise the token can be recreated for a different browser or path. A persistent `--runtime-dir` avoids the reinstall and is wired into the MCP environment automatically by setup.

To remove the host later:

```bash
node bridge/install.mjs uninstall
# or: npm run uninstall-host
```

It removes only the files it created and keeps anything else it finds.

### 4. Register the MCP server in OpenCode

`npm run setup` performs this merge automatically. To edit the config by hand, add the Gemini server to the global file at `~/.config/opencode/opencode.json`, or to a project-level `opencode.json`:

```json
{
  "mcp": {
    "servers": {
      "gemini": {
        "type": "local",
        "command": ["/usr/bin/node", "/path/to/gemini-advice/bridge/mcp-server.mjs"],
        "cwd": "/path/to/gemini-advice",
        "environment": { "GEMINI_ADVICE_RUNTIME_DIR": "/run/user/1000/gemini-advice" },
        "timeout": { "execution": 900000 },
        "pool": true,
        "codemode": true
      }
    }
  }
}
```

- Replace `/path/to/gemini-advice` with your checkout and use the absolute Node.js path OpenCode should run (`which node`). The `node` on PATH is often enough, but an absolute path is safer for GUI-launched editors.
- `environment.GEMINI_ADVICE_RUNTIME_DIR` must match the runtime directory printed by `node bridge/install.mjs doctor`; omit it only when you rely on the same `$XDG_RUNTIME_DIR` in OpenCode's environment.
- `timeout` must stay an object. A scalar timeout can silently shorten execution; `execution` is in milliseconds.
- `900000` ms (15 minutes) covers normal asks. Deep Research and Tasks can run much longer: raise it to `1800000` or more for those sessions. The platform's default hard limit is 12 hours. Keep `execution` above the `wait_s` you pass plus the transport safety margin, or OpenCode can cancel the call before it returns the job handle. The MCP soft timer fires at `wait_s` itself with no added grace; the extension still schedules up to 3 concurrent jobs in owned tabs by default.
- `pool` keeps the server available between calls; `codemode` exposes the tools in Code Mode.

The `servers` level is the OpenCode v2 shape used by v2.6.4. If your existing config uses the legacy top-level shape, place the entry at `mcp.gemini` instead; `npm run setup` detects and preserves the existing shape. If you use `$OPENCODE_CONFIG` or `$XDG_CONFIG_HOME`, the effective config path is `$OPENCODE_CONFIG` or `$XDG_CONFIG_HOME/opencode/opencode.json`.

The server exposes `gemini_ask`, `gemini_reply`, `gemini_task`, `gemini_approve`, `gemini_status` and `gemini_result`.

### 5. Restart and reload

Do this in order after the first install:

1. Reload the extension on `brave://extensions` (the circular arrow on its card), or restart Brave Origin.
2. Restart OpenCode so it starts the new MCP server.
3. If Gemini is not signed in, open the extension popup and click **Open Gemini**, then sign in.

Repeat only the matching step later: reload the extension after re-staging, restart OpenCode after editing the MCP configuration.

### 6. First check

Open the extension popup. The badges should read **Bridge on**, **Gemini tab** (hover for the owned tab-pool count) and **Gemini ready**. The Options page shows the same status plus sanitized diagnostics, including active/running job counts, concurrency limits and pool tabs.

Check OpenCode sees the server:

```bash
opencode mcp list
```

It should list `gemini` as connected once OpenCode has started the server. Then ask an agent for a small Gemini call, or use `gemini_status` with `action: "health"`. See [Usage](usage.md) for the tool examples.

## Updating

```bash
git pull
npm run setup
```

`npm run setup` stages the updated extension, refreshes the native host if needed and updates the OpenCode entry with a backup. Then reload the extension on `brave://extensions`, restart OpenCode, and restart Brave Origin if the host manifest or launcher changed (or if Brave reports the native messaging host missing). You can also run `npm run stage -- chrome` and `node bridge/install.mjs install` manually; re-running the installer is safe.

## Uninstalling

1. Remove the Gemini server entry from the OpenCode configuration (`mcp.servers.gemini`, or `mcp.gemini` in the legacy shape) and restart OpenCode (if `npm run setup` added it, restore from the printed backup if you prefer).
2. Remove the extension from `brave://extensions`.
3. Run `npm run uninstall-host` (or `node bridge/install.mjs uninstall`; add `--browser chrome`, `--browser firefox` or `--runtime-dir <path>` if you installed those).
4. Optionally delete `dist/`.

## Firefox (experimental)

Firefox support is experimental and not at parity. It uses the `sidebar_action` sidebar instead of a side panel and has no tab-group support (the owned tab pool still lives in one dedicated unfocused window). Generated-media capture is Chromium-only, because Firefox has no offscreen API and no download interception.

```bash
npm run stage -- firefox
node bridge/install.mjs install --browser firefox
# or, to also configure OpenCode:
npm run setup -- --browser firefox
```

Then open `about:debugging#/runtime/this-firefox`, choose **Load Temporary Add-on**, and select `dist/firefox/manifest.json` (or the path printed by setup). The Firefox host manifest is written to `~/.mozilla/native-messaging-hosts/com.gemini.advice.json`. The manifest's Gecko ID is a development placeholder, so a temporary load is fine but signing is not possible until it is replaced. See [Firefox (experimental)](troubleshooting.md#firefox-experimental) for the common failures.
