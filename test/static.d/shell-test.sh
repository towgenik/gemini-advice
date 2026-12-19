#!/bin/bash

set -euo pipefail

# shellcheck source=test/static.d/base-test.sh
source "$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)/base-test.sh"

files=()
while IFS= read -r -d '' file; do
  files+=("$file")
done < <(
  find "$ROOT" \
    \( -path "$ROOT/.git" -o -path "$ROOT/node_modules" -o -path "$ROOT/dist" -o -path "$ROOT/build" \
      -o -path "$ROOT/.venv" -o -path "$ROOT/vendor" -o -path "$ROOT/test/fixtures" \) -prune -o \
    -type f -print0
)

shell_files=()
for file in "${files[@]}"; do
  if [[ $file == *.sh ]] || grep -Eq '^#!/bin/bash([[:space:]]|$)' < <(head -n 1 -- "$file" 2>/dev/null); then
    shell_files+=("$file")
  fi
done

(( ${#shell_files[@]} > 0 )) || fail "shell files were discovered"

for file in "${shell_files[@]}"; do
  if ! output=$(bash -n "$file" 2>&1); then
    fail "shell syntax is valid: ${file#"$ROOT"/}" "$output"
  fi
done
pass "bash -n passed for ${#shell_files[@]} shell files"

if command -v shellcheck >/dev/null 2>&1; then
  for file in "${shell_files[@]}"; do
    if ! output=$(cd "$ROOT" && shellcheck -x "$file" 2>&1); then
      fail "shellcheck passes: ${file#"$ROOT"/}" "$output"
    fi
  done
  pass "shellcheck passed for ${#shell_files[@]} shell files"
elif [[ -n ${CI:-} ]]; then
  fail "shellcheck is installed in CI" "Install shellcheck before running ./test/all."
else
  skip "shellcheck lint" "shellcheck not installed"
fi
