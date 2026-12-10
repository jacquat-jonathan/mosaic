# Publishing (moved)

This file was the one-time guide for publishing 0.18.0 from a personal computer. Its job list no
longer matches `.github/workflows/release.yml` (which has `preflight`, `rust`, `build` and `sign`
jobs), and the required checks are now `Rust` and `UI coverage`, so it was retired.

- Every release and failed-release recovery: [the release runbook](RELEASING.md).
- Rotating or replacing the release-signing key: [Rotating the release key](RELEASING.md#rotating-the-release-key).
- The release environment and rulesets as they are configured now:
  [Protection audit and trust boundary](RELEASING.md#protection-audit-and-trust-boundary).
- The original guide: `git show 90f69fa:docs/PUBLISHING.md`.
