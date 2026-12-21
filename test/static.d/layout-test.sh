#!/bin/bash

set -euo pipefail

# shellcheck source=test/static.d/base-test.sh
source "$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)/base-test.sh"

required_directories=(
  .github/workflows
  agents/skills
  bridge
  docs
  manual
  plans
  manifests
  extension
  scripts
  skills/gemini-advice
  test/extension.d
  test/static.d
  test/unit
)

for directory in "${required_directories[@]}"; do
  [[ -d $ROOT/$directory && ! -L $ROOT/$directory ]] || fail "required directory exists and is not a symlink: $directory"
done
pass "required directories exist"

required_files=(
  .github/workflows/test.yml
  AGENTS.md
  CHANGELOG.md
  CLAUDE.md
  README.md
  package.json
  agents/skills/extension-development.md
  agents/skills/install.md
  agents/skills/testing.md
  bridge/config.mjs
  bridge/framing.mjs
  bridge/install.mjs
  bridge/log.mjs
  bridge/mcp-server.mjs
  bridge/native-host.mjs
  bridge/protocol.mjs
  docs/README.md
  docs/bridge.md
  docs/extension.md
  docs/file-layout.md
  docs/testing.md
  manual/README.md
  manual/faq.md
  manifests/chrome.json
  manifests/firefox.json
  plans/0000-template.md
  scripts/build-release.mjs
  scripts/check-doc-links.py
  scripts/check-scaffold.mjs
  scripts/release-cli.mjs
  scripts/setup.mjs
  scripts/stage.mjs
  skills/gemini-advice/SKILL.md
  test/all
  test/static
  test/extension.d/README.md
  test/extension.d/harness.mjs
  test/extension.d/mock-gemini.mjs
  test/static.d/base-test.sh
  test/static.d/docs-test.sh
  test/static.d/extension-test.sh
  test/static.d/fixtures/tooling-cases.mjs
  test/static.d/layout-test.sh
  test/static.d/shell-test.sh
  test/static.d/tooling-test.sh
  test/unit/run
  test/unit/release-cli.test.mjs
  test/unit/setup.test.mjs
)

for file in "${required_files[@]}"; do
  [[ -f $ROOT/$file && -s $ROOT/$file && ! -L $ROOT/$file ]] || fail "required file exists, is non-empty, and is not a symlink: $file"
done
pass "required files exist"

for runner in test/all test/static test/unit/run; do
  [[ -x $ROOT/$runner && ! -L $ROOT/$runner ]] || fail "runner is an executable regular file: $runner"
done
pass "test runners are executable"

for script in bridge/install.mjs scripts/build-release.mjs scripts/check-doc-links.py scripts/check-scaffold.mjs scripts/setup.mjs scripts/stage.mjs; do
  [[ -x $ROOT/$script && ! -L $ROOT/$script ]] || fail "script is an executable regular file: $script"
done
pass "scripts are executable"

[[ -f $ROOT/CLAUDE.md && ! -L $ROOT/CLAUDE.md ]] || fail "CLAUDE.md is a regular file"
claude_content=$(<"$ROOT/CLAUDE.md")
[[ $claude_content == "@AGENTS.md" ]] || fail "CLAUDE.md contains only the @AGENTS.md pointer" "$claude_content"
pass "CLAUDE.md points to AGENTS.md"
