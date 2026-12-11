# Mosaic release runbook

This is the current procedure for preparing, publishing, and recovering releases.
It describes [release.sh](../scripts/release.sh), the [release workflow](../.github/workflows/release.yml),
and the [check workflow](../.github/workflows/check.yml). Update this document whenever
those behaviors change. Key rotation is [below](#rotating-the-release-key).

## Rules that keep a release reproducible

- A tag `vX.Y.Z` must be annotated and point to the exact commit named `Release X.Y.Z`.
  The commit must contain all intended code and matching version metadata. A tag
  annotation such as `Mosaic X.Y.Z` does not rename the underlying commit.
- Prepare from updated `origin/main`, after the intended changes have merged.
  The repository's `dev` integration policy still applies to development batches;
  release preparation does not pull unmerged feature branches into a release.
- Preserve the release commit when merging its PR. Publish its tag only after that
  commit is reachable from `origin/main` and the relevant CI checks are green.
- A branch push and a tag push are separate steps. Pushing the release tag starts
  the build and can ultimately publish downloads. Keep it local until publication
  is authorized. Do not merge PRs or replace remote tags outside the user's scope.
- Published release tags and downloadable assets are immutable. GitHub enforces this only
  with **immutable releases** turned on (repository Settings › General › Releases); the
  draft-then-publish flow works with it, since every asset is uploaded before publishing. Ship a new patch
  version for changes. Reusing a failed, unpublished version is an explicit exception
  described below, never an automatic response to CI failure.
- Release from a local Claude Code session on the Mac, never a cloud session: a cloud session
  cannot push the release tag, so it cannot start the release workflow.

The workflow currently has no [`run-name`](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax#run-name): its Actions title comes from the tagged
commit message. Tagging `Release X.Y.Z` produces the familiar **Release X.Y.Z** run
title. The workflow itself is **Universal macOS release**, and the downloadable
GitHub release title is **Mosaic X.Y.Z**. These are separate names.

## 1. Establish scope and prerequisites

Read the user's existing instructions before acting. Distinguish preparing files,
cutting a local release commit/tag, pushing a branch/PR, merging, and publishing.
Use authorization already given; this document does not grant publication permission.
If only file preparation is requested, stop before the script's commit/tag step.

Use macOS and the exact Rust, Node and pnpm versions in `rust-toolchain.toml`,
`.nvmrc` and `package.json` (see [build inputs](BUILD_INPUTS.md)). Run
`bash scripts/check-toolchain.sh` and install the dependencies
described in the [development guide](../README.md#develop). Local browser checks need
Chrome and Playwright WebKit. The release workflow installs both Rust macOS targets
and builds Intel plus Apple Silicon binaries; a local universal build is optional.

For GitHub writes, verify the account has access to `jacquat-jonathan/mosaic`:

```sh
gh auth status --hostname github.com
```

Git SSH access and GitHub CLI access are independent. If the work-managed account
rejects PR or release writes and the personal account is already configured, use
`gh auth switch --hostname github.com --user jacquat-jonathan` for the operation.
Record the previous active account and restore it afterward. Do not print tokens.

The protected GitHub environment `release` must hold `MOSAIC_RELEASE_PRIVATE_KEY`;
its reviewer approves the signing job. The key must match one of the public keys in
[`release-public-key.hex`](../src-tauri/release-public-key.hex). Use that file as the
source of truth, rather than copying a historical key or private-key path from a guide.
Never replace a signing key merely to get a failed job to pass.

## 2. Prepare the release branch and notes

Commands below assume Bash or zsh at the repository root. Replace `X.Y.Z` with the
agreed new version, which must be newer than `[workspace.package].version`.

```sh
release_version=X.Y.Z
release_tag="v$release_version"
release_repo=jacquat-jonathan/mosaic
git fetch origin
git status --short --branch
git switch -c "release/$release_version" origin/main
```

Start with a clean tree; preserve unrelated work instead of resetting or stashing
it without agreement. If the release branch or tag already exists locally or remotely,
inspect it and resume its actual state rather than creating a second preparation.
Verify the intended feature and fix commits are merged into `origin/main`.

Review everything since the last **published** release. Consolidate `## Unreleased`
in `CHANGELOG.md` into concise user-facing bullets, remove stale claims, and explicitly
mention removals or migration requirements. Use Markdown bullets; wrapped lines and
nested bullets must be indented. Preparation, preflight and packaging share one parser
that preserves continuations and refuses unindented prose instead of dropping it.

Commit note edits before cutting the release: `release.sh` requires tracked files
to be clean. Install dependencies and run the local gate on the intended source:

```sh
pnpm install --frozen-lockfile
pnpm --dir ui exec playwright install webkit
bash scripts/check.sh
```

The gate checks Rust formatting, Clippy and tests, TypeScript, Biome, Vitest, and
Chrome/WebKit workflows. Browser workflows use the mock vault, not a packaged app.
PR/main CI additionally enforces Rust coverage through `MOSAIC_COVERAGE=1`. UI checks,
two E2E Chrome shards and two E2E WebKit shards run in parallel; **UI coverage** merges their
coverage maps and enforces the combined UI floors after every test job passes.
PR CI also runs the [packaged native smoke harness](NATIVE_SMOKE.md) in an isolated
test bundle. Its test-only feature and bundle must never be included in release assets;
it does not replace universal/minimum-OS or manual release installation checks.
Report failures and environmental limitations accurately; do not silently skip checks.
The local Rust checks warm the Cargo cache needed by the script's offline lock update.

## 3. Cut and inspect the local release

When cutting the release is authorized, use the script instead of manually bumping
versions and later tagging a different commit:

```sh
bash scripts/release.sh "$release_version"
release_commit="$(git rev-parse "$release_tag^{commit}")"
test "$(git cat-file -t "$release_tag")" = tag
test "$(git show -s --format=%s "$release_commit")" = "Release $release_version"
git show --stat "$release_commit"
git show --no-patch "$release_tag"
git status --short
```

The script first checks updated remote main ancestry, permits only committed changelog
preparation beyond main, and refuses existing local or remote version tags. It never
fetches or publishes. The script updates four files, commits `Release X.Y.Z`, and creates an annotated tag
on that commit. Verify all of the following:

- `Cargo.toml` workspace version and `src-tauri/tauri.conf.json` version are `X.Y.Z`.
- The `mosaic-app`, `mosaic-cli`, and `mosaic-core` entries in `Cargo.lock` match.
- `CHANGELOG.md` has one dated `## X.Y.Z — YYYY-MM-DD` section with complete notes
  and an empty `## Unreleased` section. Use the maintainer's local release date.
- The release commit contains only the intended metadata changes, the tag annotation
  contains the notes, and the working tree is clean.

Inspect the local metadata with:

```sh
node scripts/release-preflight.mjs "$release_tag" --local
```

`--local` explicitly checks only the local snapshot, not publication eligibility. It
requires the exact tagged checkout, clean tracked source, annotated tag, commit title,
all version declarations/lockfile entries, empty Unreleased section and dated notes.

The script does not run tests or push anything. It points back to this runbook
for publication; use the separate branch and tag pushes below.
If it fails partway through, inspect the tree, commit, and tag before retrying;
do not rerun it blindly against an already bumped version.

## 4. Push and merge the release PR

Push only the branch, overriding any global `push.followTags` setting:

```sh
git -c push.followTags=false push -u origin "release/$release_version"
gh pr create --repo "$release_repo" --base main --head "release/$release_version" \
  --title "Release $release_version" --body-file /absolute/path/to/release-pr.md
```

Write that PR body file first with the final release scope and actual validation.
If a PR already exists, update it rather than creating another one. The handoff must
include the PR URL, release commit SHA, tag target, checks, and remaining steps.

Wait for **Required checks** to pass: it passes only when **Rust**, **UI checks**, every **E2E** job, **UI coverage** and **Packaged desktop smoke** did.
Merge the release PR while it is still up to date with `main`: if anything else merged
after the branch was cut, update the branch and append a fresh `Release X.Y.Z` snapshot
first (see [Preparation fails before a remote tag exists](#preparation-fails-before-a-remote-tag-exists)),
folding any new `## Unreleased` entries into the release notes.
The release workflow does not rerun the UI and E2E tests; it relies on the main `Check`
run of the release's merge, and preflight refuses that run unless the merge's tree is
exactly the release commit's tree.
If branch protection requires the former **UI** check, replace it with **UI coverage**,
which also requires every UI test job to succeed. When merge is authorized, use **Create a merge
commit** to preserve the tagged release commit; do not squash or rebase the release
PR. Merging creates a separate merge commit on `main`; keep the tag on the original
`Release X.Y.Z` commit. Do not recreate it at `HEAD` or `origin/main`.

If someone already squashed/rebased the PR, stop before publishing the tag. Identify
and verify the resulting `Release X.Y.Z` commit on `main`, including its tree and
validation, then repair only the unpublished local tag under the authorized scope.
Do not substitute a merge commit just to make an ancestry check pass.

After merge, refresh and verify:

```sh
git fetch origin
test "$(git rev-parse "$release_tag^{commit}")" = "$release_commit"
test "$(git show -s --format=%s "$release_commit")" = "Release $release_version"
git merge-base --is-ancestor "$release_commit" origin/main
gh run list --repo "$release_repo" --workflow check.yml --branch main --limit 5
```

Once the main `Check` run of the release's merge has finished, run the publication
preflight before pushing the tag. From the exact release commit (the release branch), it
checks everything the release workflow checks except the remote tag: tag metadata, the
earliest main merge containing the release and its tree, and that merge's `Check` run and
every required job:

```sh
git checkout "release/$release_version"
GH_REPO="$release_repo" node scripts/release-preflight.mjs "$release_tag" --pre-tag
```

Fix any failure now: once the tag is pushed, the tag ruleset makes a fix cost a new patch
version or a tag-replacement exception. If the shell was restarted,
restore `release_version`, `release_tag`, `release_repo`, and the recorded release
commit SHA; never reconstruct the SHA from the latest `main` tip.

## 5. Publish the tag and approve signing

After the checks above and publication authorization:

```sh
git push origin "refs/tags/$release_tag"
gh run list --repo "$release_repo" --workflow release.yml --branch "$release_tag" \
  --json databaseId,headSha,status,conclusion,url
```

Choose the new run for the expected `release_commit`. Its `rust` job runs the full
Rust check on macOS again; main's `Check` already ran the Rust tests on macOS in
**Packaged desktop smoke**, but not fmt or coverage there. It does not repeat
the UI checks or E2E shards: preflight already requires the main `Check` run that tested
this exact tree. Alongside it, its `build` job builds the universal app and CLI, verifies
the bundle, and packages the unsigned DMG, updater archive, manifest, and checksums. Before handing them
to signing it runs the release-built app once (`scripts/release-launch-check.mjs`): both slices
of the app and the CLI must declare macOS 12.0, the CLI's Intel slice must run under Rosetta,
and the app must open a window natively and as Intel, with settings and cache in a temporary
folder. The ui source maps, which the app no longer ships, are kept as the **ui-sourcemaps**
artifact. It also
retains a separate **build-inputs** workflow artifact and summary containing the
source SHA, actual tool versions, lockfile hashes and artifact digests. This is
diagnostic metadata, not signed provenance; the five public assets are unchanged.

The `rust` and `build` jobs have no release key and cannot publish. A Linux `Dependency audit`
job reruns `scripts/audit-dependencies.sh` on the release source; `sign` waits for all three.
The build restores a Rust dependency cache that only [release-cache.yml](../.github/workflows/release-cache.yml)
writes, from `main` pushes that change Cargo inputs and a weekly refresh; tag runs never save it.
A cache miss only makes the build slower. A read-only `preflight` job now runs first,
checking the metadata above, remote tag object/peeled SHA, main reachability and the
latest successful main `Check` run for the **earliest first-parent main commit containing
the release**. It requires every Check job except **CI feedback** by name (`requiredJobs` in
`scripts/release-preflight.mjs`; `scripts/tests/ci-workflows.test.mjs` derives the names
from `check.yml`, so a renamed job or changed shard count fails CI before a release); an
unsuccessful additional job also blocks. That merge's tree must equal the release
commit's tree, so the run tested exactly the released source. This binds validation to
the intended merge, not a later unrelated main commit. API errors, missing/truncated results and an
origin/main that the remote main does not fast-forward (per GitHub's compare API) fail closed;
a PR merged into main while the sign job runs does not. Fetch before retrying; do not move a tag to satisfy the check.

After the tag exists remotely, the same read-only check is available locally from an
exact checkout of that release commit:

```sh
GH_REPO="$release_repo" node scripts/release-preflight.mjs "$release_tag"
```

Build and sign check out the preflight's exact source SHA. Immediately before signing,
preflight repeats remote/source/check verification. No signing key is exposed to the
preflight or build jobs. The draft publication command repeats the check before writes.

When **Review deployments** appears in the run, the maintainer approves the
`release` environment. The `sign` job verifies that the tag matches the version,
checks hashes and the trusted signing key, signs the manifest, creates a draft,
uploads all assets, and publishes it. Do not run publication on `main`: the signing
job deliberately requires `refs/tags/vX.Y.Z`.

## 6. Verify completion

```sh
gh release view "$release_tag" --repo "$release_repo" \
  --json name,tagName,isDraft,isPrerelease,publishedAt,assets,url
git ls-remote origin "refs/tags/$release_tag" "refs/tags/$release_tag^{}"
```

Check that the release workflow succeeded, the release is public and not a
prerelease, its title is `Mosaic X.Y.Z`, and the remote tag still resolves to the
recorded release commit. There must be five uploaded release assets (GitHub's
automatic source-code downloads are additional):

| Asset | Purpose |
| --- | --- |
| `Mosaic-X.Y.Z-universal.dmg` | Manual installation |
| `Mosaic-X.Y.Z-universal.tar.gz` | In-app updater archive |
| `manifest.json` | Version, notes, archive and DMG name/hash/size, bundle and platform metadata |
| `manifest.sig` | Signature of the exact manifest bytes |
| `SHA256SUMS` | DMG and archive checksums (unsigned; the signed manifest covers both) |

Verify downloaded DMG/archive checksums against `SHA256SUMS` and the signed manifest, and manifest version,
archive and DMG name/hash/size, and notes against the intended release. Perform the
[installation check](../README.md#install-on-a-mac) in a test vault: version, bundled CLI,
note editing, and persistence after restart. From an older supported app, check
About & updates and the download/restart flow with notes and settings preserved.
Follow the README's app-specific macOS first-launch instructions; the app is
ad-hoc signed, not Apple-notarized. Report manual checks that remain outstanding.

A pushed tag, a green PR, an unsigned artifact, and a draft release each represent
intermediate states. Report publication complete only after the public release
and its full signed asset set are verified.

## Failed-release recovery

### Diagnose before changing refs or rerunning

Record the tag, peeled commit SHA, failed run/attempt/job, and error. Inspect both
the failed logs and release state with an account that can see drafts:

```sh
git ls-remote origin "refs/tags/$release_tag" "refs/tags/$release_tag^{}"
gh run view RUN_ID --repo "$release_repo" --log-failed
gh release view "$release_tag" --repo "$release_repo" \
  --json isDraft,isPrerelease,publishedAt,assets,url
```

Only a genuine `release not found` response with correct access establishes that
no draft/release exists. Authentication or network errors do not. Inspect active
attempts too; an older attempt must not publish a different build during recovery.

| Observed state | Recovery |
| --- | --- |
| Preparation/PR fails before any remote tag push | Fix the preparation and refresh its local release snapshot before publishing. |
| Transient runner/network failure; source unchanged; no draft/publication | Rerun the same tag/run after addressing the cause. |
| Signing/environment configuration failure; source unchanged; no draft | Fix the environment or restore the already trusted key, then rerun. |
| Failing test or build needs source changes | Merge the fix and cut a new patch release by default. |
| Existing draft for the unchanged tag | Repair the complete signed asset set and finish the draft. |
| Already published, even if defective | Keep its tag/assets immutable; ship a new patch release. |
| Request to reuse a failed, unpublished version | Use the explicitly authorized exception below. |

### Rerun unchanged source

For a transient or configuration failure with no existing draft/publication:

```sh
gh run rerun RUN_ID --repo "$release_repo" --failed
```

To start a fresh run of the same tag if needed:

```sh
gh workflow run release.yml --repo "$release_repo" --ref "$release_tag"
```

A [rerun uses the original source revision](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/re-run-workflows-and-jobs).
Fixes merged into `main` do not enter
an existing run, and rerunning a workflow does not rename its commit or run title.
Changing workflow code also requires a new source revision; it is not an environment fix.

### Preparation fails before a remote tag exists

Keep the same version while fixing its preparation PR. Verify that no remote tag
exists and no release run has started. Commit the fix, then append a fresh
`Release X.Y.Z` snapshot containing it (an empty commit is appropriate if release
metadata needs no change). Recreate only the local annotated tag on that snapshot,
including its complete release notes. The commit/annotation commands in the
unpublished-version exception below apply; skip its remote-tag replacement steps.

Revalidate the PR, preserve the new release commit when merging, and use the normal
first tag push. Do not push a stale local tag that predates the fix. If a remote
tag already exists, use the recovery paths for pushed tags instead.

### Source changes after a tag push: prefer a new patch version

Reproduce the logged failure, fix it on a branch from current `origin/main`, and
merge its PR after the required checks pass. Include deterministic regression
coverage where appropriate (for example, seed and query date fixtures using the
same clock in every test).

Then follow the normal process for the next patch version, including a new
`Release X.Y.Z` commit and tag. Carry forward the unpublished version's user-facing
notes so the public notes cover everything since the last published release.
Leave the failed tag/run as history. If a draft is being abandoned, handle that
draft explicitly; do not delete a published release or reuse its version.

### Exception: reuse a failed, unpublished version

This requires explicit authorization to replace the remote tag. Before doing so,
verify that no public release or draft exists, stop all older attempts for that
tag, and record the current remote **tag object** (not its peeled commit):

```sh
old_tag_object="$(git ls-remote origin "refs/tags/$release_tag" | awk '{print $1}')"
test -n "$old_tag_object"
```

After the fix is merged and green, create `release/X.Y.Z-recovery` from updated
`origin/main`. The version is already bumped: **do not rerun `release.sh` with the
same version**, since it correctly rejects that. Check all three lockfile versions,
both version declarations, and the complete dated notes. Update release metadata
if needed, then create a new dedicated release commit containing the fixed source:

```sh
git add CHANGELOG.md Cargo.toml Cargo.lock src-tauri/tauri.conf.json
git commit --allow-empty -m "Release $release_version"
recovery_commit="$(git rev-parse HEAD)"
```

The empty-commit option is intentional when the metadata is already correct: it
names a new release snapshot without rewriting the merged fix or branch history.
Push this recovery branch **without tags**, open its PR, wait for checks, and merge
with a merge commit as in step 4. Refresh and verify the recorded recovery commit:

```sh
git fetch origin
git merge-base --is-ancestor "$recovery_commit" origin/main
test "$(git show -s --format=%s "$recovery_commit")" = "Release $release_version"
release_notes="$(node scripts/release-notes.mjs CHANGELOG.md "$release_version")"
test -n "$release_notes"
git tag --force --annotate "$release_tag" "$recovery_commit" \
  -m "Mosaic $release_version" -m "$release_notes"
git push --force-with-lease="refs/tags/$release_tag:$old_tag_object" \
  origin "refs/tags/$release_tag"
```

Repeat the no-draft/no-publication and inactive-attempt checks immediately before
that push. The lease rejects a concurrent tag change; investigate instead of retrying
with unrestricted force. Confirm the new remote peeled SHA is `recovery_commit`,
record it as `release_commit`, and monitor the new run through steps 5–6. Replacing
the tag must include the fix **and** preserve the `Release X.Y.Z` commit title;
tagging the fix's PR merge commit repeats the 0.27.0 naming mistake.

### Repair an existing draft

The workflow's state-aware publication command inspects the authenticated release
listing and downloads every existing draft asset to compare exact hashes with the
complete, signed local set. It adds missing assets only. It never passes `--clobber`,
deletes an asset, replaces a tag, or edits a published release. A differing or unexpected
draft asset fails closed for maintainer investigation; do not rerun a new build over
an existing draft and assume its bytes are identical.

Recover the complete signed set from the exact tagged build. The `release-assets`
Actions artifact is unsigned and lacks `manifest.sig`; sign it only using the existing
trusted key in the protected environment (or an explicitly authorized isolated local
signing checkout). Never generate a replacement key or expose the signing secret.
The command verifies all five regular files, manifest signature against this source's
trusted public keys, archive hash/size, bundle/version/platform and both asset checksums. Signing and recovery
also require manifest notes/date and the complete publication notes to match the tagged
changelog, including wrapped continuations.

From the exact release checkout, inspect without changing anything:

```sh
GH_REPO="$release_repo" node scripts/recover-release-draft.mjs \
  "$release_tag" "$release_asset_dir"
```

For an authorized draft repair, resume missing uploads while leaving it in draft:

```sh
GH_REPO="$release_repo" node scripts/recover-release-draft.mjs \
  "$release_tag" "$release_asset_dir" --apply
```

Only with publication authorization, publish after rechecking the complete remote set:

```sh
GH_REPO="$release_repo" node scripts/recover-release-draft.mjs \
  "$release_tag" "$release_asset_dir" --apply --publish
```

An API failure is unknown state, never evidence of absence. A published release is
refused even if its assets match. A same-byte draft retry is idempotent, and a partial
upload resumes without replacing completed uploads. Keep one publisher per tag: the
workflow concurrency group serializes workflow runs, but cannot serialize a separate
human using GitHub directly. The API does not provide a transaction covering draft
inspection, uploads and publication; do not publish/edit the same draft concurrently.
Apply step 6 after publication. None of these scripts grants publication authorization.

## Rotating the release key

**Key history.** `39a9c21d…` signed 0.18.0 – 0.19.x; its private key was lost on 2026-10-16, so
it was dropped without a standby to take over. `c4e17594…` signs from 0.20.0 on. Installs of 0.19
and earlier trust only the lost key and need one manual download of 0.20.0 (the release notes say
so). The original 0.18.0 setup guide (in this repository's history as `docs/PUBLISHING.md`) describes
the lost key.

The app trusts every key listed in `src-tauri/release-public-key.hex` (one hex public key per
line, `#` comments). Keep **two**: the current key, which signs releases, and a standby key, which
signs nothing yet and is stored offline. Then a lost or leaked key can be retired without leaving
installed copies unable to update.

**Set up the standby key once, before the next release:**

```sh
node scripts/create-release-key.mjs /Volumes/<offline-disk>/mosaic-standby.pem
```

Give the path where the key will stay: offline storage such as an encrypted disk, not this
repository and not GitHub. The script refuses temporary folders (macOS purges them after a few
idle days, which is how a key was lost before), refuses paths inside the repository, and never
overwrites an existing file. It writes the private key readable only by you, prints its public
key and uploads nothing. Add the public key as a second line of `release-public-key.hex`
(`<hex>  # standby, created YYYY-MM-DD`) and release as usual. From that release on, installs
accept either key. The `sign` job warns while only one key is listed. Run with no arguments, the
script only prints its usage.

**To rotate** (routinely, or at once if the current key may have leaked):

1. Put the standby key in the `release` environment's `MOSAIC_RELEASE_PRIVATE_KEY` secret:
   `node scripts/create-release-key.mjs --upload <standby-key-path>`. It uploads only a key whose
   public key is already in `release-public-key.hex`, because the secret it replaces can't be read
   back.
2. In `release-public-key.hex`, remove the old key's line and mark the standby as current. Make a
   new standby key as above and add it as the second line.
3. Release. That release is signed with the former standby key, which every install that has the
   two-key list already trusts; from it on, the old key is no longer accepted.
4. Destroy the old private key everywhere it was kept.

Installs older than the first two-key release trust only the original key. To reach them after a
compromise, they need a manual download of the DMG (say so in the release notes). That is why the
standby key should ship as soon as possible.

If the **standby** key leaks, replace it: drop its line, add a new standby key, release, still
signing with the current key.

## Protection audit and trust boundary

Read-only inspection on 9 November 2026 found:

- The `release` environment restricts deployment to tags `v*` and requires reviewer
  `jacquat-jonathan`. Self-review is allowed and administrators may bypass protection.
- The active main ruleset requires a PR and the `Rust` and `UI coverage` checks. Replace them
  with `Required checks`, which passes only when every Check job passed, including
  **Packaged desktop smoke**: it is the only job that compiles, lints and tests the macOS-only
  code, so without it a PR that breaks the macOS build can merge. It
  allows merge, squash and rebase, with no approving-review minimum; release PRs must
  still use a merge commit to preserve their exact tagged commit.
- The active release-tag ruleset blocks creation, updates, deletion and non-fast-forward
  changes for `refs/tags/v*`, with a repository-administrator bypass.
- The legacy branch-protection endpoint returns 404; protection is provided by rulesets.

No settings were changed. These are observations, not permanent guarantees. Before
shipping, the signing reviewer must inspect the selected source/workflow, confirm the
current environment/ref policies, and approve only trusted code. The sign job executes
scripts from that source; preflight is an invariant check, not a sandbox against a
malicious release author or an administrator bypass. Private-key contents were not read.

## Regression and integration checks

`node --test scripts/tests/release-invariants.test.mjs` uses disposable local Git
repositories, fixture assets and freshly generated test keys. It exercises preparation,
annotated/lightweight refs, exact commit preservation, version/notes mismatch, failed or
missing checks, remote changes, signed assets, partial draft retries and published
refusal. It never contacts a real release or uses a release signing key. It runs in the
local check wrapper and PR CI. Actual universal bundle/native validation remains the
separate packaged smoke lane; keep that lane and the exact tool pins when combining
architecture improvements 09 and 12 with this workflow change.
