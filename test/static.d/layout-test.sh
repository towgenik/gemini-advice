#!/bin/bash

set -euo pipefail

# shellcheck source=test/static.d/base-test.sh
source "$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)/base-test.sh"

required_directories=(
  .github/workflows
  agents/skills
  docs
  manual
  plans
  manifests
  extension
  scripts
  test/static.d
)

for directory in "${required_directories[@]}"; do
  [[ -d $ROOT/$directory && ! -L $ROOT/$directory ]] || fail "required directory exists and is not a symlink: $directory"
done
pass "required scaffold directories exist"

required_files=(
  .github/workflows/test.yml
  AGENTS.md
  CHANGELOG.md
  CLAUDE.md
  README.md
  package.json
  agents/skills/extension-development.md
  agents/skills/testing.md
  docs/extension.md
  docs/file-layout.md
  docs/testing.md
  manual/README.md
  manifests/chrome.json
  manifests/firefox.json
  plans/0000-template.md
  scripts/check-doc-links.py
  scripts/check-scaffold.mjs
  scripts/stage.mjs
  test/all
  test/static
  test/static.d/base-test.sh
  test/static.d/docs-test.sh
  test/static.d/extension-test.sh
  test/static.d/fixtures/tooling-cases.mjs
  test/static.d/layout-test.sh
  test/static.d/shell-test.sh
  test/static.d/tooling-test.sh
)

for file in "${required_files[@]}"; do
  [[ -f $ROOT/$file && -s $ROOT/$file && ! -L $ROOT/$file ]] || fail "required file exists, is non-empty, and is not a symlink: $file"
done
pass "required scaffold files exist"

for runner in test/all test/static; do
  [[ -x $ROOT/$runner && ! -L $ROOT/$runner ]] || fail "runner is an executable regular file: $runner"
done
pass "test runners are executable"

for script in scripts/check-doc-links.py scripts/check-scaffold.mjs scripts/stage.mjs; do
  [[ -x $ROOT/$script && ! -L $ROOT/$script ]] || fail "script is an executable regular file: $script"
done
pass "scripts are executable"

[[ -f $ROOT/CLAUDE.md && ! -L $ROOT/CLAUDE.md ]] || fail "CLAUDE.md is a regular file"
claude_content=$(<"$ROOT/CLAUDE.md")
[[ $claude_content == "@AGENTS.md" ]] || fail "CLAUDE.md contains only the @AGENTS.md pointer" "$claude_content"
pass "CLAUDE.md points to AGENTS.md"
