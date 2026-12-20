# Calendar sync

Two-way sync between Mosaic's calendar and calendar accounts. This document describes what is
built in `crates/mosaic-core` (the engine, the provider interface, the CalDAV provider and the
storage) and the rules it follows. The app has no UI for it yet; see [What is not built](#what-is-not-built).

**Nothing here has run against a real server.** Every test talks to a CalDAV server that runs
inside the test process. Before trusting it with a calendar that matters, follow
[First run against a real account](#first-run-against-a-real-account).

| Part | Where |
| --- | --- |
| Model shared by all providers | `calendar_sync/model.rs` |
| Provider interface | `calendar_sync/provider.rs` |
| One sync pass | `calendar_sync/engine.rs` |
| CalDAV: discovery, requests, XML, network rules | `calendar_sync/caldav/` |
| iCalendar items: reading, and rewriting without loss | `calendar_sync/ics.rs` |
| Time zone definitions for items Mosaic writes | `calendar_sync/vtimezone.rs` |
| Tables, reconciliation, the outbound queue | `planner/sync_store.rs`, `planner/sync_apply.rs` |
| The in-process CalDAV server for tests | `calendar_sync/testing.rs` (tests, and the `test-support` feature) |
| Tests | `calendar_sync/tests/` |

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
| `needs_credentials` | The server refused the sign-in. Nothing is sent until `update_password` (CalDAV) succeeds. The queue is kept. |
| `vault_copy` | This vault is a copy of the one the account was connected in. See [Copies of a vault](#copies-of-a-vault). |
| `waiting` | An earlier pass failed or the server asked to wait. Nothing is sent before `until`. |
| `failed` | The pass stopped early (server busy or unreachable). Everything queued is still queued; `retry_at` says when the next pass will run. |

Waiting after failures: 1 minute, doubling per failure in a row, at most 6 hours. A `Retry-After`
from the server (seconds or a date) is honoured when it is longer, up to 24 hours. One event
whose send the server refuses is tried again after 15 minutes without stopping the others.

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

(`GUARD_MIN_DELETIONS`, `GUARD_MAX_PERCENT`, `GUARD_EVERYTHING_FROM` in `engine.rs`). This holds
in both directions. On a pull, the count covers events whose item is gone, cancelled events and
events taken out of an item that still exists. When a provider answers in parts, what earlier
parts of the same pass already moved to the Trash counts with what the current part would.

- Pull: nothing of that calendar's pull is applied, its cursor does not move, and nothing is
  pushed for it either. The report and the calendar carry `needs_confirmation`
  (`SyncGuardTrip`: direction, how many of how many, up to 20 titles).
- Push: the deletions stay queued; creates and updates still go out.
- `sync_confirm_deletions(calendar_id)` approves what was shown, for the next pass only and for
  at most the number shown. More deletions than that ask again.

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

So an event is writable when it has no attendees and either no organizer or the account itself
as organizer, repeats in a way Mosaic models, and is in a writable calendar.

The account's own addresses come from the server (`calendar-user-address-set`) plus the user
name when it is an e-mail address. A reason this Mosaic doesn't know (written by a newer one)
still means read-only.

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
- `Auth` pauses the account; `Busy` and `Unavailable` stop the pass and wait; `Incomplete` and
  `Rejected` fail one calendar or one event. No error carries an address, a user name or a
  secret, because errors go to the log and the UI.
- `decode` reports why a series is read-only (`RemoteSeries::read_only`). The scheduling rules
  above are the provider's to apply, since only it can read organizer and attendees.
- `create` must be safe to repeat: a second create with the same `uid` fails with `Conflict`
  naming the existing item, which the engine then fetches. If that item already belongs to
  another event in Mosaic, the engine takes the new event out of the calendar (see
  [Conflicts](#conflicts)) instead of asking again.
- The account settings JSON has two keys the engine reads: `default_timezone` (an IANA name;
  the zone floating and all-day times are read in, fixed at connection so an item reads the
  same on every pass) and `own_addresses`. The rest is the provider's.

### Notes for an OAuth / Google provider (next step)

- Google Calendar speaks CalDAV at `https://apidata.googleusercontent.com/caldav/v2/` with
  OAuth bearer tokens. `CalDavProvider<A: Authorizer>` is generic over how a request is
  signed: `Authorizer::authorize` adds the header, and `Authorizer::refused` is called once
  after a 401 so a token can be refreshed before the request is retried once. A Google provider
  is then `CalDavProvider<OAuthToken>` plus its own `connect` (no `.well-known` discovery; the
  home is known) and account settings. Nothing in the engine changes.
- `related()` in `caldav/http.rs` decides which hosts a request may go to, from the host the
  account was connected with. Check it against the hosts Google's answers name; if they are
  not sub- or sibling domains of the home's host, the Google provider needs its own list.
- Google's ETags must be accepted in `If-Match` as the listing gives them. If they are not,
  the first edit of each event ends as `conditional_writes_refused`; find that out on the real
  service before anything else.
- A large Google calendar arrives in parts of at most 32 MB of event text
  (`DOWNLOAD_BUDGET`); nothing to do for it.
- Store the refresh token under `secret_id(account_id)` like the password. Access tokens need
  not be stored.
- Google sends invitations itself. The read-only rules already cover events with attendees;
  keep them.
- Check on the real service: whether Google returns a strong ETag on `PUT`, whether it supports
  `sync-collection` with the tokens it hands out (it does at the time of writing), and how it
  answers a create for an existing UID.

### Notes for a Microsoft Graph provider (later)

Graph has no iCalendar and no ETag listing, and still fits:

| Interface | Graph |
| --- | --- |
| calendar `remote_id` | calendar id |
| item `remote_id` | the series master's event id |
| `version` | `changeKey` (sent as `If-Match`) |
| `payload` | the event JSON as Graph returned it, with its exceptions |
| cursor | the `deltaLink` of `calendarView/delta` or `events/delta` |
| `CursorInvalid` | 410 `syncStateNotFound` |
| `decode` / `encode` | JSON to and from `SeriesState`; `encode` produces a PATCH body with only the changed fields |
| `create` | POST with a `transactionId` derived from the UID, so a repeated create doesn't duplicate; return the new id |

Points to settle there: Graph models exceptions as separate events (`seriesMasterId`), so the
provider has to assemble a series before `decode` and split a change into several requests in
`update`; the read-only rules map to `isOrganizer` and `attendees`; time zones are Windows
names. None of this needs the engine to change. If `payload` as a string turns out too narrow,
it can hold any provider-defined JSON.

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
  most for.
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
most 20 candidates). A create the server refuses with 403 or 409 without naming the item it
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

## Storage and compatibility

Everything is in the vault's `.mosaic/planner.sqlite3`, in tables of sync's own:

| Table | Holds |
| --- | --- |
| `sync_meta` | The sync schema version (1) and the vault id sync was set up in. |
| `sync_accounts` | Accounts: provider, name, settings JSON, status, failure count, wait-until, last result. |
| `sync_calendars` | Calendars: remote id, name, colour, switches, cursor, last result, held-back deletions and their approval. |
| `sync_links` | One row per remote series: calendar, UID, event id, remote id, version, payload, base, state (`synced`, `pending_create`, `gone`), read-only reason. |
| `sync_outbox` | The outbound queue: event id, attempts, last error, next attempt. |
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

**Backups.** A backup bundle contains the planner database and therefore the accounts (server
address and user name, no password), the links with the events' original text, the queue and
the log. A restored vault does not sync until told to; see [Copies of a vault](#copies-of-a-vault).
Restoring an old `planner.sqlite3` *in place* is not detected: the next pass then treats the
vault like a device that was away, which is safe by the conflict rules but can produce many
conflict records.

**Removing an account** (`calendar_sync::remove_account`) deletes its rows (calendars, links,
queue entries and conflicts, each deleted by name; the planner's connections also have foreign
keys switched on) and its Keychain entry and changes nothing on the server. Its events stay in Mosaic as local events, or go to
Mosaic's Trash if asked.

## Secrets

Passwords are stored with the `SecretStore` that calendar subscriptions use (the macOS
Keychain, the same service as feed links, `com.mosaic.calendar-subscription`; `MemorySecrets`
in tests), under the account name `calsync-<account id>`. They
are not in the database, the settings JSON, the log, reports, errors or `Debug` output; a test
scans all of those, and the database file, for the test password and its Base64 forms. An
address with a user name or password in it is refused before anything is sent.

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
  [Known limits](#known-limits)).
- Redirects are followed by hand, at most 5, for `GET`, `PROPFIND` and `REPORT` only, each hop
  checked like the first.
- 30 seconds per request; answers over 10 MB are refused; XML with a DTD is refused, so no
  entity is expanded; at most 50 000 items per calendar and 200 pages per report.

## API for the app

Besides `SyncEngine` and the CalDAV functions, on `PlannerService`:

| | |
| --- | --- |
| `sync_accounts`, `sync_calendars(account)` | Lists. |
| `sync_set_calendar(id, enabled, read_only)` | Switch a calendar on or off, or read-only. |
| `sync_update_account`, `sync_set_account_status` | Rename, switch off or on. |
| `sync_event_infos`, `sync_event_info(event)` | Which events are synced, where, pending or not, and why read-only. |
| `sync_create_event_in_calendar(input, calendar)`, `sync_move_event_to_calendar(event, calendar)` | The only ways a local event gets uploaded. |
| `sync_confirm_deletions(calendar)` | Approve held-back deletions. |
| `sync_conflicts(include_resolved)`, `sync_restore_conflict`, `sync_dismiss_conflict` | Conflict records. |
| `sync_log(before_id, limit)` | The log, newest first, in pages. |
| `SyncEngine::plan(account)`, `SyncEngine::preview(account, calendars)` | Dry runs: of the calendars that are on, or of named ones before they are. |
| `sync_has_outbound_work` | Whether a pass has something to send now. |
| `sync_vault_is_copy`, `sync_in_home_vault`, `sync_adopt_vault` | Copies of a vault. |

Report and record types derive `specta::Type` under the `specta` feature.

## What is not built

- Any UI, Tauri command, MCP tool or CLI command for sync, and any scheduling of passes.
- OAuth, Google, Microsoft Graph.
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

## First run against a real account

None of this has met a real server. Do this once per service (iCloud, Fastmail, ...) before
connecting a calendar that matters. It needs the UI or a small driver around `connect`,
`sync_set_calendar` and `sync_account`.

1. **Make a throwaway calendar** on the service ("Mosaic test") and put about fifteen events
   in it from the service's own app: a plain one, an all-day one, a multi-day one, a weekly
   series with one occurrence moved and one deleted, an event in another time zone, one with
   an alarm, one with a place picked from the map, and one with an invited guest (use a second
   address of your own).
2. **Connect with an app-specific password**, never the main one. Check that Mosaic lists the
   calendars with the right names and that shared or subscribed calendars show as read-only.
3. **Dry run first** (`plan`). It must list the test events as additions and nothing else.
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
10. **Delete** one event on each side, sync, and check Trash in Mosaic for the one deleted on
    the service.
11. **Guard**: delete twelve of the test events on the service at once. The pass must stop and
    ask. Confirm, sync, check they are in Mosaic's Trash.
12. **Interrupt**: quit Mosaic (or cut the network) in the middle of a sync, start again, and
    check that nothing is doubled on either side.
13. **Password**: revoke the app-specific password. Mosaic must pause the account and ask for
    a new one, without losing an edit made meanwhile.
14. Only then switch on a real calendar, **read-only in Mosaic first** for a few days.

If anything differs from this list, the sync log (`sync_log`) says what was sent. Things that
only a real server can show and that the tests therefore don't cover: the exact discovery
answers of each service, their ETag behaviour on `PUT`, how each rewrites an event on its own
after a write (which would show up as `server_changed_pushed_event` conflicts), their rate
limits, whether each accepts its own listed ETags in `If-Match`, and what each does with the
`VTIMEZONE` Mosaic writes for a new event.

## Open questions for the next steps

- Where the app runs passes (on a timer, after an edit, on wake) and how it keeps to one pass
  per account. Passes hold the planner lock only for single steps, never across a request.
  After a calendar's first pass, `sync_has_outbound_work()` can still be true (the first pass
  only pulls): run another.
- How the first connection is presented: `preview` with the calendars the person is about to
  switch on gives what would come in; the person then switches them on.
- How `conditional_writes_refused` and a `push_create` that ended with the event staying local
  are shown (both are in the log; the first also has a conflict record).
- Whether `organized_with_attendees` should become writable later, and with what warning.
- Whether the calendar picker lets a local event move into a synced calendar directly
  (`sync_move_event_to_calendar` exists) and what moving back should mean.
- The copy shown for `vault_copy`, for held-back deletions and for conflict records.
- For Google: its hosts in `related()`, token storage and refresh through `Authorizer`.
