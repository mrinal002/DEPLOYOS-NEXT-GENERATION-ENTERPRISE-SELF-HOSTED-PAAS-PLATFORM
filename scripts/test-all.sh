#!/usr/bin/env bash
# Runs the system tests with one process per file, side by side. Usage: scripts/test-all.sh [filter]
set -uo pipefail
cd "$(dirname "$0")/.."
: "${TEST_DATABASE_URL:?Set TEST_DATABASE_URL}"
NO_COLOR=1 timeout "${TEST_TIMEOUT:-170}" npx vitest run --config tests/vitest.config.ts "$@" > .tmp-test.log 2>&1
code=$?
grep -E '^ +(✓|×|→)|^ (✓|❯)|FAIL|Tests |Test Files|Duration' .tmp-test.log | cut -c1-300 | head -90
exit $code
