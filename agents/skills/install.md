# Install

Use this task guide when a user asks an agent to install or verify gemini-advice on their machine. The human procedure is [manual/install.md](../../manual/install.md); transport, paths and config details are in [docs/bridge.md](../../docs/bridge.md); failure diagnosis is in [manual/troubleshooting.md](../../manual/troubleshooting.md); repository rules are in [AGENTS.md](../../AGENTS.md).

## Single prompt

Copy the prompt below into an OpenCode agent. It downloads the self-contained Linux x64 release binary (no git clone, compiler, Node.js or npm install), runs `gemini-advice setup`, verifies the embedded extension and MCP config, and hands off only the human steps: browser load/reload, Gemini sign-in or CAPTCHA, and an OpenCode restart. If working browser GUI automation is connected to the user's actual browser and explicitly authorized by the user, the prompt allows the agent to perform that one browser step itself.

```text
Install and verify gemini-advice on this Linux x64 machine using the self-contained release binary. Do not clone the repository, compile anything, or install Node.js/npm; the single release binary embeds the extension, native messaging host and MCP server. Treat the binary's --help/setup output as the primary facts authority; the repository docs (README.md, manual/install.md, docs/bridge.md) at https://github.com/towgenik/gemini-advice are authoritative reference if reachable.

Hard rules:
- Never print, read back, copy or log the bridge token, browser cookies, authorization tokens, account identity or the full contents of the OpenCode config. Report paths, modes, IDs and structural checks only.
- Never pass --rotate-token to install commands. Never retry in a loop or poll; each bounded command or health check runs once.
- Never enter Google credentials, solve a CAPTCHA, or handle consent on the user's behalf. If sign-in or CAPTCHA is needed, stop that step and ask the user.
- Do not restart, kill or modify the user's browser profile yourself. The browser load/reload step below is for a human unless you have working browser GUI automation connected to the user's actual browser and the user explicitly asked you to perform it.
- Keep writes to binary-managed install/extension paths, the launcher/native-host files setup creates, and the OpenCode config/backup path setup chooses or the user explicitly selected. Do not edit tracked repository files or create a repo clone.

Steps:
1. Preflight (read-only): confirm Linux on x86_64 with glibc 2.25+ (`uname -s` is Linux, `uname -m` is x86_64, `ldd --version` or `getconf GNU_LIBC_VERSION`), curl is available, `opencode --version` is >= 2.6.4, and confirm the target browser (Brave Origin 159+ default; Google Chrome on Linux with --browser chrome; Firefox 142+ experimental only if requested). No Node.js/npm check is needed; the release binary is standalone.
2. Download the latest release binary without cloning:
   mkdir -p ~/.local/bin
   curl -fsSL https://github.com/towgenik/gemini-advice/releases/latest/download/gemini-advice-linux-x64 -o ~/.local/bin/gemini-advice.new
   chmod +x ~/.local/bin/gemini-advice.new
   ~/.local/bin/gemini-advice.new --version
   mv ~/.local/bin/gemini-advice.new ~/.local/bin/gemini-advice
   If practical, verify the download against the release's gemini-advice-linux-x64.sha256 asset before moving it; on a checksum mismatch, delete the temporary file, report it and stop. Do not use npm, git clone, or a compiler.
3. Run setup once and record its printed paths and results:
   ~/.local/bin/gemini-advice setup
   Add --browser chrome only if the user asked for Google Chrome, or --browser firefox only for experimental Firefox. Add --opencode-config <path> if the user wants a project-level/custom config. Add --no-opencode only if the user asked, or if setup cannot safely update an existing symlinked/invalid config and they want to proceed without touching it; do not pass it by default. Setup extracts the embedded extension, installs the native messaging host, updates the OpenCode config (creating a timestamped 0600 backup only when an existing file changes; unrelated entries are preserved), then runs doctor. Record the printed extension directory, host manifest path, runtime directory, OpenCode config path and backup path, doctor result and extension ID.
4. Verify the automated checks once:
   - Run the doctor command setup printed, or `~/.local/bin/gemini-advice doctor --browser brave --runtime-dir '<printed runtime dir>'` (use the actual browser and runtime flags setup printed). Expect exit 0 and "doctor: all checks passed".
   - For Brave/Chrome run `~/.local/bin/gemini-advice print-id` and expect exactly pmmdhfddglheeneepgmodfmioghcihin. For Firefox, expect setup's printed Firefox extension directory/manifest to exist and doctor to pass with --browser firefox; the Chromium ID does not apply to Firefox.
   - If setup did NOT run with --no-opencode: validate the exact OpenCode config path setup printed structurally, without printing the file. Expect mcp.servers.gemini (or mcp.gemini only when the existing config uses the legacy top-level mcp shape) with type "local", command [~/.local/bin/gemini-advice, "mcp"], cwd equal to the directory containing the binary (~/.local/bin), environment.GEMINI_ADVICE_RUNTIME_DIR equal to setup's printed runtime directory, timeout.execution >= 900000, pool true and codemode true. Output only "ok" or the failing field.
   - If setup ran with --no-opencode: skip OpenCode config validation; confirm the config file was not modified and give the user the snippet printed by setup (rewriting mcp.servers.gemini to mcp.gemini only if their existing legacy config uses the top-level mcp shape).
   If any check fails, read the troubleshooting guide at https://github.com/towgenik/gemini-advice/blob/main/manual/troubleshooting.md if reachable, report the exact failing check and stop. Do not edit installer-managed files, weaken checks or loop retries.
5. Browser load/reload (human-interaction gate):
   - Brave/Chrome: ask the user to open brave://extensions (or chrome://extensions), enable Developer mode, click "Load unpacked", select the extension directory setup printed, and confirm the card ID is pmmdhfddglheeneepgmodfmioghcihin, enabled, and loaded from that exact directory (a stale copy from another path shares the pinned ID). If gemini-advice is already loaded from that same directory, click Reload; if from another path or the ID differs, remove it and load the printed directory again. Ask them to restart the browser if it reports the native messaging host missing.
   - Firefox (experimental): ask the user to open about:debugging#/runtime/this-firefox, choose Load Temporary Add-on, select the manifest.json path setup printed, and confirm the add-on appears; Firefox uses the sidebar instead of the popup and the placeholder gecko ID means temporary loading only.
   - If you have explicit authorization and working browser GUI automation connected to the user's actual target browser, perform that load/reload yourself, verify ID/enabled/loaded path, and close any tabs you opened.
6. Gemini sign-in (human-only): ask the user to open https://gemini.google.com/app in that browser (or the extension popup's Open Gemini button), sign in if needed, complete any account chooser, consent or CAPTCHA, and confirm they can send a prompt. Never request credentials, cookies or tokens. Ask them to check the extension popup (or Firefox sidebar) for Bridge on, Gemini tab and Gemini ready.
7. OpenCode reload and health: tell the user to restart OpenCode (or reload its MCP servers). After restart, run `opencode mcp list` once and report whether gemini is connected or pending an OpenCode restart (do not loop). If the gemini MCP tools are available in your current session, call gemini_status once with {"action":"health"} and expect "bridge: connected"; otherwise mark live health pending a fresh OpenCode session. Do not poll. Do not call gemini_ask as part of installation unless the user asks for a live prompt check; if they do, call it once with wait_s 30, use gemini_result at most once on a generating handle, and never resend.
8. Final report: print a checklist with pass/fail/pending-human for each step. List the extension directory, host manifest path, runtime directory, OpenCode config path and backup path if created, doctor exit, extension ID for Chromium targets, opencode mcp list result, and any health result only if actually observed. List the exact remaining human actions in order. Never claim the extension is loaded, signed in or live-verified unless you observed it yourself.
```

## Ownership split

| Step | Owner | Notes |
| --- | --- | --- |
| Preflight, downloading release binary, `gemini-advice setup`, doctor | Agent | No clone/compile; binary embeds extension and bridge. Setup is idempotent and refuses symlinks, invalid JSON and unsafe extension paths. |
| Structural MCP config check, `opencode mcp list` | Agent | Read-only; `opencode mcp list` may show `gemini connected` only after the MCP server starts. |
| Load/reload unpacked extension in `brave://extensions` / `chrome://extensions`, or temporary add-on in `about:debugging` | Human by default | Agent may do it only with explicit authorization and working browser GUI automation connected to the user's browser. |
| Gemini sign-in, consent, CAPTCHA | Human only | The extension never signs in and never solves a CAPTCHA. |
| Popup/sidebar badge check | Human, or agent with authorized GUI automation | Check Bridge on, Gemini tab, Gemini ready; verify only what was actually observed. |
| Restart OpenCode or reload MCP servers | Human only | The agent should not restart its own host process. |
| Live `gemini_status` health | Fresh agent session | One bounded call after restart; never poll or resend. |

## Safe commands

```bash
# Users: download one self-contained binary (no clone, compile, Node.js or npm).
mkdir -p ~/.local/bin
curl -fsSL https://github.com/towgenik/gemini-advice/releases/latest/download/gemini-advice-linux-x64 -o ~/.local/bin/gemini-advice
chmod +x ~/.local/bin/gemini-advice
~/.local/bin/gemini-advice setup

# Rerun or verify with the flags setup printed.
~/.local/bin/gemini-advice doctor --browser brave --runtime-dir '<runtime-dir-from-setup>'
~/.local/bin/gemini-advice print-id   # Chromium targets only
~/.local/bin/gemini-advice --help

# Optional setup variants.
~/.local/bin/gemini-advice setup --browser chrome --opencode-config /path/to/project/opencode.json
~/.local/bin/gemini-advice setup --no-opencode
```

From a source checkout (contributors only; requires Node.js 20+): `npm run setup` stages `dist/chrome` and performs the equivalent source-based flow; `npm run release:build` builds `dist-release/gemini-advice-linux-x64` with Bun. Normal users should not need either command.

## Boundaries

- The runtime directory is `$GEMINI_ADVICE_RUNTIME_DIR` when set, else `$XDG_RUNTIME_DIR/gemini-advice`, else `<dataDir>/run` (`~/.local/share/gemini-advice/run`, which persists across reboots). When the `/run/user/...` default is cleared at logout or reboot, re-run `~/.local/bin/gemini-advice setup` with the same flags originally used so the token and MCP environment stay in sync.
- `gemini-advice setup` extracts the embedded extension into a managed directory (default `~/.local/share/gemini-advice/extension/chrome` or `firefox`) and replaces only an empty directory or a previous gemini-advice extension; it refuses symlinks and foreign non-empty directories. It preserves unrelated OpenCode keys and other MCP servers, keeps an existing larger `timeout.execution`, and writes a timestamped `0600` backup only when an existing regular OpenCode config changes.
- Stop and report if any prerequisite, download/checksum, setup extraction, doctor check, config validation or host install fails. Do not delete tokens, chmod arbitrary directories, or disable security checks to make a check pass.
- This guide is the canonical one-prompt agent install procedure; [manual/install.md](../../manual/install.md) remains the human walkthrough and [manual/troubleshooting.md](../../manual/troubleshooting.md) the failure reference.
