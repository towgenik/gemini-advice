# Testing

How the verification harness is organized. Nothing here launches a browser, modifies the working repository, or writes to its `dist/`. Staging regression cases operate only on scratch copies under `$TMPDIR` and remove them when done.

## Suite map

`./test/all` is the single verification entrypoint. It runs every suite even when an earlier suite fails, then reports which suites failed and exits non-zero. Today there is one suite, the static suite.

- **`test/static`** discovers `test/static.d/*-test.sh` in filename order, skips `base-test.sh`, and runs each file in its own Bash process from the repository root. It keeps going after a failing file, writes each file's complete output to a fresh log under `$TMPDIR/gemini-advice-test.XXXXXX/`, prints the logs, and lists any skipped files. Before exiting it lists failed test files, so both summaries are visible even when a run fails. A skip alone does not fail the run.

Static test files and what each owns:

- **`layout-test.sh`** - required scaffold directories, workflows, and files exist; required directories and files are not symlinks and listed files are regular and non-empty; the runners and scripts are executable regular files; `CLAUDE.md` is a regular file containing only the `@AGENTS.md` pointer.
- **`extension-test.sh`** - runs `scripts/check-scaffold.mjs` against the blank boilerplate and checks that `scripts/stage.mjs` parses. It never executes staging.
- **`docs-test.sh`** - runs `scripts/check-doc-links.py`. The checker walks every Markdown file, skips fenced code blocks, inline code spans, and HTML comments while respecting escaped markers, checks inline links, linked images, nested labels, balanced destinations, titles, multiline link constructs, and reference definitions (including titles that look like links), allows directory targets, skips external schemes, rejects root-relative paths and paths escaping the repository, and makes no network requests.
- **`shell-test.sh`** - runs `bash -n` on every `*.sh` file and every file whose first line starts with `#!/bin/bash` (with or without arguments), including extensionless runners. When `shellcheck` is installed it lints the same files. Locally, a missing `shellcheck` is a reported skip; in CI (`CI` set) it fails because the workflow installs it.
- **`tooling-test.sh`** - runs `test/static.d/fixtures/tooling-cases.mjs` against scratch copies of the repository. It checks that the validator rejects extra runtime files, active HTML, the comment-stripper bypass, corrupt or symlinked runtime files, bad PNG filter bytes, invalid gecko IDs and versions, stray `manifest.json` files, extra actions, and extra permissions. It also exercises staging safety and cleanup, link-checker edge cases, and shebang-argument shell discovery. It never stages in, writes to, or launches a browser from the real repository.

Direct commands:

```bash
./test/all
npm run check
bash test/static.d/layout-test.sh
node scripts/check-scaffold.mjs
python3 scripts/check-doc-links.py
```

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

- Put a new area test under `test/static.d/` with a `*-test.sh` name. Extend the file that owns an existing area instead of adding another file for a small check.
- Check invariants that can fail for a real defect. No exact-tree dumps, output snapshots, heading snapshots, or tests for prose. The blankness rules in `check-scaffold.mjs` are a deliberate bootstrap exception.
- The static suite must never launch a browser, stage from or modify the working repository (including its `dist/`), open network connections, or depend on the user's browser profile. Tooling regression cases may exercise staging only inside scratch copies that are removed afterward.
- When real extension behavior exists, add a separate suite (for example `test/extension`) and register it in `test/all`. Keep focused unit tests separate from browser smoke tests, and gate browser tests so they never run in an everyday profile.
- If a check is skipped, make the reason explicit in the `skip` call. Do not silently skip required checks, especially in CI.

## CI

`.github/workflows/test.yml` runs on pushes and pull requests with `contents: read` permissions. It installs ShellCheck and Node.js 22, then runs `./test/all`. No npm install step is needed because the repository currently has zero dependencies.

## Browser verification later

The static suite cannot tell whether Chrome or Firefox accepts a manifest or renders a page correctly. Once implementation begins, verify browser-visible changes in the running browser using a disposable profile and a scratch or ignored staged build; see [`agents/skills/extension-development.md`](../agents/skills/extension-development.md). Automated checks do not replace that manual verification, and screenshots or recordings belong in the pull request, not the repository.
