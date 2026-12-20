//! The rules that keep a sync from losing or destroying anything: conflicts, deletions,
//! read-only events, the deletion guard, interrupted passes.

use super::fixtures::{self, on_day, untouched, values};
use super::{Bench, actions, assert_writes_conditional, timed, update_of};
use crate::calendar_sync::engine::deletion_guard_trips;
use crate::calendar_sync::testing::Fault;
use crate::calendar_sync::{ReadOnlyReason, SyncMode, SyncOutcome};
use crate::planner::{SyncAction, SyncConflictKind, SyncDirection, SyncLinkState};
use chrono::Duration;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

fn one_event() -> (Bench, String) {
    let bench = Bench::new();
    bench.server.put("work", "a.ics", &on_day("a", "Alpha", 2));
    bench.sync();
    let id = bench.event("Alpha").id;
    (bench, id)
}

#[test]
pub(super) fn changed_on_both_sides_the_servers_version_wins_and_mosaics_is_kept_to_restore() {
    let (bench, id) = one_event();
    bench.edit(&id, |update| {
        update.title = "Alpha (my edit)".into();
        update.location = "My room".into();
    });
    bench
        .server
        .put("work", "a.ics", &on_day("a", "Alpha (their edit)", 7));
    bench.server.take_requests();
    let report = bench.sync();
    assert_eq!(
        actions(&report),
        [(SyncAction::Conflict, "Alpha (their edit)".to_string())]
    );
    assert_eq!(
        report.calendars[0].changes[0].conflict,
        Some(SyncConflictKind::BothChanged)
    );
    assert!(
        bench.writes().is_empty(),
        "the server's version is not overwritten"
    );
    let current = bench.by_id(&id);
    assert_eq!(current.title, "Alpha (their edit)");
    assert_eq!(current.start_value, "2026-04-07T10:00:00.000Z");
    assert_eq!(current.location, "");
    let conflicts = bench.planner.sync_conflicts(false).unwrap();
    assert_eq!(conflicts.len(), 1);
    assert_eq!(conflicts[0].event_id, id);
    assert_eq!(conflicts[0].kind, SyncConflictKind::BothChanged);
    assert_eq!(conflicts[0].local.master.title, "Alpha (my edit)");
    assert_eq!(conflicts[0].local.master.location, "My room");
    assert_eq!(conflicts[0].local.master.start, "2026-04-02T10:00:00.000Z");
    // The event's own history says what happened, and the sync log has the decision.
    let log = bench.planner.sync_log(None, 10).unwrap();
    assert!(
        log.iter()
            .any(|entry| entry.action == "conflict" && entry.title == "Alpha (my edit)"),
        "{log:#?}"
    );
    assert!(!bench.planner.sync_has_outbound_work().unwrap());

    // Restoring brings Mosaic's version back as an edit, which is then sent.
    let restored = bench
        .planner
        .sync_restore_conflict(conflicts[0].id)
        .unwrap();
    assert_eq!(restored.title, "Alpha (my edit)");
    assert!(bench.planner.sync_conflicts(false).unwrap().is_empty());
    assert!(
        bench
            .planner
            .sync_restore_conflict(conflicts[0].id)
            .is_err()
    );
    assert_eq!(
        actions(&bench.sync()),
        [(SyncAction::PushUpdate, "Alpha (my edit)".to_string())]
    );
    let stored = bench.server.get("work", "a.ics").unwrap();
    assert_eq!(values(&stored, "SUMMARY"), ["Alpha (my edit)"]);
    assert_eq!(values(&stored, "LOCATION"), ["My room"]);
    assert_eq!(values(&stored, "DTSTART"), ["20260402T100000Z"]);
    assert!(actions(&bench.sync()).is_empty());
}

#[test]
pub(super) fn a_conflict_can_be_dismissed_and_the_servers_version_stays() {
    let (bench, id) = one_event();
    bench.retitle(&id, "Mine");
    bench.server.put("work", "a.ics", &on_day("a", "Theirs", 2));
    bench.sync();
    let conflict = bench.planner.sync_conflicts(false).unwrap().remove(0);
    bench.planner.sync_dismiss_conflict(conflict.id).unwrap();
    assert!(bench.planner.sync_conflicts(false).unwrap().is_empty());
    assert_eq!(bench.planner.sync_conflicts(true).unwrap().len(), 1);
    bench.server.take_requests();
    bench.sync();
    assert!(bench.writes().is_empty());
    assert_eq!(bench.titles(), ["Theirs"]);
}

#[test]
pub(super) fn changed_here_and_deleted_there_the_event_is_kept_and_created_again() {
    let (bench, id) = one_event();
    bench.retitle(&id, "Alpha (still needed)");
    bench.server.remove("work", "a.ics");
    bench.server.take_requests();
    let report = bench.sync();
    assert_eq!(
        actions(&report),
        [
            (SyncAction::KeptForRecreate, "Alpha".to_string()),
            (SyncAction::PushCreate, "Alpha (still needed)".to_string()),
        ]
    );
    assert_eq!(bench.by_id(&id).trashed_at, None);
    assert_eq!(bench.remote_titles("work"), ["Alpha (still needed)"]);
    // Created again under its own identity, from the text the server last had.
    let stored = bench.server.get("work", "a.ics").unwrap();
    assert_eq!(values(&stored, "UID"), ["a"]);
    assert_eq!(
        values(&stored, "PRODID"),
        ["-//Example Corp.//Phone 1.0//EN"]
    );
    assert_eq!(bench.writes()[0].header("if-none-match"), Some("*"));
    assert!(actions(&bench.sync()).is_empty());
    assert_eq!(bench.titles(), ["Alpha (still needed)"]);
}

#[test]
pub(super) fn deleted_here_and_changed_there_the_event_comes_back() {
    let (bench, id) = one_event();
    bench.trash(&id);
    bench.server.put(
        "work",
        "a.ics",
        &on_day("a", "Alpha (changed elsewhere)", 9),
    );
    bench.server.take_requests();
    let report = bench.sync();
    assert_eq!(
        report.calendars[0].changes[0].conflict,
        Some(SyncConflictKind::LocalDeletedRemoteChanged)
    );
    assert!(
        bench.writes().is_empty(),
        "nothing is deleted on the server"
    );
    let back = bench.by_id(&id);
    assert_eq!(back.trashed_at, None);
    assert_eq!(back.archived_at, None);
    assert_eq!(back.title, "Alpha (changed elsewhere)");
    assert_eq!(bench.server.names("work"), ["a.ics"]);
    assert!(actions(&bench.sync()).is_empty());
}

#[test]
pub(super) fn deleted_on_both_sides_is_simply_gone() {
    let (bench, id) = one_event();
    bench.trash(&id);
    bench.server.remove("work", "a.ics");
    bench.server.take_requests();
    bench.sync();
    assert!(bench.writes().is_empty());
    assert!(bench.by_id(&id).trashed_at.is_some());
    assert!(bench.planner.sync_conflicts(true).unwrap().is_empty());
    assert!(!bench.planner.sync_has_outbound_work().unwrap());
    let info = bench.planner.sync_event_info(&id).unwrap().unwrap();
    assert_eq!(info.state, SyncLinkState::Gone);
}

#[test]
pub(super) fn a_change_that_lands_on_the_server_during_the_pass_is_not_overwritten() {
    let (bench, id) = one_event();
    bench.retitle(&id, "Alpha (my edit)");
    // Someone saves the event on their phone after the pass pulled and before it sends.
    let done = Arc::new(AtomicBool::new(false));
    let once = done.clone();
    bench.server.before(move |request, data| {
        if request.method == "PUT" && !once.swap(true, Ordering::SeqCst) {
            data.put("work", "a.ics", &on_day("a", "Alpha (their edit)", 8));
        }
    });
    bench.server.take_requests();
    let report = bench.sync();
    assert!(done.load(Ordering::SeqCst));
    let puts = bench.writes();
    assert_eq!(
        puts.len(),
        1,
        "the refused write is not tried again blindly"
    );
    assert_eq!(bench.remote_titles("work"), ["Alpha (their edit)"]);
    assert_eq!(bench.by_id(&id).title, "Alpha (their edit)");
    assert_eq!(
        report.calendars[0]
            .changes
            .iter()
            .filter_map(|change| change.conflict)
            .collect::<Vec<_>>(),
        [SyncConflictKind::BothChanged]
    );
    assert_eq!(
        bench.planner.sync_conflicts(false).unwrap()[0]
            .local
            .master
            .title,
        "Alpha (my edit)"
    );
    let log = bench.planner.sync_log(None, 10).unwrap();
    assert!(
        log.iter()
            .any(|entry| entry.action == "push_update" && entry.result == "conflict"),
        "{log:#?}"
    );
    bench.server.clear_before();
    assert!(actions(&bench.sync()).is_empty());
}

#[test]
pub(super) fn an_event_changed_on_the_server_just_before_its_deletion_is_not_deleted() {
    let (bench, id) = one_event();
    bench.trash(&id);
    let done = Arc::new(AtomicBool::new(false));
    let once = done.clone();
    bench.server.before(move |request, data| {
        if request.method == "DELETE" && !once.swap(true, Ordering::SeqCst) {
            data.put("work", "a.ics", &on_day("a", "Alpha (their edit)", 8));
        }
    });
    bench.sync();
    assert!(done.load(Ordering::SeqCst));
    assert_eq!(bench.remote_titles("work"), ["Alpha (their edit)"]);
    let back = bench.by_id(&id);
    assert_eq!(
        (back.title.as_str(), back.trashed_at),
        ("Alpha (their edit)", None)
    );
    assert_eq!(
        bench.planner.sync_conflicts(false).unwrap()[0].kind,
        SyncConflictKind::LocalDeletedRemoteChanged
    );
}

#[test]
pub(super) fn an_event_deleted_on_the_server_just_before_its_update_is_created_again() {
    let (bench, id) = one_event();
    bench.retitle(&id, "Alpha (my edit)");
    let done = Arc::new(AtomicBool::new(false));
    let once = done.clone();
    bench.server.before(move |request, data| {
        if request.method == "PUT" && !once.swap(true, Ordering::SeqCst) {
            data.remove("work", "a.ics");
        }
    });
    bench.sync();
    bench.server.clear_before();
    bench.sync();
    assert_eq!(bench.remote_titles("work"), ["Alpha (my edit)"]);
    assert_eq!(bench.by_id(&id).title, "Alpha (my edit)");
    assert_writes_conditional(&bench.server.requests());
}

#[test]
pub(super) fn a_server_side_change_mosaic_does_not_show_never_costs_an_edit_or_the_change() {
    let bench = Bench::new();
    bench.server.put("work", "dentist.ics", &fixtures::icloud());
    bench.sync();
    let id = bench.event("Dentist").id;
    bench.retitle(&id, "Dentist (bring x-rays)");
    // On the phone the alarm is moved: nothing Mosaic models.
    let with_alarm = fixtures::icloud().replace("TRIGGER:-PT30M", "TRIGGER:-PT2H");
    bench.server.put("work", "dentist.ics", &with_alarm);
    bench.sync();
    bench.sync();
    assert!(bench.planner.sync_conflicts(true).unwrap().is_empty());
    let stored = bench.server.get("work", "dentist.ics").unwrap();
    assert_eq!(values(&stored, "SUMMARY"), ["Dentist (bring x-rays)"]);
    assert!(stored.contains("TRIGGER:-PT2H\r\n"));
    let touched = ["SUMMARY", "SEQUENCE", "LAST-MODIFIED", "DTSTAMP"];
    assert_eq!(
        untouched(&stored, &touched),
        untouched(&with_alarm, &touched)
    );
    assert!(actions(&bench.sync()).is_empty());
}

#[test]
pub(super) fn what_the_server_stores_differently_from_what_was_sent_is_shown_and_the_sent_version_kept()
 {
    let (bench, id) = one_event();
    bench.retitle(&id, "Alpha (exactly as I typed it)");
    // The server normalises the event while storing it.
    let done = Arc::new(AtomicBool::new(false));
    let seen_put = Arc::new(AtomicBool::new(false));
    let (once, put) = (done.clone(), seen_put.clone());
    bench.server.before(move |request, data| {
        if request.method == "PUT" {
            put.store(true, Ordering::SeqCst);
        } else if put.load(Ordering::SeqCst) && !once.swap(true, Ordering::SeqCst) {
            let stored = data.get("work", "a.ics").unwrap();
            data.put(
                "work",
                "a.ics",
                &stored.replace("exactly as I typed it", "normalised"),
            );
        }
    });
    let report = bench.sync();
    assert!(done.load(Ordering::SeqCst));
    assert_eq!(bench.by_id(&id).title, "Alpha (normalised)");
    let conflicts = bench.planner.sync_conflicts(false).unwrap();
    assert_eq!(conflicts.len(), 1, "{report:#?}");
    assert_eq!(
        conflicts[0].kind,
        SyncConflictKind::ServerChangedPushedEvent
    );
    assert_eq!(
        conflicts[0].local.master.title,
        "Alpha (exactly as I typed it)"
    );
    bench.server.clear_before();
    bench.server.take_requests();
    bench.sync();
    assert!(
        bench.writes().is_empty(),
        "the two sides don't fight over it"
    );
}

#[test]
pub(super) fn invitations_and_meetings_with_guests_cannot_be_changed_and_say_why() {
    let bench = Bench::new();
    bench.server.put("work", "review.ics", &fixtures::google());
    bench
        .server
        .put("work", "kickoff.ics", &fixtures::outlook());
    let mine_with_guests = on_day("own", "My dinner", 4).replace(
        "SEQUENCE:0\r\n",
        "SEQUENCE:0\r\nORGANIZER:mailto:user@example.test\r\nATTENDEE:mailto:guest@example.org\r\n",
    );
    bench.server.put("work", "dinner.ics", &mine_with_guests);
    let mine_alone = on_day("solo", "My errand", 5).replace(
        "SEQUENCE:0\r\n",
        "SEQUENCE:0\r\nORGANIZER:mailto:user@example.test\r\n",
    );
    bench.server.put("work", "errand.ics", &mine_alone);
    bench.sync();
    let reason = |title: &str| {
        bench
            .planner
            .sync_event_info(&bench.event(title).id)
            .unwrap()
            .unwrap()
            .read_only
    };
    assert_eq!(
        reason("Quarterly review"),
        Some(ReadOnlyReason::OrganizerIsSomeoneElse)
    );
    assert_eq!(
        reason("Project kickoff"),
        Some(ReadOnlyReason::OrganizerIsSomeoneElse)
    );
    assert_eq!(
        reason("My dinner"),
        Some(ReadOnlyReason::OrganizedWithAttendees)
    );
    assert_eq!(reason("My errand"), None);
    // The attendees are shown as participants.
    assert_eq!(bench.event("Quarterly review").participants.len(), 2);

    // Every way of changing a read-only event in Mosaic is refused, with the reason.
    let event = bench.event("Quarterly review");
    let mut update = update_of(&event);
    update.title = "Changed".into();
    let error = bench.planner.update_event(&event.id, update).unwrap_err();
    assert_eq!(
        error.to_string(),
        "this event is read-only in Mosaic: someone else organizes it"
    );
    // Hiding it in Mosaic is allowed; deleting it is not.
    let archived = bench
        .planner
        .archive_event(&event.id, event.revision)
        .unwrap();
    assert!(
        bench
            .planner
            .trash_event(&event.id, archived.revision)
            .is_err()
    );
    let dinner = bench.event("My dinner");
    let error = bench
        .planner
        .update_event(&dinner.id, update_of(&dinner))
        .unwrap_err();
    assert!(
        error.to_string().contains("could send them e-mail"),
        "{error}"
    );
    bench.server.take_requests();
    bench.sync();
    assert!(bench.writes().is_empty());
    // The one without guests is an ordinary event.
    let errand = bench.event("My errand");
    bench.retitle(&errand.id, "My errand (done)");
    bench.sync();
    assert_eq!(bench.writes().len(), 1);
    assert!(
        bench
            .server
            .get("work", "errand.ics")
            .unwrap()
            .contains("ORGANIZER:mailto:user@example.test\r\n")
    );
}

#[test]
pub(super) fn a_read_only_event_changed_by_an_older_mosaic_is_put_back_and_the_change_kept() {
    let bench = Bench::on_disk();
    bench.server.put("work", "review.ics", &fixtures::google());
    bench.sync();
    let id = bench.event("Quarterly review").id;
    // Mosaic 1.2.0 doesn't know the event is read-only: it writes straight to the table.
    let db = bench
        .vault
        .as_ref()
        .unwrap()
        .path()
        .join(".mosaic/planner.sqlite3");
    let old_app = rusqlite::Connection::open(db).unwrap();
    old_app
        .execute(
            "UPDATE events SET title = 'Edited by an old Mosaic', revision = revision + 1 WHERE id = ?1",
            [&id],
        )
        .unwrap();
    assert!(bench.planner.sync_has_outbound_work().unwrap());
    let original = bench.server.get("work", "review.ics").unwrap();
    bench.server.take_requests();
    let report = bench.sync();
    assert!(
        bench.writes().is_empty(),
        "nothing about an invitation is ever sent"
    );
    assert_eq!(bench.server.get("work", "review.ics").unwrap(), original);
    assert_eq!(bench.by_id(&id).title, "Quarterly review");
    assert_eq!(
        report.calendars[0].changes[0].conflict,
        Some(SyncConflictKind::ReadOnlyLocalChange)
    );
    let conflict = bench.planner.sync_conflicts(false).unwrap().remove(0);
    assert_eq!(conflict.local.master.title, "Edited by an old Mosaic");
    // The kept version can't be forced onto a read-only event either.
    assert!(bench.planner.sync_restore_conflict(conflict.id).is_err());
    assert!(!bench.planner.sync_has_outbound_work().unwrap());

    // The same for one the old Mosaic moved to Trash: it comes back, the server keeps it.
    old_app
        .execute(
            "UPDATE events SET archived_at = '2026-03-01T00:00:00.000Z', trashed_at = '2026-03-01T00:00:00.000Z', revision = revision + 1 WHERE id = ?1",
            [&id],
        )
        .unwrap();
    bench.sync();
    assert!(bench.writes().is_empty());
    assert_eq!(bench.by_id(&id).trashed_at, None);
    assert_eq!(bench.server.names("work"), ["review.ics"]);
}

#[test]
pub(super) fn a_calendar_can_be_read_only_by_the_servers_word_or_by_the_persons_choice() {
    let bench = Bench::with(|server| {
        server.add_calendar("team", "Team");
        server.calendar("team", |calendar| calendar.read_only = true);
        server.put("team", "t.ics", &on_day("t", "Team day", 2));
        server.put("work", "a.ics", &on_day("a", "Alpha", 3));
    });
    let team = bench.enable("team");
    assert!(team.server_read_only);
    assert_eq!(
        team.read_only(),
        Some(ReadOnlyReason::CalendarReadOnlyOnServer)
    );
    bench.sync();
    let event = bench.event("Team day");
    let error = bench
        .planner
        .update_event(&event.id, update_of(&event))
        .unwrap_err();
    assert!(
        error
            .to_string()
            .contains("can't be changed from this account"),
        "{error}"
    );
    assert!(
        bench
            .planner
            .sync_create_event_in_calendar(
                timed("New", "2026-05-04T08:00:00Z", "2026-05-04T09:00:00Z", "UTC"),
                &team.id
            )
            .is_err()
    );
    // The person's own switch does the same for a calendar the server would let them change.
    let work = bench.calendar("work");
    bench
        .planner
        .sync_set_calendar(&work.id, None, Some(true))
        .unwrap();
    let alpha = bench.event("Alpha");
    let error = bench
        .planner
        .update_event(&alpha.id, update_of(&alpha))
        .unwrap_err();
    assert!(
        error.to_string().contains("set to read-only in Mosaic"),
        "{error}"
    );
    assert_eq!(
        bench
            .planner
            .sync_event_info(&alpha.id)
            .unwrap()
            .unwrap()
            .read_only,
        Some(ReadOnlyReason::CalendarReadOnlyInMosaic)
    );
    bench.server.take_requests();
    bench.sync();
    assert!(bench.writes().is_empty());
    // Remote changes still arrive.
    bench
        .server
        .put("work", "a.ics", &on_day("a", "Alpha (changed there)", 3));
    bench.sync();
    assert_eq!(bench.by_id(&alpha.id).title, "Alpha (changed there)");
    // Switched back, edits go out again.
    bench
        .planner
        .sync_set_calendar(&work.id, None, Some(false))
        .unwrap();
    bench.retitle(&alpha.id, "Alpha (changed here)");
    bench.sync();
    assert_eq!(bench.remote_titles("work"), ["Alpha (changed here)"]);
}

#[test]
pub(super) fn the_deletion_guard_has_documented_limits() {
    // More than 10 events and more than a fifth of the calendar.
    assert!(!deletion_guard_trips(10, 30));
    assert!(deletion_guard_trips(11, 30));
    assert!(!deletion_guard_trips(11, 55));
    assert!(deletion_guard_trips(12, 55));
    assert!(!deletion_guard_trips(200, 1000));
    assert!(deletion_guard_trips(201, 1000));
    // Or everything, in a calendar of at least three events.
    assert!(deletion_guard_trips(3, 3));
    assert!(deletion_guard_trips(5, 5));
    assert!(!deletion_guard_trips(2, 2));
    assert!(!deletion_guard_trips(2, 3));
    assert!(!deletion_guard_trips(0, 0));
    assert!(!deletion_guard_trips(0, 100));
    // What goes without a question, as the guides state it: up to 10, or up to a fifth of a
    // large calendar, at each pass, and again of what is left at the next one.
    assert!(!deletion_guard_trips(10, 10_000));
    assert!(!deletion_guard_trips(100, 500));
    assert!(deletion_guard_trips(101, 500));
    assert!(!deletion_guard_trips(80, 400));
    assert!(deletion_guard_trips(81, 400));
    assert!(!deletion_guard_trips(400, 2000));
    // A calendar of 3 to 11 events can lose all but one; one of 12 loses 10 at most.
    for total in 3..=11 {
        assert!(!deletion_guard_trips(total - 1, total), "{total}");
        assert!(deletion_guard_trips(total, total), "{total}");
    }
    assert!(!deletion_guard_trips(10, 12));
    assert!(deletion_guard_trips(11, 12));
}

fn with_events(count: u32) -> Bench {
    let bench = Bench::new();
    bench.server.data(|data| {
        for index in 0..count {
            data.put(
                "work",
                &format!("e{index:02}.ics"),
                &on_day(
                    &format!("e{index:02}"),
                    &format!("Event {index:02}"),
                    1 + index % 28,
                ),
            );
        }
    });
    bench.sync();
    assert_eq!(bench.events().len(), count as usize);
    bench
}

#[test]
pub(super) fn many_deletions_from_the_server_wait_for_confirmation_and_nothing_is_deleted_meanwhile()
 {
    let bench = with_events(30);
    bench.server.data(|data| {
        for index in 0..12 {
            data.remove("work", &format!("e{index:02}.ics"));
        }
        data.put("work", "new.ics", &on_day("new", "New meanwhile", 3));
    });
    let report = bench.sync();
    let trip = report.calendars[0]
        .needs_confirmation
        .clone()
        .expect("held back");
    assert_eq!(
        (trip.direction, trip.deletions, trip.total),
        (SyncDirection::Pull, 12, 30)
    );
    assert_eq!(trip.titles.len(), 12);
    assert!(
        report.calendars[0].changes.is_empty(),
        "nothing of this pull was applied"
    );
    assert_eq!(bench.events().len(), 30);
    assert_eq!(
        bench.calendar("work").needs_confirmation,
        Some(trip.clone())
    );
    let log = bench.planner.sync_log(None, 5).unwrap();
    assert!(
        log.iter()
            .any(|entry| entry.action == "guard" && entry.result == "held")
    );
    // Passes keep reporting it and keep their hands off, also for changes made here.
    let kept = bench.event("Event 20").id;
    bench.retitle(&kept, "Event 20 (edited)");
    bench.server.take_requests();
    let again = bench.sync();
    assert!(again.calendars[0].needs_confirmation.is_some());
    assert_eq!(bench.events().len(), 30);
    assert!(bench.writes().is_empty());
    // A dry run shows the same question.
    assert!(bench.plan().calendars[0].needs_confirmation.is_some());

    // Confirmed: the next pass applies exactly what was shown.
    crate::calendar_sync::testing::confirm_deletions(&bench.planner, &bench.calendar("work").id)
        .unwrap();
    let report = bench.sync();
    assert_eq!(report.calendars[0].needs_confirmation, None);
    assert_eq!(bench.events().len(), 30 - 12 + 1);
    assert_eq!(bench.calendar("work").needs_confirmation, None);
    assert_eq!(bench.remote_titles("work").len(), 19);
    assert!(
        bench
            .remote_titles("work")
            .contains(&"Event 20 (edited)".to_string())
    );
    // The deleted ones are in Mosaic's Trash, where they can be looked at.
    assert!(bench.event("Event 03").trashed_at.is_some());
    // The confirmation was for that pass only.
    bench.server.data(|data| {
        for index in 12..26 {
            data.remove("work", &format!("e{index:02}.ics"));
        }
    });
    assert!(bench.sync().calendars[0].needs_confirmation.is_some());
    assert_eq!(bench.events().len(), 19);
}

#[test]
pub(super) fn a_confirmation_does_not_cover_more_deletions_than_were_shown() {
    let bench = with_events(30);
    bench.server.data(|data| {
        for index in 0..12 {
            data.remove("work", &format!("e{index:02}.ics"));
        }
    });
    assert!(bench.sync().calendars[0].needs_confirmation.is_some());
    crate::calendar_sync::testing::confirm_deletions(&bench.planner, &bench.calendar("work").id)
        .unwrap();
    bench.server.remove("work", "e12.ics");
    let report = bench.sync();
    assert_eq!(
        report.calendars[0]
            .needs_confirmation
            .as_ref()
            .unwrap()
            .deletions,
        13
    );
    assert_eq!(bench.events().len(), 30);
}

#[test]
pub(super) fn a_confirmation_covers_the_deletions_that_were_shown_and_no_others() {
    let bench = with_events(30);
    bench.server.data(|data| {
        for index in 0..12 {
            data.remove("work", &format!("e{index:02}.ics"));
        }
    });
    assert!(bench.sync().calendars[0].needs_confirmation.is_some());
    crate::calendar_sync::testing::confirm_deletions(&bench.planner, &bench.calendar("work").id)
        .unwrap();
    // Before the next pass the twelve come back and twelve others vanish: same count, same
    // direction, but not the events the person agreed to lose.
    bench.server.data(|data| {
        for index in 0..12 {
            data.put(
                "work",
                &format!("e{index:02}.ics"),
                &on_day(
                    &format!("e{index:02}"),
                    &format!("Event {index:02}"),
                    1 + index % 28,
                ),
            );
        }
        for index in 12..24 {
            data.remove("work", &format!("e{index:02}.ics"));
        }
    });
    let report = bench.sync();
    let trip = report.calendars[0]
        .needs_confirmation
        .clone()
        .expect("held again");
    assert_eq!((trip.direction, trip.deletions), (SyncDirection::Pull, 12));
    assert!(trip.titles.iter().any(|title| title == "Event 12"));
    assert_eq!(bench.events().len(), 30);
    assert!(bench.event("Event 12").trashed_at.is_none());
}

#[test]
pub(super) fn a_confirmation_to_send_deletions_covers_the_events_that_were_shown_and_no_others() {
    let bench = with_events(30);
    let shown: Vec<_> = bench
        .events()
        .iter()
        .take(12)
        .map(|event| event.id.clone())
        .collect();
    for id in &shown {
        bench.trash(id);
    }
    assert!(bench.sync().calendars[0].needs_confirmation.is_some());
    crate::calendar_sync::testing::confirm_deletions(&bench.planner, &bench.calendar("work").id)
        .unwrap();
    for id in &shown {
        let event = bench.by_id(id);
        bench.planner.restore_event(id, event.revision).unwrap();
    }
    let others: Vec<_> = bench
        .events()
        .iter()
        .filter(|event| event.trashed_at.is_none() && !shown.contains(&event.id))
        .take(12)
        .map(|event| event.id.clone())
        .collect();
    for id in &others {
        bench.trash(id);
    }
    bench.server.take_requests();
    let report = bench.sync();
    let trip = report.calendars[0]
        .needs_confirmation
        .clone()
        .expect("held again");
    assert_eq!((trip.direction, trip.deletions), (SyncDirection::Push, 12));
    assert!(
        bench
            .writes()
            .iter()
            .all(|request| request.method != "DELETE")
    );
    assert_eq!(bench.server.names("work").len(), 30);
}

#[test]
pub(super) fn a_confirmation_is_for_the_report_the_person_saw_and_no_later_one() {
    let bench = with_events(30);
    let work = bench.calendar("work").id;
    bench.server.data(|data| {
        for index in 0..12 {
            data.remove("work", &format!("e{index:02}.ics"));
        }
    });
    let seen = bench.sync().calendars[0]
        .needs_confirmation
        .clone()
        .expect("held back");
    assert_eq!(seen.deletions, 12);
    // While the person looks at "12 events", more disappear and a pass holds back 25.
    bench.server.data(|data| {
        for index in 12..25 {
            data.remove("work", &format!("e{index:02}.ics"));
        }
    });
    let later = bench.sync().calendars[0]
        .needs_confirmation
        .clone()
        .expect("still held back");
    assert_eq!(later.deletions, 25);
    assert_ne!(later.at, seen.at);
    // The answer to the 12 is not an answer to the 25.
    let refused = bench
        .planner
        .sync_confirm_deletions(&work, &seen.at, seen.deletions)
        .unwrap_err();
    assert_eq!(refused.code(), "conflict");
    assert_eq!(refused.to_string(), crate::planner::GUARD_CHANGED);
    // Neither is the old count with the new time, nor the new count with the old time.
    for (at, deletions) in [(&later.at, 12), (&seen.at, 25), (&String::new(), 25)] {
        let refused = bench
            .planner
            .sync_confirm_deletions(&work, at, deletions)
            .unwrap_err();
        assert_eq!(refused.code(), "conflict", "{at} {deletions}");
    }
    assert_eq!(bench.calendar("work").needs_confirmation, Some(later));
    let report = bench.sync();
    assert!(report.calendars[0].needs_confirmation.is_some());
    assert_eq!(bench.events().len(), 30, "nothing was deleted");
    // A pass that holds the same deletions back again makes a new report: the person is
    // asked about what is true now.
    let current = bench.calendar("work").needs_confirmation.expect("held");
    assert_eq!(current.deletions, 25);
    assert!(
        bench
            .planner
            .sync_confirm_deletions(&work, &report_at(&report), 25)
            .is_ok()
    );
    assert_eq!(bench.sync().calendars[0].needs_confirmation, None);
    assert_eq!(bench.events().len(), 5);
    // With nothing waiting there is nothing to confirm, whatever is named.
    let nothing = bench
        .planner
        .sync_confirm_deletions(&work, &current.at, 25)
        .unwrap_err();
    assert_eq!(nothing.code(), "invalid");
    assert!(
        bench
            .planner
            .sync_confirm_deletions("no-such-calendar", &current.at, 25)
            .is_err_and(|error| error.code() == "not_found")
    );
}

/// When the deletions a pass reported were held back.
fn report_at(report: &crate::calendar_sync::SyncReport) -> String {
    report.calendars[0]
        .needs_confirmation
        .as_ref()
        .expect("held back")
        .at
        .clone()
}

#[test]
pub(super) fn many_events_cancelled_on_the_server_wait_for_confirmation_like_deleted_ones() {
    let bench = with_events(30);
    bench.server.data(|data| {
        for index in 0..12 {
            let name = format!("e{index:02}.ics");
            let cancelled = data
                .get("work", &name)
                .unwrap()
                .replace("END:VEVENT", "STATUS:CANCELLED\r\nEND:VEVENT");
            data.put("work", &name, &cancelled);
        }
    });
    let report = bench.sync();
    let trip = report.calendars[0]
        .needs_confirmation
        .clone()
        .expect("held back");
    assert_eq!(
        (trip.direction, trip.deletions, trip.total),
        (SyncDirection::Pull, 12, 30)
    );
    assert!(report.calendars[0].changes.is_empty());
    assert_eq!(bench.events().len(), 30);
    assert!(bench.plan().calendars[0].needs_confirmation.is_some());
    crate::calendar_sync::testing::confirm_deletions(&bench.planner, &bench.calendar("work").id)
        .unwrap();
    assert_eq!(bench.sync().calendars[0].needs_confirmation, None);
    assert_eq!(bench.events().len(), 18);
    assert!(bench.event("Event 03").trashed_at.is_some());
    // Nothing was sent: the cancelled events are still the server's.
    assert_eq!(bench.server.names("work").len(), 30);
}

/// An event's item is replaced by something that can't be read: bytes that are no calendar, or
/// more than Mosaic downloads.
fn made_unreadable(bench: &Bench, name: &str, enormous: bool) {
    let body = if enormous {
        bench.server.get("work", name).unwrap().replace(
            "END:VEVENT",
            &format!("DESCRIPTION:{}\r\nEND:VEVENT", "x".repeat(11 * 1024 * 1024)),
        )
    } else {
        "<html><body>Service temporarily unavailable</body></html>".to_string()
    };
    bench.server.put("work", name, &body);
}

#[test]
pub(super) fn an_event_whose_item_can_no_longer_be_read_stays_and_is_read_only_until_it_reads_again()
 {
    for enormous in [false, true] {
        let bench = with_events(4);
        let id = bench.event("Event 01").id;
        made_unreadable(&bench, "e01.ics", enormous);
        let kept = bench.server.get("work", "e01.ics").unwrap();
        bench.server.take_requests();
        let report = bench.sync();
        assert_eq!(report.outcome, SyncOutcome::Completed, "{report:?}");
        assert_eq!(report.calendars[0].needs_confirmation, None);
        let event = bench.by_id(&id);
        assert_eq!(event.title, "Event 01");
        assert_eq!(
            event.trashed_at, None,
            "an unreadable answer is no deletion"
        );
        assert_eq!(bench.events().len(), 4);
        let info = bench.planner.sync_event_info(&id).unwrap().unwrap();
        assert_eq!(info.read_only, Some(ReadOnlyReason::Unreadable));
        let error = bench
            .planner
            .update_event(&id, update_of(&event))
            .unwrap_err();
        assert!(error.to_string().contains("read"), "{error}");
        bench.sync();
        assert!(bench.writes().is_empty());
        assert_eq!(bench.server.get("work", "e01.ics").unwrap(), kept);

        // Readable again: it is an ordinary event again, with the server's new content.
        bench
            .server
            .put("work", "e01.ics", &on_day("e01", "Event 01 (back)", 9));
        bench.sync();
        assert_eq!(bench.by_id(&id).title, "Event 01 (back)");
        assert_eq!(
            bench
                .planner
                .sync_event_info(&id)
                .unwrap()
                .unwrap()
                .read_only,
            None
        );
        bench.retitle(&id, "Event 01 (mine)");
        bench.sync();
        assert!(
            bench
                .remote_titles("work")
                .contains(&"Event 01 (mine)".to_string())
        );
    }
}

#[test]
pub(super) fn an_edit_waiting_when_the_item_becomes_unreadable_is_kept_aside_and_never_sent_over_it()
 {
    let bench = with_events(4);
    let id = bench.event("Event 01").id;
    bench.retitle(&id, "Event 01 (mine)");
    made_unreadable(&bench, "e01.ics", false);
    let kept = bench.server.get("work", "e01.ics").unwrap();
    bench.server.take_requests();
    bench.sync();
    bench.sync();
    assert!(
        bench.writes().is_empty(),
        "what can't be read is never written over"
    );
    assert_eq!(bench.server.get("work", "e01.ics").unwrap(), kept);
    let event = bench.by_id(&id);
    assert_eq!(event.trashed_at, None);
    assert_eq!(event.title, "Event 01");
    let info = bench.planner.sync_event_info(&id).unwrap().unwrap();
    assert_eq!(info.read_only, Some(ReadOnlyReason::Unreadable));
    assert!(!info.pending);
    let conflicts = bench.planner.sync_conflicts(false).unwrap();
    assert_eq!(conflicts.len(), 1);
    assert_eq!(conflicts[0].kind, SyncConflictKind::ReadOnlyLocalChange);
    assert_eq!(conflicts[0].local.master.title, "Event 01 (mine)");
    assert!(!bench.planner.sync_has_outbound_work().unwrap());
}

#[test]
pub(super) fn a_few_deletions_from_the_server_just_happen() {
    let bench = with_events(30);
    bench.server.data(|data| {
        for index in 0..6 {
            data.remove("work", &format!("e{index:02}.ics"));
        }
    });
    let report = bench.sync();
    assert_eq!(report.calendars[0].needs_confirmation, None);
    assert_eq!(bench.events().len(), 24);
}

#[test]
pub(super) fn a_calendar_that_suddenly_reports_no_events_is_not_emptied() {
    for no_sync_collection in [false, true] {
        let bench = Bench::new();
        bench
            .server
            .quirks(|quirks| quirks.no_sync_collection = no_sync_collection);
        bench.server.data(|data| {
            for index in 0..4 {
                data.put(
                    "work",
                    &format!("e{index}.ics"),
                    &on_day(&format!("e{index}"), &format!("Event {index}"), 2),
                );
            }
        });
        bench.sync();
        // A well-formed answer that lists nothing: with a sync token, without one after the
        // server forgot it, or as a plain listing.
        for forget_token in [false, true] {
            bench
                .server
                .calendar("work", |calendar| calendar.pretend_empty = true);
            if forget_token {
                bench.server.invalidate_sync_tokens("work");
            } else if no_sync_collection {
                // Only a changed ctag makes a server without sync tokens list again.
                bench
                    .server
                    .put("work", "tick.ics", &on_day("tick", "Tick", 2));
                bench.server.remove("work", "tick.ics");
            }
            let report = bench.sync();
            let trip = report.calendars[0]
                .needs_confirmation
                .as_ref()
                .unwrap_or_else(|| {
                    panic!("not held: {no_sync_collection} {forget_token} {report:#?}")
                });
            assert_eq!((trip.deletions, trip.total), (4, 4));
            assert_eq!(bench.events().len(), 4);
            // The server recovers: nothing happened, and the question goes away.
            bench
                .server
                .calendar("work", |calendar| calendar.pretend_empty = false);
            if no_sync_collection {
                bench
                    .server
                    .put("work", "tick.ics", &on_day("tick", "Tick", 2));
                bench.server.remove("work", "tick.ics");
            }
            let report = bench.sync();
            assert_eq!(report.calendars[0].needs_confirmation, None, "{report:#?}");
            assert_eq!(bench.events().len(), 4);
            assert_eq!(bench.calendar("work").needs_confirmation, None);
        }
    }
}

#[test]
pub(super) fn many_deletions_made_in_mosaic_wait_for_confirmation_before_any_is_sent() {
    let bench = with_events(30);
    let ids: Vec<String> = bench
        .events()
        .iter()
        .take(12)
        .map(|event| event.id.clone())
        .collect();
    for id in &ids {
        bench.trash(id);
    }
    let edited = bench.event("Event 20").id;
    bench.retitle(&edited, "Event 20 (edited)");
    bench.server.take_requests();
    let report = bench.sync();
    let trip = report.calendars[0]
        .needs_confirmation
        .clone()
        .expect("held back");
    assert_eq!(
        (trip.direction, trip.deletions, trip.total),
        (SyncDirection::Push, 12, 30)
    );
    let writes = bench.writes();
    assert!(writes.iter().all(|request| request.method != "DELETE"));
    assert_eq!(bench.server.names("work").len(), 30);
    // Other changes are not held up by the question.
    assert!(
        bench
            .remote_titles("work")
            .contains(&"Event 20 (edited)".to_string())
    );
    assert!(bench.sync().calendars[0].needs_confirmation.is_some());
    assert_eq!(bench.server.names("work").len(), 30);

    crate::calendar_sync::testing::confirm_deletions(&bench.planner, &bench.calendar("work").id)
        .unwrap();
    let report = bench.sync();
    assert_eq!(report.calendars[0].needs_confirmation, None);
    assert_eq!(bench.server.names("work").len(), 18);
    assert_eq!(bench.calendar("work").needs_confirmation, None);
    assert_writes_conditional(&bench.server.requests());
    // Restoring instead of confirming also ends the question.
    let more: Vec<_> = bench
        .events()
        .iter()
        .take(11)
        .map(|event| event.id.clone())
        .collect();
    for id in &more {
        bench.trash(id);
    }
    assert!(bench.sync().calendars[0].needs_confirmation.is_some());
    for id in &more {
        let event = bench.by_id(id);
        bench.planner.restore_event(id, event.revision).unwrap();
    }
    let report = bench.sync();
    assert_eq!(report.calendars[0].needs_confirmation, None);
    assert_eq!(bench.server.names("work").len(), 18);
    assert_eq!(bench.calendar("work").needs_confirmation, None);
}

/// The local and remote state a test compares: titles here, titles and names there.
fn state(bench: &Bench) -> (Vec<String>, Vec<String>, Vec<String>) {
    (
        bench.titles(),
        bench.remote_titles("work"),
        bench.server.names("work"),
    )
}

/// A bench in which both sides have changes waiting: on the server a new, a changed and a
/// deleted event; in Mosaic a new, a changed and a deleted one; and one changed on both sides.
fn busy() -> (Bench, String) {
    let bench = Bench::new();
    bench.server.data(|data| {
        for name in ["keep", "theirs", "gone-there", "mine", "gone-here", "both"] {
            data.put("work", &format!("{name}.ics"), &on_day(name, name, 2));
        }
    });
    bench.sync();
    bench.server.data(|data| {
        data.put(
            "work",
            "theirs.ics",
            &on_day("theirs", "theirs (edited there)", 3),
        );
        data.remove("work", "gone-there.ics");
        data.put(
            "work",
            "new-there.ics",
            &on_day("new-there", "new there", 4),
        );
        data.put(
            "work",
            "both.ics",
            &on_day("both", "both (edited there)", 5),
        );
    });
    bench.retitle(&bench.event("mine").id, "mine (edited here)");
    bench.retitle(&bench.event("both").id, "both (edited here)");
    bench.trash(&bench.event("gone-here").id);
    let created = bench.create_in(
        "work",
        timed(
            "new here",
            "2026-05-04T08:00:00Z",
            "2026-05-04T09:00:00Z",
            "Europe/Zurich",
        ),
    );
    (bench, created.id)
}

#[test]
pub(super) fn a_pass_stopped_between_any_two_steps_is_finished_by_running_it_again() {
    let (reference, _) = busy();
    reference.sync();
    let expected = state(&reference);
    assert_eq!(
        expected.0,
        [
            "both (edited there)",
            "keep",
            "mine (edited here)",
            "new here",
            "new there",
            "theirs (edited there)"
        ]
    );
    assert_eq!(expected.0, expected.1);
    assert_eq!(reference.planner.sync_conflicts(false).unwrap().len(), 1);
    assert!(actions(&reference.sync()).is_empty());

    let mut stopped = 0;
    for stop_at in 0.. {
        let (bench, _) = busy();
        let finished = bench.sync_interrupted(stop_at).is_ok();
        if !finished {
            stopped += 1;
            // What is already written must be consistent on its own: no event twice.
            let mut names = bench.server.names("work");
            names.dedup();
            assert_eq!(names, bench.server.names("work"));
        }
        // Run again, as the app would at its next opportunity.
        bench.sync();
        bench.sync();
        let (titles, remote, names) = state(&bench);
        assert_eq!(titles, expected.0, "stopped at step {stop_at}");
        assert_eq!(remote, expected.1, "stopped at step {stop_at}");
        assert_eq!(
            names.len(),
            expected.2.len(),
            "stopped at step {stop_at}: {names:?}"
        );
        let conflicts = bench.planner.sync_conflicts(false).unwrap();
        assert_eq!(conflicts.len(), 1, "stopped at step {stop_at}");
        assert_eq!(conflicts[0].local.master.title, "both (edited here)");
        assert!(!bench.planner.sync_has_outbound_work().unwrap());
        assert_writes_conditional(&bench.server.requests());
        bench.server.take_requests();
        assert!(
            actions(&bench.sync()).is_empty(),
            "stopped at step {stop_at}"
        );
        assert!(bench.writes().is_empty());
        if finished {
            break;
        }
    }
    assert!(
        stopped > 15,
        "the pass has many step boundaries, saw {stopped}"
    );
}

#[test]
pub(super) fn a_pass_cut_off_by_the_network_at_any_request_is_finished_by_running_it_again() {
    let (reference, _) = busy();
    reference.sync();
    let expected = state(&reference);
    let total = {
        let (bench, _) = busy();
        bench.server.take_requests();
        bench.sync();
        bench.server.requests().len()
    };
    assert!(total > 8, "{total}");
    for fail_at in 0..total {
        let (bench, _) = busy();
        // The request arrives and is acted on; its answer is lost on the way back.
        bench.server.fail_request(fail_at, Fault::Drop);
        let report = bench.run(SyncMode::Apply);
        assert!(
            matches!(report.outcome, SyncOutcome::Failed { .. }),
            "request {fail_at}: {report:#?}"
        );
        // Nothing is sent until the wait after a failure is over.
        bench.server.take_requests();
        assert!(matches!(
            bench.run(SyncMode::Apply).outcome,
            SyncOutcome::Waiting { .. }
        ));
        assert!(bench.server.requests().is_empty());
        bench.clock.advance(Duration::hours(7));
        bench.sync();
        bench.sync();
        let (titles, remote, names) = state(&bench);
        assert_eq!(titles, expected.0, "cut at request {fail_at}");
        assert_eq!(remote, expected.1, "cut at request {fail_at}");
        assert_eq!(
            names.len(),
            expected.2.len(),
            "cut at request {fail_at}: {names:?}"
        );
        assert_eq!(
            bench.planner.sync_conflicts(false).unwrap().len(),
            1,
            "cut at {fail_at}"
        );
        assert!(!bench.planner.sync_has_outbound_work().unwrap());
        assert_writes_conditional(&bench.server.requests());
    }
}

#[test]
pub(super) fn the_sync_log_names_every_write_and_decision_without_addresses_or_secrets() {
    let (bench, created) = busy();
    bench.sync();
    let log = bench.planner.sync_log(None, 100).unwrap();
    let entry = |action: &str, title: &str| {
        log.iter()
            .find(|entry| entry.action == action && entry.title == title)
            .unwrap_or_else(|| panic!("no {action} for {title}: {log:#?}"))
    };
    assert_eq!(entry("push_create", "new here").result, "ok");
    assert_eq!(
        entry("push_create", "new here").event_id.as_deref(),
        Some(created.as_str())
    );
    assert_eq!(
        entry("push_create", "new here").event_time.as_deref(),
        Some("2026-05-04T08:00:00.000Z")
    );
    assert_eq!(entry("push_update", "mine (edited here)").result, "ok");
    assert_eq!(entry("push_delete", "gone-here").result, "ok");
    assert_eq!(entry("pull_update", "theirs (edited there)").result, "ok");
    assert_eq!(entry("pull_delete", "gone-there").result, "ok");
    assert_eq!(entry("conflict", "both (edited here)").result, "conflict");
    for entry in &log {
        let text = format!("{entry:?}");
        assert!(!text.contains(super::PASSWORD));
        assert!(!text.contains("http"), "{text}");
        assert!(!text.contains(super::USER), "{text}");
        assert_eq!(entry.account_id.as_deref(), Some(bench.account.id.as_str()));
    }
    // Newest first, and readable in pages.
    assert!(log.windows(2).all(|pair| pair[0].id > pair[1].id));
    let page = bench.planner.sync_log(Some(log[2].id), 2).unwrap();
    assert_eq!(
        page.iter().map(|entry| entry.id).collect::<Vec<_>>(),
        [log[3].id, log[4].id]
    );
}

#[test]
pub(super) fn the_sync_log_keeps_the_newest_entries_and_drops_the_oldest() {
    let bench = Bench::new();
    let limit = usize::try_from(crate::planner::SYNC_LOG_LIMIT).unwrap();
    {
        let mut store = bench.planner.write_store().unwrap();
        for index in 0..limit + 40 {
            store
                .sync_write_log(
                    "2026-03-01T09:00:00.000Z",
                    &crate::planner::LogEntry {
                        title: &format!("entry {index}"),
                        action: "push_update",
                        result: "ok",
                        ..Default::default()
                    },
                )
                .unwrap();
        }
    }
    let log = bench.planner.sync_log(None, usize::MAX).unwrap();
    assert_eq!(log.len(), limit);
    assert_eq!(log[0].title, format!("entry {}", limit + 39));
    assert_eq!(log[limit - 1].title, "entry 40");
}

/// Runs `act` on the vault, as the person using Mosaic would, when the server gets the first
/// request `when` picks; the pass that is running knows nothing of it.
fn meanwhile(
    bench: &Bench,
    when: impl Fn(&crate::calendar_sync::testing::Recorded) -> bool + Send + 'static,
    act: impl Fn(&crate::planner::PlannerService) + Send + 'static,
) -> Arc<AtomicBool> {
    let vault = bench.vault.as_ref().unwrap().path().to_path_buf();
    let done = Arc::new(AtomicBool::new(false));
    let once = done.clone();
    bench.server.before(move |request, _| {
        if when(request) && !once.swap(true, Ordering::SeqCst) {
            act(&crate::planner::PlannerService::new(Some(vault.clone())));
        }
    });
    done
}

fn retitled(planner: &crate::planner::PlannerService, id: &str, title: &str) {
    let event = planner
        .events(true, true)
        .unwrap()
        .into_iter()
        .find(|event| event.id == id)
        .unwrap();
    let mut update = update_of(&event);
    update.title = title.to_string();
    planner.update_event(id, update).unwrap();
}

fn one_event_on_disk() -> (Bench, String) {
    let bench = Bench::on_disk();
    bench.server.put("work", "a.ics", &on_day("a", "Alpha", 2));
    bench.server.put("work", "b.ics", &on_day("b", "Beta", 3));
    bench.sync();
    let id = bench.event("Alpha").id;
    (bench, id)
}

#[test]
pub(super) fn an_event_put_in_the_trash_while_its_change_is_being_sent_stays_there() {
    let (bench, id) = one_event_on_disk();
    bench.retitle(&id, "Alpha (mine)");
    let trashed = id.clone();
    let done = meanwhile(
        &bench,
        |request| request.method == "PUT",
        move |planner| {
            let revision = planner
                .events(true, true)
                .unwrap()
                .into_iter()
                .find(|event| event.id == trashed)
                .unwrap()
                .revision;
            let event = planner.archive_event(&trashed, revision).unwrap();
            planner.trash_event(&trashed, event.revision).unwrap();
        },
    );
    bench.server.take_requests();
    bench.sync();
    assert!(done.load(Ordering::SeqCst));
    bench.server.clear_before();
    // The change went out as it was when it was sent; the deletion made meanwhile is neither
    // undone nor a conflict, and goes out next.
    assert_eq!(bench.remote_titles("work"), ["Alpha (mine)", "Beta"]);
    assert!(bench.by_id(&id).trashed_at.is_some());
    assert!(bench.planner.sync_conflicts(true).unwrap().is_empty());
    assert!(bench.planner.sync_has_outbound_work().unwrap());
    assert_eq!(
        actions(&bench.sync()),
        [(SyncAction::PushDelete, "Alpha (mine)".to_string())]
    );
    assert_eq!(bench.remote_titles("work"), ["Beta"]);
    assert!(bench.by_id(&id).trashed_at.is_some());
    assert!(bench.planner.sync_conflicts(true).unwrap().is_empty());
    assert_writes_conditional(&bench.writes());
    assert!(actions(&bench.sync()).is_empty());
}

#[test]
pub(super) fn what_is_changed_in_mosaic_while_a_pass_runs_is_sent_by_the_next_and_is_no_conflict() {
    // Changed again while its own change is on the way to the server.
    let (bench, id) = one_event_on_disk();
    bench.retitle(&id, "Alpha (mine)");
    let again = id.clone();
    let done = meanwhile(
        &bench,
        |request| request.method == "PUT",
        move |planner| retitled(planner, &again, "Alpha (mine again)"),
    );
    bench.sync();
    assert!(done.load(Ordering::SeqCst));
    bench.server.clear_before();
    assert_eq!(bench.remote_titles("work"), ["Alpha (mine)", "Beta"]);
    assert_eq!(bench.by_id(&id).title, "Alpha (mine again)");
    assert!(bench.planner.sync_has_outbound_work().unwrap());
    bench.sync();
    assert_eq!(bench.remote_titles("work"), ["Alpha (mine again)", "Beta"]);
    assert_eq!(bench.by_id(&id).title, "Alpha (mine again)");
    assert!(bench.planner.sync_conflicts(true).unwrap().is_empty());
    assert!(actions(&bench.sync()).is_empty());

    // Changed while the pass is still asking the server what is new: another event, and the
    // very event whose new version the pass is about to download.
    for (changed_there, expected) in [(false, "Beta (mine)"), (true, "Beta (theirs)")] {
        let (bench, _) = one_event_on_disk();
        let beta = bench.event("Beta").id;
        if changed_there {
            bench
                .server
                .put("work", "b.ics", &on_day("b", "Beta (theirs)", 3));
        }
        let edited = beta.clone();
        let done = meanwhile(
            &bench,
            |request| request.method == "REPORT",
            move |planner| retitled(planner, &edited, "Beta (mine)"),
        );
        bench.sync();
        assert!(done.load(Ordering::SeqCst));
        bench.server.clear_before();
        bench.sync();
        // Both sides agree, and an edit that lost to the server's is kept to restore.
        assert_eq!(bench.by_id(&beta).title, expected);
        assert_eq!(bench.remote_titles("work"), ["Alpha", expected]);
        let kept: Vec<String> = bench
            .planner
            .sync_conflicts(true)
            .unwrap()
            .into_iter()
            .map(|conflict| conflict.local.master.title)
            .collect();
        if changed_there {
            assert_eq!(kept, ["Beta (mine)"]);
        } else {
            assert!(kept.is_empty(), "{kept:?}");
        }
        assert!(!bench.planner.sync_has_outbound_work().unwrap());
        assert_writes_conditional(&bench.writes());
    }
}

/// A provider whose answer about what changed is always the same part.
struct Stuck<'a> {
    inner: &'a super::TestProvider<'a>,
    part: Vec<crate::calendar_sync::RemoteItem>,
    asked: std::sync::atomic::AtomicUsize,
}

impl crate::calendar_sync::SyncProvider for Stuck<'_> {
    async fn calendars(
        &self,
    ) -> Result<Vec<crate::calendar_sync::RemoteCalendar>, crate::calendar_sync::ProviderError>
    {
        self.inner.calendars().await
    }

    async fn changes(
        &self,
        _: &str,
        _: Option<&str>,
        _: &[(String, String)],
    ) -> Result<crate::calendar_sync::ChangeSet, crate::calendar_sync::ProviderError> {
        self.asked.fetch_add(1, Ordering::SeqCst);
        Ok(crate::calendar_sync::ChangeSet::Partial {
            changed: self.part.clone(),
        })
    }

    async fn fetch(
        &self,
        calendar: &str,
        remote_id: &str,
    ) -> Result<Option<crate::calendar_sync::RemoteItem>, crate::calendar_sync::ProviderError> {
        self.inner.fetch(calendar, remote_id).await
    }

    async fn create(
        &self,
        calendar: &str,
        uid: &str,
        payload: &str,
    ) -> Result<String, crate::calendar_sync::ProviderError> {
        self.inner.create(calendar, uid, payload).await
    }

    async fn update(
        &self,
        calendar: &str,
        remote_id: &str,
        version: &str,
        payload: &str,
    ) -> Result<(), crate::calendar_sync::ProviderError> {
        self.inner
            .update(calendar, remote_id, version, payload)
            .await
    }

    async fn delete(
        &self,
        calendar: &str,
        remote_id: &str,
        version: &str,
    ) -> Result<(), crate::calendar_sync::ProviderError> {
        self.inner.delete(calendar, remote_id, version).await
    }

    fn decode(
        &self,
        payload: &str,
        context: &crate::calendar_sync::DecodeContext,
    ) -> Vec<crate::calendar_sync::RemoteSeries> {
        self.inner.decode(payload, context)
    }

    fn encode(
        &self,
        request: &crate::calendar_sync::EncodeRequest<'_>,
    ) -> Result<String, crate::calendar_sync::ProviderError> {
        self.inner.encode(request)
    }
}

#[test]
pub(super) fn a_provider_whose_parts_never_end_is_stopped_and_nothing_is_concluded() {
    use crate::calendar_sync::{ChangeSet, SyncEngine, SyncProvider};
    let bench = with_events(6);
    bench.server.remove("work", "e03.ics");
    let inner = bench.provider();
    let calendar = bench.calendar("work");
    let Ok(ChangeSet::Full { changed, .. }) =
        super::block_on(inner.changes(&calendar.remote_id, None, &[]))
    else {
        panic!("a full answer was expected");
    };
    let stuck = Stuck {
        inner: &inner,
        part: changed.into_iter().take(2).collect(),
        asked: std::sync::atomic::AtomicUsize::new(0),
    };
    let engine = SyncEngine::new(&bench.planner, &stuck).with_clock(&bench.clock);
    let report = super::block_on(engine.sync_account(&bench.account.id, SyncMode::Apply)).unwrap();
    // The second answer brought nothing new: asking stops there.
    assert_eq!(stuck.asked.load(Ordering::SeqCst), 2);
    assert!(
        report.outcome != SyncOutcome::Completed
            || report.calendars.iter().any(|entry| entry.error.is_some()),
        "{report:?}"
    );
    assert_eq!(bench.events().len(), 6);
    assert!(bench.writes().is_empty());
    bench.clock.advance(Duration::hours(7));
    bench.sync();
    assert_eq!(bench.events().len(), 5);
}

#[test]
pub(super) fn a_pass_that_fails_for_a_calendar_leaves_when_it_last_worked_alone() {
    let bench = Bench::with(|server| {
        server.put("work", "a.ics", &on_day("a", "Alpha", 2));
    });
    bench.sync();
    let worked = bench.calendar("work").last_sync_at;
    assert!(worked.is_some());
    let mine = bench.create_in(
        "work",
        timed(
            "Mine",
            "2026-05-04T08:00:00Z",
            "2026-05-04T09:00:00Z",
            "Europe/Zurich",
        ),
    );
    bench.clock.advance(chrono::Duration::hours(1));
    bench.server.fail_next(
        Some("REPORT"),
        crate::calendar_sync::testing::Fault::Status(500, None),
    );
    bench.run(crate::calendar_sync::SyncMode::Apply);
    assert_eq!(bench.remote_titles("work"), ["Alpha"]);
    // Neither "never synced" (the next pass would only pull) nor "just synced" (the count of
    // refused passes behind `cannot_read_changes` starts after it).
    assert_eq!(bench.calendar("work").last_sync_at, worked);
    bench.clock.advance(chrono::Duration::hours(7));
    assert_eq!(
        actions(&bench.sync()),
        [(SyncAction::PushCreate, "Mine".to_string())]
    );
    assert_eq!(bench.remote_titles("work"), ["Alpha", "Mine"]);
    assert_ne!(bench.calendar("work").last_sync_at, worked);
    assert_eq!(bench.by_id(&mine.id).title, "Mine");
}
