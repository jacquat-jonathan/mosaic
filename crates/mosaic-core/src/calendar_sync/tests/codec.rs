//! Reading iCalendar items and rewriting them without losing what Mosaic doesn't understand.

use super::fixtures::{self, lines, untouched, values};
use crate::calendar_sync::ics::{decode, encode, planner_event};
use crate::calendar_sync::vtimezone::written::Written;
use crate::calendar_sync::{
    DecodeContext, EncodeRequest, EventState, ReadOnlyReason, RemoteSeries, SeriesState,
};
use crate::planner::sync_occurrence_key;
use chrono::{NaiveDate, TimeZone, Utc};
use chrono_tz::Tz;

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
    // The language Outlook named for the text is still named.
    assert!(described.contains("DESCRIPTION;LANGUAGE=en-US:New text\r\n"));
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

/// A new event as Mosaic would send it.
fn created(change: impl FnOnce(&mut SeriesState)) -> String {
    let mut current = SeriesState {
        master: EventState {
            title: "Planning".into(),
            start: "2026-04-06T07:00:00.000Z".into(),
            end: "2026-04-06T08:00:00.000Z".into(),
            timezone: "Europe/Zurich".into(),
            ..EventState::default()
        },
        ..SeriesState::default()
    };
    change(&mut current);
    encode(
        &EncodeRequest {
            uid: "mosaic-new@local",
            base_payload: None,
            base: None,
            current: &current,
            now: Utc.with_ymd_and_hms(2026, 3, 5, 12, 0, 0).unwrap(),
        },
        "Europe/Zurich",
    )
    .unwrap()
}

#[test]
fn components_nested_without_end_are_refused_instead_of_followed_down() {
    // One good event, then components opened inside each other half a million deep. On a small
    // stack, as a worker thread has, walking or freeing such a tree would abort the program.
    let depth = 500_000;
    let mut payload = String::from(
        "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:deep\r\nSUMMARY:Deep\r\nDTSTART:20260402T100000Z\r\nDTEND:20260402T110000Z\r\nEND:VEVENT\r\n",
    );
    payload.push_str(&"BEGIN:X-A\r\n".repeat(depth));
    payload.push_str(&"END:X-A\r\n".repeat(depth));
    payload.push_str("END:VCALENDAR\r\n");
    let worker = std::thread::Builder::new()
        .stack_size(256 * 1024)
        .spawn(move || {
            let series = one(&payload);
            // It is shown as far as it reads, and never rewritten.
            assert_eq!(series.title, "Deep");
            assert_eq!(series.read_only, Some(ReadOnlyReason::Malformed));
            let state = state_of(&series);
            assert!(
                encode(
                    &EncodeRequest {
                        uid: "deep",
                        base_payload: Some(&payload),
                        base: Some(&state),
                        current: &state,
                        now: Utc.with_ymd_and_hms(2026, 3, 5, 12, 0, 0).unwrap(),
                    },
                    "Europe/Zurich",
                )
                .is_err()
            );
        })
        .unwrap();
    worker.join().expect("the item was handled");
    // Nesting as deep as real items go is fine.
    let nested = fixtures::icloud().replace(
        "END:VALARM",
        "BEGIN:X-INNER\r\nBEGIN:X-INNERMOST\r\nX-A:1\r\nEND:X-INNERMOST\r\nEND:X-INNER\r\nEND:VALARM",
    );
    assert_eq!(one(&nested).read_only, None);
    assert_eq!(patch(&nested, |_| {}), nested);
}

/// An item of `count` series with distinct UIDs, each written in UTC and repeating.
fn many_series(count: usize) -> String {
    let mut payload = String::from("BEGIN:VCALENDAR\r\nVERSION:2.0\r\n");
    for index in 0..count {
        payload.push_str(&format!(
            "BEGIN:VEVENT\r\nUID:u{index}\r\nSUMMARY:S{index}\r\nDTSTART:20260402T100000Z\r\nDTEND:20260402T110000Z\r\nRRULE:FREQ=WEEKLY;COUNT=3\r\nEND:VEVENT\r\n"
        ));
    }
    payload.push_str("END:VCALENDAR\r\n");
    payload
}

#[test]
fn an_item_with_very_many_events_is_read_in_bounded_time_or_not_at_all() {
    // Below the limit: every series is read, and the whole item is gone over a fixed number of
    // times however many series it has (once per series took minutes for an item like this).
    let started = std::time::Instant::now();
    let decoded = decode(&many_series(4000), &context());
    assert_eq!(decoded.len(), 4000);
    assert!(decoded.iter().all(|series| {
        series.read_only == Some(ReadOnlyReason::MultipleEventsInResource)
            && series
                .content
                .as_ref()
                .is_some_and(|content| content.master.timezone == "UTC")
    }));
    assert!(
        started.elapsed() < std::time::Duration::from_secs(60),
        "reading took {:?}",
        started.elapsed()
    );
    // Above it the item is unreadable as a whole, at once.
    let started = std::time::Instant::now();
    let decoded = decode(
        &many_series(crate::calendar_sync::ics::MAX_EVENTS_PER_ITEM + 1),
        &context(),
    );
    assert_eq!(decoded.len(), 1);
    assert_eq!(decoded[0].read_only, Some(ReadOnlyReason::Unreadable));
    assert!(decoded[0].content.is_none());
    assert!(started.elapsed() < std::time::Duration::from_secs(30));
}

#[test]
fn a_rewritten_text_keeps_the_parameters_that_still_describe_it() {
    let original = fixtures::icloud()
        .replace("SUMMARY:", "SUMMARY;LANGUAGE=de-CH;X-CUSTOM=\"a;b\":")
        .replace(
            "LOCATION:",
            "LOCATION;ALTREP=\"cid:part1@example.test\";LANGUAGE=de:",
        );
    assert!(original.contains("SUMMARY;LANGUAGE=de-CH"));
    let patched = patch(&original, |state| {
        state.master.title = "Zahnarzt, neu".into();
        state.master.location = "Zimmer 5".into();
    });
    assert!(
        patched.contains("SUMMARY;LANGUAGE=de-CH;X-CUSTOM=\"a;b\":Zahnarzt\\, neu\r\n"),
        "{patched}"
    );
    // A pointer to another form of the old text would now point at the wrong text.
    assert!(
        patched.contains("LOCATION;LANGUAGE=de:Zimmer 5\r\n"),
        "{patched}"
    );
    let read = one(&patched);
    assert_eq!(read.title, "Zahnarzt, neu");
    assert_eq!(read.content.unwrap().master.location, "Zimmer 5");
}

#[test]
fn line_breaks_and_control_characters_in_a_value_never_start_a_new_line() {
    let hostile = "https://example.test/join\r\nATTENDEE:mailto:victim@example.test\r\nORGANIZER:mailto:someone@example.test";
    let written = created(|state| {
        state.master.meeting_url = Some(hostile.into());
        state.master.title = "Title\r\nATTENDEE:mailto:victim@example.test".into();
        state.master.location = "Room\nORGANIZER:mailto:someone@example.test".into();
        state.master.description = "Text\rATTENDEE:mailto:victim@example.test".into();
    });
    for line in lines(&written) {
        assert!(
            !line.starts_with("ATTENDEE") && !line.starts_with("ORGANIZER"),
            "{written}"
        );
    }
    let read = one(&written);
    assert_eq!(read.read_only, None, "no attendee or organizer was added");
    // Text keeps its line breaks, escaped; the address loses them.
    let content = read.content.unwrap();
    assert_eq!(
        content.master.title,
        "Title\nATTENDEE:mailto:victim@example.test"
    );
    assert_eq!(
        content.master.meeting_url.as_deref(),
        Some(
            "https://example.test/joinATTENDEE:mailto:victim@example.testORGANIZER:mailto:someone@example.test"
        )
    );
    // The same when an existing item is patched.
    let patched = patch(&fixtures::icloud(), |state| {
        state.master.meeting_url = Some(hostile.into());
    });
    assert_eq!(one(&patched).read_only, None);
    assert_eq!(values(&patched, "ATTENDEE"), Vec::<String>::new());
}

/// A weekly series written in UTC (01:30Z, which is 02:30 in Zurich in winter) in a calendar
/// that names Zurich as its own zone.
fn utc_series_in_a_zurich_calendar() -> String {
    "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nX-WR-TIMEZONE:Europe/Zurich\r\nBEGIN:VEVENT\r\nUID:night\r\nSUMMARY:Night shift\r\nDTSTART:20260301T013000Z\r\nDTEND:20260301T023000Z\r\nRRULE:FREQ=WEEKLY;COUNT=30\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n".to_string()
}

#[test]
fn an_occurrence_at_a_time_a_clock_change_skips_is_still_cancelled_on_the_server() {
    let original = utc_series_in_a_zurich_calendar();
    let series = one(&original);
    // It repeats on UTC's clock, whatever zone the calendar names for itself: read on Zurich's,
    // it would be an hour off all summer.
    assert_eq!(series.content.as_ref().unwrap().master.timezone, "UTC");
    // 29 March 2026, when 02:30 doesn't exist in Zurich, and a day in summer.
    let patched = patch(&original, |state| {
        state.cancelled.insert("2026-03-29".into());
        state.cancelled.insert("2026-07-05".into());
    });
    assert_eq!(
        values(&patched, "EXDATE"),
        ["20260329T013000Z", "20260705T013000Z"],
        "{patched}"
    );
    let again = one(&patched);
    assert_eq!(
        again.content.unwrap().excluded,
        ["2026-03-29T01:30:00.000Z", "2026-07-05T01:30:00.000Z"]
    );

    // A series on Zurich's own clock at 02:30: the skipped occurrence is named as the series
    // names its occurrences, and reads back as the one the planner shows an hour later.
    let local = original
        .replace("X-WR-TIMEZONE:Europe/Zurich\r\n", "")
        .replace(
            "DTSTART:20260301T013000Z",
            "DTSTART;TZID=Europe/Zurich:20260301T023000",
        )
        .replace(
            "DTEND:20260301T023000Z",
            "DTEND;TZID=Europe/Zurich:20260301T033000",
        );
    let patched = patch(&local, |state| {
        state.cancelled.insert("2026-03-29".into());
    });
    assert_eq!(values(&patched, "EXDATE"), ["20260329T023000"]);
    assert!(patched.contains("EXDATE;TZID=Europe/Zurich:20260329T023000\r\n"));
    let state = state_of(&one(&patched));
    assert_eq!(state.cancelled.len(), 1);
}

#[test]
fn a_zone_that_is_new_to_an_item_comes_with_its_definition() {
    // A new event.
    let written = created(|_| {});
    assert!(written.contains("DTSTART;TZID=Europe/Zurich:20260406T090000\r\n"));
    let definition = "BEGIN:VTIMEZONE\r\nTZID:Europe/Zurich\r\nBEGIN:DAYLIGHT\r\nDTSTART:20250330T020000\r\nTZOFFSETFROM:+0100\r\nTZOFFSETTO:+0200\r\nTZNAME:CEST\r\nRRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=-1SU\r\nEND:DAYLIGHT\r\nBEGIN:STANDARD\r\nDTSTART:20251026T030000\r\nTZOFFSETFROM:+0200\r\nTZOFFSETTO:+0100\r\nTZNAME:CET\r\nRRULE:FREQ=YEARLY;BYMONTH=10;BYDAY=-1SU\r\nEND:STANDARD\r\nEND:VTIMEZONE\r\n";
    assert!(written.contains(definition), "{written}");
    assert!(
        written.find("BEGIN:VTIMEZONE").unwrap() < written.find("BEGIN:VEVENT").unwrap(),
        "definitions come before the events"
    );
    // A reader that has never heard of the zone's name places the event by the definition.
    let renamed = written.replace("Europe/Zurich", "Zone Nobody Knows");
    let read = crate::planner::sync_vevents(&renamed, "UTC").unwrap().0;
    assert_eq!(read[0].event.start_value, "2026-04-06T07:00:00.000Z");
    // Times in UTC and whole days name no zone and get no definition.
    assert!(!created(|state| state.master.timezone = "UTC".into()).contains("VTIMEZONE"));
    let all_day = created(|state| {
        state.master.all_day = true;
        state.master.start = "2026-04-06".into();
        state.master.end = "2026-04-07".into();
    });
    assert!(!all_day.contains("VTIMEZONE"));

    // An event moved to another zone: the new zone is defined, next to the one already there.
    let rezoned = patch(&fixtures::icloud(), |state| {
        state.master.timezone = "America/New_York".into();
    });
    assert_eq!(rezoned.matches("BEGIN:VTIMEZONE").count(), 2);
    assert!(rezoned.contains("TZID:America/New_York\r\nBEGIN:DAYLIGHT\r\nDTSTART:20250309T020000\r\nTZOFFSETFROM:-0500\r\nTZOFFSETTO:-0400\r\n"));
    assert!(rezoned.contains("DTSTART;TZID=America/New_York:"));
    // Written again, nothing is added twice.
    let series = one(&rezoned);
    let state = state_of(&series);
    let mut moved = state.clone();
    moved.master.title = "Again".into();
    let again = encode(
        &EncodeRequest {
            uid: &series.uid,
            base_payload: Some(&rezoned),
            base: Some(&state),
            current: &moved,
            now: Utc.with_ymd_and_hms(2026, 3, 6, 12, 0, 0).unwrap(),
        },
        "Europe/Zurich",
    )
    .unwrap();
    assert_eq!(again.matches("BEGIN:VTIMEZONE").count(), 2);

    // An item that named a zone without defining it is left as its author made it, also when
    // Mosaic rewrites a time in that zone.
    let moved = patch(&fixtures::series(), |state| {
        state.master.start = "2026-03-02T09:00:00.000Z".into();
        state.master.end = "2026-03-02T09:30:00.000Z".into();
    });
    assert!(moved.contains("DTSTART;TZID=Europe/Zurich:20260302T100000\r\n"));
    assert!(!moved.contains("VTIMEZONE"));
}

#[test]
fn a_series_that_began_years_ago_gets_a_zone_definition_that_is_right_today() {
    // The United States changed their rule in 2007, Mexico stopped changing its clock in 2022,
    // Egypt stopped in 2015 and started again in 2023. `created` writes on 5 March 2026.
    let (today, ahead) = (2026, 10);
    for (id, year, rule, last) in [
        ("America/New_York", 2005, "FREQ=WEEKLY", today + ahead),
        ("America/Mexico_City", 2009, "FREQ=WEEKLY", today + ahead),
        ("Africa/Cairo", 2015, "FREQ=WEEKLY", today + ahead),
        // A series with an end after today: through ten years after its end.
        (
            "America/New_York",
            2005,
            "FREQ=WEEKLY;UNTIL=20300101T000000Z",
            2030 + ahead,
        ),
        // The same for a series that ends after a number of occurrences, in a zone whose
        // changes are only ever written one by one: 700 weeks from June 2026 end in 2039.
        ("Africa/Cairo", 2026, "FREQ=WEEKLY;COUNT=700", 2039),
        // Every second Monday counts in units of weeks too, and twice as far.
        (
            "Africa/Cairo",
            2026,
            "FREQ=DAILY;INTERVAL=2;BYDAY=MO;COUNT=300",
            2037,
        ),
    ] {
        let zone: Tz = id.parse().unwrap();
        let at = |year: i32, month: u32, day: u32| {
            NaiveDate::from_ymd_opt(year, month, day)
                .unwrap()
                .and_hms_opt(9, 0, 0)
                .unwrap()
        };
        let instant = |local: chrono::NaiveDateTime| {
            zone.from_local_datetime(&local)
                .unwrap()
                .with_timezone(&Utc)
        };
        let text = |local| instant(local).to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
        let written = created(|state| {
            state.master.start = text(at(year, 6, 6));
            state.master.end = text(at(year, 6, 6) + chrono::Duration::hours(1));
            state.master.timezone = id.into();
            state.master.rule = Some(rule.into());
        });
        assert!(written.contains(&format!("DTSTART;TZID={id}:{year}0606T090000\r\n")));
        // Under a name no program knows, so that nothing below can go by the name: only by
        // what the definition says, read with the reader import uses.
        let unnamed = written.replace(id, "Zone Nobody Knows");
        let definition = Written::read(&unnamed, "Zone Nobody Knows", year - 1, last);
        // Occurrences in the year the series began, this year and the last year covered, in
        // winter and in summer.
        for occurrence in [year, today, last]
            .into_iter()
            .flat_map(|year| [at(year, 1, 12), at(year, 7, 13)])
        {
            assert_eq!(
                definition.instants(occurrence),
                vec![instant(occurrence)],
                "{id} from {year}: {occurrence}"
            );
        }
        // And every month from the year before it began through the last year covered.
        for (year, month) in (year - 1..=last).flat_map(|year| (1..=12).map(move |m| (year, m))) {
            let occurrence = at(year, month, 15);
            assert_eq!(
                definition.instants(occurrence),
                vec![instant(occurrence)],
                "{id} from {year}: {occurrence}"
            );
        }
    }
}
