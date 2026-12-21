# Testing

Read this before changing checks, tests or the verification harness. The suite map, `base-test.sh` contract and scanner behavior are in [docs/testing.md](../../docs/testing.md); the browser-side procedure is in [extension-development.md](extension-development.md); the e2e harness is described in [test/extension.d/README.md](../../test/extension.d/README.md).

## Workflow

1. Run the focused file for what you changed, capturing full output to a log and reading the log. For example: `bash test/static.d/docs-test.sh >/tmp/opencode/gemini-advice-docs-test.log 2>&1; cat /tmp/opencode/gemini-advice-docs-test.log`. For unit work: `node --test test/unit/protocol.test.mjs`.
2. If the change affects tests, extend the owning `test/static.d/*-test.sh` or `test/unit/*.test.mjs`. Add a new file only for a genuinely new area. Helper libraries must not end in `-test.sh`; the runner discovers by that suffix.
3. For validator, staging, link-checker or shell-scanner fixes, add the negative case to `test/static.d/fixtures/tooling-cases.mjs`; it runs only against scratch copies and must never write to the repository or `dist/`.
4. For manifest, content-script, icon, permission or staging-contract changes, run `npm run check` or `node scripts/check-scaffold.mjs` directly.
5. Run `./test/all` once at the end when shared files or runners changed. Read the printed log directory if a file fails; do not rerun just to see output.
6. Never pipe a test run straight into `grep`, `head` or `tail`; read the log file instead.
7. If `shellcheck` is missing locally, the shell test reports a skip. In CI it must be installed; do not add global suppressions, and use a narrow directive only for a concrete false positive.

## Suite map

`./test/all` is the aggregate entrypoint. It runs every suite even when an earlier suite fails, then reports which suites failed and exits non-zero. It registers exactly two suites: `test/static` and `test/unit/run`. It never launches a browser, touches a browser profile, opens a network connection or writes to the working repository's `dist/`.

| Suite | Entry point | Registered in `test/all` | Runs a browser |
| --- | --- | --- | --- |
| Static | `test/static` (`test/static.d/*-test.sh`) | yes | no |
| Unit | `test/unit/run` (`test/unit/*.test.mjs`) | yes | no |
| Extension e2e | `test/extension.d/e2e-mock.test.mjs` (and `harness.mjs` for self-check/smoke) | no, explicitly gated | yes, disposable only |
| Live smoke | manual only (disposable logged-in profile) | no | yes, logged-in disposable profile |

### Static suite

`test/static` discovers `test/static.d/*-test.sh` in filename order, skips `base-test.sh`, and runs each file in its own Bash process from the repository root. It keeps going after a failure, logs each file's complete output under `$TMPDIR/gemini-advice-test.XXXXXX/`, and lists skipped and failed files. A skip alone does not fail the run.

- `layout-test.sh` owns required directories, workflows and files, non-symlink/regular-file checks, executable runners, and the `CLAUDE.md` pointer.
- `extension-test.sh` runs `scripts/check-scaffold.mjs` against the real templates and `extension/` tree, and checks that `scripts/stage.mjs` parses; it never executes staging.
- `docs-test.sh` runs `scripts/check-doc-links.py`, which checks inline links, images, nested labels, balanced destinations, titles, multiline constructs and reference definitions, skips external schemes and code spans, rejects root-relative or escaping paths, and makes no network requests.
- `shell-test.sh` runs `bash -n` on every shell file and lints with `shellcheck` when installed; a missing `shellcheck` is a skip locally and a failure in CI.
- `tooling-test.sh` runs `test/static.d/fixtures/tooling-cases.mjs` against scratch copies: validator rejections (bad manifest keys, permissions, HTML, PNGs, gecko IDs, symlinks, stray `manifest.json`), staging safety and cleanup, link-checker edge cases, and shebang-argument shell discovery.

The validator is the structural contract for the real extension: MV3 shape, exact permissions and host access, both content-script worlds at `document_start`, shared-metadata parity, version parity with `package.json`, pinned key/ID, referenced files, PNG structure, HTML and script syntax. It is not a blankness gate.

### Unit suite

`test/unit/run` discovers `test/unit/*.test.mjs`, runs each with `node --test` from the repository root in its own process, and keeps going after a failure. Output is logged under `$TMPDIR/gemini-advice-unit.XXXXXX/`, skips (`# SKIP`) and failures are reported, and no tests at all is a failure.

Unit tests cover pure modules only: no browser globals, no live DOM, no `chrome.*`/`browser.*`, no network, and no writes outside `$TMPDIR`. Time is injected (virtual clocks, explicit `now`), and pure modules run under a scheduler that throws if they create a timer. Current areas include protocol and framing parity (classic content subset versus ESM), the Gemini frame parser, job reducer and watchdog, completion predicate and editor, selectors and extraction, store, tabs, native bridge/host/MCP, installer, and attachments.

## Extension e2e (gated)

Browser end-to-end tests live in `test/extension.d/` and are deliberately not registered in `./test/all`; run them explicitly, never in CI by default.

- **Real parts, real path:** the real staged extension in a disposable Brave Origin/Chromium profile, with the real native host, UDS broker and MCP stdio server where the test crosses that boundary. Only the remote Gemini page is a local Gemini-shaped mock; never stub the extension, bridge, parser or completion predicate. Media-capture runs must point browser downloads at a scratch Downloads directory inside the disposable profile, and bridge-level runs derive the socket path and token from the running system.
- **Negative controls:** removing a content script, breaking a selector, or disabling the MAIN world must make the run fail. A test that passes with the thing under test disabled is not evidence.
- **Event-driven waits:** wait on events and conditions with bounded deadlines. No fixed sleeps, no retry-until-green, no polling loops, no unbounded `waitFor`.
- **Runtime-derived identity:** read the extension ID, CDP port, socket path and bridge token from the running system instead of hard-coding them. Port 9222 is refused.
- **Isolation:** stage into a scratch directory outside the repository, use a fresh disposable profile with `HOME`, XDG variables and `TMPDIR` redirected there, and `trap` cleanup so browser processes, profiles and staged files are removed on success and failure.
- **One browser:** the harness takes an exclusive lock with stale-pid reclaim; a second concurrent run fails fast with `busy`. No parallel browser fleet on this machine.
- **Never:** touch the user's everyday Brave Origin profile or an existing browser session, use port 9222, stage into the repository's `dist/`, or commit a profile or staged build.
- Headless by default; headful runs need a real X/Wayland session and are only for debugging. Firefox cannot be driven by this harness (no CDP).
- The mock proves wiring, isolation and content-script injection. It cannot prove real selectors, streaming, login or Deep Research behavior; those need richer fixtures or gated live smoke. The richer suite is `GEMINI_ADVICE_E2E=1 node --test test/extension.d/e2e-mock.test.mjs` (or `npm run test:e2e:mock`, 31 scenarios). Do not report e2e as passing until the command actually ran.

### Live smoke

Driving the real Gemini `/app` is manual (no built-in live gate script and no CI) with a disposable logged-in profile. Use Temporary Chat where possible, keep one browser, and use one tab for single-flow checks or up to 3 dedicated tabs only for explicit parallel trials; close them afterward. Record an evidence bundle with commands, timestamps, editor variant and transport, confirm cleanup, and set no fake pass thresholds. Live browser-session latency baselines so far: 6 Temporary Chat samples with median first text 3.95 s, footer 7.18 s, settled 8.38 s, max 17.08 s; 5 foreground prompts with 0 ms post-footer answer-text lag (250 ms visible settle recommended); 3 parallel tabs with TTFT 4.09-4.64 s and all stop-gone 7.38 s versus about 21.5 s serialized; tuned P6 3-tab run all settled in 4.80 s versus 13.79 s theoretical serial (about 2.87x). Hidden/background tabs can defer DOM completion markers until woken and keep a 3000 ms settle. A manual live install in Brave Origin verified the installed extension end-to-end with `gemini_ask`, `gemini_reply`, `gemini_task` and health against a signed-in account; automated e2e still uses the mock Gemini page. If `shellcheck` is absent locally the shell test skips with an explicit reason; do not report that check as executed.

## Non-cheating rules

- Never stub the component under test in an integration test, and never assert on source text where behavior can be exercised instead.
- No fixed sleeps, no retry-until-green, and no "expected failure" that hides a regression. Wait on real events or conditions with a bounded deadline.
- A failing check is fixed in the code or replaced with a meaningful check. Never loosen a check just to turn it green.
- No snapshots, exact-tree dumps, heading snapshots or tests for prose.
- Skips must carry an explicit reason. Required checks never silently skip; in CI, a missing tool such as `shellcheck` fails instead.
- Completed live proofs include the command, timing and cleanup confirmation. Guest and signed-in runs are labeled with the editor variant and transport.

## Browser verification

The static and unit suites cannot tell whether Brave Origin accepts a manifest or renders a page. For browser-visible changes, stage and load in a disposable profile:

```bash
scratch=$(mktemp -d)
npm run stage -- chrome --out "$scratch"
# brave://extensions -> Developer mode -> Load unpacked -> "$scratch/chrome"
rm -rf "$scratch"
```

For Firefox: `npm run stage -- firefox --out "$scratch"` and load `"$scratch/firefox/manifest.json"` from `about:debugging` in a disposable Firefox profile. Never load a test build into the user's everyday profile, never commit a staged build or profile, and kill every browser you spawned before removing the scratch tree. Automated checks do not replace manual verification of the real `/app`; screenshots and recordings belong in the pull request, not the repository.

## Adding checks

- Put a new static area test under `test/static.d/` with a `*-test.sh` name. Extend the file that owns an existing area instead of adding another file for a small check.
- Put a new unit test under `test/unit/` as `<area>.test.mjs`. Keep it pure: inject time, avoid browser globals, and do not open sockets or write outside `$TMPDIR`.
- Check invariants that can fail for a real defect. If a check would fail only because someone edited the line it asserts, do not add it.
- The static and unit suites must never launch a browser, stage from or modify the working repository (including its `dist/`), open network connections, or depend on the user's browser profile. Tooling regression cases may exercise staging only inside scratch copies that are removed afterward.
- Browser-level checks belong in `test/extension.d/`, gated and disposable-profile only, never in `test/all`.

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

## CI

`.github/workflows/test.yml` runs on pushes and pull requests with `contents: read` permissions. It installs ShellCheck and Node.js 22, then runs `./test/all` (static and unit). There is no npm install step because the repository has zero dependencies, and the workflow never launches a browser.
