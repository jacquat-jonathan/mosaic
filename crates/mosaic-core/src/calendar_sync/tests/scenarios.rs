//! What a pass does in the ordinary cases: pulling, pushing, repeating events, zones.

use super::fixtures::{self, on_day, values};
use super::{Bench, actions, assert_writes_conditional, timed, update_of};
use crate::calendar_sync::ReadOnlyReason;
use crate::planner::{CreateEvent, SyncAction, SyncLinkState};

#[test]
pub(super) fn connecting_imports_nothing_until_a_calendar_is_switched_on_and_a_dry_run_changes_nothing()
 {
    let bench = Bench::with(|server| {
        server.add_calendar("home", "Home");
        server.put("work", "a.ics", &on_day("a", "Alpha", 2));
        server.put("home", "b.ics", &on_day("b", "Beta", 3));
    });
    // `build` switched "work" on; "home" is listed but off.
    let home = bench.calendar("home");
    assert!(!home.enabled);
    let plan = bench.plan();
    assert!(plan.dry_run);
    assert_eq!(
        actions(&plan),
        [(SyncAction::PullCreate, "Alpha".to_string())]
    );
    assert!(bench.events().is_empty());
    assert!(bench.planner.sync_log(None, 10).unwrap().is_empty());
    let report = bench.sync();
    assert_eq!(
        actions(&report),
        [(SyncAction::PullCreate, "Alpha".to_string())]
    );
    assert_eq!(bench.titles(), ["Alpha"]);
    // A second pass has nothing to do and downloads no event again.
    bench.server.take_requests();
    assert!(actions(&bench.sync()).is_empty());
    assert!(
        !bench
            .server
            .requests()
            .iter()
            .any(|request| request.body.contains("calendar-multiget")),
    );
    assert!(bench.writes().is_empty());
    let info = bench
        .planner
        .sync_event_info(&bench.event("Alpha").id)
        .unwrap()
        .unwrap();
    assert_eq!(info.state, SyncLinkState::Synced);
    assert_eq!(info.read_only, None);
    assert!(!info.pending);
    assert_eq!(bench.calendar("work").events, 1);
}

#[test]
pub(super) fn remote_changes_and_deletions_arrive_with_the_next_pass() {
    let bench = Bench::new();
    bench.server.put("work", "a.ics", &on_day("a", "Alpha", 2));
    bench.server.put("work", "b.ics", &on_day("b", "Beta", 3));
    bench.sync();
    let alpha = bench.event("Alpha").id;
    bench
        .server
        .put("work", "a.ics", &on_day("a", "Alpha renamed", 5));
    bench.server.remove("work", "b.ics");
    bench.server.put("work", "c.ics", &on_day("c", "Gamma", 4));
    bench.server.take_requests();
    let report = bench.sync();
    let mut seen = actions(&report);
    seen.sort_by(|a, b| a.1.cmp(&b.1));
    assert_eq!(
        seen,
        [
            (SyncAction::PullUpdate, "Alpha renamed".to_string()),
            (SyncAction::PullDelete, "Beta".to_string()),
            (SyncAction::PullCreate, "Gamma".to_string()),
        ]
    );
    assert_eq!(bench.titles(), ["Alpha renamed", "Gamma"]);
    // The same event, not a new one; the deleted one is in Mosaic's Trash, not gone.
    let renamed = bench.by_id(&alpha);
    assert_eq!(renamed.title, "Alpha renamed");
    assert_eq!(renamed.start_value, "2026-04-05T10:00:00.000Z");
    assert!(bench.event("Beta").trashed_at.is_some());
    assert!(
        bench.writes().is_empty(),
        "a pull never writes to the server"
    );
}

#[test]
pub(super) fn an_event_made_in_a_synced_calendar_is_created_on_the_server_then_updated_then_deleted()
 {
    let bench = Bench::new();
    bench.sync();
    let event = bench.create_in(
        "work",
        timed(
            "Planning",
            "2026-05-04T08:00:00Z",
            "2026-05-04T09:00:00Z",
            "Europe/Zurich",
        ),
    );
    assert!(bench.planner.sync_has_outbound_work().unwrap());
    let info = bench.planner.sync_event_info(&event.id).unwrap().unwrap();
    assert_eq!(info.state, SyncLinkState::PendingCreate);
    assert!(info.pending);
    bench.server.take_requests();
    let report = bench.sync();
    assert_eq!(
        actions(&report),
        [(SyncAction::PushCreate, "Planning".to_string())]
    );
    let name = format!("mosaic-{}@local.ics", event.id);
    assert_eq!(bench.server.names("work"), std::slice::from_ref(&name));
    let stored = bench.server.get("work", &name).unwrap();
    assert_eq!(
        values(&stored, "UID"),
        [format!("mosaic-{}@local", event.id)]
    );
    assert!(stored.contains("DTSTART;TZID=Europe/Zurich:20260504T100000\r\n"));
    let creates = bench.writes();
    assert_eq!(creates.len(), 1);
    assert_eq!(creates[0].header("if-none-match"), Some("*"));
    assert!(!bench.planner.sync_has_outbound_work().unwrap());

    // An edit is sent as a conditional replacement of exactly the version last seen.
    let etag = bench.server.data(|data| data.etag("work", &name)).unwrap();
    bench.retitle(&event.id, "Planning (Q2)");
    bench.server.take_requests();
    assert_eq!(
        actions(&bench.sync()),
        [(SyncAction::PushUpdate, "Planning (Q2)".to_string())]
    );
    let updates = bench.writes();
    assert_eq!(updates.len(), 1);
    assert_eq!(updates[0].header("if-match"), Some(etag.as_str()));
    assert_eq!(bench.remote_titles("work"), ["Planning (Q2)"]);

    // Trash deletes it on the server; archive would not.
    let etag = bench.server.data(|data| data.etag("work", &name)).unwrap();
    bench.trash(&event.id);
    bench.server.take_requests();
    assert_eq!(
        actions(&bench.sync()),
        [(SyncAction::PushDelete, "Planning (Q2)".to_string())]
    );
    let deletes = bench.writes();
    assert_eq!(deletes.len(), 1);
    assert_eq!(deletes[0].method, "DELETE");
    assert_eq!(deletes[0].header("if-match"), Some(etag.as_str()));
    assert!(bench.server.names("work").is_empty());
    assert_writes_conditional(&bench.server.requests());

    // Restoring it from Trash creates it again.
    let trashed = bench.by_id(&event.id);
    bench
        .planner
        .restore_event(&event.id, trashed.revision)
        .unwrap();
    assert_eq!(
        actions(&bench.sync()),
        [(SyncAction::PushCreate, "Planning (Q2)".to_string())]
    );
    assert_eq!(bench.remote_titles("work"), ["Planning (Q2)"]);
    assert!(actions(&bench.sync()).is_empty());
}

#[test]
pub(super) fn archiving_an_event_hides_it_in_mosaic_only() {
    let bench = Bench::new();
    bench.server.put("work", "a.ics", &on_day("a", "Alpha", 2));
    bench.sync();
    let event = bench.event("Alpha");
    bench
        .planner
        .archive_event(&event.id, event.revision)
        .unwrap();
    bench.server.take_requests();
    bench.sync();
    assert!(bench.writes().is_empty());
    assert_eq!(bench.server.names("work"), ["a.ics"]);
}

#[test]
pub(super) fn events_that_were_in_mosaic_before_connecting_are_never_uploaded_unless_moved() {
    let server = std::sync::Arc::new(crate::calendar_sync::testing::FakeCalDav::start(
        super::USER,
        super::PASSWORD,
    ));
    server.add_calendar("work", "Work");
    let planner = crate::planner::PlannerService::new(None);
    let before = planner
        .create_event(timed(
            "Private note to self",
            "2026-05-04T08:00:00Z",
            "2026-05-04T09:00:00Z",
            "Europe/Zurich",
        ))
        .unwrap();
    let secrets = crate::calendar_sync::testing::MemorySecrets::default();
    let (account, _) =
        super::connect(&server, &planner, &secrets, &server.url(super::HOST)).unwrap();
    let bench = Bench::around(server, planner, secrets, account);
    bench.enable("work");
    bench.sync();
    // Edited after connecting, still local: it has no calendar on the server.
    bench.retitle(&before.id, "Private note");
    let after = bench
        .planner
        .create_event(timed(
            "Also local",
            "2026-05-05T08:00:00Z",
            "2026-05-05T09:00:00Z",
            "Europe/Zurich",
        ))
        .unwrap();
    bench.sync();
    bench.sync();
    assert!(bench.writes().is_empty());
    assert!(bench.server.names("work").is_empty());
    assert_eq!(bench.planner.sync_event_info(&after.id).unwrap(), None);
    assert!(!bench.planner.sync_has_outbound_work().unwrap());

    // Moving it into the calendar is the explicit act that uploads it.
    let info = bench
        .planner
        .sync_move_event_to_calendar(&before.id, &bench.calendar("work").id, None)
        .unwrap();
    assert_eq!(info.state, SyncLinkState::PendingCreate);
    assert_eq!(
        actions(&bench.sync()),
        [(SyncAction::PushCreate, "Private note".to_string())]
    );
    assert_eq!(bench.remote_titles("work"), ["Private note"]);
    // Moving it twice, or moving what is already there, is refused.
    assert!(
        bench
            .planner
            .sync_move_event_to_calendar(&before.id, &bench.calendar("work").id, None)
            .is_err()
    );
}

#[test]
pub(super) fn an_edit_made_with_a_move_into_a_calendar_is_saved_with_the_move_or_not_at_all() {
    let bench = Bench::new();
    bench.sync();
    let work = bench.calendar("work").id;
    let local = bench
        .planner
        .create_event(timed(
            "Draft",
            "2026-05-04T08:00:00Z",
            "2026-05-04T09:00:00Z",
            "Europe/Zurich",
        ))
        .unwrap();
    let renamed = |event: &crate::planner::PlannerEvent| {
        let mut edit = update_of(event);
        edit.title = "Final".into();
        edit
    };
    let stored = || {
        let event = bench.by_id(&local.id);
        let activity = bench.planner.activity("event", &local.id).unwrap().len();
        (event.title, event.revision, activity)
    };
    let untouched = stored();

    // The calendar takes no events: the move is refused, and the edit that came with it is
    // not saved either. The event is at the revision the person's editor holds.
    bench
        .planner
        .sync_set_calendar(&work, None, Some(true))
        .unwrap();
    let refused = bench
        .planner
        .sync_move_event_to_calendar(&local.id, &work, Some(renamed(&local)))
        .unwrap_err();
    assert!(refused.to_string().contains("events can't be added"));
    assert_eq!(stored(), untouched);
    assert_eq!(bench.planner.sync_event_info(&local.id).unwrap(), None);
    assert!(!bench.planner.sync_has_outbound_work().unwrap());
    // A calendar that doesn't exist: the same.
    assert!(
        bench
            .planner
            .sync_move_event_to_calendar(&local.id, "no-such-calendar", Some(renamed(&local)))
            .is_err()
    );
    assert_eq!(stored(), untouched);
    bench
        .planner
        .sync_set_calendar(&work, None, Some(false))
        .unwrap();

    // An event in Mosaic's Trash is refused, and the edit with it is not saved either.
    let binned = bench.planner.create_event(timed(
        "Binned",
        "2026-05-06T08:00:00Z",
        "2026-05-06T09:00:00Z",
        "Europe/Zurich",
    ));
    let binned = binned.unwrap();
    let binned = bench.trash(&binned.id);
    let mut edit = update_of(&binned);
    edit.title = "Binned, renamed".into();
    let refused = bench
        .planner
        .sync_move_event_to_calendar(&binned.id, &work, Some(edit))
        .unwrap_err();
    assert!(
        refused.to_string().contains("restore the event from Trash"),
        "{refused}"
    );
    assert_eq!(bench.by_id(&binned.id).title, "Binned");
    assert_eq!(bench.by_id(&binned.id).revision, binned.revision);
    assert_eq!(bench.planner.sync_event_info(&binned.id).unwrap(), None);

    // An edit made from a stale copy of the event is refused, and nothing is moved.
    let mut stale = renamed(&local);
    stale.expected_revision -= 1;
    let conflict = bench
        .planner
        .sync_move_event_to_calendar(&local.id, &work, Some(stale))
        .unwrap_err();
    assert_eq!(conflict.code(), "conflict");
    assert_eq!(stored(), untouched);
    assert_eq!(bench.planner.sync_event_info(&local.id).unwrap(), None);

    // Accepted: the event is edited and in the calendar, and the next pass sends the edit.
    let info = bench
        .planner
        .sync_move_event_to_calendar(&local.id, &work, Some(renamed(&local)))
        .unwrap();
    assert_eq!(info.state, SyncLinkState::PendingCreate);
    assert_eq!(
        (stored().0.as_str(), stored().1),
        ("Final", untouched.1 + 1)
    );
    assert_eq!(
        stored().2,
        untouched.2 + 2,
        "one edit and one move are recorded"
    );
    assert_eq!(
        actions(&bench.sync()),
        [(SyncAction::PushCreate, "Final".to_string())]
    );
    assert_eq!(bench.remote_titles("work"), ["Final"]);
}

#[test]
pub(super) fn a_repeating_event_with_skipped_and_edited_occurrences_goes_both_ways() {
    let bench = Bench::new();
    bench.server.put("work", "series.ics", &fixtures::series());
    bench.sync();
    let series = bench.event("Standup");
    assert_eq!(
        series.recurrence_rule.as_deref(),
        Some("FREQ=WEEKLY;COUNT=8")
    );
    assert!(bench.occurrences("2026-03-09", "2026-03-09").contains(&(
        "Standup (moved)".into(),
        "2026-03-09T13:00:00.000Z".into(),
        "2026-03-09T13:30:00.000Z".into(),
        false
    )));
    let starts: Vec<String> = bench
        .occurrences("2026-03-01", "2026-03-31")
        .into_iter()
        .map(|occurrence| occurrence.1)
        .collect();
    assert_eq!(
        starts,
        [
            "2026-03-02T08:00:00.000Z",
            "2026-03-09T13:00:00.000Z",
            // 16 March is skipped; from 29 March the same 09:00 is an hour earlier in UTC.
            "2026-03-23T08:00:00.000Z",
            "2026-03-30T07:00:00.000Z",
        ]
    );

    // Skip one occurrence and edit another in Mosaic: the item gains an EXDATE and a child, and
    // keeps its alarm and custom properties.
    let key_23 = bench.occurrence_key(&series.id, "2026-03-23T08:00:00.000Z");
    let key_30 = bench.occurrence_key(&series.id, "2026-03-30T07:00:00.000Z");
    let series = bench
        .planner
        .cancel_event_occurrence(&series.id, series.revision, &key_23)
        .unwrap();
    let mut edited = timed(
        "Standup with guests",
        "2026-03-30T08:00:00Z",
        "2026-03-30T08:30:00Z",
        "Europe/Zurich",
    );
    edited.location = "Room 4".into();
    bench
        .planner
        .replace_event_occurrence(&series.id, series.revision, &key_30, edited)
        .unwrap();
    assert_eq!(
        actions(&bench.sync()),
        [(SyncAction::PushUpdate, "Standup".to_string())]
    );
    let stored = bench.server.get("work", "series.ics").unwrap();
    assert!(stored.contains("EXDATE;TZID=Europe/Zurich:20260316T090000\r\n"));
    assert!(stored.contains("EXDATE;TZID=Europe/Zurich:20260323T090000\r\n"));
    assert!(stored.contains("RECURRENCE-ID;TZID=Europe/Zurich:20260330T090000\r\n"));
    assert!(stored.contains("DTSTART;TZID=Europe/Zurich:20260330T100000\r\n"));
    assert!(stored.contains("LOCATION:Room 4\r\n"));
    assert_eq!(stored.matches("BEGIN:VEVENT").count(), 3);
    assert_eq!(stored.matches("BEGIN:VALARM").count(), 2);
    assert_eq!(
        values(&stored, "X-CUSTOM-FLAG"),
        ["keep-me", "keep-me-too", "keep-me"]
    );
    assert!(
        actions(&bench.sync()).is_empty(),
        "what was sent is what came back"
    );

    // Someone moves the edited occurrence again on their phone.
    let changed = stored
        .replace(
            "DTSTART;TZID=Europe/Zurich:20260330T100000",
            "DTSTART;TZID=Europe/Zurich:20260330T160000",
        )
        .replace(
            "DTEND;TZID=Europe/Zurich:20260330T103000",
            "DTEND;TZID=Europe/Zurich:20260330T163000",
        );
    assert_ne!(changed, stored);
    bench.server.put("work", "series.ics", &changed);
    assert_eq!(
        actions(&bench.sync()),
        [(SyncAction::PullUpdate, "Standup".to_string())]
    );
    assert!(bench.occurrences("2026-03-30", "2026-03-30").contains(&(
        "Standup with guests".into(),
        "2026-03-30T14:00:00.000Z".into(),
        "2026-03-30T14:30:00.000Z".into(),
        false
    )));
}

#[test]
pub(super) fn this_and_following_becomes_an_update_of_the_series_and_a_new_item() {
    let bench = Bench::new();
    bench.server.put("work", "series.ics", &fixtures::series());
    bench.sync();
    let series = bench.event("Standup");
    let key = bench.occurrence_key(&series.id, "2026-04-06T07:00:00.000Z");
    let mut later = timed(
        "Standup (new time)",
        "2026-04-06T12:00:00Z",
        "2026-04-06T12:30:00Z",
        "Europe/Zurich",
    );
    later.recurrence_rule = Some("FREQ=WEEKLY;COUNT=3".into());
    let continued = bench
        .planner
        .replace_event_following(&series.id, series.revision, &key, later)
        .unwrap();
    assert_ne!(continued.id, series.id);
    bench.server.take_requests();
    let mut seen = actions(&bench.sync());
    seen.sort_by(|a, b| a.1.cmp(&b.1));
    assert_eq!(
        seen,
        [
            (SyncAction::PushUpdate, "Standup".to_string()),
            (SyncAction::PushCreate, "Standup (new time)".to_string()),
        ]
    );
    let writes = bench.writes();
    assert_eq!(writes.len(), 2);
    assert_writes_conditional(&writes);
    // The original keeps its identity, alarm and edited occurrences, and now ends.
    let original = bench.server.get("work", "series.ics").unwrap();
    assert_eq!(values(&original, "UID"), ["series-1", "series-1"]);
    let rule = values(&original, "RRULE").remove(0);
    assert!(rule.starts_with("FREQ=WEEKLY;UNTIL=20260330T"), "{rule}");
    assert!(original.contains("BEGIN:VALARM"));
    // The rest of the series is a new item with Mosaic's identity for it.
    let name = format!("mosaic-{}@local.ics", continued.id);
    let new = bench.server.get("work", &name).unwrap();
    assert_eq!(values(&new, "SUMMARY"), ["Standup (new time)"]);
    assert_eq!(values(&new, "RRULE"), ["FREQ=WEEKLY;COUNT=3"]);
    assert!(new.contains("DTSTART;TZID=Europe/Zurich:20260406T140000\r\n"));
    assert!(actions(&bench.sync()).is_empty());
}

#[test]
pub(super) fn this_and_following_takes_the_later_skipped_and_edited_occurrences_to_the_new_item() {
    let bench = Bench::new();
    bench.server.put("work", "series.ics", &fixtures::series());
    bench.sync();
    // A skipped and an edited occurrence after the cut, both already on the server.
    let series = bench.event("Standup");
    let key_06 = bench.occurrence_key(&series.id, "2026-04-06T07:00:00.000Z");
    let key_13 = bench.occurrence_key(&series.id, "2026-04-13T07:00:00.000Z");
    let series = bench
        .planner
        .cancel_event_occurrence(&series.id, series.revision, &key_06)
        .unwrap();
    let mut edited = timed(
        "Standup with guests",
        "2026-04-13T10:00:00Z",
        "2026-04-13T10:30:00Z",
        "Europe/Zurich",
    );
    edited.location = "Room 4".into();
    let override_event = bench
        .planner
        .replace_event_occurrence(&series.id, series.revision, &key_13, edited)
        .unwrap();
    assert_eq!(
        actions(&bench.sync()),
        [(SyncAction::PushUpdate, "Standup".to_string())]
    );
    let before = bench.server.get("work", "series.ics").unwrap();
    assert!(before.contains("RECURRENCE-ID;TZID=Europe/Zurich:20260413T090000\r\n"));

    // "This and following" from 23 March, an hour later.
    let series = bench.event("Standup");
    let key_23 = bench.occurrence_key(&series.id, "2026-03-23T08:00:00.000Z");
    let mut later = timed(
        "Standup (new time)",
        "2026-03-23T09:00:00Z",
        "2026-03-23T09:30:00Z",
        "Europe/Zurich",
    );
    later.recurrence_rule = series.recurrence_rule.clone();
    let continued = bench
        .planner
        .replace_event_following(&series.id, series.revision, &key_23, later)
        .unwrap();
    assert_ne!(continued.id, series.id);
    // The edited occurrence now belongs to the new series...
    let shown = bench
        .planner
        .calendar_range("2026-04-13", "2026-04-13")
        .unwrap()
        .events
        .into_iter()
        .find(|occurrence| occurrence.event_id == override_event.id)
        .expect("the edited occurrence is still shown");
    assert_eq!(shown.series_id, continued.id);
    // ...and both series wait to be sent: the one that ends and the new one, nothing else.
    let calendar = bench.calendar("work");
    let mut queued = bench
        .planner
        .store()
        .unwrap()
        .sync_queued_events(&calendar.id, "9999-12-31T00:00:00Z")
        .unwrap();
    queued.sort();
    let mut expected = vec![series.id.clone(), continued.id.clone()];
    expected.sort();
    assert_eq!(queued, expected);

    bench.server.take_requests();
    let mut seen = actions(&bench.sync());
    seen.sort_by(|a, b| a.1.cmp(&b.1));
    assert_eq!(
        seen,
        [
            (SyncAction::PushUpdate, "Standup".to_string()),
            (SyncAction::PushCreate, "Standup (new time)".to_string()),
        ]
    );
    // One write each: the original updated once, the new series created once.
    let writes = bench.writes();
    assert_eq!(writes.len(), 2, "{writes:?}");
    assert!(writes.iter().all(|write| write.method == "PUT"));
    assert_writes_conditional(&writes);
    // Two items on the server, no third one and no orphaned occurrence.
    let name = format!("mosaic-{}@local.ics", continued.id);
    let mut items: Vec<String> = bench
        .server
        .data(|data| data.events("work"))
        .into_iter()
        .map(|(name, _)| name)
        .collect();
    items.sort();
    let mut expected_items = vec!["series.ics".to_string(), name.clone()];
    expected_items.sort();
    assert_eq!(items, expected_items);
    // The original ends before 23 March and keeps only what is before it: the moved
    // 9 March and the skipped 16 March, not the occurrences that moved on.
    let original = bench.server.get("work", "series.ics").unwrap();
    assert!(values(&original, "RRULE")[0].starts_with("FREQ=WEEKLY;UNTIL=20260316"));
    assert_eq!(values(&original, "RECURRENCE-ID"), ["20260309T090000"]);
    assert!(!original.contains("20260406"), "{original}");
    assert!(!original.contains("Room 4"), "{original}");
    // The new item has the rest of the series with the skipped and the edited occurrence,
    // each at its place in the new series (an hour later), the edit with its own times.
    let new = bench.server.get("work", &name).unwrap();
    assert_eq!(
        values(&new, "UID"),
        vec![format!("mosaic-{}@local", continued.id); 2]
    );
    assert_eq!(
        values(&new, "SUMMARY"),
        ["Standup (new time)", "Standup with guests"]
    );
    assert!(
        new.contains("EXDATE;TZID=Europe/Zurich:20260406T100000\r\n"),
        "{new}"
    );
    assert!(
        new.contains("RECURRENCE-ID;TZID=Europe/Zurich:20260413T100000\r\n"),
        "{new}"
    );
    assert!(
        new.contains("DTSTART;TZID=Europe/Zurich:20260413T120000\r\n"),
        "{new}"
    );
    assert!(new.contains("LOCATION:Room 4\r\n"));
    // What was sent is what came back.
    assert!(actions(&bench.sync()).is_empty());
    assert!(!bench.planner.sync_has_outbound_work().unwrap());
}

#[test]
pub(super) fn all_day_zoned_and_clock_change_events_survive_the_trip_to_another_mosaic() {
    let bench = Bench::new();
    bench.sync();
    let mut holiday = timed("Holiday", "2026-07-01", "2026-07-04", "Europe/Zurich");
    holiday.all_day = true;
    let mut weekly = timed(
        "Weekly across the clock change",
        "2026-03-16T08:00:00Z",
        "2026-03-16T09:30:00Z",
        "Europe/Zurich",
    );
    weekly.recurrence_rule = Some("FREQ=WEEKLY;COUNT=4".into());
    let mut new_york = timed(
        "Call with New York",
        "2026-03-10T14:00:00Z",
        "2026-03-10T15:00:00Z",
        "America/New_York",
    );
    new_york.recurrence_rule = Some("FREQ=DAILY;COUNT=3".into());
    let mut birthdays = timed("Birthday", "2026-02-28", "2026-03-01", "Europe/Zurich");
    birthdays.all_day = true;
    birthdays.recurrence_rule = Some("FREQ=YEARLY;COUNT=3".into());
    let inputs: Vec<CreateEvent> = vec![holiday, weekly, new_york, birthdays];
    for input in &inputs {
        bench.create_in("work", input.clone());
    }
    bench.sync();
    assert!(
        actions(&bench.sync()).is_empty(),
        "nothing bounces back changed"
    );

    // A second Mosaic connected to the same account sees the same events at the same times.
    let other = Bench::build(bench.server.clone(), None, false);
    other.sync();
    let mine = bench.occurrences("2026-02-01", "2026-08-01");
    assert_eq!(mine, other.occurrences("2026-02-01", "2026-08-01"));
    assert_eq!(mine.len(), 1 + 4 + 3 + 1);
    // 09:00 Zurich before and after the last Sunday of March.
    assert!(mine.contains(&(
        "Weekly across the clock change".into(),
        "2026-03-23T08:00:00.000Z".into(),
        "2026-03-23T09:30:00.000Z".into(),
        false
    )));
    assert!(mine.contains(&(
        "Weekly across the clock change".into(),
        "2026-03-30T07:00:00.000Z".into(),
        "2026-03-30T08:30:00.000Z".into(),
        false
    )));
    for event in other.events() {
        let original = bench.event(&event.title);
        assert_eq!(event.timezone, original.timezone, "{}", event.title);
        assert_eq!(
            event.recurrence_rule, original.recurrence_rule,
            "{}",
            event.title
        );
        assert_eq!(event.start_value, original.start_value, "{}", event.title);
        assert_eq!(event.end_value, original.end_value, "{}", event.title);
    }
}

#[test]
pub(super) fn the_same_identity_in_two_calendars_is_two_events() {
    let bench = Bench::with(|server| {
        server.add_calendar("home", "Home");
        server.put(
            "work",
            "shared.ics",
            &on_day("shared-uid", "Offsite (work copy)", 2),
        );
        server.put(
            "home",
            "shared.ics",
            &on_day("shared-uid", "Offsite (home copy)", 2),
        );
    });
    bench.enable("home");
    bench.sync();
    assert_eq!(
        bench.titles(),
        ["Offsite (home copy)", "Offsite (work copy)"]
    );
    // Each is tied to its own item: editing one sends one change, to its own calendar.
    let work = bench.event("Offsite (work copy)");
    bench.retitle(&work.id, "Offsite (work copy) edited");
    bench.server.take_requests();
    bench.sync();
    let writes = bench.writes();
    assert_eq!(writes.len(), 1);
    assert!(writes[0].path.contains("/work/"));
    assert_eq!(bench.remote_titles("home"), ["Offsite (home copy)"]);
    assert_eq!(bench.remote_titles("work"), ["Offsite (work copy) edited"]);
    // Deleting one on the server leaves the other alone.
    bench.server.remove("home", "shared.ics");
    bench.sync();
    assert_eq!(bench.titles(), ["Offsite (work copy) edited"]);
}

#[test]
pub(super) fn two_events_in_one_item_are_both_shown_read_only_and_the_item_is_never_rewritten() {
    let first = on_day("first", "First", 2);
    let second = on_day("second", "Second", 3);
    let both = first.replace(
        "END:VCALENDAR\r\n",
        &second[second.find("BEGIN:VEVENT").unwrap()..],
    );
    let bench = Bench::new();
    bench.server.put("work", "odd.ics", &both);
    bench.sync();
    assert_eq!(bench.titles(), ["First", "Second"]);
    for title in ["First", "Second"] {
        let event = bench.event(title);
        let info = bench.planner.sync_event_info(&event.id).unwrap().unwrap();
        assert_eq!(
            info.read_only,
            Some(ReadOnlyReason::MultipleEventsInResource)
        );
        let refused = bench
            .planner
            .update_event(&event.id, super::update_of(&event));
        assert!(refused.unwrap_err().to_string().contains("read-only"));
    }
    // A change to one of them on the server reaches Mosaic; the other is untouched.
    bench.server.put(
        "work",
        "odd.ics",
        &both.replace("SUMMARY:Second", "SUMMARY:Second, later"),
    );
    bench.sync();
    assert_eq!(bench.titles(), ["First", "Second, later"]);
    // One of them disappears from the item: only that one goes to Trash.
    bench.server.put("work", "odd.ics", &first);
    bench.sync();
    assert_eq!(bench.titles(), ["First"]);
    assert!(bench.event("Second, later").trashed_at.is_some());
    assert!(bench.writes().is_empty());
    assert_eq!(bench.server.get("work", "odd.ics").unwrap(), first);
}

#[test]
pub(super) fn an_event_imported_from_a_file_before_is_flagged_when_the_account_brings_it_too() {
    let bench = Bench::new();
    let preview = bench
        .planner
        .preview_ical_import("file", &on_day("a", "Alpha", 2), "UTC")
        .unwrap();
    let keys: Vec<String> = preview
        .candidates
        .iter()
        .map(|candidate| candidate.key.clone())
        .collect();
    bench.planner.import_ical(&preview, &keys, false).unwrap();
    bench.server.put("work", "a.ics", &on_day("a", "Alpha", 2));
    let report = bench.sync();
    let change = &report.calendars[0].changes[0];
    assert_eq!(change.action, SyncAction::PullCreate);
    assert!(change.duplicate_of.is_some());
    assert_eq!(bench.titles(), ["Alpha", "Alpha"]);
    assert!(bench.writes().is_empty());
}

#[test]
pub(super) fn the_first_pass_of_a_calendar_only_brings_its_events_in() {
    let bench = Bench::with(|server| {
        server.add_calendar("home", "Home");
        server.put("work", "a.ics", &on_day("a", "Alpha", 2));
        server.put("home", "b.ics", &on_day("b", "Beta", 3));
    });
    // Put into the calendar before Mosaic ever looked at it.
    let input = |title: &str| {
        timed(
            title,
            "2026-05-04T08:00:00Z",
            "2026-05-04T09:00:00Z",
            "Europe/Zurich",
        )
    };
    bench.create_in("work", input("Mine"));
    bench.server.take_requests();
    assert_eq!(
        actions(&bench.plan()),
        [(SyncAction::PullCreate, "Alpha".to_string())]
    );
    assert_eq!(
        actions(&bench.sync()),
        [(SyncAction::PullCreate, "Alpha".to_string())]
    );
    assert!(bench.writes().is_empty());
    // It waits, and the next pass sends it.
    assert!(bench.planner.sync_has_outbound_work().unwrap());
    assert_eq!(
        actions(&bench.plan()),
        [(SyncAction::PushCreate, "Mine".to_string())]
    );
    assert_eq!(
        actions(&bench.sync()),
        [(SyncAction::PushCreate, "Mine".to_string())]
    );
    assert_eq!(bench.remote_titles("work"), ["Alpha", "Mine"]);

    // A calendar switched on later starts the same way, while the other one goes on as usual.
    bench.enable("home");
    bench.create_in("home", input("Mine at home"));
    bench.create_in("work", input("Mine at work"));
    bench.server.take_requests();
    let mut first = actions(&bench.sync());
    first.sort_by(|a, b| a.1.cmp(&b.1));
    assert_eq!(
        first,
        [
            (SyncAction::PullCreate, "Beta".to_string()),
            (SyncAction::PushCreate, "Mine at work".to_string())
        ]
    );
    assert_eq!(bench.remote_titles("home"), ["Beta"]);
    assert_eq!(
        actions(&bench.sync()),
        [(SyncAction::PushCreate, "Mine at home".to_string())]
    );
    assert_eq!(bench.remote_titles("home"), ["Beta", "Mine at home"]);
    assert_writes_conditional(&bench.writes());
    assert!(!bench.planner.sync_has_outbound_work().unwrap());
}

#[test]
pub(super) fn a_first_pass_that_failed_is_still_a_first_pass_the_next_time() {
    let bench = Bench::with(|server| {
        server.put("work", "a.ics", &on_day("a", "Alpha", 2));
    });
    bench.create_in(
        "work",
        timed(
            "Mine",
            "2026-05-04T08:00:00Z",
            "2026-05-04T09:00:00Z",
            "Europe/Zurich",
        ),
    );
    // The download of the calendar's events fails.
    bench.server.fail_next(
        Some("REPORT"),
        crate::calendar_sync::testing::Fault::Status(500, None),
    );
    bench.server.take_requests();
    bench.run(crate::calendar_sync::SyncMode::Apply);
    assert!(bench.events().iter().all(|event| event.title == "Mine"));
    bench.clock.advance(chrono::Duration::hours(7));
    assert_eq!(
        actions(&bench.sync()),
        [(SyncAction::PullCreate, "Alpha".to_string())]
    );
    assert!(bench.writes().is_empty());
    bench.sync();
    assert_eq!(bench.remote_titles("work"), ["Alpha", "Mine"]);
}

#[test]
pub(super) fn a_calendar_can_be_looked_at_before_it_is_switched_on() {
    let bench = Bench::with(|server| {
        server.add_calendar("home", "Home");
        server.put("work", "a.ics", &on_day("a", "Alpha", 2));
        server.put("home", "b.ics", &on_day("b", "Beta", 3));
        server.put("home", "c.ics", &on_day("c", "Gamma", 4));
    });
    let home = bench.calendar("home");
    assert!(!home.enabled);
    let provider = bench.provider();
    let engine =
        crate::calendar_sync::SyncEngine::new(&bench.planner, &provider).with_clock(&bench.clock);
    bench.server.take_requests();
    let preview =
        super::block_on(engine.preview(&bench.account.id, std::slice::from_ref(&home.id))).unwrap();
    assert!(preview.dry_run);
    let shown = |name: &str| -> Vec<String> {
        preview
            .calendars
            .iter()
            .filter(|calendar| calendar.name == name)
            .flat_map(|calendar| &calendar.changes)
            .map(|change| {
                assert_eq!(change.action, SyncAction::PullCreate);
                change.title.clone()
            })
            .collect()
    };
    assert_eq!(shown("Home"), ["Beta", "Gamma"]);
    assert_eq!(shown("Work"), ["Alpha"]);
    // Looking changed nothing: no event, no log entry, the calendar still off, nothing sent.
    assert!(bench.events().is_empty());
    assert!(bench.planner.sync_log(None, 10).unwrap().is_empty());
    let home = bench.calendar("home");
    assert!(!home.enabled);
    assert_eq!(home.last_sync_at, None);
    assert!(bench.writes().is_empty());
    // Without naming it, a dry run and a pass leave it alone.
    assert_eq!(
        actions(&bench.plan()),
        [(SyncAction::PullCreate, "Alpha".to_string())]
    );
    bench.sync();
    assert_eq!(bench.titles(), ["Alpha"]);
    // A calendar of another account, or one that doesn't exist, is simply not shown.
    let preview =
        super::block_on(engine.preview(&bench.account.id, &["no-such-calendar".to_string()]))
            .unwrap();
    assert_eq!(preview.calendars.len(), 1);
}

#[test]
pub(super) fn an_event_with_an_epic_a_colour_and_participants_leaves_the_queue_after_one_pass() {
    // What sync doesn't carry can never keep an event waiting: a created and an updated event
    // with all three are sent once and are done.
    let bench = Bench::new();
    bench.sync();
    let epic = bench
        .planner
        .create_epic(crate::planner::CreateEpic {
            title: "Launch".into(),
            description: String::new(),
            color: "#3366cc".into(),
        })
        .unwrap();
    let mut input = timed(
        "Kick-off",
        "2026-05-04T08:00:00Z",
        "2026-05-04T09:00:00Z",
        "Europe/Zurich",
    );
    input.epic_id = Some(epic.id.clone());
    input.color = Some("#cc3366".into());
    input.participants = vec!["Grace".into(), "Linus".into()];
    input.recurrence_rule = Some("FREQ=WEEKLY;COUNT=3".into());
    let event = bench.create_in("work", input);
    assert_eq!(
        actions(&bench.sync()),
        [(SyncAction::PushCreate, "Kick-off".to_string())]
    );
    let info = || bench.planner.sync_event_info(&event.id).unwrap().unwrap();
    assert!(!info().pending);
    assert!(!bench.planner.sync_has_outbound_work().unwrap());
    bench.edit(&event.id, |update| {
        update.title = "Kick-off, moved".into();
        update.start_value = "2026-05-04T10:00:00Z".into();
        update.end_value = "2026-05-04T11:00:00Z".into();
    });
    assert_eq!(
        actions(&bench.sync()),
        [(SyncAction::PushUpdate, "Kick-off, moved".to_string())]
    );
    assert!(!info().pending);
    assert!(!bench.planner.sync_has_outbound_work().unwrap());
    // They are still the event's in Mosaic, and a change to them alone sends nothing.
    let kept = bench.by_id(&event.id);
    assert_eq!(kept.epic_id.as_deref(), Some(epic.id.as_str()));
    assert_eq!(kept.color.as_deref(), Some("#cc3366"));
    assert_eq!(kept.participants, ["Grace", "Linus"]);
    bench.edit(&event.id, |update| update.color = Some("#11aa55".into()));
    bench.server.take_requests();
    assert!(actions(&bench.sync()).is_empty());
    assert!(bench.writes().is_empty());
    assert!(!info().pending);
}

/// The read-back keeps an event queued only when encoding what Mosaic holds over what the server
/// returned would change it (`ReconcileMode::more_to_send`). For an all-day or a zoned event the
/// payload Mosaic reads back differs from what it holds (an all-day date carries no zone), so this
/// pins that such events, created and then updated, still leave the queue after one pass each.
#[test]
pub(super) fn all_day_and_zoned_events_leave_the_queue_after_one_pass_when_created_and_updated() {
    let bench = Bench::new();
    bench.sync();
    let mut holiday = timed("Holiday", "2026-07-01", "2026-07-04", "Europe/Zurich");
    holiday.all_day = true;
    let mut birthday = timed("Birthday", "2026-02-28", "2026-03-01", "Europe/Zurich");
    birthday.all_day = true;
    birthday.recurrence_rule = Some("FREQ=YEARLY;COUNT=3".into());
    let call = timed(
        "Call with New York",
        "2026-03-10T14:00:00Z",
        "2026-03-10T15:00:00Z",
        "America/New_York",
    );
    let mut weekly = timed(
        "Weekly in Zurich",
        "2026-03-16T08:00:00Z",
        "2026-03-16T09:30:00Z",
        "Europe/Zurich",
    );
    weekly.recurrence_rule = Some("FREQ=WEEKLY;COUNT=4".into());
    let events: Vec<_> = [holiday, birthday, call, weekly]
        .into_iter()
        .map(|input| bench.create_in("work", input))
        .collect();
    let queued = |bench: &Bench| {
        events
            .iter()
            .filter(|event| {
                bench
                    .planner
                    .sync_event_info(&event.id)
                    .unwrap()
                    .unwrap()
                    .pending
            })
            .map(|event| event.title.clone())
            .collect::<Vec<_>>()
    };
    let mut created = actions(&bench.sync());
    created.sort_by(|a, b| a.1.cmp(&b.1));
    assert_eq!(
        created,
        [
            "Birthday",
            "Call with New York",
            "Holiday",
            "Weekly in Zurich"
        ]
        .map(|title| (SyncAction::PushCreate, title.to_string()))
    );
    assert_eq!(queued(&bench), Vec::<String>::new());
    assert!(!bench.planner.sync_has_outbound_work().unwrap());

    // Each changed, the all-day ones on other days, the zoned ones at other times.
    bench.edit(&events[0].id, |update| {
        update.title = "Holiday, longer".into();
        update.end_value = "2026-07-06".into();
    });
    bench.edit(&events[1].id, |update| {
        update.title = "Birthday, moved".into();
        update.start_value = "2026-03-01".into();
        update.end_value = "2026-03-02".into();
    });
    bench.edit(&events[2].id, |update| {
        update.title = "Call with New York, later".into();
        update.start_value = "2026-03-10T16:00:00Z".into();
        update.end_value = "2026-03-10T17:00:00Z".into();
    });
    bench.edit(&events[3].id, |update| {
        update.title = "Weekly in Zurich, earlier".into();
        update.start_value = "2026-03-16T07:00:00Z".into();
        update.end_value = "2026-03-16T08:30:00Z".into();
    });
    let mut updated = actions(&bench.sync());
    updated.sort_by(|a, b| a.1.cmp(&b.1));
    assert_eq!(
        updated,
        [
            "Birthday, moved",
            "Call with New York, later",
            "Holiday, longer",
            "Weekly in Zurich, earlier"
        ]
        .map(|title| (SyncAction::PushUpdate, title.to_string()))
    );
    assert_eq!(queued(&bench), Vec::<String>::new());
    assert!(!bench.planner.sync_has_outbound_work().unwrap());
    // And nothing is sent again.
    bench.server.take_requests();
    assert!(actions(&bench.sync()).is_empty());
    assert!(bench.writes().is_empty());
}
