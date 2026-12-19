# Extension Development

Read this before replacing extension placeholders, editing the manifest templates, or adding browser code. For the blank contract, see [docs/extension.md](../../docs/extension.md); for the directory map, see [docs/file-layout.md](../../docs/file-layout.md).

## Current state

The repository is an environment scaffold. `extension/` contains blank, script-free placeholders; `manifests/chrome.json` and `manifests/firefox.json` are un-staged templates; no `manifest.json` is tracked. Do not add extension behavior unless the task asks for implementation.

`scripts/check-scaffold.mjs` is a strict blankness gate, not a permanent design constraint. When real code lands, replace or relax the blankness rules in the same change and add tests for the real behavior. Keep checks that remain useful, such as manifest structure, referenced files existing, icon dimensions, and shared metadata parity.

## First implementation change

1. Confirm the requested scope and browser baseline. Both templates start at Chrome 148+ and Firefox 142+ with the standard `browser.*` namespace. Chrome withholds `browser.*` from extensions that declare `devtools_page` until Chrome 152, so raise the Chrome minimum or add an alias if a DevTools page is added. Lowering a minimum version or dropping a browser is a deliberate decision: document it in [docs/extension.md](../../docs/extension.md) and adjust both templates together.
2. For a substantial feature, copy `plans/0000-template.md` into a named plan under `plans/` before coding. Small fixes do not need a plan. A plan is not a spec; update `docs/` once behavior exists.
3. Remove placeholders you do not need. Keep the popup, options page, and side panel only if the extension actually uses them, and update both manifest templates together. Keep shared metadata identical and keep the manifest version equal to `package.json`.
4. Put real UI code in external files referenced by the placeholder HTML. MV3's default CSP blocks inline scripts and inline event handlers. Keep popup, options, and side-panel pages script-free until they have real behavior.
5. Keep background code in `background.js` as an ES module. Register listeners synchronously at the top level; store state in `browser.storage` or IndexedDB rather than globals; use alarms instead of long timers; never assume `window` or DOM APIs exist in the Chrome service worker.
6. Treat the side panel as browser-specific behind a shared UI: Chrome uses `side_panel` and its side-panel API, Firefox uses `sidebar_action` and the sidebar API. Feature-detect before calling either API.
7. If anything leaves the browser, update Firefox's `browser_specific_settings.gecko.data_collection_permissions` in the same change. This includes prompts or page content sent to Gemini or any other service. Replace the `.invalid` gecko ID with an ID the project controls before signing.
8. Run `./test/all` and the relevant checks from [testing.md](testing.md). Record user-visible changes in `CHANGELOG.md` under `## [Unreleased]`.

## Permissions, content scripts, and resources

- Add an API or host permission only in the change whose code uses it, and say why in the change. Prefer `activeTab` plus `scripting` over broad host permissions. The blank scaffold has no host permissions and only Chrome's `sidePanel` permission for the blank panel.
- Add `content_scripts` only when needed, with explicit `matches` and files that exist. Static content scripts are classic scripts: Chrome does not support `type: "module"` there, so do not use static `import` or `export` in them. Send messages to the background module for privileged APIs.
- Add `web_accessible_resources` only for files that pages or scripts actually fetch, using exact resources and matches. Content scripts do not need to be listed there.
- Do not add a bundler, framework, TypeScript, or runtime dependency without a concrete need. If one is added, update `docs/extension.md`, `docs/file-layout.md`, the staging flow, and tests in the same change.

## Browser smoke testing

Stage and load a build only when deliberately testing the browser surface. `npm run stage` writes ignored `dist/<browser>/` or a scratch location:

```bash
scratch=$(mktemp -d)
npm run stage -- chrome --out "$scratch"
# Load "$scratch/chrome" as an unpacked extension in a disposable Chromium profile.
# For Firefox: npm run stage -- firefox --out "$scratch" and load "$scratch/firefox/manifest.json"
# from about:debugging in a disposable Firefox profile.
rm -rf "$scratch"
```

- Never load test builds into the user's everyday browser profile.
- Inside the repository, staging only accepts the default ignored `dist/` directory; `--out` must point to a scratch directory outside the repository, such as the `mktemp -d` path above. Do not point it at tracked source directories.
- Clean up scratch profiles and staged directories when done. `dist/` is ignored and must never be committed.
- Verify the extension card or add-on page is error-free, the popup/options/panel open, and the service worker or event page reports no uncaught errors. Service-worker inactivity is normal when nothing is running.
- `./test/all` must never stage the working repository or launch a browser. Staging safety is exercised only against scratch copies that are removed afterward. Keep manual browser verification separate from the static suite and put screenshots or recordings in the pull request, not the repository.
