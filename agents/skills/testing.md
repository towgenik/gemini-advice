# Testing

Read this before changing checks, tests, or the verification harness. See [docs/testing.md](../../docs/testing.md) for the suite map, `base-test.sh` contract, and scanner behavior.

## Workflow

1. Run the focused file for what you changed, capturing full output to a log and reading the log. For example: `bash test/static.d/docs-test.sh >/tmp/gemini-advice-docs-test.log 2>&1; cat /tmp/gemini-advice-docs-test.log`.
2. If the change affects tests, extend the owning `test/static.d/*-test.sh` file. Add a new `*-test.sh` only for a genuinely new area. Helper libraries must not end in `-test.sh`; the runner discovers by that suffix. For validator, staging, link-checker, or shell-scanner fixes, add the negative case to `test/static.d/fixtures/tooling-cases.mjs`; it runs only against scratch copies and must never write to the repository or `dist/`.
3. For manifest, HTML placeholder, icon, or staging-contract changes, run `npm run check` or `node scripts/check-scaffold.mjs`. Standard static tests never stage the working repository; staging behavior is exercised only against scratch copies in `test/static.d/fixtures/tooling-cases.mjs`.
4. Run `./test/all` once at the end when shared files or runners changed. Read the printed log directory if a file fails; do not rerun just to see output. Never pipe a test run straight into `grep`, `head`, or `tail`.
5. If `shellcheck` is missing locally, the shell test reports a skip. In CI it must be installed; the workflow handles that. Do not add global shellcheck suppressions; use a narrow directive only for a concrete false positive.

## Rules for checks

- Tests earn their place by catching a real regression. If a check would fail only because someone edited the line it asserts, do not add it. No snapshots, exact-tree dumps, or prose assertions.
- The blankness rules in `scripts/check-scaffold.mjs` are a deliberate temporary guard while the repository is a blank scaffold. Once real extension code lands, replace or relax them in the same change as real feature tests. Do not leave the gate failing and do not delete the file without replacement checks for manifests, referenced files, icons, and versions.
- Static checks never launch a browser, touch the network or user profiles, or modify the working repository or its `dist/`. Staging regression cases run only against scratch copies under the temporary directory and clean up afterward.
- Test files use `#!/bin/bash`, `set -euo pipefail`, source `base-test.sh`, reference files through `$ROOT`, and call `fail` with a clear description plus diagnostic detail. Use `skip` only for an environment limitation and include the reason.
- Future browser tests belong in a separate, explicit suite registered in `test/all`, gated so they run only in disposable profiles and never against the user's everyday browser.
