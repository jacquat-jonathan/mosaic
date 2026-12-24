# Planner and calendar release acceptance

This is the M34–M38 release matrix for the independent planner introduced after Mosaic 0.18.1.
Automated rows are release-blocking. Manual rows must be repeated on a universal macOS build before
publishing; a browser mock is useful evidence, but does not replace native file dialogs or Keychain.

## Compatibility and recovery

| Scenario | Expected result | Evidence |
|---|---|---|
| Open a representative 0.18.1 vault | The vault opens, the planner is empty, and a Markdown-task migration preview is available | `opening_a_pre_planner_vault_and_previewing_migration_never_changes_markdown` |
| Preview or decline Markdown migration | Every Markdown file remains byte-for-byte unchanged | Core migration and upgrade tests |
| Import the same preview twice | The second import reports duplicates and creates nothing | `markdown_import_previews_maps_and_deduplicates_without_editing_notes` |
| Open a corrupt planner database | Opening fails; no database is silently replaced | `recovery_from_the_last_valid_backup_is_explicit` |
| Confirm planner recovery | The last valid backup becomes active, the damaged database is retained as `planner-corrupt-<timestamp>.sqlite3`, and Markdown is untouched | Core recovery test plus native confirmation flow |
| Copy a closed vault | Planner objects and activity history travel with the copy | `a_closed_vault_copy_keeps_planner_content_and_history` |
| Open a planner from before task dependencies (schema v6) | Dependencies and repeat rules are added once, existing tasks are unchanged, and a second process finding the migration done skips it | `v7_adds_dependencies_and_repeats_to_a_v6_planner_once` |
| Open a planner with Board column limits in Mosaic 1.2.0 | The limits live in an additive `board_columns` table made with the first limit, without a schema bump: 1.2.0 opens the schema-7 planner, its writes leave the limits alone, and a later version shows them again | `limits_keep_the_planner_readable_and_writable_by_mosaic_1_2_0` |
| Open a vault whose index held checkbox tasks | The index is rebuilt without them; notes are not changed | `an_index_with_checkbox_tasks_is_rebuilt_without_them_and_leaves_notes_alone` |

## Performance budgets

Budgets are deliberately broad enough for a supported Intel Mac in a debug test run and strict enough
to catch accidental quadratic queries.

| Workload | Budget | Test |
|---|---:|---|
| Group 10,000 board tasks into 100 epic swimlanes | under 1 second | `ui/src/views/planner/plannerModel.test.ts` |
| Load a 31-day range containing 10,000 due/unscheduled tasks and 1,000 local events | under 5 seconds | `ten_thousand_tasks_and_a_busy_month_load_within_the_acceptance_budget` |

## Accessibility and interaction

- Board cards are keyboard-focusable, one Tab stop per column with the arrow keys moving between
  cards; Enter or Space opens the task editor. Alt+Up/Down reorders the focused card, Alt+Left/Right
  changes its status and Alt+Shift+Up/Down moves it to the epic above or below, each through the code
  a pointer drop runs. Native selects expose status, epic and lifecycle filters with labels.
- The Calendar's Month, Week and Day views are grids with one Tab stop: arrow keys, Home, End, Page
  Up and Page Down move a focused day or hour, cells and items are named in full (date, title, time),
  Enter or N creates an event there and Enter or Space on a Month day selects the date. A focused
  item moves with Alt+arrows and ends earlier or later with Shift+Alt+Up/Down, through the callbacks
  a drop calls; Delete asks first. Event and overlay items are buttons rather than nested
  interactive content.
- Every keyboard move is announced in one polite live region (`plannerAnnouncer.ts`), the focus
  stays on what moved, and the keys are listed in Settings › Shortcuts and the README.
- Read-only subscription occurrences have a visible source/lock treatment and remain keyboard
  reachable. Copying one creates a new local event; it never changes the source feed.
- Archive and Trash are named views with explicit restore controls. Historical editors disable normal
  mutation fields while keeping history and restore actions available.
- Timeline bars are buttons named with the task, its dates, status and why it is late; arrow keys,
  Home and End move between bars (and the **No dates** list), Enter opens the task. Lateness is shown
  by a dashed border and a warning icon as well as colour.
- A card's **Waiting on N** and repeat badges carry text for screen readers. Dragging a Board card
  into a Calendar pane has a keyboard equivalent: **Schedule…** in the card's menu, or S on the card,
  asks for the day and time; in the Calendar's Open tasks tray a task's button schedules it and S
  asks the same question.
- A Board column over its work-in-progress limit says **Over limit** with an icon as well as the
  error colours, and its name says it ("In progress, 6 tasks, limit 5, over limit"); a keyboard move
  that takes a column over adds that to its announcement. A limit never blocks a move.
- A Board of thousands of tasks draws every card, so the arrow keys, drops, **Select…** and screen
  readers reach each one; each card says its place in its column (`aria-posinset` / `aria-setsize`).
  Cards are not skipped with `content-visibility: auto` as the file tree's rows are: cards have
  different heights, and WebKit shifts what is on screen when cards above it are drawn for the first
  time. What a card needs from the rest of the Board (its blockers, whether it is its column's Tab
  stop) is looked up in maps made once per load. Dragging a card to the top or bottom edge scrolls
  the Board. Tested in `BoardView.behavior.test.tsx` ("a Board of thousands of tasks") and
  `ui/e2e/board-large.spec.ts`.
- Status is never conveyed only by epic color: labels, lifecycle text, task state and event source are
  present in text.
- Dialogs have accessible names, labelled close buttons and in-app confirmations for destructive or
  recovery actions.

## Release commands

Run from the repository root:

```sh
scripts/check.sh
pnpm --dir ui build
scripts/install.sh --universal
```

Then verify Board, Calendar, `.ics` open/save dialogs, Keychain subscription persistence, manual and
automatic refresh, offline cache fallback, drag/drop/resize, archive/Trash/restore, JSON/CSV export,
planner recovery and a closed-vault Finder copy in the installed universal app.

## Verification record — 2026-10-13

- Rust formatting and strict workspace clippy passed.
- The workspace suite passed with 101 core tests plus all app, CLI, MCP and preference tests after
  excluding the two existing GUI-sandbox cases: Finder Trash automation and filesystem watcher events.
- All 40 UI test files passed (165 tests), including the 10,000-task grouping budget; TypeScript lint
  and the production Vite build passed.
- Browser-mock acceptance covered task history, Archive → Trash → restore, disabled historical edit
  fields, Board JSON/CSV controls, local-event archive, and keyboard-visible read-only overlays.
- `scripts/install.sh --universal --build-only` produced an ad-hoc-signed 104.79 MiB `Mosaic.app`.
  Both the app and bundled CLI were verified as arm64+x86_64 Mach-O universal binaries, and strict
  deep signature verification passed.
