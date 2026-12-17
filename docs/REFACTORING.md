# Refactoring plan

A ranked list of refactors that would make Mosaic easier to change, safer to ship and faster to
check. It comes from a read-only survey of `main` at `ed02473` (December 2026), after the canvas,
Board, notes and workflow work of PRs #213–#217. Line numbers point into that commit and move as
the code changes: find the code by the names given, not by the numbers.

Nothing here changes what a person sees in the app, except step 2, which removes a silent
fall-back to the in-memory vault.

## How to use this document

- Do one step per pull request, in the order below. Each step should leave every check green
  and be small enough to review on its own.
- Follow [AGENTS.md](../AGENTS.md) and [CLAUDE.md](../CLAUDE.md): have the reviewer subagent
  approve the plan before coding and the final diff before opening the pull request.
- A refactor moves code; it doesn't change behaviour. If a step finds a real bug or a real
  difference between two copies of the same logic, fix it in its own commit with a test, and say
  so in the pull request.
- Run the end-to-end specs that cover the code you move (WebKit here, see CLAUDE.md), and compare
  failures with `main` before blaming the change.
- When a step is done, mark it **Done** here, with the pull request, in the same pull request.

## Order

| Phase | Steps | Why this order |
|---|---|---|
| 1 | 1, 11, 10 | CI speed first: faster checks and tidy e2e helpers make every later step quicker to land. |
| 2 | 2, 4, 3 | Small, low-risk fixes, then shared Rust/TypeScript test cases: the safety net for phase 3. |
| 3 | 5, 6, 7, 8, 9 | The big splits, one pull request each. |
| Any time | 12 | Small follow-ups. |

The sections below group the steps by kind and keep their numbers; this table is the order to do
them in (chosen by the owner in December 2026, speed first).

Steps 3 and 5 touch files that feature branches often change (the canvas editor, notes for the
AI, task repeat rules). Start them when no open pull request edits those files, or merge `main`
into the feature branches right after.

## Small, low-risk steps (1, 2, 4, 11)

### Step 1 — Instrument only the e2e spec that collects coverage (CI speed; S, low risk)

- **Where:** `.github/workflows/check.yml`, the e2e job (`pnpm --dir ui coverage e2e
  --project=chrome --shard=… --workers=1`); `ui/scripts/coverage.sh` (around line 30);
  `ui/e2e/flows.spec.ts` (its `afterEach` writes `__coverage__`).
- **Evidence:** Chrome runs all ~268 tests in 66 specs against a Babel/Istanbul-instrumented dev
  server with one worker. Only `flows.spec.ts` (34 tests) collects coverage; the workflow says so
  in a comment ("Only flows.spec.ts collects browser coverage"). The two Chrome shards take about
  570 s and 600 s (`docs/ci-timing-baseline.md`).
- **Steps:**
  1. Choose: (a) run `flows.spec.ts` instrumented and every other spec uninstrumented with more
     workers, or (b) move the coverage `afterEach` into a shared fixture so every spec
     contributes. (b) keeps one Chrome run and raises browser coverage; (a) is the faster CI.
  2. Keep "UI coverage" and the coverage policy (`coverage-policy.json`, `docs/COVERAGE.md`)
     passing; update `docs/COVERAGE.md` and `docs/ci-timing-baseline.md` with the new timings.
  3. Check that sharding still splits work evenly.
  4. Keep the e2e job names plain matrix substitutions: `scripts/tests/ci-workflows.test.mjs`
     derives the release preflight's list of required jobs from them (see the comment in
     `check.yml` around line 117). If the job list changes, update that test, the release
     preflight, the `Required checks` job and the README's CI paragraph (four E2E jobs today).
- **Done when:** the Chrome shards are clearly faster on a pull request, coverage numbers don't
  drop, and the job list and required checks are unchanged (or every dependant above is updated
  in the same pull request).

### Step 2 — Keep the in-memory mock out of the shipped app (safety and size; S–M, low risk)

- **Where:** `ui/src/ipc/api.ts` imports `mockCommands, mockInvoke` from `./mock` statically
  (line 14) and chooses at run time: `const cmd = inTauri ? commands : mockCommands` (line 36),
  plus `if (!inTauri) return mockInvoke(…)` in several functions.
- **Evidence:** because the choice is made at run time, the bundler can't drop the mock. The
  release app ships ~4,200 lines of fake backend, its sample vault and what it imports (yaml,
  taskRepeat, taskBoardModel, daily). If `__TAURI_INTERNALS__` were ever missing, the app would
  quietly read and write an in-memory vault instead of the person's files.
  `scripts/check-ui-bundle.mjs` doesn't check for it.
- **Steps:**
  1. Choose the backend at build time: `import.meta.env.DEV` (or a `VITE_MOCK` define used by
     the dev server and e2e) and a dynamic `import("./mock")` behind it.
  2. In a production build outside Tauri, fail loudly (an error screen), never fall back.
  3. Add a check to `scripts/check-ui-bundle.mjs` that fails when the production bundle contains
     the mock (for example the `/mock/vault` string).
  4. Make sure the dev server, Vitest and Playwright still get the mock.
- **Done when:** the production bundle has no mock code, the bundle check proves it, and all
  e2e specs still pass.
- **Outcome:** `api.ts` loads `ui/src/ipc/mock.ts` with `import()` behind `import.meta.env.DEV`
  (also for file URLs and imports), so the dev server, Playwright and Vitest still get the mock
  and a production build leaves it out. The main chunk went from 3,483,139 to 3,394,077 bytes.
  A production build outside Tauri (`noBackend`) shows "Mosaic can't run here" instead of the
  sample vault. `scripts/check-ui-bundle.mjs` fails the build when a chunk's source map lists
  `src/ipc/mock` or a chunk holds `/mock/vault`; `build-inputs.test.mjs` covers both cases.

### Step 4 — Small clean-ups (S each, low risk)

Each bullet can be its own commit.

- **Planner activity rows:** `Some(serde_json::to_value(&x).unwrap())` appears 49 times (in
  `crates/mosaic-core/src/planner/` tasks.rs 21, calendar.rs 20, epics.rs 5, ical.rs 3) and is
  most of the non-test `unwrap`s in core. Make `record_activity` and `record_activity_because`
  (`planner/mod.rs`, around lines 817 and 832; the first forwards to the second) take
  `Option<&impl Serialize>` and serialize inside.
- **One "follow a move" path helper per language.** Rust copies: `templates.rs:86`,
  `preferences.rs:248`, `vault_state.rs:702`, `api.rs:1610`, `move_map` at `api.rs:2114`.
  TypeScript copies: `ui/src/state/vault.ts:38`, `ui/src/state/workspace.ts:241`, plus about six
  inline ``startsWith(`${from}/`)`` checks. They disagree on letter case, which matters on APFS
  (case-insensitive by default). Write one helper per language with shared test cases (a JSON
  file both sides read, like `fixtures/links.json`) and use it everywhere.
- **Date helpers:** `ui/src/views/calendar.ts` and `ui/src/views/planner/calendarModel.ts` both
  define `atNoon`, `addDays` and `startOfWeek`. Keep one.
- **Error codes:** `Error::Planner { code: &'static str }` (`crates/mosaic-core/src/error.rs`)
  duplicates the `ErrorCode` enum; use `ErrorCode`. The MCP server returns `Result<_, String>`
  (127 `.map_err(err)`) and has an ad-hoc `"vault_changed"` code (`mcp.rs:62`) missing from
  `ErrorCode`; add it there.
- **Stale docs:** `docs/STATE_OWNERSHIP.md` says the UI's per-vault localStorage, templates and
  vault preferences follow the vault path and are lost when the vault moves. Since commit cb8270d
  (see the "Remaining path-keyed state" table in `docs/CALENDAR_IDENTITY.md`):
  - the UI's per-vault localStorage is keyed by vault id (`ui/src/state/vaultStorage.ts`), copied
    once from the older path key;
  - templates and vault preferences are still keyed by path in `Settings`, but
    `Workspace::open` copies them once from the vault's previous folder
    (`Settings::adopt_moved_vault`), so a move no longer loses them.

  Fix all the stale spots: the "UI per vault" row, the "Settings" row, the first "What follows
  from it" bullet, and the "Known gaps" bullet about path-keyed stores.
  - `coverage-policy.json` names `ui/src/ipc/mockPlanner`, which doesn't exist (until step 6).
- **Dead code:** `docs/DEAD_CODE.md` lists removals that were never done (`DAY_MS`, `drawOf`,
  `@lezer/markdown`, `@types/katex`, `@vitest/coverage-v8`) and its line numbers have moved
  (`minute_start` is now around `schedule.rs:168`, `with_index_file` around `api.rs:514`). Check
  each is still unused, remove it, and update the document.
- **Outcome:** one commit per bullet.
  - `record_activity` and `record_activity_because` take `Option<&T>` (`T: Serialize`) and
    serialize inside, returning an error instead of panicking. The 49 `unwrap`s are gone, and the
    stored JSON is unchanged.
  - Moves: `crates/mosaic-core/src/paths.rs` and `ui/src/paths.ts` (`moved`/`movedPath`,
    `is_inside`, `is_same_or_inside`, `rest_below`) replace the Rust copies (templates,
    preferences, bookmarks, `move_map`, the history swap, the agent-rule `rest_below`, the two
    "into itself" guards) and the TypeScript ones (`remapPath`, `workspace.ts`'s `remap`, the
    inline checks in `actions.ts`, `sync.ts`, `attention.ts` and `workspace.ts`, the templates
    matcher). Both read `fixtures/path-moves.json`.
  - The owner chose to ignore letter case and Unicode composition, as APFS does by default and
    as agent rules and template matching already did. That change is its own commit with tests.
    The "into itself" guard compares the destination path exactly, so a case-only rename still
    works. On a case-sensitive volume `Notes` and `notes` count as one folder. Not changed:
    folder filters (graph, workflow presets), HTML resource checks and `mock.ts` (step 6).
  - `views/calendar.ts` uses `calendarModel.ts`'s `atNoon`, `addDays` and `startOfWeek`.
  - `Error::Planner` carries an `ErrorCode`. The MCP server's `vault_changed` is
    `ErrorCode::VaultChanged`, and the bindings, `fixtures/contract.json` and the contract test
    list it. The MCP server still returns `Result<_, String>`.
  - `STATE_OWNERSHIP.md` matches `CALENDAR_IDENTITY.md`, and `coverage-policy.json` no longer
    names `mockPlanner`.
  - `DAY_MS`, `minute_start` and the three unused packages are removed, and `with_index_file` is
    `#[cfg(test)]`. `drawOf` is used again. `DEAD_CODE.md` marks each.

### Step 11 — CI structure (S–M, low risk)

- **Where:** `.github/workflows/check.yml` and the scripts it mirrors.
- **Evidence:**
  - pnpm, Node and install are copied into four jobs (ui, e2e, ui-coverage, native-smoke), the
    lockfile check into five (the Rust job has it too), checkout into six.
  - The macOS packaged-smoke job builds the workspace three times: `tauri build --debug
    --features native-smoke`, then `clippy --all-targets`, then `cargo test --workspace`. That
    test run is **needed**: the Linux Rust job doesn't compile macOS-only code, and some tests
    (APFS, macOS paths) only compile on macOS (see the comments in `check.yml` around lines
    20–21, 246, 280–281 and 294). Only the portable tests overlap with Linux.
  - The CI `ui` job copies the steps of `scripts/check-ui.sh` inline, and `scripts/check.sh`
    skips `build-inputs.test.mjs` and `test_coverage_feedback.py`, which CI runs.
- **Steps:** a composite action for the shared setup; find a way for the macOS job to build
  less often (clippy and `cargo test` don't share one build out of the box; measure first), and only then
  consider skipping portable tests there — never drop the macOS-only ones (see
  `docs/NATIVE_SMOKE.md` for what it must keep covering); make CI call `scripts/check-ui.sh` (or
  the reverse) so local and CI checks are the same list.
- **Done when:** the job list and required checks are unchanged and the macOS job is faster. In
  December 2026 the `main` ruleset required the "Rust" and "UI coverage" checks (read from the
  GitHub API), while the workflow's comments say it should require "Required checks": confirm
  in the repository's rules before relying on either.
- **Outcome:** #224 added `.github/actions/setup-ui`, made the **UI checks** job run
  `scripts/check-ui.sh unit`, and set `MACOSX_DEPLOYMENT_TARGET` on the macOS job so its builds
  share dependencies (Packaged desktop smoke 533 s → 472–511 s). Follow-up #228:
  - `release.yml`, `release-cache.yml`, `performance.yml` and `dependency-audit.yml` use the
    action too. Its `cache` and `install` inputs keep each job's setup: no pnpm cache in
    release builds, no install in the audits.
  - The smoke job's Rust cache key includes the deployment target, so the cache stops serving
    dependencies built without it. Before, ring and libsqlite3-sys rebuilt on every run; timings
    are in #228.
  - The smoke job's two frontend builds stay. One is the ordinary production bundle the job
    measures; the other is the `VITE_NATIVE_SMOKE` build (see `docs/NATIVE_SMOKE.md`).

## Safety-net steps (3, 10)

### Step 3 — Shared test cases for logic written in both Rust and TypeScript (S each, low risk)

The repo already shares JSON case files between Rust and TypeScript: `fixtures/markdown.json`
(parse.rs ↔ parse.test.ts), `links.json`, `colors.json`, `contract.json`, `events.json`, and
`crates/mosaic-core/src/{canvas_checks,canvas_render_cases,route_cases,diagram_format}.json`.
Do the same for these, one file and one commit each:

- **Task repeat rules:** `ui/src/views/planner/taskRepeat.ts` says it mirrors
  `normalize_task_rule` and `next_occurrence` in `crates/mosaic-core/src/planner/recurrence.rs`;
  neither side reads shared cases. Include month ends, 29 February, weekdays and every N weeks.
- **Daily-note naming:** written four times: `ui/src/daily.ts:27` (`dailyPath`),
  `crates/mosaic-core/src/workflow.rs:466`, `days.rs:143` and `:260`, `preferences.rs:230`.
  Cases: each format (YYYY-MM-DD, DD-MM-YYYY, YYYYMMDD), the vault root as folder, nested
  folders.
- **"Note for the AI" lines** (`<!-- ai: … -->`): the TypeScript regex (`ui/src/aiNotes.ts:9`)
  and Rust (`parse.rs:97`, `is_ai_note`) are already worded differently, and `markdown.json` has
  no `ai:` cases. Cover: a note ends at the first `-->`, a line inside a quote is not a note,
  indentation, empty notes.
- **Task checkboxes:** at least seven TypeScript regexes accept only `[ ]`, `[x]` and `[X]`
  (`formatCommands.ts:13,15`, `slashMenu.ts:293`, `blockRanges.ts:224`,
  `viewers/canvas/cardText.ts:22`, `selectionToolbar.ts:147`, `aiNotes.ts:57`), while Rust and
  the mock (`mock.ts:811`) also know `[>]` (moved) and `[-]` (cancelled). Decide which markers
  each place should accept, write it down here and in a shared case file, and use one helper.
- **Event recurrence in the mock:** `ui/src/ipc/mock.ts:471-540` is regex-based, has no YEARLY,
  COUNT or BYMONTHDAY, and computes weekly intervals as `floor(days / 7)`. The contract covers
  only weekly BYDAY with UNTIL and monthly all-day. Add contract scenarios for the rest, then fix
  the mock where they fail.
- **Outcome:** one commit per bullet. Each case file has an `about` saying who reads it.
  - `fixtures/task-repeat.json` (`normalize`, `reject`, `next`): month ends, 29 February,
    weekdays over a weekend, every 2 and 3 weeks. It replaces the lists in `recurrence.rs` and
    `taskRepeat.test.ts`. The TypeScript list lacked five refusals and three dates. No code
    changed.
  - `fixtures/daily-notes.json` (`path`, `dayOf`). Core names a day's note in one place,
    `VaultPreferences::daily_path` (with `daily_dir`, the trimmed folder), used by `workflow.rs`
    and `days.rs`'s `carry_over`. `days.rs:143` only sorts a date's notes by folder and now uses
    `daily_dir`. The UI's `dailyPath` and new `dailyDate` read the same cases. The mock's
    `dailyOf` uses `dailyDate`, so like core it no longer takes `2026-02-30.md` for a daily note.
  - `markdown.json` `aiNotes`: both sides already agreed on every line. One real difference was
    fixed in its own commit: core treats a fence indented past three columns inside a list item
    as a fence, so `parseAiNotes` now does too. Not the same logic, so not changed: the UI alone
    unescapes a note's text, because core only skips the line from indexing and never reads it.
  - Task checkboxes, as the owner chose: any one character in the box makes a task line, as in
    core (`[>]` moved, `[-]` cancelled, anything else open), but only `[ ]`, `[x]` and `[X]` are
    clickable. `ui/src/taskMarks.ts` has `TASK_BOX`, `CHECKBOX_RE`, `taskStatus` and
    `parseTaskLine`. `markdown.json` `taskLines` runs them against `parse.rs` `TASK` and
    `task_status`. The list format commands, the block `+`, the slash menu, note names and the
    line a note for the AI is about use `TASK_BOX`. That is a behaviour change, in its own
    commit with tests and a CHANGELOG line. The editor click and canvas card boxes use the
    clickable set. The mock's task parser uses `parseTaskLine`, so it finds ordered-list and
    tab-separated tasks as core does. Not changed: Enter in a `[>]` item continues it as a plain
    bullet, because CodeMirror's Markdown list continuation decides that, not these patterns.
  - Seven contract scenarios for event rules, with core's output as the expectations: yearly,
    COUNT, BYMONTHDAY with two days, the 31st (shorter months are skipped), the second Tuesday
    and last Friday, every two weeks from a Friday (Monday-based weeks), and a series started two
    years before the range. The mock failed five of the first six. `mockSeriesOccurrences` now
    reads the rule once and handles them all. It starts at the range unless a COUNT needs
    counting from the first day, which removes the 500-day cap from the series start.

### Step 10 — End-to-end test tidy-up (S–M, low risk)

- One typed helper (or fixture) for the 125 copies of `window as unknown as { __mosaic: … }`.
- A `test.extend` fixture for opening the mock vault: `openMockVault` is called 56 times, and
  `flows.spec.ts:18` has its own `openVault`. Only four spec files use fixtures or `beforeEach`.
- Split the catch-all specs (`final-audit.spec.ts`, and `flows.spec.ts` at ~1,150 lines) by
  feature. Rename `ui/src/state/m24.test.ts` after what it tests, not after a milestone.
- Replace the ten `waitForTimeout` calls (`flows.spec.ts:316,1023,1043`,
  `update-prompt.spec.ts:60` waits 1.5 s, and 300–500 ms waits in the canvas task, paste and
  arrange specs) with waits on a visible state.
- Keep test names and counts stable apart from the splits, so CI history stays comparable.
- **Outcome:**
  - `ui/e2e/mosaic-window.ts` types `window.__mosaic` once, from the real modules (type imports
    only), and replaces the 126 casts and 15 per-file aliases. Specs name the reply shape they read
    as `mockInvoke<…>`'s type argument.
  - `ui/e2e/fixtures.ts` adds the `vault` fixture (the page with the mock vault open, through the
    store, or through the welcome screen's button with `openVaultBy: "button"`). The tests and
    helpers converted are those that only loaded the page and opened the vault, and whose callers
    do nothing first. These keep calling `openMockVault`:
    - tests that set up the page before it loads (viewport, colour scheme, clock, init scripts);
    - the `calendar-clock.ts` specs;
    - helpers with a caller that uses the page first (`openEditor`, task-board's `board`);
    - the four specs split from `final-audit.spec.ts`, which moved verbatim.

    They can move to the fixture later.
  - `flows.spec.ts` is now `ui/e2e/flows/` (notes, review, planner, workspaces, tables, blocks).
    Its coverage hook is an auto fixture in `flows/fixtures.ts`, and CI instruments that folder.
    `final-audit.spec.ts` is now conflict-notices, unsupported-files, embedded-queries and
    note-editor-controls. `m24.test.ts` is `workspace-chat-persistence.test.ts`. All 602 test
    titles are unchanged.
  - Two fixed waits became waits on state: the canvas Layout check and the chart and graph
    previews. The viewer flow also waits for the PDF's first page to draw its text layer, which
    makes `PdfViewer.tsx`'s browser coverage steady (it had varied between runs). Eight have nothing to wait on and stay, each with its reason in a comment:
    - three wait out CodeMirror's autocompletion `interactionDelay` before Enter;
    - five check that something does not happen: a canvas rewrite after a Board rename and after
      a copy, a second paste, a redraw of other cards, and the update prompt with automatic
      checks off.

## The big splits (5–9)

One pull request per step. Each moves code without changing behaviour; the existing unit and
e2e tests are the net, so run the specs for the area you move.

### Step 5 — Split the canvas editor (L, medium risk)

`ui/src/viewers/canvas/CanvasEditor.tsx` is ~3,700 lines; `CanvasFlow` alone is ~2,230, with 32
`useRef`, 9 `useState`, 9 `useEffect` and two `useExhaustiveDependencies` suppressions. Its
behaviour can only be tested through e2e. Seams (line ranges at `ed02473`):

| Lines | What | Move to |
|---|---|---|
| 169–500 | document ↔ flow model (`toFlow`, `reconcileFlow`, `commitDoc`; tested in `canvasSave.test.ts`) | `canvasModel.ts` |
| 629–688, 1523–1566 | find (⌘F) | `useCanvasFind` |
| 616–750 | presenting and hover | `usePresent` |
| 999–1092, 1179–1230, 1724–1780 | Board task cards and dependencies | `useCanvasTasks` |
| 1093–1170 | notes for the AI | `useCanvasAiNotes` |
| 1301–1423, 1472–1517 | clipboard, paste and images | `useCanvasClipboard` |
| 1424–1471 | undo | `useCanvasHistory` |
| 1518–1650 | keyboard | `useCanvasKeys` |
| 1932–2173, 2202–2369 | card and connection context menus | `canvasMenus.ts` |
| 2781–2922 | `CanvasTools` toolbar | `CanvasTools.tsx` |
| 3011–3702 | card renderers (Card, ShapeCard, GroupCard, TextCard, TimingCard, FileCard, PdfCardPage, LinkCard) | `cards/` |

Steps: move the pure model first (with its tests), then the card renderers, then one hook at a
time, running the canvas e2e specs after each. Give each hook unit tests where it becomes
testable on its own.
- **Outcome:** one commit per move. `CanvasEditor.tsx` is now 998 lines, down from 3,832.
  `CanvasFlow` is 862, down from about 2,360, and is mostly wiring and JSX. In `ui/src/viewers/canvas/`:
  - `canvasModel.ts` holds the pure document ↔ flow model (`toFlow`, `reconcileFlow`,
    `commitDoc`, growth, handles, `fileStamp`). `canvasSave.test.ts` imports it from there.
  - The card renderers are in `cards/` (`Card.tsx`, `TextCard.tsx`, `FileCard.tsx`, `Handles.tsx`,
    `badges.tsx`, `CardActions.ts`, `nodeTypes.ts`), and the toolbar is in `CanvasTools.tsx`.
  - `canvasState.ts` (`useCanvasState`) owns every piece of state and ref that more than one part
    writes: the nodes and edges, the document and its history, the growth and typing refs,
    `presenting`, hover mode, stray tasks and the paste refs. The hooks below take it and the
    actions of the hooks before them, so none of them depend on each other in a cycle.
    `canvasFocus.ts` holds which canvas was used last, behind small functions instead of a shared
    `let`.
  - The hooks are `useCanvasDoc` (load, commit, `editDoc`, copies, growth, undo and redo),
    `usePresent`, `useCanvasFind`, `useCanvasAiNotes`, `useCanvasTasks`, `useCanvasWindowKeys`,
    `useCanvasClipboard`, `canvasKeys.ts`'s `useCanvasKeyHandler` and `canvasMenus.tsx` (the
    card and connection menus, and `useColorPicker`).
  - Undo has no hook of its own. Commits, edits and copies record history in the same update that
    changes the document, so it lives in `useCanvasDoc`.
  - The hooks run in the order their effects were declared before, so effects run and listeners
    register in the same order.
  - What the table doesn't list stays in `CanvasFlow`: node and edge changes, drag and snapping,
    adding and dropping, layout, templates, arrange and fit-to-text.
  - `useCanvasFind.test.ts` tests find on its own. The other hooks need React Flow's store and
    are covered by the canvas e2e specs, which passed after every commit in Chromium. WebKit was
    run against a baseline from before the split and showed no new failures.

### Step 6 — Split the in-memory mock and contract the rest of the commands (M, low risk)

`ui/src/ipc/mock.ts` is ~4,240 lines. Sections: module state 60–230; planner 225–680; updater
687–740; history 741–770; days and carry-over 770–930; agents and workflows 931–1279; vault
switching and hidden files 1279–1500; the `commands` object 1673–4072 (~2,400 lines); binding
table 4072–4130; query subset 4148–4237.

- Split by area into `ui/src/ipc/mock/` (`mockPlanner.ts`, which `coverage-policy.json` already
  expects, plus vault, history, days, workflows, query), keeping `mock.ts` as the entry point
  typed as `typeof commands`.
- `fixtures/contract-uncovered.json` lists 69 commands as `not_contracted` (search, backlinks,
  link graph, tags, most to-do/epic/event lifecycle, iCal). Add contract scenarios for them,
  most-used first, so the mock can't drift from Rust unnoticed.
- Do step 2 first, so the split never reaches the shipped app.
- **Outcome:**
  - **The split.** `mock.ts` goes from 4,440 lines to 39, and stays the entry point with the same exports. The rest is in `ui/src/ipc/mock/`, in layers where no module imports one above it:
    - `state.ts`: one mutable `M` that owns all the state;
    - `registry.ts`: the late-bound command table, through which commands call other commands;
    - `events.ts`, `files.ts`, `invoke.ts`, `history.ts`, `planner.ts`, `days.ts`, `query.ts`, `workflows.ts`, `updater.ts`;
    - `vault.ts`: `vaultState`, `switchVault` and `resetMock`, side by side;
    - `seed.ts`;
    - `commands/*.ts`: one object per area.

    `mock/commands.test.ts` checks that no command is defined in two areas and that together they cover every binding. The spread in `mock.ts` can't catch either.
  - **The contract.** 81 of the binding commands now have scenarios, up from 29, in 47 scenarios (up from 30). The newly covered commands are the epics, to-dos and sections, task moves, work sessions, the event list and occurrences, the file commands, the vault settings, folder rules, bookmarks and templates, note tasks, versions, proposals, backlinks, the link graph and search.
  - **The runner.** `contract.rs` now runs the scenarios with their own settings and cache folders (`MOSAIC_SETTINGS_DIR`/`MOSAIC_CACHE_DIR`), as `agent_rules.rs` does. Before, it read the real `settings.json`.
  - **Mock fixes.** Each fix to the mock that a scenario found is its own commit. They're mock-only, so the shipped app doesn't change. The mock now:
    - validates and places epics like core;
    - orders to-dos, work sessions, events, hidden files and link-graph edges like core;
    - refuses invalid moves, file operations, preferences and template paths like core;
    - handles occurrence replacements like core;
    - restores versions like core;
    - uses core's template starter text.
  - **Still uncovered.** 14 commands stay `not_contracted`, each with its reason in the file:
    - time-dependent: the reminder commands, `planner_summary`, `planner_activity`, `ai_activity`;
    - they need a failed rename: `fix_links`, `unfinished_renames`;
    - they depend on ranking: `similar_notes`, `unlinked_mentions`, `link_mention`;
    - they generate documents: the iCal commands and `planner_export`.

    `proposal_base`, `tags` and `aliases` waited for the owner, because matching core visibly changes the dev build. They are now contracted (in #242), so 84 commands have scenarios, in 50 scenarios. The mock now returns the text a proposal was based on, so a stale proposal's review offers "What changed since"; counts each note once per tag, with front-matter tags, by count then name; and returns front-matter aliases.

    `outline` moves to `host_only`, because only the CLI and MCP call it. The `planner_tasks` scenarios compare lists within one column only: across columns core sorts differently from the mock, and the dev build's picker relies on the mock's order.
  - **A core bug, reported here and fixed in #241.** `vault_preferences` read `legacy_migrated` back as `true` even when `false` was stored (`api/vault_settings.rs`): it put a second `legacy_migrated` in the flattened `other` map, so the app got the key twice and kept the last. Core now reads the stored value, and `true` only for stored preferences without the key; a vault's first preferences and a rename's rewrite no longer store `false` (only the app's 0.17 copy writes the flag), and the `false`s Mosaic 0.22 to 1.1.1 stored that way become `true` once, as the app had read them (`Settings::upgraded`). The scenario compares the field again.

### Step 7 — Split the MCP server and the workflow runner (M–L, medium risk)

- **`crates/mosaic-cli/src/mcp.rs`** (~1,950 lines): split by domain the way `mcp/planner.rs`
  already is — files, links, history and proposals, templates, workflows (tessera), days. The
  tool router is at 801–1626 (56 tools), argument structs at 82–320 and 556–680, an inline test
  module in the middle at 364–526, `ServerHandler` at 1626–1854, logging at 1879–1934. Keep tool
  names, argument schemas and descriptions byte-for-byte (the MCP tests and the README tool list
  check them).
- **`src-tauri/src/tessera.rs`** (~2,960 lines, ~1,940 without tests): seams are helpers
  34–228, Tauri commands 229–590, vault-event triggers and moves 589–840, `impl TesseraState`
  (queue, reservations, pauses, seeding) 841–1236, tick, dispatch and skip records 1236–1527,
  process launch and supervision (spawn, watchdog, `end_group`, `collect_child`, `DesktopRun`)
  1528–1942, tests 1943–2959. Move the queue and scheduler state, which are pure, into
  `crates/mosaic-core/src/tessera.rs` (it already has a `RunHost` trait) so they can be tested
  without building Tauri; keep process launch in the app.
- **`crates/mosaic-core/src/api.rs`** (~2,940 lines; tests already in `api/tests.rs`): move the
  `FileService` (around 1328–1847 and 2126–2870), `LinkService` and `Context` impls into
  `api/files.rs`, `api/links.rs` and `api/context.rs`.
- **Outcome:** three commits, each a move with no change in behaviour.
  - **Core API.** `api.rs` goes from 2,953 lines to 854. The `Context` impls and `Visibility` are now in `api/context.rs`, the `FileService` in `api/files.rs`, and the `LinkService` in `api/links.rs`. `api.rs` re-exports `Mention` and `find_mentions` under their old paths. Helpers are `pub(super)` only where a caller ended up in another child module.
  - **MCP server.** `mcp.rs` goes from 1,972 lines to 682. The tools now sit in four modules: `mcp/files.rs` (30, counting templates and days), `mcp/links.rs` (13), `mcp/history.rs` (7) and `mcp/workflows.rs` (7). Each module follows the pattern of `mcp/planner.rs` and has its own router, and `new` joins them with `+`. The tests are in `mcp/tests.rs` and the logging is in `mcp/logging.rs`.
    - No committed test checks the descriptions; the README test only checks names and the count. So a throwaway stdio script captured `tools/list` before and after. All 112 tools have byte-identical JSON (name, description, input schema and annotations, with keys sorted), and they come back in the same order.
  - **Workflow runner.** `tessera.rs` (2,994 lines) is now the folder `src-tauri/src/tessera/`: `mod.rs` (238), `commands.rs`, `events.rs`, `state.rs`, `dispatch.rs`, `launch.rs` and `tests.rs`. `lib.rs` still registers the commands through the old `tessera::…` paths, because `mod.rs` re-exports them. The binding test reads `commands.rs`, which holds all 14 commands.
  - **What stays in the app.** The scheduler state (`TesseraState`) does not move to core. Several of its methods depend on the app:
    - `begin` checks the note against the app's chat rules (`hidden_from_ai`);
    - `stop_run`, `attach` and `enter_vault` signal or probe process groups;
    - `observe_external` returns an app type;
    - the store goes through the app's test hook.

    Moving it would mean injecting those dependencies and making its internals public in core, which is a design change rather than a move. The queue itself is already in core (`WorkflowQueue` and `QueuedRun` in `workflow.rs`) and is tested there.
  - **Correction.** `RunHost` is in `workflow.rs`, not `tessera.rs`, as this step's text says. The MCP server had 57 tools of its own, not 56.

### Step 8 — Untangle the UI stores (M, medium risk)

- Import cycles: vault ↔ workspace (`state/vault.ts:7`, `workspace.ts:10`), workspace ↔ ui
  (`ui.ts:6`, `workspace.ts:16`), ui → chat → transcript → chat, unsaved → journal → vault →
  unsaved.
- Move the path helpers (`parentOf`, `baseName`, `joinPath`, `remapPath`, `uniquePath`) out of
  `state/vault.ts` (lines 15–40) into a plain module; 14+ files import `parentOf` and pull in the
  whole store graph with it. Use the step 4 helper for remapping.
- Split `state/workspace.ts` into the save pipeline (`buffers.ts`; the module-level maps at
  163–212) and panes and layout (`layout.ts`).
- Reduce the 57 module-level `let`s (attention.ts 6, vault.ts 5, chat.ts 4) that make test
  resets fragile: put them in the store or behind a reset function the tests call.
- **Outcome:** nothing changes for users.
  - **Path helpers.** `parentOf`, `baseName`, `joinPath`, `uniquePath`, `topLevel` and `rangeBetween` moved from `state/vault.ts` to `ui/src/paths.ts`, which imports nothing. Their importers now import from `paths`. Four files that used only `parentOf` no longer reach the store graph at all. `vault.ts` no longer re-exports `remapPath`.
  - **Workspace split.** `state/workspace.ts` went from 880 to 723 lines.
    - `state/buffers.ts` holds the save pipeline's module state and helpers. It imports only `paths`, plus a type.
    - `state/layout.ts` holds the panes and layout, and imports nothing. `layoutRoot` sits behind `getLayoutRoot`/`setLayoutRoot`.
    - `readFor` stays in `workspace.ts`, because it uses `ipc/api`, which reaches the session store.
    - This is a size and layering split, not a cycle fix: the store cycles below survive it.
    - The store itself isn't split, because its actions use both halves. Viewers, `sync` and `unsaved` import `Buffer`, `isOwnWriteEcho`, `FLUSH_MS` and `unsavedPaths` from `buffers`.
  - **Chat types.** `ChatItem` moved to `state/chatTypes.ts`, so `transcript.ts` no longer imports `chat.ts` at all. That cycle was type-only, so it never existed at run time: the change tidies the graph without removing a run-time cycle.
  - **Test resets.** Attention, vault, chat, ui, layout and buffers each get a `reset…ForTests()`.
    - Generation guards are bumped, never rewound. Held promises are dropped and timers are cleared. A stored cancel is called. Everything else goes back to its initial value.
    - `paneSeq` is bumped, not reset, so it never reissues the id of a pane the store still holds.
    - Chat's `listening` is left as it is: its unlisten function isn't stored, and storing it would be a logic change.
    - The store tests call the resets in `beforeEach`, and no assertion changed.
    - There are 29 module-level `let`s in `state/`, not 57. The single `let`s in plannerChanges, runOnWatch, boardTask, releaseHistory, updates, vaultPreferences and vaultSession are left alone.
  - **Cycle guard.** `scripts/import-graph.mjs` builds the graph of value imports. `importGraph.test.ts` checks that `paths`, `buffers`, `layout` and `chatTypes` reach no store at run time, and that `transcript.ts` imports nothing from `chat.ts`, types included. It pins no overall count.
  - **What isn't untangled.** These cycles remain, and they're deliberate:
    - **Store cycles**, all calls made inside actions through `getState()`: vault ↔ workspace, ui ↔ workspace, journal ↔ vault, journal → vault → unsaved → journal, and workspace → sync → workspace. Breaking them would take lifecycle hooks. Those would make the order of side effects depend on who registers first. Unit tests would also run different code from the app. And `leaveWorkspace` can cancel a vault switch, so a hook would have to be able to cancel too.
    - **The UI's largest import cycle**, now 39 files instead of 43.
    - **A dev-only cycle** through the mock's dynamic import (`ipc/api` → `mock` → `settings`/`vaultPreferences` → `ipc/api`).

    `node scripts/import-graph.mjs` lists them all.

### Step 9 — Slim the planner views (M each, medium risk)

`AvailableBoardView` (`ui/src/views/planner/BoardView.tsx` 80–1116, 20 `useState`), `TodoView`
(`TodoView.tsx` 109–924, 29 `useState`) and `AvailableCalendarView` (`CalendarView.tsx` from 103,
21 `useState`). Move drag-and-drop, filtering and persistence into hooks or model files, the way
`plannerModel.ts` and `calendarModel.ts` already do, and unit-test them there. One view per pull
request.
- **Outcome, Board (#238):**
  - **`plannerModel.ts`** takes the pure maths, each with tests:
    - `filterLanes`, which keeps a parent when a descendant matches (unlike the timeline's per-task `matchesFilters`);
    - `dropPlan`, which returns the position and the renumbered siblings that the save and the unsaved-edits check use;
    - `statusMovePlan`;
    - `boardSlices`.
  - **Three hooks** take the self-contained pieces, each with tests:
    - `useEpicAutoScroll`, the epic edge auto-scroll and its cleanup;
    - `useBoardDraftGuard`, draft registration and `beforeunload`;
    - `useBoardDrag`, the four drag states and `endDrag`.

    Each hook is called where its effect was declared, so effects run in the same order.
  - **Size:** `BoardView.tsx` goes from 1,331 to 1,239 lines, and `AvailableBoardView` from 1,072 to 979.
  - **Kept in the view:** `load`, selection, `choose` and focus retry, the mount effect, `act`, `moveEpic` and `futurePolicy` share the selected id and its refs, the draft, `mounted`, `loadVersion`, the retry refs and the loading state. Splitting them would need one owner for all of it, like Step 5's `useCanvasState`, and the gain didn't justify that here.
  - **Counts:** the view has 19 `useState`, not the 20 this step's text gives, because that count included the `react` import line. The same applies to To-do (22, plus 6 in the picker) and Calendar (20).
- **Outcome, To-do (#239):** each move is preceded by a commit that adds the tests it needs, run against the code before the move. Browser coverage of this view was thin: only the reminders spec.
  - **The new tests** (in `TodoView.test.tsx`) cover:
    - reorder edge cases;
    - the picker's grouping, filters and search;
    - drag feedback;
    - collapsed sections.
  - **`todoModel.ts`** gets the pure parts, with tests:
    - the labels (`statusTitle`, `describeTodo` and `dueLabel`; `describe` was renamed because Biome took it for a test block);
    - the reorder maths (`endOfSectionBefore`, `stepBefore`, `openInSection`, `todoDropBefore`, `sectionDropBefore`);
    - the picker's grouping and filters.

    The picker doesn't reuse `unscheduledTaskModel.openTaskGroups`: that function builds subtask trees, splits groups by status, drops finished tasks and searches different fields, so the results differ.
  - **The hooks:**
    - `useTodoDrag` holds the drag state and the handlers that touch only that state. Drops write through the API, so they stay in the view.
    - `useTodoStorage` holds the collapsed sections and the Done toggle. Every storage write stays exactly where it was, including the one inside a `setState` updater.
  - **Effect order** is the same.
  - **Size:** `TodoView.tsx` goes from 1,222 to 1,042 lines, and the component from 811 to 722. `BoardTaskPicker` stays in the same file, because its logic moved and only its JSX would have been left to move.
  - **Two keys for one idea:** `"__unassigned__"` (To-do) and `"__unassigned"` (Board and timeline) are left as they are. To-do's never leaves the To-do view and its model.
- **Outcome, Calendar (#240):**
  - **Tests first.** A test-only commit covers the behaviour that had no test, and it passes on the old code:
    - the stored view at mount, the fallback for an unknown value, and an `initialMode` winning over the stored one;
    - an event resize showing before its write returns;
    - subscriptions refreshing on mount, on focus and every 5 minutes, and stopping on unmount.
  - **`calendarModel.ts`** gets the pure helpers, with tests:
    - `localInstant`, `plusIsoDays` and `emptyRange`;
    - `parseCalendarMode`, which parses the stored view;
    - `withResizes`, the merge that shows pending resizes over loaded data.
  - **Hooks**, each with its own tests:
    - `useResizeQueue`: the resize queue, its refs and the effect that ends a resize on reload.
    - `useCalendarSubscriptions`: the refresh on mount, every 5 minutes and on focus. Its import, export and toggle actions stay in the view, because they drive the editor focus, the overlay details and the import wizard's state.
    - `useCalendarMode`: the view mode, with storage read and written at the same points and under the same global key.
  - **Effect order** is unchanged.
  - **Size:** `CalendarView.tsx` goes from 1,111 to 982 lines, and the component from 1,009 to 904. The drag DOM code was already in `MonthView`, `WeekView` and `UnscheduledTray`.
- **Step 9 as a whole:** the three views lost about 400 lines, and the logic that moved out now has its own unit tests. The parts that share a lot of view state stay together, and each outcome above says why: Board's loading and selection, To-do's API drops and Calendar's import actions.

## Step 12 — Small follow-ups (any time)

- Keep `docs/DEAD_CODE.md` current after each phase.
- Re-run the survey after phase 3 and update this document's numbers.

## Status

| Step | Status | Pull request |
|---|---|---|
| 1 | **Done** | #223 |
| 2 | **Done** | #230 |
| 3 | **Done** | #233 |
| 4 | **Done** | #231 |
| 5 | **Done** | #234 |
| 6 | **Done** | #235 |
| 7 | **Done** | #236 |
| 8 | **Done** | #237 |
| 9 | **Done** | #238, #239, #240 |
| 10 | **Done** | #229 |
| 11 | **Done** | #224 |
| 12 | Ongoing | |
