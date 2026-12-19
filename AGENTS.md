# AGENTS.md

gemini-advice is a browser extension, organized for agentic work in the style of [Omarchy](https://github.com/omacom/omarchy). **Current phase: environment scaffold only.** The extension is not implemented: `extension/` holds blank placeholders and the platform manifests live in `manifests/` as un-staged templates.

## Task Guides

Deeper instructions for specific kinds of work live in `agents/skills/`. Read the matching guide before starting:

- [`agents/skills/extension-development.md`](agents/skills/extension-development.md) - before replacing placeholders, changing manifests, or adding browser code
- [`agents/skills/testing.md`](agents/skills/testing.md) - before changing checks, tests, or the verification harness

## Documentation Layout

Four documentation trees, split by genre and audience:

- `agents/skills/` - task procedure ("do this when doing X"), for anyone working on the codebase
- `docs/` - reference on how the repository and boilerplate are shaped, for anyone working on the codebase; skills link here for depth
- `manual/` - end-user documentation for installing and using the extension, published; never codebase internals
- `plans/` - design proposals for substantial work, copied from [`plans/0000-template.md`](plans/0000-template.md); a plan is not a spec

Write a document when the thing it describes exists. Update the matching document in the same change as the behavior it covers. Keep one home for every fact and link to the canonical source (manifest template, package scripts, validator) instead of copying it.

## Repository Shape

[`docs/file-layout.md`](docs/file-layout.md) is the map. The short version:

- `extension/` - blank runtime files that get staged together
- `manifests/` - complete but un-staged MV3 templates for `chrome` and `firefox`
- `scripts/` - zero-dependency staging, link checking, and scaffold validation
- `test/` - Omarchy-style suite runner and static checks

## Scaffold Contract

These invariants hold while the repository is a blank scaffold. When implementation begins, follow the extension-development guide and retire the blankness gate deliberately.

- **No extension behavior yet.** Do not add listeners, API calls, content scripts, network requests, UI behavior, or features unless the task asks for implementation.
- **No `manifest.json` at rest.** `manifests/chrome.json` and `manifests/firefox.json` are templates; `npm run stage` copies the selected template(s) beside `extension/` into ignored `dist/<browser>/` for browser testing (`all` by default). The validator rejects any `manifest.json` outside ignored output and cache directories. Never edit or commit `dist/`.
- **Keep manifest parity.** Shared metadata stays identical across templates. Chrome uses the MV3 service worker (`background.service_worker`); Firefox uses the MV3 event page (`background.scripts`). Both use ES modules and the standard `browser.*` namespace. The baseline is Chrome 148+ and Firefox 142+; Chrome withholds `browser.*` from extensions that declare `devtools_page` until Chrome 152, so adding a DevTools page requires raising the Chrome minimum or adding an alias.
- **Least privilege.** The blank scaffold grants no host permissions, content scripts, or web-accessible resources. Chrome has only `sidePanel` for the blank side panel; Firefox has no API permissions and uses `sidebar_action` with `open_at_install: false`.
- **Declare data honestly.** Firefox sets `data_collection_permissions.required` to `["none"]`. Update it before anything leaves the browser, including page content or prompts sent to an API, and replace the `.invalid` gecko ID before signing.
- **Blankness is checked.** `scripts/check-scaffold.mjs` is a strict allowlist. Once real code lands, replace or relax its blankness rules in the same change as real tests; do not silently leave it failing or delete the gate without replacement.
- **No secrets or build output.** Never commit browser profiles, `.env` files, signing keys, packaged `.zip`/`.crx`/`.xpi` files, or `dist/`.
- **Scope discipline.** New permissions, dependencies, build tooling, or pages need a concrete reason in the change that uses them.

## Verification

```bash
./test/all          # static suite: layout, scaffold validator, links, shell
npm run check       # blank scaffold validator only
npm test            # alias for ./test/all
```

- Run the focused test file first (`bash test/static.d/<area>-test.sh`), then `./test/all` once at the end when shared files or runners changed.
- Always write full test output to a log file and read it from there; never pipe a run through `grep`, `head`, or `tail`.
- A test earns its place by catching a real regression. Extend the test that owns the area instead of adding a new file for a small check. No snapshots or exact-tree dumps. The scaffold validator's blankness checks are a deliberate, temporary exception and are replaced when implementation starts.
- Once the extension runs, verify visible changes in a disposable browser profile, never in the user's everyday profile. Put screenshots or recordings in the pull request, not in the repository.
- `scripts/stage.mjs` is opt-in for real smoke tests. Running `./test/all` must never stage the working repository, launch a browser, or write into the repository's `dist/`; tooling regression cases may invoke staging only inside scratch copies that they remove afterward.

See [`docs/testing.md`](docs/testing.md) for the suite contract.

## Style

- In Markdown (`agents/skills/`, `docs/`, `manual/`, `plans/`), write full lines - no hard wrapping at 80 columns; break only at structural boundaries like headings and list items.
- Two spaces for indentation, no tabs; UTF-8, LF, final newline.
- Prefer plain modern JavaScript (ES modules, `.mjs` for Node tooling) and zero runtime dependencies. Do not add a bundler or framework without a concrete need.
- Use `#!/bin/bash` for shell scripts and runners. Use `[[ ]]` for string and file tests and `(( ))` for numeric tests. In `[[ ]]`, leave variables unquoted and quote string literals when comparing values; quote variable expansions elsewhere.
- Keep HTML placeholders static and script-free until a surface is implemented. MV3 forbids inline script anyway.

## Git

- Commits are atomic: one coherent change per commit, no unrelated work mixed in.
- Use succinct imperative subjects; Conventional Commit prefixes (`feat:`, `fix:`, `docs:`, `test:`, `chore:`) are fine.
- Record user-visible changes under `## [Unreleased]` in [`CHANGELOG.md`](CHANGELOG.md).
- Version lives in `package.json` and in both manifest templates, kept equal by the scaffold validator. Bump all three together until a single-source build exists.
