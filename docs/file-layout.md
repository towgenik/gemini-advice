# File layout

How `gemini-advice/` is organized. The layout follows Omarchy's split between instructions, reference docs, end-user manual, plans, source, automation, and tests.

## Top-level map

| Path | Responsibility |
| --- | --- |
| `AGENTS.md`, `CLAUDE.md` | Canonical agent contract; `CLAUDE.md` is only `@AGENTS.md` |
| `agents/skills/` | Task procedures read before working in an area |
| `docs/` | Reference on repository shape, extension boilerplate, and testing |
| `manual/` | End-user manual, authoritative for installing and using the extension |
| `plans/` | Substantial design proposals, copied from `plans/0000-template.md` |
| `manifests/` | Un-staged MV3 manifest templates, one per browser target |
| `extension/` | Blank runtime files that get staged beside a manifest |
| `scripts/` | Zero-dependency validation, link-checking, and staging automation |
| `test/` | Bash suite runners and static checks |
| `.github/` | CI and pull-request template |

## Extension and staging flow

`extension/` contains no `manifest.json`. Browsers load a directory containing both runtime files and a manifest, so keeping manifests under `manifests/` means nothing at rest is accidentally loadable and the browser differences stay explicit.

`npm run stage` combines `extension/` with a manifest template for each selected browser (`all` by default):

```text
manifests/<browser>.json + extension/**  ->  dist/<browser>/manifest.json + runtime files
```

`dist/` is gitignored generated output. Never edit or commit it. `scripts/stage.mjs` accepts a browser name (`chrome`, `firefox`, or `all`) and `--out <dir>` to stage into a scratch location outside the repository. Files named `.gitkeep` are excluded when staging.

`extension/content/` contains only `.gitkeep`; nothing there is registered in either manifest.

## Current files

- `extension/background.js` - comment-only module entry, loaded as Chrome's service worker or Firefox's event page
- `extension/popup.html` - static toolbar popup placeholder
- `extension/options.html` - static full-tab options placeholder
- `extension/sidepanel.html` - shared static panel placeholder (`side_panel` on Chrome, `sidebar_action` on Firefox)
- `extension/icons/icon{16,32,48,128}.png` - flat neutral-gray placeholder icons
- `manifests/chrome.json`, `manifests/firefox.json` - complete templates checked by `scripts/check-scaffold.mjs`

See [extension.md](extension.md) for the manifest and browser contract, and [testing.md](testing.md) for how the tree is verified.
