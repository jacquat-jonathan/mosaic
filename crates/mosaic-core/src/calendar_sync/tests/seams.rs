//! The engine's and the store's seams that no shipped provider reaches: a change a service can
//! never take (`ProviderError::Unsendable`). A stub provider sends through the bench's own
//! CalDAV provider and refuses what a test marks.

use super::{Bench, TestProvider, block_on, timed};
use crate::calendar_sync::engine::SyncReport;
use crate::calendar_sync::{
    AskedBy, ChangeSet, DecodeContext, EncodeRequest, ProviderError, RemoteCalendar, RemoteItem,
    RemoteSeries, SyncEngine, SyncMode, SyncProvider,
};
use crate::planner::{EventSyncInfo, SyncLinkState, SyncLogEntry, UNSENDABLE_SENTINEL};
use chrono::Duration;
use std::sync::atomic::{AtomicUsize, Ordering};

/// What a title holds for the stub to refuse the change.
const MARK: &str = "[unsendable]";
/// The stub's fixed sentence.
const SENTENCE: &str = "this calendar does not repeat events this way";

/// The bench's provider, refusing as never sendable every change whose title holds [`MARK`].
struct Refusing<'a> {
    inner: TestProvider<'a>,
    refused: &'a AtomicUsize,
}

impl SyncProvider for Refusing<'_> {
    async fn calendars(&self) -> Result<Vec<RemoteCalendar>, ProviderError> {
        self.inner.calendars().await
    }
    async fn changes(
        &self,
        calendar: &str,
        cursor: Option<&str>,
        known: &[(String, String)],
    ) -> Result<ChangeSet, ProviderError> {
        self.inner.changes(calendar, cursor, known).await
    }
    async fn fetch(&self, calendar: &str, id: &str) -> Result<Option<RemoteItem>, ProviderError> {
        self.inner.fetch(calendar, id).await
    }
    async fn create(&self, calendar: &str, uid: &str, body: &str) -> Result<String, ProviderError> {
        self.inner.create(calendar, uid, body).await
    }
    async fn update(
        &self,
        calendar: &str,
        id: &str,
        version: &str,
        body: &str,
    ) -> Result<(), ProviderError> {
        self.inner.update(calendar, id, version, body).await
    }
    async fn delete(&self, calendar: &str, id: &str, version: &str) -> Result<(), ProviderError> {
        self.inner.delete(calendar, id, version).await
    }
    fn decode(&self, payload: &str, context: &DecodeContext) -> Vec<RemoteSeries> {
        self.inner.decode(payload, context)
    }
    fn encode(&self, request: &EncodeRequest<'_>) -> Result<String, ProviderError> {
        if request.current.master.title.contains(MARK) {
            self.refused.fetch_add(1, Ordering::SeqCst);
            return Err(ProviderError::Unsendable(SENTENCE));
        }
        self.inner.encode(request)
    }
}

/// A bench whose `work` calendar has had its first, pull-only pass.
fn bench() -> Bench {
    let bench = Bench::on_disk();
    bench.sync();
    bench
}

/// One pass with the refusing stub. `Err`: the pass stopped.
fn pass_as(bench: &Bench, asked: AskedBy, refused: &AtomicUsize) -> crate::Result<SyncReport> {
    let provider = Refusing {
        inner: bench.provider(),
        refused,
    };
    let engine = SyncEngine::new(&bench.planner, &provider).with_clock(&bench.clock);
    block_on(engine.sync_account_for(&bench.account.id, SyncMode::Apply, asked))
}

fn pass(bench: &Bench, refused: &AtomicUsize) {
    pass_as(bench, AskedBy::Schedule, refused).unwrap();
}

fn info(bench: &Bench, id: &str) -> EventSyncInfo {
    bench.planner.sync_event_info(id).unwrap().unwrap()
}

/// The sync log's lines about one event, oldest first.
fn log_of(bench: &Bench, id: &str) -> Vec<SyncLogEntry> {
    let mut lines: Vec<_> = bench
        .planner
        .sync_log(None, 1000)
        .unwrap()
        .into_iter()
        .filter(|line| line.event_id.as_deref() == Some(id))
        .collect();
    lines.reverse();
    lines
}

fn refusals_logged(bench: &Bench, id: &str) -> usize {
    log_of(bench, id)
        .iter()
        .filter(|line| line.detail.as_deref() == Some(SENTENCE))
        .count()
}

fn database(bench: &Bench) -> rusqlite::Connection {
    let path = bench
        .vault
        .as_ref()
        .unwrap()
        .path()
        .join(".mosaic/planner.sqlite3");
    rusqlite::Connection::open(path).unwrap()
}

/// An event in `work` that is on the server.
fn synced_event(bench: &Bench, title: &str, refused: &AtomicUsize) -> String {
    let event = bench.create_in(
        "work",
        timed(
            title,
            "2026-05-04T08:00:00Z",
            "2026-05-04T09:00:00Z",
            "Europe/Zurich",
        ),
    );
    pass(bench, refused);
    assert_eq!(info(bench, &event.id).state, SyncLinkState::Synced);
    event.id
}

#[test]
fn a_change_the_service_cant_take_is_sent_in_no_part_logged_once_and_left_until_changed() {
    let bench = bench();
    let refused = AtomicUsize::new(0);
    let id = synced_event(&bench, "Standup", &refused);
    bench.edit(&id, |update| {
        update.title = format!("Standup {MARK}");
        update.location = "Room 4".into();
    });
    bench.server.take_requests();
    pass(&bench, &refused);
    // Nothing of the change was sent: the server keeps the old title and place.
    assert!(bench.writes().is_empty());
    assert_eq!(bench.remote_titles("work"), ["Standup"]);
    let marked = info(&bench, &id);
    assert_eq!(marked.unsendable.as_deref(), Some(SENTENCE));
    assert!(
        !marked.pending,
        "a refused change is not waiting to be sent"
    );
    assert_eq!(refusals_logged(&bench, &id), 1);
    let line = log_of(&bench, &id).pop().unwrap();
    assert_eq!(
        (line.action.as_str(), line.result.as_str()),
        ("push_update", "failed")
    );
    // Not tried again: not by the next pass, not by a person's Sync now, and nothing wakes the
    // scheduler for it.
    let tries = refused.load(Ordering::SeqCst);
    bench.clock.advance(Duration::hours(2));
    pass(&bench, &refused);
    pass_as(&bench, AskedBy::Person, &refused).unwrap();
    assert_eq!(refused.load(Ordering::SeqCst), tries);
    assert!(bench.writes().is_empty());
    assert_eq!(refusals_logged(&bench, &id), 1);
    assert!(!bench.planner.sync_has_outbound_work().unwrap());
    assert!(bench.planner.sync_outbound_accounts().unwrap().is_empty());
    // The person changes it again: tried again at once, refused again, logged again.
    bench.edit(&id, |update| update.title = format!("Standup {MARK} 2"));
    assert!(bench.planner.sync_has_outbound_work().unwrap());
    assert!(info(&bench, &id).pending);
    pass(&bench, &refused);
    assert_eq!(refused.load(Ordering::SeqCst), tries + 1);
    assert_eq!(refusals_logged(&bench, &id), 2);
    // A change it can take is sent, and the marker is gone with the queue entry.
    bench.edit(&id, |update| update.title = "Standup moved".into());
    pass(&bench, &refused);
    assert_eq!(bench.remote_titles("work"), ["Standup moved"]);
    let sent = info(&bench, &id);
    assert_eq!((sent.pending, sent.unsendable), (false, None));
}

#[test]
fn an_edit_written_straight_into_the_database_tries_a_refused_change_again() {
    let bench = bench();
    let refused = AtomicUsize::new(0);
    let id = synced_event(&bench, "Review", &refused);
    bench.retitle(&id, &format!("Review {MARK}"));
    pass(&bench, &refused);
    assert!(info(&bench, &id).unsendable.is_some());
    // An older Mosaic, or another program, writes the event: the queue entry exists, so the
    // trigger adds nothing; the fingerprint tells.
    database(&bench)
        .execute(
            "UPDATE events SET title = 'Review fixed' WHERE id = ?1",
            [&id],
        )
        .unwrap();
    assert!(bench.planner.sync_has_outbound_work().unwrap());
    pass(&bench, &refused);
    assert_eq!(bench.remote_titles("work"), ["Review fixed"]);
    assert_eq!(info(&bench, &id).unsendable, None);
}

#[test]
fn the_marker_is_in_the_queue_entry_and_outlives_the_sync_log() {
    let bench = bench();
    let refused = AtomicUsize::new(0);
    let id = synced_event(&bench, "Retro", &refused);
    bench.retitle(&id, &format!("Retro {MARK}"));
    pass(&bench, &refused);
    let raw = database(&bench);
    let (next, error): (String, String) = raw
        .query_row(
            "SELECT next_attempt_at, last_error FROM sync_outbox WHERE event_id = ?1",
            [&id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    assert_eq!(next, UNSENDABLE_SENTINEL);
    assert!(
        error.starts_with("unsendable:") && error.ends_with(SENTENCE),
        "{error}"
    );
    // The log is cut to nothing: the event still says why it waits, and still waits.
    raw.execute("DELETE FROM sync_log", []).unwrap();
    assert_eq!(info(&bench, &id).unsendable.as_deref(), Some(SENTENCE));
    let tries = refused.load(Ordering::SeqCst);
    pass(&bench, &refused);
    assert_eq!(refused.load(Ordering::SeqCst), tries);
}

#[test]
fn marking_and_logging_a_refusal_happen_together_or_not_at_all() {
    let bench = bench();
    let refused = AtomicUsize::new(0);
    let id = synced_event(&bench, "Planning", &refused);
    bench.retitle(&id, &format!("Planning {MARK}"));
    let raw = database(&bench);
    raw.execute_batch(&format!(
        "CREATE TRIGGER test_log_refuses BEFORE INSERT ON sync_log
         WHEN NEW.detail = '{SENTENCE}'
         BEGIN SELECT RAISE(ABORT, 'the log is not writable'); END;"
    ))
    .unwrap();
    assert!(pass_as(&bench, AskedBy::Schedule, &refused).is_err());
    // Nothing was recorded: the change waits as before, unmarked and unlogged.
    let waiting = info(&bench, &id);
    assert_eq!((waiting.pending, waiting.unsendable), (true, None));
    assert_eq!(refusals_logged(&bench, &id), 0);
    let next: Option<String> = raw
        .query_row(
            "SELECT next_attempt_at FROM sync_outbox WHERE event_id = ?1",
            [&id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(next, None);
    raw.execute_batch("DROP TRIGGER test_log_refuses").unwrap();
    pass(&bench, &refused);
    assert_eq!(info(&bench, &id).unsendable.as_deref(), Some(SENTENCE));
    assert_eq!(refusals_logged(&bench, &id), 1);
}

/// Runs a pass and checks that it tried the refused change again (and was refused again).
fn tried_again(bench: &Bench, refused: &AtomicUsize, id: &str, why: &str) {
    let before = refused.load(Ordering::SeqCst);
    pass(bench, refused);
    assert_eq!(
        refused.load(Ordering::SeqCst),
        before + 1,
        "not tried again after {why}"
    );
    assert!(info(bench, id).unsendable.is_some(), "{why}");
}

#[test]
fn a_refused_change_is_tried_again_when_its_link_or_calendar_changes_and_logged_only_if_new() {
    let bench = bench();
    let refused = AtomicUsize::new(0);
    let id = synced_event(&bench, "Sprint", &refused);
    let other = synced_event(&bench, "Other", &refused);
    bench.retitle(&id, &format!("Sprint {MARK}"));
    pass(&bench, &refused);
    let name = bench
        .server
        .names("work")
        .into_iter()
        .find(|name| {
            bench
                .server
                .get("work", name)
                .is_some_and(|body| body.contains("SUMMARY:Sprint"))
        })
        .unwrap();
    // The server stores the item again as it was (a new version, the same content): the
    // change is kept over it and tried again in the same pass, after the pull.
    let body = bench.server.get("work", &name).unwrap();
    bench.server.put("work", &name, &body);
    tried_again(&bench, &refused, &id, "a new version on the server");
    // Deleted on the server while the change waited: the event is kept to be created again,
    // and the create is tried in the same pass.
    bench.server.remove("work", &name);
    tried_again(&bench, &refused, &id, "the item's removal");
    assert_eq!(info(&bench, &id).state, SyncLinkState::PendingCreate);
    // A complete listing of the calendar tries it again too.
    bench.server.invalidate_sync_tokens("work");
    tried_again(&bench, &refused, &id, "a complete listing");
    // The same refused state and sentence each time: one line in the log, none for the
    // tries that followed.
    assert_eq!(refusals_logged(&bench, &id), 1);
    // Nothing changed: not tried.
    let tries = refused.load(Ordering::SeqCst);
    pass(&bench, &refused);
    assert_eq!(refused.load(Ordering::SeqCst), tries);
    // The calendar turned read-only in Mosaic: the change is looked at again and now waits
    // for that reason instead (the existing rule for a read-only calendar).
    let calendar = bench.calendar("work").id;
    bench
        .planner
        .sync_set_calendar(&calendar, None, Some(true))
        .unwrap();
    pass(&bench, &refused);
    assert_eq!(refused.load(Ordering::SeqCst), tries);
    let held = info(&bench, &id);
    assert_eq!(held.unsendable, None);
    assert_eq!(
        held.read_only,
        Some(crate::calendar_sync::ReadOnlyReason::CalendarReadOnlyInMosaic)
    );
    // The other event was never held up.
    assert!(!info(&bench, &other).pending);
}

#[test]
fn a_new_event_the_service_cant_take_is_marked_not_counted_as_refused_and_removed_with_its_account()
{
    let bench = bench();
    let refused = AtomicUsize::new(0);
    let event = bench.create_in(
        "work",
        timed(
            &format!("Offsite {MARK}"),
            "2026-05-05T08:00:00Z",
            "2026-05-05T09:00:00Z",
            "Europe/Zurich",
        ),
    );
    let plain = bench.create_in(
        "work",
        timed(
            "Lunch",
            "2026-05-05T12:00:00Z",
            "2026-05-05T13:00:00Z",
            "Europe/Zurich",
        ),
    );
    // An unsynced edit of a synced event, for the second, ordinary queue entry.
    let queued = synced_event(&bench, "Queued", &refused);
    bench.server.take_requests();
    pass(&bench, &refused);
    assert_eq!(bench.remote_titles("work"), ["Lunch", "Queued"]);
    let marked = info(&bench, &event.id);
    assert_eq!(marked.state, SyncLinkState::PendingCreate);
    assert_eq!(marked.unsendable.as_deref(), Some(SENTENCE));
    assert!(!marked.pending);
    let line = log_of(&bench, &event.id).pop().unwrap();
    assert_eq!(line.action, "push_create");
    assert!(!info(&bench, &plain.id).pending);
    bench.retitle(&queued, "Queued, changed");
    // Removing the account removes both queue entries; nothing of either is left.
    bench
        .planner
        .sync_remove_account(&bench.account.id, false)
        .unwrap();
    let left: i64 = database(&bench)
        .query_row(
            "SELECT COUNT(*) FROM sync_outbox WHERE event_id IN (?1, ?2)",
            [&event.id, &queued],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(left, 0);
}

#[test]
fn a_queue_entry_left_marked_for_a_local_event_does_not_stop_its_move_into_a_calendar() {
    let bench = bench();
    let refused = AtomicUsize::new(0);
    let event = bench
        .planner
        .create_event(timed(
            "Local",
            "2026-05-06T08:00:00Z",
            "2026-05-06T09:00:00Z",
            "Europe/Zurich",
        ))
        .unwrap();
    // A marker that outlived its link (the event left its calendar between two passes).
    database(&bench)
        .execute(
            "INSERT INTO sync_outbox(event_id, queued_at, next_attempt_at, last_error)
             VALUES (?1, '2026-03-01T09:00:00Z', ?2, 'unsendable:0:0:old')",
            [&event.id, &UNSENDABLE_SENTINEL.to_string()],
        )
        .unwrap();
    let calendar = bench.calendar("work").id;
    bench
        .planner
        .sync_move_event_to_calendar(&event.id, &calendar, None)
        .unwrap();
    let moved = info(&bench, &event.id);
    assert_eq!((moved.pending, moved.unsendable), (true, None));
    pass(&bench, &refused);
    assert_eq!(bench.remote_titles("work"), ["Local"]);
}
