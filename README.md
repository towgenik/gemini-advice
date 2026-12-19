# gemini-advice

Browser extension workspace for `gemini-advice`, prepared for agentic development in the style of [Omarchy](https://github.com/omacom/omarchy).

**Status:** environment scaffold only. No extension behavior is implemented. The tracked tree contains no `manifest.json`; platform templates live in `manifests/` until deliberately staged into ignored `dist/`.

## Start Here

- [AGENTS.md](AGENTS.md) - canonical instructions for coding agents; `CLAUDE.md` points to it
- [docs/file-layout.md](docs/file-layout.md) - what every top-level directory is for
- [docs/extension.md](docs/extension.md) - the blank cross-browser extension contract
- [docs/testing.md](docs/testing.md) - verification harness and how to extend it
- [agents/skills/](agents/skills/) - task procedures for extension work and testing
- [plans/0000-template.md](plans/0000-template.md) - design-proposal template for substantial work

## Verify

Requires Bash, Node.js 20+, and Python 3. No dependency installation is needed.

```bash
./test/all       # static suite
npm run check    # blank extension scaffold validator
npm test         # alias for ./test/all
```

## Extension Boilerplate

`extension/` holds only blank, script-free placeholders:

- `background.js` - comment-only module entry
- `popup.html`, `options.html`, `sidepanel.html` - static placeholder pages
- `icons/` - neutral gray PNG placeholders at 16, 32, 48, and 128 px
- `content/` - empty content-script slot

`manifests/chrome.json` and `manifests/firefox.json` are complete Manifest V3 templates. They are intentionally not named `manifest.json` and are not staged. When a browser smoke test is intentionally needed, `npm run stage` copies the placeholders and the matching template into ignored `dist/<browser>/`; see [docs/extension.md](docs/extension.md).

## The Manual

The end-user manual lives in [`manual/`](manual/), which is its authoritative source. There are no user-facing chapters yet because there is no extension behavior yet.
