# Build inputs

The repository records the tool versions used for development and CI:

| Tool | Source of truth | Setup |
| --- | --- | --- |
| Rust/Cargo | `rust-toolchain.toml` | Install rustup; invoking Cargo in this checkout selects the exact channel and components. |
| Node | `.nvmrc` | `nvm install && nvm use` (or install that exact version with your preferred manager). |
| pnpm | root `package.json` `packageManager` | `corepack enable pnpm`; Corepack and pnpm/action-setup consume this version. |

Run `bash scripts/check-toolchain.sh` before building. The current pins are the installed versions exercised by the architecture work, not a claim that they are the latest releases. Upgrade pins together in a dedicated PR, run the existing checks and production bundle build, and record results. The maintainer reviews tool pins monthly; dependency PRs arrive weekly.

CI reads these files, rather than repeating version numbers in workflows. Both the release build and signing job use the same Node pin; signing still installs no project dependencies and never runs the built app. The signing key and publication procedure are unchanged.

## Lockfiles

The pnpm lockfile also records pnpm’s own package-manager dependency and integrity hashes; that tool-only lock section was generated when adding `packageManager`. Future pin updates must update that section intentionally.

Use `pnpm install --frozen-lockfile`. Build/test/Clippy/coverage/benchmark Cargo commands use `--locked`; Tauri builds forward it to Cargo. Build/check entry points also fail if either lockfile changes, including when the underlying command fails. This detects accidental tool writes but does not restore or discard the change. Inspect it and perform dependency updates separately.

The workspace `Cargo.toml` builds six cipher crates (`age`, `scrypt`, `salsa20`, `chacha20`, `poly1305`, `chacha20poly1305`) optimized in the `dev` profile too. Unoptimized, one key derivation for an encrypted backup takes over ten seconds, which would make the tests and a debug build of the CLI unusable for that feature. Release builds are not affected: they optimize everything already.

`cargo update` in `scripts/release.sh` is an intentional exception: release preparation changes workspace versions and must refresh the lockfile. It retains its offline mode and existing authorization rules. Do not add `--locked` to an intentional dependency/version update.

`node --test scripts/build-inputs.test.mjs` exercises real stale-lock rejection in a disposable Cargo project, lockfile mutation detection, and artifact metadata integrity. It needs Node and Cargo but downloads no dependencies.

`pnpm --dir ui build` ends with `node scripts/check-ui-bundle.mjs dist`, so every production frontend build (the packaged smoke and the release build) fails if the bundle uses regex lookbehind (`(?<=`, `(?<!`). Mosaic supports macOS 12.0, whose WebKit (like macOS 13.0–13.2) has none and throws on such a regex. Source maps attribute each occurrence: Mosaic's own code never passes, and third-party code passes only for the exact patterns listed, with a reason, in `ALLOWANCES` in that script. The same `node --test` file covers the check.

The same script holds the entry to a size budget (`ENTRY_BUDGET`): the JavaScript `index.html` loads before the window can show anything (its script and module preloads) and its stylesheets, in raw bytes. A build over either limit fails and names the files. The limits sit a few percent above today's sizes (2.19 MB of JavaScript, 202 KB of CSS), so they stop growth rather than describe a target: when work makes the entry smaller, lower them in the same change. The PDF engine, the canvas editor and the tab views most launches never open (Board, Calendar, to-do list, Settings, Graph, chat, activity, notifications, task queries) are fetched on first use, which is what keeps the entry at this size: a new static import of one of them from always-loaded code brings it back and trips the budget. Lazy chunks are not counted; the weekly report records every chunk ([PERFORMANCE.md](PERFORMANCE.md)). Bytes alone would not notice a small view moving into the entry, so the script also names views the entry must never contain (`LAZY_ONLY_SOURCE`, by source map): Settings › Calendar accounts is one, because the Calendar view statically imports that section's wording and commands.

## Build records

After packaging, the release build writes `target/build-inputs.json` and uploads the **build-inputs** workflow artifact for 90 days. The job summary includes the source SHA, dirty flag, actual compiler/Cargo/Node/pnpm versions and artifact SHA-256 digests. The full JSON additionally contains lockfile hashes, pins, host architecture and Rust compiler/host details. It collects no environment variables or credentials. A missing tool, unreadable input or unsupported/symlink artifact fails recording.

The record is outside `release-assets`; the existing five public, signed-release assets stay unchanged. It is diagnostic build metadata, not a signature or provenance attestation, and does not promise bit-for-bit reproduction or verify the tool binaries. Runner image, SDK and platform differences may still affect bytes; workflow logs retain the runner image details.

When integrating the native-smoke or performance PRs, preserve their jobs and make their setup read the same pin files. Forward `--locked` through their Cargo/Tauri commands as well. Do not remove those lanes while resolving workflow conflicts.
