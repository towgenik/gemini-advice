#!/bin/bash

# Shared helpers for static tests. Source this file; never execute it directly.

if [[ ${BASH_SOURCE[0]} == "$0" ]]; then
  printf 'source test/static.d/base-test.sh from a test; do not run it directly\n' >&2
  exit 1
fi

ROOT=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd -P)
export ROOT

pass() {
  printf 'ok - %s\n' "$1"
}

skip() {
  local reason="${2:-}"
  if [[ -n $reason ]]; then
    printf 'ok - %s # SKIP %s\n' "$1" "$reason"
  else
    printf 'ok - %s # SKIP\n' "$1"
  fi
}

fail() {
  local description="$1"
  local detail="${2:-}"
  if [[ -n $detail ]]; then
    printf '%s\n' "$detail" >&2
  fi
  printf 'not ok - %s\n' "$description" >&2
  exit 1
}

require_command() {
  command -v "$1" >/dev/null 2>&1 || fail "required command is available: $1"
}
