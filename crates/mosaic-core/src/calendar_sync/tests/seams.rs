//! The engine's and the store's seams that no shipped provider reaches: a change a service can
//! never take (`ProviderError::Unsendable`) and a series whose times are fixed
//! (`ReadOnlyReason::SeriesTimesFixed`). A stub provider sends through the bench's own CalDAV
//! provider, refuses what a test marks, and can read a series with skipped or edited
//! occurrences as one whose times are fixed, as a service that would drop them does, and can
//! send less than the event has, as a service that sends a series before its occurrences does.

use super::{Bench, TestProvider, block_on, timed};
use crate::calendar_sync::engine::SyncReport;
use crate::calendar_sync::{
    AskedBy, ChangeSet, DecodeContext, EncodeRequest, ProviderError, ReadOnlyReason,
    RemoteCalendar, RemoteItem, RemoteSeries, SyncEngine, SyncMode, SyncProvider,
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
    /// A series with skipped or edited occurrences reads as one whose times are fixed.
    fix_times: bool,
    /// When the stub sends the event without its new skipped and edited occurrences.
    short: &'a Short,
    /// Runs after each update is sent and before the pass reads it back: a change made in
    /// Mosaic while the send was under way.
    after_update: Option<&'a (dyn Fn() + Sync)>,
}

/// When [`Refusing`] leaves the new skipped and edited occurrences out of what it sends.
enum Short {
    Never,
    /// A new series goes without them; an update carries them.
    OnCreate,
    /// An update that moves the series' times goes without them.
    WithNewTimes,
    /// Every other encode, starting with the first: a send that never adds the rest.
    EveryOther(AtomicUsize),
}

impl Short {
    fn applies(&self, request: &EncodeRequest<'_>) -> bool {
        match self {
            Self::Never => false,
            Self::OnCreate => request.base.is_none(),
            Self::WithNewTimes => request.base.is_some_and(|base| {
                let (a, b) = (&base.master, &request.current.master);
                (&a.start, &a.end, &a.timezone, &a.rule) != (&b.start, &b.end, &b.timezone, &b.rule)
            }),
            Self::EveryOther(calls) => calls.fetch_add(1, Ordering::SeqCst) % 2 == 0,
        }
    }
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
        self.inner.update(calendar, id, version, body).await?;
        if let Some(after) = self.after_update {
            after();
        }
        Ok(())
    }
    async fn delete(&self, calendar: &str, id: &str, version: &str) -> Result<(), ProviderError> {
        self.inner.delete(calendar, id, version).await
    }
    fn decode(&self, payload: &str, context: &DecodeContext) -> Vec<RemoteSeries> {
        let mut series = self.inner.decode(payload, context);
        if self.fix_times {
            for one in &mut series {
                let exceptions = one.content.as_ref().is_some_and(|content| {
                    !content.excluded.is_empty() || !content.overrides.is_empty()
                });
                if exceptions && one.read_only.is_none() {
                    one.read_only = Some(ReadOnlyReason::SeriesTimesFixed);
                }
            }
        }
        series
    }
    fn encode(&self, request: &EncodeRequest<'_>) -> Result<String, ProviderError> {
        if request.current.master.title.contains(MARK) {
            self.refused.fetch_add(1, Ordering::SeqCst);
            return Err(ProviderError::Unsendable(SENTENCE));
        }
        if self.short.applies(request) {
            let mut less = request.current.clone();
            match request.base {
                Some(base) => {
                    less.cancelled.clone_from(&base.cancelled);
                    less.overrides.clone_from(&base.overrides);
                }
                None => {
                    less.cancelled.clear();
                    less.overrides.clear();
                }
            }
            return self.inner.encode(&EncodeRequest {
                current: &less,
                ..*request
            });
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
        fix_times: false,
        short: &Short::Never,
        after_update: None,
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

/// One pass with the stub reading series with skipped or edited occurrences as fixed in time.
fn pass_fixing(bench: &Bench) -> SyncReport {
    pass_with(bench, true, &Short::Never)
}

fn pass_with(bench: &Bench, fix_times: bool, short: &Short) -> SyncReport {
    let refused = AtomicUsize::new(0);
    let provider = Refusing {
        inner: bench.provider(),
        refused: &refused,
        fix_times,
        short,
        after_update: None,
    };
    let engine = SyncEngine::new(&bench.planner, &provider).with_clock(&bench.clock);
    block_on(engine.sync_account(&bench.account.id, SyncMode::Apply)).unwrap()
}

/// The weekly series of the fixtures (one skipped, one moved occurrence) in `work`, read as one
/// whose times are fixed, with its calendar past its first pass. Returns its event id.
fn fixed_series(bench: &Bench) -> String {
    bench
        .server
        .put("work", "series.ics", &super::fixtures::series());
    pass_fixing(bench);
    pass_fixing(bench);
    let id = bench.event("Standup").id;
    assert_eq!(
        info(bench, &id).read_only,
        Some(ReadOnlyReason::SeriesTimesFixed)
    );
    id
}

fn refused(result: crate::Result<crate::planner::PlannerEvent>) -> String {
    match result {
        Err(error) => error.to_string(),
        Ok(event) => panic!("allowed: {}", event.title),
    }
}

#[test]
fn a_series_whose_times_are_fixed_takes_every_change_but_one_to_its_times() {
    let bench = Bench::on_disk();
    let id = fixed_series(&bench);
    let times = "the times and repetition of this series can't be changed in Mosaic";
    // Its title, notes and place can change.
    bench.edit(&id, |update| {
        update.title = "Standup renamed".into();
        update.description = "Notes".into();
        update.location = "Room 2".into();
    });
    // Its start, end, all-day flag, zone and rule can't, by any edit that changes them.
    let planner = &bench.planner;
    for change in [
        (|update: &mut crate::planner::UpdateEvent| {
            update.start_value = "2026-03-02T10:00:00.000Z".into();
            update.end_value = "2026-03-02T10:30:00.000Z".into();
        }) as fn(&mut crate::planner::UpdateEvent),
        |update| update.end_value = "2026-03-02T09:45:00.000Z".into(),
        |update| update.timezone = "America/New_York".into(),
        |update| update.recurrence_rule = Some("FREQ=DAILY;COUNT=3".into()),
        |update| update.recurrence_rule = None,
    ] {
        let mut update = super::update_of(&bench.by_id(&id));
        change(&mut update);
        assert!(refused(planner.update_event(&id, update)).contains(times));
    }
    // Single occurrences can be skipped and edited.
    let event = bench.by_id(&id);
    let key = bench.occurrence_key(&id, "2026-03-23T08:00:00.000Z");
    let event = planner
        .cancel_event_occurrence(&id, event.revision, &key)
        .unwrap();
    let key = bench.occurrence_key(&id, "2026-03-30T07:00:00.000Z");
    planner
        .replace_event_occurrence(
            &id,
            event.revision,
            &key,
            timed(
                "Standup late",
                "2026-03-30T09:00:00Z",
                "2026-03-30T09:30:00Z",
                "Europe/Zurich",
            ),
        )
        .unwrap();
    let event = bench.by_id(&id);
    // "This and following" changes the rule: refused, also for a skip.
    let key = bench.occurrence_key(&id, "2026-04-06T07:00:00.000Z");
    assert!(refused(planner.cancel_event_following(&id, event.revision, &key)).contains(times));
    let later = timed(
        "Standup later",
        "2026-04-06T10:00:00Z",
        "2026-04-06T10:30:00Z",
        "Europe/Zurich",
    );
    assert!(
        refused(planner.replace_event_following(&id, event.revision, &key, later)).contains(times)
    );
    // It can't be moved into a calendar again (no synced event can).
    let work = bench.calendar("work");
    assert!(
        planner
            .sync_move_event_to_calendar(&id, &work.id, None)
            .is_err()
    );
    // What was allowed is sent, and the series' times on the server are as they were.
    bench.server.take_requests();
    pass_fixing(&bench);
    let stored = bench.server.get("work", "series.ics").unwrap();
    assert_eq!(
        super::fixtures::values(&stored, "SUMMARY")[0],
        "Standup renamed"
    );
    assert!(stored.contains("LOCATION:Room 2\r\n"));
    assert!(stored.contains("DTSTART;TZID=Europe/Zurich:20260302T090000\r\n"));
    assert!(stored.contains("RRULE:FREQ=WEEKLY;COUNT=8\r\n"));
    assert!(stored.contains("EXDATE;TZID=Europe/Zurich:20260323T090000\r\n"));
    assert!(stored.contains("SUMMARY:Standup late\r\n"));
    assert!(!info(&bench, &id).pending);
    assert!(bench.planner.sync_conflicts(false).unwrap().is_empty());
    // Archiving and Trash are allowed, and Trash deletes it on the server.
    bench.trash(&id);
    pass_fixing(&bench);
    assert_eq!(bench.server.get("work", "series.ics"), None);
}

#[test]
fn a_change_to_the_times_written_around_the_planner_is_undone_and_the_rest_sent() {
    let bench = Bench::on_disk();
    let id = fixed_series(&bench);
    let before = bench.by_id(&id);
    // An older Mosaic, or another program, changes the title and the start at once.
    let start = before.start_value.replace("08:00", "10:00");
    let end = before.end_value.replace("08:30", "10:30");
    assert_ne!(start, before.start_value);
    database(&bench)
        .execute(
            "UPDATE events SET title = 'Standup moved by hand', start_value = ?2, end_value = ?3
             WHERE id = ?1",
            rusqlite::params![id, start, end],
        )
        .unwrap();
    bench.server.take_requests();
    pass_fixing(&bench);
    // The title went out; the times did not, and are back in Mosaic.
    let stored = bench.server.get("work", "series.ics").unwrap();
    assert_eq!(
        super::fixtures::values(&stored, "SUMMARY")[0],
        "Standup moved by hand"
    );
    assert!(stored.contains("DTSTART;TZID=Europe/Zurich:20260302T090000\r\n"));
    let after = bench.by_id(&id);
    assert_eq!(after.title, "Standup moved by hand");
    assert_eq!(
        (&after.start_value, &after.end_value),
        (&before.start_value, &before.end_value)
    );
    assert!(!info(&bench, &id).pending);
    // The person's whole version is kept, with the start they gave it.
    let conflicts = bench.planner.sync_conflicts(false).unwrap();
    assert_eq!(conflicts.len(), 1);
    assert_eq!(
        conflicts[0].kind,
        crate::planner::SyncConflictKind::ReadOnlyLocalChange
    );
    assert_eq!(conflicts[0].local.master.title, "Standup moved by hand");
    assert!(conflicts[0].local.master.start.contains("T10:00"));
    // Restoring it would change the times: refused.
    assert!(
        refused(bench.planner.sync_restore_conflict(conflicts[0].id))
            .contains("the times and repetition of this series")
    );
    // Nothing further to send.
    bench.server.take_requests();
    pass_fixing(&bench);
    assert!(bench.writes().is_empty());
}

#[test]
fn a_title_edit_of_a_series_whose_times_are_fixed_counts_as_a_change_for_pull_and_deletion() {
    let bench = Bench::on_disk();
    let id = fixed_series(&bench);
    // The server's item gets a new version with the same content: the edit stands and is sent.
    bench.retitle(&id, "Standup (Mosaic)");
    let body = bench.server.get("work", "series.ics").unwrap();
    bench.server.put(
        "work",
        "series.ics",
        &body.replace("DTSTAMP:20260101T080000Z", "DTSTAMP:20260102T080000Z"),
    );
    pass_fixing(&bench);
    let stored = bench.server.get("work", "series.ics").unwrap();
    assert_eq!(
        super::fixtures::values(&stored, "SUMMARY")[0],
        "Standup (Mosaic)"
    );
    assert!(bench.planner.sync_conflicts(false).unwrap().is_empty());
    // Changed on both sides: the server's version is shown, Mosaic's kept, and restoring that
    // one is allowed, since its times are the series' times.
    bench.retitle(&id, "Standup (again)");
    let stored = bench.server.get("work", "series.ics").unwrap();
    bench.server.put(
        "work",
        "series.ics",
        &stored.replacen("SUMMARY:Standup (Mosaic)", "SUMMARY:Standup (server)", 1),
    );
    pass_fixing(&bench);
    assert_eq!(bench.by_id(&id).title, "Standup (server)");
    let conflict = bench.planner.sync_conflicts(false).unwrap().remove(0);
    assert_eq!(conflict.local.master.title, "Standup (again)");
    bench.planner.sync_restore_conflict(conflict.id).unwrap();
    assert_eq!(bench.by_id(&id).title, "Standup (again)");
    // Edited here and removed on the server: kept, and created there again.
    bench.server.remove("work", "series.ics");
    pass_fixing(&bench);
    assert_eq!(bench.by_id(&id).trashed_at, None);
    pass_fixing(&bench);
    assert!(
        bench
            .remote_titles("work")
            .contains(&"Standup (again)".to_string())
    );
}

#[test]
fn a_read_only_reason_this_mosaic_does_not_know_blocks_every_change() {
    // What an older Mosaic does with `series_times_fixed`, shown with a reason unknown here.
    let bench = Bench::on_disk();
    let id = fixed_series(&bench);
    database(&bench)
        .execute(
            "UPDATE sync_links SET read_only = 'a_reason_from_a_later_mosaic' WHERE event_id = ?1",
            [&id],
        )
        .unwrap();
    assert_eq!(
        info(&bench, &id).read_only,
        Some(ReadOnlyReason::Unreadable)
    );
    let update = super::update_of(&bench.by_id(&id));
    let mut renamed = update.clone();
    renamed.title = "Renamed".into();
    assert!(refused(bench.planner.update_event(&id, renamed)).contains("read-only in Mosaic"));
    assert!(ReadOnlyReason::Unreadable.blocks_everything());
    assert!(!ReadOnlyReason::SeriesTimesFixed.blocks_everything());
    assert_eq!(
        ReadOnlyReason::parse("series_times_fixed"),
        Some(ReadOnlyReason::SeriesTimesFixed)
    );
}

/// A weekly series made in Mosaic in `work`, past its calendar's first pass. Returns its id.
fn weekly(bench: &Bench, title: &str) -> String {
    let mut input = timed(
        title,
        "2026-05-04T08:00:00Z",
        "2026-05-04T08:30:00Z",
        "Europe/Zurich",
    );
    input.recurrence_rule = Some("FREQ=WEEKLY;COUNT=6".into());
    bench.create_in("work", input).id
}

/// Skips the occurrence of 11 May and moves the one of 18 May an hour later.
fn skip_and_edit(bench: &Bench, id: &str, at: &str) {
    let event = bench.by_id(id);
    let key = bench.occurrence_key(id, &format!("2026-05-11T{at}"));
    bench
        .planner
        .cancel_event_occurrence(id, event.revision, &key)
        .unwrap();
    let event = bench.by_id(id);
    let key = bench.occurrence_key(id, &format!("2026-05-18T{at}"));
    let hour: u32 = at[..2].parse().unwrap();
    let moved = |hour: u32| format!("2026-05-18T{:02}{}", hour, &at[2..8]);
    bench
        .planner
        .replace_event_occurrence(
            id,
            event.revision,
            &key,
            timed(
                "Moved one",
                &format!("{}Z", moved(hour + 1)),
                &format!("{}Z", moved(hour + 2)),
                "Europe/Zurich",
            ),
        )
        .unwrap();
}

fn item_of(bench: &Bench, id: &str) -> String {
    let name = format!("mosaic-{id}@local.ics");
    bench.server.get("work", &name).unwrap_or_default()
}

#[test]
fn a_new_series_sent_without_its_occurrences_stays_queued_and_the_next_pass_sends_them() {
    let bench = bench();
    let id = weekly(&bench, "Planning");
    skip_and_edit(&bench, &id, "08:00:00.000Z");
    let occurrences = bench.occurrences("2026-05-01", "2026-06-30");
    pass_with(&bench, false, &Short::OnCreate);
    // The series is on the server without them; in Mosaic nothing was lost, and it still waits.
    let item = item_of(&bench, &id);
    assert_eq!(item.matches("BEGIN:VEVENT").count(), 1);
    assert!(!item.contains("EXDATE"));
    assert_eq!(bench.occurrences("2026-05-01", "2026-06-30"), occurrences);
    let waiting = info(&bench, &id);
    assert_eq!(
        (waiting.state, waiting.pending),
        (SyncLinkState::Synced, true)
    );
    assert!(bench.planner.sync_conflicts(false).unwrap().is_empty());
    assert!(bench.planner.sync_has_outbound_work().unwrap());
    // The next pass sends the rest as an update, and the event leaves the queue.
    pass_with(&bench, false, &Short::OnCreate);
    let item = item_of(&bench, &id);
    assert_eq!(item.matches("BEGIN:VEVENT").count(), 2);
    assert!(item.contains("EXDATE"));
    assert!(item.contains("SUMMARY:Moved one\r\n"));
    assert_eq!(bench.occurrences("2026-05-01", "2026-06-30"), occurrences);
    assert!(!info(&bench, &id).pending);
    bench.server.take_requests();
    pass_with(&bench, false, &Short::OnCreate);
    assert!(bench.writes().is_empty());
}

#[test]
fn an_update_that_sent_new_times_first_sends_the_skip_with_the_next_pass() {
    let bench = bench();
    let id = weekly(&bench, "Review");
    pass_with(&bench, false, &Short::WithNewTimes);
    assert!(!info(&bench, &id).pending);
    // An hour later, and one occurrence skipped, in one go.
    bench.edit(&id, |update| {
        update.start_value = "2026-05-04T09:00:00Z".into();
        update.end_value = "2026-05-04T09:30:00Z".into();
    });
    let event = bench.by_id(&id);
    let key = bench.occurrence_key(&id, "2026-05-11T09:00:00.000Z");
    bench
        .planner
        .cancel_event_occurrence(&id, event.revision, &key)
        .unwrap();
    let occurrences = bench.occurrences("2026-05-01", "2026-06-30");
    pass_with(&bench, false, &Short::WithNewTimes);
    let item = item_of(&bench, &id);
    assert!(item.contains("DTSTART;TZID=Europe/Zurich:20260504T110000\r\n"));
    assert!(!item.contains("EXDATE"));
    assert!(info(&bench, &id).pending);
    assert_eq!(bench.occurrences("2026-05-01", "2026-06-30"), occurrences);
    pass_with(&bench, false, &Short::WithNewTimes);
    assert!(item_of(&bench, &id).contains("EXDATE;TZID=Europe/Zurich:20260511T110000\r\n"));
    assert!(!info(&bench, &id).pending);
    assert!(bench.planner.sync_conflicts(false).unwrap().is_empty());
}

#[test]
fn a_send_that_adds_nothing_to_what_an_earlier_one_left_is_marked_not_tried_forever() {
    let bench = bench();
    let id = weekly(&bench, "Retro");
    skip_and_edit(&bench, &id, "08:00:00.000Z");
    let occurrences = bench.occurrences("2026-05-01", "2026-06-30");
    let calls = Short::EveryOther(AtomicUsize::new(0));
    // The create leaves the occurrences out and says the rest can follow; the follow-up send
    // leaves them out again.
    pass_with(&bench, false, &calls);
    assert!(info(&bench, &id).pending);
    pass_with(&bench, false, &calls);
    let marked = info(&bench, &id);
    assert_eq!(
        marked.unsendable.as_deref(),
        Some(crate::calendar_sync::engine::SENT_IN_PART)
    );
    assert!(!marked.pending);
    assert_eq!(bench.occurrences("2026-05-01", "2026-06-30"), occurrences);
    assert!(log_of(&bench, &id).iter().any(|line| {
        line.result == "failed"
            && line.detail.as_deref() == Some(crate::calendar_sync::engine::SENT_IN_PART)
    }));
    // Not sent again until it changes.
    bench.server.take_requests();
    pass_with(&bench, false, &calls);
    pass_with(&bench, false, &calls);
    assert!(bench.writes().is_empty());
    assert!(!bench.planner.sync_has_outbound_work().unwrap());
}

#[test]
fn an_event_queued_again_by_an_edit_made_during_its_send_is_sent_again_not_marked() {
    let bench = bench();
    let refused = AtomicUsize::new(0);
    let id = synced_event(&bench, "Planning", &refused);
    bench.retitle(&id, "Planning 2");
    // While the update is under way, the person edits the event again: after the read-back it
    // is still queued, for that edit and not because the service took part of the change.
    let once = std::sync::atomic::AtomicBool::new(false);
    let meanwhile = || {
        if !once.swap(true, Ordering::SeqCst) {
            bench.retitle(&id, "Planning 3");
        }
    };
    let provider = Refusing {
        inner: bench.provider(),
        refused: &refused,
        fix_times: false,
        short: &Short::Never,
        after_update: Some(&meanwhile),
    };
    let engine = SyncEngine::new(&bench.planner, &provider).with_clock(&bench.clock);
    block_on(engine.sync_account(&bench.account.id, SyncMode::Apply)).unwrap();
    assert!(once.load(Ordering::SeqCst));
    assert_eq!(bench.remote_titles("work"), ["Planning 2"]);
    let queued = info(&bench, &id);
    assert_eq!((queued.pending, queued.unsendable), (true, None));
    assert!(bench.planner.sync_conflicts(false).unwrap().is_empty());
    assert!(!log_of(&bench, &id).iter().any(|line| {
        line.detail.as_deref() == Some(crate::calendar_sync::engine::SENT_IN_PART)
    }));
    // The next pass (the stub edits nothing more) sends the edit, and the event leaves the
    // queue unmarked.
    block_on(engine.sync_account(&bench.account.id, SyncMode::Apply)).unwrap();
    assert_eq!(bench.remote_titles("work"), ["Planning 3"]);
    let sent = info(&bench, &id);
    assert_eq!((sent.pending, sent.unsendable), (false, None));
    bench.server.take_requests();
    block_on(engine.sync_account(&bench.account.id, SyncMode::Apply)).unwrap();
    assert!(bench.writes().is_empty());
}
