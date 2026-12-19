#!/usr/bin/env bash
# Build a real app bundle with an explicit test-only host. Never install or publish this artifact.
# Usage: native-smoke.sh [--skip-build]
#        native-smoke.sh --performance <artifacts-dir> <notes> <launches>
# --performance is the weekly report's native stage (docs/PERFORMANCE.md): the same journey on a
# release-profile bundle, then <launches> measured launches of a vault with <notes> generated notes.
set -euo pipefail
cd "$(dirname "$0")/.."
export PATH="/opt/homebrew/opt/rustup/bin:$HOME/.cargo/bin:$PATH"
smoke_config='{"productName":"Mosaic Native Smoke","identifier":"dev.jona.mosaic.native-smoke"}'
if [[ "${1:-}" == --performance ]]; then
  artifacts="${2:?Usage: native-smoke.sh --performance <artifacts-dir> <notes> <launches>}"
  notes="${3:?Usage: native-smoke.sh --performance <artifacts-dir> <notes> <launches>}"
  launches="${4:?Usage: native-smoke.sh --performance <artifacts-dir> <notes> <launches>}"
  mkdir -p "$artifacts"
  # Release profile, as shipped: a debug host would time unoptimized Rust. Still the smoke bundle
  # (test-only feature and identifier), still never installed or published.
  MOSAIC_SIDECAR_PROFILE=release VITE_NATIVE_SMOKE=1 pnpm tauri build --features native-smoke \
    --config "$smoke_config" -- --locked 2>&1 | tee "$artifacts/bundle-build.log"
  python3 scripts/native-smoke/run.py 'target/release/bundle/macos/Mosaic Native Smoke.app' \
    --artifacts "$artifacts" --notes "$notes" --launches "$launches" 2>&1 | tee "$artifacts/journey.log"
  exit 0
fi
mkdir -p target/native-smoke
if [[ "${1:-}" != --skip-build ]]; then
  pnpm --dir ui build 2>&1 | tee target/native-smoke/production-build.log
  node scripts/build-summary.mjs
  MOSAIC_SIDECAR_PROFILE=debug VITE_NATIVE_SMOKE=1 pnpm tauri build --debug --features native-smoke \
    --config "$smoke_config" \
    2>&1 | tee target/native-smoke/bundle-build.log
fi
# No install.sh invocation, /Applications writes, signing secrets, or real update requests.
# After the journey it measures one launch on a small generated vault, so every pull request proves
# the measurement the weekly report relies on still works.
python3 scripts/native-smoke/run.py 'target/debug/bundle/macos/Mosaic Native Smoke.app' 2>&1 | tee target/native-smoke/journey.log
# --workspace, though only mosaic-app has these tests: it resolves the same dependency features as
# the full `cargo test --workspace` CI runs next, so both use one test build.
cargo test --locked --workspace update::binary::tests -- --skip finds_and_verifies_the_published_release 2>&1 | tee target/native-smoke/signature-fixtures.log
cargo test --locked --workspace update::native_smoke_tests -- --nocapture 2>&1 | tee target/native-smoke/update-fixtures.log
