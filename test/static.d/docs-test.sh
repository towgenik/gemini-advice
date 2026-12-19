#!/bin/bash

set -euo pipefail

# shellcheck source=test/static.d/base-test.sh
source "$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)/base-test.sh"

require_command python3

if output=$(python3 "$ROOT/scripts/check-doc-links.py" 2>&1); then
  pass "$output"
else
  fail "local Markdown links resolve" "$output"
fi
