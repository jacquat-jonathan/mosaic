# MCP coverage

Goal: everything a person can do or set in Mosaic can also be done through MCP (`mosaic mcp`), so an
AI can work with the whole app, including the planner and the calendar. A short list of actions stays
the person's own (see [Exclusions](#exclusions)).

This file is the contract. Its [inventory](#inventory) maps every Tauri command to an MCP tool, a
planned slice, or an exclusion, and is the one list the guard test reads
(`tauri_commands_are_covered_by_mcp` in `crates/mosaic-cli/tests/mcp.rs`). Adding a Tauri command
without a row here, or naming a tool that does not exist, fails the test.

## Conventions

These follow the existing tools in `crates/mosaic-cli/src/mcp/` (one module per area, each with its own router).

**Names.** The tool name is the Rust fn name: `snake_case`, verb first, then the object
(`list_files`, `create_planner_task`). Verbs in use:

| Verb | Meaning | Examples |
|---|---|---|
| `list_` | Several items, optionally filtered | `list_files`, `list_planner_tasks`, `list_bookmarks` |
| `get_` | One item, or one computed answer | `get_planner_task`, `get_backlinks`, `get_vault_preferences` |
| `create_` / `add_` | New item; never overwrites (`add_` for entries in an existing list) | `create_note`, `create_planner_task`, `add_bookmark` |
| `update_` / `edit_` / `patch_` / `append_to_` | Change an existing item | `update_planner_task`, `edit_file`, `patch_file` |
| `move_`, `complete_`, `reopen_`, `archive_`, `restore_`, `trash_`, `remove_` | One lifecycle step each | `move_planner_task`, `archive_planner_task` |
| `set_` / `clear_` | Replace a setting or a flag; `clear_` removes it | `set_vault_preferences`, `set_planner_task_reminder`, `clear_planner_task_reminder` |

Objects the app owns in its planner database carry a `planner_` infix (`list_planner_epics`), which
keeps them apart from Markdown tools: `tasks_by_day` and `carry_over` work on Markdown checkboxes,
`*_planner_task` on Board tasks. Calendar tools follow the same pattern (`list_planner_events`,
`create_planner_event`). Older names that break these rules (`rename`, `delete_file` moving to the
Trash, `restore_version`) stay as they are; renaming a tool breaks every agent that uses it. The two
tools that change many files at once say so in their name: `rename_tag`, `replace_in_files`.

**Granularity.** One tool per user-level action, matching a core function, not one per UI button and
never a generic "call any command" tool. A tool does one lifecycle step (`archive_` and `trash_` are
separate, as in the app) so its description can say exactly what changes and the person can read the
agent's history. Reads that the UI combines (list plus details) may be one tool when the result stays
small; otherwise add a `get_` beside the `list_`.

**Arguments.** Input structs derive `Deserialize` + `JsonSchema`; field doc comments are the schema
descriptions. Paths are vault-relative strings. Planner ids are UUID strings. Proposal and version ids
are integers. Dates are `YYYY-MM-DD`, times RFC 3339. Writes take the concurrency token from the read
that preceded them: `expected_hash` for files, `expected_revision` for planner objects and for
settings (a string: the hash of the stored setting, returned as `revision` by its `get_`), so an
agent never overwrites a newer human edit.

**Results.** Pretty JSON in one text block (`ok()`); errors are `{code, message}` with `isError`
(`err()`). Writes that become proposals say so in the result (`REVIEW_NOTE`). Images are image blocks
(`render`). A tool returns data; it never writes outside the vault. Where the app writes a file the
person chose in a save dialog (`*_export_file`), the MCP tool returns the content instead.

**Placement.** The logic lives in `mosaic-core`; the Tauri command and the MCP tool are both thin
wrappers over it. `mosaic-cli` must not depend on `src-tauri`, so a feature whose logic is still in
`src-tauri` moves into core before it gets MCP tools. Calendar subscriptions (M4a,
`mosaic_core::calendar_subscriptions`) and the Tessera control (M7a, `mosaic_core::tessera`) already
moved.

## Writes and `--may-change`

No tool *needs* `--may-change`. It is not a permission an agent requests; it is a hidden, repeatable
flag Mosaic passes to scheduled agents (`mosaic --may-change Daily --may-change Reviews mcp`) that
**narrows** where they may write directly. Every MCP request runs as `Source::Agent`, and core decides
per write:

| Class | Tools | Without `--may-change` | With `--may-change` |
|---|---|---|---|
| Read | `list_*`, `get_*` (including `get_tessera_status`), `preview_ical_import`, `export_ical`, `export_planner`, `read_file`, `read_files`, `read_version`, `outline`, `search`, `query`, `similar_notes`, `tasks_by_day`, `render`, `render_template`, `file_history`, `planner_task_history`, `vault_guide` | Allowed, minus hidden folders | Same |
| Vault file write | `create_file`, `create_note`, `edit_file`, `patch_file`, `append_to_file`, `rename`, `move_files`, `copy_file`, `delete_file`, `import_file`, `restore_version`, `carry_over`, `set_task`, `set_task_workflow`, `link_mention`, `fix_links`, `undo_change`, `rename_tag`, `replace_in_files`, `undo_operation` | Direct, unless the folder is read-only (refused) or in review (becomes a proposal) | Direct only inside the listed paths; elsewhere a proposal |
| Empty folder | `create_folder` (and the destination `move_files` makes) | Direct, unless the folder is read-only or in review: **refused**, since an empty folder can't be proposed (a proposed file brings its folder when accepted) | Direct only inside the listed paths; elsewhere **refused** |
| Derived index | `rebuild_index` | Direct | Direct (no scope) |
| App-state write, scope `planner:` | `*_planner_task`, `*_planner_task_dependency`, `*_planner_event`, `*_planner_event_occurrence`, `*_planner_work_session`, `*_planner_epic`, `import_ical` | Direct | **Refused** (`denied`) unless `planner:` is listed; then direct |
| App-state write, scope `bookmarks:` | `add_bookmark`, `remove_bookmark` | Direct | **Refused** unless `bookmarks:` is listed; then direct |
| App-state write, scope `subscriptions:` | `add_calendar_subscription`, `update_calendar_subscription`, `remove_calendar_subscription`, `refresh_calendar_subscriptions` | Direct | **Refused** unless `subscriptions:` is listed; then direct |
| App-state write, scope `settings:` | `set_vault_preferences`, `set_template_config` | Direct | **Refused** unless `settings:` is listed; then direct |
| App-state write, scope `agents:` | `pause_agents`, `resume_agents`, `pause_agent`, `resume_agent`, `run_agent` | Direct | **Refused** unless `agents:` is listed; then direct. Never given to a scheduled workflow (see M7b) |
| Own proposals | `withdraw_proposal` | Any visible pending proposal | Only proposals this server session made or updated |

**Derived index.** `rebuild_index` writes only the search index, a cache rebuilt from the vault's
files, not notes and not data the person owns. The server already writes the same index whenever an
index-backed tool syncs it, so a rebuild needs no scope and is allowed under `--may-change`. It rebuilds
in batches and keeps the last consistent index while it runs, so the app's searches never see it empty.
It re-reads every file, so it is slow in a large vault, but it changes nothing the person sees.

**A tag rename is many writes.** `rename_tag` rewrites each note that carries the tag through the
normal write path, one note at a time: a note in a read-only folder is left as it is and listed under
`skipped` with the reason, a note in a reviewed folder (or outside `--may-change`) becomes a proposal
listed under `proposed`, and a note hidden from the agent is neither changed nor named. The saved
searches among the bookmarks that name the tag follow only when the agent may change bookmarks (the
`bookmarks:` scope under `--may-change`). The notes changed together are one operation in the
history; `undo_operation` puts each back through the same path, so the same rules apply to the undo.
With `dry_run`, `rename_tag` writes nothing.

**A replace is many writes too.** `replace_in_files` reads each text file the agent can see and
rewrites those with a match through the same write path, one file at a time, with the hash it read:
a file in a read-only folder is left alone and listed under `skipped` with the reason, a file in a
reviewed folder (or outside `--may-change`) becomes a proposal listed under `proposed`, and a file
hidden from the agent is neither searched nor named. It reads the text an agent would edit, so a
pending proposal of its own is replaced in, not the file under it. Canvases, drawings and binary
files are never searched; a file over 2 MB, or one that is not UTF-8, is counted in `unsearched`. A
JSON file the replace would leave invalid is skipped, and so is a file the replace would make
larger than 2 MB: the size is checked while the replacement is built, so a pattern that copies its
match many times is refused without the text ever being made. Both are judged on every match in
the file, also when the call's limit would stop partway through it, so no file is left half
replaced because a later call refuses the rest. A skipped file takes none of the limit. One call makes at most 5,000 replacements and says `capped` when more are left. The files changed together are one operation, undone with
`undo_operation`. With `dry_run` it writes nothing and returns each change with its line.

**A move to the Trash can be undone.** Before `delete_file` moves a file or folder to the Trash,
the core keeps what it needs to put it back (a note's text, an attachment's bytes, the folder's
subfolders) as one operation, returned as `operation` and undone with `undo_operation`, which
writes each file back through the normal path: the same folder rules apply to the undo, and a
deletion holding something hidden from the agent reads as not found. Nothing is kept past 500
files, 50 MB, a file over 2 MB, or hidden files in a folder (`operation` is null). A file deleted
by another program has nothing kept and nothing to undo. The undo brings back all of a deletion or
nothing: a name taken again, or a kept file that is no longer in the history, refuses it and names
the file. Undoing the undo moves the files to the Trash again, but leaves any that changed since
they came back (and any file added to a folder since), listed under `skipped`. The folder rules
apply to this too: an undo that brought back something hidden from the agent reads as not found,
and a folder holding anything the agent can't see or change stays, with the answer `delete_file`
gives for it and no name from inside it.

**Undo and link repair are writes.** `undo_change` restores, deletes or renames through the same
core calls as `restore_version`, `delete_file` and `rename`, so an agent's undo outside its allowlist
or in a reviewed folder becomes a proposal (`review` in the result). When the person accepts it, the
original change is not marked `undone`; it is a separate change. `fix_links` run by an agent writes
each note through the normal path too (the app's own Fix links writes directly, as a rename does):
`proposed_links_in` lists the notes waiting for review, and the move stays unfinished until they are
accepted and `fix_links` runs again. Running it again updates the same proposals. Notes hidden from
agents are reported without their names.

**Renames and moves rewrite links through the same path.** An agent's `rename` or `move_files`
refuses, before anything moves, when a note whose links it would rewrite is under a folder rule
(hidden, read-only or review); hidden notes are left out of the message. Under `--may-change`, each
remaining link rewrite goes through `fix_links`'s guarded path (`FileService::write` on the agent's
view of the note). Notes inside the allowlist are written directly. Notes outside it become proposals,
listed in `proposed_links_in` with a review note. The move itself still goes ahead, as with
`fix_links`. Holding it back would leave the agent's own folder half-done, and the person can still
reject the link proposals. The move then stays unfinished: once the person accepts, `fix_links` closes
it, and running it before then updates the same proposals. A rewrite builds on the agent's pending
proposal for that note, if it has one. An unrestricted agent, the CLI and the app's own renames
rewrite every link directly, as before. So does the person accepting an agent's proposed rename.

**Scopes.** An allowlist entry ending in `:` names app data instead of a folder: `planner:` (the
whole planner database: Board tasks and epics, calendar events, work sessions, iCal imports),
`bookmarks:`, `subscriptions:` (calendar subscriptions: their metadata, Keychain URLs and cached
feeds; a refresh counts, since it rewrites the cache and each feed's status), `settings:` (the
vault's preferences, folder colors included, and template defaults in settings.json; never the
folder rules for agents, which no tool changes) and `agents:` (Tessera control: pauses and run requests). Scopes are case-insensitive; an unknown one grants nothing (the CLI warns on stderr).
App data can't be proposed for review, so under an allowlist the safe default is to refuse, not to
write. The refusal's message names the scope and tells the agent not to retry and to tell the person
instead. Scheduled agents always run with an allowlist (an agent with no `may-change` gets a marker
that allows no folders), so they never change app data unless the person opts in: the workflow
form's "Can change Board and calendar" switch writes `planner:` into the agent's `may-change`
(`- "planner:"`; an unquoted `- planner:` is read the same way). There is no switch for
`subscriptions:`: the person writes it into the agent's `may-change` by hand (the form keeps it).
See [M4](#slices) for why. Nor is there one for
`settings:`: changing vault settings is something a person asks for in a conversation (an
interactive client has no allowlist), not a job for a schedule. A person who wants a workflow to do
it writes `- "settings:"` in its `may-change`; the front matter, the workflow form (which keeps
scopes it has no switch for) and the app's pass-through to `--may-change` all carry it.

**Where it is enforced.** In core, so the CLI and every MCP tool get it without extra code:
`Workspace::with_change_allowlist` parses the scopes, `Context::check_app_write(AppScope::…)` refuses,
calendar subscription writes go through `CalendarSubscriptions::for_workspace` (which checks
`AppScope::Subscriptions` before the Keychain, the network or any file), and every `PlannerService` write goes through `write_store()`, which refuses before touching the
database (the test `every_planner_write_goes_through_write_store` fails if a new planner write uses
`store()`). The MCP server keeps its `--may-change` list and applies it to every workspace it opens
(at startup, on the lazy first open, and on each follow-mode switch); a front end that opens a vault
for an agent must do the same.

**Rule for new slices.**

- A tool that writes vault files goes through the same core path (`in_review`), so folder rules,
  review and the allowlist apply without extra code.
- A tool that writes app state calls a core function that is guarded: planner writes go through
  `write_store()`; any other store calls `check_app_write` with its scope before changing anything.
  App data with no scope yet gets a new `AppScope` (one per store, e.g. `settings:` for M5) and a row
  in the table above. Never let an app-state write through under an allowlist without a scope.
- Its description says it is applied directly, never reviewed, and refused without its scope.
- Its tests cover the refusal under `--may-change` (see
  `app_state_writes_need_their_scope_under_may_change`).

## Exclusions

**Hard exclusions.** These stay out of MCP whatever later slices do; the guard test checks them.

- `accept_proposal`, `reject_proposal`: an agent would be approving its own work. Core already refuses
  them for agents (`person_only`). Agents see outcomes with `list_proposals` and may withdraw their
  own with `withdraw_proposal`.
- `set_agent_rules`: an agent would be changing its own folder permissions. Agents read them with
  `get_agent_rules`, which leaves out rules on or inside hidden folders (it only counts them) so
  their names don't leak.
- `tessera_set_max_chain_depth`: the limit on agents triggering agents is a permission too; an agent
  could raise its own runaway limit.
- `tessera_approve`: allowing a workflow definition to run on its own on this Mac is the person's
  consent; an agent could otherwise approve a definition it wrote. Core refuses it for non-app
  sources.
- `backup_create`, and anything else that would take a backup passphrase: secrets never pass
  through AI tools. A passphrase handed to a tool would sit in the model's context, the client's
  logs and the conversation history. No tool makes, opens or restores a backup bundle, encrypted or
  not; `no_tool_makes_or_opens_a_backup_or_takes_a_passphrase` fails if one appears or if any tool
  grows a passphrase, password or secret argument. Backups are the person's own action: Settings ›
  Vault folders › Backup, or `mosaic backup` in a terminal (see [Command line](#command-line)).

**Other exclusions**, by reason:

- *The MCP server is bound to one vault* (`--vault`, or the app's current vault): opening, creating,
  forgetting or switching vaults is the person's choice.
- *Writes outside the vault*: `planner_export_file`, `planner_ical_export_file` (the data is planned
  as returned content); `install_cli`.
- *Not undoable*: `planner_restore_backup` replaces the whole planner database.
- *Calendar accounts (two-way sync)*: every `calendar_sync_*` command. Connecting an account takes a
  password or a sign-in in the person's browser; removing one, confirming deletions that sync held
  back, listing a calendar again, choosing which calendars sync and which version of an event stays
  are the person's decisions; and an agent must not be able to start a pass. There is no read-only
  status tool either: the tool list is at 97,773 of its 97,970 bytes, and the state of the
  accounts is the person's to see in Settings › Calendar accounts. Agents still read and change
  events with the planner tools: a change to a synced event is sent by the app's next pass, and
  one to an event that is read-only (it has attendees, or someone else organizes it) is refused
  with the reason. See [CALENDAR_SYNC.md](CALENDAR_SYNC.md#the-app).
- *The person's review screen*: `proposal_content`, `proposal_base`.
- *App or window plumbing*: printing, opening in another app, host paths, asset URLs, HTML preview,
  updates, the CLI installer, setting up and testing AI clients (Connections), the spell checker's
  language (a personal app preference, like the other app-wide settings in the UI's storage).
- *Chat*: the in-app chat is itself an AI client; an agent talking to it over MCP has no use.
- *Agent skill mirror*: `mirror_agents` rewrites the `.claude/skills` an agent is loaded with; the app
  runs it.
- *Graph view data*: `link_graph` returns every note and link at once for drawing; agents follow links
  note by note with `get_backlinks` and `outline`.
- *Test harness*: `native_smoke::*`, only in the `native-smoke` build.

## Slices

In this order (the numbering is the roadmap's, not the order). Each slice adds its tools, moves the
rows below from `planned` to the tool names, adds tests, and updates the README list.

1. **M2 Calendar (done).** Events (list, create, update, archive, restore, trash), recurring
   occurrences (cancel, replace; one occurrence or it and every later one), work sessions (list, create, update, cancel), the calendar range,
   and iCal (preview, import, export as text).
2. **M3 Planner rest (done).** Summary, activity feed, epic writes (create, update, archive, restore,
   trash), and export (backup content as returned JSON/CSV, paged).
3. **M5 Settings (done).** `set_vault_preferences`, `get_template_config`, `set_template_config`,
   `list_template_starters` and `get_agent_rules` (read only), under the `settings:` scope. Core:
   `Workspace::revised_vault_preferences`, `change_vault_preferences`, `revised_template_config`,
   `change_template_config` and `agent_rules_view`; the app keeps its own `set_vault_preferences` and
   `set_template_config`, which refuse every other source.
   - **Preferences agents can't set** (`preferences::AGENT_PREFERENCES` lists those they can):
     `agents_folder`, because scheduled agents and their `may-change` are read from it, so an agent
     that moved it to a folder it may write could grant itself permissions; `allow_html_scripts` and
     `allow_html_internet`, the HTML preview sandbox's security; `version` and `legacy_migrated`,
     bookkeeping; and keys a newer Mosaic wrote.
   - **Folder colors** are merged per folder (`null` removes one), so an agent never needs, or
     erases, colors of folders hidden from it; reads leave those out.
   - **Path preferences** (the daily, new-note and attachment folders, daily template, startup
     note, agents folder) that name a path hidden from the agent read as blank and are listed in
     the result's `hidden`, so hidden folders' names don't leak.
   - **Template rules** for folders or templates hidden from the agent are left out of
     `get_template_config` (`hidden` lists `rules`) and kept by `set_template_config`, which then
     refuses to move the templates folder (those rules' templates live there). When the templates
     folder itself is hidden, both are refused.
   - Paths an agent names that are hidden from it read as `not_found`, like a read.
4. **M6 Links, index and tasks.** Index health and rebuild, Markdown task ticking and workflow state,
   aliases, unlinked mentions and linking them, link repair after interrupted renames, reading an old
   version, AI activity, and `undo_change` (an agent's undo goes through review like any write).
5. **M4 Calendar subscriptions.** M4a moved the subscription logic into core
   (`mosaic_core::calendar_subscriptions`: storage in settings, feed URLs behind a `SecretStore`,
   downloads behind a `FeedFetcher`); the Tauri commands are thin wrappers.
   - **M4b (done)** adds the tools: `list_calendar_subscriptions`, `add_calendar_subscription`,
     `update_calendar_subscription`, `remove_calendar_subscription`,
     `refresh_calendar_subscriptions`, `get_calendar_overlay`.
   - **Same state as the app.** Metadata is in the app's `settings.json`; feeds are cached in
     `calendar_subscriptions::app_cache_dir()` (`calendar-cache` in Application Support's
     `dev.jona.mosaic`, which is Tauri's app data directory for the bundle id); URLs are the same
     Keychain items (service `com.mosaic.calendar-subscription`). Both processes reach the Keychain
     through `/usr/bin/security`, so each reads the other's items. Every operation re-reads the
     settings and writes them under the cross-process `settings.lock`; a refresh commits only if the
     subscription's revision is unchanged. The app's calendar shows MCP changes when it next reloads
     (focus, or every 5 minutes); there is no push to the UI.
   - **No URL comes out.** `SubscriptionView` and `OverlayRange` have no URL field; core's errors
     never quote it. `update_calendar_subscription` is a partial update (`CalendarSubscriptions::patch`),
     merged under one settings lock.
   - **Decision: agents may pass a feed URL.** Adding a feed means the agent sends one. It only
     goes to the `SecretStore` (Keychain) and to the `FeedFetcher`, with the app's rules: HTTPS or
     webcal only, an HTTPS-only client, 15 s timeout, 10 MB cap. The link is in the agent's context
     anyway (the person gave it); the tool descriptions say to add one only when asked.
   - **Decision: no scheduled-agent switch for `subscriptions:`.** Unattended feed management means
     Keychain writes and downloads from agent-chosen URLs, and the app already refreshes feeds on its
     own while open, so a scheduled run gains little. A person who wants it writes `subscriptions:`
     into the agent's `may-change`; the workflow form keeps unknown scopes when it saves.
   - **macOS only.** The tools use core's `Keychain`, so elsewhere they fail exactly as the app does
     (`calendar subscriptions currently require macOS Keychain`); listing and the overlay still
     work.
6. **M7 Tessera.** Status, run an agent, test an event, pause all or one. An MCP-started run must
   count as a chained run, so the chain-depth limit applies to it.
   - **M7a (done)** moved the control into core, in `mosaic_core::tessera`. The scheduler still runs
     inside the app, so another process works through the vault's state folder, under its
     cross-process lock:
     - `stored_status` and `scheduler_active` read the status;
     - `pause_all` and `pause_agent` write the pauses straight to `tessera-state.json`;
     - `request_run` appends to `tessera-requests.json`.

     The app polls every 2 s (`POLL`). It takes the requests into its event queue as
     `RunCause::Requested`, where they wait while paused and are checked against the chain-depth limit
     again. A request not taken within 10 minutes (the app was closed or on another vault) is
     recorded as skipped, not run. It also starts what a resume from another process lets run.
   - **Chain rule.** A requested run continues the chain of the workflow run that asked for it, one
     step deeper. The app passes that run's id to its `mosaic mcp` server in `MOSAIC_TESSERA_RUN`
     (`parent_run_from_env`). Without it, the requested run starts a chain at depth 1. `request_run`
     refuses a run past the limit, and refuses an unknown parent run. There is no core setter for
     the limit.
   - **M7b (done)** added `get_tessera_status`, `pause_agents`, `resume_agents`, `pause_agent`,
     `resume_agent` and `run_agent`.
     - `run_agent` takes `parent_run` only from `MOSAIC_TESSERA_RUN` (a value that isn't a run id is
       refused), never from an argument, so an agent can't reset its own depth. Past the limit it is
       refused with the depth and the maximum.
     - The writes are guarded in core by `AppScope::Agents` (`agents:`): `pause_all`, `pause_agent`
       and `request_run` call `check_app_write` first.
     - **Scheduled agents never control Tessera.** No workflow needs it: chaining already works
       through `on` events (a run creates the note another workflow watches for), under the same
       limit, and pausing or resuming the person's workflows is the worst outcome of a run misled by
       the content it reads. So there is no form switch, and the app drops `agents:` from a
       workflow's `may-change` even when its front matter names it (`tessera::workflow_may_change`).
       The refusal tells the agent to ask the person, not to add the scope. `agents:` is for a client
       the person restricts by hand; unrestricted clients the person drives use the tools directly.
       `MOSAIC_TESSERA_RUN` and the chain rule stay as defence in depth.
     - `tessera_test_event` is not a tool: it is not a dry run. The app matches a note against the
       workflow's `created in` events and starts a run at once, outside the queue, the pauses and the
       chain-depth limit (a new chain at depth 0). Core has only the matcher, and putting the test
       through `request_run` would change what it does. An agent gets the real effect, under the
       limit, by creating the matching note, or with `run_agent`.

## Inventory

Every Tauri command, from `collect_commands!` and `generate_handler!` in `src-tauri/src/lib.rs`. The
MCP column is one of: the tool(s) that cover it, `planned (M<n>)`, or `excluded (<reason>)`. Planned
names in Notes are proposals for the slice, not commitments.

<!-- inventory:start -->
| Tauri command | MCP | Notes |
|---|---|---|
| `open_vault` | excluded (vault scope: the server is bound to one vault) | |
| `index_health` | `get_index_health` | this server's own index state, plus whether the app's watcher keeps it current |
| `rebuild_index` | `rebuild_index` | synchronous in MCP (no watcher); see [Writes](#writes-and---may-change) |
| `query_notes` | `query` | |
| `set_task` | `set_task` | tick a Markdown checkbox by line |
| `set_task_workflow` | `set_task_workflow` | no UI caller yet; takes the `task.workflow` of a `query` row |
| `daily_note` | `get_daily_note` | |
| `days` | `tasks_by_day` | |
| `carry_over` | `carry_over` | |
| `planner_summary` | `get_planner_summary` | |
| `planner_board_columns` | `get_planner_summary` | its `columns`: each Board column's cards and work-in-progress limit |
| `planner_set_column_limit` | `set_planner_column_limit` | null `limit` removes it |
| `planner_activity` | `list_planner_activity` | also the planner-wide feed, newest first and paged; one task's whole history is `planner_task_history` |
| `planner_epics` | `list_planner_epics` | |
| `planner_tasks` | `list_planner_tasks`, `get_planner_task` | |
| `planner_create_epic` | `create_planner_epic` | color defaults to the app's |
| `planner_update_epic` | `update_planner_epic` | fields left out keep their value |
| `planner_archive_epic` | `archive_planner_epic` | |
| `planner_restore_epic` | `restore_planner_epic` | |
| `planner_trash_epic` | `trash_planner_epic` | |
| `planner_create_task` | `create_planner_task` | |
| `planner_update_task` | `update_planner_task` | |
| `planner_move_task` | `move_planner_task` | |
| `planner_complete_task` | `complete_planner_task` | |
| `planner_add_task_dependency` | `add_planner_task_dependency` | |
| `planner_remove_task_dependency` | `remove_planner_task_dependency` | |
| `planner_reopen_task` | `reopen_planner_task` | |
| `planner_archive_task` | `archive_planner_task` | |
| `planner_restore_task` | `restore_planner_task` | |
| `planner_trash_task` | `trash_planner_task` | |
| `planner_set_task_reminder` | `set_planner_task_reminder`, `clear_planner_task_reminder` | null `remind_at` in the app is the `clear_` tool |
| `planner_todos` | `list_planner_todos` | open to-dos unless `include_done`; a Board task's to-do shows the task |
| `planner_create_todo` | `add_planner_todo` | optional `remind_at` is written with the to-do |
| `planner_update_todo` | `update_planner_todo`, `complete_planner_todo`, `reopen_planner_todo` | text, tick and untick are separate tools |
| `planner_set_todo_reminder` | `set_planner_todo_reminder`, `clear_planner_todo_reminder` | null `remind_at` in the app is the `clear_` tool |
| `planner_move_todo` | `move_planner_todo` | returns the whole list in its new order |
| `planner_delete_todo` | `remove_planner_todo` | the Board task of a task's to-do stays |
| `planner_clear_completed_todos` | excluded (removes every ticked-off to-do at once without a revision check; agents remove them one by one with `remove_planner_todo`) | |
| `planner_todo_sections` | excluded (personal UI grouping of the to-do list; agents still list and manage all to-dos) | |
| `planner_create_todo_section` | excluded (personal UI grouping of the to-do list) | |
| `planner_update_todo_section` | excluded (personal UI grouping of the to-do list) | |
| `planner_move_todo_section` | excluded (personal UI grouping of the to-do list) | |
| `planner_delete_todo_section` | excluded (personal UI grouping of the to-do list) | |
| `planner_work_sessions` | `list_planner_work_sessions` |  |
| `planner_task_spans` | excluded (the Board timeline's summary of each task's planned session days; agents read the sessions themselves with `list_planner_work_sessions`) | |
| `planner_create_work_session` | `create_planner_work_session` |  |
| `planner_update_work_session` | `update_planner_work_session` |  |
| `planner_cancel_work_session` | `cancel_planner_work_session` |  |
| `planner_calendar_range` | `get_planner_calendar` | events expanded, work sessions, due Board tasks; adds `series_revision` |
| `planner_events` | `list_planner_events` |  |
| `planner_create_event` | `create_planner_event` |  |
| `planner_update_event` | `update_planner_event` | fields left out keep their value |
| `planner_archive_event` | `archive_planner_event` |  |
| `planner_restore_event` | `restore_planner_event` |  |
| `planner_trash_event` | `trash_planner_event` |  |
| `planner_cancel_event_occurrence` | `cancel_planner_event_occurrence` | `scope: "following"` ends the series before the occurrence |
| `planner_replace_event_occurrence` | `replace_planner_event_occurrence` | `scope: "following"` continues as a new event |
| `planner_ical_preview` | `preview_ical_import` |  |
| `planner_ical_import` | `import_ical` | takes the `.ics` text and re-runs the preview; source `ics-file`, as in the app |
| `planner_ical_export` | `export_ical` | returns the text |
| `planner_ical_export_file` | excluded (writes a host file chosen in a save dialog; `export_ical` returns the content) | |
| `planner_export` | `export_planner` | returns the JSON or CSV content, in pages with a cursor when large |
| `planner_export_file` | excluded (writes a host file chosen in a save dialog; `export_planner` returns the content) | |
| `planner_restore_backup` | excluded (replaces the whole planner database; not undoable) | |
| `backup_choose_destination` | excluded (shows the save dialog on the main window and keeps the person's answer in the app; there is no dialog for an agent to answer, and the CLI takes the destination as an argument) | CLI `mosaic backup create <destination>` |
| `backup_create` | excluded (hard: carries the backup passphrase, and secrets never pass through AI tools; a bundle is written outside the vault, only where the person chose in the app's own save dialog) | CLI `mosaic backup create`, terminal only |
| `calendar_subscriptions` | `list_calendar_subscriptions` | no URL in any output |
| `add_calendar_subscription` | `add_calendar_subscription` | scope `subscriptions:` |
| `update_calendar_subscription` | `update_calendar_subscription` | partial update; scope `subscriptions:` |
| `remove_calendar_subscription` | `remove_calendar_subscription` | scope `subscriptions:` |
| `refresh_calendar_subscriptions` | `refresh_calendar_subscriptions` | scope `subscriptions:` |
| `calendar_sync_overview` | excluded (calendar accounts are app-only; a read-only status tool did not earn its place in the tool-list budget) | accounts, calendars, state, last pass, next retry |
| `calendar_sync_connect_caldav` | excluded (calendar accounts are app-only: takes an account's password, which only a person enters) | the password goes to the Keychain |
| `calendar_sync_update_password` | excluded (calendar accounts are app-only: takes an account's password, which only a person enters) |  |
| `calendar_sync_save_google_client` | excluded (calendar accounts are app-only: takes the owner's OAuth client secret) | the secret goes to the Keychain |
| `calendar_sync_forget_google_client` | excluded (calendar accounts are app-only: removes the owner's OAuth client) |  |
| `calendar_sync_sign_in_google` | excluded (calendar accounts are app-only: a person signs in in their browser) |  |
| `calendar_sync_save_microsoft_client` | excluded (calendar accounts are app-only: sets the owner's Microsoft app registration) | client id and tenant, no secret |
| `calendar_sync_forget_microsoft_client` | excluded (calendar accounts are app-only: removes the owner's Microsoft app registration) |  |
| `calendar_sync_sign_in_microsoft` | excluded (calendar accounts are app-only: a person signs in in their browser) |  |
| `calendar_sync_cancel_sign_in` | excluded (calendar accounts are app-only: ends a sign-in the person started) |  |
| `calendar_sync_reauthorize` | excluded (calendar accounts are app-only: a person signs in in their browser) |  |
| `calendar_sync_preview` | excluded (calendar accounts are app-only: asks the calendar server what a first sync would bring in) | writes nothing |
| `calendar_sync_set_calendar` | excluded (calendar accounts are app-only: a person chooses which calendars sync) |  |
| `calendar_sync_now` | excluded (calendar accounts are app-only: agents must not start a sync pass) | the app syncs on its own schedule |
| `calendar_sync_confirm_deletions` | excluded (calendar accounts are app-only: only a person confirms deletions that sync held back) |  |
| `calendar_sync_relist_calendar` | excluded (calendar accounts are app-only: a person decides to list a calendar again) |  |
| `calendar_sync_set_account_enabled` | excluded (calendar accounts are app-only: a person pauses and resumes an account) |  |
| `calendar_sync_remove_account` | excluded (calendar accounts are app-only: a person removes an account and decides what happens to its events) |  |
| `calendar_sync_adopt_vault` | excluded (calendar accounts are app-only: a person decides that a copy of a vault syncs) |  |
| `calendar_sync_conflicts` | excluded (calendar accounts are app-only: the person's list of versions that sync replaced) |  |
| `calendar_sync_restore_conflict` | excluded (calendar accounts are app-only: a person decides which version of an event stays) |  |
| `calendar_sync_dismiss_conflict` | excluded (calendar accounts are app-only: a person decides which version of an event stays) |  |
| `calendar_sync_log` | excluded (calendar accounts are app-only: the sync log is shown in Settings) |  |
| `calendar_sync_event_infos` | excluded (calendar accounts are app-only; the planner refuses a change to a read-only synced event with its reason) | which events sync, and why one is read-only |
| `calendar_sync_create_event` | excluded (calendar accounts are app-only: agents add events with `create_planner_event`, which stay in Mosaic) | a new event in a synced calendar |
| `calendar_sync_move_event` | excluded (calendar accounts are app-only: putting an event into a synced calendar uploads it to the account) |  |
| `calendar_overlay_range` | `get_calendar_overlay` | |
| `agents` | `list_agents` | |
| `mirror_agents` | excluded (rewrites the `.claude/skills` agents are loaded with; the app runs it) | |
| `chat_check` | excluded (in-app chat is itself an AI client) | |
| `chat_send` | excluded (in-app chat is itself an AI client) | |
| `chat_stop` | excluded (in-app chat is itself an AI client) | |
| `tessera_status` | `get_tessera_status` | core: `tessera::stored_status`, `scheduler_active` |
| `tessera_run` | `run_agent` | core: `tessera::request_run`; queued, counts as a chained run |
| `tessera_run_on` | excluded (the person's choice of item: an agent can work on the item directly, and `run_agent` starts workflows) | |
| `tessera_cancel_waiting` | excluded (a person's waiting runs are theirs to cancel) | |
| `tessera_stop` | excluded (a person stops runs; an agent can't end another run) | |
| `tessera_dismiss_notice` | excluded (the notice is for the person; `get_tessera_status` shows it) | |
| `tessera_transcript` | `get_tessera_status` | its runs include their transcripts |
| `tessera_test_event` | excluded (starts a run outside the queue, pauses and chain limit; agents create the matching note or use `run_agent`) | see M7b |
| `tessera_pause_all` | `pause_agents`, `resume_agents` | core: `tessera::pause_all` |
| `tessera_pause_agent` | `pause_agent`, `resume_agent` | core: `tessera::pause_agent` |
| `tessera_set_max_chain_depth` | excluded (hard: the agent chain limit is a permission) | |
| `tessera_set_max_run_minutes` | excluded (hard: the workflow time limit bounds what a run can do) | |
| `tessera_pending_approvals` | excluded (the person's consent screen for workflows that run on their own) | |
| `tessera_approve` | excluded (hard: an agent would allow its own workflows to run unattended) | core: `workflow_approval::approve` refuses non-app sources |
| `proposals` | `list_proposals` | an agent sees its own proposals |
| `proposal_content` | excluded (the person's review diff) | |
| `proposal_base` | excluded (the person's review diff) | |
| `accept_proposal` | excluded (hard: an agent would approve its own work) | |
| `reject_proposal` | excluded (hard: an agent would judge proposals) | |
| `create_vault` | excluded (vault scope: the server is bound to one vault) | |
| `recent_vaults` | excluded (vault scope: the server is bound to one vault) | |
| `forget_vault` | excluded (vault scope: the server is bound to one vault) | |
| `get_bookmarks` | `list_bookmarks` | |
| `set_bookmarks` | `add_bookmark`, `remove_bookmark` | no reorder tool yet |
| `toggle_bookmarks` | `add_bookmark`, `remove_bookmark` | |
| `report_open_notes` | `get_open_notes` | the main window reports the files in its tabs, and the app adds the notes in windows of their own (`in_own_window`); an agent reads the report, without the notes in folders hidden from it, and only while the app is running |
| `copy_path` | `copy_file` | |
| `current_vault` | excluded (vault scope: the server is bound to one vault) | |
| `last_vault` | excluded (vault scope: the server is bound to one vault) | |
| `list_dir` | `list_files` | |
| `read_file` | `read_file` | |
| `read_hidden_file` | excluded (hard: hidden files such as `.claude/` are shown to the person only, view-only, when they turn on Show hidden files and folders; agents never see hidden paths) | |
| `create_file` | `create_file` | |
| `template_config` | `get_template_config` | |
| `vault_preferences` | `get_vault_preferences` | |
| `set_vault_preferences` | `set_vault_preferences` | |
| `set_template_config` | `set_template_config` | |
| `list_templates` | `list_templates` | |
| `render_template` | `render_template` | |
| `create_note` | `create_note` | |
| `template_starters` | `list_template_starters` | |
| `write_file` | `edit_file`, `patch_file`, `append_to_file` | |
| `append_file` | `append_to_file` | quick capture's daily note and inbox |
| `make_dir` | `create_folder` | |
| `rename_path` | `rename`, `move_files` | |
| `delete_path` | `delete_file` | returns the operation that undoes it (`undo_operation`) |
| `delete_paths` | `delete_file` | one path per call: an agent's deletions are one operation each |
| `file_history` | `file_history` | |
| `unlinked_mentions` | `list_unlinked_mentions` | |
| `similar_notes` | `similar_notes` | |
| `print_window` | excluded (window: printing) | |
| `link_mention` | `link_mention` | |
| `get_agent_rules` | `get_agent_rules` | read only; rules in hidden folders are only counted |
| `set_agent_rules` | excluded (hard: an agent would change its own permissions) | |
| `version_content` | `read_version` | |
| `restore_version` | `restore_version` | |
| `ai_activity` | `list_ai_activity` | |
| `undo_change` | `undo_change` | through review, like any vault write |
| `undo_operation` | `undo_operation` | each note through review, like any vault write |
| `absolute_path` | excluded (host paths; MCP uses vault-relative paths) | |
| `asset_path` | excluded (UI asset URLs) | |
| `open_in_default_app` | excluded (opens an app on the person's desktop) | |
| `reveal_in_finder` | excluded (opens Finder on the person's desktop) | |
| `drag_out_attach` | excluded (window: native drag of tree items out to Finder) | |
| `drag_out_detach` | excluded (window: native drag of tree items out to Finder) | |
| `drag_out_end` | excluded (window: native drag of tree items out to Finder) | |
| `unfinished_renames` | `list_unfinished_renames` | |
| `fix_links` | `fix_links` | each note through the normal write path for agents |
| `html_preview_document` | excluded (UI rendering; agents use `render`) | |
| `search` | `search` | |
| `backlinks` | `get_backlinks` | |
| `link_graph` | excluded (UI drawing data: the whole vault's link graph for the graph view; agents use `get_backlinks` and `outline` per note) | |
| `tags` | `list_tags` | |
| `preview_tag_rename` | `rename_tag` | with `dry_run`; without the hashes: an agent's rename reads each note afresh |
| `rename_tag` | `rename_tag` | each note through the normal write path; long lists of notes are cut to 100 and counted |
| `preview_replace` | `replace_in_files` | with `dry_run`; the app pages through the vault and keeps each file's hash, an agent's dry run lists the first 50 files with 5 lines each and counts the rest |
| `replace_in_files` | `replace_in_files` | one call for the whole vault (the app sends the previewed files in batches); each file through the normal write path; long lists are cut to 100 and counted |
| `aliases` | `list_aliases` | |
| `outline` | `outline` | |
| `cli_info` | excluded (CLI installer) | |
| `install_cli` | excluded (CLI installer; writes outside the vault) | |
| `ai_setup_status` | excluded (AI client setup: reads Claude's own config files) | |
| `write_claude_desktop_config` | excluded (AI client setup; writes outside the vault) | |
| `remove_claude_desktop_entry` | excluded (AI client setup; writes outside the vault) | |
| `test_mcp_connection` | excluded (AI client setup: starts this MCP server to check it) | |
| `skill_status` | excluded (AI client setup: reads Claude Code's skills folder; CLI `mosaic skill status`) | |
| `install_skill` | excluded (AI client setup; writes outside the vault; CLI `mosaic skill install`) | |
| `remove_skill` | excluded (AI client setup; writes outside the vault; CLI `mosaic skill remove`) | |
| `update_status` | excluded (app updates) | |
| `check_updates` | excluded (app updates) | |
| `start_update` | excluded (app updates) | |
| `cancel_update` | excluded (app updates) | |
| `finish_update` | excluded (app updates) | |
| `dismiss_install_error` | excluded (app updates) | |
| `sync_menu` | excluded (window: native menu bar state) | |
| `hold_quit` | excluded (window: quit and close confirmation) | |
| `finish_quit` | excluded (window: quit and close confirmation) | |
| `set_capture_shortcut` | excluded (window: the app's global shortcut) | |
| `show_capture` | excluded (window: quick capture window) | |
| `hide_capture` | excluded (window: quick capture window) | |
| `open_note_window` | excluded (window: a note in a window of its own) | |
| `note_window_path` | excluded (window: a note in a window of its own; also says whether the app is moving its file right now) | |
| `show_note` | excluded (window: a note in a window of its own) | |
| `run_in_main_window` | excluded (window: a note in a window of its own) | |
| `close_note_window` | excluded (window: a note in a window of its own) | |
| `close_note_windows` | excluded (window: a note in a window of its own) | |
| `raise_window` | excluded (window: a note in a window of its own) | |
| `spellcheck_languages` | excluded (app plumbing: the Mac's spell checker languages, a personal app preference) | |
| `set_spellcheck_language` | excluded (app plumbing: the Mac's spell checker language, a personal app preference) | |
| `set_interface_language` | excluded (app plumbing: tells the app's windows to reload into the interface language, a personal app preference) | |
| `set_menu_texts` | excluded (app plumbing: the macOS menu bar's texts in the interface language) | |
| `import_file` | `import_file` | raw route in the app |
| `smoke_context` | excluded (native-smoke test harness) | |
| `smoke_external` | excluded (native-smoke test harness) | |
| `smoke_report` | excluded (native-smoke test harness) | |
<!-- inventory:end -->

MCP tools with no Tauri command of their own (the guard test checks that every tool is named in this
file):

<!-- mcp-only:start -->
- `vault_guide`: the agent guide (`docs/AGENTS.md`), by topic.
- `read_files`: several files in one call; the app reads them one at a time with `read_file`.
- `planner_task_history`: one task's activity; the app reads it through `planner_activity`.
- `withdraw_proposal`: an agent takes back its own proposal.
- `render`: a PNG of a canvas or SVG, so an agent can check what it drew.
- `open_in_app`: asks the running app to show a note in a tab, or to bring the window the note has
  to the front. The app opens its own tabs without a command; it takes these requests in its poll,
  from a file in the vault's state folder.
<!-- mcp-only:end -->

## Command line

The `mosaic` subcommands are a third surface over the same core. Every MCP tool can be run from a
terminal: the common ones have a command of their own, and `mosaic call <tool> [JSON arguments]`
runs any tool (`mosaic tools` lists them, `mosaic tools <name>` describes one). `call` and the
commands for the Board, the to-do list, the calendar, the index and unfinished moves run the MCP
server's own tool in the same process, so each operation has one implementation; their changes are
recorded as the command line's. A unit test (`every_mcp_tool_has_a_command_or_a_reason` in
`crates/mosaic-cli/src/main.rs`) fails when a tool is missing from the table below, when a row names
a tool or a command that doesn't exist, or when a `mosaic call` row gives no reason.

Commands that take an id (`board show`, `todo done`, …) accept the start of it. A start that fits
several ids is refused as `invalid` (exit 1) and names them; one that fits none is `not_found`
(exit 2).

Exit codes: 0 when the command did what was asked, 1 for an error, 2 for not found, 3 for a
conflict (the file changed since it was read). `mosaic replace`, `mosaic tags rename`,
`mosaic tags undo` and `mosaic undo --operation` also exit with 3 when they left any file as it
was: they print what they changed and each skipped file with the reason first (with `--json`, the
result on stdout and `{"code":"conflict",…}` on stderr), so a script that reads only the exit code
doesn't take a partial run for a whole one. A dry run only reports and exits with 0.

<!-- cli:start -->
| MCP tool | Command line |
| --- | --- |
| `add_bookmark` | `mosaic bookmarks add` |
| `add_calendar_subscription` | `mosaic call` (calendar subscriptions are set up in the app) |
| `add_planner_task_dependency` | `mosaic call` (task details are edited on the Board) |
| `add_planner_todo` | `mosaic todo add` |
| `append_to_file` | `mosaic append` |
| `archive_planner_epic` | `mosaic call` (epics are edited on the Board) |
| `archive_planner_event` | `mosaic call` (events are edited on the Calendar) |
| `archive_planner_task` | `mosaic call` (task details are edited on the Board) |
| `cancel_planner_event_occurrence` | `mosaic call` (events are edited on the Calendar) |
| `cancel_planner_work_session` | `mosaic call` (work sessions are scheduled on the Calendar) |
| `carry_over` | `mosaic carry-over` |
| `clear_planner_task_reminder` | `mosaic call` (reminders are set in the app) |
| `clear_planner_todo_reminder` | `mosaic call` (reminders are set in the app) |
| `complete_planner_task` | `mosaic board done` |
| `complete_planner_todo` | `mosaic todo done` |
| `copy_file` | `mosaic copy` |
| `create_file` | `mosaic create` |
| `create_folder` | `mosaic mkdir` |
| `create_note` | `mosaic note create` |
| `create_planner_epic` | `mosaic call` (epics are edited on the Board) |
| `create_planner_event` | `mosaic calendar add` |
| `create_planner_task` | `mosaic board add` |
| `create_planner_work_session` | `mosaic call` (work sessions are scheduled on the Calendar) |
| `delete_file` | `mosaic delete` |
| `edit_file` | `mosaic write` |
| `export_ical` | `mosaic calendar export` |
| `export_planner` | `mosaic call` (a report an agent reads; `--json` output for scripts) |
| `file_history` | `mosaic history` |
| `fix_links` | `mosaic links fix` |
| `get_agent_rules` | `mosaic call` (settings, changed in the app) |
| `get_backlinks` | `mosaic backlinks` |
| `get_calendar_overlay` | `mosaic call` (calendar subscriptions are set up in the app) |
| `get_daily_note` | `mosaic call` (the app opens daily notes) |
| `get_index_health` | `mosaic index` |
| `get_open_notes` | `mosaic open` |
| `get_planner_calendar` | `mosaic calendar` |
| `get_planner_summary` | `mosaic call` (a report an agent reads; `--json` output for scripts) |
| `get_planner_task` | `mosaic board show` |
| `get_template_config` | `mosaic call` (settings, changed in the app) |
| `get_tessera_status` | `mosaic call` (workflows are run and paused from the app) |
| `get_vault_preferences` | `mosaic preferences` |
| `import_file` | `mosaic call` (takes the file as base64, which a terminal has no use for) |
| `import_ical` | `mosaic call` (takes the .ics text and a choice of events) |
| `link_mention` | `mosaic call` (linking mentions is done while reading, in the app) |
| `list_agents` | `mosaic agents` |
| `list_ai_activity` | `mosaic activity` |
| `list_aliases` | `mosaic call` (linking mentions is done while reading, in the app) |
| `list_bookmarks` | `mosaic bookmarks` |
| `list_calendar_subscriptions` | `mosaic call` (calendar subscriptions are set up in the app) |
| `list_files` | `mosaic list` |
| `list_planner_activity` | `mosaic call` (a report an agent reads; `--json` output for scripts) |
| `list_planner_epics` | `mosaic board epics` |
| `list_planner_events` | `mosaic call` (events are edited on the Calendar) |
| `list_planner_tasks` | `mosaic board` |
| `list_planner_todos` | `mosaic todo` |
| `list_planner_work_sessions` | `mosaic call` (work sessions are scheduled on the Calendar) |
| `list_proposals` | `mosaic proposals` |
| `list_tags` | `mosaic tags` |
| `list_template_starters` | `mosaic call` (settings, changed in the app) |
| `list_templates` | `mosaic templates` |
| `list_unfinished_renames` | `mosaic links unfinished` |
| `list_unlinked_mentions` | `mosaic call` (linking mentions is done while reading, in the app) |
| `move_files` | `mosaic move` |
| `move_planner_task` | `mosaic board move` |
| `move_planner_todo` | `mosaic call` (to-dos are edited and reordered in the app) |
| `open_in_app` | `mosaic open` |
| `outline` | `mosaic outline` |
| `patch_file` | `mosaic patch` |
| `pause_agent` | `mosaic call` (workflows are run and paused from the app) |
| `pause_agents` | `mosaic call` (workflows are run and paused from the app) |
| `planner_task_history` | `mosaic call` (a report an agent reads; `--json` output for scripts) |
| `preview_ical_import` | `mosaic call` (takes the .ics text and a choice of events) |
| `query` | `mosaic query` |
| `read_file` | `mosaic read` |
| `read_files` | `mosaic call` (a shell reads several files with `mosaic read` once per file) |
| `read_version` | `mosaic call` (an old version is put back with `mosaic restore`; reading one is rare) |
| `rebuild_index` | `mosaic index rebuild` |
| `refresh_calendar_subscriptions` | `mosaic call` (calendar subscriptions are set up in the app) |
| `remove_bookmark` | `mosaic bookmarks remove` |
| `remove_calendar_subscription` | `mosaic call` (calendar subscriptions are set up in the app) |
| `remove_planner_task_dependency` | `mosaic call` (task details are edited on the Board) |
| `remove_planner_todo` | `mosaic todo remove` |
| `rename` | `mosaic rename` |
| `rename_tag` | `mosaic tags rename` |
| `render` | `mosaic render` |
| `render_template` | `mosaic template render` |
| `reopen_planner_task` | `mosaic board reopen` |
| `reopen_planner_todo` | `mosaic todo reopen` |
| `replace_in_files` | `mosaic replace` |
| `replace_planner_event_occurrence` | `mosaic call` (events are edited on the Calendar) |
| `restore_planner_epic` | `mosaic call` (epics are edited on the Board) |
| `restore_planner_event` | `mosaic call` (events are edited on the Calendar) |
| `restore_planner_task` | `mosaic call` (task details are edited on the Board) |
| `restore_version` | `mosaic restore` |
| `resume_agent` | `mosaic call` (workflows are run and paused from the app) |
| `resume_agents` | `mosaic call` (workflows are run and paused from the app) |
| `run_agent` | `mosaic call` (workflows are run and paused from the app) |
| `search` | `mosaic search` |
| `set_planner_column_limit` | `mosaic board limit` |
| `set_planner_task_reminder` | `mosaic call` (reminders are set in the app) |
| `set_planner_todo_reminder` | `mosaic call` (reminders are set in the app) |
| `set_task` | `mosaic call` (needs the path, line and text of a `mosaic query` row) |
| `set_task_workflow` | `mosaic call` (needs the path, line and text of a `mosaic query` row) |
| `set_template_config` | `mosaic call` (settings, changed in the app) |
| `set_vault_preferences` | `mosaic call` (settings, changed in the app) |
| `similar_notes` | `mosaic similar` |
| `tasks_by_day` | `mosaic days` |
| `trash_planner_epic` | `mosaic call` (epics are edited on the Board) |
| `trash_planner_event` | `mosaic call` (events are edited on the Calendar) |
| `trash_planner_task` | `mosaic call` (task details are edited on the Board) |
| `undo_change` | `mosaic undo` |
| `undo_operation` | `mosaic undo` with `--operation` (also `mosaic tags undo`) |
| `update_calendar_subscription` | `mosaic call` (calendar subscriptions are set up in the app) |
| `update_planner_epic` | `mosaic call` (epics are edited on the Board) |
| `update_planner_event` | `mosaic call` (events are edited on the Calendar) |
| `update_planner_task` | `mosaic call` (task details are edited on the Board) |
| `update_planner_todo` | `mosaic call` (to-dos are edited and reordered in the app) |
| `update_planner_work_session` | `mosaic call` (work sessions are scheduled on the Calendar) |
| `vault_guide` | `mosaic guide` |
| `withdraw_proposal` | `mosaic withdraw` |
<!-- cli:end -->

`mosaic backup create` and `mosaic backup restore` have no MCP tool, so they are not in the table:
they are **terminal only**. A recovery bundle is written outside the vault, restoring one makes a new
vault, and an encrypted bundle needs its passphrase, which is typed on the terminal (not shown) or
read from `--passphrase-file` or `--passphrase-stdin` (a pipe, never a terminal). It is never an
argument, an environment variable or a `mosaic call` argument, and `mosaic backup` refuses to run
for a restricted workflow (`--may-change`). See [RECOVERY.md](RECOVERY.md).

Known differences between the surfaces: the app toggles bookmarks through the core like the CLI and
MCP, but still saves the whole list to reorder it or follow a rename; the 20 MB import limit belongs
to the MCP tool only, because it bounds one JSON-RPC message (the app imports larger attachments as
raw bytes). "No vault open" is `no_vault` on every surface.

## Open questions

- **Themes.** Color themes, custom CSS and other app-wide appearance settings live only in the UI's
  `localStorage` (`mosaic:settings`). No Tauri command or core code sees them, so MCP cannot reach
  them. Covering them means moving them into app settings first. Undecided whether that is worth it.
- **Bookmark order.** `set_bookmarks` can reorder; MCP can only add and remove.
