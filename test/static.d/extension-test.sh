#!/bin/bash

set -euo pipefail

# shellcheck source=test/static.d/base-test.sh
source "$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)/base-test.sh"

require_command node

if output=$(node "$ROOT/scripts/check-scaffold.mjs" 2>&1); then
  pass "$output"
else
  fail "blank extension scaffold passes the validator" "$output"
fi

if output=$(node --check "$ROOT/scripts/stage.mjs" 2>&1); then
  pass "staging script parses without being run"
else
  fail "staging script parses" "$output"
fi

if output=$(node --check "$ROOT/scripts/setup.mjs" 2>&1); then
  pass "setup script parses without being run"
else
  fail "setup script parses" "$output"
fi

for script in scripts/release-cli.mjs scripts/build-release.mjs; do
  if output=$(node --check "$ROOT/$script" 2>&1); then
    pass "$(basename "$script") parses without being run"
  else
    fail "$(basename "$script") parses" "$output"
  fi
done
