# Calendar sync

Two-way sync between Mosaic's calendar and calendar accounts. This document describes what is
built in `crates/mosaic-core` (the engine, the provider interface, the CalDAV provider, signing
in with OAuth, the Google and Outlook account types and the storage) and the rules it follows, and what
the app builds on it: its commands, when it runs passes, and Settings › Calendar accounts (see
[The app](#the-app)). The owner's guide is [Connect a calendar](CONNECT_A_CALENDAR.md).

**Nothing here has run against a real server.** Every test talks to a CalDAV server and a
sign-in service that run inside the test process. Before trusting it with a calendar that
matters, follow [First run against a real account](#first-run-against-a-real-account). For
Google, read [Google: what is assumed and not verified](#google-what-is-assumed-and-not-verified)
first; for Outlook, [Outlook: what is assumed and not verified](#outlook-what-is-assumed-and-not-verified).

| Part | Where |
| --- | --- |
| Model shared by all providers | `calendar_sync/model.rs` |
| Provider interface | `calendar_sync/provider.rs` |
| One sync pass | `calendar_sync/engine.rs` |
| CalDAV: discovery, requests, XML, how a server's refusals are read | `calendar_sync/caldav/` |
| Network rules, exact origins | `calendar_sync/net.rs` |
| OAuth: the sign-in, the loopback listener, tokens, the bearer | `calendar_sync/oauth/` |
| Google: its addresses, its dialect, connect, sign in again, remove | `calendar_sync/google.rs` |
| Outlook: Graph's JSON, time zones, requests, cursor, reading, writing, connect, sign in again, remove | `calendar_sync/microsoft/` |
| iCalendar items: reading, and rewriting without loss | `calendar_sync/ics.rs` |
| Time zone definitions for items Mosaic writes | `calendar_sync/vtimezone.rs` |
| Tables, reconciliation, the outbound queue | `planner/sync_store.rs`, `planner/sync_apply.rs` |
| The in-process CalDAV server and sign-in service for tests | `calendar_sync/testing.rs` (tests, and the `test-support` feature) |
| The in-process Microsoft sign-in service and Graph for tests | `calendar_sync/fake_graph.rs` (likewise) |
| Tests | `calendar_sync/tests/` |
| The app: commands, the Keychain, the browser, threads | `src-tauri/src/calendar_sync.rs` |
| The app: when a pass runs | `src-tauri/src/calendar_sync/scheduler.rs` |
| The app: every rule and refusal of a command, testable without a window | `src-tauri/src/calendar_sync/service.rs` |
| The app: what the webview is told (no secret, no address of a server) | `src-tauri/src/calendar_sync/views.rs` |
| Settings › Calendar accounts | `ui/src/views/calendarAccounts/` |
| The Calendar's part: calendar picker, read-only events, what waits for the person | `ui/src/views/planner/useCalendarSync.ts`, `EventEditor.tsx`, `CalendarView.tsx` |
| The browser mock of all of it | `ui/src/ipc/mock/calendarSync.ts`, `ui/src/ipc/mock/commands/calendarSync.ts` |

## Model

- An **account** is one sign-in at one calendar service (`SyncAccount`: provider name, display
  name, provider settings as JSON, status). Its secret is in the Keychain, never in the account.
- An account has **calendars** (`SyncCalendar`). Each starts **switched off**: connecting an
  account imports nothing. A calendar can be read-only because the server says so
  (`server_read_only`) or because the person chose so (`user_read_only`).
- A synced event is an ordinary planner event plus a **link** (`sync_links`): the calendar it
  belongs to, its identity on the server (UID), where the server keeps it (`remote_id`), the
  version last seen (`version`: the ETag), the item exactly as the server sent it (`payload`),
  and what Mosaic had when both sides last agreed (`base_json`).
- An event without a link is local, as before ("Mosaic" calendar). `sync_event_infos()` lists
  the events that are not.
- One remote item is one event series: the event and, for a repeating one, its edited and
  skipped occurrences. Mosaic stores it the way it stores its own series (event, override rows,
  exclusions).

Only these fields travel both ways: title, description, place, meeting link, all-day, start,
end, time zone, repeat rule, skipped and edited occurrences. Epic and colour are Mosaic's own
and stay local. Participants are read from an event's attendees when it has any (such an event
is read-only) and are never sent: people noted on an event in Mosaic do not become attendees.

## One pass

`SyncEngine::sync_account(account_id, SyncMode::Apply)` does, for one account:

1. Ask the provider for the account's calendars and store the list (new ones switched off, ones
   no longer listed marked `missing`; their events stay).
2. For every calendar that is switched on, **pull**: ask what changed since the stored cursor,
   check the deletion guard, reconcile each changed and each removed item with the planner, then
   store the new cursor. A provider may answer in parts (`ChangeSet::Partial`); the engine
   stores each part and asks again, and concludes nothing about deletions before the last one.
3. For the same calendar, **push** the queue: for each queued event decide create, update or
   delete, send it conditionally, record it, read the item back. **The first pass of a calendar
   skips this step** (see [Pull-only by default](#pull-only-by-default)).
4. Record the result on the account and the calendar.

`SyncMode::Plan` (or `engine.plan(..)`) is a dry run: it reads from the server, writes nothing
anywhere (not the server, not the planner, not the log; a test compares every row of the
database before and after) and returns the same report, deletions and the deletion guard's
question included, also for a calendar that arrives in parts. Use it to show what a held-back
deletion would do. `engine.preview(account_id, &[calendar_id, ..])` is the same dry run with
the named calendars looked at as if they were switched on: the first-connection preview, before
the person switches anything on.

The report (`SyncReport`) lists per calendar what happened (`SyncChange`: action, title, event,
time, conflict kind), any deletions waiting for confirmation, and an error if that calendar
failed. `outcome` is one of:

| Outcome | Meaning |
| --- | --- |
| `completed` | The pass ran. Individual calendars or events may still have failed; see the report. |
| `disabled` | The account is switched off. |
| `needs_credentials` | The server refused the sign-in, or the account's secret is not in the Keychain (see [Secrets](#secrets)). Nothing is sent until `update_password` (CalDAV) or `reauthorize` (Google) succeeds. The queue is kept. |
| `vault_copy` | This vault is a copy of the one the account was connected in. See [Copies of a vault](#copies-of-a-vault). |
| `waiting` | An earlier pass failed or the server asked to wait. Nothing is sent before `until`, except by a pass a person asked for when the wait is Mosaic's own (below; a minute after a "busy" without a time). |
| `failed` | The pass stopped early (server busy or unreachable). Everything queued is still queued; `retry_at` says when the next pass will run. |

Waiting after failures: 1 minute, doubling per failure in a row, at most 6 hours. A `Retry-After`
from the server (seconds or a date) is honoured when it is longer, up to 24 hours. One event
whose send the server refuses is tried again after 15 minutes without stopping the others.

**Who asks matters for that wait.** `SyncEngine::sync_account_for(account, mode, AskedBy)` is
`sync_account` with the reason for the pass. `AskedBy::Schedule` (what `sync_account`, `plan`
and `preview` are) waits as above. `AskedBy::Person`, which the app passes for "Sync now" and
"Try now", does not wait for the time Mosaic set **itself**: someone who has just enabled an
API or fixed their network is not made to wait up to six hours. It never skips a wait the
**server** asked for: a failure that came with a `Retry-After` is recorded with the error
"the calendar server is busy and asked Mosaic to wait" (`SERVER_ASKED_TO_WAIT`) instead of "the
calendar server is busy", and `server_asked_to_wait(&account)` says the stored wait is of that
kind. The whole stored wait counts as the server's then, also where Mosaic's own wait after
that many failures was the longer of the two, because which part was whose is not stored.
When the server said it is busy **without** saying how long (a 429 or 503 without
`Retry-After`, Google's 403 `rateLimitExceeded` and its kin), a person's pass waits
`PERSON_AFTER_BUSY` (one minute) after that failure, and no longer: clicking "Sync now" again and
again sends at most one request a minute to a server that is rate-limiting, and Mosaic's own
longer wait after several such failures is still skipped. The failure time is not stored; it is
`backoff_until` minus Mosaic's own wait for that many failures, which is exactly what such a
failure stored. `person_may_pass_at(&account)` gives the time a person's pass may run (`None`:
at once). Any other failure (unreachable, a setup problem, a refusal) does not hold a person's
pass back at all. A person's pass that fails is counted like any other, so the next wait is
longer.

### A change the service can't take

A change refused with `ProviderError::Unsendable` stays in `sync_outbox` with a marker:
`next_attempt_at` is `UNSENDABLE_SENTINEL` (`9999-12-31T00:00:00Z`) and `last_error` holds
`unsendable:<fingerprint>:<local fingerprint>:<sentence>`. Both fingerprints are short hashes,
never text of the event: the first covers everything the refused attempt depended on (the
event's planned state, its calendar, the link's state, remote id and version, and the read-only
switches of the link and the calendar), the second only the event's own planned state. The
marker is written with its log line in one transaction (`PlannerService::sync_push_unsendable`),
so it survives the 5000-line cap of the log and a restart.

A marked entry is woken (its `next_attempt_at` cleared, its `last_error` kept) when anything the
first fingerprint covers is no longer what it was: at the start of every push
(`sync_wake_unsendable`), after a complete listing of its calendar (`sync_wake_unsendable_in`),
when the server removes the item of a new event, and when a local event is moved into a
calendar. Until then, `sync_outbound_accounts` and `EventSyncInfo` already count such a change
as queued again (they compare the fingerprint and write nothing), so an edit wakes the app's
scheduler as any other does. That catches an edit in
the editor, through MCP or the CLI, one written straight into the database, a change pulled from
the server, a calendar switched to read-only and back, and a new version on the server. A woken
change is tried once more; if it is refused again the log gets a new line only when the event
itself or the sentence changed, so a calendar that moves does not fill the log with the same
refusal. `EventSyncInfo::unsendable` carries the sentence (and `pending` is false while it is
set); the app counts such events per account.

The engine does not schedule anything. The app decides when to run a pass, and must run **at
most one pass per account at a time**. `PlannerService::sync_has_outbound_work()` says whether
a pass would have something to send now.

A pass keeps nothing in memory that it needs later: each step is in the database before the
next one starts, every write to the server is conditional, and after every write the item is
read back. A pass that stops anywhere (crash, lost connection, quitting) is run again. Tests
stop a pass at every step boundary (`SyncStep`, `with_interrupt`) and cut the connection at
every request, then check that running it again ends in the same state as an undisturbed pass.

## Rules

### What counts as a change

- **Changed in Mosaic**: the event is in the outbound queue *and* differs from `base_json` in a
  field that travels. Archiving is not a change (see below); neither is a colour or an epic.
- **Changed on the server**: the item's version differs from the stored one.

### Conflicts

| In Mosaic | On the server | Result |
| --- | --- | --- |
| unchanged | changed | The server's version is shown (`pull_update`). |
| changed | unchanged | Mosaic's version is sent (`push_update`). |
| changed | changed, and it reads differently | **The server's version becomes current.** Mosaic's version is kept as a conflict record (`both_changed`). Nothing is sent. |
| changed | changed only in something Mosaic doesn't show (an alarm, an attendee's answer) | Mosaic's edit stands and is sent on top of the new server version. No conflict. |
| changed to the same thing | changed to the same thing | Nothing to do. |
| changed | deleted | **The event is kept and created on the server again** (`kept_for_recreate`). |
| in Trash | changed | **The event comes back** from Trash with the server's version; a conflict record (`local_deleted_remote_changed`) notes it. |
| in Trash | unchanged | Deleted on the server (`push_delete`). |
| unchanged | deleted | Moved to Mosaic's Trash (`pull_delete`). It can be restored from there, which creates it on the server again. |
| in Trash | deleted | Nothing. |
| changed although read-only | anything | Put back to the server's version; the change is kept as a conflict record (`read_only_local_change`). Nothing is sent. This only happens when an older Mosaic edited the event. |

A conflict record (`sync_conflicts()`) holds the whole series as Mosaic had it. The person can
`sync_restore_conflict(id)` (Mosaic's version comes back as a new edit and is sent at the next
pass) or `sync_dismiss_conflict(id)`. The decision is also in the sync log and in the event's
own activity.

A conditional write that the server refuses (HTTP 412) is never repeated as it is: the item is
fetched and the table above decides. The same happens when a create finds the identity already
on the server.

After a write, the item is read back. If what the server stored reads differently from what
Mosaic sent, the server's version is shown and the sent version is kept as a conflict record
(`server_changed_pushed_event`). If the server stored exactly what was sent and the event was
changed again (or put in Trash) in Mosaic while the write was on its way, the newer state in
Mosaic stands and goes out with the next pass; that is not a conflict.

Two refusals are settled for good instead of being tried at every pass:

- **A conditional write refused although the item is unchanged.** The server answers 412 and
  the item still has exactly the version Mosaic named (a server that lists only weak ETags
  does this, since no `If-Match` ever matches one). The event becomes read-only
  (`conditional_writes_refused`), the change is put back and kept as a conflict record
  (`read_only_local_change`), and the log says so. The event is writable again once it has
  another version on the server.
- **A create refused because the calendar already has the event as another entry.** This
  happens when an event exported from Mosaic was imported into the calendar with another
  program (it arrives as a second event with the identity `mosaic-<event id>@local`) and the
  original is then moved into that calendar. The original leaves the calendar again and stays
  in Mosaic as a local event; the log has a `push_create` `failed` entry. Nothing is lost and
  nothing is asked twice.

### Deleting

- "Delete" in Mosaic means **Trash**. Archiving an event hides it in Mosaic only and sends
  nothing.
- A deletion is only passed on when the other side is unchanged since the last sync.
- An event removed from the server goes to Mosaic's Trash, never away.
- A cancelled event (`STATUS:CANCELLED`) is treated like one the server deleted, and so is an
  event that is no longer in an item that still exists.
- An event whose row is **deleted outright** from the planner database is treated as deleted
  in Mosaic. No Mosaic does that (events only ever go to Trash, and neither this version nor
  1.2.0 empties it), but nothing in the database prevents another program from doing it, so a
  trigger queues the deletion whoever makes it. The next pass deletes the item on the server
  if it is unchanged there (counted by the deletion guard like any other), and brings the
  event back as a new event if it changed there or is read-only (`pull_restore` in the log).
  Seeing the unchanged item again never brings it back.
- An item that can no longer be read (not a calendar any more, or grown past the size limit) is
  **not** a deletion: its events stay as they were, read-only (`unreadable`), until the server
  has a version that reads. A change waiting to be sent for such an event is put back and kept
  as a conflict record (`read_only_local_change`); nothing is written over the item.

### Deletion guard

A pass holds deletions back, **deleting nothing**, when one calendar would lose

- more than **10** events *and* more than **20 %** of its events, or
- **every** event, when it has at least 3

(`GUARD_MIN_DELETIONS`, `GUARD_MAX_PERCENT`, `GUARD_EVERYTHING_FROM` in `engine.rs`,
`deletion_guard_trips`). This holds in both directions, per calendar and per pass:

- **Pull** (deletions arriving from the server): the count is the events Mosaic would move to
  its Trash: events whose item is gone, cancelled events and events taken out of an item that
  still exists. An event that was changed in Mosaic meanwhile and may be changed is not
  counted, since it is kept and sent back rather than deleted. The calendar's size is the
  events of that calendar Mosaic shows (synced and not in its Trash). When a provider answers
  in parts, what earlier parts of the same pass already moved to the Trash counts with what
  the current part would, on both sides of the comparison.
- **Push** (deletions made in Mosaic being sent): the count is the deletions queued for that
  calendar when the pass starts, whoever made them: the person, an AI app through the MCP
  server, or the `mosaic` command (moving a synced event to the Trash, or its row deleted
  outright). The calendar's size is the events Mosaic knows the server has (`sync_remote_count`,
  the ones about to be deleted included).

**What goes without a question.** Both conditions of the first rule must hold, so up to 10
deletions, or up to a fifth of a larger calendar, are made without asking: in a calendar of 500
events, up to 100 at one pass (101 are held), and at the next pass up to a fifth of the 400 that
are left (80), and so on; in one of 2,000, up to 400. A calendar of fewer than 3 events can lose
all of them unasked, and one of 3 to 11 events can lose all but one. Each pass is counted on
its own, so deletions spread over several passes are never added up.

- Pull: nothing of that calendar's pull is applied, its cursor does not move, and nothing is
  pushed for it either. The report and the calendar carry `needs_confirmation`
  (`SyncGuardTrip`: direction, how many of how many, up to 20 titles).
- Push: the deletions stay queued; creates and updates still go out.
- `sync_confirm_deletions(calendar_id, seen_at, seen_deletions)` approves what was shown, for
  the next pass only, for at most the number shown and only for the events shown: the held
  report stores the Mosaic ids of the events it would delete (`StoredTrip::events` in
  `guard_json`, all of them, not only the 20 titles), the approval copies them, and the next
  pass makes its deletions only if every event it would delete is one of them. More deletions,
  or other events (twelve come back and twelve others vanish before the pass), ask again. A
  deletion the pass can't name by an event id counts against the number only. The ids are an
  extra JSON field, so an older Mosaic opening the vault reads the report as before and treats
  the approval as it did, by count and direction; an approval an older Mosaic wrote has no ids
  and is honoured the same way, by count and direction only.
  The confirmation names the report it answers by its time (`SyncGuardTrip::at`) and its
  count. Every pass that holds deletions back writes a new report, with a new time, also when
  the numbers are the same; a confirmation of an earlier report is refused with `conflict`
  ("the deletions waiting for this calendar changed since they were shown…") and allows
  nothing. So what a person confirms is what they read, never what a pass found meanwhile.

Separately, an answer from the server is only read as "these events are gone" when it is
complete and well-formed. A cut-off answer, invalid XML, a listing that doesn't contain the
calendar itself or marks it with an error status (a server that lists only part of a large
calendar puts 507 there), a missing sync position, or an error status makes the pass fail for
that calendar and changes nothing. A calendar that really answers "no events" where there were many
trips the guard.

### Read-only events

An event Mosaic can't safely write is read-only: the planner refuses to change it and says why
(`EventSyncInfo::read_only`, `ReadOnlyReason`). Nothing about it is ever sent.

| Reason | When |
| --- | --- |
| `calendar_read_only_on_server` | The server gives this account no write privilege on the calendar. |
| `calendar_read_only_in_mosaic` | The person switched the calendar to read-only. |
| `organizer_is_someone_else` | The event has an `ORGANIZER` that is not one of the account's own addresses. |
| `has_attendees` | Attendees, and no organizer. |
| `organized_with_attendees` | The account organizes it and it has attendees. **Read-only in this version too**: a change would make the server e-mail them. |
| `unsupported_recurrence_dates`, `unsupported_exclusion_rule`, `unsupported_recurrence` | `RDATE`, `EXRULE`, more than one `RRULE`, or a rule Mosaic can't read. Shown as well as Mosaic can (a rule it can't read shows the first occurrence only). |
| `this_and_future_override` | An edited occurrence with `RANGE=THISANDFUTURE`. |
| `override_without_occurrence` | An edited occurrence the series doesn't produce. |
| `unknown_timezone` | A `TZID` that can't be matched to a zone. |
| `multiple_events_in_resource` | One item holds events with different UIDs (invalid, but it exists). Each is shown; the item is never rewritten. |
| `detached_occurrence` | An edited occurrence whose series is not in the calendar (an invitation to one meeting of a series). |
| `cancelled`, `malformed`, `unreadable` | Not shown, or shown as far as it could be read. |
| `conditional_writes_refused` | The server refused a conditional write of this event although it had not changed there (see [Conflicts](#conflicts)). Until the event has another version on the server. |
| `series_times_fixed` | **A partial lock.** A series with skipped or edited occurrences on a service that would drop them if the series' times changed. Only its start, end, all-day flag, zone and repeat rule are locked (also "this and following", which changes the rule); title, notes, place, meeting link, single occurrences, archiving and Trash stay free. No shipped provider reports it yet; see below. |

So an event is writable when it has no attendees and either no organizer or the account itself
as organizer, repeats in a way Mosaic models, and is in a writable calendar.

The account's own addresses come from the server (`calendar-user-address-set`) plus the user
name when it is an e-mail address. A reason this Mosaic doesn't know (written by a newer one)
still means read-only.

**The partial lock.** `ReadOnlyReason::blocks_everything()` is false for `series_times_fixed`
only, and every place that asks "read-only?" asks it:

| Where | What it does with `series_times_fixed` |
| --- | --- |
| The planner's update (`ensure_writable_change`, after the write, comparing the stored forms) | Refuses a change to the start, end, all-day flag, zone or rule with "the times and repetition of this series can't be changed in Mosaic: …"; anything else goes through. |
| Archive, Trash, restoring from the archive or Trash | Allowed. |
| Skipping, editing or restoring one occurrence | Allowed. |
| "This and following" (`Cut::at`, `ensure_times_writable`) | Refused: it changes the rule. |
| Restoring a conflict record (`sync_restore_conflict`) | Refused when the kept version's times differ from the series' now; allowed otherwise. |
| Moving into a calendar (`sync_move_event_to_calendar`) | Refused, as for every synced event. |
| CLI and MCP planner tools | Through the planner: the same refusal, no tool changed. |
| Pull (`reconcile_series`, `reconcile_gone`) and the deletion guard's list | Count the event as writable: a pending title edit survives a new version, an edited event removed on the server is created again. |
| Planning a push (`sync_plan_push`) | A change to the times that got past the planner (an older Mosaic, a direct database write) is undone in the same transaction that read it, the person's whole version is kept as a `read_only_local_change` conflict record, and the rest is sent. |
| The app (`SyncEventView.times_only`) | Says the lock covers the times only; the editor and the grid lock those fields. |

An older Mosaic reads `series_times_fixed` as a reason it doesn't know, which is read-only
altogether: the safe side. A title or other edit of such a series still waiting to be sent is
put back at its next pass and kept as a `read_only_local_change` conflict record, to restore in
this version (see [Known limits](#known-limits)).

### Pull-only by default

- Connecting imports nothing; switching a calendar on pulls it.
- **The first pass of a calendar only pulls.** Until a pass has finished pulling a calendar
  once (`SyncCalendar::last_sync_at` is set), nothing is sent to it, whatever is queued. What
  was put into the calendar in Mosaic before that stays queued (`sync_has_outbound_work()` is
  true) and goes out with the next pass. A first pass that failed is still a first pass the
  next time.
- Only events that are **linked** are ever sent, and an event becomes linked in three ways: it
  was pulled; it was created in a synced calendar (`sync_create_event_in_calendar`); the person
  moved it there (`sync_move_event_to_calendar`). Events that were in Mosaic before are never
  uploaded on their own.
- "This and following events" on a synced series keeps the new series in the same calendar: the
  original is updated (its rule ends) and the new series is created on the server as a new item
  with the identity `mosaic-<event id>@local`.
- An event imported earlier from an `.ics` file that the account also has is **not** merged:
  the account's event is added next to it and the report names the earlier one
  (`duplicate_of`), so the app can offer to remove the import.

### Copies of a vault

The sync tables travel with `planner.sqlite3`: a backup bundle restored into a new vault, or a
vault folder duplicated in the Finder, has the same accounts, links and outbound queue, and on
the same Mac the password is still in the Keychain. Such a copy must not start sending a queue
from weeks ago on its own.

Sync data records the id of the vault it was set up in (`.mosaic/vault.json`, see
[CALENDAR_IDENTITY.md](CALENDAR_IDENTITY.md)). When the vault's id is a different one, every
pass returns `vault_copy` and sends nothing, and no account can be connected, until either

- `PlannerService::sync_adopt_vault()`: the person chooses to sync from this copy. It then
  catches up like a device that was away (stale queued edits meet newer server versions and
  become conflict records), or
- the accounts are removed there, after which new ones can be connected.

A restored vault is a copy even in the folder the original was in, on the same Mac:
`mosaic backup restore` (the only way to restore; the app has none) never writes over an
existing folder, so the original must have been moved or deleted first, and the restore always
writes a new id into the restored vault (`backup::restore` and `backup::restore_encrypted`
alike). Its sync data still names the original's id, so it sends nothing, deletes nothing and
connects nothing until the person chooses **Sync from this copy**
(test `a_vault_restored_to_the_folder_it_was_backed_up_from_is_a_copy_too`).

A moved or renamed vault keeps its id and keeps syncing. A vault that has no id file yet (never
opened in the app) gets one when the first account is connected, so a copy made afterwards is
recognised. Sync data that is older than the id file (it can't be made any more) is bound when
the vault gets one.

## The provider interface

The engine never speaks a protocol and never looks inside a payload. This is the whole interface
(`calendar_sync/provider.rs`):

```rust
pub trait SyncProvider: Sync {
    /// The account's calendars that hold events.
    async fn calendars(&self) -> Result<Vec<RemoteCalendar>, ProviderError>;

    /// What changed in `calendar` since `cursor`, or everything when there is none. `known` is
    /// what Mosaic holds (remote id, version), so a full listing only downloads what differs.
    async fn changes(&self, calendar: &str, cursor: Option<&str>, known: &[(String, String)])
        -> Result<ChangeSet, ProviderError>;

    /// One item as the server has it now, or `None` when it isn't there.
    async fn fetch(&self, calendar: &str, remote_id: &str)
        -> Result<Option<RemoteItem>, ProviderError>;

    /// Creates an item, only if none with this identity exists. Returns its remote id.
    async fn create(&self, calendar: &str, uid: &str, payload: &str)
        -> Result<String, ProviderError>;

    /// Replaces an item, only if the server still has `version`.
    async fn update(&self, calendar: &str, remote_id: &str, version: &str, payload: &str)
        -> Result<(), ProviderError>;

    /// Deletes an item, only if the server still has `version`.
    async fn delete(&self, calendar: &str, remote_id: &str, version: &str)
        -> Result<(), ProviderError>;

    /// Reads a payload: the series it holds and whether Mosaic may change them. Never fails.
    fn decode(&self, payload: &str, context: &DecodeContext) -> Vec<RemoteSeries>;

    /// The payload to send so that the item says what Mosaic has now, changing only what
    /// differs from `base` and keeping everything else of `base_payload` as it is.
    fn encode(&self, request: &EncodeRequest<'_>) -> Result<String, ProviderError>;

    /// Addresses that are the account's own in `calendar`, beyond the account's. The one
    /// method with a default: none.
    fn calendar_addresses(&self, _calendar: &str) -> Vec<String> {
        Vec::new()
    }
}
```

(The real signatures return `impl Future + Send`.) What a provider must guarantee:

- `RemoteCalendar::remote_id` and `RemoteItem::remote_id` are stable names of the provider's
  own; the engine only stores and compares them.
- `RemoteItem::version` changes whenever the item does. `update` and `delete` with an outdated
  version fail with `ProviderError::Conflict`; they never overwrite.
- `RemoteItem::payload` is whatever the provider needs to rewrite the item without losing what
  Mosaic doesn't model. The engine stores it and hands it back to `decode` and `encode` of the
  same provider only.
- `ChangeSet::Delta` lists changes and removals since the cursor. `ChangeSet::Full` is the
  **complete, verified** list of the calendar's items; an item Mosaic holds that is not in it
  counts as deleted. A provider that can't vouch for a full list must fail with `Incomplete`.
- `ChangeSet::Partial { changed }` is some of the changed items, for a provider that would
  otherwise have to hold a whole large calendar in memory. It says nothing about removals and
  carries no cursor. The engine stores the items and calls `changes` again with the same cursor
  and the grown `known` list, until a `Delta` or `Full` comes. Each `Partial` must contain an
  item (remote id and version) that no earlier answer of the pass contained; otherwise the
  engine stops with `Incomplete`. Only a new item counts, not a known one under another
  version: a server whose versions change with every answer is given up on after one answer
  that shows nothing new, and the account then waits like after any failed pass (the other
  calendars of the pass are still synced first). At most 64 answers per calendar and pass
  (`MAX_PULL_ROUNDS`); a calendar that needs more is finished by the following passes. A dry
  run, which stores nothing, adds what the earlier answers of the pass brought to `known`
  itself, so it gets every part too.
- `ProviderError::CursorInvalid` makes the engine ask again without a cursor.
- `Auth` pauses the account (`needs_credentials`); `Busy` and `Unavailable` stop the pass and
  wait; `Incomplete` and `Rejected` fail one calendar or one event. No error carries an
  address, a user name or a secret, because errors go to the log and the UI.
- Five errors exist for services whose refusals are read by a dialect (today: Google), and are
  never produced for an ordinary CalDAV server:
  - `Setup(problem, message)`: something has to be set up outside Mosaic (`SetupProblem`:
    `api_not_enabled`, `access_not_granted`, `client_refused`). The pass stops, the account's
    status becomes `needs_setup` with the message as `status_detail`, and it waits like after
    any failed pass. It is tried again by itself; the next pass that completes makes it
    `active` again. No new sign-in is needed.
  - `Forbidden`: a refusal without a reason the dialect knows. The pass stops and the account
    waits. On a write, the event also waits 15 minutes before its next try, so that an event
    the server will never take does not keep the events queued behind it from being sent.
  - `ChangesRefused`: the server refused to say what changed since a cursor and did not say
    the cursor is gone. That calendar's pass fails, the cursor is kept, and nothing is listed
    again. See [Changes the server refuses to tell](#changes-the-server-refuses-to-tell).
  - `CreateRefused`: the server refused a new event and, asked for it by its identity, answered
    completely that it has none. The event waits and is offered again; after three passes
    that ended this way it is left out of the queue until it is changed (see
    [Google's calendars](#googles-calendars)). A provider must not return this when the
    question could not be asked or was not answered completely: that is an ordinary failure.
  - `Keychain`: the Keychain could not be read (at the start of a pass, or while a sign-in
    was renewed) or written. The pass stops with the usual wait; the account is **not** marked
    `needs_credentials`, since nothing says the sign-in is bad.
  - `SecretMissing`: the Keychain confirmed the account's secret is not in it. Only the
    stand-in provider of [Secrets](#secrets) returns it; the account waits for credentials
    with the error's sentence, and no failure is counted.
  - `Unsendable(sentence)`: the service can't take this change as it is (a rule of its own,
    say a repetition it can't express), and sending it again unchanged would be refused
    again. `encode` may return it before anything is sent, and `create`, `update` and
    `delete` after the service refused. Nothing of the change is sent; the event is
    **marked** in its queue entry and left out of every pass until it changes; the pass and
    the account go on as if it had not been queued (no failure counted, no wait, no
    `create_refused`). The sentence is the provider's own fixed text and is shown to the
    person; it never carries what the event says. See
    [A change the service can't take](#a-change-the-service-cant-take).
- `encode` may send **less** than `current` on purpose, when the service needs the rest in a
  later request (a series before its skipped and edited occurrences, say): `decode` of the
  payload must then read as what the payload makes the server hold. After the read-back, when
  the item reads as sent but less than the event (compared as `SeriesState`, so an epic, a
  colour or participants never count), the engine asks `encode` once more, over the item and
  without sending it, whether another send would add to it
  (`ReconcileMode::more_to_send`). If so, the event stays as it is in Mosaic and queued, with
  the server's version as its base, and the next pass sends the rest as an ordinary update. If
  not (all a provider can carry was sent, as with a CalDAV zone an all-day date can't hold),
  the item is taken as it reads, as always. A follow-up send that leaves the server where it
  started while Mosaic still has more marks the event as one the service can't take, with
  `SENT_IN_PART` ("Mosaic couldn't send all of this change"): never sent again unchanged, never
  dropped silently. A part a provider can never carry must be refused with `Unsendable`, not
  left out.
- `calendar_addresses(calendar)` gives the addresses that count as the account's own in one
  calendar only. The engine adds them to `own_addresses` when it reads that calendar's items.
- `decode` reports why a series is read-only (`RemoteSeries::read_only`). The scheduling rules
  above are the provider's to apply, since only it can read organizer and attendees.
- `create` must be safe to repeat: a second create with the same `uid` fails with `Conflict`
  naming the existing item, which the engine then fetches. If that item already belongs to
  another event in Mosaic, the engine takes the new event out of the calendar (see
  [Conflicts](#conflicts)) instead of asking again.
- The account settings JSON has two keys the engine reads: `default_timezone` (an IANA name;
  the zone floating and all-day times are read in, fixed at connection so an item reads the
  same on every pass) and `own_addresses`. The rest is the provider's.

### Outlook fits it too

Graph has no iCalendar and no ETag listing, and the interface needed no change for it beyond the
seams named above: see [Outlook / Microsoft 365](#outlook--microsoft-365), and
[The mapping](#the-mapping) for what each part of the interface is there.

## The CalDAV provider

`calendar_sync::caldav`: `connect`, `provider`, `update_password`, `CalDavProvider`.

**Connecting** (`connect(planner, secrets, network, ConnectRequest)`). The person enters a
server address, a host, or an e-mail address (its domain is tried). Discovery follows RFC 6764
without the DNS records: `/.well-known/caldav`, then `current-user-principal`, then
`calendar-home-set`. Each candidate address is first asked **without** credentials; the
password is only sent to an address that answered 401 or with WebDAV. The calendar home may be
on another host of the same site (iCloud: `caldav.icloud.com` to `pNN-caldav.icloud.com`). The
account and its calendars are stored, the password goes to the Keychain, nothing is imported.

For iCloud the person needs an **app-specific password** (appleid.apple.com), the Apple ID as
user name and `caldav.icloud.com` as server. Fastmail: `caldav.fastmail.com` and an app
password. Nextcloud: the address shown under Calendar settings ("Primary CalDAV address").

**Calendars.** Collections of the home with `resourcetype` calendar whose
`supported-calendar-component-set` includes `VEVENT` (or is absent). A calendar is read-only
when `current-user-privilege-set` is present and has none of `write`, `write-content`, `all`.
The colour is Apple's `calendar-color`. An empty answer is an error, not "no calendars".

**Pull.**
- With a cursor `sync:<token>`: a `sync-collection` REPORT (RFC 6578), following 507-truncated
  answers; then `calendar-multiget` for what changed, 50 items at a time.
- ETags are compared without the weak mark and the quotes (`"abc"`, `W/"abc"` and `abc` are
  one version), since servers write them differently in listings and in downloads. Items
  Mosaic doesn't hold yet are downloaded before items it holds in another version.
- A token the server no longer accepts (403/409 `valid-sync-token`, 410, and any other 4xx on
  the report except 401, 404 and 429): everything is listed again and compared with the stored ETags;
  only items whose ETag differs are downloaded. This is the path the deletion guard matters
  most for. (A Google account reads "any other 4xx" differently: see
  [How Google's refusals are read](#how-googles-refusals-are-read).)
- A server without `sync-collection`: the calendar's ctag (`ctag:<value>`) says whether
  anything changed; if so, a `PROPFIND` listing of ETags and a multiget of what differs. A
  listing whose entry for the calendar itself has an error status (507 from a server that cuts
  long listings) is incomplete and fails the calendar's pass; it is never compared.
- One answer about changes holds at most 32 MB of event text (`DOWNLOAD_BUDGET`). When more
  than that changed, the provider returns what it has as `ChangeSet::Partial` and the engine
  asks again: what was stored is not downloaded twice, and a pass that stops between two parts
  is continued by the next.
- A multiget answer that is too large is split in halves down to single `GET`s. An event that
  alone exceeds the size limit is kept as an item Mosaic can't show (or, if Mosaic showed it
  before, as the read-only event it was), and doesn't stop the rest.
- Hrefs are compared as percent-encoded paths, whatever form the server used (absolute or
  relative, `@` or `%40`). A slash that is part of a name (`%2F`) stays encoded, so
  `a%2Fb.ics` is requested under that name.
- An item that disappears and reappears under another address with the same UID in one pull
  (a server that moved it) stays the same event.

**Push.** Creates are `PUT <calendar>/<uid>.ics` with `If-None-Match: *`; updates `PUT` with
`If-Match: <etag>`; deletes `DELETE` with `If-Match`. After a create, the address is taken from
`Location`, else confirmed with a `GET`, else found by a UID query. A UID query matches
substrings on the server, so every candidate's own text is checked for exactly this UID (at
most 20 candidates). "The server has no such event" is only concluded from a complete answer:
another status than 207, an answer that can't be read to the end, a listing marked as cut
short (507 on the calendar's entry) and more candidates than are looked at are all failures of
the request. A create the server refuses with 403 or 409 without naming the item it
collides with is answered by the same UID query, since some servers allow a UID only once per
calendar. The ETag a `PUT` returns is
not trusted: the item is always read back, which also gives the text the server really stored.
Redirects are followed for reads only; a write that is redirected is not sent anywhere else:
it fails for that event and says to connect the account again.

**Reading an item** (`ics::decode`). One series per UID, from the main `VEVENT` and its
`RECURRENCE-ID` children, using the same code as `.ics` import (`planner/ical.rs`): `TZID` with
or without a `VTIMEZONE`, Windows zone names, floating times (read in the account's zone),
all-day dates, `EXDATE`, edited and cancelled occurrences. Two additions for sync: a repeating
event written in UTC keeps repeating on UTC's clock (whatever default zone the calendar names
in `X-WR-TIMEZONE`), and whatever import would have to approximate makes the event read-only
instead (the table above). A local time that a clock change skips is moved forward the way the
planner's own expansion of a series does; this also changed for `.ics` import, which used to
refuse such a time.

An item is unreadable, not followed, when its components are nested more than 16 deep
(`MAX_DEPTH`) or it holds more than 5000 events (`MAX_EVENTS_PER_ITEM`). Everything about an
item is worked out in one walk over it, and at most one extra reading in UTC, however many
events and identities it holds.

**Writing an item** (`ics::encode`). The stored text is parsed into lines that are kept as
they are, and only the properties for fields that changed since `base_json` are replaced:
`SUMMARY`, `DESCRIPTION`, `LOCATION`, `URL`, `DTSTART`, `DTEND` (a `DURATION` is replaced by
`DTEND` when times change), `RRULE`, `EXDATE`, and the `RECURRENCE-ID` children that were
added, changed or removed. Then `LAST-MODIFIED` and `DTSTAMP` are set, and `SEQUENCE` is
raised when times or the rule changed. Everything else is written back byte for byte, in the
same order: `ATTENDEE`, `ORGANIZER`, `VALARM`, `X-` properties, `VTIMEZONE`, unknown
components and parameters, the original line folding of untouched lines. An item written back
without a change is identical. Three deliberate exceptions, each a stale copy of a field
Mosaic rewrote: `X-ALT-DESC` is dropped when the description changes,
`X-APPLE-STRUCTURED-LOCATION` when the place changes, `CONFERENCE` when the meeting link is
removed. Times are written in the form the item already used (UTC, zone, floating, date).

- A rewritten `SUMMARY`, `DESCRIPTION`, `LOCATION` or `URL` keeps its parameters (`LANGUAGE`,
  `X-` parameters) except those that described the old value's form: `ALTREP`, `ENCODING`,
  `CHARSET`, `VALUE`, `FMTTYPE`.
- No value Mosaic writes can start a new line: carriage returns and line feeds are taken out
  of every written line, text values are escaped, and lines are folded.
- **Time zones.** A new event is written whole, with `TZID=<IANA name>` and a `VTIMEZONE` that
  defines it. When an edit gives an existing item a zone it did not name before, the
  `VTIMEZONE` for that zone is added before the first component. Zones the item already named
  are left as the item had them, defined or not: Mosaic does not add to what another program
  wrote. UTC needs none. The definition comes from the time zone database built into Mosaic
  (`calendar_sync/vtimezone.rs`) and covers **from the year before the series' first time
  through ten years after the latest of today, the series' last time and the end of its
  repeat rule** (`YEARS_AHEAD`; the end is its `UNTIL`, or for a rule with a `COUNT` the
  latest year that many occurrences can reach, estimated from the rule's unit and interval
  without expanding it), because some programs place an event by the definition even
  when they know the zone's name:
  - The **yearly rule the zone follows now** is taken from the database's latest years, never
    from the year the event started in, and written from the first year since which every
    year followed it (New York: from 2007). It runs on after the years covered. A rule of
    the kind "the first Sunday on or after the 2nd" (Chile, Israel) is written with
    `BYMONTHDAY`.
  - The **clock changes before that** are written one by one (New York for a 2005 series:
    2004 to 2006). A zone that stopped changing its clock gets its changes one by one and no
    rule (Mexico: until October 2022), so its summer time is not carried on.
  - A zone whose changes follow **no rule that can be stated** (Morocco, whose changes follow
    Ramadan; Egypt, whose summer time ends at the midnight after the last Thursday of
    October, which can be the 1st of November) gets every change through the last year
    covered, one by one. After that year the definition keeps the last offset.
  - A zone without changes in those years is one fixed offset.
  - At most **40 single changes** are written (`MAX_SINGLE_CHANGES`; a definition of some 250
    lines). When a span needs more (a series that started before about 2000 in a zone whose
    rule changed since, or one that runs far into the future in a zone without a rule), the
    changes of its first two years are written and then as many as fit of the others: the
    latest ones, or the ones from three years before today on when the latest would start
    later than that. So the start of the series and the years from shortly before today for
    about fifteen years are right; for the years between or after, a program that goes by
    the definition may show an occurrence an hour off.

  Tests read the written definition back with the reader `.ics` import uses, under a name no
  program knows, and compare it with the database for every day covered: for a 2005 New
  York, a 2009 Mexico City and a 2015 Cairo series, and for 36 zones with nine start years.
- A skipped or edited occurrence whose time can't be written makes the send fail for that
  event (logged, tried again later) instead of being left out.

## Signing in with OAuth

`calendar_sync::oauth` signs a desktop app in to a service with OAuth 2.0 the way RFC 8252
describes: the system browser, a redirect to a port on this computer, PKCE. Nothing in it names
a provider; what differs between providers is an `OAuthConfig`:

| Field | Meaning |
| --- | --- |
| `authorization_endpoint`, `token_endpoint` | Where the browser is sent, and where codes and refresh tokens are exchanged. |
| `revoke_endpoint` | Optional. Where a token is taken back. |
| `origins` | The exact origins the token and revoke endpoints may be on. A request anywhere else is not sent. |
| `scopes`, `required_scopes` | What is asked for, and what must have been granted for the sign-in to count. |
| `authorization_parameters` | Extra parameters of the provider (Google: `access_type=offline`, `prompt=consent`). |
| `client_secret` | `Required`, `Optional` or `Never` (then none is sent). |
| `redirect_path` | The path of the loopback redirect. |
| `scope_resource` | Optional. The resource the scopes are named under. With it, a granted scope counts as a required one when the two are equal ignoring ASCII case once that prefix is taken off either (a service whose answer names `Calendars.ReadWrite` for `https://graph.microsoft.com/Calendars.ReadWrite`). Without it (Google) only the exact name counts. |
| `service_codes`, `description_code_prefix` | Optional (empty and `None` for Google). The service's own numbered error codes Mosaic knows (`ServiceCode { code, sentence, on_renewal }`), and what a redirect's `error_description` starts with before such a number. A known code with a sentence ends a sign-in with that fixed sentence (`SignInError::Service`); `on_renewal` says what a failed renewal with it means (`Auth` or `Setup`). |

**The client is the owner's own.** No client id ships with Mosaic. `OAuthClient { id, secret }`
comes from what the owner enters, or from the JSON file the provider lets them download
(`OAuthClient::from_file`).

**A sign-in** (`oauth::begin` → `PendingSignIn`):

1. `begin` makes a `state` and a PKCE verifier (32 bytes each from the operating system's
   random numbers, base64url), opens a listener on `127.0.0.1` at a port the system picks, and
   returns the address for the browser (`PendingSignIn::url`): `response_type=code`, the client
   id, `redirect_uri=http://127.0.0.1:<port><path>`, the scopes, the state, the S256 challenge.
   The host opens it in the **system browser**; there is no embedded web view.
2. `PendingSignIn::finish` waits for the browser to come back, at most five minutes, then
   exchanges the code (with the verifier, and the client secret where the provider wants one)
   at the token endpoint. `PendingSignIn::canceller()` gives a handle that ends the wait from
   elsewhere; dropping the sign-in closes the port.
3. The answer must hold a refresh token and, where it names scopes, every required one. (An
   answer that names none grants what was asked, RFC 6749 §5.1.) If not, what was granted is
   revoked and dropped, and the sign-in fails with "Calendar access was not granted" or "the
   sign-in didn't include permission to stay signed in; start it again". An account is never
   connected with an access token alone.

**The listener** (`oauth/listener.rs`) is the one place where Mosaic accepts connections:

- It is bound to `127.0.0.1` only (not `localhost`, not IPv6, not the network), for one
  sign-in, for at most five minutes.
- Only one request ends the sign-in: a `GET` on the redirect path, with exactly one `Host`
  header that reads `127.0.0.1:<port>`, and exactly one `state` that equals the sign-in's
  (compared without stopping at the first difference). With a `code` the sign-in goes on; with
  `error=access_denied` it ends as refused, with another `error` as failed. Where the
  service sets `description_code_prefix`, only that prefix and at most ten digits right after
  it are read from `error_description`, nothing else of it, and a known code gives its
  sentence. The state works
  once: the port closes with the first request that carries it.
- Once that request is accepted, the sign-in's result is what it brought: the time cannot
  run out while the browser is being told "You can close this window", however long the
  browser takes to read it. A request that is complete only after the wait ended (timed out
  or cancelled) is answered 400, so the browser is never told "done" for a sign-in that is
  not. Cancel still ends the wait at any moment.
- If the listener cannot be fully started, the port is freed at once.
- Everything else is answered 400, 404 or 405 with a fixed page and **ignored**: the listener
  keeps waiting. A web page or a program on the computer that tries ports can therefore not
  end a sign-in, and cannot guess the state. There is no count after which the sign-in gives
  up; instead the listener pauses 250 ms after each ignored request, so it answers four a
  second at most, and reads at most 16 KB of a request for at most two seconds.
- Both pages are fixed text. Nothing of the request is echoed. They are sent with
  `Referrer-Policy: no-referrer`, `Cache-Control: no-store`,
  `Content-Security-Policy: default-src 'none'` and `X-Content-Type-Options: nosniff`, and load
  nothing.

**Requests to the token endpoint** (`oauth/token.rs`) are form `POST`s over HTTPS to an address
that must be within `origins` and pass the network rules (public addresses only). The answer is
read up to 64 KB and never logged; of an error only the `error` code is looked at:
`invalid_grant` (the code or refresh token is no good), `invalid_client` and
`unauthorized_client` (the client id or secret was refused), 429 and 503 (busy, with
`Retry-After`). A service's numbered code is read from the first number of `error_codes` only
(`error_codes` in any other shape is no code, and the `error` is read as usual); the
description is never read. Revoking sends the token in the form body, never in the address.

**Signing requests** (`OAuthBearer`, an `Authorizer` like `BasicAuth`):

- The **refresh token is in the Keychain** under the account's `secret_id`, and nowhere else.
  The **access token is in memory only** (`TokenCache`, one per process), with its expiry. It
  is renewed when less than a minute of it is left, and once more when the server answers 401:
  `Authorizer::refused` renews and the request is sent again once. A second 401 is
  `ProviderError::Auth`: the account pauses as `needs_credentials`. The life the service
  names (`expires_in`) is taken as at most a day and at least ten seconds (`MAX_LIFE`,
  `MIN_USE`): a number no clock can hold doesn't stop the pass, and a service that says "0"
  doesn't make every request fetch a token of its own.
- **One renewal at a time per account and process.** Requests that need a token while one is
  being fetched wait for it; a request that was refused with a token older than the current
  one just takes the current one. When that renewal fails, the requests that waited for it get
  its error; none of them asks the token endpoint again (after a refresh token that couldn't
  be stored, a second question would send one the service has already replaced). The app and
  the `mosaic` command are separate processes and
  renew independently; each then holds its own access token, which a provider allows.
- **A refresh token the service replaces** (rotation) is written to the Keychain **before**
  the new access token is used. If that write fails, the request and the pass fail with
  `ProviderError::Keychain`, the new access token is not used, and the new refresh token is
  **kept in the account's slot of `TokenCache::shared()`** (memory only) for the life of the
  process, since the service may already have withdrawn the old one. Every later renewal,
  and the first request of every pass, writes it to the Keychain first; until that works
  they fail with `Keychain` again and nothing is sent to the token endpoint. Once written,
  renewals read the Keychain again. The slot is shared by the account's passes, signing in
  again and removing it. If Mosaic quits with the token still unsaved, the Keychain holds the
  replaced one: the next renewal answers `invalid_grant` and the account asks to be signed in
  again, which is the way out (accepted).
- **Signing in again and removing an account start a new epoch of its slot** before anything
  is written (`TokenCache::replace`, `TokenCache::forget`). A renewal that started in an
  earlier epoch keeps nothing of its answer (no Keychain write, nothing in the slot) and its
  request fails as a refused sign-in, so it can't put back a token that signing in again
  replaced or removing deleted. Signing in again takes the new tokens into the slot only after
  its Keychain write succeeded; removing an account deletes the slot and revokes the token the
  slot kept unsaved, if any, in place of the Keychain's. A new account has a new secret id
  and so an empty slot. The app also never runs a sign-in again alongside a pass of the same
  account (it is refused as "syncing right now"), so the epoch is a backstop.
- `invalid_grant` on a renewal is `Auth` at once: nothing is tried again until the person
  signs in. A refused client is `Setup(client_refused)`. A busy or unreachable token endpoint
  stops the pass like a busy calendar server.
- The token is added only to requests whose address is within the account's **exact
  origins** (below); for any other address `authorize` fails and nothing is sent. The header
  value is marked sensitive for the HTTP library.

**What never holds a token, code, verifier, state or client secret:** the planner database,
the sync log, error messages, reports, the account's settings and `Debug` output (`Secret`,
`Tokens`, `PendingSignIn`, `OAuthClient`, `OAuthBearer`, `TokenCache` and `Google` print
without them). No error carries the text or the address of a failed request. A test signs in,
runs passes of every kind (clean, with work both ways, with renewed and replaced tokens, with
every refusal), signs in again as the right and as a wrong account, and then searches the
database file, the log, every report, every error and every printed value for each code,
verifier, state, access token, refresh token and the client secret, as written, as a path and
as a form would escape them; and searches everything the calendar server was sent (other than
the `Authorization` header) the same way.

## Google Calendar

`calendar_sync::google`: `Google::new(secrets)`, then `save_client`, `begin_sign_in`, `connect`,
`reauthorize`, `provider`, `remove_account`.

### The choice: Google's CalDAV endpoint, with OAuth

A Google account is the CalDAV provider with three things changed: requests are signed with
an OAuth bearer token instead of a password, they go to Google's fixed addresses and to no
other, and Google's refusals are read by a table of their own. It is not a second provider on
Google's JSON API.

Why: the rules of this document are proven on iCalendar items (what Mosaic doesn't understand
is kept byte for byte, writes are conditional on ETags, listings that are cut short are never
compared). A JSON provider would need a second "keep what we don't understand" and a second
codec, none of which can be tried against Google from where Mosaic is built. Less new code is
less behaviour nobody verified.

The cost: CalDAV needs the scope `https://www.googleapis.com/auth/calendar`, which is full
access to the account's calendars, where the JSON API could do with two narrower ones. This
was accepted because the client registration is the owner's own: the permission is given by
the owner to their own Cloud project. Also, as far as known and none of it verified (see
[the table](#google-what-is-assumed-and-not-verified)): calendars can't be created through
Google's CalDAV (Mosaic never tries), Google may rewrite some properties of what it is sent
(the engine reads every item back after a write, whoever the server is), and tasks are not
offered (Mosaic doesn't sync them).

### What the owner sets up at Google

Mosaic has no Google client of its own; each owner makes one, once, at
`console.cloud.google.com`. **These steps were written without access to the console and may
not match it word for word.**

1. Make a project (or pick one).
2. **APIs & Services › Library**: enable **both** the **CalDAV API** and the **Google Calendar
   API**. Mosaic talks to Google's CalDAV endpoint, and **it is not verified which of the two
   Google requires for it** (the Library is believed to list both). Enabling both costs
   nothing. While the one Google
   requires is off, every request is expected to be refused and the account then says "Enable
   the CalDAV API and the Google Calendar API in your Google Cloud project".
3. **OAuth consent screen** (Google Auth Platform): user type **External**; fill in the app
   name and your address.
4. **Data access › Add or remove scopes**: add the scope
   `https://www.googleapis.com/auth/calendar`. If the list doesn't offer it, paste it under
   **Manually add scopes**.
5. **Clients**: create a client of type **Desktop app**. **Download its JSON at once**: the
   secret is believed to be shown only when the client is made (if it was missed, make
   another client). Mosaic reads that file
   (`OAuthClient::from_file`) or takes the id and the secret typed in. Google calls it a
   secret and wants it at the token endpoint, but for a desktop client it is not one in the
   usual sense: it identifies the app, and the sign-in is protected by PKCE and the loopback
   redirect. Mosaic keeps it in the Keychain all the same.
6. **Audience › Publishing status**: set **In production** for your own use. Google is then
   expected to show an "unverified app" screen at sign-in (Advanced › continue) and to allow a
   limited number of users (100, as far as known). If the project stays in **Testing**, add
   your own address as a test user, and expect to sign in again **every 7 days**: Google is
   believed to end refresh tokens of projects in testing after that, and the account then
   shows as "needs to be signed in".
7. An administrator of a Google Workspace can block apps that are not verified. Google then
   most likely shows a page of its own and never sends the browser back to Mosaic, so the
   sign-in **times out after five minutes** ("the sign-in wasn't finished within five minutes; start it again") rather
   than being reported as refused; if Google does send the browser back with a refusal,
   Mosaic reports "access was refused in the browser". Either way nothing is stored. The app
   says, while it waits, that a page in the browser which says the app is blocked or not
   allowed means exactly this, and that Cancel ends the wait.

### Connecting

1. `Google::save_client(&OAuthClient)` puts the client's secret in the Keychain (under
   `calsync-oauth-google-<16 hex digits of the SHA-256 of the client id>`). The client id is
   not secret: the app keeps it in its settings, and each account stores the id it signed in
   with, because its refresh token works with that client only.
2. `Google::begin_sign_in(client_id)` → `PendingSignIn`. The app opens `url()` in the browser.
3. `Google::connect(planner, sign_in, ConnectRequest { name, address, default_timezone })`
   waits for the browser, then asks Google's CalDAV root who is signed in
   (`current-user-principal`), reads that principal's calendar home and addresses, stores the
   account (provider `google`) and its calendars, and puts the refresh token in the Keychain
   under `calsync-<account id>`. Nothing is imported; calendars start switched off. If
   anything after the sign-in fails, nothing is left behind, and the tokens are revoked
   unless another stored account uses the same client (see "Signing in again").

**Who the account is.** Mosaic asks for no permission to read the person's address (that
would be a second scope and a request to another Google service), so the person types it.
What is typed is only a hint:

- When Google's root names the signed-in principal, that principal is stored
  (`principal_source: reported`) and the account's address is taken from it, whatever was
  typed.
- When it doesn't (answers 4xx or without the property), the principal is made from the typed
  address (`/caldav/v2/<address>/user`, `principal_source: typed`) and must then be readable
  with the new sign-in.

**Signing in again** (`Google::reauthorize(planner, sign_in, account_id)`), for an account
that is `needs_credentials` or whose client was replaced. It runs a sign-in, asks Google who
is signed in **before anything is stored**, and compares with the stored principal:

- The same: the Keychain entry is replaced, the account becomes `active`, and the account id,
  its calendars, links, queue and conflicts are untouched. Edits made meanwhile are sent by the
  next pass.
- Another: refused with **"That is a different Google account"**; the new tokens are revoked
  and dropped; the Keychain and the account are as before. Without this check, signing in as
  someone else would make the next pass see every event of the first account as deleted (the
  deletion guard would hold them back, but it is the wrong question to ask).
- Two principals are the same when their paths are equal, or when both have the shape
  `/caldav/v2/<address>/user` and name the same address in any letter case.
- **With a `typed` principal the check is weaker**: all it can tell is that the new sign-in may
  read the stored principal's calendars, not that it is that account. Someone with delegated
  access to those calendars would pass. As soon as Google names the principal at a later
  sign-in, that decides, and the account is `reported` from then on.
- **A sign-in that fails for any other reason revokes nothing.** When Google could not be
  asked who signed in (busy, unreachable, a refusal) or the Keychain refused the write, the new
  tokens are dropped and the account and its stored sign-in are as they were. Revoking them
  could end the stored refresh token as well: at Google, revoking one token of a client may
  end every token the same person gave it.
- For the same reason the old refresh token is not revoked after a sign-in that worked, and a
  connection that fails revokes its new tokens only when no stored account signed in with the
  same client (the person may be connecting an account a second time).

`needs_credentials` is cleared only by `reauthorize` (or, for a password account, a new
password). `needs_setup` clears itself: see below.

**Removing** (`Google::remove_account(planner, account_id, trash_events)`) deletes the account
and its Keychain entry as for any account, then asks Google to revoke the refresh token (in the
body of a `POST`). The account is gone whatever Google answers; the result is `false` when
Google did not confirm, so the app can tell the person to remove Mosaic's access under
"Third-party apps" in their Google account. The client's secret stays for other accounts
(`forget_client` removes it).

### Where a Google account's requests go

Every request of a Google account goes to one of two origins, compared exactly (scheme, host
and port):

- `https://apidata.googleusercontent.com` for CalDAV, with the access token;
- `https://oauth2.googleapis.com` for tokens and revoking, with the client secret, the
  refresh token and codes.

The rule for password accounts (hosts of the same site are one server) is **not** used:
`googleusercontent.com` hosts pages of anyone. An address the server names (a calendar home,
an item's href) or redirects to on any other origin is an error for that request; nothing is
sent there, neither on the first try nor on the one after a renewed token. The access token
never goes to the token origin, and the client secret and the refresh token never go to the
CalDAV origin. The browser is sent to `accounts.google.com`, which Mosaic itself never
contacts.

### How Google's refusals are read

A plain CalDAV server's status codes are read by the generic rules above. Those rules would
misread Google, which answers 403 for "too many requests", for "this API is switched off" and
for "not allowed" alike. So an account type has a **dialect** (`caldav::Dialect`, for Google
`google::DIALECT`): a table that is asked first. For a 403, the answer's body (JSON or XML,
within the size limit, never logged) is searched for the values of the fields `reason`,
`status`, `internalReason` and `code`, and the `WWW-Authenticate` header for its `error`:

| Google says | Mosaic does |
| --- | --- |
| 403 with `rateLimitExceeded`, `userRateLimitExceeded`, `quotaExceeded`, `dailyLimitExceeded`, `RATE_LIMIT_EXCEEDED` or `RESOURCE_EXHAUSTED`; or 429 | `Busy`: the pass stops there and the account waits (`Retry-After` if longer than Mosaic's own wait). No listing, no conclusion about any event. |
| 403 with `accessNotConfigured` or `SERVICE_DISABLED` | `needs_setup`: "Enable the CalDAV API and the Google Calendar API in your Google Cloud project" (both are named: it is not verified which one the refusal is about). |
| 403 with `insufficientPermissions` or `ACCESS_TOKEN_SCOPE_INSUFFICIENT`, or a challenge with `error="insufficient_scope"` | `needs_setup`: "Calendar access was not granted". |
| 403 with anything else, or a body that is neither JSON nor XML | `Forbidden`: the pass stops and the account waits. Never read as a forgotten sync position, as "the event is already there" or as a deletion. |
| 401 | One renewal of the token and one more try; a second 401 is `needs_credentials`. |
| 403 or 409 with `valid-sync-token`, or 410, on a report | The sync position is gone: everything is listed again, under the deletion guard. |
| 403 with `supported-report` on a report | Reports are not offered: the calendar is listed by ETags, as for any such server. |
| Any other 4xx (but 401, 404 and 429) on a report that names a sync position | `ChangesRefused`, see below. |
| 403 on a create, without the `no-uid-conflict` precondition | `Forbidden`, as above; the event stays queued and waits 15 minutes. |
| 409 (or the precondition) on a create | The server is asked for the event by its identity. Found: the server's event is read, as for any server. Not found, by a complete answer: the event waits 15 minutes and is offered again; after three such passes it is no longer sent until it is changed. The question failed (any status but 207, an answer cut short or marked incomplete): an ordinary failure, the event stays queued and nothing is counted. |

Reasons are compared without regard to letter case. When several are named, "too many
requests" wins, since it passes by itself.

`needs_setup` is a status of the account (`SyncAccountStatus::NeedsSetup`, with the sentence
above as `status_detail`; a pass reports `SyncOutcome::NeedsSetup { problem, message,
retry_at }`). Unlike `needs_credentials` it does not pause the account: the next pass is tried
after the usual wait (1 minute, doubling, at most 6 hours), and the first pass that completes
makes the account `active` again. Enabling the API needs no new sign-in. A Mosaic that reads a
status it doesn't know treats the account as switched off.

#### Changes the server refuses to tell

When a Google report that names a sync position is refused with a 4xx that is not "the
position is gone", Mosaic does **not** list the calendar again by itself: after a rate limit
or a passing fault that would be a full listing nobody asked for, and a full listing is where
deletions are concluded. That calendar's pass fails with "the calendar server refused to say
what changed", the position is kept, and the next pass asks again. The account's other
calendars are synced as usual.

After three such passes in a row (`SYNC_CHANGES_REFUSED_PASSES`), `SyncCalendar::cannot_read_changes`
is true. The app then offers "List everything again"
(`PlannerService::sync_relist_calendar(calendar)`), which forgets the position so that the
next pass lists the whole calendar. That listing is compared like any other: more than the
guard's share of deletions waits for confirmation. The flag is worked out from the sync log
(failures since the calendar's last completed pass and since it was last listed again), so it
needs no column.

### Google's calendars

- **A calendar's own address.** Google names a secondary calendar by an address
  (`…@group.calendar.google.com`) and, as far as known, writes that address as `ORGANIZER` of
  the calendar's events. Read by the general rule, every such event would be "organised by
  someone else" and read-only. So in a calendar whose path is `/caldav/v2/<address>/events/`
  with an address in `group.calendar.google.com`, that address counts as the account's own
  **for that calendar only** (`SyncProvider::calendar_addresses`). Another person's calendar
  (their own address) does not count.
- **Names with `#` or `@`** (`addressbook#contacts@group.v.calendar.google.com`, the birthdays
  calendar) stay percent-encoded (`%23`, `%40`) in every address Mosaic requests, also when the
  server writes them out in an href. A `#` in an href is never read as the start of a fragment.
- **An event Google refuses to take back.** Google is believed to keep the identity of an
  event that was deleted there for some time, and to refuse a new event with that UID. Without
  a rule, such an event would be sent again at every pass for good. The rule, decided
  deliberately on the careful side:
  - A create that is refused with 409 (also without the `no-uid-conflict` precondition) makes
    Mosaic ask the server for an event with that identity.
  - **Only a complete answer counts as "it has none"**: a 207 that could be read to the end,
    whose entry for the calendar itself has no error status, and with no more candidates than
    Mosaic looks at. Any other answer to the question (500, 502, 504, 400, 404, a 403 without a
    known reason, XML that stops half way, a listing marked 507) is a failed request like any
    other: the event stays queued, its place in the calendar is kept, and nothing is counted.
  - One "refused, and the server has none like it" is not final. The event waits 15 minutes
    and is offered again (log: "the calendar refused this event and has none like it; it will
    be offered again").
  - After **three** passes running that ended this way (`SYNC_CREATE_REFUSED_PASSES`), the
    event is taken out of the queue (log: "the calendar refuses this event and has none like
    it; it stays in Mosaic only until it is changed"). It **stays in its calendar in Mosaic**
    (`EventSyncInfo::state` `pending_create`, `pending` false) and is not on the server.
  - **The count is kept on the event's queue entry**, not worked out from the sync log, which
    is cut to its newest lines (`SYNC_LOG_LIMIT`): the entry's `attempts` while its
    `last_error` is this refusal. Being given up on is the absence of that entry while the
    event's place in the calendar is still `pending_create`. Neither changes when the log is
    cut. The count, the give-up and the log line are written in one transaction, so none is
    recorded without the others. A failure of another kind in between (the network, a 5xx)
    starts the count again: three refusals running are what gives an event up.
  - **Changing the event offers it again**, with three passes of its own.
  - **In another synced calendar the event starts again too**: its queue entry goes when it
    leaves a calendar (its account is removed and its events kept, for example) and it gets a
    new one where it is put next, so what one calendar refused is not counted against it in
    another.
  - If the event later appears on the server by itself with the identity Mosaic gave it (for
    example the refused request had been carried out after all), the next pass takes the
    server's event as this one: one event, no second copy, and nothing is sent.

### Google: what is assumed and not verified

**None of the following could be tried against Google's service or read in its documentation
from where this was built.** Each item is data in `google.rs` (`Service::google`, `DIALECT`),
so a correction is a changed line and its test, not new logic. The careful default for
anything not on these lists is: the pass stops, the account waits, nothing is concluded.

| Assumed | If it is wrong |
| --- | --- |
| CalDAV is at `https://apidata.googleusercontent.com/caldav/v2/`; calendars are at `/caldav/v2/<calendar id>/events/`; a principal is `/caldav/v2/<address>/user`. | Connecting fails with a message; nothing is stored. Correct `Service::google`. |
| The root answers `current-user-principal` for the signed-in account. | The principal is `typed` and the same-account check is the weaker one. |
| A principal's home lists the account's calendars with `resourcetype` and privileges as other servers do. | Connecting finds no calendars and fails. |
| The consent page is `https://accounts.google.com/o/oauth2/v2/auth`; tokens are at `https://oauth2.googleapis.com/token`, revoking at `/revoke` of the same origin with the token as `token` in a form. | The sign-in fails at the exchange, or removing an account reports that Google didn't confirm. |
| A loopback redirect `http://127.0.0.1:<port>/` needs no registration for a "Desktop app" client. | The browser shows Google's "redirect_uri_mismatch" and the sign-in times out. |
| `access_type=offline` with `prompt=consent` gives a refresh token at every sign-in. | The sign-in fails with "the sign-in didn't include permission to stay signed in". |
| The token endpoint wants the client secret of a desktop client, and answers `invalid_client` for a bad one and `invalid_grant` for a withdrawn or expired refresh token or a used code. | A refused client shows as a refused sign-in, or the other way round; either way the account stops and says so. |
| The token answer names the granted scopes in `scope`; with granular consent, an unticked calendar permission is missing there. | A sign-in without calendar access is accepted, and the first pass ends as `needs_setup` "Calendar access was not granted" (if the 403 is recognised) or as `Forbidden`. |
| The scope CalDAV needs is `https://www.googleapis.com/auth/calendar`. | As the line above. |
| A 403's reason is the value of a JSON field or XML element named `reason`, `status`, `internalReason` or `code`, with the names in the table of [How Google's refusals are read](#how-googles-refusals-are-read). | An unrecognised rate limit or setup problem shows as "the calendar server refused the request" and waits like any failure. Nothing is deleted or listed again. Add the name to `DIALECT`. |
| A missing scope is also told with `WWW-Authenticate: Bearer error="insufficient_scope"`. | As the line above. |
| `sync-collection` reports work with the tokens Google hands out; a token Google forgot is answered with the `valid-sync-token` precondition or 410. | If Google answers a forgotten token with another 4xx, the calendar shows "cannot read changes" after three passes and the person lists it again by hand. If Google has no `sync-collection` and says so with `supported-report`, the calendar is listed by ETags. |
| Google accepts `If-Match` with the ETags it lists, and `If-None-Match: *` on a create. | The first edit of each event ends as `conditional_writes_refused` ([Known limits](#known-limits)). Find this out first. |
| Google keeps the identity of a deleted event for some time. A create with such a UID is refused with 409 (or 403 with the precondition), and a UID query then finds nothing. | If it is refused with a bare 403, the event is tried again every 15 minutes at the earliest and stops the pass each time; the log shows it. Nothing is lost, but the rule needs the right status. If Google does not refuse such a create at all, the rule is never used. |
| Google writes a secondary calendar's address as `ORGANIZER`, and only for calendars in `group.calendar.google.com`. | Events of such calendars are read-only in Mosaic ("organised by someone else"), or, if the domain differs, the same. Nothing is lost. |
| Hrefs come with `@` and `#` percent-encoded, or written out; both are handled. | - |
| Revoking a refresh token ends the access tokens made from it; revoking one refresh token may end others of the same client and account. | Access remains until the person removes it in their Google account. |
| Refresh tokens of a project in "Testing" end after 7 days; in production they last until revoked or unused for months. | The account asks to be signed in more or less often than documented. |
| Two addresses that differ only in letter case are one Google account. | Signing in again could be accepted for an account whose address differs from the stored one in letter case only. |
| The CalDAV endpoint works once the **CalDAV API** and the **Google Calendar API** are both enabled in the Cloud project. Which of the two it needs is not verified, so the owner is told to enable both. | Every request is refused; if the reason is recognised the account says to enable both, otherwise "the calendar server refused the request". |
| A Desktop client's secret can be downloaded as JSON when the client is made, and is not shown again later. | The owner makes another client. Nothing in Mosaic depends on it. |
| A project "In production" without verification shows an "unverified app" screen that can be passed, and is limited to 100 users. | The owner cannot sign in until the project is set up as Google then requires; Mosaic shows a refusal or a timeout. |
| A Workspace whose administrator blocks unverified apps shows Google's own page and does not redirect. | If it does redirect with `error=access_denied`, Mosaic says "access was refused in the browser" at once instead of timing out after five minutes. |
| Google rewrites some properties of an event it is sent (for example the organizer, the sequence, reminders). | Nothing depends on which: every written item is read back and what the server stored is what Mosaic shows ([Conflicts](#conflicts)). |
| Calendars cannot be created or deleted through Google's CalDAV. | Mosaic never creates or deletes a calendar on any server. |

Before connecting a Google calendar that matters, do
[First run against a real account](#first-run-against-a-real-account) with a throwaway
calendar, and these on top:

1. Sign in. If the browser refuses the redirect, or Mosaic reports that the sign-in didn't
   include permission to stay signed in, the sign-in assumptions are wrong: stop.
2. Look at the stored account (`sync_accounts`): `principal_source` should be `reported` and
   `address` your address.
3. Disable the CalDAV API in the Cloud project for a minute and sync, then the same with the
   Google Calendar API: note which of the two stops sync (it is not known; disabling the other
   may change nothing). For the one that stops sync, the account must say "Enable the CalDAV
   API and the Google Calendar API in your Google Cloud project", and recover by itself after
   you enable it again. If it says "the calendar server refused the request" instead, the reason
   names are wrong; note what Google sent (with a network tool, not from Mosaic's log, which
   never holds it).
4. Make an event in a **secondary** calendar at Google: it must be editable in Mosaic.
5. Change an event's title in Mosaic and, before the next sync, delete the same event in
   Google Calendar. Mosaic keeps the event and creates it again, with the identity Google now
   has in its trash. Read the log: whether Google took it, and if not, whether Mosaic says
   "it will be offered again" and, after the third pass, "it stays in Mosaic only until it is
   changed" (as assumed), or stops the pass each time.
6. Leave the account alone for more than an hour and sync: the pass must complete without a
   new sign-in (the access token was renewed).
7. Remove Mosaic's access in your Google account and sync: the account must ask to be signed
   in again. Sign in with a **second** Google account: it must be refused. Sign in with the
   right one: your calendars and events must be as before.

## Outlook / Microsoft 365

Outlook.com and Microsoft 365 calendars, through Microsoft Graph v1.0 (`calendar_sync/microsoft/`).
The provider is stored as `microsoft`; the app calls it "Outlook / Microsoft 365".

**Nothing of it has met a real Microsoft account.** Every test talks to a fake Microsoft sign-in
service and a fake Graph that run inside the test process (`calendar_sync/fake_graph.rs`).
What Mosaic assumes about Microsoft is listed in
[Outlook: what is assumed and not verified](#outlook-what-is-assumed-and-not-verified). Because
of that, **every Outlook calendar starts read-only in Mosaic** (see
[The first-run gate](#the-first-run-gate)).

### The choice: Graph, with an app registration of the owner's own

Outlook has no CalDAV, so the provider speaks Graph's JSON. Signing in is
[OAuth](#signing-in-with-oauth) with a **public client**: there is no client secret, nothing of
the client is in the Keychain, and the repository holds **no Microsoft client id**. The owner
registers an app of their own in Microsoft Entra and enters its Application (client) ID in
Settings, with the tenant to sign in to:

| Tenant | Who can sign in |
| --- | --- |
| `common` | work, school and personal accounts |
| `organizations` | work or school accounts |
| `consumers` | personal accounts |
| a tenant ID (GUID) or a domain | one organisation only ("One organisation" in the app) |

Anything else is refused before an address is built (`microsoft::tenant`; a domain is labels of
`[a-z0-9-]` with at least one dot). The client id must be a GUID (`microsoft::client_id`). Both
are kept in the app's settings (`calendar_sync_microsoft_client_id`,
`calendar_sync_microsoft_tenant`) and in each account's settings JSON; neither is a secret.

### What the owner sets up in Microsoft Entra

Written without access to the portal; the names may differ. The owner's guide has the same
steps: [Connect a calendar › Outlook](CONNECT_A_CALENDAR.md#outlook-and-microsoft-365).

1. At entra.microsoft.com: App registrations › New registration. Supported account types: any
   organizational directory and personal Microsoft accounts (tenant `common`), or this
   organizational directory only (then "One organisation" in Mosaic, with the Directory
   (tenant) ID).
2. Authentication › Add a platform › **Mobile and desktop applications** › custom redirect URI
   `http://127.0.0.1`. If the portal refuses it, add it in the Manifest. If a sign-in later
   says that a client secret is required, turn on "Allow public client flows". **Create no
   client secret.**
3. API permissions › Microsoft Graph › Delegated: `Calendars.ReadWrite`, `User.Read`,
   `offline_access`.
4. Copy the Application (client) ID into Mosaic, and for one organisation the tenant ID too.

**At work**, two things may need an administrator: registering an app at all (often switched
off for users, A21), and agreeing to the permissions (admin consent, A20). Microsoft most likely
shows its own "Need admin approval" page and doesn't come back to Mosaic, so the wait for the
browser says so beforehand and ends with Cancel or after five minutes. When Microsoft does come
back with one of the codes below, its sentence is shown at once.

### Connecting, signing in again, removing

`Microsoft::begin_sign_in(client_id, tenant)` builds the sign-in at
`https://login.microsoftonline.com/{tenant}/oauth2/v2.0/authorize` with PKCE, `prompt=select_account`
and the scopes `offline_access https://graph.microsoft.com/Calendars.ReadWrite
https://graph.microsoft.com/User.Read` (the last two must be granted). The host opens it in the
browser; the address is never sent to the webview or logged. `connect` then:

1. waits for the browser and exchanges the code at `/token` (no secret is sent);
2. checks the granted scopes and that a refresh token came;
3. asks `GET /v1.0/me?$select=id,mail,userPrincipalName`;
4. stores `MicrosoftConfig { user_id, address, tenant, client_id, default_timezone,
   own_addresses }` (the address is `mail`, else the user principal name; both are own
   addresses);
5. puts the refresh token in the Keychain under `calsync-<account id>`, and in the account's
   token slot;
6. lists the calendars, all switched off.

If anything after the sign-in fails, the account and its Keychain entry are removed again and
the tokens dropped: nothing is left behind.

**Signing in again** (`reauthorize`) uses the registration the account was connected with: with
the tenant in Settings when Settings holds that same registration, else with the account's own
tenant. Another registration in Settings is not used, since it may be for a tenant this account
can't sign in to (AADSTS50020). `/me` is asked before anything is stored: the same
`id` writes the Keychain entry, then replaces the slot, and the account is `active` with
everything else as it was; another `id` is refused with "That is a different Microsoft account"
and the new tokens are dropped. A `/me` or Keychain failure leaves the account, its stored
sign-in and its slot as they were.

**Every renewal returns a new refresh token** (A5). It is written to the Keychain before it is
used; when the Keychain refuses, the token slot keeps it, the pass stops with `Keychain`, and
later renewals and passes use it and retry the write. One renewal at a time runs per account and
process, however many requests wait for it.

**A sign-in missing from the Keychain** (another Mac, a restored copy) puts the account in
`needs_credentials` with `google::SIGN_IN_MISSING`'s sentence, without a request; Reconnect
signs in again.

**Removing** an account deletes its rows and its Keychain entry and forgets its token slot. It
sends nothing: Microsoft has no way for an app to end its own access (A26). The app always says
so: "Mosaic forgot its sign-in. Microsoft has no way for an app to end its own access; to remove
it, use your Microsoft account's privacy page (personal accounts) or My Apps (work or school)".
The owner's guide names the pages (most likely `account.live.com/consent/Manage` for personal
accounts and `myapps.microsoft.com` for work or school; not verified); the app doesn't.
The registration stays in Settings until the owner forgets it, which is refused while an
Outlook account of the vault uses it.

### Where an Outlook account's requests go

Two exact origins, nothing else, as for Google: `https://graph.microsoft.com` for Graph, and
`https://login.microsoftonline.com` for the token endpoint (the browser opens `/authorize`).
`GraphTransport` adds:

- every Graph address starts with `/v1.0/`;
- a paging or delta link from an answer (`@odata.nextLink`, `@odata.deltaLink`) and a stored
  cursor are followed only when they are on Graph's origin under `/v1.0/`; anything else fails
  the calendar and is not requested;
- HTTPS only, public addresses only (the [Network](#network) rules), no redirects;
- every request sends `Prefer: IdType="ImmutableId"`, `outlook.timezone="UTC"` and
  `outlook.body-content-type="text"`;
- answers over 10 MB are refused; a stored item over 2 MB reads as `unreadable`, a series of
  more than 20 000 instances as `unsupported_recurrence`; a cursor keeps its occurrence map up
  to 4 MB.

### How Microsoft's refusals are read

Sign-in refusals carry a number (`AADSTS<n>`), which is part of the sentence because an
administrator needs it (A3):

| Code(s) | Sentence | On a renewal |
| --- | --- | --- |
| 65001, 90094, 90095 | "Your organisation's administrator has to approve this app before you can sign in (AADSTSn). Ask them to grant admin consent for your app registration." | `Setup(access_not_granted)` |
| 65004 | access was refused in the browser | |
| 50194 | the registration is for one organisation only: choose "One organisation" | |
| 700016 | Microsoft doesn't know this client id in that tenant | `Setup(client_refused)` |
| 50020 | this account can't sign in with this registration | |
| 7000218, 9002327 | add "Mobile and desktop applications" and allow public client flows | `Setup(client_refused)` |
| 53003, 530003 | your organisation's access policies block this sign-in | `Setup(access_not_granted)` |
| 700082, 50173, 50076, 50079 | | `Auth` (sign in again) |

Graph's own error codes are read from `error.code` or `error.innerError.code` (`GRAPH_ERRORS`);
the body is never kept. `ErrorServerBusy`, `ApplicationThrottled`, `MailboxConcurrency` and
`ErrorTooManyObjectsOpened` wait (with `Retry-After` when sent); `ErrorIrresolvableConflict` and
412 are a `Conflict`; `ErrorAccessDenied` and `Authorization_RequestDenied` are
`Setup(access_not_granted)` ("Calendar access was not granted"); `MailboxNotEnabledForRESTAPI` is
"This Microsoft account has no Outlook mailbox Mosaic can reach"; `SyncStateNotFound` and
`SyncStateInvalid` (and 410) are `CursorInvalid`. A calendar that answers 404 or 403 to a read
fails with "the calendar can't be read; it may have been deleted or is no longer shared" until
the next calendar listing marks it missing (A30).

### Outlook's calendars

`GET /me/calendars?$select=id,name,hexColor,canEdit,owner`. A calendar is read-only on the
server when `canEdit` is not `true` or its owner is another address: **calendars shared with the
account are read-only**, and nothing of a shared calendar's owner counts as the account's own.

### The mapping

| Interface | Outlook |
| --- | --- |
| calendar `remote_id` | the calendar's immutable id |
| item `remote_id` | the series master's or single event's immutable id |
| identity (UID) | Mosaic's `MosaicUid` extended property; else Graph's `iCalUId` |
| `version` | `<master changeKey>~<hash>~<horizon>`: the hash covers every instance (id, type, change key) and the skipped occurrences; `-` for a single event |
| `payload` | JSON: the master as Graph answered it, the instances Graph listed up to the calendar's horizon, and the edited occurrences |
| cursor | JSON: the delta link, the server time of the last change seen, the calendar's windows, and which series each occurrence id belongs to |

**Fields.** Title, description (as text), place (`location`, else the first of `locations`),
start, end, all-day and the zone are read and written. Mosaic keeps three extended properties of
its own, in one fixed property set: `MosaicUid`, `MosaicMeetingUrl` (the meeting link) and
`MosaicTimeZone`. Everything else of the event (reminders, categories, body formatting, ...) is
left as it is: an update sends only the fields that changed.

**Time zones** (`zones.rs`). Outlook names zones the Windows way, and one Windows name stands for
several IANA zones. Mosaic writes the IANA name it used into `MosaicTimeZone` and reads it back
while the event's Windows name is still that zone's; otherwise it maps the Windows name with
CLDR's table. Two IANA zones with the same Windows name count as the same zone, so a write read
back as a sibling zone is no change (A16).

**Repetition.** Graph's `recurrence` is read into a rule; Mosaic expands the rule and matches
**every** instance Graph lists (occurrences and exceptions) against its own expansion. If one
doesn't match, the series is `unsupported_recurrence` (read-only), so a skipped occurrence is
never derived from a rule that doesn't match. A skipped occurrence is one the expansion has and
Graph doesn't list. `firstDayOfWeek` is always sent (`monday` without a `WKST`); `WKST=MO` and
none read as equal (A28). An `UNTIL` is written as a date. A rule Outlook can't hold is refused
before anything is sent ("Outlook can't repeat an event this way").

**Read-only reasons.** The scheduling rules of [Read-only events](#read-only-events): an
organizer that is not one of the account's addresses (or `isOrganizer: false` without one), and
attendees. Also `cancelled`, `malformed`, `unreadable`, `unknown_timezone`, a calendar read-only
on the server, and `series_times_fixed`: a series with edited or skipped occurrences, whose times
and rule Mosaic doesn't change, because Outlook would drop the exceptions and bring the skipped
occurrences back (A13). Its title, notes, place and link, its single occurrences and Trash stay
open. Detached occurrences (an occurrence Graph lists without its master) are ignored.

### Change detection

Each calendar has fixed windows, set when it is listed completely (`cursor::windows`): its delta
covers `[today − 90 days, today + 2 years]`, and a series' instances are listed up to
`today + 5 years` (the **horizon**), to its first instant (00:00 UTC), where Mosaic's own
expansion of the rule stops too. When the delta window ends less than a year ahead, the cursor
is dropped and the next pass lists the calendar completely: about once a year.

**A pass with a cursor** follows the calendar's `calendarView/delta` from its delta link
(A10), asks `/events` for everything modified since the last change seen, minus 5 minutes, at any
time (A11, A29), and fetches every item either named, whole: the master or single event, its
instances up to the horizon, and its exceptions. Occurrences are mapped to their series by the
cursor's occurrence map, or by a fresh lookup.

**Without a cursor** (`Full`), the calendar is listed completely by `/events` (A9) and
cross-checked against a fresh delta: a series the delta names that the listing lacks makes the
listing `Incomplete` ("Outlook's list of the calendar's events left out an event it reported
elsewhere; nothing was concluded"), so nothing is deleted from a list that can't be vouched for.
At most 50 000 events per calendar, 50 per page, 32 MB of items per answer to the engine.

**The located check.** Nothing is concluded deleted from a windowed answer. Every conclusion
rests on the calendar's **anchor** for an event of the same type: once per calendar per pass,
another event the pass has just seen in that calendar's delta or listing (or a known one) must
answer `/calendar` with exactly that calendar's id (A31). The event under check never anchors
its own calendar. With a passing anchor, an item counts as removed from a calendar **only**
when:

- (a) Graph answers 404 for it by id everywhere (`/me/events/{id}`);
- (b) its `/me/events/{id}/calendar` answers an id that equals another calendar's id from this
  pass's complete calendar list (moved to another calendar); or
- (c) its `/calendar` answers 404 with `ErrorItemNotFound` (assumed for an event in Deleted
  Items, A23),

and as present only when `/calendar` answers exactly this calendar. A failed anchor makes every
check in that calendar **inconclusive**, whatever `/calendar` answers; so does any other answer:
that calendar fails for the pass with "Outlook answered in a way Mosaic doesn't recognise",
nothing is concluded, and a check before a write never turns into `NotFound`. When no other
known item of the needed type exists in the calendar, the calendar's complete `/events` id
listing decides instead: present if it holds the item, removed if it doesn't.

An item the pass didn't see in the calendar's own delta or listing (the series of a removed
occurrence, every series read again after a removal the occurrence map doesn't know, and the
engine's read-back after a write) is located this way before its content counts, because a
calendar-scoped `GET` may answer for an event that is in another calendar or in Deleted Items
(A23). A series with more instances up to the horizon than Mosaic reads is read-only
(`unsupported_recurrence`), and no skipped occurrence is derived from the instances it got.

### Writing

Every decision that a change can't be sent (`Unsendable`) is taken by the codec **before any
request**, so a provider error `Unsendable` from `create` or `update` means nothing was sent:
a rule Outlook can't hold (including, until A32 is checked, a monthly series on the 29th, 30th
or 31st and a yearly one on 29 February, created or changed in Mosaic), a change of the meeting
link ("Outlook's meeting link can't be changed here"), a change beyond the horizon ("Outlook
events can be changed in Mosaic up to five years ahead"), new times for a series whose times are
fixed, or a change of an event Mosaic reads as read-only ("Mosaic can't change this event as
Outlook holds it"; the engine plans none, so this is only a backstop).

- **Every write is calendar-scoped and conditional**: `If-Match` with the item's `@odata.etag`.
  Before an update or a delete, the item is located in its calendar and its version recomputed
  with the stored version's own horizon: an item gone from the calendar is `NotFound` (nothing
  is written into Deleted Items or another calendar), an item that changed is a `Conflict`, and
  an inconclusive answer fails the calendar's queued writes for the pass.
- **Create** first looks for an event with the same `MosaicUid` in the calendar (A8); one found
  is a `Conflict` naming it. Otherwise it POSTs the whole event with Mosaic's properties and a
  `transactionId` derived from the UID (A7). A **new** series is posted without its skipped and
  edited occurrences; the engine's read-back sees that there is more to send, and the next pass
  sends them as an update. A series **created again** (removed in Outlook while Mosaic had a
  change of it) is read back with its instances right after the POST, and each skipped or
  edited occurrence is deleted or patched, conditionally; if that stops half way, the next pass
  finds the series by its UID and sends the rest.
- **Update** sends a PATCH of the changed fields of the master, then the operations on single
  occurrences (delete a skipped one, patch an edited one), each located by a fresh listing.
- **Delete** of a series or single event: `DELETE` with `If-Match`, then the located check (A15).
- A skipped occurrence can't be brought back through Graph (A25): an un-skip made in Mosaic is
  not sent to Outlook.

### The first-run gate

In this first version, switching an Outlook calendar on in Settings (in the setup and on the
card) also switches **Read-only in Mosaic** on (`sync_set_calendar(id, enabled: true,
read_only: true)`), with the note: "Outlook calendars start read-only in Mosaic. Mosaic's
Outlook support has not yet been checked against a real Microsoft account. Leave this on until
the checks in Connect a calendar › Outlook › Before Mosaic changes an Outlook calendar have
passed." The person can switch it off. It is in the app's interface only; account and calendar
setup are app-only, so no other path switches a calendar on. It goes once the owner's first run
(step 8 of [Outlook: first run additions](#outlook-first-run-additions)) has passed and A15, A18
and A23 are marked verified.

### Outlook: what is assumed and not verified

Each assumption is data in `microsoft/` (`Service::microsoft()`, `GRAPH_ERRORS`, the AADSTS
table, the `$select` and `Prefer` constants), so a correction is a changed line and its test.
For anything not listed, the careful default applies: the pass stops, the account waits, and
nothing is concluded. **All 32 are unverified.**

| # | Assumed | If it is wrong | First run checks |
| --- | --- | --- | --- |
| A1 | Authorize and token are at `https://login.microsoftonline.com/{tenant}/oauth2/v2.0/...`; a public client sends no secret; PKCE S256 is accepted. | The sign-in fails at the exchange with a fixed sentence. | step 1 |
| A2 | A "Mobile and desktop" redirect `http://127.0.0.1` matches any port. | AADSTS50011 in the browser, and the sign-in times out. | step 1 |
| A3 | Token errors carry numeric `error_codes`; redirects carry an `error_description` starting `AADSTS<n>`; the codes mean what the table above says. | The generic sentence is shown. | steps 7, 10 |
| A4 | `scope` names the granted scopes with or without the resource prefix, in any case, without `offline_access`. | The sign-in is refused as not granted. | step 1 |
| A5 | Every renewal returns a new refresh token; the old one may stop working after use; refresh tokens end after about 90 days without use (700082). | The token slot handles both. | step 7 |
| A6 | `PATCH` and `DELETE` honour `If-Match` with `@odata.etag`; a stale one gets 412 or 409 `ErrorIrresolvableConflict`. | The check before writing still catches everything but a race of milliseconds. | step 6 |
| A7 | `transactionId` makes Graph refuse or merge a repeated POST for a while. | The `MosaicUid` lookup is what is relied on. | — |
| A8 | Extended properties can be set on create, read with `$expand`, and filtered with `Any(...)` within a calendar. | Creates can't be made idempotent: stop at the first run. | step 3 |
| A9 | The calendar's `/events` lists every master and single for all time; every series named by the delta baseline is in it. | `Full` is `Incomplete` (cross-check), so the pass fails safely rather than deleting. | step 9 |
| A10 | `calendarView/delta` reports instance changes and removals in its window, pages, ends with a `deltaLink`, and expires with 410. | Changes arrive late (the filter and the rebuild still catch them), or calendars show "cannot read changes". | step 9 |
| A11 | `$filter=lastModifiedDateTime ge ..` works on `/events`, and the field moves on every change of a master or single. | Changes outside the delta window wait for the yearly rebuild. | step 5 |
| A12 | Unknown whether a master's `changeKey` moves when an occurrence is edited or deleted. | Only the cost of the fallback changes. | step 5 |
| A13 | Changing a series' times or rule drops its exceptions and restores deleted occurrences. Mosaic never does it on such a series. | Nothing; the lock may just be stricter than needed. | — |
| A14 | `outlook.timezone="UTC"` gives timed events in UTC and all-day events at midnight; `outlook.body-content-type="text"` converts the same way every time. | All-day events read as `malformed`, or descriptions show conflicts after writes. | steps 3, 4 |
| A15 | `DELETE` and deletion in Outlook move an event to Deleted Items, where it still answers by its immutable id. | The located check also covers a hard delete (404). | step 8 |
| A16 | `timeZone` on write accepts Windows names (and IANA names); CLDR maps the main zone; `MosaicTimeZone` round-trips. | A time edit reads back as another IANA name of the same Windows zone; compared as equal; no conflict. | step 3 |
| A17 | 429 and 503 carry `Retry-After`; concurrent requests per mailbox are limited. | Mosaic's own waits apply. | — |
| A18 | Immutable ids survive moves between calendars and to Deleted Items. | A moved event reads as deleted and new (which the located check expects anyway). | step 8 |
| A19 | `/me` gives `id`, `mail` and `userPrincipalName` with `User.Read`; `id` is stable. | Connecting fails, or signing in again refuses the same account. | steps 2, 7 |
| A20 | A tenant that requires admin consent shows its own page, or redirects with 65001/90094/90095. | Either way the person sees the admin-approval text. | step 10 |
| A21 | Users may register apps in their tenant (often switched off at work); personal accounts can register one too. | The owner needs an administrator. | — |
| A22 | Calendars expose `canEdit` and `hexColor`; holidays and birthdays are `canEdit: false`. | Writes to them are refused, per event. | step 3 |
| A23 | `GET /me/events/{id}/calendar` returns the calendar the event is in, with the same id that `/me/calendars` lists under `IdType="ImmutableId"`. For an event in Deleted Items it answers 404 with `ErrorItemNotFound` (a guess, in one constant). `GET /me/events/{id}` answers 404 only for an event gone from the mailbox. A calendar-scoped `GET /me/calendars/{cal}/events/{id}` may or may not answer 404 for an event outside that calendar. | **Fails closed.** Another id form, 404 everywhere, 404 for one event type, or another listed calendar's id for every event makes the anchor fail, so the calendar fails each pass: nothing is deleted, nothing is created, and edits wait. A different 404 code makes removals inconclusive (the same). A calendar-scoped read that answers anyway changes nothing: what the pass didn't see in the calendar's own listing is located first. The only undetectable case, Graph naming another listed calendar wrongly for some events but not for the anchor, is for the first-run gate. | step 8 |
| A24 | A client can't set `iCalUId`; Graph generates it. | If it can, the `MosaicUid` property is still used (harmless). | — |
| A25 | A deleted occurrence can't be brought back through Graph. | Un-skipping could be supported later. | — |
| A26 | Microsoft has no endpoint for an app to end its own grant (`revokeSignInSessions` ends every session of the user and is not used). | The removal notice is more pessimistic than needed. | step 7 |
| A27 | Outlook doesn't show single-value extended properties. | The meeting link added in Mosaic may show somewhere; harmless. | step 3 |
| A28 | `firstDayOfWeek` defaults to `sunday` when not sent, and `originalStart` of occurrences is the exact original start in UTC. | Covered by "every instance must match" (the series turns read-only rather than wrong). | steps 3, 5 |
| A29 | Responses carry a `Date` header, and `lastModifiedDateTime` uses server time. | `since` falls back to the largest `lastModifiedDateTime` seen; the 5-minute overlap absorbs skew. | — |
| A30 | A deleted or unshared calendar answers 404 or 403 on its delta, listing and instances, and disappears from `/me/calendars`. | It fails each pass with the sentence until the next calendar listing marks it missing. | step 11 |
| A31 | An event the pass just saw in a calendar's delta or listing answers `/calendar` with that calendar (the anchor's premise), and `$top=1` on `/events` works. | The anchor fails and so does the calendar (safe; visible). | step 8 |
| A32 | How Outlook repeats a monthly series on the 29th, 30th or 31st in a shorter month, and a yearly one on 29 February in other years (it may move them to the month's last day, where Mosaic skips the month). | Not relied on: Mosaic doesn't create or change such a series ("Outlook can't repeat an event this way"). One read from Outlook still reads; if Outlook lists an occurrence Mosaic's rule doesn't have, the series is read-only (`unsupported_recurrence`). | step 3 |

## Storage and compatibility

Everything is in the vault's `.mosaic/planner.sqlite3`, in tables of sync's own:

| Table | Holds |
| --- | --- |
| `sync_meta` | The sync schema version (1) and the vault id sync was set up in. |
| `sync_accounts` | Accounts: provider (`caldav`, `google`, `microsoft`), name, settings JSON, status (`active`, `needs_credentials`, `needs_setup`, `disabled`), failure count, wait-until, last result. |
| `sync_calendars` | Calendars: remote id, name, colour, switches, cursor, last result, held-back deletions and their approval. |
| `sync_links` | One row per remote series: calendar, UID, event id, remote id, version, payload, base, state (`synced`, `pending_create`, `gone`), read-only reason. |
| `sync_outbox` | The outbound queue: event id, attempts, last error, next attempt. For a new event the server refuses, `attempts` is the count of refusals running (see [Google's calendars](#googles-calendars)). A change the service can't take is marked in the entry itself (see [A change the service can't take](#a-change-the-service-cant-take)). |
| `sync_conflicts` | Versions that sync replaced. Open ones are kept until restored or dismissed; of the resolved ones the newest 200 (`SYNC_RESOLVED_CONFLICT_LIMIT`). |
| `sync_log` | The newest 5000 entries (`SYNC_LOG_LIMIT`): every write to the server (`push_create`, `push_update`, `push_delete`, with `ok`, `failed` or `conflict`), every change or deletion pulled into an existing event (`pull_update`, `pull_delete`, `pull_restore`), every `conflict` and `guard` decision, and account and calendar failures, each with event title, event time and result. Events merely added from the server are not logged (a first import would push everything else out). No addresses, no user names, no secrets. |

**The planner schema version is not raised** (`user_version` stays 7). The tables are created
the first time an account is connected; a vault that never had one contains nothing of sync.
The released Mosaic 1.2.0 opens a planner when the version is 7 and the integrity check
passes, and reads and writes only its own tables, so it keeps working on a vault that syncs.
This was checked with the 1.2.0 command-line tool built from its tag (it opened the vault,
listed, edited, trashed, created and exported events) and is held by tests that compare every
table, index and trigger with a vault that never synced (`tests/compatibility.rs`).

**What an older Mosaic shows and does.** Synced events look like ordinary events there, all
editable. The outbound queue is filled by SQLite **triggers** on `events` and
`event_exceptions` (insert, update and delete), in the same transaction as the change, so edits
made by an older Mosaic are queued too and sent by the next pass of a current one. The triggers
are put back whenever a current Mosaic opens the planner and finds one missing (SQLite drops a
table's triggers with the table, which a later rebuild of `events` would do). An older Mosaic's edit to a
read-only event is put back at that pass and kept as a conflict record. Events created in an
older Mosaic are local.

Sync has its own version (`sync_meta.version`). A Mosaic that finds a newer one refuses to
sync and to read sync data, and otherwise behaves like a Mosaic from before sync.

Google accounts added no table and no column: an account's provider and settings were already
free-form, "cannot read changes" is worked out from the log, and the planner's version is
still 7. A change the service can't take is marked in columns `sync_outbox` already had; see
[Known limits](#known-limits) for what an older Mosaic does with the marker and with
`series_times_fixed`. The one change to a table is the list of statuses `sync_accounts` allows, which now
includes `needs_setup`. No released Mosaic has created that table, so there is no vault with
the shorter list outside a development build of this branch, and nothing migrates the table
(`CREATE TABLE IF NOT EXISTS` leaves an existing one as it is). In such a vault a Google
account that needs setting up cannot store that state: the pass ends with an error that says
the database was made by an earlier development build, the failure and the wait before the
next pass are recorded all the same, and the account syncs normally again once the setup is
done. Listing the calendars of such an account reports the same error and changes nothing.

**Backups.** A backup bundle contains the planner database and therefore the accounts (server
address and user name, or Google address and OAuth client id; no password, no token, no client
secret), the links with the events' original text, the queue and the log. A restored vault does not sync until told to; see [Copies of a vault](#copies-of-a-vault).
That holds wherever the vault is restored, also to the folder the original was in. Copying an
old `planner.sqlite3` over the current one by hand (not a restore) is not detected: the next pass then treats the
vault like a device that was away, which is safe by the conflict rules but can produce many
conflict records.

**Removing an account** (`calendar_sync::remove_account`) deletes its rows (calendars, links,
queue entries and conflicts, each deleted by name; the planner's connections also have foreign
keys switched on) and its Keychain entry and changes nothing on the server. Its events stay in Mosaic as local events, or go to
Mosaic's Trash if asked. A Google account is removed with `Google::remove_account`, which does
the same and then asks Google to revoke the sign-in.

## Secrets

Passwords are stored with the `SecretStore` that calendar subscriptions use (the macOS
Keychain, the same service as feed links, `com.mosaic.calendar-subscription`; `MemorySecrets`
in tests), under the account name `calsync-<account id>`. They
are not in the database, the settings JSON, the log, reports, errors or `Debug` output; a test
scans all of those, and the database file, for the test password and its Base64 forms. An
address with a user name or password in it is refused before anything is sent.

A Google account has no password. Its refresh token is under the same name
(`calsync-<account id>`), and the secret of the owner's OAuth client under
`calsync-oauth-google-<hash of the client id>`; access tokens are in memory only. See
[Signing in with OAuth](#signing-in-with-oauth) for what is kept out of where, and its test.

An Outlook account's refresh token is under the same name too. Its registration has no secret:
the client id and tenant are in the app's settings and the account's settings JSON, and nothing
of the client is in the Keychain. Access tokens are in memory only.
`no_secret_of_an_outlook_sign_in_is_anywhere_but_the_keychain` scans the database, the log, the
reports, errors and `Debug` output for every token, code and verifier of a sign-in.

**A secret that is not in the Keychain** (the vault was opened on another Mac, or the entry was
removed) is not a failed pass. `SecretStore::find` tells the two cases apart: `Ok(None)` only
when the Keychain confirmed there is no such entry, `Err` when it couldn't be read (locked,
interaction not allowed, the unlock prompt cancelled, `security` couldn't start). `caldav::open`
and `Google::open` are what a pass starts with. They only read: they give the provider, or an
`engine::NoSecret` that stands in for it and fails every request before anything is sent, and
the engine ends the pass as it ends one for that failure, so a dry run and a vault copy record
nothing:

- **Confirmed missing** (`NoSecret::Missing`, `ProviderError::SecretMissing`): an `active` or
  `needs_setup` account goes to `needs_credentials` with a sentence as its `status_detail`
  (`caldav::PASSWORD_MISSING`, `google::SIGN_IN_MISSING`, `google::CLIENT_MISSING`; the client
  comes first, since signing in again needs it). No request is made, no failure is counted, no
  wait is set, and one line goes to the sync log. `update_password` and `reauthorize` bring
  the account back as it is: same id, calendars, links and cursors, so nothing is imported
  twice. A later pass of an account that already waits this way (the timer's, every
  interval) writes nothing and logs nothing, except that when another secret is missing now
  its sentence takes the old one's place (a Google client set up again, with the sign-in still
  to do, says "sign in again"; `SyncProvider::missing_secret`).
- **Couldn't be read** (`NoSecret::Unreadable`): the pass fails as `ProviderError::Keychain`,
  with a failure counted and the usual wait, and the account's state is left as it is. The
  app's next pass reads the Keychain again: the timer's, at least [`INTERVAL`](#when-a-pass-runs)
  (15 minutes) after the failed pass started and once the wait is over, or at once on **Sync
  now**. Nobody has to enter anything.
- **Back again**: an account that waits for credentials only because of one of the three
  sentences above (`engine::waits_for_missing_secret`) stays on the timer. Its pass reads the
  Keychain and asks no server; when the secret is there again (the Keychain restored from a
  backup, say), the engine is started `with_secret_read`, puts the account back to `active`
  with a line in the log ("the account's sign-in is in this Mac's Keychain again"), and the
  pass runs. A sign-in the server refused is not this: it waits for the person.

The macOS store reads with `security find-generic-password … -w`. `security` exits with the
low byte of the `OSStatus` it failed with, so `errSecItemNotFound` (-25300) is exit status 44;
that exit status, and only it, is read as "not there" (`ITEM_NOT_FOUND_EXIT`). Every other
failure (`errSecInteractionNotAllowed` → 36, `errSecUserCanceled` → 128, `errSecAuthFailed` → 51,
a locked or missing keychain) is a read that failed. **Not verified on a Mac** from where this
was built (it follows from how `security` reports errors and is what scripts that use it
check); step 17 of [Calendar accounts, by hand](NATIVE_SMOKE.md#calendar-accounts-by-hand)
checks it. If it is wrong, a missing entry shows as "the account's sign-in couldn't be read
from or saved in the Keychain" after every pass instead of **Needs your password**: nothing
is lost, and Reconnect still works.

The Keychain is written by `/usr/bin/security -i` with the command, and with it the secret, on
the tool's standard input. A secret is never a command-line argument, which other programs on
the computer could read from the process list. (Checked for this step; it was already so.)

## Network

The CalDAV client follows the rules of calendar subscriptions and reuses their code
(`http::manual_redirect_client`, `ensure_reachable`, `read_capped`):

- HTTPS only. A redirect from HTTPS to HTTP is refused.
- Only **public addresses**. Loopback, private (10/8, 192.168/16, ...), link-local and similar
  addresses are refused, as for feeds. **A calendar server on the local network (a Nextcloud at
  home without a public address) can't be connected.** This is a decision, not an oversight:
  it keeps a web page or a note from steering Mosaic to devices on the LAN.
- Requests go only to hosts of the site the account was connected with: the same host, a
  sub- or parent domain, or a sibling under a common parent of at least two labels that is not
  a domain unrelated organisations register under (a country's second level such as `co.uk`,
  or a hosting domain such as `github.io`; a short built-in list, see
  [Known limits](#known-limits)). A Google account is stricter: two exact origins and nothing
  else, see [Where a Google account's requests go](#where-a-google-accounts-requests-go). So is
  an Outlook account: see
  [Where an Outlook account's requests go](#where-an-outlook-accounts-requests-go).
- The only connections Mosaic accepts are to the sign-in listener on `127.0.0.1`, while a
  sign-in is waiting for the browser.
- Redirects are followed by hand, at most 5, for `GET`, `PROPFIND` and `REPORT` only, each hop
  checked like the first.
- 30 seconds per request; answers over 10 MB are refused; XML with a DTD is refused, so no
  entity is expanded; at most 50 000 items per calendar and 200 pages per report.

## API for the app

Besides `SyncEngine`, the CalDAV functions, `Google` and `Microsoft`, on `PlannerService`:

| | |
| --- | --- |
| `sync_accounts`, `sync_calendars(account)` | Lists. |
| `sync_set_calendar(id, enabled, read_only)` | Switch a calendar on or off, or read-only. |
| `sync_update_account`, `sync_set_account_status` | Rename, switch off or on. |
| `sync_event_infos`, `sync_event_info(event)` | Which events are synced, where, pending or not, and why read-only. |
| `sync_create_event_in_calendar(input, calendar)`, `sync_move_event_to_calendar(event, calendar, edit)` | The only ways a local event gets uploaded. With `edit` (an `UpdateEvent`), the event is rewritten and moved in one transaction: a refused move saves nothing of the edit, and a refused edit (a stale `expected_revision` included) moves nothing. |
| `sync_confirm_deletions(calendar, seen_at, seen_deletions)` | Approve the held-back deletions of the report that was shown; refused when another report waits now. |
| `sync_relist_calendar(calendar)` | List a calendar from the start at its next pass (offered when `cannot_read_changes`). |
| `sync_conflicts(include_resolved)`, `sync_restore_conflict`, `sync_dismiss_conflict` | Conflict records. |
| `sync_log(before_id, limit)` | The log, newest first, in pages. |
| `SyncEngine::plan(account)`, `SyncEngine::preview(account, calendars)` | Dry runs: of the calendars that are on, or of named ones before they are. |
| `sync_has_outbound_work`, `sync_outbound_accounts` | Whether a pass has something to send now, and for which accounts. |
| `sync_vault_is_copy`, `sync_in_home_vault`, `sync_adopt_vault` | Copies of a vault. |

Report and record types derive `specta::Type` under the `specta` feature.

### For the app: Google accounts

What the Tauri commands take from the core (`src-tauri/src/calendar_sync/service.rs`). The
`mosaic` command and the MCP server have no part in it: see [The app](#the-app).

| Step | Call | Notes |
| --- | --- | --- |
| Enter the client | `OAuthClient::from_file(text)` or `OAuthClient { id, secret }`, then `Google::save_client` | The app keeps the **client id** in its settings; the secret is only in the Keychain. `has_client(id)` says whether it is there, `forget_client(id)` removes it. |
| Start a sign-in | `Google::begin_sign_in(client_id)` → `PendingSignIn` | Open `url()` in the system browser (the one new capability the host needs). Never log or store the address. Keep `canceller()` for a Cancel button. |
| Connect | `Google::connect(planner, sign_in, ConnectRequest { name, address, default_timezone })` → account and calendars | Waits up to five minutes for the browser. Calendars come switched off; show `SyncEngine::preview` before switching one on, as for CalDAV. |
| Sign in again | `Google::reauthorize(planner, sign_in, account_id)` | For `needs_credentials`, or after the client was replaced. |
| Sync | `Google::open(&account)`, then `SyncEngine::new(planner, &provider).with_secret_read()`, or `SyncEngine::new(planner, &no_secret)` | One `Google` per process shares the access tokens (`Google::new` uses the process-wide cache). `open` only reads: it gives `Err(NoSecret)` when the Keychain confirms the client secret or the sign-in is missing (the pass then makes the account `needs_credentials`, with nothing sent) or can't be read (the pass fails with the usual wait). `Google::missing(&account)` says which secret is missing. See [Secrets](#secrets). |
| Remove | `Google::remove_account(planner, account_id, trash_events)` → `bool` | `false`: say that Google didn't confirm and that access can be removed in the Google account. |
| List again | `PlannerService::sync_relist_calendar(calendar_id)` | Offer when `SyncCalendar::cannot_read_changes`. |

States to show: `SyncAccountStatus::NeedsCredentials` ("sign in again", leads to
`reauthorize`), `SyncAccountStatus::NeedsSetup` with `status_detail` (it is retried by itself;
offer "Try now"), `SyncOutcome::NeedsSetup { problem, message, retry_at }`,
`SyncCalendar::cannot_read_changes`, and an account whose status this Mosaic doesn't know,
which reads as `disabled`.

Sentences the core produces, to show as they are:

- From a sign-in (`SignInError`): "enter the OAuth client id and secret in Settings first";
  'this is not the file of a "Desktop app" OAuth client'; "the sign-in was cancelled"; "the
  sign-in wasn't finished within five minutes; start it again"; "access was refused in the
  browser"; "the sign-in was not completed in the browser"; "Calendar access was not granted";
  "the sign-in didn't include permission to stay signed in; start it again"; "the OAuth client
  id or secret was refused; check them in Settings"; "the sign-in service refused the sign-in;
  start it again"; "the sign-in service refused the request"; "the sign-in service is busy; try
  again later"; "the sign-in service couldn't be reached"; "couldn't open a local port for the
  sign-in to return to"; "the sign-in settings are invalid".
- From `connect` and `reauthorize`: "enter the account's Google address"; "That is a different
  Google account"; and any sentence a pass can end with.
- As an account's `status_detail` when its secret is not in the Keychain: "the Google sign-in
  client this account signed in with is not in this Mac's Keychain; set the client up again,
  then sign in again"; "this calendar account's sign-in is not in this Mac's Keychain; sign in
  again"; and for a password account "this calendar account's password is not in this Mac's
  Keychain; enter it again".
- From a pass: "Enable the CalDAV API and the Google Calendar API in your Google Cloud
  project"; "Calendar access was not
  granted"; "the OAuth client id or secret was refused; check them in Settings"; "the calendar
  server refused the request"; "the calendar server is busy"; "the calendar server refused to
  say what changed" (per calendar); "the account's sign-in couldn't be read from or saved in
  the Keychain".

`sync_has_outbound_work` counts `active` accounts only: an account that needs setting up is
picked up by the timer, not by an edit.

### For the app: Outlook accounts

| Step | Call | Notes |
| --- | --- | --- |
| Enter the registration | `microsoft::client_id(text)`, `microsoft::tenant(text)` | Both validated; the app keeps them in its settings. Nothing goes to the Keychain. |
| Start a sign-in | `Microsoft::begin_sign_in(client_id, tenant)` → `PendingSignIn` | As for Google: open `url()` in the system browser, never log or store it. |
| Connect | `Microsoft::connect(planner, sign_in, ConnectRequest { name, default_timezone })` → account and calendars | Microsoft names the account (`/me`); there is no address to enter. |
| Sign in again | `Microsoft::reauthorize(planner, sign_in, account_id)` | Refuses another Microsoft account. |
| Sync | `Microsoft::open(&account)`, then the engine as for Google | `missing(&account)` says when the sign-in is not in the Keychain. |
| Remove | `Microsoft::remove_account(planner, account_id, trash_events)` → the notice to show | Sends nothing (A26). |

Sentences: `CLIENT_MISSING`, `CLIENT_ID_INVALID`, `TENANT_INVALID`, `DIFFERENT_ACCOUNT`,
`REMOVED`, the AADSTS sentences of
[How Microsoft's refusals are read](#how-microsofts-refusals-are-read), and those of a pass.

## What is not built

- Any MCP tool or CLI command for sync: on purpose, see [The app](#the-app).
- Outlook: national clouds (Microsoft's US government and China clouds), on-premises Exchange,
  calendars shared with the account (they are read-only), and the owner-of-a-shared-calendar
  rule.
- Servers on the local network or over plain HTTP; client certificates; Digest authentication;
  DNS `SRV`/`TXT` discovery.
- Editing events with attendees, also as their organizer; answering invitations.
- Moving an event between two synced calendars, or from a synced calendar back to local.
- Creating, renaming or deleting calendars on the server.
- Tasks (`VTODO`), alarms as Mosaic reminders, attachments, Mosaic participants as
  attendees.
- "Cancel this and following" on a whole series archives it in Mosaic, which sync does not
  send. Trash it to delete it on the server.

## Known limits

Things that are known, decided and not done, with the reason.

- **A vault opened in a Mosaic from before these markers.** No shipped provider refuses a
  change as one it can't take, or reports `series_times_fixed`, yet, so no vault has either
  today. Once one does, an older Mosaic that opens the vault:
  - shows an event whose change the service couldn't take as "A change made in Mosaic is
    waiting to be sent", for good: it reads the marker as a retry planned for the year 9999,
    and it has no `unsendable` to say otherwise;
  - never sends any further edit made to that event in it: its triggers add a queue entry only
    when there is none, so the entry stays marked;
  - loses nothing: when the vault is next opened in this version, the event's changed state
    wakes the entry and the change is tried again;
  - treats a series whose times are fixed as read-only altogether, and puts back a queued edit
    of it, title included, at its next pass, keeping it as a `read_only_local_change` conflict
    record to restore here.

- **Servers whose ETags `If-Match` doesn't accept** (weak ETags in listings). Their events can
  be read but not changed: the first edit of each is refused, put back, kept as a conflict
  record, and the event is read-only (`conditional_writes_refused`) until it changes on the
  server. An unconditional write would be the only way to change such an event, and Mosaic
  never sends one.
- **A single refused write is taken at its word.** If a server answers 412 once by mistake for
  an item that did not change, that event is read-only until its next change on the server.
  The alternative, retrying, is what made such a server loop at every pass.
- **Which hosts belong to one site** is decided by a simple rule and a short list of shared
  suffixes, not by the public suffix list, which Mosaic doesn't carry. (`web.de`, which looks
  like a country's second level and is one calendar service, is listed as an exception.) Under a shared suffix
  that is not on the list, two unrelated hosts directly below it count as one site. What this
  rule guards: a server's answer steering requests (with the password) to another host. An
  account's own host is always the one the person entered.
- **A time zone definition is right for the years it was written for.** It is not rewritten
  later: an event Mosaic created in 2026 in a zone without a statable rule (Morocco, Egypt)
  has a definition that ends in 2036, and a definition written before a country changes its
  rules keeps the old ones. Mosaic itself reads its items by the zone's name and is not
  affected; programs that go by the definition are. The cap on single changes is described
  under [Writing an item](#the-caldav-provider).
- **A server that reports changed items without ETags** has them downloaded again in every
  answer. With more than 32 MB of such items changed at once, the pass can't make progress
  and fails for that calendar with "the calendar's changes didn't come to an end". The same
  happens with a server that shows an item under another version in every answer. After
  such a pass the account waits (1 minute, doubling, at most 6 hours) before the next.
- **Open conflict records are never removed** on their own, however many there are: each is a
  version of an event the person has not decided about.
- **"This and following" done by a Mosaic that has that command but not sync** (no released
  version: 1.2.0 has neither) would shorten the synced series, which a current Mosaic then
  sends, while the new series it made is an ordinary local event that nothing connects to the
  calendar. Other devices would lose the later occurrences until the person moves the new
  series into the calendar. A current Mosaic links the new series itself.
- **An item named like a new event's file but holding something else** (the address
  `<uid>.ics` is taken by an item with another identity) is treated like "the calendar
  already has this event": the new event stays in Mosaic only.
- **A zone the item already named is never given a definition by Mosaic**, even when the
  program that wrote the item left it out.
- **Everything about Google is assumed.** See
  [Google: what is assumed and not verified](#google-what-is-assumed-and-not-verified).
- **A Google account whose principal was `typed`** is checked less strictly when it is signed
  in again (see [Connecting](#connecting)).
- **One renewal at a time holds per process.** The app and the `mosaic` command each renew a
  Google account's access token on their own. If Google replaced the refresh token at a
  renewal (it is not known to), the two could overwrite each other's Keychain entry; the loser
  would then be asked to sign in again.
- **A refused write without a reason stops the pass** at a Google account and makes the event
  wait 15 minutes. An event Google refuses for good that way is tried again and again, at that
  pace, and each try costs the rest of that pass.
- **Everything about Outlook is assumed**, and every Outlook calendar starts read-only in
  Mosaic. See [Outlook: what is assumed and not verified](#outlook-what-is-assumed-and-not-verified).
- **Outlook: a series with changed or skipped occurrences** (`series_times_fixed`) keeps its
  times and repetition in Mosaic: change them in Outlook. Its title, notes, place, link, single
  occurrences and Trash can be changed.
- **Outlook: a skipped occurrence can't be brought back** (A25). One brought back in Mosaic is
  not sent; Mosaic's version is kept under **Versions that sync replaced**, and the occurrence
  shows as skipped again.
- **Outlook: monthly series on the 29th, 30th or 31st, and yearly series on 29 February**, can't
  be created or changed in Mosaic in an Outlook calendar until it is known how Outlook repeats
  them in shorter months (A32): "Outlook can't repeat an event this way".
- **Outlook: the occurrences of a new series** (skipped or edited ones) go out with the second
  pass, not the first.
- **Outlook: five years ahead.** A series' occurrences are read up to five years ahead, and a
  change of an occurrence beyond that is refused ("Outlook events can be changed in Mosaic up to
  five years ahead").
- **Outlook: removals outside the delta window** (more than 90 days back or two years ahead) are
  found by the "modified since" query when Outlook moves `lastModifiedDateTime` (A11); otherwise
  they wait for the yearly complete listing.
- **Outlook: the yearly complete listing** reports no conflict for an item only when nothing new
  appears between the old and the new windows.
- **Outlook: a Keychain failure across a restart.** A renewed refresh token the Keychain refused
  is kept in memory and written later; if Mosaic quits before that, the next start needs a new
  sign-in.
- **Outlook: a Mosaic from before these markers** that opens the vault sees a change Outlook
  couldn't take as a retry planned for the year 9999 and never re-arms it (see the first limit).

## First run against a real account

None of this has met a real server. Do this once per service (iCloud, Fastmail, ...) before
connecting a calendar that matters, in Settings › Calendar accounts.

1. **Make a throwaway calendar** on the service ("Mosaic test") and put fifteen events in it
   from the service's own app: a plain one, an all-day one, a multi-day one, a weekly series
   with one occurrence moved and one deleted, an event in another time zone, one with an alarm,
   one with a place picked from the map, one with an invited guest (use a second address of
   your own), and seven more plain ones. The counts below take the series as one event; if the
   service shows its moved occurrence as an event of its own, there is one more everywhere,
   which changes no expected result.
2. **Connect with an app-specific password**, never the main one. Check that Mosaic lists the
   calendars with the right names and that shared or subscribed calendars show as read-only.
3. **Dry run first**: the step after connecting, "Choose calendars to sync", shows it. It
   must list the test events as additions and nothing else.
4. **Switch on only the test calendar** and sync. Compare each event with the service's app:
   times (especially across the next clock change), the moved and the deleted occurrence, the
   all-day event's days.
5. **Check the invitation**: it must be read-only in Mosaic with the reason shown.
6. **Edit in Mosaic**: retitle the plain event, move the series' start by an hour, skip one
   more occurrence. Sync. (If an edit comes back undone and the event turns read-only with
   "its calendar server doesn't accept the safe kind of change Mosaic makes", stop: this
   service's versions don't work with conditional writes, see [Known limits](#known-limits).) In the service's app, the changes must be there **and the alarm, the
   place and everything else you did not touch must be unchanged**. Look at the sync log: one
   `push_update` per edited event, nothing else.
7. **Check that no e-mail went out** to the guest address.
8. **Create** an event in the test calendar from Mosaic, in a time zone other than your own,
   sync, find it in the service's app **at the right time**, edit it there, sync, see the edit
   in Mosaic. Sync once more: the log must show nothing new. (An event created before the
   calendar's first sync goes out with the second pass, not the first.)
9. **Conflict**: change the same event's title in both places, sync. The service's title must
   win and Mosaic's must be offered as a conflict to restore.
10. **Delete** one event on each side (not the one with the guest: it is read-only in Mosaic),
    sync, and check Trash in Mosaic for the one deleted on the service. The calendar now has
    14 events: 15, one created in step 8, two deleted.
11. **Guard**: first add fifteen plain events named "Guard 1" to "Guard 15" on the service and
    sync: 29 events. Then delete twelve of the Guard events on the service at once: 12 is more
    than 10 and more than a fifth of 29, so the pass must stop and ask, deleting nothing.
    Confirm, sync, check the twelve are in Mosaic's Trash: 17 events are left. Then move 10 of
    them to Mosaic's Trash (any but the one with the guest): they are deleted on the service at
    the next sync **without** a question, because 10 is not more than 10 and 10 is not every
    event of the calendar. That holds only because the calendar keeps more than 10 events:
    trashing every event of a calendar that has 3 or more always asks first.
12. **Interrupt**: quit Mosaic (or cut the network) in the middle of a sync, start again, and
    check that nothing is doubled on either side.
13. **Password**: revoke the app-specific password. Mosaic must stop sending and ask for a
    new one (the account shows "Needs your password"), without losing an edit made meanwhile.
14. Only then switch on a real calendar, **read-only in Mosaic first** for a few days.
15. **The Mac's part** (once, on a Mac): the Keychain, a note window beside the Calendar,
    quitting during a sync and a locked Keychain left alone, steps 17 to 20 of
    [NATIVE_SMOKE.md](NATIVE_SMOKE.md#calendar-accounts-by-hand), with the account connected
    here.

If anything differs from this list, the sync log (**Recent sync activity** in the settings
section; `sync_log`) says what was sent. Things that
only a real server can show and that the tests therefore don't cover: the exact discovery
answers of each service, their ETag behaviour on `PUT`, how each rewrites an event on its own
after a write (which would show up as `server_changed_pushed_event` conflicts), their rate
limits, whether each accepts its own listed ETags in `If-Match`, and what each does with the
`VTIMEZONE` Mosaic writes for a new event.

## Outlook: first run additions

Do these as well for Outlook, on a throwaway calendar, before relying on an Outlook calendar.
Each names the assumptions it checks.

1. Sign in with a personal account and with a work account (A1, A2, A4).
2. Check that the stored account has your `/me` id and address (A19).
3. Make a test calendar with a weekly series (every two weeks, Mon/Wed/Fri) running across a
   clock change, with one moved and one deleted occurrence; an all-day event; an event in
   `Europe/Zurich` (or any zone that is not the main one of its Windows zone); and an event
   with an HTML body, a reminder and a category. Mosaic must derive exactly the one skipped
   occurrence and show the right times, and no series may turn read-only for its repetition
   without reason (A8, A14, A16, A22, A27, A28). Add a monthly series on the 31st and note on
   which day Outlook puts it in a 30-day month and in February (A32).
4. Retitle in Mosaic. In Outlook the body formatting, reminder and category are unchanged. Edit
   the Zurich event's time in Mosaic: it reads back as Zurich, with no conflict (A14, A16).
5. Edit and then delete one occurrence in Outlook. Mosaic shows both after the next pass (A11,
   A12, A28).
6. Change an event in Outlook, then in Mosaic before syncing: a conflict where Outlook's version
   wins (A6).
7. Remove the app's access in your account: Mosaic says "sign in again". Sign in as another
   account: refused. Sign in as the right one: everything is as before (A3, A5, A19, A26).
8. **The located check** (the gate: Outlook calendars stay read-only in Mosaic until this step
   passes). On a test calendar switched writable for the purpose:
   - after a pass, no calendar's line says "Last sync failed" with "Outlook answered in a way
     Mosaic doesn't recognise", and the sync log (Recent sync activity) has no failed
     `calendar` entry with it (the anchors passed: A23, A31);
   - delete an event in Outlook: it arrives as deleted in Mosaic;
   - move an event, and a repeating event, to another synced calendar in Outlook: each is in
     one calendar only in Mosaic;
   - edit in Mosaic an event you just deleted in Outlook: it is created again, not changed in
     Deleted Items;
   - look at Deleted Items in Outlook to confirm nothing was written there (A15, A18, A23).
9. Count the calendar's events in Outlook and in Mosaic. Leave Mosaic closed for more than a
   week, then sync: a complete listing that deletes nothing (A9, A10).
10. A work tenant that needs admin approval shows the sentence (A20).
11. Delete a test calendar in Outlook: Mosaic shows it as missing and its events stay (A30).
12. Try to change the times of the series from step 3: refused with the reason. Its title can be
    changed (A13).

Then mark what passed as verified in the table above, in the same change that removes the
first-run gate.

## The app

Everything below is in `src-tauri/src/calendar_sync*` and `ui/src`. **None of it has run in
the packaged app or against a real account**: the host's tests use the core's in-process
server and an in-memory Keychain, the UI's tests use the browser mock.

### Commands

Twenty-six Tauri commands, all named `calendar_sync_*`, registered in one block of
`src-tauri/src/lib.rs` and for the main window only: `src-tauri/src/surface.rs` lists every one
of them, the reads too, among the main window's commands, so a note window or quick capture is
refused each of them before it runs (a note window never shows the Calendar or Settings, so none
of its features needs one). Each is a few lines over
`service.rs`, which holds the rules and is what the tests call (a command that takes an
`AppHandle` can't be run on Tauri's test runtime).

| Command | Does |
| --- | --- |
| `calendar_sync_overview` | The account kinds and presets, the vault's accounts with their calendars, state, last pass, next retry, whether a pass runs and, for a Google account that waits to be signed in again, whether the client has to be set up first (`needs_client`); the copy-of-a-vault flag with the core's sentence; the OAuth client's id; open conflicts; whether a sign-in waits. |
| `calendar_sync_connect_caldav` | `caldav::connect`. The password comes in once and goes to the Keychain. Calendars come switched off. |
| `calendar_sync_update_password` | `caldav::update_password` for an account that needs one (refused by the server, or not in this Mac's Keychain), then a pass. |
| `calendar_sync_save_google_client`, `calendar_sync_forget_google_client` | The owner's OAuth client: `OAuthClient::from_file` or id and secret → `Google::save_client`; the id is kept in the app's settings (`calendar_sync_google_client_id`). Forgetting is refused while a Google account of the open vault uses it. |
| `calendar_sync_save_microsoft_client`, `calendar_sync_forget_microsoft_client` | The owner's Microsoft app registration: client id and tenant, validated, kept in the app's settings (`calendar_sync_microsoft_client_id`, `calendar_sync_microsoft_tenant`). No secret. Forgetting is refused while an Outlook account of the open vault uses it. |
| `calendar_sync_sign_in_google`, `calendar_sync_sign_in_microsoft`, `calendar_sync_cancel_sign_in`, `calendar_sync_reauthorize` | `begin_sign_in` → the host opens the address with the opener plugin's Rust API → `connect` or `reauthorize` (by the account's provider). One sign-in at a time, across Google and Microsoft. |
| `calendar_sync_preview` | `SyncEngine::preview` for named calendars: what a first pass would bring in. Writes nothing. |
| `calendar_sync_set_calendar` | On, off, read-only in Mosaic; asks for a pass when a calendar is switched on. |
| `calendar_sync_now` | Asks the scheduler for a pass of one account or of all, as a person's: it does not wait for Mosaic's own wait after a failed pass. |
| `calendar_sync_confirm_deletions`, `calendar_sync_relist_calendar` | The person's two decisions about a calendar; each asks for a pass. A confirmation carries the `at` and `deletions` of the report on the screen and is refused (`conflict`) when a pass has replaced it. When that happens while the dialog is open, or a confirmation is refused, the dialog stays where it is and shows the numbers that wait now (or that none wait) with focus on "Keep the events", and its Delete button ignores a click for a second after the numbers changed, so a click already on its way confirms nothing and lands on nothing else. |
| `calendar_sync_set_account_enabled`, `calendar_sync_remove_account`, `calendar_sync_adopt_vault` | Pause or resume; remove (keep or trash its events; a notice when Google didn't confirm the end of access, and always for Outlook, which has no way to end it); sync from a copy of a vault. |
| `calendar_sync_conflicts`, `calendar_sync_restore_conflict`, `calendar_sync_dismiss_conflict`, `calendar_sync_log`, `calendar_sync_event_infos` | Reads and the two answers to a conflict record. |
| `calendar_sync_create_event`, `calendar_sync_move_event` | `sync_create_event_in_calendar`, `sync_move_event_to_calendar`. The event editor sends its other edits with the move (`input`), so Save is one step: all of it, or nothing and the editor still holds the current revision. |

What crosses to the webview: `views.rs` types only. No password, token, code, verifier, state
or client secret is in any of them, in the `calendar-sync-changed` event (a vault session and
nothing else) or in an error; the sign-in address is opened by the host and never leaves it.
An account's `config` (the server's addresses) and a calendar's `remote_id` are left out too.
A password and a client file come in as a command argument, once; the form empties the field
before the request is sent. The webview's CSP and capabilities are unchanged.

Not for agents: there is no MCP tool and no `mosaic` command for calendar accounts, not even
a read-only status. Connecting, signing in, removing, confirming deletions and listing again
are a person's decisions, and a status tool alone did not earn its place in the tool list
(119 tools, 97,773 of 97,970 bytes): its description would not fit without raising the
budget, to answer a question the person sees in Settings.
All twenty-six rows in [MCP_COVERAGE.md](MCP_COVERAGE.md) are exclusions.

**Agents can't ask for a pass, but they cause one.** They keep working on events through the
planner tools and the `mosaic` command. A synced event they edit or move to the Trash is
queued like a person's change; the app's watcher sees the planner database change on disk,
`planner_changed` starts the debounce, and the pass that follows sends it (when the app is
not running, the first pass of the next launch does). A read-only event is refused by the
planner with its reason, and an agent can't link an event to a calendar. The
[deletion guard](#deletion-guard) is the only limit on what is sent: it holds back the
deletions queued for one calendar in one pass when they are more than 10 **and** more than 20 %
of the calendar's events (or all of at least 3), and nothing below that, and never an edit. Up
to 10 deletions per calendar and pass, or up to a fifth of a larger calendar (100 of a calendar
of 500 events), therefore go out without a question, then up to a fifth of what is left (or 10)
at the next pass; a calendar of 3 to 11 events can lose all but one, and one of 1 or 2 events
everything.
There is no rate limit and no per-agent switch; the owner's levers are "Read-only in
Mosaic" per calendar and pausing the account. The owner's guide says so
([CONNECT_A_CALENDAR.md](CONNECT_A_CALENDAR.md#what-ai-apps-and-the-command-line-can-change)),
and `what_an_agent_changes_on_disk_is_sent_and_only_many_deletions_wait_for_the_person` in the
host's tests pins it.

### When a pass runs

`scheduler.rs` decides; `calendar_sync.rs` supplies the threads and the clock.

- **One pass per account at a time.** A request while one runs starts nothing; the running
  pass is followed by exactly one more, however many requests came. A dry run, a new
  password, a sign-in and a removal hold the account the same way, and are refused with
  "this account is syncing right now; try again in a moment" while a pass runs. Such a hold is
  not a pass: it does not push the timer's next pass back, and a pass that is asked for during
  it is owed when it ends, whether the command worked or failed (the command starts it, and
  the timer does if the command could not). A pass or a
  held command that panics gives the account back as it unwinds (drop guards in
  `calendar_sync/service.rs`), so no account stays "syncing" until the app restarts; after a
  pass that ended that way the card says "The last sync of this account stopped unexpectedly;
  Mosaic tries again by itself" until the next pass.
- **After launch**: the first look for due accounts is 20 seconds after the app started,
  then every 30 seconds.
- **On the timer**: an account is due when it is `active` or `needs_setup`, the engine's own
  wait (`retry_at`) is over, and the last pass the app started for it is at least
  **15 minutes** ago. A paused account and one that needs credentials are never due.
- **After a change in Mosaic**: five seconds after the last `planner-changed` of a burst, and
  at most thirty seconds after its first (edits that never pause, such as an agent working
  through a list, are not held back until they stop), the accounts that have something to send
  (`sync_outbound_accounts`: no other account is asked because one has work) get a pass, under
  the same `retry_at`. A change counts wherever it was made: the main window, a note window or
  quick capture (which reach the planner's event commands, never calendar sync's), an AI app
  through the MCP server, or the `mosaic` command. Each is queued by the planner's triggers in
  the same write, a read-only event refuses it with the same reason, and the same wait sends
  it. The pass is for the vault that is open when that time comes: the wait
  keeps no vault of its own, so changes in a vault opened during a burst are sent with it, and
  no pass is started for a vault that was closed meanwhile (its changes go out the next time it
  is open).
- **The engine's waits are kept by everything the app starts by itself.** The timer and a
  change never ask the engine sooner than `retry_at` allows. "Sync now" (and "Try now") is a
  person asking: the scheduler marks the account's next pass as theirs (the one it starts, or
  the one it queues behind a running pass), and the host passes `AskedBy::Person` for that one
  pass. It skips Mosaic's own wait and never the server's, and after a "busy" without a time it
  waits a minute from that failure (`retry_asked_by_server` and `person_retry_at` in the
  account's view say which, and the card words it: "Mosaic tries again by itself at …; Sync now
  tries at once", "Mosaic tries again by itself at …; Sync now tries from …, a minute after the
  server said it was busy", or "The server asked Mosaic to wait: it tries again at …, and Sync
  now does not try sooner"). A click within that minute runs a pass that ends as `waiting`
  with nothing sent. It is still one pass per account at a time. The passes that
  follow a confirmation, a relist, a switched-on calendar or a resumed account are not marked.
- **After a calendar's first pass**, which only pulls, one more follows at once to send what
  was put into the calendar in Mosaic meanwhile.
- **No loop.** A pass that ends with something still to send right away (the engine's own
  waits normally rule that out) is not repeated at once: the wait before the next pass that
  an edit starts doubles from 30 seconds up to 15 minutes. "Sync now" and the timer are not
  held back by it.
- **No account, no work**: a vault without accounts costs one cheap read of the planner per
  tick and no thread, no Keychain access and no request.
- **A copy of a vault** syncs nothing (`vault_copy`); the timer skips it.
- **Off the main thread.** Each account's passes run on a thread of their own
  (`mosaic-calendar-sync`) that ends with them; the timer and the wait after an edit have a
  thread each. Commands that reach the network are `async` and do the work on the runtime's
  blocking threads, so no command holds up the window. Nothing waits for a pass at quit: a pass holds the planner lock
  only for single steps, and the engine is built to be interrupted anywhere (step 12 of the
  first-run list).
- **`calendar-sync-changed`** is sent when a pass starts and when it ends, and after every
  command that changes an account or a calendar. The views read the overview again.
- A pass that finds the account's secret missing from the Keychain records no wait and
  makes the account `needs_credentials` with the sentence as its state. The timer still looks
  at such an account every interval, reading only the Keychain, and it syncs again by itself
  once the secret is back ([Secrets](#secrets)). A Keychain that can't be read fails the pass
  with the usual wait instead.

### What the person sees

- **Settings › Calendar accounts** (its code and styles load when the section is opened).
  Add account: kind (from the host's list, so a third kind is one more entry) → for CalDAV a
  form with presets for iCloud, Fastmail, Nextcloud and "other"; for Google the client setup
  with the steps of [What the owner sets up at Google](#what-the-owner-sets-up-at-google),
  then "Sign in with Google" with a waiting state that says it waits up to five minutes,
  that a "blocked" page in the browser is never reported back, and that Cancel ends the
  wait → **what a first sync would bring in**, per calendar → the calendars to switch on.
  Nothing is imported before that last step.
- Per account: state in a few words with the core's sentence, last sync, next retry, "Sync
  now" ("Try now" while it waits for setup), "Reconnect" when it needs credentials, pause,
  resume, remove (keep the events, the default, or move them to Trash). Per calendar: on or
  off (a calendar that never synced shows its preview first), read-only in Mosaic, its last
  error, "List everything again" when `cannot_read_changes`.
- **Held-back deletions**: a notice on the calendar and in the Calendar view, and a dialog
  that says how many of how many, from which calendar and in which direction, lists the
  titles, and has "Keep the events" as its default and focused action. Keeping changes
  nothing: the deletions stay held back.
- **Conflict records** ("Versions that sync replaced"): what Mosaic had, why it was replaced,
  Restore or Dismiss. `conditional_writes_refused` arrives the same way (a record of kind
  `read_only_local_change` and the event read-only with its reason).
- **A copy of a vault**: the core's sentence with "Sync from this copy", in Settings and
  above the Calendar; everything else about sync is disabled until then.
- **Event editor**: a Calendar field once an account has a synced calendar. A new event goes
  to "Mosaic only" or to a writable synced calendar; a local event (as a whole series, never
  one occurrence) can be moved into one; an event that is synced shows its calendar and
  stays in it. A read-only event opens with "This event can't be changed here because …"
  (the core's reason), its fields disabled and no Save or Archive; in Week view it has no
  resize handles, and dragging it in the grid, resizing it from the keyboard, or deleting it
  from its context menu, is refused with the same sentence before
  anything is sent (the planner allows archiving a read-only event, so a delete that was
  only refused at the Trash would leave it archived). In "Archived local events…" such an
  event can be restored from the archive, but has no Delete, and none can be restored from
  Deleted; the row says why. Those are all the ways the UI changes an event: the editor's
  Save and Archive, the grid's move, resize and Delete, and the archive's two buttons. An event whose create
  the server refused for good says so (`create_refused`); changing it sends it again.
- **A series whose times are fixed** (`SyncEventView.times_only`, reason `series_times_fixed`):
  the editor says "The times and repetition of this series can't be changed here because …",
  disables All day, the start and end fields, Repeat, Every, Repeat until and "This and
  following", and saves the series with its stored times, so a title edit can't read as a
  change to them. One occurrence ("This occurrence") opens with every field free. In the grid,
  the series itself has no resize handles and dragging it is refused ("… can't be moved here because …");
  moving or resizing one of its occurrences, Delete and the archive's buttons work as for any
  event.
- **A change the service can't take** (`SyncEventView.unsendable`): the editor says "The
  calendar service can't take this change, so none of it was sent: … Change the event again to
  retry."; the account card counts such events ("1 change <kind> can't take was not sent …",
  with the kind's name, from `SyncAccountView.unsendable`; no shipped kind refuses this way
  yet); in Week and Month view the event carries a small
  crossed-out cloud and its spoken name ends with "Not sent: the calendar service can't take
  this change" (`EventMarks`, in the lazily loaded calendar view). All three go once the marker
  is woken.
- **How an account signs in** comes from its kind in the host's list (`sign_in`: `password` or
  `browser`), not from its name: "Needs you to sign in again", Reconnect through the browser
  and the remove dialog's wording follow it, so a second browser kind needs no change here.
- **Recent sync activity**: the log, on request.

### Decisions that were open

- The first connection is the preview described above; it is also shown when a calendar that
  never synced is switched on later.
- The calendar picker moves a local event into a synced calendar directly. Moving between
  two synced calendars, or back to local, is not offered: the core has no such operation.
- A remote calendar is its own calendar in Mosaic; there is no mapping of a remote calendar
  onto another Mosaic calendar, because Mosaic's local events have no calendars to map to.
- The Google client is entered in the add-account flow (file chooser, pasted contents, or id
  and secret) and listed afterwards by its id with "Forget this client". The "unverified
  app" page and the 7-day expiry in "Testing" are said before the sign-in starts.
- The Google address field stays until a real account shows that Google's root always names
  the principal.

Still open: whether `organized_with_attendees` should become writable, and with what warning.

