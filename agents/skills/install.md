# Install

Use this task guide when a user asks an agent to install or verify gemini-advice on their machine. The human procedure is [manual/install.md](../../manual/install.md); transport, paths and config details are in [docs/bridge.md](../../docs/bridge.md); failure diagnosis is in [manual/troubleshooting.md](../../manual/troubleshooting.md); repository rules are in [AGENTS.md](../../AGENTS.md).

## Single prompt

Copy the prompt below into an OpenCode agent. It runs the one-command setup, verifies the host and MCP config, and hands off only the steps that need a human (browser load/reload, Gemini sign-in or CAPTCHA, and an OpenCode restart). If working browser GUI automation is connected to the user's actual browser and the user explicitly asked the agent to load the extension, the prompt allows the agent to perform that one browser step itself.

```text
Install and verify gemini-advice on this machine. Work from the gemini-advice repository checkout: use the current directory if it contains package.json and bridge/install.mjs; otherwise locate or ask for the checkout path. Treat README.md, AGENTS.md, manual/install.md and docs/bridge.md as the facts authority. Do not edit tracked repository files, commit, or run npm install; the project has zero runtime dependencies.

Hard rules:
- Never print, read back, copy or log the bridge token, browser cookies, authorization tokens, account identity or the full contents of the OpenCode config. Report paths, modes, IDs and structural checks only.
- Never run install with --rotate-token. Never retry in a loop or poll; each bounded command or health check runs once.
- Never enter Google credentials, solve a CAPTCHA, or handle consent on the user's behalf. If sign-in or CAPTCHA is needed, stop that step and ask the user.
- Do not restart, kill or modify the user's browser profile yourself. The browser load/reload step below is for a human unless you have working browser GUI automation connected to the user's actual browser and the user explicitly asked you to perform it.
- Keep writes to the ignored dist/ tree, installer-managed host/runtime files, and the chosen OpenCode config/backup path. If you pass custom --opencode-config, --stage-out or --runtime-dir, make sure they are paths the user chose and are outside tracked repository files (avoid creating opencode.json at the repo root unless the user asked for project-local config).

Steps:
1. Preflight (read-only): confirm this is Linux and that package.json, scripts/setup.mjs, scripts/stage.mjs, manifests/chrome.json, manifests/firefox.json, extension/, bridge/install.mjs, bridge/config.mjs, bridge/native-host.mjs and bridge/mcp-server.mjs exist. Check node --version is >= 20, npm --version works, and opencode --version is >= 2.6.4. Check the target browser: Brave Origin 159+ by default, Google Chrome (Chromium 148+ manifest floor; 159+ tested) with --browser chrome, or Firefox 142+ experimental with --browser firefox. Run `git status --short` before changing anything. If a prerequisite fails, stop and report it.
2. From the repository root run:
   npm run setup -- --browser brave
   Use --browser chrome only if the user asked for Google Chrome, or --browser firefox only for experimental Firefox. Add --opencode-config <path> if they want a project-level or custom config; add --no-opencode only if they asked, or if setup cannot safely parse/update their existing config (symlinked or invalid JSON) and they want to proceed without changing it. Do not pass --no-opencode by default. Setup stages dist/chrome (or dist/firefox), installs the native host, updates the OpenCode config (creating a timestamped 0600 backup only when an existing file changes; unrelated entries are preserved), then runs doctor. Note whether your shell HOME/XDG_CONFIG_HOME matches the environment the GUI browser uses; if they differ, install from the same environment or tell the user to restart the browser from it.
3. Verify the automated checks once:
   - Run `npm run check` and require exit 0 (valid manifests and extension tree).
   - Run the doctor command setup printed; it includes --browser and --runtime-dir. Expect exit 0 and "doctor: all checks passed". Do not drop those flags for a custom runtime directory or non-Brave browser.
   - For Brave/Chrome, run `node bridge/install.mjs print-id` and require exactly pmmdhfddglheeneepgmodfmioghcihin. For Firefox, verify the staged dist/firefox/manifest.json exists and the ~/.mozilla/native-messaging-hosts/com.gemini.advice.json host manifest has allowed_extensions matching the manifest's gecko ID (the Chromium ID does not apply to Firefox).
   - If setup did NOT run with --no-opencode: validate the exact OpenCode config path setup printed, structurally without printing the file. Expect mcp.servers.gemini, or mcp.gemini only when the existing config uses the legacy top-level mcp shape, with type "local", command [absolute node path, <repo>/bridge/mcp-server.mjs], cwd <realpath of repo>, environment.GEMINI_ADVICE_RUNTIME_DIR matching the runtime directory setup/doctor used, timeout.execution >= 900000, pool true and codemode true. Output only "ok" or the failing field.
   - If setup ran with --no-opencode: skip OpenCode config validation; confirm the config file was not modified and give the user the snippet from setup output, rewriting it to mcp.gemini (instead of mcp.servers.gemini) when their existing config uses the legacy top-level mcp shape.
   If any check fails, read manual/troubleshooting.md, report the exact failing check and stop. Do not edit files the installer owns, weaken checks or loop retries.
4. Browser load/reload (human-interaction gate):
   - Brave/Chrome: the extension must be loaded unpacked from <repo>/dist/chrome. Ask the user to open brave://extensions (or chrome://extensions for Chrome), enable Developer mode, click "Load unpacked", select <repo>/dist/chrome, and confirm the card ID is pmmdhfddglheeneepgmodfmioghcihin, enabled, and that the loaded path is this same staged directory (a stale copy from another checkout shares the pinned ID). If already loaded from the same path, click Reload; if from another path or the ID differs, remove it and load from <repo>/dist/chrome again. Tell them to restart the browser if it reports the native messaging host missing or the host manifest/launcher changed.
   - Firefox (experimental): ask the user to open about:debugging#/runtime/this-firefox, choose Load Temporary Add-on, select <repo>/dist/firefox/manifest.json, and confirm the extension appears enabled. Firefox uses the sidebar instead of the popup and the gecko ID is a placeholder, so the load is temporary and cannot be signed. Tell them to restart Firefox if it reports the host missing or the host manifest/launcher changed.
   - If you have explicit authorization and working browser GUI automation connected to the user's actual target browser, perform that load/reload yourself, verify ID/enabled/loaded path, and close any tabs you opened.
5. Gemini sign-in (human-only): ask the user to open https://gemini.google.com/app in that browser (or use the extension popup's Open Gemini button), sign in if needed, complete any account chooser, consent or CAPTCHA, and confirm they can send a prompt. Never request credentials, cookies or tokens. Ask them to check the extension popup (or Firefox sidebar) for Bridge on, Gemini tab and Gemini ready.
6. OpenCode reload and health: tell the user to restart OpenCode (or reload its MCP servers) so the new gemini server starts. After restart, run `opencode mcp list` once and report whether gemini is connected or pending an OpenCode restart (do not loop). If the gemini MCP tools are available in your current session, call gemini_status once with {"action":"health"} and expect "bridge: connected"; otherwise mark live health pending a fresh OpenCode session. Do not poll. Do not call gemini_ask as part of installation unless the user asks for a live prompt check; if they do, call it once with wait_s 30, use gemini_result at most once on a generating handle, and never resend.
7. Final report: print a checklist with pass / fail / pending-human for each step. List the staged extension path, host manifest path, runtime directory, OpenCode config path and backup path if created (for Firefox list the .mozilla host manifest and temporary add-on path). State doctor exit, extension ID for Chromium targets, opencode mcp list result, and any health result only if actually observed. List the exact remaining human actions in order. Never claim the extension is loaded, signed in, or live-verified unless you observed it yourself.
```

## Ownership split

| Step | Owner | Notes |
| --- | --- | --- |
| Preflight, staging, host install, config merge, doctor | Agent | `npm run setup` is idempotent and refuses symlinks, invalid JSON, and unsafe paths. |
| Structural MCP config check, `npm run check`, `opencode mcp list` | Agent | Read-only; `opencode mcp list` may show `gemini connected` only after the MCP server starts. |
| Load/reload unpacked extension in `brave://extensions` / `chrome://extensions`, or temporary add-on in `about:debugging` | Human by default | Agent may do it only with explicit authorization and working browser GUI automation connected to the user's browser. |
| Gemini sign-in, consent, CAPTCHA | Human only | The extension never signs in and never solves a CAPTCHA. |
| Popup/sidebar badge check | Human, or agent with authorized GUI automation | Check Bridge on, Gemini tab, Gemini ready; verify only what was actually observed. |
| Restart OpenCode or reload MCP servers | Human only | The agent should not restart its own host process. |
| Live `gemini_status` health | Fresh agent session | One bounded call after restart; never poll or resend. |

## Safe commands

```bash
# From the repository root; idempotent. Use --browser chrome or firefox only when requested.
npm run setup -- --browser brave

# Use the exact doctor command setup printed (it includes --browser and --runtime-dir).
node bridge/install.mjs doctor --browser brave --runtime-dir '<runtime-dir-from-setup>'
node bridge/install.mjs print-id   # Chromium targets only

# Optional custom targets (keep project config paths outside tracked repo files).
npm run setup -- --browser chrome --opencode-config /path/to/project/opencode.json
npm run setup -- --no-opencode
npm run setup -- --help
```

## Boundaries

- The runtime directory is `$GEMINI_ADVICE_RUNTIME_DIR` when set, else `$XDG_RUNTIME_DIR/gemini-advice`, else `<dataDir>/run` (`~/.local/share/gemini-advice/run`, which persists across reboots). When the `/run/user/...` default is cleared at logout or reboot, re-run `npm run setup` with the same flags you originally used (browser, config path and runtime dir) so the token and MCP environment stay in sync.
- `npm run setup` preserves unrelated OpenCode keys and other MCP servers, keeps an existing larger `timeout.execution`, and writes a timestamped `0600` backup only when an existing regular OpenCode config file changes. It refuses symlinked config files/directories and invalid JSON before staging or installing host files.
- Stop and report if any prerequisite, `npm run check`, doctor check, config validation, or host install fails. Do not delete tokens, chmod arbitrary directories, or disable security checks to make a check pass.
- This guide is the canonical one-prompt agent install procedure; [manual/install.md](../../manual/install.md) remains the human walkthrough and [manual/troubleshooting.md](../../manual/troubleshooting.md) the failure reference.
