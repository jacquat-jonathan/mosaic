//! Calendar sync's part of the planner database: accounts, their calendars, the link between a
//! local event and its remote item, the outbound queue, conflicts and the sync log.
//!
//! The tables are created the first time an account is added and are not part of the planner's
//! numbered schema: a Mosaic that doesn't know them (1.2.0) opens the database as before and
//! shows synced events as ordinary events. Triggers queue every change to a linked event in the
//! same transaction as the change, whoever makes it, so nothing an older Mosaic edits is missed.

use super::service::PlannerService;
use super::sync_apply::{self, Target};
use super::{
    CreateEvent, PlannerEvent, PlannerStore, UpdateEvent, bump_store_revision, record_activity,
    sql_error, write_transaction,
};
use crate::calendar_sync::{ReadOnlyReason, RemoteCalendar, RemoteItem, RemoteSeries, SeriesState};
use crate::error::{Error, ErrorCode, Result};
use rusqlite::{Connection, OptionalExtension, Row, Transaction, params};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;

/// What a vault that doesn't sync says when asked to.
pub const VAULT_COPY: &str = "this vault is a copy of the one its calendar accounts were connected in (restored from a backup, or duplicated); calendars are not synced here until you choose to sync from this copy";

/// The version of the sync tables this Mosaic writes. A database with a newer one is left alone.
pub const SYNC_SCHEMA_VERSION: i64 = 1;
/// Most entries the sync log keeps; older ones are dropped as new ones arrive.
pub const SYNC_LOG_LIMIT: i64 = 5000;
/// How many restored or dismissed conflict records are kept. Open ones are all kept.
pub const SYNC_RESOLVED_CONFLICT_LIMIT: i64 = 200;
/// The `next_attempt_at` of a queue entry whose change the calendar service said it can never
/// take as it is ([`crate::calendar_sync::ProviderError::Unsendable`]). No pass sends it, and
/// no scheduler wakes for it, until something that could make it sendable changes
/// ([`PlannerStore::sync_wake_unsendable`]). Any rule that lets a person's "Sync now" skip
/// Mosaic's own per-event wait must leave this one alone.
pub const UNSENDABLE_SENTINEL: &str = "9999-12-31T00:00:00Z";
/// How the `last_error` of such an entry begins:
/// `unsendable:<fingerprint>:<local fingerprint>:<sentence>`.
const UNSENDABLE_PREFIX: &str = "unsendable:";

const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS sync_meta (
    id INTEGER PRIMARY KEY CHECK(id = 1),
    version INTEGER NOT NULL,
    vault_id TEXT
);
CREATE TABLE IF NOT EXISTS sync_accounts (
    id TEXT PRIMARY KEY,
    provider TEXT NOT NULL,
    name TEXT NOT NULL,
    config_json TEXT NOT NULL,
    status TEXT NOT NULL
        CHECK(status IN ('active', 'needs_credentials', 'needs_setup', 'disabled')),
    status_detail TEXT,
    failures INTEGER NOT NULL DEFAULT 0,
    backoff_until TEXT,
    last_sync_at TEXT,
    last_error TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sync_calendars (
    id TEXT PRIMARY KEY,
    account_id TEXT NOT NULL REFERENCES sync_accounts(id) ON DELETE CASCADE,
    remote_id TEXT NOT NULL,
    name TEXT NOT NULL,
    color TEXT,
    enabled INTEGER NOT NULL DEFAULT 0 CHECK(enabled IN (0, 1)),
    server_read_only INTEGER NOT NULL DEFAULT 0 CHECK(server_read_only IN (0, 1)),
    user_read_only INTEGER NOT NULL DEFAULT 0 CHECK(user_read_only IN (0, 1)),
    missing INTEGER NOT NULL DEFAULT 0 CHECK(missing IN (0, 1)),
    cursor TEXT,
    last_sync_at TEXT,
    last_error TEXT,
    guard_json TEXT,
    approval_json TEXT,
    UNIQUE(account_id, remote_id)
);
CREATE TABLE IF NOT EXISTS sync_links (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    calendar_id TEXT NOT NULL REFERENCES sync_calendars(id) ON DELETE CASCADE,
    item_key TEXT NOT NULL,
    uid TEXT NOT NULL,
    event_id TEXT,
    remote_id TEXT,
    version TEXT,
    payload TEXT,
    base_json TEXT,
    state TEXT NOT NULL CHECK(state IN ('synced', 'pending_create', 'gone')),
    read_only TEXT,
    title TEXT NOT NULL DEFAULT '',
    updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS sync_links_remote
    ON sync_links(calendar_id, remote_id, item_key) WHERE remote_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS sync_links_event
    ON sync_links(event_id) WHERE event_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS sync_links_uid ON sync_links(calendar_id, uid);
CREATE TABLE IF NOT EXISTS sync_outbox (
    event_id TEXT PRIMARY KEY,
    queued_at TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    next_attempt_at TEXT
);
CREATE TABLE IF NOT EXISTS sync_conflicts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    occurred_at TEXT NOT NULL,
    account_id TEXT NOT NULL,
    calendar_id TEXT NOT NULL,
    event_id TEXT NOT NULL,
    title TEXT NOT NULL,
    kind TEXT NOT NULL,
    local_json TEXT NOT NULL,
    resolved_at TEXT,
    resolution TEXT
);
CREATE INDEX IF NOT EXISTS sync_conflicts_event ON sync_conflicts(event_id, id);
CREATE TABLE IF NOT EXISTS sync_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at TEXT NOT NULL,
    account_id TEXT,
    calendar_id TEXT,
    event_id TEXT,
    title TEXT NOT NULL,
    event_time TEXT,
    action TEXT NOT NULL,
    result TEXT NOT NULL,
    detail TEXT
);
";

/// One trigger per way a linked series can change. Each queues the series' own event (an edited
/// occurrence queues its series) unless it is queued already; they never fail the change itself.
fn trigger_sql() -> String {
    let queue = |series: &str| {
        format!(
            "INSERT INTO sync_outbox(event_id, queued_at)
             SELECT l.event_id, strftime('%Y-%m-%dT%H:%M:%fZ', 'now') FROM sync_links l
             WHERE l.event_id = {series}
               AND NOT EXISTS (SELECT 1 FROM sync_outbox o WHERE o.event_id = l.event_id);"
        )
    };
    format!(
        "CREATE TRIGGER IF NOT EXISTS sync_queue_event_insert AFTER INSERT ON events
         WHEN NEW.series_id IS NOT NULL BEGIN {new_series} END;
         CREATE TRIGGER IF NOT EXISTS sync_queue_event_update AFTER UPDATE ON events
         BEGIN {new_event} {old_event} END;
         CREATE TRIGGER IF NOT EXISTS sync_queue_event_delete AFTER DELETE ON events
         BEGIN {old_event} END;
         CREATE TRIGGER IF NOT EXISTS sync_queue_exception_insert AFTER INSERT ON event_exceptions
         BEGIN {new_exception} END;
         CREATE TRIGGER IF NOT EXISTS sync_queue_exception_update AFTER UPDATE ON event_exceptions
         BEGIN {new_exception} {old_exception} END;
         CREATE TRIGGER IF NOT EXISTS sync_queue_exception_delete AFTER DELETE ON event_exceptions
         BEGIN {old_exception} END;",
        new_series = queue("NEW.series_id"),
        new_event = queue("COALESCE(NEW.series_id, NEW.id)"),
        old_event = queue("COALESCE(OLD.series_id, OLD.id)"),
        new_exception = queue("NEW.series_id"),
        old_exception = queue("OLD.series_id"),
    )
}

const TRIGGERS: [&str; 6] = [
    "sync_queue_event_insert",
    "sync_queue_event_update",
    "sync_queue_event_delete",
    "sync_queue_exception_insert",
    "sync_queue_exception_update",
    "sync_queue_exception_delete",
];

/// Puts back any queue trigger that is missing. SQLite drops a table's triggers with the table,
/// so a planner migration that rebuilds `events` would otherwise stop edits from being queued
/// without anyone noticing. Called whenever the planner is opened and whenever sync is set up.
pub(super) fn restore_triggers(conn: &Connection) -> Result<()> {
    if !understood(conn)? {
        return Ok(());
    }
    let names = TRIGGERS
        .iter()
        .map(|name| format!("'{name}'"))
        .collect::<Vec<_>>()
        .join(", ");
    let found: i64 = conn
        .query_row(
            &format!(
                "SELECT COUNT(*) FROM sqlite_master WHERE type = 'trigger' AND name IN ({names})"
            ),
            [],
            |row| row.get(0),
        )
        .map_err(sql_error)?;
    if usize::try_from(found).is_ok_and(|found| found == TRIGGERS.len()) {
        return Ok(());
    }
    conn.execute_batch(&trigger_sql()).map_err(sql_error)
}

/// Whether this database has the sync tables.
fn ready(conn: &Connection) -> Result<bool> {
    conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sync_meta')",
        [],
        |row| row.get(0),
    )
    .map_err(sql_error)
}

fn newer_schema() -> Error {
    Error::Invalid(
        "this vault's calendar sync data was written by a newer Mosaic; update Mosaic to sync calendars here".into(),
    )
}

/// The sync tables' version, refusing one this Mosaic doesn't know.
fn check_version(conn: &Connection) -> Result<()> {
    let version: i64 = conn
        .query_row("SELECT version FROM sync_meta WHERE id = 1", [], |row| {
            row.get(0)
        })
        .optional()
        .map_err(sql_error)?
        .unwrap_or(SYNC_SCHEMA_VERSION);
    if version > SYNC_SCHEMA_VERSION {
        return Err(newer_schema());
    }
    Ok(())
}

fn ensure_schema(tx: &Transaction<'_>) -> Result<()> {
    if ready(tx)? {
        check_version(tx)?;
        return restore_triggers(tx);
    }
    tx.execute_batch(SCHEMA).map_err(sql_error)?;
    tx.execute_batch(&trigger_sql()).map_err(sql_error)?;
    tx.execute(
        "INSERT OR IGNORE INTO sync_meta(id, version) VALUES (1, ?1)",
        [SYNC_SCHEMA_VERSION],
    )
    .map_err(sql_error)?;
    Ok(())
}

/// Whether this database has sync tables this Mosaic understands. The planner's own event
/// changes ask this: where a newer Mosaic set sync up, this one behaves like a Mosaic from before
/// calendar sync (the triggers still queue every change for the newer one).
fn understood(conn: &Connection) -> Result<bool> {
    Ok(ready(conn)? && check_version(conn).is_ok())
}

/// Whether there is sync data to read. Data written by a newer Mosaic is an error, never read
/// as if it were this Mosaic's.
fn present(conn: &Connection) -> Result<bool> {
    if !ready(conn)? {
        return Ok(false);
    }
    check_version(conn)?;
    Ok(true)
}

/// Errors unless the sync tables exist and are this Mosaic's.
fn require(conn: &Connection) -> Result<()> {
    if !ready(conn)? {
        return Err(Error::NotFound("calendar sync account".into()));
    }
    check_version(conn)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub enum SyncAccountStatus {
    Active,
    /// The server refused the stored credentials: nothing is sent until new ones are saved
    /// (a new password, or signing in again).
    NeedsCredentials,
    /// Something outside Mosaic has to be set up first (`status_detail` says what). Passes
    /// are still tried, further and further apart; the first one that works makes the account
    /// active again.
    NeedsSetup,
    /// Switched off by the person.
    Disabled,
}

impl SyncAccountStatus {
    fn as_str(self) -> &'static str {
        match self {
            Self::Active => "active",
            Self::NeedsCredentials => "needs_credentials",
            Self::NeedsSetup => "needs_setup",
            Self::Disabled => "disabled",
        }
    }

    /// A status this Mosaic doesn't know (written by a newer one) reads as switched off:
    /// nothing is synced for an account whose state isn't understood.
    fn parse(value: &str) -> Self {
        match value {
            "active" => Self::Active,
            "needs_credentials" => Self::NeedsCredentials,
            "needs_setup" => Self::NeedsSetup,
            _ => Self::Disabled,
        }
    }
}

// A calendar account as the app and agents see it. `config` is the provider's own settings and
// never holds a secret.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SyncAccount {
    pub id: String,
    pub provider: String,
    pub name: String,
    pub config: serde_json::Value,
    pub status: SyncAccountStatus,
    pub status_detail: Option<String>,
    pub failures: u32,
    pub backoff_until: Option<String>,
    pub last_sync_at: Option<String>,
    pub last_error: Option<String>,
    pub created_at: String,
}

#[derive(Debug, Clone, PartialEq)]
pub struct NewSyncAccount {
    /// `caldav`; later `google`, `microsoft`.
    pub provider: String,
    pub name: String,
    pub config: serde_json::Value,
}

/// What a confirmation is answered with when the deletions it names are no longer the ones
/// that wait: a later pass held back others, or the same ones again.
pub const GUARD_CHANGED: &str = "the deletions waiting for this calendar changed since they were shown; nothing was deleted, look at them again";

// Deletions a pass held back because there were too many: nothing was deleted, and the person
// is asked first.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub struct SyncGuardTrip {
    pub direction: SyncDirection,
    pub deletions: u32,
    pub total: u32,
    pub at: String,
    pub titles: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub enum SyncDirection {
    /// Events the server no longer has would go to Mosaic's Trash.
    Pull,
    /// Events trashed in Mosaic would be deleted on the server.
    Push,
}

/// What the person allowed for a calendar's next pass. `events` names the deletions that were
/// shown (Mosaic's event ids): the next pass may make those and no others. It is absent in an
/// approval an older Mosaic wrote, which then allows any deletions up to the count, as that
/// Mosaic did; an older Mosaic reading a newer approval ignores the names the same way.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct Approval {
    direction: SyncDirection,
    deletions: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    events: Option<Vec<String>>,
}

/// A held-back report as stored in `guard_json`: the report the person sees, and which events
/// it would delete. The names are an extra field, so a Mosaic that doesn't know it reads the
/// report as before.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct StoredTrip {
    #[serde(flatten)]
    trip: SyncGuardTrip,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    events: Option<Vec<String>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub struct SyncCalendar {
    pub id: String,
    pub account_id: String,
    pub remote_id: String,
    pub name: String,
    pub color: Option<String>,
    pub enabled: bool,
    pub server_read_only: bool,
    pub user_read_only: bool,
    /// The account no longer lists this calendar. Its events stay in Mosaic; it isn't synced.
    pub missing: bool,
    pub last_sync_at: Option<String>,
    pub last_error: Option<String>,
    pub needs_confirmation: Option<SyncGuardTrip>,
    /// Events of this calendar shown in Mosaic.
    pub events: u32,
    /// The server has refused several passes in a row to say what changed in this calendar,
    /// without saying why. The person can have everything listed again
    /// ([`PlannerService::sync_relist_calendar`]).
    pub cannot_read_changes: bool,
}

impl SyncCalendar {
    pub fn read_only(&self) -> Option<ReadOnlyReason> {
        if self.server_read_only {
            Some(ReadOnlyReason::CalendarReadOnlyOnServer)
        } else if self.user_read_only {
            Some(ReadOnlyReason::CalendarReadOnlyInMosaic)
        } else {
            None
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub enum SyncLinkState {
    /// The event exists on both sides.
    Synced,
    /// Made or moved here in Mosaic and not yet on the server.
    PendingCreate,
    /// Deleted on both sides; restoring it from Trash creates it on the server again.
    Gone,
}

impl SyncLinkState {
    fn as_str(self) -> &'static str {
        match self {
            Self::Synced => "synced",
            Self::PendingCreate => "pending_create",
            Self::Gone => "gone",
        }
    }

    fn parse(value: &str) -> Self {
        match value {
            "pending_create" => Self::PendingCreate,
            "gone" => Self::Gone,
            _ => Self::Synced,
        }
    }
}

// Where an event is synced, for the calendar UI.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub struct EventSyncInfo {
    pub event_id: String,
    pub calendar_id: String,
    pub account_id: String,
    pub state: SyncLinkState,
    /// Why the event can't be edited in Mosaic, if it can't.
    pub read_only: Option<ReadOnlyReason>,
    /// A change made in Mosaic is waiting to be sent. False for a change the calendar service
    /// can't take (`unsendable`), which waits for the next change instead.
    pub pending: bool,
    /// The calendar service can't take the change made in Mosaic as it is, and none of it was
    /// sent: the service's fixed sentence saying why. Changing the event again retries it.
    pub unsendable: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub struct SyncLogEntry {
    pub id: i64,
    pub at: String,
    pub account_id: Option<String>,
    pub calendar_id: Option<String>,
    pub event_id: Option<String>,
    pub title: String,
    /// When the event starts, as the planner stores it.
    pub event_time: Option<String>,
    /// `push_create`, `push_update`, `push_delete`, `pull_update`, `pull_delete`, `pull_restore`,
    /// `conflict`, `guard`, `calendar`, `account`. Events that are merely added from the server
    /// are not logged: a first import would push everything else out of the log.
    pub action: String,
    /// `ok`, `failed`, `conflict`, `held`, `kept`.
    pub result: String,
    pub detail: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub enum SyncConflictKind {
    /// Changed in Mosaic and on the server since the last sync.
    BothChanged,
    /// Trashed in Mosaic, changed on the server: the event came back.
    LocalDeletedRemoteChanged,
    /// Changed in Mosaic although it is read-only there: the change was undone.
    ReadOnlyLocalChange,
    /// The server stored something other than what Mosaic sent.
    ServerChangedPushedEvent,
}

impl SyncConflictKind {
    fn as_str(self) -> &'static str {
        match self {
            Self::BothChanged => "both_changed",
            Self::LocalDeletedRemoteChanged => "local_deleted_remote_changed",
            Self::ReadOnlyLocalChange => "read_only_local_change",
            Self::ServerChangedPushedEvent => "server_changed_pushed_event",
        }
    }

    fn parse(value: &str) -> Self {
        match value {
            "local_deleted_remote_changed" => Self::LocalDeletedRemoteChanged,
            "read_only_local_change" => Self::ReadOnlyLocalChange,
            "server_changed_pushed_event" => Self::ServerChangedPushedEvent,
            _ => Self::BothChanged,
        }
    }
}

// The version of an event that sync replaced with the server's. `local` is what Mosaic had.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SyncConflict {
    pub id: i64,
    pub occurred_at: String,
    pub account_id: String,
    pub calendar_id: String,
    pub event_id: String,
    pub title: String,
    pub kind: SyncConflictKind,
    pub local: SeriesState,
    pub resolved_at: Option<String>,
    /// `restored` or `dismissed`.
    pub resolution: Option<String>,
}

/// What a pass did with one event, for the report and the dry run.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub enum SyncAction {
    /// A remote event was added to Mosaic.
    PullCreate,
    /// A remote change was written to Mosaic.
    PullUpdate,
    /// An event gone from the server went to Mosaic's Trash.
    PullDelete,
    /// An event came back from Trash because the server has it (again).
    PullRestore,
    /// Nothing to do, or only bookkeeping.
    Unchanged,
    /// The server's version replaced a different one in Mosaic, which was kept as a conflict.
    Conflict,
    /// The event changed in Mosaic and was deleted on the server: it is kept and sent again.
    KeptForRecreate,
    /// Nothing is shown in Mosaic for this remote event.
    Hidden,
    PushCreate,
    PushUpdate,
    PushDelete,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub struct SyncChange {
    pub action: SyncAction,
    pub title: String,
    pub event_id: Option<String>,
    /// When the event starts, as the planner stores it.
    pub event_time: Option<String>,
    pub conflict: Option<SyncConflictKind>,
    /// An event with this identity was imported from a file before: the remote one is added
    /// next to it.
    pub duplicate_of: Option<String>,
}

#[derive(Debug, Clone)]
pub(crate) struct Link {
    pub id: i64,
    pub calendar_id: String,
    pub item_key: String,
    pub uid: String,
    pub event_id: Option<String>,
    pub remote_id: Option<String>,
    pub version: Option<String>,
    pub payload: Option<String>,
    pub base: Option<SeriesState>,
    pub state: SyncLinkState,
    pub read_only: Option<ReadOnlyReason>,
    pub title: String,
}

const LINK_COLUMNS: &str = "id, calendar_id, item_key, uid, event_id, remote_id, version, payload,
    base_json, state, read_only, title";

fn row_to_link(row: &Row<'_>) -> rusqlite::Result<Link> {
    let base: Option<String> = row.get(8)?;
    let state: String = row.get(9)?;
    let read_only: Option<String> = row.get(10)?;
    Ok(Link {
        id: row.get(0)?,
        calendar_id: row.get(1)?,
        item_key: row.get(2)?,
        uid: row.get(3)?,
        event_id: row.get(4)?,
        remote_id: row.get(5)?,
        version: row.get(6)?,
        payload: row.get(7)?,
        base: base.and_then(|value| serde_json::from_str(&value).ok()),
        state: SyncLinkState::parse(&state),
        // A reason a newer Mosaic wrote and this one doesn't know still means read-only.
        read_only: read_only
            .map(|value| ReadOnlyReason::parse(&value).unwrap_or(ReadOnlyReason::Unreadable)),
        title: row.get(11)?,
    })
}

fn links(conn: &Connection, filter: &str, values: &[&dyn rusqlite::ToSql]) -> Result<Vec<Link>> {
    let mut statement = conn
        .prepare(&format!(
            "SELECT {LINK_COLUMNS} FROM sync_links WHERE {filter} ORDER BY id"
        ))
        .map_err(sql_error)?;
    statement
        .query_map(values, row_to_link)
        .map_err(sql_error)?
        .collect::<std::result::Result<_, _>>()
        .map_err(sql_error)
}

fn link_of_event(conn: &Connection, event_id: &str) -> Result<Option<Link>> {
    Ok(links(conn, "event_id = ?1", &[&event_id])?
        .into_iter()
        .next())
}

/// The calendar a pass works on, with what its account is called in activity entries.
struct CalendarContext {
    id: String,
    account_id: String,
    name: String,
    read_only: Option<ReadOnlyReason>,
}

/// Whether a change made in Mosaic to the event of `link` may stand and be sent: nothing makes
/// all of it read-only. A series whose times are fixed ([`ReadOnlyReason::SeriesTimesFixed`])
/// counts as writable here; only the change to its times is undone, when the push is planned.
fn writable(link: &Link, calendar: &CalendarContext) -> bool {
    !link
        .read_only
        .is_some_and(ReadOnlyReason::blocks_everything)
        && calendar.read_only.is_none()
}

/// `local` with the start, end, all-day flag, zone and repeat rule of the series as `base` has
/// them: what may be sent of a change to a series whose times are fixed.
fn with_times_of(local: &SeriesState, base: &SeriesState) -> SeriesState {
    let mut merged = local.clone();
    merged.master.start.clone_from(&base.master.start);
    merged.master.end.clone_from(&base.master.end);
    merged.master.all_day = base.master.all_day;
    merged.master.timezone.clone_from(&base.master.timezone);
    merged.master.rule.clone_from(&base.master.rule);
    merged
}

fn calendar_context(conn: &Connection, calendar_id: &str) -> Result<CalendarContext> {
    conn.query_row(
        "SELECT id, account_id, name, server_read_only, user_read_only FROM sync_calendars
         WHERE id = ?1",
        [calendar_id],
        |row| {
            let server: bool = row.get(3)?;
            let user: bool = row.get(4)?;
            Ok(CalendarContext {
                id: row.get(0)?,
                account_id: row.get(1)?,
                name: row.get(2)?,
                read_only: if server {
                    Some(ReadOnlyReason::CalendarReadOnlyOnServer)
                } else if user {
                    Some(ReadOnlyReason::CalendarReadOnlyInMosaic)
                } else {
                    None
                },
            })
        },
    )
    .optional()
    .map_err(sql_error)?
    .ok_or_else(|| Error::NotFound(format!("synced calendar/{calendar_id}")))
}

fn row_to_account(row: &Row<'_>) -> rusqlite::Result<SyncAccount> {
    let config: String = row.get(3)?;
    let status: String = row.get(4)?;
    Ok(SyncAccount {
        id: row.get(0)?,
        provider: row.get(1)?,
        name: row.get(2)?,
        config: serde_json::from_str(&config).unwrap_or(serde_json::Value::Null),
        status: SyncAccountStatus::parse(&status),
        status_detail: row.get(5)?,
        failures: row.get(6)?,
        backoff_until: row.get(7)?,
        last_sync_at: row.get(8)?,
        last_error: row.get(9)?,
        created_at: row.get(10)?,
    })
}

const ACCOUNT_COLUMNS: &str = "id, provider, name, config_json, status, status_detail, failures,
    backoff_until, last_sync_at, last_error, created_at";

fn row_to_calendar(row: &Row<'_>) -> rusqlite::Result<SyncCalendar> {
    let guard: Option<String> = row.get(11)?;
    Ok(SyncCalendar {
        id: row.get(0)?,
        account_id: row.get(1)?,
        remote_id: row.get(2)?,
        name: row.get(3)?,
        color: row.get(4)?,
        enabled: row.get(5)?,
        server_read_only: row.get(6)?,
        user_read_only: row.get(7)?,
        missing: row.get(8)?,
        last_sync_at: row.get(9)?,
        last_error: row.get(10)?,
        needs_confirmation: guard.and_then(|value| serde_json::from_str(&value).ok()),
        events: row.get(12)?,
        cannot_read_changes: row.get(13)?,
    })
}

const CALENDAR_SELECT: &str = "SELECT c.id, c.account_id, c.remote_id, c.name, c.color, c.enabled,
    c.server_read_only, c.user_read_only, c.missing, c.last_sync_at, c.last_error, c.guard_json,
    (SELECT COUNT(*) FROM sync_links l JOIN events e ON e.id = l.event_id
      WHERE l.calendar_id = c.id AND e.trashed_at IS NULL),
    (SELECT COUNT(*) FROM sync_log g
      WHERE g.calendar_id = c.id AND g.action = 'calendar' AND g.result = 'failed'
        AND g.detail = 'the calendar server refused to say what changed'
        AND g.at > COALESCE(c.last_sync_at, '')
        AND g.id > COALESCE((SELECT MAX(r.id) FROM sync_log r
              WHERE r.calendar_id = c.id AND r.action = 'calendar' AND r.result = 'relist'), 0)
    ) >= 3
    FROM sync_calendars c";

/// How many passes in a row a calendar's changes must have been refused before the calendar
/// says so ([`SyncCalendar::cannot_read_changes`]). The number and the message are also in
/// [`CALENDAR_SELECT`].
pub const SYNC_CHANGES_REFUSED_PASSES: u32 = 3;
/// After this many passes in which the server refused to take a new event and had none with
/// its identity, the event is no longer sent until it is changed again.
pub const SYNC_CREATE_REFUSED_PASSES: u32 = 3;
/// What the sync log says each time a new event was refused and the server has none like it.
pub(crate) const CREATE_REFUSED: &str =
    "the calendar refused this event and has none like it; it will be offered again";
/// What the sync log says when such an event is given up on.
pub(crate) const CREATE_GIVEN_UP: &str = "the calendar refuses this event and has none like it; it stays in Mosaic only until it is changed";

/// What a pass reports when the planner database cannot record an account's state: its
/// calendar-sync tables were made by a development build from before the state existed (no
/// released Mosaic made such tables, so nothing migrates them).
pub(crate) const STATUS_NOT_STORABLE: &str = "this planner database was made by an earlier development build of calendar sync and cannot record that the account needs setting up";

/// Whether a write was refused by the list of states a table accepts.
fn cannot_hold_status(error: &rusqlite::Error) -> bool {
    error.sqlite_error_code() == Some(rusqlite::ErrorCode::ConstraintViolation)
}

fn json<T: Serialize>(value: &T) -> Result<String> {
    serde_json::to_string(value).map_err(|error| Error::Invalid(error.to_string()))
}

/// Stamps the activity entries of this transaction as made by calendar sync for `calendar`.
fn act_as_sync(conn: &Connection, calendar: &str) -> Result<()> {
    conn.execute(
        "UPDATE activity_context SET source = 'sync', actor = ?1 WHERE id = 1",
        [calendar],
    )
    .map(drop)
    .map_err(sql_error)
}

fn queued(conn: &Connection, event_id: &str) -> Result<bool> {
    conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM sync_outbox WHERE event_id = ?1)",
        [event_id],
        |row| row.get(0),
    )
    .map_err(sql_error)
}

/// See [`PlannerStore::sync_create_refusals`].
fn create_refusals(conn: &Connection, event_id: &str) -> Result<u32> {
    conn.query_row(
        "SELECT attempts FROM sync_outbox WHERE event_id = ?1 AND last_error = ?2",
        params![event_id, CREATE_REFUSED],
        |row| row.get(0),
    )
    .optional()
    .map(Option::unwrap_or_default)
    .map_err(sql_error)
}

fn unqueue(conn: &Connection, event_id: &str) -> Result<()> {
    conn.execute("DELETE FROM sync_outbox WHERE event_id = ?1", [event_id])
        .map(drop)
        .map_err(sql_error)
}

fn queue(conn: &Connection, event_id: &str, at: &str) -> Result<()> {
    conn.execute(
        "INSERT OR IGNORE INTO sync_outbox(event_id, queued_at) VALUES (?1, ?2)",
        params![event_id, at],
    )
    .map(drop)
    .map_err(sql_error)
}

/// Sixteen hex digits of a hash of `parts`, each told apart from the next.
fn fingerprint(parts: &[&str]) -> String {
    use sha2::{Digest, Sha256};
    let mut hash = Sha256::new();
    for part in parts {
        hash.update(part.len().to_le_bytes());
        hash.update(part.as_bytes());
    }
    hash.finalize()[..8]
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

/// What a refusal of `refused` (the event's state as it was planned) depended on: the state
/// itself, the link's calendar, state, remote item, version and read-only reason, and the
/// calendar's read-only switches. The second value covers the state alone.
fn unsendable_fingerprints(
    conn: &Connection,
    link: &Link,
    refused: &SeriesState,
) -> Result<(String, String)> {
    let state = json(refused)?;
    let (server, user): (bool, bool) = conn
        .query_row(
            "SELECT server_read_only, user_read_only FROM sync_calendars WHERE id = ?1",
            [&link.calendar_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()
        .map_err(sql_error)?
        .unwrap_or_default();
    let named = |value: &Option<String>| match value {
        Some(value) => format!("+{value}"),
        None => "-".to_string(),
    };
    let full = fingerprint(&[
        &state,
        &link.calendar_id,
        link.state.as_str(),
        &named(&link.remote_id),
        &named(&link.version),
        link.read_only.map(ReadOnlyReason::as_str).unwrap_or("-"),
        if server { "1" } else { "0" },
        if user { "1" } else { "0" },
    ]);
    Ok((full, fingerprint(&[&state])))
}

/// The event's state as the push plan reads it: its rows, or, for an event whose row is gone
/// for good, a deletion of what both sides had.
fn planned_state(conn: &Connection, link: &Link, event_id: &str) -> Result<Option<SeriesState>> {
    Ok(match (sync_apply::snapshot(conn, event_id)?, &link.base) {
        (Some(local), _) => Some(local),
        (None, Some(base)) if link.state == SyncLinkState::Synced && !base.deleted => {
            Some(SeriesState {
                deleted: true,
                ..base.clone()
            })
        }
        (None, _) => None,
    })
}

/// The parts of an unsendable marker: fingerprint, local fingerprint, sentence.
fn unsendable_parts(last_error: &str) -> Option<(&str, &str, &str)> {
    let rest = last_error.strip_prefix(UNSENDABLE_PREFIX)?;
    let (full, rest) = rest.split_once(':')?;
    let (local, sentence) = rest.split_once(':')?;
    Some((full, local, sentence))
}

/// Lets queued changes that wait as unsendable be sent again at the next pass, keeping what
/// their marker said so that the same refusal is not logged twice.
/// The events whose change is marked as one the service can't take, and which are no longer
/// what was refused: their link or state is gone, or the fingerprint differs. Reads only.
fn stale_unsendable(conn: &Connection) -> Result<Vec<String>> {
    let marked: Vec<(String, Option<String>)> = {
        let mut statement = conn
            .prepare(
                "SELECT event_id, last_error FROM sync_outbox WHERE next_attempt_at = ?1
                 ORDER BY event_id",
            )
            .map_err(sql_error)?;
        statement
            .query_map([UNSENDABLE_SENTINEL], |row| Ok((row.get(0)?, row.get(1)?)))
            .map_err(sql_error)?
            .collect::<std::result::Result<_, _>>()
            .map_err(sql_error)?
    };
    let mut stale = Vec::new();
    for (event_id, last_error) in marked {
        let current = match link_of_event(conn, &event_id)? {
            Some(link) => match planned_state(conn, &link, &event_id)? {
                Some(state) => Some(unsendable_fingerprints(conn, &link, &state)?.0),
                None => None,
            },
            None => None,
        };
        let told = last_error.as_deref().and_then(unsendable_parts);
        if current.is_none() || told.map(|(full, _, _)| full) != current.as_deref() {
            stale.push(event_id);
        }
    }
    Ok(stale)
}

fn wake_unsendable(conn: &Connection, filter: &str, value: &str) -> Result<usize> {
    conn.execute(
        &format!(
            "UPDATE sync_outbox SET next_attempt_at = NULL
             WHERE next_attempt_at = ?1 AND {filter}"
        ),
        params![UNSENDABLE_SENTINEL, value],
    )
    .map_err(sql_error)
}

/// One entry for the sync log. Never holds a URL, a user name or a secret.
#[derive(Debug, Clone, Default)]
pub(crate) struct LogEntry<'a> {
    pub account_id: Option<&'a str>,
    pub calendar_id: Option<&'a str>,
    pub event_id: Option<&'a str>,
    pub title: &'a str,
    pub event_time: Option<&'a str>,
    pub action: &'a str,
    pub result: &'a str,
    pub detail: Option<&'a str>,
}

fn write_log(conn: &Connection, at: &str, entry: &LogEntry<'_>) -> Result<()> {
    conn.execute(
        "INSERT INTO sync_log(at, account_id, calendar_id, event_id, title, event_time, action,
                              result, detail)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
        params![
            at,
            entry.account_id,
            entry.calendar_id,
            entry.event_id,
            entry.title,
            entry.event_time,
            entry.action,
            entry.result,
            entry.detail
        ],
    )
    .map_err(sql_error)?;
    conn.execute(
        "DELETE FROM sync_log WHERE id <= (SELECT MAX(id) FROM sync_log) - ?1",
        [SYNC_LOG_LIMIT],
    )
    .map_err(sql_error)?;
    Ok(())
}

fn finish(tx: Transaction<'_>, dry_run: bool) -> Result<()> {
    if dry_run {
        tx.rollback().map_err(sql_error)
    } else {
        tx.commit().map_err(sql_error)
    }
}

/// Whether another send would bring the server closer to what Mosaic has, given the series as
/// the server now has it. Asked by [`ReconcileMode::more_to_send`].
pub(crate) type MoreToSend<'a> = &'a dyn Fn(&SeriesState) -> bool;

/// How one remote item is reconciled.
#[derive(Clone, Copy, Default)]
pub(crate) struct ReconcileMode<'a> {
    /// Work out and report everything, then undo it.
    pub dry_run: bool,
    /// The item was just written by this pass: a difference means the server changed it.
    pub after_push: bool,
    /// Reconcile even when the item's version is the one already stored.
    pub force: bool,
    /// The item reads exactly as this pass wrote it: nothing in it is the server's change.
    pub own_write: bool,
    /// With `own_write`: the provider's answer to whether what it sent was less than Mosaic has
    /// on purpose (a series sent before its occurrences, say). When the item reads as less than
    /// the event and this says another send would add to it, the event is kept as it is, the
    /// server's version becomes the base, and the event stays queued for the rest. `None`, or
    /// `false` (all a provider can carry was sent): the item is taken as it reads, as always.
    pub more_to_send: Option<MoreToSend<'a>>,
}

/// What the push step should do for one queued event.
#[derive(Debug, Clone)]
pub(crate) enum PushPlan {
    /// Nothing to send; the queue entry is gone.
    Nothing,
    /// The event can't be sent now; it stays queued.
    Held(String),
    /// A read-only event was changed in Mosaic: read its stored remote item again to undo that.
    Revert(Box<Link>),
    /// The stored version is unknown (a write that wasn't confirmed): read the item first.
    Refresh(Box<Link>),
    Create(Box<Link>, SeriesState),
    Update(Box<Link>, SeriesState),
    Delete(Box<Link>, SeriesState),
}

fn change(
    action: SyncAction,
    title: &str,
    event_id: Option<&str>,
    time: Option<&str>,
) -> SyncChange {
    SyncChange {
        action,
        title: title.to_string(),
        event_id: event_id.map(str::to_string),
        event_time: time.map(str::to_string),
        conflict: None,
        duplicate_of: None,
    }
}

const SAVEPOINT: &str = "sync_apply";

fn savepoint(conn: &Connection) -> Result<()> {
    conn.execute_batch(&format!("SAVEPOINT {SAVEPOINT}"))
        .map_err(sql_error)
}

fn release(conn: &Connection) -> Result<()> {
    conn.execute_batch(&format!("RELEASE {SAVEPOINT}"))
        .map_err(sql_error)
}

fn undo(conn: &Connection) -> Result<()> {
    conn.execute_batch(&format!("ROLLBACK TO {SAVEPOINT}; RELEASE {SAVEPOINT}"))
        .map_err(sql_error)
}

/// Whether applying a remote series failed because of the series, not the database.
fn unreadable(error: &Error) -> bool {
    matches!(error, Error::Invalid(_) | Error::NotFound(_))
}

struct LinkUpdate<'a> {
    event_id: Option<&'a str>,
    remote_id: Option<&'a str>,
    version: Option<&'a str>,
    payload: Option<&'a str>,
    base: Option<&'a SeriesState>,
    state: SyncLinkState,
    read_only: Option<ReadOnlyReason>,
    title: &'a str,
    uid: &'a str,
}

fn update_link(conn: &Connection, id: i64, update: &LinkUpdate<'_>, at: &str) -> Result<()> {
    conn.execute(
        "UPDATE sync_links SET event_id = ?2, remote_id = ?3, version = ?4, payload = ?5,
          base_json = ?6, state = ?7, read_only = ?8, title = ?9, uid = ?10, updated_at = ?11
         WHERE id = ?1",
        params![
            id,
            update.event_id,
            update.remote_id,
            update.version,
            update.payload,
            update.base.map(json).transpose()?,
            update.state.as_str(),
            update.read_only.map(ReadOnlyReason::as_str),
            update.title,
            update.uid,
            at
        ],
    )
    .map(drop)
    .map_err(sql_error)
}

/// Resolved conflict records beyond the [`SYNC_RESOLVED_CONFLICT_LIMIT`] resolved last are dropped.
/// Open ones are a person's unsent edits and are only ever removed by that person.
fn prune_conflicts(conn: &Connection) -> Result<()> {
    conn.execute(
        "DELETE FROM sync_conflicts WHERE resolved_at IS NOT NULL AND id NOT IN (
           SELECT id FROM sync_conflicts WHERE resolved_at IS NOT NULL
           ORDER BY resolved_at DESC, id DESC LIMIT ?1)",
        [SYNC_RESOLVED_CONFLICT_LIMIT],
    )
    .map(drop)
    .map_err(sql_error)
}

fn record_conflict(
    conn: &Connection,
    calendar: &CalendarContext,
    event_id: &str,
    title: &str,
    kind: SyncConflictKind,
    local: &SeriesState,
    at: &str,
) -> Result<()> {
    conn.execute(
        "INSERT INTO sync_conflicts(occurred_at, account_id, calendar_id, event_id, title, kind,
                                    local_json)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
        params![
            at,
            calendar.account_id,
            calendar.id,
            event_id,
            title,
            kind.as_str(),
            json(local)?
        ],
    )
    .map_err(sql_error)?;
    write_log(
        conn,
        at,
        &LogEntry {
            account_id: Some(&calendar.account_id),
            calendar_id: Some(&calendar.id),
            event_id: Some(event_id),
            title,
            event_time: Some(&local.master.start),
            action: "conflict",
            result: "conflict",
            detail: Some(match kind {
                SyncConflictKind::BothChanged => {
                    "changed in Mosaic and on the server; the server's version is shown and Mosaic's was kept as a conflict"
                }
                SyncConflictKind::LocalDeletedRemoteChanged => {
                    "trashed in Mosaic but changed on the server; the event came back"
                }
                SyncConflictKind::ReadOnlyLocalChange => {
                    "changed in Mosaic although it is read-only; the change was undone and kept as a conflict"
                }
                SyncConflictKind::ServerChangedPushedEvent => {
                    "the server stored something different from what Mosaic sent; the server's version is shown"
                }
            }),
        },
    )
}

/// Reconciles one series of a remote item with its link. `link` is `None` for a series Mosaic
/// hasn't seen.
fn reconcile_series(
    tx: &Transaction<'_>,
    calendar: &CalendarContext,
    link: Option<Link>,
    item: &RemoteItem,
    series: &RemoteSeries,
    at: &str,
    mode: ReconcileMode<'_>,
) -> Result<SyncChange> {
    let summary = format!("Updated from the calendar {}", calendar.name);
    let added = format!("Added from the calendar {}", calendar.name);
    let local_event = link.as_ref().and_then(|link| link.event_id.clone());
    let local = match &local_event {
        Some(id) => sync_apply::snapshot(tx, id)?,
        None => None,
    };
    // Nothing local to compare with: the remote series is simply shown (or not).
    let (Some(link), Some(event_id), Some(local)) = (link.as_ref(), local_event.as_deref(), local)
    else {
        // The link's event has no row any more: it was deleted outright in Mosaic.
        let removed = link
            .as_ref()
            .filter(|link| link.state == SyncLinkState::Synced)
            .and_then(|link| link.event_id.clone());
        let removed = removed.as_deref();
        if let (Some(link), Some(old_id)) = (link.as_ref(), removed)
            && !mode.force
            && link.remote_id.as_deref() == Some(item.remote_id.as_str())
            && link.version.as_deref() == Some(item.version.as_str())
            && queued(tx, old_id)?
        {
            // The server still has the version that was deleted here: the deletion is waiting
            // to be sent, and seeing the same item again must not bring the event back.
            return Ok(change(
                SyncAction::Unchanged,
                &link.title,
                Some(old_id),
                None,
            ));
        }
        let mut read_only = series.read_only;
        let mut event_id = None;
        if let Some(content) = &series.content {
            savepoint(tx)?;
            match sync_apply::apply(tx, None, Target::Remote(content), at, &added, None) {
                Ok(applied) => {
                    release(tx)?;
                    if applied.stale_override {
                        read_only = read_only.or(Some(ReadOnlyReason::OverrideWithoutOccurrence));
                    }
                    event_id = Some(applied.event_id);
                }
                Err(error) if unreadable(&error) => {
                    undo(tx)?;
                    read_only = Some(ReadOnlyReason::Unreadable);
                }
                Err(error) => return Err(error),
            }
        }
        let base = match &event_id {
            Some(id) => sync_apply::snapshot(tx, id)?,
            None => None,
        };
        let update = LinkUpdate {
            event_id: event_id.as_deref(),
            remote_id: Some(&item.remote_id),
            version: Some(&item.version),
            payload: Some(&item.payload),
            base: base.as_ref(),
            state: SyncLinkState::Synced,
            read_only,
            title: &series.title,
            uid: &series.uid,
        };
        match link {
            Some(link) => update_link(tx, link.id, &update, at)?,
            None => {
                tx.execute(
                    "INSERT INTO sync_links(calendar_id, item_key, uid, state, updated_at)
                     VALUES (?1, ?2, ?3, 'synced', ?4)",
                    params![calendar.id, series.key, series.uid, at],
                )
                .map_err(sql_error)?;
                update_link(tx, tx.last_insert_rowid(), &update, at)?;
            }
        }
        if let Some(id) = &event_id {
            unqueue(tx, id)?;
        }
        if let Some(old_id) = removed {
            unqueue(tx, old_id)?;
        }
        if let (Some(_), Some(id), Some(state)) = (removed, &event_id, &base) {
            // Deleted here, changed (or not deletable) there: it comes back, and that is said.
            write_log(
                tx,
                at,
                &LogEntry {
                    account_id: Some(&calendar.account_id),
                    calendar_id: Some(&calendar.id),
                    event_id: Some(id),
                    title: &series.title,
                    event_time: Some(&state.master.start),
                    action: "pull_restore",
                    result: "ok",
                    detail: Some(
                        "deleted for good in Mosaic but still wanted by the server; the event came back",
                    ),
                },
            )?;
        }
        let mut result = change(
            if event_id.is_some() && removed.is_some() {
                SyncAction::PullRestore
            } else if event_id.is_some() {
                SyncAction::PullCreate
            } else {
                SyncAction::Hidden
            },
            &series.title,
            event_id.as_deref(),
            base.as_ref().map(|state| state.master.start.as_str()),
        );
        if event_id.is_some() {
            result.duplicate_of = tx
                .query_row(
                    "SELECT i.imported_event_id FROM event_imports i
                     JOIN events e ON e.id = i.imported_event_id
                     WHERE i.source_uid = ?1 AND i.recurrence_id = '' AND e.trashed_at IS NULL
                     LIMIT 1",
                    [&series.uid],
                    |row| row.get(0),
                )
                .optional()
                .map_err(sql_error)?;
        }
        return Ok(result);
    };
    if !mode.force
        && !mode.after_push
        && link.state == SyncLinkState::Synced
        && link.remote_id.as_deref() == Some(item.remote_id.as_str())
        && link.version.as_deref() == Some(item.version.as_str())
    {
        return Ok(change(
            SyncAction::Unchanged,
            &series.title,
            Some(event_id),
            Some(&local.master.start),
        ));
    }
    // Right after a write, what Mosaic has is what it sent: a different answer from the server
    // replaces something the person typed, so it is kept like any other local change.
    let local_changed =
        mode.after_push || (queued(tx, event_id)? && link.base.as_ref() != Some(&local));
    let writable = writable(link, calendar);
    let mut read_only = series.read_only;
    if let Some(reason @ (ReadOnlyReason::Unreadable | ReadOnlyReason::ConditionalWritesRefused)) =
        link.read_only
        && link.version.as_deref() == Some(item.version.as_str())
    {
        // What the server has now couldn't be read, or couldn't be written over: the event
        // stays read-only until the server has another version, whatever the copy kept here
        // says.
        read_only = Some(reason);
    }
    let mut keep_local = false;
    let mut sent_part = None;
    let mut conflict = None;
    let mut after = local.clone();
    match &series.content {
        None if series.read_only == Some(ReadOnlyReason::Cancelled) => {
            // A cancelled event is not shown: it goes to Trash like one the server deleted.
            sync_apply::trash(
                tx,
                event_id,
                at,
                &format!("Cancelled in the calendar {}", calendar.name),
            )?;
            after = sync_apply::snapshot(tx, event_id)?.unwrap_or(after);
        }
        // The new version can't be read: what Mosaic has stays as it is, read-only.
        None => {}
        Some(content) => {
            savepoint(tx)?;
            match sync_apply::apply(
                tx,
                Some(event_id),
                Target::Remote(content),
                at,
                &summary,
                None,
            ) {
                Ok(applied) => {
                    if applied.stale_override {
                        read_only = read_only.or(Some(ReadOnlyReason::OverrideWithoutOccurrence));
                    }
                    let applied_state =
                        sync_apply::snapshot(tx, event_id)?.unwrap_or_else(|| local.clone());
                    let deleted_locally =
                        local.deleted && link.base.as_ref().is_some_and(|base| !base.deleted);
                    if mode.own_write
                        && !local_changed
                        && writable
                        && applied_state != local
                        && mode.more_to_send.is_some_and(|more| more(&applied_state))
                    {
                        // This pass sent less than the event has, and the rest can follow: the
                        // event stays as it is and queued, on top of what the server has now.
                        undo(tx)?;
                        keep_local = true;
                        sent_part = Some(applied_state);
                    } else if local_changed
                        && writable
                        && (mode.own_write
                            || (applied_state != local
                                && !deleted_locally
                                && link.base.as_ref() == Some(&applied_state)))
                    {
                        // The server's change is nothing Mosaic shows (or the item is exactly
                        // what this pass wrote, and the event was changed again meanwhile): the
                        // edit made here stands and is sent on top of the new remote version.
                        undo(tx)?;
                        keep_local = true;
                    } else {
                        release(tx)?;
                        after = applied_state;
                    }
                }
                Err(error) if unreadable(&error) => {
                    undo(tx)?;
                    read_only = Some(ReadOnlyReason::Unreadable);
                }
                Err(error) => return Err(error),
            }
        }
    }
    if local_changed && !keep_local && after != local {
        let kind = if mode.after_push {
            SyncConflictKind::ServerChangedPushedEvent
        } else if !writable {
            SyncConflictKind::ReadOnlyLocalChange
        } else if local.deleted {
            SyncConflictKind::LocalDeletedRemoteChanged
        } else {
            SyncConflictKind::BothChanged
        };
        record_conflict(
            tx,
            calendar,
            event_id,
            &local.master.title,
            kind,
            &local,
            at,
        )?;
        conflict = Some(kind);
    }
    update_link(
        tx,
        link.id,
        &LinkUpdate {
            event_id: Some(event_id),
            remote_id: Some(&item.remote_id),
            version: Some(&item.version),
            payload: Some(&item.payload),
            base: if sent_part.is_some() {
                sent_part.as_ref()
            } else if keep_local {
                link.base.as_ref()
            } else {
                Some(&after)
            },
            state: SyncLinkState::Synced,
            read_only,
            title: &series.title,
            uid: &series.uid,
        },
        at,
    )?;
    if !keep_local {
        unqueue(tx, event_id)?;
    } else if sent_part.is_some() {
        // The rest goes with the next pass, without a wait.
        tx.execute(
            "UPDATE sync_outbox SET next_attempt_at = NULL WHERE event_id = ?1",
            [event_id],
        )
        .map_err(sql_error)?;
    }
    let action = if conflict.is_some() {
        SyncAction::Conflict
    } else if after == local {
        SyncAction::Unchanged
    } else if after.deleted {
        SyncAction::PullDelete
    } else if local.deleted {
        SyncAction::PullRestore
    } else {
        SyncAction::PullUpdate
    };
    let logged = match action {
        SyncAction::PullUpdate => Some("pull_update"),
        SyncAction::PullDelete => Some("pull_delete"),
        SyncAction::PullRestore => Some("pull_restore"),
        _ => None,
    };
    if let Some(name) = logged {
        write_log(
            tx,
            at,
            &LogEntry {
                account_id: Some(&calendar.account_id),
                calendar_id: Some(&calendar.id),
                event_id: Some(event_id),
                title: &series.title,
                event_time: Some(&after.master.start),
                action: name,
                result: "ok",
                detail: None,
            },
        )?;
    }
    let mut result = change(
        action,
        &series.title,
        Some(event_id),
        Some(&after.master.start),
    );
    result.conflict = conflict;
    Ok(result)
}

/// A linked series is gone from the server (its item was deleted, or no longer holds it).
fn reconcile_gone(
    tx: &Transaction<'_>,
    calendar: &CalendarContext,
    link: &Link,
    at: &str,
) -> Result<SyncChange> {
    let local = match &link.event_id {
        Some(id) => sync_apply::snapshot(tx, id)?,
        None => None,
    };
    let (Some(event_id), Some(local)) = (link.event_id.as_deref(), local) else {
        tx.execute("DELETE FROM sync_links WHERE id = ?1", [link.id])
            .map_err(sql_error)?;
        return Ok(change(SyncAction::Hidden, &link.title, None, None));
    };
    if link.state != SyncLinkState::Synced {
        return Ok(change(
            SyncAction::Unchanged,
            &link.title,
            Some(event_id),
            Some(&local.master.start),
        ));
    }
    let local_changed = queued(tx, event_id)? && link.base.as_ref() != Some(&local);
    let writable = writable(link, calendar);
    let log = |action: &'static str, result: &'static str, detail: Option<&'static str>| LogEntry {
        account_id: Some(&calendar.account_id),
        calendar_id: Some(&calendar.id),
        event_id: Some(event_id),
        title: &local.master.title,
        event_time: Some(&local.master.start),
        action,
        result,
        detail,
    };
    fn gone<'a>(link: &'a Link, event_id: &'a str, base: &'a SeriesState) -> LinkUpdate<'a> {
        LinkUpdate {
            event_id: Some(event_id),
            remote_id: None,
            version: None,
            payload: link.payload.as_deref(),
            base: Some(base),
            state: SyncLinkState::Gone,
            read_only: link.read_only,
            title: &link.title,
            uid: &link.uid,
        }
    }
    if local.deleted {
        // Deleted on both sides.
        update_link(tx, link.id, &gone(link, event_id, &local), at)?;
        unqueue(tx, event_id)?;
        return Ok(change(
            SyncAction::Unchanged,
            &link.title,
            Some(event_id),
            Some(&local.master.start),
        ));
    }
    if local_changed && writable {
        // Changed here, deleted there: the event is kept and created on the server again.
        update_link(
            tx,
            link.id,
            &LinkUpdate {
                state: SyncLinkState::PendingCreate,
                base: link.base.as_ref(),
                ..gone(link, event_id, &local)
            },
            at,
        )?;
        // Created again, it may be sendable where its update was not.
        wake_unsendable(tx, "event_id = ?2", event_id)?;
        write_log(
            tx,
            at,
            &log(
                "pull_delete",
                "kept",
                Some(
                    "deleted on the server but changed in Mosaic; the event is kept and sent again",
                ),
            ),
        )?;
        return Ok(change(
            SyncAction::KeptForRecreate,
            &link.title,
            Some(event_id),
            Some(&local.master.start),
        ));
    }
    let mut result = change(
        SyncAction::PullDelete,
        &link.title,
        Some(event_id),
        Some(&local.master.start),
    );
    if local_changed {
        record_conflict(
            tx,
            calendar,
            event_id,
            &local.master.title,
            SyncConflictKind::ReadOnlyLocalChange,
            &local,
            at,
        )?;
        result.conflict = Some(SyncConflictKind::ReadOnlyLocalChange);
    }
    sync_apply::trash(
        tx,
        event_id,
        at,
        &format!("Deleted from the calendar {}", calendar.name),
    )?;
    let after = sync_apply::snapshot(tx, event_id)?.unwrap_or(local.clone());
    update_link(tx, link.id, &gone(link, event_id, &after), at)?;
    unqueue(tx, event_id)?;
    write_log(tx, at, &log("pull_delete", "ok", None))?;
    Ok(result)
}

/// The link a series of `item` belongs to: the one already at that remote id, else one for the
/// same UID that has no remote item (an event created here whose creation wasn't confirmed, or
/// one deleted on both sides that is back).
fn find_link(
    conn: &Connection,
    calendar_id: &str,
    item: &RemoteItem,
    series: &RemoteSeries,
) -> Result<Option<Link>> {
    let found = links(
        conn,
        "calendar_id = ?1 AND remote_id = ?2 AND item_key = ?3",
        &[&calendar_id, &item.remote_id, &series.key],
    )?
    .into_iter()
    .next();
    if found.is_some() {
        return Ok(found);
    }
    Ok(links(
        conn,
        "calendar_id = ?1 AND uid = ?2 AND item_key = ?3 AND remote_id IS NULL",
        &[&calendar_id, &series.uid, &series.key],
    )?
    .into_iter()
    .next())
}

impl PlannerStore {
    pub fn sync_accounts(&self) -> Result<Vec<SyncAccount>> {
        if !present(&self.conn)? {
            return Ok(Vec::new());
        }
        let mut statement = self
            .conn
            .prepare(&format!(
                "SELECT {ACCOUNT_COLUMNS} FROM sync_accounts ORDER BY created_at, id"
            ))
            .map_err(sql_error)?;
        statement
            .query_map([], row_to_account)
            .map_err(sql_error)?
            .collect::<std::result::Result<_, _>>()
            .map_err(sql_error)
    }

    pub fn sync_account(&self, id: &str) -> Result<SyncAccount> {
        self.sync_accounts()?
            .into_iter()
            .find(|account| account.id == id)
            .ok_or_else(|| Error::NotFound(format!("calendar sync account/{id}")))
    }

    pub fn sync_calendars(&self, account_id: Option<&str>) -> Result<Vec<SyncCalendar>> {
        if !present(&self.conn)? {
            return Ok(Vec::new());
        }
        let mut statement = self
            .conn
            .prepare(&format!(
                "{CALENDAR_SELECT} WHERE (?1 IS NULL OR c.account_id = ?1) ORDER BY c.name, c.id"
            ))
            .map_err(sql_error)?;
        statement
            .query_map([account_id], row_to_calendar)
            .map_err(sql_error)?
            .collect::<std::result::Result<_, _>>()
            .map_err(sql_error)
    }

    /// Adds an account. This is the first thing that creates the sync tables in a vault.
    /// The id of the vault this sync data was set up in, once one is recorded.
    pub(crate) fn sync_vault(&self) -> Result<Option<String>> {
        if !present(&self.conn)? {
            return Ok(None);
        }
        self.conn
            .query_row("SELECT vault_id FROM sync_meta WHERE id = 1", [], |row| {
                row.get(0)
            })
            .optional()
            .map(Option::flatten)
            .map_err(sql_error)
    }

    pub(crate) fn sync_set_vault(&mut self, vault_id: Option<&str>) -> Result<()> {
        if !present(&self.conn)? {
            return Ok(());
        }
        self.conn
            .execute(
                "UPDATE sync_meta SET vault_id = ?1 WHERE id = 1",
                [vault_id],
            )
            .map(drop)
            .map_err(sql_error)
    }

    pub fn sync_add_account(&mut self, input: NewSyncAccount, at: &str) -> Result<SyncAccount> {
        let name = input.name.trim().to_string();
        if name.is_empty() || input.provider.trim().is_empty() {
            return Err(Error::Invalid(
                "a calendar account needs a name and a provider".into(),
            ));
        }
        let tx = write_transaction(&mut self.conn)?;
        ensure_schema(&tx)?;
        let id = uuid::Uuid::new_v4().to_string();
        tx.execute(
            "INSERT INTO sync_accounts(id, provider, name, config_json, status, created_at,
                                       updated_at)
             VALUES (?1, ?2, ?3, ?4, 'active', ?5, ?5)",
            params![id, input.provider.trim(), name, json(&input.config)?, at],
        )
        .map_err(sql_error)?;
        tx.commit().map_err(sql_error)?;
        self.sync_account(&id)
    }

    pub fn sync_update_account(
        &mut self,
        id: &str,
        name: Option<&str>,
        config: Option<&serde_json::Value>,
        at: &str,
    ) -> Result<SyncAccount> {
        require(&self.conn)?;
        if name.is_some_and(|name| name.trim().is_empty()) {
            return Err(Error::Invalid("a calendar account needs a name".into()));
        }
        let changed = self
            .conn
            .execute(
                "UPDATE sync_accounts SET name = COALESCE(?2, name),
                  config_json = COALESCE(?3, config_json), updated_at = ?4 WHERE id = ?1",
                params![id, name.map(str::trim), config.map(json).transpose()?, at],
            )
            .map_err(sql_error)?;
        if changed == 0 {
            return Err(Error::NotFound(format!("calendar sync account/{id}")));
        }
        self.sync_account(id)
    }

    /// Sets whether the account syncs. Making it active again also ends any wait after errors.
    pub fn sync_set_account_status(
        &mut self,
        id: &str,
        status: SyncAccountStatus,
        detail: Option<&str>,
        at: &str,
    ) -> Result<SyncAccount> {
        require(&self.conn)?;
        let changed = self
            .conn
            .execute(
                "UPDATE sync_accounts SET status = ?2, status_detail = ?3, updated_at = ?4,
                  failures = CASE WHEN ?2 = 'active' THEN 0 ELSE failures END,
                  backoff_until = CASE WHEN ?2 = 'active' THEN NULL ELSE backoff_until END
                 WHERE id = ?1",
                params![id, status.as_str(), detail, at],
            )
            .map_err(sql_error)?;
        if changed == 0 {
            return Err(Error::NotFound(format!("calendar sync account/{id}")));
        }
        self.sync_account(id)
    }

    /// Records how a pass ended: success clears the error and the wait, and ends "needs
    /// setup"; a failure keeps the message and waits until `backoff_until` before the next
    /// pass. With `needs_setup`, the failure is something to set up outside Mosaic: the account
    /// says so until a pass works.
    pub(crate) fn sync_account_result(
        &mut self,
        id: &str,
        error: Option<&str>,
        backoff_until: Option<&str>,
        needs_setup: bool,
        at: &str,
    ) -> Result<()> {
        require(&self.conn)?;
        let write = |needs_setup: bool| {
            self.conn.execute(
                "UPDATE sync_accounts SET
                  last_sync_at = CASE WHEN ?2 IS NULL THEN ?4 ELSE last_sync_at END,
                  last_error = ?2,
                  failures = CASE WHEN ?2 IS NULL THEN 0 ELSE failures + 1 END,
                  status_detail = CASE
                    WHEN ?5 THEN ?2
                    WHEN ?2 IS NULL AND status = 'needs_setup' THEN NULL
                    ELSE status_detail END,
                  status = CASE
                    WHEN ?5 AND status = 'active' THEN 'needs_setup'
                    WHEN ?2 IS NULL AND status = 'needs_setup' THEN 'active'
                    ELSE status END,
                  backoff_until = ?3, updated_at = ?4 WHERE id = ?1",
                params![id, error, backoff_until, at, needs_setup],
            )
        };
        match write(needs_setup && error.is_some()) {
            Ok(_) => Ok(()),
            // A database whose table cannot hold "needs setup": the failure and the wait are
            // still recorded, so the account is not tried again at once, and the pass says why
            // the state is missing.
            Err(refused) if cannot_hold_status(&refused) => {
                write(false).map_err(sql_error)?;
                Err(Error::Invalid(STATUS_NOT_STORABLE.into()))
            }
            Err(other) => Err(sql_error(other)),
        }
    }

    /// Records that the account waits for something to be set up outside Mosaic, found while
    /// its calendars were listed rather than in a pass: the account says what, and nothing
    /// else about it changes (when the next pass is due, how often it failed). An account
    /// that is paused or waits for new credentials keeps saying that.
    pub(crate) fn sync_account_needs_setup(
        &mut self,
        id: &str,
        message: &str,
        at: &str,
    ) -> Result<()> {
        require(&self.conn)?;
        match self.conn.execute(
            "UPDATE sync_accounts SET status = 'needs_setup', status_detail = ?2, updated_at = ?3
             WHERE id = ?1 AND status IN ('active', 'needs_setup')",
            params![id, message, at],
        ) {
            Ok(_) => Ok(()),
            Err(refused) if cannot_hold_status(&refused) => {
                Err(Error::Invalid(STATUS_NOT_STORABLE.into()))
            }
            Err(other) => Err(sql_error(other)),
        }
    }

    /// Has everything in a calendar listed again at the next pass, by forgetting where the
    /// last one stopped. The listing is compared with what Mosaic holds as any other, so the
    /// deletion guard applies to what it finds missing.
    pub fn sync_relist_calendar(&mut self, calendar_id: &str, at: &str) -> Result<SyncCalendar> {
        require(&self.conn)?;
        let calendar = self.sync_calendar(calendar_id)?;
        self.conn
            .execute(
                "UPDATE sync_calendars SET cursor = NULL, last_error = NULL WHERE id = ?1",
                [calendar_id],
            )
            .map_err(sql_error)?;
        write_log(
            &self.conn,
            at,
            &LogEntry {
                account_id: Some(&calendar.account_id),
                calendar_id: Some(calendar_id),
                title: &calendar.name,
                action: "calendar",
                result: "relist",
                detail: Some("everything in the calendar is listed again at the next pass"),
                ..LogEntry::default()
            },
        )?;
        self.sync_calendar(calendar_id)
    }

    /// Forgets the account, its calendars, links, queue entries and conflicts. Its events stay in
    /// Mosaic as ordinary local events, or go to Mosaic's Trash with `trash_events`. Nothing is
    /// changed on the server either way.
    pub fn sync_remove_account(&mut self, id: &str, trash_events: bool, at: &str) -> Result<()> {
        require(&self.conn)?;
        let tx = write_transaction(&mut self.conn)?;
        let name: String = tx
            .query_row(
                "SELECT name FROM sync_accounts WHERE id = ?1",
                [id],
                |row| row.get(0),
            )
            .optional()
            .map_err(sql_error)?
            .ok_or_else(|| Error::NotFound(format!("calendar sync account/{id}")))?;
        let events = {
            let mut statement = tx
                .prepare(
                    "SELECT l.event_id FROM sync_links l JOIN sync_calendars c
                       ON c.id = l.calendar_id
                     WHERE c.account_id = ?1 AND l.event_id IS NOT NULL",
                )
                .map_err(sql_error)?;
            statement
                .query_map([id], |row| row.get::<_, String>(0))
                .map_err(sql_error)?
                .collect::<std::result::Result<Vec<_>, _>>()
                .map_err(sql_error)?
        };
        tx.execute("DELETE FROM sync_conflicts WHERE account_id = ?1", [id])
            .map_err(sql_error)?;
        // Calendars and links go with the account. The tables say so too (ON DELETE CASCADE),
        // but that only acts on a connection with foreign keys switched on.
        tx.execute(
            "DELETE FROM sync_links WHERE calendar_id IN
               (SELECT id FROM sync_calendars WHERE account_id = ?1)",
            [id],
        )
        .map_err(sql_error)?;
        tx.execute("DELETE FROM sync_calendars WHERE account_id = ?1", [id])
            .map_err(sql_error)?;
        tx.execute("DELETE FROM sync_accounts WHERE id = ?1", [id])
            .map_err(sql_error)?;
        // With no account left, the next one connected decides which vault syncs.
        tx.execute(
            "UPDATE sync_meta SET vault_id = NULL
             WHERE NOT EXISTS (SELECT 1 FROM sync_accounts)",
            [],
        )
        .map_err(sql_error)?;
        for event in &events {
            unqueue(&tx, event)?;
            if trash_events {
                sync_apply::trash(
                    &tx,
                    event,
                    at,
                    &format!("Calendar account {name} was removed"),
                )?;
            }
        }
        write_log(
            &tx,
            at,
            &LogEntry {
                title: &name,
                action: "account",
                result: "ok",
                detail: Some(if trash_events {
                    "account removed; its events were moved to Mosaic's Trash"
                } else {
                    "account removed; its events stay in Mosaic"
                }),
                ..LogEntry::default()
            },
        )?;
        tx.commit().map_err(sql_error)
    }

    /// Stores the calendars the account lists now. New ones start switched off; one that is no
    /// longer listed is marked missing and keeps its events.
    pub(crate) fn sync_store_calendars(
        &mut self,
        account_id: &str,
        remote: &[RemoteCalendar],
    ) -> Result<()> {
        require(&self.conn)?;
        let tx = write_transaction(&mut self.conn)?;
        tx.execute(
            "UPDATE sync_calendars SET missing = 1 WHERE account_id = ?1",
            [account_id],
        )
        .map_err(sql_error)?;
        for calendar in remote {
            tx.execute(
                "INSERT INTO sync_calendars(id, account_id, remote_id, name, color,
                                            server_read_only)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6)
                 ON CONFLICT(account_id, remote_id) DO UPDATE SET name = ?4, color = ?5,
                   server_read_only = ?6, missing = 0",
                params![
                    uuid::Uuid::new_v4().to_string(),
                    account_id,
                    calendar.remote_id,
                    calendar.name,
                    calendar.color,
                    calendar.read_only
                ],
            )
            .map_err(sql_error)?;
        }
        tx.commit().map_err(sql_error)
    }

    /// Switches a calendar's syncing on or off, or makes it read-only in Mosaic.
    pub fn sync_set_calendar(
        &mut self,
        calendar_id: &str,
        enabled: Option<bool>,
        read_only: Option<bool>,
    ) -> Result<SyncCalendar> {
        require(&self.conn)?;
        let changed = self
            .conn
            .execute(
                "UPDATE sync_calendars SET enabled = COALESCE(?2, enabled),
                  user_read_only = COALESCE(?3, user_read_only) WHERE id = ?1",
                params![calendar_id, enabled, read_only],
            )
            .map_err(sql_error)?;
        if changed == 0 {
            return Err(Error::NotFound(format!("synced calendar/{calendar_id}")));
        }
        self.sync_calendar(calendar_id)
    }

    pub fn sync_calendar(&self, calendar_id: &str) -> Result<SyncCalendar> {
        self.sync_calendars(None)?
            .into_iter()
            .find(|calendar| calendar.id == calendar_id)
            .ok_or_else(|| Error::NotFound(format!("synced calendar/{calendar_id}")))
    }

    /// Allows the deletions a pass held back for this calendar, for the next pass only and for
    /// no more events than were reported. `seen_at` and `seen_deletions` name the report the
    /// person looked at ([`SyncGuardTrip::at`] and its count): when a later pass has replaced
    /// it, with other numbers or the same, nothing is allowed and the answer says to look again.
    pub fn sync_confirm_deletions(
        &mut self,
        calendar_id: &str,
        seen_at: &str,
        seen_deletions: u32,
    ) -> Result<SyncCalendar> {
        require(&self.conn)?;
        let tx = write_transaction(&mut self.conn)?;
        let held: Option<String> = tx
            .query_row(
                "SELECT guard_json FROM sync_calendars WHERE id = ?1",
                [calendar_id],
                |row| row.get(0),
            )
            .optional()
            .map_err(sql_error)?
            .ok_or_else(|| Error::NotFound(format!("synced calendar/{calendar_id}")))?;
        let Some(StoredTrip { trip, events }) =
            held.and_then(|value| serde_json::from_str::<StoredTrip>(&value).ok())
        else {
            return Err(Error::Invalid(
                "this calendar has no deletions waiting for confirmation".into(),
            ));
        };
        if trip.at != seen_at || trip.deletions != seen_deletions {
            return Err(Error::Planner {
                code: ErrorCode::Conflict,
                message: GUARD_CHANGED.into(),
            });
        }
        let approval = Approval {
            direction: trip.direction,
            deletions: trip.deletions,
            events,
        };
        tx.execute(
            "UPDATE sync_calendars SET guard_json = NULL, approval_json = ?2 WHERE id = ?1",
            params![calendar_id, json(&approval)?],
        )
        .map_err(sql_error)?;
        tx.commit().map_err(sql_error)?;
        self.sync_calendar(calendar_id)
    }

    /// Whether the person allowed `deletions` in `direction` for this pass: no more than they
    /// were shown, and, where the approval names them, none but those (`events`, the ids of
    /// the events this pass would delete; a deletion this pass can't name counts only).
    pub(crate) fn sync_deletions_approved(
        &self,
        calendar_id: &str,
        direction: SyncDirection,
        deletions: u32,
        events: &[String],
    ) -> Result<bool> {
        let approval: Option<String> = self
            .conn
            .query_row(
                "SELECT approval_json FROM sync_calendars WHERE id = ?1",
                [calendar_id],
                |row| row.get(0),
            )
            .optional()
            .map_err(sql_error)?
            .flatten();
        Ok(approval
            .and_then(|value| serde_json::from_str::<Approval>(&value).ok())
            .is_some_and(|approval| {
                approval.direction == direction
                    && deletions <= approval.deletions
                    && approval
                        .events
                        .as_ref()
                        .is_none_or(|allowed| events.iter().all(|event| allowed.contains(event)))
            }))
    }

    /// Records that a pass held deletions back (`trip`), or (`used`) that a pass got through the
    /// check for that direction: an approval for it is used up and an earlier hold is over.
    pub(crate) fn sync_set_guard(
        &mut self,
        calendar_id: &str,
        trip: Option<(&SyncGuardTrip, &[String])>,
        used: Option<SyncDirection>,
        at: &str,
    ) -> Result<()> {
        let tx = write_transaction(&mut self.conn)?;
        let calendar = calendar_context(&tx, calendar_id)?;
        if let Some((trip, events)) = trip {
            let stored = StoredTrip {
                trip: trip.clone(),
                events: Some(events.to_vec()),
            };
            tx.execute(
                "UPDATE sync_calendars SET guard_json = ?2, approval_json = NULL WHERE id = ?1",
                params![calendar_id, json(&stored)?],
            )
            .map_err(sql_error)?;
            let detail = format!(
                "{} of {} events would be {}; nothing was deleted, waiting for confirmation",
                trip.deletions,
                trip.total,
                match trip.direction {
                    SyncDirection::Pull =>
                        "moved to Mosaic's Trash because the server no longer has them",
                    SyncDirection::Push => "deleted on the server",
                }
            );
            write_log(
                &tx,
                at,
                &LogEntry {
                    account_id: Some(&calendar.account_id),
                    calendar_id: Some(calendar_id),
                    title: &calendar.name,
                    action: "guard",
                    result: "held",
                    detail: Some(&detail),
                    ..LogEntry::default()
                },
            )?;
        }
        if let Some(direction) = used {
            let (approval, held): (Option<String>, Option<String>) = tx
                .query_row(
                    "SELECT approval_json, guard_json FROM sync_calendars WHERE id = ?1",
                    [calendar_id],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )
                .map_err(sql_error)?;
            if approval
                .and_then(|value| serde_json::from_str::<Approval>(&value).ok())
                .is_some_and(|approval| approval.direction == direction)
            {
                tx.execute(
                    "UPDATE sync_calendars SET approval_json = NULL WHERE id = ?1",
                    [calendar_id],
                )
                .map_err(sql_error)?;
            }
            if held
                .and_then(|value| serde_json::from_str::<SyncGuardTrip>(&value).ok())
                .is_some_and(|trip| trip.direction == direction)
            {
                tx.execute(
                    "UPDATE sync_calendars SET guard_json = NULL WHERE id = ?1",
                    [calendar_id],
                )
                .map_err(sql_error)?;
            }
        }
        tx.commit().map_err(sql_error)
    }

    pub(crate) fn sync_calendar_cursor(&self, calendar_id: &str) -> Result<Option<String>> {
        self.conn
            .query_row(
                "SELECT cursor FROM sync_calendars WHERE id = ?1",
                [calendar_id],
                |row| row.get(0),
            )
            .map_err(sql_error)
    }

    /// Records the end of a calendar's pull (`cursor` is where the next one starts) or its error.
    pub(crate) fn sync_calendar_result(
        &mut self,
        calendar_id: &str,
        cursor: Option<Option<&str>>,
        error: Option<&str>,
        at: &str,
    ) -> Result<()> {
        if let Some(cursor) = cursor {
            self.conn
                .execute(
                    "UPDATE sync_calendars SET cursor = ?2 WHERE id = ?1",
                    params![calendar_id, cursor],
                )
                .map_err(sql_error)?;
        }
        self.conn
            .execute(
                "UPDATE sync_calendars SET last_error = ?2,
                  last_sync_at = CASE WHEN ?2 IS NULL THEN ?3 ELSE last_sync_at END
                 WHERE id = ?1",
                params![calendar_id, error, at],
            )
            .map(drop)
            .map_err(sql_error)
    }

    /// The remote items of a calendar that Mosaic holds, with their versions.
    pub(crate) fn sync_known_items(&self, calendar_id: &str) -> Result<Vec<(String, String)>> {
        let mut statement = self
            .conn
            .prepare(
                "SELECT DISTINCT remote_id, COALESCE(version, '') FROM sync_links
                 WHERE calendar_id = ?1 AND remote_id IS NOT NULL ORDER BY remote_id",
            )
            .map_err(sql_error)?;
        statement
            .query_map([calendar_id], |row| Ok((row.get(0)?, row.get(1)?)))
            .map_err(sql_error)?
            .collect::<std::result::Result<_, _>>()
            .map_err(sql_error)
    }

    /// For the deletion guard: how many events of the calendar are shown in Mosaic, and which of
    /// `removed` would go to Trash (their event ids and titles) because nothing changed them here.
    pub(crate) fn sync_pull_deletions(
        &self,
        calendar_id: &str,
        removed: &[String],
    ) -> Result<(u32, Vec<(String, String)>)> {
        let calendar = calendar_context(&self.conn, calendar_id)?;
        let all = links(
            &self.conn,
            "calendar_id = ?1 AND state = 'synced' AND event_id IS NOT NULL",
            &[&calendar_id],
        )?;
        let removed: HashSet<&str> = removed.iter().map(String::as_str).collect();
        let mut total = 0;
        let mut titles = Vec::new();
        for link in all {
            let Some(event_id) = link.event_id.as_deref() else {
                continue;
            };
            let Some(local) = sync_apply::snapshot(&self.conn, event_id)? else {
                continue;
            };
            if local.deleted {
                continue;
            }
            total += 1;
            if !link
                .remote_id
                .as_deref()
                .is_some_and(|id| removed.contains(id))
            {
                continue;
            }
            let changed = queued(&self.conn, event_id)? && link.base.as_ref() != Some(&local);
            let writable = writable(&link, &calendar);
            if !(changed && writable) {
                titles.push((event_id.to_string(), local.master.title));
            }
        }
        Ok((total, titles))
    }

    /// How many events of the calendar exist on the server as far as Mosaic knows.
    pub(crate) fn sync_remote_count(&self, calendar_id: &str) -> Result<u32> {
        self.conn
            .query_row(
                "SELECT COUNT(*) FROM sync_links WHERE calendar_id = ?1 AND state = 'synced'
                 AND event_id IS NOT NULL",
                [calendar_id],
                |row| row.get(0),
            )
            .map_err(sql_error)
    }

    /// A remote item moved: the link at `from` now belongs to `to`. Only when it holds `uid`.
    pub(crate) fn sync_rebind(
        &mut self,
        calendar_id: &str,
        from: &str,
        to: &str,
        uid: &str,
    ) -> Result<bool> {
        let taken: bool = self
            .conn
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM sync_links WHERE calendar_id = ?1 AND remote_id = ?2)",
                params![calendar_id, to],
                |row| row.get(0),
            )
            .map_err(sql_error)?;
        if taken {
            return Ok(false);
        }
        // The version is cleared so the item at its new place is read as changed.
        let moved = self
            .conn
            .execute(
                "UPDATE sync_links SET remote_id = ?3, version = NULL
                 WHERE calendar_id = ?1 AND remote_id = ?2
                   AND EXISTS (SELECT 1 FROM sync_links s WHERE s.calendar_id = ?1
                               AND s.remote_id = ?2 AND s.uid = ?4)",
                params![calendar_id, from, to, uid],
            )
            .map_err(sql_error)?;
        Ok(moved > 0)
    }

    /// The UIDs held by the links of the remote items `remote_ids`.
    pub(crate) fn sync_uids_at(
        &self,
        calendar_id: &str,
        remote_ids: &[String],
    ) -> Result<Vec<(String, String)>> {
        let mut found = Vec::new();
        for remote_id in remote_ids {
            for link in links(
                &self.conn,
                "calendar_id = ?1 AND remote_id = ?2",
                &[&calendar_id, remote_id],
            )? {
                found.push((link.uid, remote_id.clone()));
            }
        }
        Ok(found)
    }

    /// Reconciles one remote item with what Mosaic has, in one transaction. `decoded` is the
    /// item's payload as its provider read it.
    pub(crate) fn sync_reconcile_item(
        &mut self,
        calendar_id: &str,
        item: &RemoteItem,
        decoded: &[RemoteSeries],
        at: &str,
        mode: ReconcileMode<'_>,
    ) -> Result<Vec<SyncChange>> {
        let tx = write_transaction(&mut self.conn)?;
        let calendar = calendar_context(&tx, calendar_id)?;
        act_as_sync(&tx, &calendar.name)?;
        let mut changes = Vec::new();
        let held = links(
            &tx,
            "calendar_id = ?1 AND remote_id = ?2",
            &[&calendar_id, &item.remote_id],
        )?;
        let unreadable = !decoded.is_empty()
            && decoded.iter().all(|series| {
                series.uid.is_empty() && series.read_only == Some(ReadOnlyReason::Unreadable)
            });
        if unreadable && !held.is_empty() {
            // The item can't be read any more (damaged, or grown past the size limit). That is
            // not a deletion: its events stay as they are, read-only, until it reads again.
            for link in &held {
                tx.execute(
                    "UPDATE sync_links SET version = ?2, read_only = ?3, updated_at = ?4
                     WHERE id = ?1",
                    params![
                        link.id,
                        item.version,
                        ReadOnlyReason::Unreadable.as_str(),
                        at
                    ],
                )
                .map_err(sql_error)?;
                changes.push(change(
                    SyncAction::Unchanged,
                    &link.title,
                    link.event_id.as_deref(),
                    None,
                ));
            }
            finish(tx, mode.dry_run)?;
            return Ok(changes);
        }
        let mut seen = HashSet::new();
        for series in decoded {
            if !seen.insert(series.key.clone()) {
                continue;
            }
            let link = find_link(&tx, calendar_id, item, series)?;
            changes.push(reconcile_series(
                &tx, &calendar, link, item, series, at, mode,
            )?);
        }
        for link in &held {
            if !seen.contains(&link.item_key) {
                changes.push(reconcile_gone(&tx, &calendar, link, at)?);
            }
        }
        finish(tx, mode.dry_run)?;
        Ok(changes)
    }

    /// Reconciles a remote item that is gone from the server.
    pub(crate) fn sync_reconcile_removed(
        &mut self,
        calendar_id: &str,
        remote_id: &str,
        at: &str,
        dry_run: bool,
    ) -> Result<Vec<SyncChange>> {
        let tx = write_transaction(&mut self.conn)?;
        let calendar = calendar_context(&tx, calendar_id)?;
        act_as_sync(&tx, &calendar.name)?;
        let mut changes = Vec::new();
        for link in links(
            &tx,
            "calendar_id = ?1 AND remote_id = ?2",
            &[&calendar_id, &remote_id],
        )? {
            changes.push(reconcile_gone(&tx, &calendar, &link, at)?);
        }
        finish(tx, dry_run)?;
        Ok(changes)
    }

    /// The queued events of a calendar that may be sent now, oldest first.
    pub(crate) fn sync_queued_events(&self, calendar_id: &str, at: &str) -> Result<Vec<String>> {
        let mut statement = self
            .conn
            .prepare(
                "SELECT o.event_id FROM sync_outbox o JOIN sync_links l ON l.event_id = o.event_id
                 WHERE l.calendar_id = ?1 AND (o.next_attempt_at IS NULL OR o.next_attempt_at <= ?2)
                 ORDER BY o.queued_at, o.event_id",
            )
            .map_err(sql_error)?;
        statement
            .query_map(params![calendar_id, at], |row| row.get(0))
            .map_err(sql_error)?
            .collect::<std::result::Result<_, _>>()
            .map_err(sql_error)
    }

    /// Decides what to send for a queued event. An entry with nothing to send is removed.
    ///
    /// A change to the times of a series whose times are fixed is undone here, in the same
    /// transaction that read it (so an edit made meanwhile can't be overwritten), and kept as a
    /// `read_only_local_change` conflict; the rest of the change is sent.
    pub(crate) fn sync_plan_push(
        &mut self,
        event_id: &str,
        dry_run: bool,
        at: &str,
    ) -> Result<PushPlan> {
        let tx = write_transaction(&mut self.conn)?;
        let plan = (|| {
            let Some(link) = link_of_event(&tx, event_id)? else {
                unqueue(&tx, event_id)?;
                return Ok(PushPlan::Nothing);
            };
            let mut local = match (sync_apply::snapshot(&tx, event_id)?, &link.base) {
                (Some(local), _) => local,
                // The event's row is gone for good (deleted outright instead of moved to
                // Trash): that is a deletion of the event both sides had.
                (None, Some(base)) if link.state == SyncLinkState::Synced && !base.deleted => {
                    SeriesState {
                        deleted: true,
                        ..base.clone()
                    }
                }
                // It never reached the server, or is gone there too: nothing is left of it.
                (None, _) => {
                    tx.execute("DELETE FROM sync_links WHERE id = ?1", [link.id])
                        .map_err(sql_error)?;
                    unqueue(&tx, event_id)?;
                    return Ok(PushPlan::Nothing);
                }
            };
            if link.base.as_ref() == Some(&local) {
                unqueue(&tx, event_id)?;
                return Ok(PushPlan::Nothing);
            }
            let calendar = calendar_context(&tx, &link.calendar_id)?;
            if link.read_only == Some(ReadOnlyReason::SeriesTimesFixed)
                && calendar.read_only.is_none()
                && link.state == SyncLinkState::Synced
                && !local.deleted
                && let Some(base) = &link.base
            {
                let merged = with_times_of(&local, base);
                if merged != local {
                    sync_apply::apply(
                        &tx,
                        Some(event_id),
                        Target::State(&merged),
                        at,
                        "Undid a change to the times of a series whose times can't change",
                        None,
                    )?;
                    record_conflict(
                        &tx,
                        &calendar,
                        event_id,
                        &local.master.title,
                        SyncConflictKind::ReadOnlyLocalChange,
                        &local,
                        at,
                    )?;
                    bump_store_revision(&tx, at)?;
                    local = sync_apply::snapshot(&tx, event_id)?.unwrap_or(merged);
                }
                if link.base.as_ref() == Some(&local) {
                    unqueue(&tx, event_id)?;
                    return Ok(PushPlan::Nothing);
                }
            }
            if let Some(reason) = link
                .read_only
                .filter(|reason| reason.blocks_everything())
                .or(calendar.read_only)
            {
                return Ok(match link.state {
                    SyncLinkState::Synced if link.payload.is_some() => {
                        PushPlan::Revert(Box::new(link))
                    }
                    _ => PushPlan::Held(format!("read-only: {}", reason.explanation())),
                });
            }
            Ok(match link.state {
                SyncLinkState::Synced if link.remote_id.is_none() || link.version.is_none() => {
                    PushPlan::Refresh(Box::new(link))
                }
                SyncLinkState::Synced if local.deleted => PushPlan::Delete(Box::new(link), local),
                SyncLinkState::Synced => PushPlan::Update(Box::new(link), local),
                SyncLinkState::PendingCreate | SyncLinkState::Gone if local.deleted => {
                    // Never reached the server, or is gone there too: nothing to delete.
                    tx.execute(
                        "UPDATE sync_links SET base_json = ?2, state = 'gone' WHERE id = ?1",
                        params![link.id, json(&local)?],
                    )
                    .map_err(sql_error)?;
                    unqueue(&tx, event_id)?;
                    PushPlan::Nothing
                }
                SyncLinkState::PendingCreate | SyncLinkState::Gone => {
                    PushPlan::Create(Box::new(link), local)
                }
            })
        })();
        match plan {
            Ok(plan) => {
                finish(tx, dry_run)?;
                Ok(plan)
            }
            Err(error) => Err(error),
        }
    }

    /// A remote update succeeded: what was sent is what both sides have. The version stays
    /// unknown until the item is read back.
    pub(crate) fn sync_record_pushed(
        &mut self,
        link_id: i64,
        remote_id: &str,
        pushed: &SeriesState,
        at: &str,
    ) -> Result<()> {
        self.conn
            .execute(
                "UPDATE sync_links SET remote_id = ?2, version = NULL, base_json = ?3,
                  state = 'synced', updated_at = ?4 WHERE id = ?1",
                params![link_id, remote_id, json(pushed)?, at],
            )
            .map(drop)
            .map_err(sql_error)
    }

    /// The server refused a conditional write of the event although its version is still
    /// `version`, the one the condition named. Retrying can't succeed: the event becomes
    /// read-only, so the change is put back and kept as a conflict instead of tried forever.
    /// `false`: the version did change, an ordinary conflict.
    pub(crate) fn sync_write_refused(
        &mut self,
        link_id: i64,
        version: &str,
        at: &str,
    ) -> Result<bool> {
        let tx = write_transaction(&mut self.conn)?;
        let changed = tx
            .execute(
                "UPDATE sync_links SET read_only = ?3, updated_at = ?4
                 WHERE id = ?1 AND version = ?2 AND state = 'synced' AND read_only IS NULL",
                params![
                    link_id,
                    version,
                    ReadOnlyReason::ConditionalWritesRefused.as_str(),
                    at
                ],
            )
            .map_err(sql_error)?;
        tx.commit().map_err(sql_error)?;
        Ok(changed > 0)
    }

    /// Creating the event was refused because the server already has an item for it, `remote_id`,
    /// and that item belongs to another entry here (the same event brought in by the calendar
    /// earlier, say). Creating it can never succeed: the event leaves the calendar and stays in
    /// Mosaic, instead of being tried at every pass. `false`: nothing here holds that item, so
    /// the create can be tried again.
    pub(crate) fn sync_create_refused(
        &mut self,
        link_id: i64,
        remote_id: &str,
        at: &str,
    ) -> Result<bool> {
        let tx = write_transaction(&mut self.conn)?;
        let Some(link) = links(&tx, "id = ?1", &[&link_id])?
            .into_iter()
            .next()
            .filter(|link| link.state == SyncLinkState::PendingCreate && link.remote_id.is_none())
        else {
            return Ok(false);
        };
        let held: bool = tx
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM sync_links
                 WHERE calendar_id = ?1 AND remote_id = ?2 AND id <> ?3)",
                params![link.calendar_id, remote_id, link_id],
                |row| row.get(0),
            )
            .map_err(sql_error)?;
        if !held {
            return Ok(false);
        }
        tx.execute("DELETE FROM sync_links WHERE id = ?1", [link_id])
            .map_err(sql_error)?;
        if let Some(event_id) = &link.event_id {
            unqueue(&tx, event_id)?;
        }
        bump_store_revision(&tx, at)?;
        tx.commit().map_err(sql_error)?;
        Ok(true)
    }

    /// How many passes running found that the server refuses to take this event and has none
    /// with its identity. The count is kept on the event's queue entry (`attempts`, while its
    /// `last_error` is [`CREATE_REFUSED`]), so it ends with the entry: when the event is
    /// created, given up on, or leaves its calendar. It does not come from the sync log, which
    /// is cut to its newest [`SYNC_LOG_LIMIT`] lines.
    #[cfg(test)]
    pub(crate) fn sync_create_refusals(&self, event_id: &str) -> Result<u32> {
        if !present(&self.conn)? {
            return Ok(0);
        }
        create_refusals(&self.conn, event_id)
    }

    /// The server refused to take the event at this pass and has none with its identity.
    /// `false`: it waits until `retry_at` and is offered again. `true`: this was the
    /// [`SYNC_CREATE_REFUSED_PASSES`]th pass running that ended so, and the event is given up
    /// on: it is no longer sent. It stays in its calendar in Mosaic, not on the server (its
    /// link stays `pending_create`, out of the queue), so that changing it queues it again
    /// with a count of its own.
    ///
    /// The count, the give-up and the line for the sync log (`entry`, whose detail is set
    /// here) are one transaction: none of them is recorded without the others.
    pub(crate) fn sync_create_refused_again(
        &mut self,
        link_id: i64,
        retry_at: &str,
        at: &str,
        entry: &LogEntry<'_>,
    ) -> Result<bool> {
        let tx = write_transaction(&mut self.conn)?;
        let event_id: Option<String> = tx
            .query_row(
                "SELECT event_id FROM sync_links WHERE id = ?1 AND state = 'pending_create'",
                [link_id],
                |row| row.get(0),
            )
            .optional()
            .map_err(sql_error)?
            .flatten();
        let Some(event_id) = event_id else {
            // Not a new event any more: nothing to count, and nothing to give up on.
            return Ok(false);
        };
        let refusals = create_refusals(&tx, &event_id)?.saturating_add(1);
        let given_up = refusals >= SYNC_CREATE_REFUSED_PASSES;
        if given_up {
            unqueue(&tx, &event_id)?;
            bump_store_revision(&tx, at)?;
        } else {
            queue(&tx, &event_id, at)?;
            tx.execute(
                "UPDATE sync_outbox SET attempts = ?2, last_error = ?3, next_attempt_at = ?4
                 WHERE event_id = ?1",
                params![event_id, refusals, CREATE_REFUSED, retry_at],
            )
            .map_err(sql_error)?;
        }
        let detail = if given_up {
            CREATE_GIVEN_UP
        } else {
            CREATE_REFUSED
        };
        write_log(
            &tx,
            at,
            &LogEntry {
                detail: Some(detail),
                ..entry.clone()
            },
        )?;
        tx.commit().map_err(sql_error)?;
        Ok(given_up)
    }

    /// A remote delete succeeded (or the item was already gone).
    pub(crate) fn sync_record_deleted(&mut self, link_id: i64, at: &str) -> Result<()> {
        let tx = write_transaction(&mut self.conn)?;
        let link = links(&tx, "id = ?1", &[&link_id])?.into_iter().next();
        if let Some(link) = link {
            let local = match &link.event_id {
                Some(id) => sync_apply::snapshot(&tx, id)?,
                None => None,
            };
            if local.is_none() {
                // The event has no row any more: nothing is left to remember it for.
                tx.execute("DELETE FROM sync_links WHERE id = ?1", [link.id])
                    .map_err(sql_error)?;
                if let Some(id) = &link.event_id {
                    unqueue(&tx, id)?;
                }
                return tx.commit().map_err(sql_error);
            }
            let deleted = local.as_ref().is_some_and(|local| local.deleted);
            // Restored from Trash while the delete was on its way: it stays queued and is created
            // again from what the link remembers.
            let base = if deleted {
                local.as_ref()
            } else {
                link.base.as_ref()
            };
            let mut tombstone = base.cloned();
            if let Some(state) = &mut tombstone {
                state.deleted = true;
            }
            update_link(
                &tx,
                link.id,
                &LinkUpdate {
                    event_id: link.event_id.as_deref(),
                    remote_id: None,
                    version: None,
                    payload: link.payload.as_deref(),
                    base: tombstone.as_ref(),
                    state: SyncLinkState::Gone,
                    read_only: link.read_only,
                    title: &link.title,
                    uid: &link.uid,
                },
                at,
            )?;
            if let (true, Some(id)) = (deleted, &link.event_id) {
                unqueue(&tx, id)?;
            }
        }
        tx.commit().map_err(sql_error)
    }

    /// A send failed for a reason the next pass may not fix: the event stays queued, tried again
    /// after `retry_at`.
    pub(crate) fn sync_push_failed(
        &mut self,
        event_id: &str,
        error: &str,
        retry_at: &str,
    ) -> Result<()> {
        self.conn
            .execute(
                "UPDATE sync_outbox SET attempts = attempts + 1, last_error = ?2,
                  next_attempt_at = ?3 WHERE event_id = ?1",
                params![event_id, error, retry_at],
            )
            .map(drop)
            .map_err(sql_error)
    }

    /// The calendar service can never take the change `refused` (the event's state as it was
    /// planned) as it is. Its queue entry stays, out of every pass and of the scheduler's
    /// count: `next_attempt_at` is [`UNSENDABLE_SENTINEL`] and `last_error` the marker with the
    /// fingerprints and `sentence`. The marker, the line for the sync log (`entry`, whose detail
    /// is set here) and the store's revision are one transaction; if it fails, the event stays
    /// queued as it was. The line is written only when the refused state or the sentence
    /// differs from the last marker of the entry, so a refusal that comes back after a change
    /// that doesn't touch the event (a new version on the server) is not logged again.
    pub(crate) fn sync_push_unsendable(
        &mut self,
        event_id: &str,
        refused: &SeriesState,
        sentence: &str,
        entry: &LogEntry<'_>,
        at: &str,
    ) -> Result<()> {
        let tx = write_transaction(&mut self.conn)?;
        let Some(link) = link_of_event(&tx, event_id)? else {
            return Ok(());
        };
        let (full, local) = unsendable_fingerprints(&tx, &link, refused)?;
        let before: Option<Option<String>> = tx
            .query_row(
                "SELECT last_error FROM sync_outbox WHERE event_id = ?1",
                [event_id],
                |row| row.get(0),
            )
            .optional()
            .map_err(sql_error)?;
        let told = before
            .flatten()
            .as_deref()
            .and_then(unsendable_parts)
            .is_some_and(|(_, told_local, told_sentence)| {
                told_local == local && told_sentence == sentence
            });
        queue(&tx, event_id, at)?;
        tx.execute(
            "UPDATE sync_outbox SET next_attempt_at = ?2, last_error = ?3 WHERE event_id = ?1",
            params![
                event_id,
                UNSENDABLE_SENTINEL,
                format!("{UNSENDABLE_PREFIX}{full}:{local}:{sentence}")
            ],
        )
        .map_err(sql_error)?;
        if !told {
            write_log(
                &tx,
                at,
                &LogEntry {
                    detail: Some(sentence),
                    ..entry.clone()
                },
            )?;
        }
        bump_store_revision(&tx, at)?;
        tx.commit().map_err(sql_error)
    }

    /// After a send and its read-back: the event still waits, and the server's version is the
    /// one the send started from (`before`), so the send added nothing although Mosaic has
    /// more. Sending it again would do the same.
    pub(crate) fn sync_sent_nothing_more(
        &self,
        event_id: &str,
        before: Option<&SeriesState>,
    ) -> Result<bool> {
        let Some(link) = link_of_event(&self.conn, event_id)? else {
            return Ok(false);
        };
        if !queued(&self.conn, event_id)? || link.base.as_ref() != before || before.is_none() {
            return Ok(false);
        }
        Ok(sync_apply::snapshot(&self.conn, event_id)?.as_ref() != before)
    }

    /// Lets every change that waits as unsendable be tried again when something it depended on
    /// changed: the event (from any path: the app, the command line, an AI app, the file), the
    /// link (moved, re-linked, created again, a new version from the server, read-only or not)
    /// or the calendar's read-only switches; or the event left its calendar. Runs at the start
    /// of every pass. Returns how many were woken.
    pub(crate) fn sync_wake_unsendable(&mut self, at: &str) -> Result<usize> {
        if !present(&self.conn)? {
            return Ok(0);
        }
        let tx = write_transaction(&mut self.conn)?;
        let mut woken = 0;
        for event_id in stale_unsendable(&tx)? {
            woken += wake_unsendable(&tx, "event_id = ?2", &event_id)?;
        }
        if woken > 0 {
            bump_store_revision(&tx, at)?;
        }
        tx.commit().map_err(sql_error)?;
        Ok(woken)
    }

    /// A calendar's complete listing came: every change of it that waits as unsendable is
    /// tried again.
    pub(crate) fn sync_wake_unsendable_in(&mut self, calendar_id: &str, at: &str) -> Result<()> {
        let tx = write_transaction(&mut self.conn)?;
        let woken = wake_unsendable(
            &tx,
            "event_id IN (SELECT event_id FROM sync_links
                          WHERE calendar_id = ?2 AND event_id IS NOT NULL)",
            calendar_id,
        )?;
        if woken > 0 {
            bump_store_revision(&tx, at)?;
        }
        tx.commit().map_err(sql_error)
    }

    pub(crate) fn sync_write_log(&mut self, at: &str, entry: &LogEntry<'_>) -> Result<()> {
        if !present(&self.conn)? {
            return Ok(());
        }
        write_log(&self.conn, at, entry)
    }

    /// Whether changes made in Mosaic are waiting to be sent at `at`: queued for a calendar that
    /// is synced, in an account that is active, and not waiting after a failed attempt.
    pub fn sync_has_outbound_work(&self, at: &str) -> Result<bool> {
        Ok(!self.sync_outbound_accounts(at)?.is_empty())
    }

    /// The accounts [`PlannerStore::sync_has_outbound_work`] is true for at `at`, by id: each
    /// has a change to send now. An account whose queued changes all wait for a later attempt
    /// is not among them.
    pub fn sync_outbound_accounts(&self, at: &str) -> Result<Vec<String>> {
        if !present(&self.conn)? {
            return Ok(Vec::new());
        }
        let mut statement = self
            .conn
            .prepare(
                "SELECT DISTINCT a.id FROM sync_outbox o
                   JOIN sync_links l ON l.event_id = o.event_id
                   JOIN sync_calendars c ON c.id = l.calendar_id
                   JOIN sync_accounts a ON a.id = c.account_id
                   WHERE (o.next_attempt_at IS NULL OR o.next_attempt_at <= ?1)
                     AND c.enabled = 1 AND c.missing = 0 AND a.status = 'active'
                   ORDER BY a.id",
            )
            .map_err(sql_error)?;
        let accounts = statement
            .query_map([at], |row| row.get(0))
            .map_err(sql_error)?
            .collect::<std::result::Result<Vec<String>, _>>()
            .map_err(sql_error)?;
        drop(statement);
        // A change the service couldn't take that changed since is work too: the pass wakes it
        // when it starts to push. Found here without writing.
        let stale = stale_unsendable(&self.conn)?;
        if stale.is_empty() {
            return Ok(accounts);
        }
        let mut statement = self
            .conn
            .prepare(
                "SELECT a.id FROM sync_links l
                   JOIN sync_calendars c ON c.id = l.calendar_id
                   JOIN sync_accounts a ON a.id = c.account_id
                   WHERE l.event_id = ?1
                     AND c.enabled = 1 AND c.missing = 0 AND a.status = 'active'",
            )
            .map_err(sql_error)?;
        let mut accounts = accounts;
        for event_id in stale {
            let found: Vec<String> = statement
                .query_map([&event_id], |row| row.get(0))
                .map_err(sql_error)?
                .collect::<std::result::Result<_, _>>()
                .map_err(sql_error)?;
            accounts.extend(found);
        }
        accounts.sort();
        accounts.dedup();
        Ok(accounts)
    }

    /// Where `event_id` (an event, or an edited occurrence of one) is synced, if it is.
    pub fn sync_event_info(&self, event_id: &str) -> Result<Option<EventSyncInfo>> {
        Ok(self
            .sync_event_infos()?
            .into_iter()
            .find(|info| info.event_id == event_id))
    }

    /// Every event that belongs to a synced calendar. Events not listed are local ("Mosaic").
    pub fn sync_event_infos(&self) -> Result<Vec<EventSyncInfo>> {
        if !present(&self.conn)? {
            return Ok(Vec::new());
        }
        let mut statement = self
            .conn
            .prepare(
                "SELECT l.event_id, l.calendar_id, c.account_id, l.state, l.read_only,
                        c.server_read_only, c.user_read_only,
                        o.event_id IS NOT NULL,
                        CASE WHEN o.next_attempt_at = ?1 THEN o.last_error END
                 FROM sync_links l JOIN sync_calendars c ON c.id = l.calendar_id
                 LEFT JOIN sync_outbox o ON o.event_id = l.event_id
                 WHERE l.event_id IS NOT NULL ORDER BY l.id",
            )
            .map_err(sql_error)?;
        // A marked change that changed since waits to be sent again, as the next pass will.
        let stale = stale_unsendable(&self.conn)?;
        statement
            .query_map([UNSENDABLE_SENTINEL], |row| {
                let event_id: String = row.get(0)?;
                let state: String = row.get(3)?;
                let reason: Option<String> = row.get(4)?;
                let server: bool = row.get(5)?;
                let user: bool = row.get(6)?;
                let queued: bool = row.get(7)?;
                let marker: Option<String> = row.get(8)?;
                let marker = marker.filter(|_| !stale.contains(&event_id));
                let unsendable = marker.as_deref().map(|marker| {
                    unsendable_parts(marker)
                        .map(|(_, _, sentence)| sentence.to_string())
                        .unwrap_or_default()
                });
                Ok(EventSyncInfo {
                    event_id,
                    calendar_id: row.get(1)?,
                    account_id: row.get(2)?,
                    state: SyncLinkState::parse(&state),
                    read_only: if server {
                        Some(ReadOnlyReason::CalendarReadOnlyOnServer)
                    } else if user {
                        Some(ReadOnlyReason::CalendarReadOnlyInMosaic)
                    } else {
                        reason.map(|value| {
                            ReadOnlyReason::parse(&value).unwrap_or(ReadOnlyReason::Unreadable)
                        })
                    },
                    pending: queued && unsendable.is_none(),
                    unsendable,
                })
            })
            .map_err(sql_error)?
            .collect::<std::result::Result<_, _>>()
            .map_err(sql_error)
    }

    /// Puts a local event into a synced calendar: it is created on the server at the next pass.
    /// This is the only way an event that wasn't made in a synced calendar is ever uploaded.
    pub fn sync_move_event_to_calendar(
        &mut self,
        event_id: &str,
        calendar_id: &str,
        edit: Option<UpdateEvent>,
        at: &str,
    ) -> Result<EventSyncInfo> {
        require(&self.conn)?;
        let tx = write_transaction(&mut self.conn)?;
        // The edit and the move are one change: a move that is refused leaves the event as
        // it was, at the revision the person's editor holds.
        if let Some(edit) = edit {
            let (before, after) = super::calendar::update_event_in(&tx, event_id, edit, at)?;
            record_activity(
                &tx,
                ("event", event_id),
                at,
                "updated",
                "Updated event series",
                Some(&before),
                Some(&after),
            )?;
        }
        let event = super::calendar::event_in(&tx, event_id)?;
        link_new_event(&tx, &event, calendar_id, at)?;
        record_activity(
            &tx,
            ("event", event_id),
            at,
            "moved",
            "Moved event to a synced calendar",
            Some(&event),
            Some(&event),
        )?;
        bump_store_revision(&tx, at)?;
        tx.commit().map_err(sql_error)?;
        self.sync_event_info(event_id)?
            .ok_or_else(|| Error::NotFound(format!("planner event/{event_id}")))
    }

    /// Creates an event in a synced calendar, in one transaction with its queue entry.
    pub fn sync_create_event_in_calendar(
        &mut self,
        input: CreateEvent,
        calendar_id: &str,
        at: &str,
    ) -> Result<PlannerEvent> {
        require(&self.conn)?;
        let tx = write_transaction(&mut self.conn)?;
        let event = super::calendar::insert_event(&tx, input, None, at)?;
        link_new_event(&tx, &event, calendar_id, at)?;
        record_activity(
            &tx,
            ("event", &event.id),
            at,
            "created",
            "Created event",
            None,
            Some(&event),
        )?;
        bump_store_revision(&tx, at)?;
        tx.commit().map_err(sql_error)?;
        Ok(event)
    }

    /// The sync log, newest first: at most `limit` entries with an id below `before_id`.
    pub fn sync_log(&self, before_id: Option<i64>, limit: usize) -> Result<Vec<SyncLogEntry>> {
        if !present(&self.conn)? {
            return Ok(Vec::new());
        }
        let mut statement = self
            .conn
            .prepare(
                "SELECT id, at, account_id, calendar_id, event_id, title, event_time, action,
                        result, detail FROM sync_log WHERE id < ?1 ORDER BY id DESC LIMIT ?2",
            )
            .map_err(sql_error)?;
        statement
            .query_map(
                params![
                    before_id.unwrap_or(i64::MAX),
                    i64::try_from(limit).unwrap_or(i64::MAX)
                ],
                |row| {
                    Ok(SyncLogEntry {
                        id: row.get(0)?,
                        at: row.get(1)?,
                        account_id: row.get(2)?,
                        calendar_id: row.get(3)?,
                        event_id: row.get(4)?,
                        title: row.get(5)?,
                        event_time: row.get(6)?,
                        action: row.get(7)?,
                        result: row.get(8)?,
                        detail: row.get(9)?,
                    })
                },
            )
            .map_err(sql_error)?
            .collect::<std::result::Result<_, _>>()
            .map_err(sql_error)
    }

    /// The versions sync replaced, newest first; with `include_resolved`, also the ones already
    /// restored or dismissed.
    pub fn sync_conflicts(&self, include_resolved: bool) -> Result<Vec<SyncConflict>> {
        if !present(&self.conn)? {
            return Ok(Vec::new());
        }
        let mut statement = self
            .conn
            .prepare(
                "SELECT id, occurred_at, account_id, calendar_id, event_id, title, kind,
                        local_json, resolved_at, resolution FROM sync_conflicts
                 WHERE ?1 OR resolved_at IS NULL ORDER BY id DESC",
            )
            .map_err(sql_error)?;
        let rows = statement
            .query_map([include_resolved], |row| {
                Ok((
                    SyncConflict {
                        id: row.get(0)?,
                        occurred_at: row.get(1)?,
                        account_id: row.get(2)?,
                        calendar_id: row.get(3)?,
                        event_id: row.get(4)?,
                        title: row.get(5)?,
                        kind: SyncConflictKind::parse(&row.get::<_, String>(6)?),
                        local: SeriesState::default(),
                        resolved_at: row.get(8)?,
                        resolution: row.get(9)?,
                    },
                    row.get::<_, String>(7)?,
                ))
            })
            .map_err(sql_error)?
            .collect::<std::result::Result<Vec<_>, _>>()
            .map_err(sql_error)?;
        rows.into_iter()
            .map(|(mut conflict, local)| {
                conflict.local = serde_json::from_str(&local).map_err(|error| {
                    Error::Invalid(format!("unreadable sync conflict: {error}"))
                })?;
                Ok(conflict)
            })
            .collect()
    }

    /// Brings back the version a conflict kept: the event is changed to it like an edit made in
    /// Mosaic, and so is sent to the server at the next pass.
    pub fn sync_restore_conflict(&mut self, conflict_id: i64, at: &str) -> Result<PlannerEvent> {
        let conflict = self
            .sync_conflicts(true)?
            .into_iter()
            .find(|conflict| conflict.id == conflict_id)
            .ok_or_else(|| Error::NotFound(format!("sync conflict/{conflict_id}")))?;
        if conflict.resolved_at.is_some() {
            return Err(Error::Invalid(
                "this conflict was already restored or dismissed".into(),
            ));
        }
        let tx = write_transaction(&mut self.conn)?;
        ensure_writable(&tx, &conflict.event_id)?;
        if let Some(current) = sync_apply::snapshot(&tx, &conflict.event_id)?
            && with_times_of(&conflict.local, &current) != conflict.local
        {
            ensure_times_writable(&tx, &conflict.event_id)?;
        }
        sync_apply::apply(
            &tx,
            Some(&conflict.event_id),
            Target::State(&conflict.local),
            at,
            "Restored the version from before a calendar sync conflict",
            None,
        )?;
        tx.execute(
            "UPDATE sync_conflicts SET resolved_at = ?2, resolution = 'restored' WHERE id = ?1",
            params![conflict_id, at],
        )
        .map_err(sql_error)?;
        prune_conflicts(&tx)?;
        let event = super::calendar::event_in(&tx, &conflict.event_id)?;
        tx.commit().map_err(sql_error)?;
        Ok(event)
    }

    /// Marks a conflict as seen: the server's version stays.
    pub fn sync_dismiss_conflict(&mut self, conflict_id: i64, at: &str) -> Result<()> {
        require(&self.conn)?;
        let changed = self
            .conn
            .execute(
                "UPDATE sync_conflicts SET resolved_at = ?2, resolution = 'dismissed'
                 WHERE id = ?1 AND resolved_at IS NULL",
                params![conflict_id, at],
            )
            .map_err(sql_error)?;
        if changed == 0 {
            return Err(Error::NotFound(format!("open sync conflict/{conflict_id}")));
        }
        prune_conflicts(&self.conn)
    }
}

/// The UID Mosaic gives an event it creates on a server: the one its `.ics` export uses.
fn own_uid(event_id: &str) -> String {
    format!("mosaic-{event_id}@local")
}

fn link_new_event(
    tx: &Transaction<'_>,
    event: &PlannerEvent,
    calendar_id: &str,
    at: &str,
) -> Result<()> {
    if event.series_id.is_some() {
        return Err(Error::Invalid(
            "this is one occurrence of a series: move the series instead".into(),
        ));
    }
    if event.trashed_at.is_some() {
        return Err(Error::Invalid(
            "restore the event from Trash before moving it to a calendar".into(),
        ));
    }
    if link_of_event(tx, &event.id)?.is_some() {
        return Err(Error::Invalid(
            "this event already belongs to a synced calendar".into(),
        ));
    }
    let (enabled, missing): (bool, bool) = tx
        .query_row(
            "SELECT enabled, missing FROM sync_calendars WHERE id = ?1",
            [calendar_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()
        .map_err(sql_error)?
        .ok_or_else(|| Error::NotFound(format!("synced calendar/{calendar_id}")))?;
    let calendar = calendar_context(tx, calendar_id)?;
    if let Some(reason) = calendar.read_only {
        return Err(Error::Invalid(format!(
            "events can't be added to this calendar: {}",
            reason.explanation().replacen("its calendar", "it", 1)
        )));
    }
    if !enabled || missing {
        return Err(Error::Invalid(
            "events can only be added to a calendar that is being synced".into(),
        ));
    }
    let uid = own_uid(&event.id);
    tx.execute(
        "INSERT INTO sync_links(calendar_id, item_key, uid, event_id, state, title, updated_at)
         VALUES (?1, ?2, ?2, ?3, 'pending_create', ?4, ?5)",
        params![calendar_id, uid, event.id, event.title, at],
    )
    .map_err(sql_error)?;
    queue(tx, &event.id, at)?;
    // A queue entry left waiting as unsendable is for another calendar: this one is tried.
    wake_unsendable(tx, "event_id = ?2", &event.id).map(drop)
}

/// Why the event is read-only in Mosaic, if it is. `event_id` may be an edited occurrence; its
/// series decides.
fn read_only_reason(conn: &Connection, event_id: &str) -> Result<Option<ReadOnlyReason>> {
    if !understood(conn)? {
        return Ok(None);
    }
    let found: Option<(Option<String>, bool, bool)> = conn
        .query_row(
            "SELECT l.read_only, c.server_read_only, c.user_read_only
             FROM sync_links l JOIN sync_calendars c ON c.id = l.calendar_id
             WHERE l.event_id = COALESCE((SELECT series_id FROM events WHERE id = ?1), ?1)",
            [event_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .optional()
        .map_err(sql_error)?;
    Ok(match found {
        None => None,
        Some((_, true, _)) => Some(ReadOnlyReason::CalendarReadOnlyOnServer),
        Some((_, _, true)) => Some(ReadOnlyReason::CalendarReadOnlyInMosaic),
        Some((reason, _, _)) => {
            reason.map(|value| ReadOnlyReason::parse(&value).unwrap_or(ReadOnlyReason::Unreadable))
        }
    })
}

/// Refuses a change to an event that is read-only in Mosaic, saying why. `event_id` may be an
/// edited occurrence; its series decides. A series whose times are fixed passes: a change to
/// its times is refused by [`ensure_writable_change`] and [`ensure_times_writable`].
pub(super) fn ensure_writable(conn: &Connection, event_id: &str) -> Result<()> {
    match read_only_reason(conn, event_id)? {
        Some(reason) if reason.blocks_everything() => Err(Error::Invalid(format!(
            "this event is read-only in Mosaic: {}",
            reason.explanation()
        ))),
        _ => Ok(()),
    }
}

/// Refuses anything that changes the times or the repeat rule of the series, also "this and
/// following": what [`ensure_writable`] refuses, and a series whose times are fixed.
pub(super) fn ensure_times_writable(conn: &Connection, event_id: &str) -> Result<()> {
    match read_only_reason(conn, event_id)? {
        Some(reason @ ReadOnlyReason::SeriesTimesFixed) => Err(Error::Invalid(format!(
            "the times and repetition of this series can't be changed in Mosaic: {}",
            reason.explanation()
        ))),
        _ => ensure_writable(conn, event_id),
    }
}

/// Refuses a change from `before` to `after` (the event as stored before and after it) that
/// Mosaic may not make: anything to a read-only event, and a change to the start, end, all-day
/// flag, zone or repeat rule of a series whose times are fixed. Called after the write, inside
/// its transaction, so the stored forms are compared.
pub(super) fn ensure_writable_change(
    conn: &Connection,
    before: &PlannerEvent,
    after: &PlannerEvent,
) -> Result<()> {
    let times = |event: &PlannerEvent| {
        (
            event.all_day,
            event.start_value.clone(),
            event.end_value.clone(),
            event.timezone.clone(),
            event.recurrence_rule.clone(),
        )
    };
    if times(before) != times(after) {
        ensure_times_writable(conn, &before.id)
    } else {
        ensure_writable(conn, &before.id)
    }
}

/// "This and following events" made `continued` out of the series `original`: it belongs to the
/// same synced calendar and is created there at the next pass.
pub(super) fn inherit_calendar(
    tx: &Transaction<'_>,
    original: &str,
    continued: &PlannerEvent,
    at: &str,
) -> Result<()> {
    if !understood(tx)? {
        return Ok(());
    }
    let Some(link) = link_of_event(tx, original)? else {
        return Ok(());
    };
    let uid = own_uid(&continued.id);
    tx.execute(
        "INSERT INTO sync_links(calendar_id, item_key, uid, event_id, state, title, updated_at)
         VALUES (?1, ?2, ?2, ?3, 'pending_create', ?4, ?5)",
        params![link.calendar_id, uid, continued.id, continued.title, at],
    )
    .map_err(sql_error)?;
    queue(tx, &continued.id, at)
}

impl PlannerService {
    pub fn sync_accounts(&self) -> Result<Vec<SyncAccount>> {
        self.store()?.sync_accounts()
    }

    pub fn sync_calendars(&self, account_id: Option<&str>) -> Result<Vec<SyncCalendar>> {
        self.store()?.sync_calendars(account_id)
    }

    /// Adds an account. Refused in a vault that is a copy of the one sync was set up in, until
    /// the person chose to sync from this copy ([`PlannerService::sync_adopt_vault`]).
    pub fn sync_add_account(&self, input: NewSyncAccount) -> Result<SyncAccount> {
        if !self.sync_in_home_vault()? {
            return Err(Error::Invalid(VAULT_COPY.into()));
        }
        // Sync data is tied to the vault's id. A vault that has none yet (never opened in the
        // app) gets it now: otherwise a copy made before its first opening would sync as well.
        if let Some(root) = self.root()
            && self.vault_id()?.is_none()
        {
            let root = std::fs::canonicalize(root).unwrap_or_else(|_| root.to_path_buf());
            crate::vault_id::identify_with(&root, None)?;
        }
        let account = self.write_store()?.sync_add_account(input, &super::now())?;
        self.sync_in_home_vault()?;
        Ok(account)
    }

    /// The id of the vault this planner is in. `None`: no vault folder (tests), or the vault has
    /// no id yet, or it is a copy that will get its own id when the app opens it.
    fn vault_id(&self) -> Result<Option<String>> {
        let Some(root) = self.root() else {
            return Ok(None);
        };
        let root = std::fs::canonicalize(root).unwrap_or_else(|_| root.to_path_buf());
        Ok(crate::vault_id::peek(&root)?.map(|identity| identity.id))
    }

    /// The vault the sync data was set up in and the vault this is, compared: `None` when sync
    /// data has no vault recorded yet and this vault has an id to record.
    fn home_vault(&self) -> Result<(Option<bool>, Option<String>)> {
        if self.root().is_none() {
            return Ok((Some(true), None));
        }
        let recorded = self.store()?.sync_vault()?;
        let current = self.vault_id()?;
        Ok(match (recorded, current) {
            (Some(recorded), Some(current)) => (Some(recorded == current), None),
            // A copy the app hasn't opened yet.
            (Some(_), None) => (Some(false), None),
            (None, Some(current)) => (None, Some(current)),
            (None, None) => (Some(true), None),
        })
    }

    /// Whether calendar sync runs in this vault. Sync data remembers the vault it was set up
    /// in: a vault restored from a backup or duplicated in the Finder has the same accounts,
    /// links and queue, but another id, and must not start sending a stale queue on its own.
    /// A moved or renamed vault keeps its id and keeps syncing.
    pub fn sync_in_home_vault(&self) -> Result<bool> {
        match self.home_vault()? {
            (Some(home), _) => Ok(home),
            (None, current) => {
                self.write_store()?.sync_set_vault(current.as_deref())?;
                Ok(true)
            }
        }
    }

    /// Whether this vault is a copy that doesn't sync. Unlike
    /// [`PlannerService::sync_in_home_vault`] this never records anything.
    pub fn sync_vault_is_copy(&self) -> Result<bool> {
        Ok(self.home_vault()?.0 == Some(false))
    }

    /// The person chose to sync calendars from this copy of the vault. The other copy, if it
    /// still exists and syncs, is then just another device of the same account.
    pub fn sync_adopt_vault(&self) -> Result<()> {
        let current = self.vault_id()?.ok_or_else(|| {
            Error::Invalid("open this vault in Mosaic once before syncing calendars in it".into())
        })?;
        let mut store = self.write_store()?;
        store.sync_set_vault(Some(&current))?;
        store.sync_write_log(
            &super::now(),
            &LogEntry {
                title: "Calendar sync",
                action: "account",
                result: "ok",
                detail: Some("calendars are now synced from this copy of the vault"),
                ..LogEntry::default()
            },
        )
    }

    pub fn sync_update_account(
        &self,
        id: &str,
        name: Option<&str>,
        config: Option<&serde_json::Value>,
    ) -> Result<SyncAccount> {
        self.write_store()?
            .sync_update_account(id, name, config, &super::now())
    }

    pub fn sync_set_account_status(
        &self,
        id: &str,
        status: SyncAccountStatus,
        detail: Option<&str>,
    ) -> Result<SyncAccount> {
        self.write_store()?
            .sync_set_account_status(id, status, detail, &super::now())
    }

    pub fn sync_remove_account(&self, id: &str, trash_events: bool) -> Result<()> {
        self.write_store()?
            .sync_remove_account(id, trash_events, &super::now())
    }

    pub fn sync_set_calendar(
        &self,
        calendar_id: &str,
        enabled: Option<bool>,
        read_only: Option<bool>,
    ) -> Result<SyncCalendar> {
        self.write_store()?
            .sync_set_calendar(calendar_id, enabled, read_only)
    }

    pub fn sync_confirm_deletions(
        &self,
        calendar_id: &str,
        seen_at: &str,
        seen_deletions: u32,
    ) -> Result<SyncCalendar> {
        self.write_store()?
            .sync_confirm_deletions(calendar_id, seen_at, seen_deletions)
    }

    /// Has everything in a calendar listed again at the next pass: for a calendar whose changes
    /// the server keeps refusing to tell ([`SyncCalendar::cannot_read_changes`]). What the
    /// listing finds missing is held back by the deletion guard like any other deletions.
    pub fn sync_relist_calendar(&self, calendar_id: &str) -> Result<SyncCalendar> {
        self.write_store()?
            .sync_relist_calendar(calendar_id, &super::now())
    }

    /// Whether a pass has something to send now. `false` in a copy of the vault that doesn't
    /// sync (see [`PlannerService::sync_in_home_vault`]).
    pub fn sync_has_outbound_work(&self) -> Result<bool> {
        Ok(!self.sync_outbound_accounts()?.is_empty())
    }

    /// The accounts that have something to send now, by id. None in a copy of the vault that
    /// doesn't sync.
    pub fn sync_outbound_accounts(&self) -> Result<Vec<String>> {
        let home = self.home_vault()?.0.unwrap_or(true);
        let accounts = self.store()?.sync_outbound_accounts(&super::now())?;
        if accounts.is_empty() || home {
            return Ok(accounts);
        }
        Ok(Vec::new())
    }

    pub fn sync_event_info(&self, event_id: &str) -> Result<Option<EventSyncInfo>> {
        self.store()?.sync_event_info(event_id)
    }

    /// Marks an event's queued change as one its service can't take, as a pass does when the
    /// provider says so (tests of the app: no shipped provider does yet).
    #[cfg(any(test, feature = "test-support"))]
    pub fn sync_mark_unsendable(&self, event_id: &str, sentence: &str) -> Result<()> {
        let mut store = self.write_store()?;
        let state = sync_apply::snapshot(&store.conn, event_id)?
            .ok_or_else(|| Error::NotFound(format!("planner event/{event_id}")))?;
        let entry = LogEntry {
            event_id: Some(event_id),
            title: &state.master.title,
            action: "push_update",
            result: "failed",
            ..LogEntry::default()
        };
        store.sync_push_unsendable(event_id, &state, sentence, &entry, &super::now())
    }

    pub fn sync_event_infos(&self) -> Result<Vec<EventSyncInfo>> {
        self.store()?.sync_event_infos()
    }

    /// Puts a local event into a synced calendar. With `edit`, the event is rewritten first
    /// (checking its revision, as [`PlannerService::update_event`] does) in the same
    /// transaction: both happen or neither.
    pub fn sync_move_event_to_calendar(
        &self,
        event_id: &str,
        calendar_id: &str,
        edit: Option<UpdateEvent>,
    ) -> Result<EventSyncInfo> {
        self.write_store()?
            .sync_move_event_to_calendar(event_id, calendar_id, edit, &super::now())
    }

    pub fn sync_create_event_in_calendar(
        &self,
        input: CreateEvent,
        calendar_id: &str,
    ) -> Result<PlannerEvent> {
        self.write_store()?
            .sync_create_event_in_calendar(input, calendar_id, &super::now())
    }

    pub fn sync_log(&self, before_id: Option<i64>, limit: usize) -> Result<Vec<SyncLogEntry>> {
        self.store()?.sync_log(before_id, limit)
    }

    pub fn sync_conflicts(&self, include_resolved: bool) -> Result<Vec<SyncConflict>> {
        self.store()?.sync_conflicts(include_resolved)
    }

    pub fn sync_restore_conflict(&self, conflict_id: i64) -> Result<PlannerEvent> {
        self.write_store()?
            .sync_restore_conflict(conflict_id, &super::now())
    }

    pub fn sync_dismiss_conflict(&self, conflict_id: i64) -> Result<()> {
        self.write_store()?
            .sync_dismiss_conflict(conflict_id, &super::now())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_account_status_this_mosaic_doesnt_know_reads_as_paused() {
        for status in [
            SyncAccountStatus::Active,
            SyncAccountStatus::NeedsCredentials,
            SyncAccountStatus::NeedsSetup,
            SyncAccountStatus::Disabled,
        ] {
            assert_eq!(SyncAccountStatus::parse(status.as_str()), status);
            // What is stored is what the table allows.
            assert!(SCHEMA.contains(&format!("'{}'", status.as_str())));
        }
        for unknown in ["", "needs_something_new", "ACTIVE", "active "] {
            assert_eq!(
                SyncAccountStatus::parse(unknown),
                SyncAccountStatus::Disabled
            );
        }
    }

    #[test]
    fn a_held_report_and_an_approval_stay_readable_by_an_older_and_a_newer_mosaic() {
        let trip = SyncGuardTrip {
            direction: SyncDirection::Pull,
            deletions: 12,
            total: 30,
            at: "2026-12-20T10:00:00Z".into(),
            titles: vec!["Standup".into()],
        };
        let stored = StoredTrip {
            trip: trip.clone(),
            events: Some(vec!["event-1".into()]),
        };
        // An older Mosaic reads the report it knows and ignores the names.
        let written = serde_json::to_string(&stored).unwrap();
        assert_eq!(
            serde_json::from_str::<SyncGuardTrip>(&written).unwrap(),
            trip
        );
        // A report an older Mosaic wrote names no events.
        let old = serde_json::to_string(&trip).unwrap();
        let read = serde_json::from_str::<StoredTrip>(&old).unwrap();
        assert_eq!((read.trip, read.events), (trip, None));
        // An older approval allows by count only; a newer one names what it allows.
        let old: Approval = serde_json::from_str(r#"{"direction":"pull","deletions":12}"#).unwrap();
        assert_eq!(old.events, None);
        let new = Approval {
            direction: SyncDirection::Push,
            deletions: 2,
            events: Some(vec!["a".into(), "b".into()]),
        };
        let written = serde_json::to_string(&new).unwrap();
        assert_eq!(serde_json::from_str::<Approval>(&written).unwrap(), new);
        assert!(written.contains(r#""deletions":2"#));
    }

    #[test]
    fn the_query_that_counts_refused_passes_uses_the_engines_message_and_the_named_number() {
        let message = crate::calendar_sync::ProviderError::ChangesRefused.to_string();
        assert!(!message.contains('\''));
        assert!(CALENDAR_SELECT.contains(&format!("g.detail = '{message}'")));
        assert!(CALENDAR_SELECT.contains(&format!(") >= {SYNC_CHANGES_REFUSED_PASSES}\n")));
    }
}
