#!/bin/bash

set -euo pipefail

# shellcheck source=test/static.d/base-test.sh
source "$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)/base-test.sh"

require_command node

if output=$(node "$ROOT/test/static.d/fixtures/tooling-cases.mjs" "$ROOT" 2>&1); then
  pass "$output"
else
  fail "tooling regression cases pass" "$output"
fi
