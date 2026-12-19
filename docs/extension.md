# Extension boilerplate

Reference for the blank cross-browser extension scaffold. Read [`agents/skills/extension-development.md`](../agents/skills/extension-development.md) before replacing placeholders or changing the manifest templates.

## Targets

| Concern | Chrome / Chromium | Firefox |
| --- | --- | --- |
| Template | `manifests/chrome.json` | `manifests/firefox.json` |
| Minimum version | Chrome 148 | Firefox 142 |
| Background | `background.service_worker`, ES module | `background.scripts`, ES module event page |
| Toolbar popup | `action.default_popup` | `action.default_popup` |
| Options | `options_ui`, full tab | `options_ui`, full tab |
| Side UI | `side_panel` plus the `sidePanel` permission | `sidebar_action`, `open_at_install: false`, no permission |
| Extension APIs | standard `browser.*` namespace | standard `browser.*` namespace |
| Data declaration | no key | `browser_specific_settings.gecko.data_collection_permissions.required: ["none"]` |

Chrome 148+ exposes the standard `browser.*` namespace for the scaffold's pages and background, and Firefox has it natively, so extension code can call `browser.*` on both targets. Chrome withholds `browser.*` from extensions that declare `devtools_page` until Chrome 152; the blank scaffold has no DevTools page. If one is added, raise `minimum_chrome_version` to 152 (and update this document and the validator) or keep using `chrome.*` with an alias. Chrome uses a service worker and Firefox uses an event page because Firefox does not support `background.service_worker`; the same `background.js` module runs in both. The side-panel HTML is shared, but the APIs behind it differ between browsers and should be feature-detected when implemented.

Firefox requires `browser_specific_settings.gecko.id` for MV3 signing. The blank value `gemini-advice@example.invalid` is a deliberate development placeholder: replace it with a stable ID the project controls before submitting to addons.mozilla.org. `data_collection_permissions.required` is a real declaration, not boilerplate. `["none"]` is correct only while nothing leaves the browser; update it before sending any data off-device, including page content or prompts sent to an API.

Canonical references: [Chrome manifest reference](https://developer.chrome.com/docs/extensions/reference/manifest), [Chrome `browser.*` namespace](https://developer.chrome.com/docs/extensions/develop/concepts/browser-namespace), [MDN `background`](https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/manifest.json/background), [MDN `browser_specific_settings`](https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/manifest.json/browser_specific_settings), [Firefox data consent](https://extensionworkshop.com/documentation/develop/firefox-builtin-data-consent/).

## Shared metadata and file contract

- Both templates must agree on `name`, `version`, `description`, `icons`, `action`, and `options_ui`. The version must be a three-part numeric version (SemVer core; browsers reject pre-release tags) and must match `package.json` (`0.1.0` initially).
- All manifest paths are relative to the staged extension root (`extension/`); no absolute paths, `..` segments, remote URLs, or symlinks.
- Every referenced path must exist as a regular file under `extension/`.
- Icons are PNG with dimensions matching their manifest size keys: 16, 32, 48, and 128. The validator checks PNG chunks, CRCs, IHDR fields, scanline filter bytes, zlib image data, and dimensions. Chrome does not accept SVG extension icons.
- `background.js` is a comment-only ES module. `popup.html`, `options.html`, and `sidepanel.html` are identical static placeholder shells with no scripts, styles, forms, links, or external URLs.
- `extension/content/` stays empty (`.gitkeep` only) until a real content script is registered.

`manifests/` is not loadable on its own. `npm run stage` materializes `dist/<browser>/` by copying `extension/` and a template renamed to `manifest.json`. That output is ignored and should be created only for a deliberate browser smoke test. `npm run stage -- chrome --out <dir>` or `firefox` stages one target; `all` is the default. Inside the repository, staging is allowed only under ignored `dist/`; any `--out` value must otherwise name a scratch directory outside the repository. Scratch targets are never overwritten, and staging is built in temporary sibling directories before anything is published.

## Blankness guardrails

`scripts/check-scaffold.mjs` enforces the blank scaffold before real code exists:

- No `manifest.json` anywhere in the repository at rest. The validator scans the repository outside ignored output and cache directories, so a stray manifest in the root, `extension/`, `manifests/`, docs, or fixtures fails.
- Manifest version 3; shared metadata identical across templates; valid three-part numeric version matching `package.json`.
- Exact top-level key allowlists and action/options shapes, exact background shapes, Chrome permissions exactly `["sidePanel"]`, and no other permission arrays. Firefox requires a valid email-like or GUID gecko ID of at most 80 characters, a minimum version of 142 or newer, and `data_collection_permissions.required` of `["none"]`.
- Every manifest-referenced path exists as a regular file under `extension/`; every icon passes PNG structural validation at the declared size.
- `background.js` contains only comments and whitespace; each HTML page equals the canonical placeholder shell; no extra runtime files exist; no symlinks exist under `extension/`.
- `extension/content/` contains only `.gitkeep`.

This is a temporary bootstrap gate. Once implementation begins, replace or retire the blankness rules in the same change that adds real code and real tests. Do not leave the validator red or delete it without a replacement.

## Adding capabilities later

- **Permissions:** add API or host permissions only in the change whose code uses them. Prefer `activeTab` plus `scripting` over broad host access. The blank scaffold has no `storage`, `tabs`, `scripting`, or host permissions on purpose.
- **Content scripts:** register `content_scripts` only when needed, with explicit `matches` and files that exist. Static content scripts are classic scripts: Chrome does not support `type: "module"` there, so no static `import` or `export`. Message the background module for privileged work.
- **Web-accessible resources:** omit until needed. Expose the exact files and matches required, never broad globs or scripts unnecessarily.
- **Background code:** register listeners synchronously at the top level, keep state in `browser.storage` or IndexedDB rather than globals, use alarms rather than long timers, and do not assume `window` or DOM in a service worker.
- **Pages:** MV3's default CSP blocks inline scripts and inline event handlers. Put any future JavaScript in separate files shipped in the staged extension.
- **Build tooling:** none beyond staging. Add a bundler, framework, or dependency only when a concrete feature needs it, and update this document and the skill with that change.

## Deliberately not included

No API keys, network code, content scripts, host permissions, analytics, signing material, icon artwork, packaging pipeline, release workflow, or product behavior. The browser targets are the working baseline (Chrome 148+, Firefox 142+; Firefox 142 is the minimum that supports `data_collection_permissions` on Firefox for Android as well as desktop). Changing them is an implementation decision, not scaffold maintenance.
