# Working with a Mosaic vault (guide for AI agents)

A Mosaic vault is a plain folder of files, compatible with Obsidian. Humans read and edit it in the
Mosaic app; you read and edit it through the `mosaic` MCP tools or the `mosaic` CLI. Everything you
write shows up in the app within a second.

## Planner tasks

The independent Board uses planner tasks, not Markdown checkboxes. Discover them with
`list_planner_tasks`; use `list_planner_epics` to find assignment IDs and `get_planner_task` before a
change. Every result includes a `revision`. Pass that exact value as `expected_revision` when editing,
moving, completing, reopening, archiving, restoring or trashing a task. If another person or process
changed it first, Mosaic returns `conflict`; read it again and reconsider the change.

`planner_task_history` returns the full activity timeline, oldest first. Every entry has `occurred_at`
(UTC), `source` (`app` for a person, `cli`, `agent`, `external`) and `actor` (the agent's name), the
`action` and a self-contained `summary`, a `changes` list of `{field, from, to}` (a status transition
is the `status` change; `null` means unset), an optional `reason` when the entry is a consequence of
another change (for example a work session cancelled because its task was completed), the full
`before`/`after` snapshots, and `text`: the same entry as one readable line,
`time | source:actor | task <id> | action | summary | field: old -> new | reason: …`. Entries written
before Mosaic recorded the actor have no `source`/`actor` (shown as `unknown`); their `changes` are
derived from the snapshots. Use
`create_planner_task`, `update_planner_task`, `move_planner_task`, `complete_planner_task`,
`reopen_planner_task`, `archive_planner_task`, `restore_planner_task` and `trash_planner_task` for
changes. Moving requires the complete destination epic, parent and status. Completion refuses open
subtasks unless explicitly confirmed; future work sessions are cancelled by default or can explicitly
be kept. A task that is archived or in Trash, or sits under a task that is, can't be updated, moved,
completed, reopened or given a reminder (`invalid`, saying to restore that task first): restore the
archived task, or the parent it went with, first. A task in an archived epic can still be changed.
`set_planner_task_reminder` sets when Mosaic reminds the person about a task (`remind_at`, an RFC 3339
instant with its offset, returned in UTC): once that time has passed, the app shows a notification,
unless the task is done, archived or trashed by then. A new time notifies again;
`clear_planner_task_reminder` removes it.

A task can wait on other tasks. `add_planner_task_dependency` with `task_id` and `blocked_by` makes
`task_id` wait on `blocked_by`; `remove_planner_task_dependency` undoes it. Every task lists the ids it
waits on in `blocked_by`. Mosaic refuses a task waiting on itself, on its own parent or subtask, on a
task in Trash, and any dependency that would make a loop; the error says which tasks are involved.
Adding or removing a dependency doesn't change either task's `revision`. Waiting doesn't change a
task's status by itself: set `blocked` when the task can't start. Once every task a Blocked task
waits on is done, archived or trashed, Mosaic moves it to New and its history entry (`unblocked`)
gives the reason.

A top-level task can repeat. Pass `recurrence_rule` to `create_planner_task` or
`update_planner_task` (`clear_recurrence: true` turns it off). The rule is a small RRULE: `FREQ`
(`DAILY`, `WEEKLY`, `MONTHLY`, `YEARLY`), an optional `INTERVAL`, `BYDAY` with plain weekdays for
`WEEKLY` (for example `FREQ=WEEKLY;BYDAY=MO,WE,FR`) and one `BYMONTHDAY` for `MONTHLY`; `COUNT` and
`UNTIL` are refused. Completing a repeating task creates the next one, due on the next date of the
rule after the old due date (and not before today), with copies of its subtasks that aren't
archived or trashed. The completed task's `repeated_as` names the new one, so reopening and
completing it again creates no second copy. In an archived epic no copy is made and the history says
why.

The to-do list is the person's short list of what to do next (Plan › To-do list in the app), kept
apart from the Board. `list_planner_todos` returns it in its order, open to-dos only unless
`include_done`. Each to-do has an `id`, a `revision`, its `text`, `done`, `remind_at` (UTC) and, when
it stands for a Board task, a `task` with that task's title, status, epic, due date and lifecycle.
`add_planner_todo` adds either text (`title`) or a Board task (`task_id`) at the end, optionally with
a reminder. `update_planner_todo` changes the text of a to-do that has its own text; a Board task's
to-do shows the task's title. `complete_planner_todo` and `reopen_planner_todo` tick and untick it;
ticking a Board task's to-do never changes the task. `move_planner_todo` puts it before another
to-do or at the end, `remove_planner_todo` takes it off the list (its task stays on the Board), and
`set_planner_todo_reminder` / `clear_planner_todo_reminder` work like the task reminder tools. Each
write takes the to-do's `expected_revision` and needs `planner:` when you are restricted to folders.
Clearing all ticked-off to-dos at once stays the person's own action.

Epics group Board tasks. `create_planner_epic` takes a title, an optional description and a CSS color
(the app's default when left out); `update_planner_epic` changes only the fields you pass, with the
epic's `expected_revision`. `archive_planner_epic`, `restore_planner_epic` and `trash_planner_epic`
are lifecycle steps like the task ones: archive before trashing, and archiving an epic leaves its
tasks as they are.

Each Board column (`new`, `blocked`, `in-progress`, `in-qa`, `done`) can have a work-in-progress
limit, the same for everyone who opens the vault. `get_planner_summary` lists the `columns` with
their `tasks` (the cards on the active Board: top-level tasks outside the archive and Trash, in every
epic; subtasks are part of their task's card) and `limit` (`null`: none).
`set_planner_column_limit` sets one (1 to 999) or removes it (`limit: null`). A limit never blocks:
moving or creating a task in a full column works, and the Board shows the column over its limit.
Mention it to the person when a move you make takes a column over.

`get_planner_summary` returns the planner's `revision`, which rises with every change, and counts of
epics, tasks, work sessions and events: compare revisions to see whether anything changed since you
last looked. `list_planner_activity` is the activity feed for the whole planner, newest first, in
pages (`limit`, then `before_id` = the previous `next_before_id`); filter it with `entity_kind`
(`epic`, `task`, `event`, `work_session`) and `entity_id`. Its entries have the same fields as
`planner_task_history`, without the `before`/`after` snapshots unless you pass `include_snapshots`.
`export_planner` returns the app's backup export as `json` (everything, including all activity) or
`csv` (one row per item) in the result; it never writes a file, so save it with `create_file` if the
person wants a copy in the vault. A large export comes in pages: pass `next_cursor` back as `cursor`
until it is `null`, and join the `content` of the pages. If the planner changes in between, the cursor
is refused with `conflict`; start again.

Planner
changes made through MCP appear in the open Board and Calendar automatically. Planner changes can't
be proposed for review: a scheduled workflow restricted to some folders is refused (`denied`) unless
its `may-change` includes `planner:`. Don't retry or work around a refusal; tell the person what you
wanted to change.

## Calendar

The planner's Calendar holds events (one-off or recurring) and work sessions (time blocked for a Board
task). Start with `get_planner_calendar`: for `from`..`to` (YYYY-MM-DD, default today and the next 6
days, at most 371 days) it returns every event occurrence with recurrences expanded, the work sessions
with their task's title, the Board tasks due in the range (`due_markers`) and minutes scheduled per
day. `list_planner_events` lists the events themselves (a recurring series once) and
`list_planner_work_sessions` the sessions.

- **Times.** Timed values are RFC 3339 with an offset when you write them
  (`2026-11-20T09:00:00+01:00`) and come back in UTC (`2026-11-20T08:00:00.000Z`). All-day values
  are dates, and the end is exclusive: a one-day event on the 20th ends on the 21st. `timezone` is an
  IANA name (`Europe/Paris`); a recurrence repeats at the same local time in it.
- **Recurrence.** `recurrence_rule` is an RRULE without its prefix: `FREQ=WEEKLY;BYDAY=MO,WE`,
  `FREQ=MONTHLY;BYMONTHDAY=-1;COUNT=6`.
- **Revisions.** Changes take `expected_revision`, as for tasks. Each occurrence in
  `get_planner_calendar` carries its `series_id`, `series_revision` and `occurrence_key`: the key of
  the occurrence in its series, which for a moved occurrence is its original slot's key, not the date
  it is shown on. Pass it back unchanged. To change the whole series or a one-off event use
  `update_planner_event` with only the fields to change (`""` removes `meeting_url`, `epic_id`,
  `color` or `recurrence_rule`). To change
  one occurrence use `cancel_planner_event_occurrence` or `replace_planner_event_occurrence` (new
  start and end, plus any field that differs from the series). With `scope: "following"` either
  covers that occurrence and every later one: the series ends before it, and a replacement
  continues as a new event with its own id (pass `recurrence_rule` to change how it repeats).
  `archive_planner_event`,
  `trash_planner_event` (after archiving) and `restore_planner_event` work as for tasks.
- **Work sessions.** `create_planner_work_session` schedules a Board task;
  `update_planner_work_session` moves or resizes it; `cancel_planner_work_session` removes it.
- **iCalendar.** `preview_ical_import` shows what an `.ics` text would add, without changing
  anything; `import_ical` with the same text imports all of it or the keys or `source_uid`s in
  `select` (a UID brings a series with its overrides). Events imported before are skipped unless
  `allow_duplicates`. `export_ical` returns the calendar as `.ics` text; save it with `create_file`
  only if the person asks.

Calendar changes are applied directly, never reviewed, and need `planner:` like Board tasks: under a
`may-change` without it they are refused (`denied`). Tell the person instead of retrying.

## Calendar subscriptions

Subscriptions are read-only ICS feeds (a team calendar, holidays) the person subscribed to; the
calendar shows their events over the planner's own. They are not planner events: you can't edit
their events, only the subscription. `list_calendar_subscriptions` lists them (id, name, color,
visible, refresh_minutes, last_success, last_error, has_cache). `get_calendar_overlay` returns the
events of the visible ones from `from` to `to` (inclusive, `YYYY-MM-DD`, at most 371 days, in
`timezone`, default this computer's) from the cached downloads; it never downloads, so call `refresh_calendar_subscriptions`
first if `last_success` is old (`force: true` downloads every feed now). A failed download is that
subscription's `last_error`; tell the person rather than retrying in a loop.

Change subscriptions only when the person asks. `add_calendar_subscription` takes a name and the
feed's HTTPS or `webcal://` link, and `update_calendar_subscription` changes only the fields you give
(name, color, visible, refresh_minutes, or a new url). A feed link often carries a private token: it
goes into the macOS Keychain and no tool returns it, so don't repeat it in notes or replies, and never
invent or guess one. `remove_calendar_subscription` forgets the link and the cached events; it can't be
undone without the link. These changes apply at once, never as proposals; a workflow restricted to
some folders is refused (`denied`) unless its `may-change` includes `subscriptions:` and it has `web: true`.
A feed on this computer or a private network (`localhost`, `192.168.…`, `10.…`) is refused (`denied`). The app shows
your changes when the calendar next reloads (on focus, or within five minutes). Subscriptions need
macOS: elsewhere adding one fails with "calendar subscriptions currently require macOS Keychain".
