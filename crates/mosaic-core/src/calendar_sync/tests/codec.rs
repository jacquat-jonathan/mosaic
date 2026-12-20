//! Reading iCalendar items and rewriting them without losing what Mosaic doesn't understand.

use super::fixtures::{self, lines, untouched, values};
use crate::calendar_sync::ics::{decode, encode, planner_event};
use crate::calendar_sync::{
    DecodeContext, EncodeRequest, EventState, ReadOnlyReason, RemoteSeries, SeriesState,
};
use crate::planner::sync_occurrence_key;
use chrono::{TimeZone, Utc};

fn context() -> DecodeContext {
    DecodeContext {
        default_timezone: "Europe/Zurich".into(),
        own_addresses: vec!["user@example.test".into()],
    }
}

/// What the planner would hold after storing `series`: occurrences by the series' own keys.
fn state_of(series: &RemoteSeries) -> SeriesState {
    let content = series.content.as_ref().expect("something to show");
    let event = |event: &crate::planner::CreateEvent| EventState {
        title: event.title.clone(),
        description: event.description.clone(),
        location: event.location.clone(),
        meeting_url: event.meeting_url.clone(),
        all_day: event.all_day,
        start: event.start_value.clone(),
        end: event.end_value.clone(),
        timezone: event.timezone.clone(),
        rule: event.recurrence_rule.clone(),
    };
    let master = event(&content.master);
    let stored = planner_event(&master);
    SeriesState {
        deleted: false,
        cancelled: content
            .excluded
            .iter()
            .map(|value| sync_occurrence_key(&stored, value))
            .collect(),
        overrides: content
            .overrides
            .iter()
            .filter(|item| !item.cancelled)
            .map(|item| {
                let mut edited = event(&item.event);
                edited.rule = None;
                (sync_occurrence_key(&stored, &item.recurrence_key), edited)
            })
            .collect(),
        master,
    }
}

fn one(payload: &str) -> RemoteSeries {
    let mut decoded = decode(payload, &context());
    assert_eq!(decoded.len(), 1, "{decoded:#?}");
    decoded.remove(0)
}

fn patch(payload: &str, change: impl FnOnce(&mut SeriesState)) -> String {
    let series = one(payload);
    let base = state_of(&series);
    let mut current = base.clone();
    change(&mut current);
    encode(
        &EncodeRequest {
            uid: &series.uid,
            base_payload: Some(payload),
            base: Some(&base),
            current: &current,
            now: Utc.with_ymd_and_hms(2026, 3, 5, 12, 0, 0).unwrap(),
        },
        "Europe/Zurich",
    )
    .unwrap()
}

const STAMPS: [&str; 3] = ["SEQUENCE", "LAST-MODIFIED", "DTSTAMP"];

#[test]
fn an_item_written_back_unchanged_is_the_same_bytes() {
    for payload in [
        fixtures::icloud(),
        fixtures::google(),
        fixtures::outlook(),
        fixtures::series(),
    ] {
        assert_eq!(patch(&payload, |_| {}), payload);
    }
}

#[test]
fn an_apple_event_keeps_its_alarms_zone_and_apple_properties_when_retitled() {
    let original = fixtures::icloud();
    let series = one(&original);
    assert_eq!(series.read_only, None);
    let patched = patch(&original, |state| {
        state.master.title = "Dentist (moved)".into()
    });
    assert_eq!(values(&patched, "SUMMARY"), ["Dentist (moved)"]);
    let touched = [&STAMPS[..], &["SUMMARY"]].concat();
    assert_eq!(
        untouched(&patched, &touched),
        untouched(&original, &touched)
    );
    // Both alarms, the time zone definition and the folded Apple location are there byte for byte.
    for kept in [
        "X-APPLE-STRUCTURED-LOCATION;VALUE=URI;X-APPLE-RADIUS=70;X-TITLE=\"Bahnhofstr\r\n asse 1, 8001 Zürich\":geo:47.376900,8.541700\r\n",
        "BEGIN:VALARM\r\nACTION:AUDIO\r\nTRIGGER;VALUE=DATE-TIME:20260312T080000Z\r\nATTACH;VALUE=URI:Chord\r\nUID:5E7A0B12-ALARM\r\nEND:VALARM\r\n",
        "BEGIN:VTIMEZONE\r\nTZID:Europe/Zurich\r\nBEGIN:DAYLIGHT\r\n",
        "X-APPLE-TRAVEL-ADVISORY-BEHAVIOR:AUTOMATIC\r\n",
        "DTSTART;TZID=Europe/Zurich:20260312T100000\r\n",
    ] {
        assert!(patched.contains(kept), "lost {kept:?}");
    }
    // A title is not a new revision for other calendars; the modification time moves.
    assert_eq!(values(&patched, "SEQUENCE"), ["0"]);
    assert_eq!(values(&patched, "LAST-MODIFIED"), ["20260305T120000Z"]);
    assert_eq!(values(&patched, "CREATED"), ["20260110T081500Z"]);
    // Reading it back gives exactly what was asked for.
    let mut expected = state_of(&series);
    expected.master.title = "Dentist (moved)".into();
    assert_eq!(state_of(&one(&patched)), expected);
}

#[test]
fn moving_an_apple_event_rewrites_only_its_times_in_the_same_zone_form() {
    let original = fixtures::icloud();
    let patched = patch(&original, |state| {
        state.master.start = "2026-03-13T13:00:00Z".into();
        state.master.end = "2026-03-13T14:00:00Z".into();
    });
    assert!(patched.contains("DTSTART;TZID=Europe/Zurich:20260313T140000\r\n"));
    assert!(patched.contains("DTEND;TZID=Europe/Zurich:20260313T150000\r\n"));
    assert_eq!(values(&patched, "SEQUENCE"), ["1"]);
    let touched = [&STAMPS[..], &["DTSTART", "DTEND"]].concat();
    assert_eq!(
        untouched(&patched, &touched),
        untouched(&original, &touched)
    );
}

#[test]
fn changing_the_place_drops_apples_stale_copy_of_it_and_nothing_else() {
    let original = fixtures::icloud();
    let patched = patch(&original, |state| {
        state.master.location = "Paradeplatz; Zürich".into()
    });
    assert!(patched.contains("LOCATION:Paradeplatz\\; Zürich\r\n"));
    assert!(!patched.contains("X-APPLE-STRUCTURED-LOCATION"));
    let touched = [&STAMPS[..], &["LOCATION", "X-APPLE-STRUCTURED-LOCATION"]].concat();
    assert_eq!(
        untouched(&patched, &touched),
        untouched(&original, &touched)
    );
}

#[test]
fn a_google_meeting_is_read_only_and_its_attendees_survive_a_rewrite_untouched() {
    let original = fixtures::google();
    let series = one(&original);
    assert_eq!(
        series.read_only,
        Some(ReadOnlyReason::OrganizerIsSomeoneElse)
    );
    assert_eq!(series.title, "Quarterly review");
    // Mosaic never rewrites a read-only event; if the codec is asked to anyway, the people and
    // the conference are still exactly as they were.
    let patched = patch(&original, |state| state.master.title = "Review".into());
    let touched = [&STAMPS[..], &["SUMMARY"]].concat();
    assert_eq!(
        untouched(&patched, &touched),
        untouched(&original, &touched)
    );
    for kept in [
        "ATTENDEE;CUTYPE=INDIVIDUAL;ROLE=REQ-PARTICIPANT;PARTSTAT=NEEDS-ACTION;RSVP=\r\n TRUE;CN=user@example.test;X-NUM-GUESTS=0:mailto:user@example.test\r\n",
        "ORGANIZER;CN=Dana Example:mailto:dana@example.org\r\n",
        "X-GOOGLE-CONFERENCE:https://meet.google.com/abc-defg-hij\r\n",
        "DESCRIPTION:Agenda:\\n- budget\\n- hiring\\n\\nJoin: https://meet.google.com/abc\r\n -defg-hij\r\n",
    ] {
        assert!(patched.contains(kept), "lost {kept:?}");
    }
}

#[test]
fn an_outlook_invitation_is_read_only_and_keeps_microsofts_zone_and_properties() {
    let original = fixtures::outlook();
    let series = one(&original);
    assert_eq!(
        series.read_only,
        Some(ReadOnlyReason::OrganizerIsSomeoneElse)
    );
    let content = series.content.as_ref().unwrap();
    assert_eq!(content.master.title, "Project kickoff");
    // 09:00 in "W. Europe Standard Time" on 24 March is 08:00 UTC (winter time).
    assert_eq!(content.master.start_value, "2026-03-24T08:00:00.000Z");
    let patched = patch(&original, |state| {
        state.master.start = "2026-03-24T09:00:00Z".into();
        state.master.end = "2026-03-24T10:00:00Z".into();
    });
    // The time stays in the item's own zone name, which its VTIMEZONE defines.
    assert!(patched.contains("DTSTART;TZID=W. Europe Standard Time:20260324T100000\r\n"));
    let touched = [&STAMPS[..], &["DTSTART", "DTEND"]].concat();
    assert_eq!(
        untouched(&patched, &touched),
        untouched(&original, &touched)
    );
    for kept in [
        "BEGIN:VTIMEZONE\r\nTZID:W. Europe Standard Time\r\nBEGIN:STANDARD\r\nDTSTART:16010101T030000\r\n",
        "X-MICROSOFT-CDO-BUSYSTATUS:TENTATIVE\r\n",
        "X-MICROSOFT-SKYPETEAMSMEETINGURL:https://teams.microsoft.com/l/meetup-join/\r\n 19%3ameeting_abc%40thread.v2/0?context=%7b%22Tid%22%3a%22x%22%7d\r\n",
        "METHOD:REQUEST\r\n",
        "UID:040000008200E00074C5B7101A82E00800000000B0C1D2E3F4A5DB01000000000000000\r\n 0100000001234567890ABCDEF1234567890ABCDEF\r\n",
    ] {
        assert!(patched.contains(kept), "lost {kept:?}");
    }
    // A new description would leave Outlook's HTML copy saying the old thing: it goes.
    let described = patch(&original, |state| {
        state.master.description = "New text".into()
    });
    assert!(!described.contains("X-ALT-DESC"));
    assert!(described.contains("DESCRIPTION:New text\r\n"));
}

fn organized(extra: &str) -> String {
    fixtures::simple("u1", "Lunch", "20260401T100000Z", "20260401T110000Z")
        .replace("SEQUENCE:0\r\n", &format!("SEQUENCE:0\r\n{extra}"))
}

#[test]
fn who_organizes_and_who_attends_decides_whether_an_event_can_be_edited() {
    let reason = |extra: &str| one(&organized(extra)).read_only;
    assert_eq!(reason(""), None);
    // The account's own event without anyone invited is an ordinary event.
    assert_eq!(reason("ORGANIZER:mailto:User@Example.Test\r\n"), None);
    assert_eq!(reason("ORGANIZER;CN=Me:MAILTO:user@example.test\r\n"), None);
    assert_eq!(
        reason("ORGANIZER:mailto:user@example.test\r\nATTENDEE:mailto:guest@example.org\r\n"),
        Some(ReadOnlyReason::OrganizedWithAttendees)
    );
    assert_eq!(
        reason("ORGANIZER:mailto:boss@example.org\r\n"),
        Some(ReadOnlyReason::OrganizerIsSomeoneElse)
    );
    assert_eq!(
        reason("ATTENDEE:mailto:guest@example.org\r\n"),
        Some(ReadOnlyReason::HasAttendees)
    );
    // Without the account's addresses every organizer is someone else.
    let anonymous = DecodeContext {
        default_timezone: "UTC".into(),
        own_addresses: Vec::new(),
    };
    assert_eq!(
        decode(
            &organized("ORGANIZER:mailto:user@example.test\r\n"),
            &anonymous
        )[0]
        .read_only,
        Some(ReadOnlyReason::OrganizerIsSomeoneElse)
    );
}

#[test]
fn what_mosaic_cannot_represent_is_shown_read_only_never_rewritten() {
    let with = |extra: &str| {
        decode(
            &organized(&format!("RRULE:FREQ=WEEKLY;COUNT=4\r\n{extra}")),
            &context(),
        )[0]
        .read_only
    };
    assert_eq!(with(""), None);
    assert_eq!(
        with("EXRULE:FREQ=MONTHLY\r\n"),
        Some(ReadOnlyReason::UnsupportedExclusionRule)
    );
    assert_eq!(
        with("RRULE:FREQ=MONTHLY;COUNT=2\r\n"),
        Some(ReadOnlyReason::UnsupportedRecurrence)
    );
    // Extra dates: the series is shown, each extra date as its own event, all read-only.
    let extra = decode(
        &organized("RRULE:FREQ=WEEKLY;COUNT=4\r\nRDATE:20260403T100000Z\r\n"),
        &context(),
    );
    assert_eq!(extra.len(), 2, "{extra:#?}");
    assert!(
        extra
            .iter()
            .all(|series| series.read_only == Some(ReadOnlyReason::UnsupportedRecurrenceDates))
    );
    let future = organized("RRULE:FREQ=WEEKLY;COUNT=4\r\n").replace(
        "END:VEVENT\r\n",
        "END:VEVENT\r\nBEGIN:VEVENT\r\nUID:u1\r\nDTSTAMP:20260101T080000Z\r\nRECURRENCE-ID;RANGE=THISANDFUTURE:20260408T100000Z\r\nDTSTART:20260408T120000Z\r\nDTEND:20260408T130000Z\r\nSUMMARY:Later lunch\r\nEND:VEVENT\r\n",
    );
    assert_eq!(
        decode(&future, &context())
            .iter()
            .find(|series| series.key == "u1")
            .unwrap()
            .read_only,
        Some(ReadOnlyReason::ThisAndFutureOverride)
    );
    // A rule Mosaic can't read is not turned into a single event that could be edited and
    // written back without it.
    let unreadable = one(&organized("RRULE:FREQ=WEEKLY;BYDAY=XX\r\n"));
    assert_eq!(
        unreadable.read_only,
        Some(ReadOnlyReason::UnsupportedRecurrence)
    );
    assert!(unreadable.content.unwrap().master.recurrence_rule.is_none());
    // Rules below a day are ones Mosaic models: kept as they are, and editable.
    let sub_daily = one(&organized("RRULE:FREQ=MINUTELY;INTERVAL=90;COUNT=4\r\n"));
    assert_eq!(sub_daily.read_only, None);
    assert_eq!(
        sub_daily.content.unwrap().master.recurrence_rule.as_deref(),
        Some("FREQ=MINUTELY;INTERVAL=90;COUNT=4")
    );
}

#[test]
fn two_events_in_one_item_are_both_shown_and_neither_can_be_rewritten() {
    let first = fixtures::on_day("first", "First", 2);
    let second = fixtures::on_day("second", "Second", 3);
    let both = first.replace(
        "END:VCALENDAR\r\n",
        &second[second.find("BEGIN:VEVENT").unwrap()..],
    );
    let decoded = decode(&both, &context());
    assert_eq!(
        decoded
            .iter()
            .map(|series| (series.key.as_str(), series.read_only))
            .collect::<Vec<_>>(),
        [
            ("first", Some(ReadOnlyReason::MultipleEventsInResource)),
            ("second", Some(ReadOnlyReason::MultipleEventsInResource)),
        ]
    );
}

#[test]
fn a_cancelled_or_unreadable_item_shows_nothing_and_never_fails() {
    let cancelled = one(&organized("STATUS:CANCELLED\r\n"));
    assert_eq!(cancelled.read_only, Some(ReadOnlyReason::Cancelled));
    assert!(cancelled.content.is_none());
    for garbage in [
        "",
        "not a calendar",
        "BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\n",
        "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VTODO\r\nUID:t\r\nEND:VTODO\r\nEND:VCALENDAR\r\n",
    ] {
        let decoded = decode(garbage, &context());
        assert_eq!(decoded.len(), 1, "{garbage:?}");
        assert!(decoded[0].content.is_none(), "{garbage:?}");
        assert_eq!(decoded[0].read_only, Some(ReadOnlyReason::Unreadable));
    }
}

#[test]
fn a_series_keeps_its_alarm_and_custom_properties_through_occurrence_edits() {
    let original = fixtures::series();
    let series = one(&original);
    assert_eq!(series.read_only, None);
    let base = state_of(&series);
    assert_eq!(base.cancelled.len(), 1);
    assert_eq!(base.overrides.len(), 1);
    let moved_key = base.overrides.keys().next().unwrap().clone();

    // Skip one more occurrence: only EXDATE changes, in the form the series' start is written.
    let patched = patch(&original, |state| {
        let key = sync_occurrence_key(&planner_event(&state.master), "2026-03-23T08:00:00.000Z");
        state.cancelled.insert(key);
    });
    assert_eq!(
        lines(&patched)
            .iter()
            .filter(|line| line.starts_with("EXDATE"))
            .collect::<Vec<_>>(),
        [
            "EXDATE;TZID=Europe/Zurich:20260316T090000",
            "EXDATE;TZID=Europe/Zurich:20260323T090000"
        ]
    );
    let touched = [&STAMPS[..], &["EXDATE"]].concat();
    assert_eq!(
        untouched(&patched, &touched),
        untouched(&original, &touched)
    );

    // Edit another occurrence: a new child that inherits the series' alarm and custom property.
    let patched = patch(&original, |state| {
        let mut edited = state.master.clone();
        edited.rule = None;
        edited.title = "Standup with guests".into();
        edited.start = "2026-03-30T07:00:00.000Z".into();
        edited.end = "2026-03-30T07:30:00.000Z".into();
        let key = sync_occurrence_key(&planner_event(&state.master), "2026-03-30T07:00:00.000Z");
        state.overrides.insert(key, edited);
    });
    let new_key = sync_occurrence_key(&planner_event(&base.master), "2026-03-30T07:00:00.000Z");
    let reread = state_of(&one(&patched));
    assert_eq!(reread.overrides.len(), 2);
    assert_eq!(reread.overrides[&new_key].title, "Standup with guests");
    assert!(patched.contains("RECURRENCE-ID;TZID=Europe/Zurich:20260330T090000\r\n"));
    assert_eq!(patched.matches("BEGIN:VALARM").count(), 2);
    assert_eq!(
        values(&patched, "X-CUSTOM-FLAG"),
        ["keep-me", "keep-me-too", "keep-me"]
    );
    assert_eq!(patched.matches("RRULE:").count(), 1);

    // Retitle the moved occurrence: only that child's SUMMARY changes.
    let patched = patch(&original, |state| {
        state.overrides.get_mut(&moved_key).unwrap().title = "Standup (moved again)".into();
    });
    assert_eq!(
        values(&patched, "SUMMARY"),
        ["Standup", "Standup (moved again)"]
    );
    let touched = [&STAMPS[..], &["SUMMARY"]].concat();
    assert_eq!(
        untouched(&patched, &touched),
        untouched(&original, &touched)
    );

    // Put the moved occurrence back: its child goes, everything else stays.
    let patched = patch(&original, |state| {
        state.overrides.clear();
    });
    assert_eq!(patched.matches("BEGIN:VEVENT").count(), 1);
    assert_eq!(values(&patched, "X-CUSTOM-FLAG"), ["keep-me"]);
    assert_eq!(state_of(&one(&patched)).overrides.len(), 0);
}

#[test]
fn a_new_event_is_written_whole_and_reads_back_the_same() {
    let now = Utc.with_ymd_and_hms(2026, 3, 5, 12, 0, 0).unwrap();
    let state = |master: EventState| SeriesState {
        master,
        ..SeriesState::default()
    };
    let cases = [
        EventState {
            title: "Trip; with, punctuation\\ and\nnewline".into(),
            description: "Line one\nLine two".into(),
            location: "Zürich HB".into(),
            meeting_url: Some("https://meet.example.org/room".into()),
            all_day: false,
            start: "2026-06-01T07:30:00.000Z".into(),
            end: "2026-06-01T08:30:00.000Z".into(),
            timezone: "Europe/Zurich".into(),
            rule: None,
        },
        EventState {
            title: "Holiday".into(),
            all_day: true,
            start: "2026-07-01".into(),
            end: "2026-07-04".into(),
            timezone: "Europe/Zurich".into(),
            ..EventState::default()
        },
        EventState {
            title: "Daily call on UTC's clock".into(),
            start: "2026-06-01T15:00:00.000Z".into(),
            end: "2026-06-01T15:30:00.000Z".into(),
            timezone: "UTC".into(),
            rule: Some("FREQ=DAILY;COUNT=3".into()),
            ..EventState::default()
        },
        EventState {
            title: "Weekly across the clock change".into(),
            start: "2026-03-23T08:00:00.000Z".into(),
            end: "2026-03-23T09:00:00.000Z".into(),
            timezone: "Europe/Zurich".into(),
            rule: Some("FREQ=WEEKLY;COUNT=4".into()),
            ..EventState::default()
        },
    ];
    for master in cases {
        let current = state(master);
        let payload = encode(
            &EncodeRequest {
                uid: "mosaic-1@local",
                base_payload: None,
                base: None,
                current: &current,
                now,
            },
            "Europe/Zurich",
        )
        .unwrap();
        assert!(
            payload.starts_with("BEGIN:VCALENDAR\r\nVERSION:2.0\r\n"),
            "{payload}"
        );
        assert!(!payload.contains("ATTENDEE") && !payload.contains("ORGANIZER"));
        let series = one(&payload);
        assert_eq!(series.uid, "mosaic-1@local");
        assert_eq!(series.read_only, None);
        assert_eq!(state_of(&series), current, "{payload}");
    }
}

#[test]
fn a_utc_event_that_starts_repeating_on_a_zones_clock_says_which_zone() {
    // Created in UTC form by another client, then made weekly in Mosaic in Zurich time: written
    // as UTC it would shift by an hour when summer time starts.
    let original = fixtures::simple("u2", "Review", "20260323T080000Z", "20260323T090000Z");
    let series = one(&original);
    let mut base = state_of(&series);
    base.master.timezone = "Europe/Zurich".into();
    let mut current = base.clone();
    current.master.rule = Some("FREQ=WEEKLY;COUNT=3".into());
    let patched = encode(
        &EncodeRequest {
            uid: "u2",
            base_payload: Some(&original),
            base: Some(&base),
            current: &current,
            now: Utc.with_ymd_and_hms(2026, 3, 5, 12, 0, 0).unwrap(),
        },
        "Europe/Zurich",
    )
    .unwrap();
    assert!(
        patched.contains("DTSTART;TZID=Europe/Zurich:20260323T090000\r\n"),
        "{patched}"
    );
    assert!(patched.contains("RRULE:FREQ=WEEKLY;COUNT=3\r\n"));
    let reread = state_of(&one(&patched));
    assert_eq!(reread.master.start, "2026-03-23T08:00:00.000Z");
    assert_eq!(reread.master.rule.as_deref(), Some("FREQ=WEEKLY;COUNT=3"));
}

#[test]
fn text_is_escaped_and_long_lines_are_folded_at_75_bytes() {
    let original = fixtures::simple("u3", "Short", "20260401T100000Z", "20260401T110000Z");
    let long = "Ünïcödé ".repeat(30);
    let patched = patch(&original, |state| {
        state.master.title = long.trim().to_string();
        state.master.description = "a,b;c\\d\ne".into();
    });
    assert!(patched.contains("DESCRIPTION:a\\,b\\;c\\\\d\\ne\r\n"));
    for line in patched.split("\r\n") {
        assert!(line.len() <= 75, "{} bytes: {line}", line.len());
    }
    assert_eq!(state_of(&one(&patched)).master.title, long.trim());
}

#[test]
fn a_time_written_in_utc_is_shown_in_the_accounts_zone_unless_it_repeats() {
    // One instant is the same in every zone: it is shown in the account's.
    let once = one(&fixtures::simple(
        "u4",
        "Call",
        "20260601T150000Z",
        "20260601T153000Z",
    ));
    assert_eq!(
        once.content.as_ref().unwrap().master.timezone,
        "Europe/Zurich"
    );
    assert_eq!(
        once.content.unwrap().master.start_value,
        "2026-06-01T15:00:00.000Z"
    );
    // A series written in UTC repeats on UTC's clock: read in Zurich it would move by an hour
    // when summer time ends.
    let weekly = one(&organized("RRULE:FREQ=WEEKLY;COUNT=40\r\n"));
    let master = weekly.content.unwrap().master;
    assert_eq!(master.timezone, "UTC");
    assert_eq!(weekly.read_only, None);
    // A non-repeating UTC event of Mosaic's own is written in UTC and comes back in the
    // account's zone, the same instant.
    let current = SeriesState {
        master: EventState {
            title: "Call".into(),
            start: "2026-06-01T15:00:00.000Z".into(),
            end: "2026-06-01T15:30:00.000Z".into(),
            timezone: "UTC".into(),
            ..EventState::default()
        },
        ..SeriesState::default()
    };
    let payload = encode(
        &EncodeRequest {
            uid: "u5",
            base_payload: None,
            base: None,
            current: &current,
            now: Utc.with_ymd_and_hms(2026, 3, 5, 12, 0, 0).unwrap(),
        },
        "Europe/Zurich",
    )
    .unwrap();
    assert!(payload.contains("DTSTART:20260601T150000Z\r\n"));
    let mut expected = current.clone();
    expected.master.timezone = "Europe/Zurich".into();
    assert_eq!(state_of(&one(&payload)), expected);
}
