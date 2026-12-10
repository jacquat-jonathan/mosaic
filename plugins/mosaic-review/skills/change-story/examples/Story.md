---
kind: change-story
title: Saved Board views
date: 2026-12-10
repo: https://github.com/jacquat-jonathan/mosaic
branch: claude/board-saved-views
base: 8af7e89
head: e8a4467
pr: ""
status: open
tags: [change-story]
---

# Saved Board views

**The ask:** let people save the Board's search and filters as named views and get back to them in one click.

## Outcome

- The Board's search, status and epic filters can be saved as a **named view** (Save view… on the Board).
- Views are listed in a new **Board views** sidebar, opened by the left bar's Board button and ⌘3. Clicking a
  view applies its filters; *All tasks* clears them. Views can be renamed, reordered, updated and deleted.
- Views are kept **per vault** in the app's storage (`localStorage`, key `mosaic:board-views:<vault root>`).
- A view remembers its epic's title, so the sidebar can name it without loading the planner. A view whose epic
  was deleted shows "An epic that's no longer here".
- The Board shows a badge with the current view's name.

## Architecture

Green is new, orange changed, red dashed removed, no colour unchanged. In Mosaic, hover a card to light the
flows through it (Open Board views, Apply a view, Save a view, Name the epic).

![[Features/Board/Change stories/2026-12-10 Saved board views/Architecture.canvas]]

## Decisions

### D1 Views live in localStorage, per vault

> [!decision] Chosen: `localStorage`, one key per vault root
> No schema change, the same place the Board already keeps collapsed lanes, and a saved view is a personal UI
> preference rather than vault data.

- **Rejected: a table in the planner database.** It needs a migration and new MCP tools for agents to see the
  views. It can come later if views must sync between machines or be shared.

### D2 Filters move to a shared store

> [!decision] Chosen: a zustand store (`ui/src/state/boardViews.ts`) holds the filters in use and the saved views
> The Board and its sidebar read and write the same filters, so picking a view in the sidebar applies it.

- **Rejected: keep the filters in BoardView's state and send them by events.** Tried first (see the dead end in
  the steps): the sidebar can render without the Board open, so there is nobody to receive the event.

### D3 The Board button opens the views sidebar

> [!decision] Chosen: the left bar's Board button and ⌘3 call `showBoard()`, which opens the Board and sets the
> sidebar to Board views (`Destination` gains `"board"`).

- No alternative was recorded for this one.

## Flows

Applying a saved view:

```mermaid
sequenceDiagram
    actor Person
    participant Sidebar as BoardSidebar
    participant Store as boardViews store
    participant Board as BoardView
    Person->>Sidebar: click "Blocked this week"
    Sidebar->>Store: apply(view id)
    Store-->>Board: filters = view's search, status, epic
    Board-->>Person: Board filtered, badge shows the view's name
```

Saving one:

```mermaid
sequenceDiagram
    actor Person
    participant Board as BoardView
    participant Store as boardViews store
    participant LS as localStorage
    Person->>Board: Save view… "Blocked this week"
    Board->>Store: save(name): current filters + epic title
    Store->>LS: write key mosaic:board-views:{vault root}
```

The new types:

```mermaid
classDiagram
    class BoardFilters {
        search: string
        status: PlannerTaskStatus or empty
        epic: string
    }
    class BoardView {
        id: string
        name: string
        epicTitle?: string
    }
    BoardFilters <|-- BoardView
```

## Steps

The run in two rows (the second reads right to left), with the dead end kept in grey:

![[Features/Board/Change stories/2026-12-10 Saved board views/Steps.canvas]]

1. Plan: save the Board's filters as named views.
2. Explore: filters lived in `BoardView` state; collapsed lanes were already in `localStorage`.
3. Decide [[Features/Board/Change stories/2026-12-10 Saved board views/Story#D1 Views live in localStorage, per vault|D1]].
4. Dead end: keep the filters in `BoardView` and send them by events. Dropped: the sidebar renders without the
   Board open.
5. Decide [[Features/Board/Change stories/2026-12-10 Saved board views/Story#D2 Filters move to a shared store|D2]].
6. Edit the store and its tests, then the sidebar and the Board button ([[Features/Board/Change stories/2026-12-10 Saved board views/Story#D3 The Board button opens the views sidebar|D3]]), then `BoardView`.
7. Test, then add an E2E test and the changelog entry.

## Risks and not done

> [!warning] Views are tied to the vault's folder path
> The key uses the vault root. Moving or renaming the vault folder leaves the views under the old key, so they
> seem lost (they come back if the folder moves back).

- Views stay on this machine: they don't sync between devices and agents can't see them through MCP (D1).
- Not done: storing views in the planner database, sharing views, MCP tools for views.
- Stored views are sanitized on load (unknown statuses dropped, names trimmed to 80 characters); a corrupt entry
  is skipped, not repaired.

## Test evidence

| Command | Result |
|---|---|
| `pnpm --dir ui exec vitest run src/state/boardViews.test.ts src/views/AreaSidebar.test.tsx src/views/planner/BoardView.behavior.test.tsx` | 3 files, 43 tests passed (re-run on `e8a4467` while writing this story) |
| `pnpm --dir ui exec playwright test e2e/task-board.spec.ts` | New saved-views test added in `e8a4467`; not run while writing this story, CI runs it |

## Files changed

**State**
- `ui/src/state/boardViews.ts`: new store: filters in use, saved views, per-vault storage, `showBoard()`.
- `ui/src/state/boardViews.test.ts`: new: saving, renaming, reordering, sanitizing, per-vault keys.
- `ui/src/state/ui.ts`: `Destination` gains `"board"`, restored from saved preferences.

**Views**
- `ui/src/views/AreaSidebar.tsx`: new `BoardSidebar` listing the views, with rename, reorder, update, delete.
- `ui/src/views/AreaSidebar.test.tsx`: sidebar tests.
- `ui/src/views/planner/BoardView.tsx`: filters read from the store; Save view… button; current view badge.
- `ui/src/views/planner/BoardView.behavior.test.tsx`: saving and applying a view on the Board.
- `ui/src/views/DestinationNavigation.tsx`: the Board button calls `showBoard()`.
- `ui/src/views/sidebarNavigation.css`: sidebar list styles.

**Commands**
- `ui/src/commands.ts`: ⌘3 calls `showBoard()`.

**Tests and docs**
- `ui/e2e/task-board.spec.ts`: E2E test for saved views.
- `CHANGELOG.md`: entry for saved views.

## Questions

Reviewer: add a question as `- [ ] Q: …`. The agent answers underneath as `  - A: …` and ticks the box.

## Change log

- 2026-12-10: story written for `8af7e89..e8a4467`.
