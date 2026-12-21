# gemini-advice Manual

The end-user manual for gemini-advice: installing the extension and its local bridge, using the Gemini MCP tools from OpenCode, and fixing the problems users actually hit. It documents how to use the product, never the codebase internals.

This manual covers gemini-advice 0.2.0. Brave Origin on Linux is the supported v1 target; Firefox support is experimental.

## Chapters

- [Install](install.md) - prerequisites, one-command `npm run setup`, manual staging and loading in Brave Origin, installing the native messaging host, registering the MCP server in OpenCode, restarting, updating, uninstalling and experimental Firefox.
- [Usage](usage.md) - the six Gemini tools, quick examples, reading a result, choosing Chat, Tasks, Deep Research, images or search, and the privacy, permissions and kill-switch behavior.
- [Troubleshooting](troubleshooting.md) - native-host path problems, a hidden tab group, timeouts and partial answers, CAPTCHA or sign-in handoff, and the experimental Firefox target.
- [FAQ](faq.md) - quick answers about the Gemini API, windows/tabs, job handles, setup backups, tokens, generated media, privacy and platform support.

## What gemini-advice does

gemini-advice connects OpenCode agents to the real Gemini web app in your own signed-in Brave Origin browser. An agent asks a question through the Gemini MCP tools; the extension drives an owned Gemini tab pool in its own unfocused window and tab group (up to 3 concurrent jobs/tabs by default, one job per tab, a single long-job lane); the answer returns as a compact text result with a bounded preview, citations and a pageable full answer. Long or detached jobs return a job handle; with capture enabled (Chromium only), generated media is saved under your Downloads folder and reported as local file paths. Answers are advice only: verify them locally.

For developer documentation, see the [documentation map](../docs/README.md). For AI agents installing this for a user, start with the [agent install procedure](../agents/skills/install.md).
