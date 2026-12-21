# Install

This chapter installs gemini-advice: the Brave Origin extension, the local native messaging host that OpenCode talks to, and the Gemini MCP server entry in OpenCode. The [manual index](README.md) lists the other chapters; the [agent install procedure](../agents/skills/install.md) is the one-prompt automated path for AI agents.

gemini-advice ships as a **single self-contained Linux x64 binary** in GitHub Releases. The binary embeds the browser extension files, bound manifest templates, native messaging host and MCP server. You do not clone the repository, compile anything, install Node.js, or run `npm install` to use it.

## Prerequisites (release binary)

- **Linux x64** with **glibc 2.25 or newer**.
- **Brave Origin 159 or newer** (the manifest floor is Chromium 148+). Google Chrome can be targeted with `--browser chrome`; the installer writes native-host manifests only for Brave Origin, Google Chrome and experimental Firefox.
- **OpenCode v2.6.4 or newer**.
- **A Gemini account signed in** at <https://gemini.google.com/app> in Brave Origin. A Gemini Pro account is the tested target.
- Optional: **Firefox 142 or newer** for the experimental target; see [Firefox (experimental)](#firefox-experimental).

No Node.js, npm, compiler or API key is needed for the release binary.

Check OpenCode and open <https://gemini.google.com/app> in Brave Origin to confirm you can send a prompt. Complete any sign-in, account chooser, consent or CAPTCHA yourself; the extension never solves a CAPTCHA or signs in for you.

## Quick install (release binary, recommended)

Download the one file into `~/.local/bin` and run its setup command from anywhere:

```bash
mkdir -p ~/.local/bin
curl -fsSL https://github.com/towgenik/gemini-advice/releases/latest/download/gemini-advice-linux-x64 -o ~/.local/bin/gemini-advice
chmod +x ~/.local/bin/gemini-advice
~/.local/bin/gemini-advice setup
```

To verify the download against the published checksum first:

```bash
mkdir -p ~/.local/bin /tmp/gemini-advice-download
curl -fsSL https://github.com/towgenik/gemini-advice/releases/latest/download/gemini-advice-linux-x64 -o /tmp/gemini-advice-download/gemini-advice-linux-x64
curl -fsSL https://github.com/towgenik/gemini-advice/releases/latest/download/gemini-advice-linux-x64.sha256 -o /tmp/gemini-advice-download/gemini-advice-linux-x64.sha256
(cd /tmp/gemini-advice-download && sha256sum -c gemini-advice-linux-x64.sha256)
install -m 0755 /tmp/gemini-advice-download/gemini-advice-linux-x64 ~/.local/bin/gemini-advice
rm -rf /tmp/gemini-advice-download
~/.local/bin/gemini-advice setup
```

`gemini-advice setup` is safe to re-run and does the following, in order:

1. extracts the embedded extension to `~/.local/share/gemini-advice/extension/chrome/` (or the printed `--extension-dir`; `firefox` for `--browser firefox`);
2. installs the native messaging host, launcher and bridge token;
3. adds or updates `mcp.servers.gemini` in your OpenCode config (default `~/.config/opencode/opencode.json`, or `$OPENCODE_CONFIG` / `--opencode-config <path>`; a timestamped `0600` backup is written first if an existing file changes, and an existing legacy top-level `mcp.gemini` config keeps that shape);
4. runs doctor and prints the exact extension directory and browser handoff.

Then finish the remaining steps:

1. Open `brave://extensions` (or `chrome://extensions` for Chrome), turn on **Developer mode**, click **Load unpacked** and select the extension directory printed by setup. If gemini-advice is already loaded from that same path, click **Reload** on its card instead; if it came from another path, remove the old copy and load from this one.
2. Open <https://gemini.google.com/app> in that browser and sign in if prompted.
3. Restart OpenCode so it starts the Gemini MCP server.
4. Check the extension popup for **Bridge on**, **Gemini tab** and **Gemini ready**; or ask an agent to call `gemini_status` with `action: "health"` and expect `bridge: connected`. `opencode mcp list` should show `gemini connected` once the server is running.

Setup options:

| Option | Meaning |
| --- | --- |
| `--browser brave` | Brave Origin (default). |
| `--browser chrome` | Google Chrome. |
| `--browser firefox` | Firefox (experimental). |
| `--opencode-config <path>` | Update a project-level or custom OpenCode config instead of the default. |
| `--no-opencode` | Do not touch any OpenCode config; print the ready `mcp.servers.gemini` JSON snippet instead. |
| `--runtime-dir <path>` | Custom bridge runtime directory for the socket and token. |
| `--extension-dir <dir>` | Extract the bundled extension to a custom managed directory instead of the default data-directory path. |

Run `gemini-advice --help` (or `gemini-advice setup --help`) for the full list. Other subcommands: `gemini-advice doctor`, `install`, `uninstall`, `print-id`, and `mcp` (normally invoked by OpenCode).

To install with an AI agent instead, give it the single prompt in [agents/skills/install.md](../agents/skills/install.md).

## Updating

Download the new release binary over the same path and re-run setup:

```bash
curl -fsSL https://github.com/towgenik/gemini-advice/releases/latest/download/gemini-advice-linux-x64 -o ~/.local/bin/gemini-advice
chmod +x ~/.local/bin/gemini-advice
~/.local/bin/gemini-advice setup
```

Setup re-extracts the updated embedded extension, refreshes the native host launcher and updates the OpenCode entry with a backup. Then reload the extension on `brave://extensions`, restart OpenCode, and restart Brave Origin if the host manifest or launcher changed (or if Brave reports the native messaging host missing). If you move the binary to a different absolute path, re-run `gemini-advice setup` from the new path.

## Uninstalling

1. Remove the Gemini server entry from the OpenCode configuration (`mcp.servers.gemini`, or `mcp.gemini` in the legacy shape) and restart OpenCode. If `gemini-advice setup` added it, restore the timestamped backup it printed if you prefer. Backups can contain other provider settings, so keep them private or delete old ones when no longer needed.
2. Remove the extension from `brave://extensions` (or `about:debugging` for temporary Firefox add-ons).
3. Run `gemini-advice uninstall` (add `--browser chrome`, `--browser firefox` or `--runtime-dir <path>` if you used them). It removes only the native-host files it created.
4. Optionally delete the extracted extension directory (`~/.local/share/gemini-advice/extension/`), runtime/data files, and `~/.local/bin/gemini-advice`.

## Runtime directory and reboot behavior

The default runtime directory is `$XDG_RUNTIME_DIR/gemini-advice` (or `<dataDir>/run` when no XDG runtime directory exists). Under `/run/user/...` it is cleared at logout or reboot, taking the token with it. Re-run `gemini-advice setup` with the same flags you originally used after logging back in, or use a persistent `--runtime-dir` (for example under `~/.local/share/gemini-advice/run`) so setup wires that path into the launcher and OpenCode config automatically.

## Firefox (experimental)

Firefox support is experimental and not at parity. It uses the `sidebar_action` sidebar instead of a side panel and has no tab-group support (the owned tab pool still lives in one dedicated unfocused window). Generated-media capture is Chromium-only, because Firefox has no offscreen API and no download interception.

```bash
~/.local/bin/gemini-advice setup --browser firefox
```

Open `about:debugging#/runtime/this-firefox`, choose **Load Temporary Add-on**, and select the `manifest.json` path printed by setup (usually under `~/.local/share/gemini-advice/extension/firefox/`). The Firefox host manifest is written to `~/.mozilla/native-messaging-hosts/com.gemini.advice.json`. The manifest's Gecko ID is a development placeholder, so a temporary load is fine but signing is not possible until it is replaced. See [Firefox (experimental)](troubleshooting.md#firefox-experimental) for common failures.

## From a source checkout (contributors)

Development from a git checkout additionally requires **Node.js 20 or newer with npm** and **Bash + Python 3** for the full test suite. There are still zero runtime dependencies (no `npm install`).

```bash
cd /path/to/gemini-advice
npm run setup
```

From source, `npm run setup` stages `dist/chrome` (or `dist/firefox`), installs the native host via `bridge/install.mjs install`, merges the OpenCode entry and runs doctor. It accepts `--browser`, `--opencode-config`, `--no-opencode`, `--runtime-dir` and `--stage-out <dir>` (stages under `<dir>/<browser>`). The lower-level phases are `npm run stage -- chrome`, `node bridge/install.mjs install` / `doctor` / `uninstall` / `print-id`, and the OpenCode config shape is the same `mcp.servers.gemini` entry shown in [docs/bridge.md](../docs/bridge.md#opencode-configuration). Load `dist/chrome` (or `<scratch>/chrome`) as an unpacked extension and restart OpenCode as above.

Build the release binary with Bun (maintainer machine only):

```bash
npm run release:build          # dist-release/gemini-advice-linux-x64 + .sha256
node scripts/build-release.mjs --out /path/to/gemini-advice-linux-x64
```

Run `./test/all` for the static and unit suites; gated browser e2e and release-binary verification are described in [docs/testing.md](../docs/testing.md).
