#!/usr/bin/env bash
# Run the UI checks. CI's "UI checks" job runs `MOSAIC_COVERAGE=1 check-ui.sh unit`, so this is the
# one list both use; the browser tests run in CI's separate E2E jobs, and here unless `unit` is given.
# Usage: check-ui.sh [all|unit]
set -euo pipefail
cd "$(dirname "$0")/.."
mode="${1:-all}"
case "$mode" in all|unit) ;; *) echo 'Usage: check-ui.sh [all|unit]' >&2; exit 2 ;; esac
source scripts/lockfiles.sh
bash scripts/check-toolchain.sh node

# Build, coverage-policy, release and workflow invariants (Node and Python, no browser).
node --test scripts/build-inputs.test.mjs
python3 -m unittest discover -s scripts/tests -p 'test_coverage_feedback.py'
python3 -m unittest discover -s scripts/tests -p 'test_native_measure.py'
node --test scripts/tests/release-invariants.test.mjs
node --test scripts/tests/ci-workflows.test.mjs
node --test scripts/performance/report.test.mjs
node --test scripts/dev/css-rules.test.mjs
node --test scripts/tests/ui-styles.test.mjs
node --test scripts/tests/a11y-baseline.test.mjs
node --test scripts/tests/i18n-key-diff.test.mjs
# Interface text keys added, removed or renamed against the PR's base: information, never a failure.
if [[ -n "${COVERAGE_BASE_SHA:-}" ]]; then node scripts/i18n-key-diff.mjs "$COVERAGE_BASE_SHA"; fi

pnpm --dir ui lint
pnpm --dir ui check:biome
if [[ "${MOSAIC_COVERAGE:-0}" == "1" ]]; then
  # `unit` only collects the unit maps; CI merges them with the E2E jobs' maps in UI coverage.
  if [[ "$mode" == unit ]]; then pnpm --dir ui coverage unit; else pnpm --dir ui coverage; fi
else
  pnpm --dir ui test
  # User workflows run in Chrome and WebKit against the dev server's mock vault. The coverage
  # command already runs these with source instrumentation and merges their execution.
  if [[ "$mode" == all ]]; then pnpm --dir ui e2e; fi
fi
