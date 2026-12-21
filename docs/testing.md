# Testing

How the verification harness is organized. `./test/all` runs only the static and unit suites: it never launches a browser, touches a browser profile, opens a network connection, or writes to the working repository's `dist/`. Staging regression cases operate only on scratch copies under `$TMPDIR` and remove them when done. Browser end-to-end tests are a separate, explicitly gated harness.

## Suite map

`./test/all` is the aggregate entrypoint. It runs every suite even when an earlier suite fails, then reports which suites failed and exits non-zero. It currently registers two suites: `test/static` and `test/unit/run`.

### Static suite (`test/static`)

- **`test/static`** discovers `test/static.d/*-test.sh` in filename order, skips `base-test.sh`, and runs each file in its own Bash process from the repository root. It keeps going after a failing file, writes each file's complete output to a fresh log under `$TMPDIR/gemini-advice-test.XXXXXX/`, prints the logs, and lists any skipped files. Before exiting it lists failed test files, so both summaries are visible even when a run fails. A skip alone does not fail the run.

Static test files and what each owns:

- **`layout-test.sh`** - required scaffold directories, workflows, and files exist; required directories and files are not symlinks and listed files are regular and non-empty; the runners and scripts are executable regular files; `CLAUDE.md` is a regular file containing only the `@AGENTS.md` pointer.
- **`extension-test.sh`** - runs `scripts/check-scaffold.mjs` against the real manifest templates and `extension/` tree, and checks that `scripts/stage.mjs` parses. It never executes staging.
- **`docs-test.sh`** - runs `scripts/check-doc-links.py`. The checker walks every Markdown file, skips fenced code blocks, inline code spans, and HTML comments while respecting escaped markers, checks inline links, linked images, nested labels, balanced destinations, titles, multiline link constructs, and reference definitions (including titles that look like links), allows directory targets, skips external schemes, rejects root-relative paths and paths escaping the repository, and makes no network requests.
- **`shell-test.sh`** - runs `bash -n` on every `*.sh` file and every file whose first line starts with `#!/bin/bash` (with or without arguments), including extensionless runners. When `shellcheck` is installed it lints the same files. Locally, a missing `shellcheck` is reported as a skip (keep that caveat when reporting local test results); in CI (`CI` set) it fails because the workflow installs it.
- **`tooling-test.sh`** - runs `test/static.d/fixtures/tooling-cases.mjs` against scratch copies of the repository. It checks that the validator rejects missing, duplicated, extra, or reordered content-script entries, a content-script URL repeated across the MAIN and ISOLATED worlds, and content-script drift between the Chrome and Firefox templates; a swapped Chrome key that no longer derives the pinned extension ID; orphan runtime files that no manifest, extension page, or reachable module import references; an offscreen permission without its page, an offscreen page without its permission, and an offscreen page whose script is missing; active HTML; corrupt or symlinked runtime files; bad PNG filter bytes; invalid gecko IDs and versions; stray `manifest.json` files; and extra permissions. It also exercises staging safety and cleanup, link-checker edge cases (comments, fenced and inline code, escapes, titles, balanced and multiline destinations, reference definitions), and shebang-argument shell discovery. It never stages in, writes to, or launches a browser from the real repository.

`scripts/check-scaffold.mjs` is the structural validator, not a blankness gate. For the un-staged templates and `extension/` it checks MV3 shape and allowlisted keys, exact permissions and host permissions (including the Chrome-only `offscreen` permission, its document, and its rejection on Firefox), the exact MAIN and ISOLATED content-script bundles in order (pinned per world, identical across templates, and no URL repeated across worlds) at `document_start`, shared-metadata parity across templates, version parity with `package.json`, the pinned Chrome key and that it derives the documented extension ID, every manifest- or page-referenced path as a regular non-symlink file, that every runtime file is reachable from a manifest, page, or module import, PNG structure and dimensions, extension HTML (external scripts only, no inline code or handlers, no forbidden tags), classic versus module script syntax, and that no `manifest.json` exists at rest outside ignored output directories.

### Unit suite (`test/unit/run`)

- **`test/unit/run`** discovers `test/unit/*.test.mjs`, runs each file with `node --test` from the repository root in its own process, and keeps going after a failing file. Each file's complete output is logged under `$TMPDIR/gemini-advice-unit.XXXXXX/` and printed. It reports files that logged a skip (`# SKIP`) and files that failed, exits non-zero on any failure, and refuses to pass with no tests.
- Unit tests cover the pure modules and CLI sandboxes only: no browser globals, no live DOM, no `chrome.*`/`browser.*`, no network, and no writes outside `$TMPDIR`. Time is injected (virtual clocks, explicit `now` values), and pure modules are exercised with a scheduler that throws if they create a timer. Areas grow with the modules - protocol/framing (including media sanitization), parser, job reducer/watchdog, completion/editor and settle windows, selectors/extraction, storage, tabs/tab pool, native bridge client, host/MCP concurrency admission and reserved control slots, installer, source setup orchestration, release CLI core, attachments, media tools and the background URL-fallback fixes suite - and the runner picks up every new `*.test.mjs` automatically. Current counts are recorded in [plans/0002-build-ledger.md](../plans/0002-build-ledger.md).

### Extension e2e (`test/extension.d`, gated)

Browser end-to-end tests belong in `test/extension.d/` and are deliberately not registered in `./test/all`. They are run explicitly by a developer, never by the aggregate runner and never in CI by default. The harness is described in [test/extension.d/README.md](../test/extension.d/README.md); the task procedure is [agents/skills/testing.md](../agents/skills/testing.md).

- **Harness and suite:** `node test/extension.d/harness.mjs --self-check` runs pure checks; `--mock` runs the harness-level smoke; `GEMINI_ADVICE_E2E=1 node --test test/extension.d/e2e-mock.test.mjs` (or `npm run test:e2e:mock`) runs the full 31-scenario mock Gemini suite in a disposable headless Brave Origin/Chromium. Node >= 22 (global WebSocket) and a Chromium-family browser >= 148 are required.

- **Real parts, real path:** a real staged extension in a disposable Brave Origin/Chromium profile, the real native host, UDS broker, and MCP stdio server. Only the remote Gemini page is a local Gemini-shaped mock; never stub the extension, bridge, parser, or completion predicate. Media-capture runs must point browser downloads at a scratch Downloads directory inside the disposable profile, never the user's Downloads folder.
- **Negative controls:** removing a content script or breaking a selector must make the run fail. A test that passes with the thing under test disabled is not evidence.
- **Event-driven waits:** wait on events and conditions with bounded deadlines. No fixed sleeps, no retry-until-green, no polling loops.
- **Runtime-derived identity:** read the extension ID, socket path, and bridge token from the running system instead of hard-coding them.
- **Isolation and cleanup:** stage into a scratch directory outside the repository, use a fresh disposable profile, and `trap` cleanup so spawned processes, profiles, and staged files are removed on success and failure. Never touch the user's everyday browser profile, an existing browser session, or port 9222, and never stage into the repository's `dist/`.
- **Live smoke is separate again:** driving the real Gemini `/app` is manual (no built-in live gate script and no CI) with a disposable logged-in profile. Keep one browser at a time; use up to 3 dedicated temporary-chat tabs only for explicit parallel trials and close them afterward. Record an evidence bundle with commands, timestamps, and cleanup confirmation; no fake pass thresholds. Live browser-session measurements (6-sample baseline: median first text 3.95 s, footer 7.18 s, settled 8.38 s, max 17.08 s; 5-prompt settle study: 0 ms post-footer answer-text lag, 250 ms visible settle recommended, hidden tabs stay at 3000 ms; 3-tab parallel trial: TTFT 4.09-4.64 s, all stop-gone 7.38 s vs ~21.5 s serialized; tuned P6 3-tab run: all tuned-settled 4.80 s vs 13.79 s serialized, about 2.87x) are separate from the extension e2e harness. A manual live install in Brave Origin verified the installed extension end-to-end with `gemini_ask`, `gemini_reply`, `gemini_task` and health against a signed-in account; automated e2e still uses the mock Gemini page. Hidden/background tabs can defer DOM completion markers until woken, so do not use them as wall-clock completion timers.

## Non-cheating rules

- Never stub the component under test in an integration test, and never assert on source text where behavior can be exercised instead.
- No fixed sleeps, no retry-until-green, and no "expected failure" that hides a regression. Wait on real events or conditions with a bounded deadline.
- A failing check is fixed in the code or replaced with a meaningful check. Never loosen a check just to turn it green.
- No snapshots, exact-tree dumps, heading snapshots, or tests for prose. The validator's structural checks are about real extension structure, not cosmetic text.
- Skips must carry an explicit reason. Required checks never silently skip; in CI, a missing tool such as `shellcheck` fails instead.
- Completed live proofs include the command, timing, and cleanup confirmation. Guest and signed-in runs are labeled with the editor variant and transport.

## Direct commands

```bash
./test/all
npm test
./test/static
npm run test:static
./test/unit/run
npm run test:unit
npm run check
npm run check:docs
python3 scripts/check-doc-links.py
bash test/static.d/layout-test.sh
node scripts/check-scaffold.mjs
node --test test/unit/release-cli.test.mjs
npm run release:build        # maintainer Bun build -> dist-release/gemini-advice-linux-x64
node test/extension.d/harness.mjs --self-check
node test/extension.d/harness.mjs --mock
GEMINI_ADVICE_E2E=1 node --test test/extension.d/e2e-mock.test.mjs
npm run test:e2e:mock
```

Release-binary verification is a maintainer check: build the binary with `npm run release:build`, then run it in a scratch `HOME`/`XDG_*` sandbox for `--version`, `--help`, `setup` (extension extraction, host manifest/launcher, OpenCode config, doctor, idempotent rerun), `doctor`, `print-id`, `mcp` initialize/tools-list and a native-host origin check. The compiled binary must never be committed; `dist-release/` is ignored.

## The base-test.sh contract

Every static test starts the same way:

```bash
#!/bin/bash

set -euo pipefail

# shellcheck source=test/static.d/base-test.sh
source "$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)/base-test.sh"
```

`base-test.sh` is a library. It refuses to be executed directly, finds the repository root from its own location, exports it as `ROOT`, and provides:

- `pass "description"` prints `ok - description`.
- `skip "description" [reason]` prints `ok - description # SKIP ...` and returns normally. Use `exit 0` afterwards only when later checks cannot run.
- `fail "description" [detail]` prints optional detail and `not ok - description` to stderr, then exits the test file. The runner continues with the next file.
- `require_command <cmd>` fails the file when a required command is unavailable.

Tests reference repository files through `$ROOT`, never the caller's working directory. Discovery matches `*-test.sh`; new helper libraries must not use that suffix. The runner explicitly skips the existing `base-test.sh`.

## Adding checks

- Put a new static area test under `test/static.d/` with a `*-test.sh` name. Extend the file that owns an existing area instead of adding another file for a small check.
- Put a new unit test under `test/unit/` as `<area>.test.mjs`. Keep it pure: inject time, avoid browser globals, and do not open sockets or write outside `$TMPDIR`. Extend the owning file when the area already exists.
- Check invariants that can fail for a real defect. For validator, staging, link-checker, or shell-scanner fixes, add the negative case to `test/static.d/fixtures/tooling-cases.mjs`; it runs only against scratch copies and cleans up.
- The static and unit suites must never launch a browser, stage from or modify the working repository (including its `dist/`), open network connections, or depend on the user's browser profile. Tooling regression cases may exercise staging only inside scratch copies that are removed afterward.
- Keep browser tests under `test/extension.d/` and out of `test/all`, gated so they run only in disposable profiles. See [`agents/skills/extension-development.md`](../agents/skills/extension-development.md) for staging.
- If a check is skipped, make the reason explicit in the `skip` call. Do not silently skip required checks, especially in CI.

## CI

`.github/workflows/test.yml` runs on pushes and pull requests with `contents: read` permissions. It installs ShellCheck and Node.js 22, then runs `./test/all` (static and unit). No npm install step is needed because the repository has zero dependencies, and the workflow never launches a browser.

## Browser verification

The static and unit suites cannot tell whether Chrome or Firefox accepts a manifest or renders a page correctly. Release-binary users do not run these developer staging commands: `gemini-advice setup` extracts the embedded extension. For browser-visible source changes, stage a build and load it in a disposable profile:

```bash
scratch=$(mktemp -d)
npm run stage -- chrome --out "$scratch"
# Load "$scratch/chrome" as an unpacked extension in a disposable Chromium profile.
# For Firefox: npm run stage -- firefox --out "$scratch" and load "$scratch/firefox/manifest.json".
rm -rf "$scratch"
```

Never load a test build into the user's everyday profile, and never commit a staged build or a browser profile. Automated checks do not replace manual verification of the real `/app`; screenshots and recordings belong in the pull request, not the repository. Related documents: [test/extension.d/README.md](../test/extension.d/README.md), [agents/skills/testing.md](../agents/skills/testing.md), [docs/README.md](README.md).
