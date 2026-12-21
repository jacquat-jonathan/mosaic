# Coverage policy and CI feedback

`coverage-policy.json` is the authoritative source for every floor. Changes to that policy
require an explicit review; reporting scripts do not create new percentage gates.

| Command | Measured scope | Required floor |
| --- | --- | --- |
| `pnpm coverage` | Rust workspace plus merged UI unit/browser execution | Rust 75% lines; UI 83% lines, 81% statements, 74% branches, 78% functions |
| `MOSAIC_COVERAGE=1 bash scripts/check-rust.sh` | Rust workspace | 75% lines |
| `pnpm --dir ui coverage` or `coverage report` | Combined canonical Istanbul unit and browser maps | The UI floors above; missing either input layer, or a source file no test loaded, fails |
| `pnpm --dir ui coverage unit` | Collect unit/component maps, plus JUnit diagnostics | Tests must pass; collection alone is not the merged percentage gate |
| `pnpm --dir ui coverage e2e ...` | Collect browser maps (CI passes `e2e/flows/`, the only specs that write them) | Tests must pass; a shard without the coverage flow can have no maps |
| `pnpm --dir ui exec vitest run --coverage` | Direct all-source unit-only Istanbul report | 29% lines/statements, 25% branches, 24% functions |
| Ordinary `pnpm --dir ui test` / `e2e` / Rust tests | Correctness without coverage instrumentation | Tests must pass; no coverage percentage is asserted |

The lower direct-Vitest floors are an existing unit-only baseline, not a substitute for the
merged gate. The floors in `coverage-policy.json` sit about 3 points under what was measured
(UI 84.5% statements, 77.6% branches, 81.9% functions, 87.0% lines on this branch in December
2026; Rust 78.7% lines on main), so a real drop fails without every unrelated change doing so.
Istanbul only counts files a test loaded, so `scripts/coverage-unloaded.mjs` fails the merged
report when a `src` file with runtime code is in no map; type-only files and pure re-exports are
skipped, and the few known exceptions are listed with a reason under `ui_unloaded_allowed`.
`MOSAIC_UI_COVERAGE_MIN` can raise all merged floors for a local experiment,
but cannot lower any policy floor. Generated bindings and tests retain their existing exclusions;
no production source or future native-smoke harness is newly excluded in this change.

## Review actual evidence

Rust and merged UI coverage produce `*-feedback.json` and Markdown beside their LCOV files.
CI appends that Markdown to the job summary and retains it with coverage artifacts. The report
shows measured executable-line counts by domain, changed executable lines and uncovered line
numbers. It lists changed files with no coverage data separately; they are never counted as
covered. Non-executable changed lines and empty domains are N/A, not 100%.

CI compares PRs against the event's exact base SHA; main pushes compare the previous SHA.
Manual dispatch/local runs without `COVERAGE_BASE_SHA` still report domains and explicitly omit
the diff comparison. For a local comparison:

```sh
COVERAGE_BASE_SHA=origin/main pnpm --dir ui coverage
python3 scripts/coverage-report.py coverage/rust.lcov --label Rust \
  --base origin/main --output coverage/rust-feedback
```

Domain prefixes live with the policy. They are diagnostic groupings, not independent gates.
Prioritize uncovered persistence, planner, IPC and failure paths rather than adding tests that
only repeat implementation. The JSON contains all uncovered lines; the summary deliberately
caps displayed filenames/line numbers. LCOV paths must resolve inside the checkout; malformed
or empty data fails reporting rather than producing a misleading percentage.

Unit failures retain `ui-unit-test-results` (JUnit). Browser failures retain per-shard
screenshot artifacts, plus the trace and video recorded on the CI retry of each failing test. The final **CI feedback** summary links failed
jobs/steps, so an aggregate coverage failure can be traced to its failed input. It does not
relax the required checks. Tests are never retried by CI beyond Playwright's own retry, but a
failed Check or Performance report run whose only problem is a job that never got a hosted runner
(cancelled with zero steps) is re-run automatically, up to its third attempt, by
[rerun-unacquired.yml](../.github/workflows/rerun-unacquired.yml). Failed gate jobs that only
report on the jobs they need (listed per workflow in `scripts/rerun-unacquired.mjs`) do not block
the re-run; any other failed job does. **Required checks** is the one check the
main ruleset needs: it passes only when every Check job except **CI feedback** passed.

## Runner layout

GitHub-hosted macOS runners are scarce (about five concurrent jobs per account), so **Check**
runs on `ubuntu-24.04` except for what needs macOS: the two **E2E WebKit** shards (Playwright's
Linux WebKit is further from the app's WKWebView and fails specs that pass on macOS; WebKit is
the slowest job, so it is split) and **Packaged desktop smoke** (a real app bundle), three macOS
runners per Check run. **Rust** runs fmt, Clippy, tests and coverage
on Linux, so macOS-only `cfg` code is neither compiled nor measured there. **Packaged desktop
smoke** lints it with workspace Clippy and runs the whole Rust test suite on macOS on every pull
request, and the release workflow still runs the full Rust check on macOS before each release (its only test job: UI and E2E results come from main's
**Check**). The Rust 75% floor is measured on the Linux build.

Browser coverage comes from the two **E2E Chrome** shards only, and within them from
the specs in `ui/e2e/flows/` only: their `test` (from `flows/fixtures.ts`) is the one that writes
`__coverage__` after each test, and a workflow test keeps every spec there on it and every spec
elsewhere off it. So each Chrome shard runs its share of that folder against the instrumented dev
server with one worker, then its share of every other spec (`--grep-invert '^chrome flows/'`)
against a plain dev server with three workers. Running the other specs
instrumented, as before, produced the same maps at a fraction of the speed. The **E2E WebKit**
shards run every spec except the Chrome-only accessibility scan (`ui/e2e/a11y.spec.ts`) without instrumentation: it slows every test, and on the scarce macOS
runners it would mostly repeat Chrome's maps. Maps are keyed by absolute checkout paths (`/Users/runner/work/...`
on macOS, `/home/runner/work/...` on Linux), so `coverage report` still first runs
`scripts/rebase-coverage-maps.py` to key every map by this checkout's `ui/src`, for maps
collected on another machine. Maps written in the same checkout are left unchanged.

## Timing baseline and honest comparisons

[The recorded baseline](ci-timing-baseline.md) and its [raw evidence](ci-timing-baseline.json)
come from successful pull-request run 49747395049 at source `27b5925`, attempt 1, the first run
with only `flows.spec.ts` instrumented. Every job listed here had cache-hit evidence: Rust 175 seconds,
UI checks 270 seconds, E2E Chrome 341 and 322 seconds, E2E WebKit 656 and 566 seconds, UI coverage
75 seconds and Packaged desktop smoke 571 seconds. They are observed warm job durations, not
predictions or a measurement of queue time. One Playwright retry was observed, in E2E WebKit
(1/2), which this change did not touch.

A cold-run baseline is **not yet observed**; the collector records cold only when cache-miss
log evidence exists, mixed when both exist, and unknown when logs lack evidence or expired.
It never labels a first attempt cold or a rerun warm. Run attempt and observed Playwright retry
lines are retained separately; neither is a statistical flake rate. Future **CI feedback** artifacts
retain runner labels, source SHA, job/step durations, results and cache evidence for 30 days:

```sh
python3 scripts/ci-feedback.py --repo jacquat-jonathan/mosaic \
  --run RUN_ID --output coverage/ci-feedback
```

It downloads each job's log from the API itself, with `GH_TOKEN`, `GITHUB_TOKEN` or `gh`'s login,
because newer `gh` versions refuse to print logs that contain colour codes. The token goes only to
the API, not to the download address it redirects to, and colour codes are removed before the log
is read. A log that cannot be fetched is recorded as `logs_available: false` without a retry. Only
the two run and job-list calls retry transient API errors, with at most 30 seconds of pauses per
run, so the step takes seconds.

Before that run, on `main` run 49744943833 (`0abba48`, the same specs), the two Chrome shards ran
all their tests instrumented with one worker and took 620 and 775 seconds; the three main runs
before it took 503–758 seconds. Running only `flows.spec.ts` instrumented and the rest with three
workers brought them to 341 and 322 seconds, with the same merged UI coverage. Three workers were
chosen by measurement on a 4-core machine: two took about 40% longer, four saved little and left
no core for the Vite dev server. Collect comparable warm and cold distributions before changing
worker counts again or adding lanes. Diagnose trace evidence before increasing retries.

Playwright's `fullyParallel` makes `--shard` split by test rather than by file. By file, shard 1
of 2 held 151 tests and shard 2 held 91, and shard 1 decided each run's length. Compare
**CI feedback** durations against runs from before that change, not against the baseline above.

## Accessibility checks

Biome's accessibility rules are named one by one in `ui/biome.json`, never through a preset, so a
rule a later Biome adds stays off until it is reviewed. Every rule is `error` except two that stay
off on purpose:

- **useSemanticElements**: its fixes swap correct ARIA roles for `<fieldset>`, `<section>`,
  `<output>`, `<hr>` or `<table>`, and each swap changes rendering or form semantics.
- **noAutofocus**: each use focuses the first field of a dialog or editor the person just opened,
  which is the recommended pattern; the rule's `<dialog>` exception cannot see dialogs built from
  components.

A violation that is right for the app is suppressed inline with the reason
`a11y permanent: <why>`; there are four (a sample link in the theme preview, the history listbox,
and the media viewer's audio and video, which play the person's own files and have no captions).

Five rules had violations when they were turned on: noNoninteractiveElementInteractions,
noStaticElementInteractions, noNoninteractiveTabindex, useKeyWithClickEvents and
useFocusableInteractive. Fixing them changes focus behaviour or rendering, so each existing
violation is suppressed inline with the reason `a11y baseline`, and `ui/a11y-baseline.json` records
the count per file and rule. `scripts/tests/a11y-baseline.test.mjs` (run by `check-ui.sh`) requires
the comments to match the record exactly: a new violation fails, and so does a fixed one until its
count is lowered, so one file's fix cannot pay for another's new violation. The count only holds
if nothing else hides a finding, so the same test also fails on:

- a suppression of the whole `lint` or `lint/a11y` group, in any comment form Biome accepts
  (`//`, `/* */`, JSX, after code, several categories before the colon, a block comment spread
  over several lines);
- `biome-ignore-all`, `-start` or `-end` naming an a11y rule or group;
- an a11y suppression with any reason other than `a11y baseline` or a `a11y permanent: <why>`
  listed in the test, or naming a rule that is off;
- an a11y suppression Biome reports as unused (its finding was fixed): Biome only warns about
  those and `biome ci` passes, so the test runs `biome lint` itself and refuses them;
- `ui/biome.json` not naming exactly the 36 rules that are on, each at `error`, with no options but
  the one listed in the test (`noLabelWithoutControl` counts `CalendarDateInput` as an input), since
  an option can narrow a rule; naming either of the two rules that stay off; or the installed Biome
  having an a11y rule the test does not list (read from Biome's own schema), so a rule a newer Biome
  adds is reviewed before it is left off;
- any setting that can switch linting off for a rule, a language or a path: an a11y `preset` or
  `recommended`, a rules preset other than `recommended`, `linter.enabled` not `true`,
  `linter.includes`/`domains`, `javascript.linter`, `files` options other than `includes`, a
  `files.includes` exclusion beyond the WebAssembly files and the generated `bindings.ts`, and
  top-level `overrides`, `extends`, `root`, `vcs` or other languages;
- a second Biome config file in or above `ui/`, or a `check:biome` script other than `biome ci .`.

It counts comments, not findings: fixing one finding and adding another of the same rule in the
same file nets to zero, and that is accepted.
To regenerate the record after a large rewrite, drop the `a11y baseline` comments, run
`biome lint --only=a11y/<rule> --suppress --reason="a11y baseline" src e2e` from `ui/` for each of
the five rules, then `biome format --write`, and rebuild the record from the comments.

`ui/e2e/a11y.spec.ts` scans 53 states of the mock app (main views, menus, dialogs, every Settings
section, Calendar accounts with its dialogs) with axe's WCAG 2.0-2.2 A and AA rules, in the **E2E
Chrome** shards only (the `webkit` project ignores it). Every rule must pass except the entries in
`axe.allowed` of `ui/a11y-baseline.json`: per state, a rule, a selector every failing element must
match, and the exact number of failing elements, so a new element failing it, or a fixed one, fails
the test until the entry is updated (the selector is tested on the element axe names, with
`Element.matches`). They cover `nested-interactive` and `label-content-name-mismatch`.
Four states scan only the part they add to a screen that another state scans whole (the editor's
notices about a synced event, its Month-view mark, the account card's line), with
`checkA11y(…, scope)`; the scope must select something, and those states have no allowed entries.

`nested-interactive` is allowed on two kinds of element:

- **Workspace tabs** (`[role=tab]`, every state): each tab holds its own pin and close buttons.
- **Calendar items** (`.planner-timed-item`, in `calendar-week`, `event-editor`,
  `work-session-editor` and `calendar-synced-event`): an event or work session in Week view is a
  `role="button"` block that opens its editor, and it holds two `role="button"` resize handles, one
  per edge, which Tab reaches after the block and which move that edge by 15 minutes with ↑ and ↓.
  Taking the handles out of the block means a positioned wrapper per item that takes over the
  block's geometry, hover and focus styling, new selectors in the calendar's stylesheet, and a new
  way to tell a press on a handle from the start of a drag; it is left for the next change to the
  calendar grid. What a screen-reader user meets today: Tab stops on the block, then on each handle,
  and each is announced with its own name ("Resize Design review end in 15 minute steps"); but a
  button's content is presentational, so reading the block in browse mode or with VoiceOver's item
  navigation may not offer the handles as separate controls. The end can also be moved from the
  block itself with ⇧⌥↑ and ⇧⌥↓. An event of a synced calendar that opens read-only keeps its
  handles (and the finding); using one says why the event can't be changed.

`label-content-name-mismatch` is allowed on buttons whose spoken name differs from their visible
text, such as shortcut keys; renaming them changes what tests and screen-reader users call them,
so it is separate work.

The three rules that depend on fonts, colour and layout
(`color-contrast`, `target-size`, `scrollable-region-focusable`) never fail: each state is scanned
for them in light and dark, and the test attaches the difference from
`ui/e2e/a11y-layout.recorded.json` (annotation `layout a11y`). `A11Y_RECORD=1` with one worker lists
every state's problems instead of failing and rewrites that record (then run `biome format --write`
on it).

What these checks do not cover:

- No screen reader is run: neither VoiceOver nor any other reads the app in CI, so what is
  announced, and in what order, is checked only through names, roles and states.
- axe runs in Chrome only, on the 53 recorded states of the mock app; WebKit (the engine the app
  ships in) and screens outside those states are not scanned.
- Colour contrast, target size and scrollable regions are reported, never failed.
- The known findings stay: the Biome baseline (`a11y baseline` suppressions) and the `axe.allowed`
  entries above are real problems held at their count, not fixed.
- Static lint and axe see markup, not behaviour: focus order, focus return and keyboard traps are
  checked only where an E2E spec walks them.
- A long dialog body (`.mds-dialog-body`) can't be scrolled from the keyboard in Chromium: Tab
  reaches only the dialog's buttons, and the arrow and page keys don't move the body. The
  calendar deletion guard's list of held deletions relies on the dialog body to scroll. The proper
  fix, a focusable, named scroll region on every dialog body, is a design-system follow-up.

## Interface text checks

Every piece of interface text goes through `t`, `tn`, `tc`, `tnc`, `tx`, `msg` or `msgc` (`ui/src/i18n`).
Three checks hold that in the unit job:

- `ui/src/i18n/keys.test.ts`: `ui/scripts/i18n-extract.mjs` collects every literal passed to those
  functions into `ui/src/i18n/keys.ts` and `ui/i18n-locations.json`, which must be up to date, and
  refuses fragments, missing placeholder values and tags without renderers. It also refuses a plural
  with a `Translator:` note used at more than one place: those places would share one translation,
  so each needs its own context (`tnc`).
- tsc: `t`, `tc`, `tn` and `tnc` accept only text that `keys.ts` holds or a `msg` value, so a literal
  kept in a variable that no call extracts is a type error.
- `ui/src/i18n/hardcoded.test.ts`: the static gate `ui/scripts/i18n-hardcoded.mjs` refuses interface
  literals outside those functions (JSX text, text props, messages, label objects, hand-built DOM,
  quotation marks around a value, a label table of the same file shown without `t`). The test pins
  the exact number of `i18n-ignore: <reason>` markers, of `data-untranslated` and `data-user-label`
  elements (which the pseudo-locale E2E skips), the paths it skips (`NOT_INTERFACE`), the i18n files
  it skips (`I18N_MACHINERY`, shared with the extractor) and the props, callees, object keys and DOM
  names it reads as text, so none can change unseen.

What these checks do not cover: text a helper returns or throws and a caller shows; literals held in
arrays, tuples or variables before they reach the screen; a `msg` value rendered or concatenated
without `t` when its table comes from another file (a `msgc` key would show its context). Those
are found by review and by the pseudo-locale E2E (`ui/e2e/i18n-pseudo.spec.ts`), which marks
every translated string and reports visible text without the mark.

## Integration with other architecture PRs

Keep the native-smoke lane from 09, exact toolchain setup from 12, and release preflight from 13
when combining workflow edits. Do not drop the merged UI dependency gate. If a test-only harness
is later excluded, document its separate native execution evidence and limit the exclusion to
that harness; do not exclude production adapters or lower the current floors.
