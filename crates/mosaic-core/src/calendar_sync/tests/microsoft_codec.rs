//! The Outlook codec on its own: Graph JSON read into Mosaic's series, and Mosaic's changes
//! written as Graph bodies, with no server involved.

use crate::calendar_sync::microsoft::codec::{
    self, BEYOND_HORIZON, CANT_REPEAT, Envelope, MAX_PAYLOAD_BYTES, MEETING_LINK, Model,
    Occurrence, OccurrenceOp, Payload, TIMES_FIXED, UID_PROPERTY, ZONE_PROPERTY,
};
use crate::calendar_sync::{
    DecodeContext, EncodeRequest, EventState, ProviderError, ReadOnlyReason, SeriesState,
};
use chrono::{Duration, NaiveDate, TimeZone, Utc};
use proptest::prelude::*;
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};

pub(super) const ME: &str = "me@example.test";

pub(super) fn context() -> DecodeContext {
    DecodeContext {
        default_timezone: "Europe/Zurich".into(),
        own_addresses: vec![ME.into()],
    }
}

fn properties(pairs: &[(&str, &str)]) -> Value {
    Value::Array(
        pairs
            .iter()
            .map(|(name, value)| json!({"id": codec::property_id(name), "value": value}))
            .collect(),
    )
}

/// A single event as Graph answers with `Prefer: outlook.timezone="UTC"`.
fn single(subject: &str, start: &str, end: &str) -> Value {
    json!({
        "id": "AAMk-single-1",
        "@odata.etag": "W/\"ck-1\"",
        "changeKey": "ck-1",
        "iCalUId": "040000008200E00074C5B7101A82E008",
        "type": "singleInstance",
        "subject": subject,
        "body": {"contentType": "text", "content": ""},
        "start": {"dateTime": start, "timeZone": "UTC"},
        "end": {"dateTime": end, "timeZone": "UTC"},
        "isAllDay": false,
        "originalStartTimeZone": "W. Europe Standard Time",
        "location": {"displayName": ""},
        "isOrganizer": true,
        "organizer": {"emailAddress": {"address": ME, "name": "Me"}},
        "attendees": [],
        "isCancelled": false,
        "isOnlineMeeting": false,
    })
}

fn payload(master: Value) -> Payload {
    Payload {
        v: 1,
        master,
        occurrences: Vec::new(),
        exceptions: Vec::new(),
        horizon: "2031-03-01".into(),
        truncated: false,
    }
}

fn model(payload: &Payload) -> Model {
    codec::model_of_payload(payload, &context())
}

fn text(payload: &Payload) -> String {
    serde_json::to_string(payload).unwrap()
}

#[test]
fn a_single_event_reads_in_utc_in_the_zone_mosaic_wrote() {
    let mut event = single(
        "Dentist",
        "2026-05-04T08:00:00.0000000",
        "2026-05-04T09:00:00.0000000",
    );
    event["body"]["content"] = json!("Bring the card.\r\nAnd the form.  \r\n");
    event["location"]["displayName"] = json!("Room 4");
    event["singleValueExtendedProperties"] = properties(&[
        (ZONE_PROPERTY, "Europe/Zurich"),
        (UID_PROPERTY, "mosaic-e1@local"),
        (codec::MEETING_PROPERTY, "https://meet.example.test/x"),
    ]);
    let read = model(&payload(event));
    let master = read.master.clone().unwrap();
    assert_eq!(read.uid, "mosaic-e1@local");
    assert_eq!(master.start, "2026-05-04T08:00:00.000Z");
    assert_eq!(master.end, "2026-05-04T09:00:00.000Z");
    assert_eq!(master.timezone, "Europe/Zurich");
    assert_eq!(master.description, "Bring the card.\nAnd the form.");
    assert_eq!(master.location, "Room 4");
    assert_eq!(
        master.meeting_url.as_deref(),
        Some("https://meet.example.test/x")
    );
    assert_eq!(read.scheduling, None);
    assert_eq!(codec::series_of(&read).read_only, None);
}

#[test]
fn an_event_outlook_wrote_in_its_windows_zone_reads_as_the_main_iana_zone() {
    let read = model(&payload(single(
        "Lunch",
        "2026-05-04T10:00:00.0000000",
        "2026-05-04T11:00:00.0000000",
    )));
    assert_eq!(read.master.unwrap().timezone, "Europe/Berlin");
    // A custom zone gives a single event the account's zone, and it stays writable.
    let mut custom = single(
        "Call",
        "2026-05-04T10:00:00.0000000",
        "2026-05-04T11:00:00.0000000",
    );
    custom["originalStartTimeZone"] = json!("Customized Time Zone");
    let read = model(&payload(custom));
    assert_eq!(read.master.unwrap().timezone, "Europe/Zurich");
    assert_eq!(read.problem, None);
    // The iCalendar uid is the identity of an event Mosaic didn't make.
    assert_eq!(read.uid, "040000008200E00074C5B7101A82E008");
}

#[test]
fn all_day_events_read_as_dates_and_anything_else_as_malformed() {
    let mut day = single(
        "Holiday",
        "2026-05-04T00:00:00.0000000",
        "2026-05-05T00:00:00.0000000",
    );
    day["isAllDay"] = json!(true);
    let master = model(&payload(day.clone())).master.unwrap();
    assert_eq!(
        (master.start.as_str(), master.end.as_str()),
        ("2026-05-04", "2026-05-05")
    );
    // Shifted into UTC: read in the original zone, where it is midnight.
    day["start"] = json!({"dateTime": "2026-05-03T22:00:00.0000000", "timeZone": "UTC"});
    day["end"] = json!({"dateTime": "2026-05-04T22:00:00.0000000", "timeZone": "UTC"});
    day["singleValueExtendedProperties"] = properties(&[(ZONE_PROPERTY, "Europe/Zurich")]);
    let master = model(&payload(day.clone())).master.unwrap();
    assert_eq!(
        (master.start.as_str(), master.end.as_str()),
        ("2026-05-04", "2026-05-05")
    );
    // Not midnight anywhere: nothing to show.
    day["start"] = json!({"dateTime": "2026-05-04T09:30:00.0000000", "timeZone": "UTC"});
    let read = model(&payload(day));
    assert_eq!(read.master, None);
    assert_eq!(read.problem, Some(ReadOnlyReason::Malformed));
}

#[test]
fn who_organises_an_event_decides_whether_it_can_be_changed() {
    let base = single(
        "Review",
        "2026-05-04T08:00:00.0000000",
        "2026-05-04T09:00:00.0000000",
    );
    let read_only = |change: &dyn Fn(&mut Value)| {
        let mut event = base.clone();
        change(&mut event);
        codec::series_of(&model(&payload(event))).read_only
    };
    assert_eq!(read_only(&|_| {}), None);
    assert_eq!(
        read_only(
            &|event| event["organizer"]["emailAddress"]["address"] = json!("boss@example.test")
        ),
        Some(ReadOnlyReason::OrganizerIsSomeoneElse)
    );
    assert_eq!(
        read_only(&|event| {
            event["organizer"] = Value::Null;
            event["isOrganizer"] = json!(false);
        }),
        Some(ReadOnlyReason::OrganizerIsSomeoneElse)
    );
    assert_eq!(
        read_only(
            &|event| event["attendees"] = json!([{"emailAddress": {"address": "a@example.test"}}])
        ),
        Some(ReadOnlyReason::OrganizedWithAttendees)
    );
    assert_eq!(
        read_only(&|event| {
            event["organizer"] = Value::Null;
            event["isOrganizer"] = Value::Null;
            event["attendees"] = json!([{"emailAddress": {"address": "a@example.test"}}]);
        }),
        Some(ReadOnlyReason::HasAttendees)
    );
    assert_eq!(
        read_only(&|event| event["isCancelled"] = json!(true)),
        Some(ReadOnlyReason::Cancelled)
    );
    let mut cancelled = base.clone();
    cancelled["isCancelled"] = json!(true);
    assert_eq!(codec::series_of(&model(&payload(cancelled))).content, None);
    assert_eq!(
        read_only(&|event| {
            event.as_object_mut().unwrap().remove("changeKey");
        }),
        Some(ReadOnlyReason::Malformed)
    );
}

#[test]
fn anything_that_is_not_an_outlook_item_reads_as_unreadable_and_never_panics() {
    let big = format!("{{\"v\":1,\"pad\":\"{}\"}}", "x".repeat(MAX_PAYLOAD_BYTES));
    for text in [
        "",
        "null",
        "[]",
        "{",
        "{\"v\":1}",
        "{\"intended\":3}",
        "{\"v\":1,\"master\":3,\"horizon\":\"x\"}",
        big.as_str(),
    ] {
        let series = codec::decode(text, &context());
        assert_eq!(series.len(), 1);
        let read_only = series[0].read_only;
        assert!(
            matches!(
                read_only,
                Some(ReadOnlyReason::Unreadable | ReadOnlyReason::Malformed)
            ),
            "{text:.40}: {read_only:?}"
        );
        assert_eq!(series[0].content, None);
    }
}

/// A recurrence as Graph writes it.
fn recurrence(pattern: Value, start: &str, range: Value) -> Value {
    let mut range = range;
    range["startDate"] = json!(start);
    range["recurrenceTimeZone"] = json!("W. Europe Standard Time");
    json!({"pattern": pattern, "range": range})
}

const NO_END: fn() -> Value = || json!({"type": "noEnd"});

#[test]
fn every_graph_pattern_reads_as_a_rule_and_writes_back_as_the_same_pattern() {
    // Monday 4 May 2026.
    let start = NaiveDate::from_ymd_opt(2026, 5, 4).unwrap();
    let cases = [
        (
            json!({"type": "daily", "interval": 1}),
            NO_END(),
            "FREQ=DAILY",
        ),
        (
            json!({"type": "daily", "interval": 3}),
            json!({"type": "numbered", "numberOfOccurrences": 5}),
            "FREQ=DAILY;INTERVAL=3;COUNT=5",
        ),
        (
            json!({"type": "weekly", "interval": 2, "daysOfWeek": ["friday", "monday", "wednesday"], "firstDayOfWeek": "monday"}),
            NO_END(),
            "FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,WE,FR",
        ),
        (
            json!({"type": "weekly", "interval": 1, "daysOfWeek": ["monday"], "firstDayOfWeek": "sunday"}),
            json!({"type": "endDate", "endDate": "2026-06-29"}),
            "FREQ=WEEKLY;BYDAY=MO;WKST=SU;UNTIL=20260629",
        ),
        (
            json!({"type": "absoluteMonthly", "interval": 1, "dayOfMonth": 4}),
            NO_END(),
            "FREQ=MONTHLY;BYMONTHDAY=4",
        ),
        (
            json!({"type": "relativeMonthly", "interval": 1, "daysOfWeek": ["monday"], "index": "first"}),
            NO_END(),
            "FREQ=MONTHLY;BYDAY=1MO",
        ),
        (
            json!({"type": "relativeMonthly", "interval": 1, "daysOfWeek": ["monday"], "index": "last"}),
            NO_END(),
            "FREQ=MONTHLY;BYDAY=-1MO",
        ),
        (
            json!({"type": "relativeMonthly", "interval": 1, "daysOfWeek": ["monday", "tuesday"], "index": "second"}),
            NO_END(),
            "FREQ=MONTHLY;BYDAY=MO,TU;BYSETPOS=2",
        ),
        (
            json!({"type": "absoluteYearly", "interval": 1, "month": 5, "dayOfMonth": 4}),
            NO_END(),
            "FREQ=YEARLY",
        ),
        (
            json!({"type": "relativeYearly", "interval": 1, "month": 5, "daysOfWeek": ["monday"], "index": "first"}),
            NO_END(),
            "FREQ=YEARLY;BYMONTH=5;BYDAY=1MO",
        ),
    ];
    for (pattern, range, rule) in cases {
        let graph = recurrence(pattern.clone(), "2026-05-04", range.clone());
        let read = codec::rule_of_recurrence(&graph, start, Some("W. Europe Standard Time"));
        assert_eq!(read.as_deref(), Ok(rule), "{pattern}");
        let state = EventState {
            start: "2026-05-04T07:00:00.000Z".into(),
            end: "2026-05-04T08:00:00.000Z".into(),
            timezone: "Europe/Zurich".into(),
            rule: Some(rule.into()),
            ..EventState::default()
        };
        let written = codec::recurrence_of(&state).unwrap();
        let back = codec::rule_of_recurrence(&written, start, Some("W. Europe Standard Time"));
        assert_eq!(back.as_deref(), Ok(rule), "{written}");
        assert_eq!(written["range"]["type"], range["type"], "{rule}");
        // Every pattern says which day a week starts on: Monday unless the rule says otherwise.
        assert!(
            written["pattern"]["firstDayOfWeek"].is_string(),
            "{written}"
        );
    }
}

#[test]
fn shapes_mosaic_cant_repeat_are_unsupported_when_read_and_unsendable_when_written() {
    let start = NaiveDate::from_ymd_opt(2026, 5, 4).unwrap();
    let zone = Some("W. Europe Standard Time");
    let weekly = json!({"type": "weekly", "interval": 1, "daysOfWeek": ["monday"], "firstDayOfWeek": "monday"});
    // Another start date, another recurrence zone, an unknown pattern, no days.
    for graph in [
        recurrence(weekly.clone(), "2026-05-05", NO_END()),
        json!({"pattern": weekly, "range": {"type": "noEnd", "startDate": "2026-05-04", "recurrenceTimeZone": "Tokyo Standard Time"}}),
        recurrence(
            json!({"type": "hourly", "interval": 1}),
            "2026-05-04",
            NO_END(),
        ),
        recurrence(
            json!({"type": "weekly", "interval": 1, "daysOfWeek": []}),
            "2026-05-04",
            NO_END(),
        ),
        recurrence(
            json!({"type": "daily", "interval": 1}),
            "2026-05-04",
            json!({"type": "forever"}),
        ),
    ] {
        assert_eq!(
            codec::rule_of_recurrence(&graph, start, zone),
            Err(()),
            "{graph}"
        );
    }
    for rule in [
        "FREQ=HOURLY",
        "FREQ=MONTHLY;BYMONTHDAY=1,15",
        "FREQ=DAILY;BYDAY=MO",
        "FREQ=YEARLY;BYYEARDAY=100",
        "FREQ=WEEKLY;BYWEEKNO=3",
        "FREQ=MONTHLY;BYMONTHDAY=-1",
    ] {
        let state = EventState {
            start: "2026-05-04T07:00:00.000Z".into(),
            end: "2026-05-04T08:00:00.000Z".into(),
            timezone: "Europe/Zurich".into(),
            rule: Some(rule.into()),
            ..EventState::default()
        };
        assert_eq!(
            codec::canonical(&state),
            Err(ProviderError::Unsendable(CANT_REPEAT)),
            "{rule}"
        );
    }
}

#[test]
fn every_rule_the_event_editor_offers_can_be_written() {
    // The editor's Repeat menu (`ui/src/views/planner/EventEditor.tsx`, `ruleFor`): every day,
    // weekday, week, month or year, every n of them, until a date. Rules it keeps from
    // elsewhere are encoded as they come or refused with a reason.
    for frequency in ["DAILY", "WEEKLY", "MONTHLY", "YEARLY"] {
        for interval in ["", ";INTERVAL=2", ";INTERVAL=5"] {
            for until in ["", ";UNTIL=20280630"] {
                let rule = format!("FREQ={frequency}{interval}{until}");
                let state = EventState {
                    start: "2026-05-04T07:00:00.000Z".into(),
                    end: "2026-05-04T08:00:00.000Z".into(),
                    timezone: "Europe/Zurich".into(),
                    rule: Some(rule.clone()),
                    ..EventState::default()
                };
                assert!(codec::canonical(&state).is_ok(), "{rule}");
            }
        }
    }
    for rule in [
        "FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR",
        "FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,TU,WE,TH,FR;UNTIL=20280630",
        "FREQ=WEEKLY;COUNT=6",
        "FREQ=WEEKLY;UNTIL=20260630T215959Z",
    ] {
        let state = EventState {
            start: "2026-05-04T07:00:00.000Z".into(),
            end: "2026-05-04T08:00:00.000Z".into(),
            timezone: "Europe/Zurich".into(),
            rule: Some(rule.into()),
            ..EventState::default()
        };
        assert!(codec::canonical(&state).is_ok(), "{rule}");
    }
}

/// A weekly series' instances, each at `time` local in `zone`, with Graph's `originalStart` in
/// UTC.
fn instances(dates: &[NaiveDate], time: (u32, u32), zone: chrono_tz::Tz) -> Vec<Occurrence> {
    dates
        .iter()
        .enumerate()
        .map(|(index, date)| {
            let local = zone
                .from_local_datetime(&date.and_hms_opt(time.0, time.1, 0).unwrap())
                .earliest()
                .unwrap();
            Occurrence {
                start: local
                    .with_timezone(&Utc)
                    .format("%Y-%m-%dT%H:%M:%SZ")
                    .to_string(),
                id: format!("AAMk-occ-{index}"),
                kind: "occurrence".into(),
                change_key: "ck-o".into(),
                etag: Some(format!("W/\"ck-o-{index}\"")),
                cancelled: false,
            }
        })
        .collect()
}

fn mondays(from: NaiveDate, weeks: u32) -> Vec<NaiveDate> {
    (0..weeks)
        .map(|week| from + Duration::weeks(i64::from(week)))
        .collect()
}

/// A weekly series in Berlin at 09:00 from Monday 2 March 2026, across both clock changes.
fn berlin_series(dates: &[NaiveDate], weeks: u32) -> Payload {
    let mut master = single(
        "Standup",
        "2026-03-02T08:00:00.0000000",
        "2026-03-02T08:15:00.0000000",
    );
    master["type"] = json!("seriesMaster");
    master["recurrence"] = recurrence(
        json!({"type": "weekly", "interval": 1, "daysOfWeek": ["monday"], "firstDayOfWeek": "monday"}),
        "2026-03-02",
        json!({"type": "numbered", "numberOfOccurrences": weeks}),
    );
    let mut payload = payload(master);
    payload.occurrences = instances(dates, (9, 0), chrono_tz::Europe::Berlin);
    payload
}

#[test]
fn a_series_across_both_clock_changes_derives_no_skipped_occurrence() {
    let start = NaiveDate::from_ymd_opt(2026, 3, 2).unwrap();
    // 2 March to 9 November: summer time starts on 29 March and ends on 25 October.
    let dates = mondays(start, 37);
    let read = model(&berlin_series(&dates, 37));
    assert_eq!(read.problem, None);
    assert_eq!(
        read.master.unwrap().rule.as_deref(),
        Some("FREQ=WEEKLY;BYDAY=MO;COUNT=37")
    );
    assert!(read.cancelled.is_empty(), "{:?}", read.cancelled);
    assert_eq!(
        codec::series_of(&model(&berlin_series(&dates, 37))).read_only,
        None
    );
    // One instance Graph doesn't list is a skipped occurrence, and the series' times are fixed.
    let mut skipped = dates.clone();
    skipped.remove(10);
    let read = model(&berlin_series(&skipped, 37));
    assert_eq!(read.cancelled.len(), 1);
    assert_eq!(
        codec::series_of(&read).read_only,
        Some(ReadOnlyReason::SeriesTimesFixed)
    );
}

#[test]
fn one_instance_an_hour_off_makes_the_series_unsupported_and_derives_nothing() {
    let start = NaiveDate::from_ymd_opt(2026, 3, 2).unwrap();
    let dates = mondays(start, 10);
    let mut payload = berlin_series(&dates, 10);
    // As if Graph had kept 08:00 UTC after the clock change.
    payload.occurrences[5].start = "2026-04-06T08:00:00Z".into();
    let read = model(&payload);
    assert_eq!(read.problem, Some(ReadOnlyReason::UnsupportedRecurrence));
    assert!(read.cancelled.is_empty());
    assert_eq!(
        codec::series_of(&read).read_only,
        Some(ReadOnlyReason::UnsupportedRecurrence)
    );
}

#[test]
fn every_other_week_on_three_days_without_a_week_start_derives_nothing_and_sends_monday() {
    let start = NaiveDate::from_ymd_opt(2026, 5, 4).unwrap();
    let mut dates = Vec::new();
    for week in [0, 2, 4] {
        for day in [0, 2, 4] {
            dates.push(start + Duration::weeks(week) + Duration::days(day));
        }
    }
    let mut master = single(
        "Gym",
        "2026-05-04T05:00:00.0000000",
        "2026-05-04T06:00:00.0000000",
    );
    master["type"] = json!("seriesMaster");
    master["singleValueExtendedProperties"] = properties(&[(ZONE_PROPERTY, "Europe/Zurich")]);
    master["recurrence"] = recurrence(
        json!({"type": "weekly", "interval": 2, "daysOfWeek": ["monday", "wednesday", "friday"], "firstDayOfWeek": "monday"}),
        "2026-05-04",
        json!({"type": "numbered", "numberOfOccurrences": 9}),
    );
    let mut stored = payload(master);
    stored.occurrences = instances(&dates, (7, 0), chrono_tz::Europe::Zurich);
    let read = model(&stored);
    let state = read.master.clone().unwrap();
    assert_eq!(
        state.rule.as_deref(),
        Some("FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,WE,FR;COUNT=9")
    );
    assert!(read.cancelled.is_empty(), "{:?}", read.cancelled);
    let written = codec::recurrence_of(&state).unwrap();
    assert_eq!(written["pattern"]["firstDayOfWeek"], "monday");
    // WKST=MO and no WKST are one rule.
    let mut with_start = state.clone();
    with_start.rule = Some("FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,WE,FR;WKST=MO;COUNT=9".into());
    assert_eq!(codec::canonical(&with_start).unwrap().rule, state.rule);
}

#[test]
fn edited_and_cancelled_occurrences_are_read_by_their_original_start() {
    let start = NaiveDate::from_ymd_opt(2026, 3, 2).unwrap();
    let dates = mondays(start, 6);
    let mut payload = berlin_series(&dates, 6);
    payload.occurrences[2].kind = "exception".into();
    let mut moved = single(
        "Moved one",
        "2026-03-16T09:00:00.0000000",
        "2026-03-16T09:15:00.0000000",
    );
    moved["type"] = json!("exception");
    moved["originalStart"] = json!(payload.occurrences[2].start);
    let mut gone = single(
        "Gone",
        "2026-03-23T08:00:00.0000000",
        "2026-03-23T08:15:00.0000000",
    );
    gone["type"] = json!("exception");
    gone["isCancelled"] = json!(true);
    gone["originalStart"] = json!(payload.occurrences[3].start);
    payload.exceptions = vec![moved, gone];
    let read = model(&payload);
    assert_eq!(
        read.overrides.keys().collect::<Vec<_>>(),
        ["2026-03-16T08:00:00.000Z"]
    );
    assert_eq!(
        read.overrides["2026-03-16T08:00:00.000Z"].title,
        "Moved one"
    );
    assert_eq!(
        read.cancelled.iter().collect::<Vec<_>>(),
        ["2026-03-23T08:00:00.000Z"]
    );
    // The version names every instance: another change key is another version.
    let before = codec::version(&payload, &context());
    payload.occurrences[0].change_key = "ck-new".into();
    assert_ne!(codec::version(&payload, &context()), before);
    let parts = codec::version_parts(&before).unwrap();
    assert_eq!((parts.0, parts.1), ("ck-1", false));
}

// ---------------------------------------------------------------------------------------------
// Writing

fn state(title: &str) -> SeriesState {
    SeriesState {
        deleted: false,
        master: EventState {
            title: title.into(),
            start: "2026-05-04T07:00:00.000Z".into(),
            end: "2026-05-04T08:00:00.000Z".into(),
            timezone: "Europe/Zurich".into(),
            ..EventState::default()
        },
        cancelled: BTreeSet::new(),
        overrides: BTreeMap::new(),
    }
}

fn horizon() -> NaiveDate {
    NaiveDate::from_ymd_opt(2031, 3, 1).unwrap()
}

fn encode(
    base_payload: Option<&str>,
    base: Option<&SeriesState>,
    current: &SeriesState,
) -> Result<Envelope, ProviderError> {
    let text = codec::encode(
        &EncodeRequest {
            uid: "mosaic-e1@local",
            base_payload,
            base,
            current,
            now: Utc.with_ymd_and_hms(2026, 3, 1, 9, 0, 0).unwrap(),
        },
        &context(),
        horizon(),
    )?;
    Ok(serde_json::from_str(&text).unwrap())
}

/// What the server would answer for `envelope`'s new event.
fn stored_from(envelope: &Envelope) -> Payload {
    let create = envelope.create.clone().unwrap();
    let mut master = single("", "", "");
    for (key, value) in create.as_object().unwrap() {
        master[key] = value.clone();
    }
    // Graph answers times in UTC with seven decimals.
    for name in ["start", "end"] {
        let intended = envelope.intended.master.as_ref().unwrap();
        let value = if name == "start" {
            &intended.start
        } else {
            &intended.end
        };
        if intended.all_day {
            master[name] =
                json!({"dateTime": format!("{value}T00:00:00.0000000"), "timeZone": "UTC"});
        } else {
            master[name] = json!({"dateTime": format!("{}0000", value.trim_end_matches('Z')), "timeZone": "UTC"});
        }
    }
    master["originalStartTimeZone"] = create["start"]["timeZone"].clone();
    payload(master)
}

#[test]
fn a_new_event_is_written_whole_with_mosaics_identity_and_reads_back_as_intended() {
    let mut current = state("Planning");
    current.master.description = "Agenda\r\n- one  ".into();
    current.master.meeting_url = Some("https://meet.example.test/p".into());
    let envelope = encode(None, None, &current).unwrap();
    let create = envelope.create.as_ref().unwrap();
    assert_eq!(create["subject"], "Planning");
    assert_eq!(create["start"]["dateTime"], "2026-05-04T09:00:00");
    assert_eq!(create["start"]["timeZone"], "W. Europe Standard Time");
    assert_eq!(
        create["transactionId"],
        codec::transaction_id("mosaic-e1@local")
    );
    assert_eq!(
        codec::transaction_id("mosaic-e1@local"),
        codec::transaction_id("mosaic-e1@local")
    );
    let properties = create["singleValueExtendedProperties"].to_string();
    for wanted in [
        "mosaic-e1@local",
        "Europe/Zurich",
        "https://meet.example.test/p",
    ] {
        assert!(properties.contains(wanted), "{properties}");
    }
    assert!(envelope.occurrences.is_empty() && envelope.master_patch.is_none());
    // The server's echo reads as what was sent: the description normalised as Graph keeps it.
    let echo = codec::series_of(&model(&stored_from(&envelope)));
    let sent = codec::decode(&serde_json::to_string(&envelope).unwrap(), &context());
    assert_eq!(sent, vec![echo]);
    assert_eq!(
        envelope.intended.master.unwrap().description,
        "Agenda\n- one"
    );
}

#[test]
fn a_change_sends_only_the_fields_that_differ() {
    let base = state("Planning");
    let stored = stored_from(&encode(None, None, &base).unwrap());
    let base_text = text(&stored);
    let mut current = base.clone();
    current.master.title = "Planning, moved".into();
    let envelope = encode(Some(&base_text), Some(&base), &current).unwrap();
    assert_eq!(
        envelope.master_patch,
        Some(json!({"subject": "Planning, moved"}))
    );
    assert_eq!(envelope.etag.as_deref(), Some("W/\"ck-1\""));
    // A new time sends the times and the zone, and nothing else.
    let mut later = base.clone();
    later.master.start = "2026-05-04T08:00:00Z".into();
    later.master.end = "2026-05-04T09:00:00Z".into();
    let patch = encode(Some(&base_text), Some(&base), &later)
        .unwrap()
        .master_patch
        .unwrap();
    let mut keys: Vec<&String> = patch.as_object().unwrap().keys().collect();
    keys.sort();
    assert_eq!(
        keys,
        ["end", "isAllDay", "singleValueExtendedProperties", "start"]
    );
    // Nothing changed: nothing to send.
    assert_eq!(
        encode(Some(&base_text), Some(&base), &base)
            .unwrap()
            .master_patch,
        None
    );
}

/// A weekly series Mosaic created, as stored after the create, with its instances listed.
fn weekly_stored(cancel: Option<usize>, edit: Option<usize>) -> (SeriesState, Payload) {
    let mut base = state("Review");
    base.master.rule = Some("FREQ=WEEKLY;BYDAY=MO;COUNT=6".into());
    let mut stored = stored_from(&encode(None, None, &base).unwrap());
    stored.master["type"] = json!("seriesMaster");
    let dates = mondays(NaiveDate::from_ymd_opt(2026, 5, 4).unwrap(), 6);
    stored.occurrences = instances(&dates, (9, 0), chrono_tz::Europe::Zurich);
    if let Some(index) = cancel {
        stored.occurrences.remove(index);
    }
    if let Some(index) = edit {
        stored.occurrences[index].kind = "exception".into();
        let mut moved = single(
            "Moved",
            "2026-05-18T08:00:00.0000000",
            "2026-05-18T09:00:00.0000000",
        );
        moved["type"] = json!("exception");
        moved["originalStart"] = json!(stored.occurrences[index].start);
        stored.exceptions.push(moved);
    }
    let read = model(&stored);
    let mut series = base.clone();
    series.master = read.master.unwrap();
    (series, stored)
}

#[test]
fn skipping_an_occurrence_deletes_it_by_the_id_graph_listed() {
    let (base, stored) = weekly_stored(None, None);
    let mut current = base.clone();
    current.cancelled.insert("2026-05-11".into());
    let envelope = encode(Some(&text(&stored)), Some(&base), &current).unwrap();
    assert_eq!(envelope.master_patch, None);
    assert_eq!(
        envelope.occurrences,
        [OccurrenceOp::Delete {
            id: "AAMk-occ-1".into(),
            etag: Some("W/\"ck-o-1\"".into()),
            start: "2026-05-11T07:00:00.000Z".into(),
        }]
    );
    assert_eq!(
        envelope.intended.cancelled.iter().collect::<Vec<_>>(),
        ["2026-05-11T07:00:00.000Z"]
    );
}

#[test]
fn a_new_time_and_a_skip_in_one_change_send_the_time_alone() {
    let (base, stored) = weekly_stored(None, None);
    let mut current = base.clone();
    current.master.start = "2026-05-04T08:00:00.000Z".into();
    current.master.end = "2026-05-04T09:00:00.000Z".into();
    current.cancelled.insert("2026-05-11".into());
    let envelope = encode(Some(&text(&stored)), Some(&base), &current).unwrap();
    assert!(envelope.occurrences.is_empty());
    let patch = envelope.master_patch.unwrap();
    assert!(patch.get("start").is_some() && patch.get("recurrence").is_some());
    // What the server will hold has the new time and no skip yet: the skip follows.
    assert!(envelope.intended.cancelled.is_empty());
}

#[test]
fn the_times_of_a_series_with_exceptions_are_refused_whole() {
    let (base, stored) = weekly_stored(Some(1), None);
    let mut current = base.clone();
    current.master.title = "Renamed too".into();
    current.master.start = "2026-05-04T08:00:00.000Z".into();
    current.master.end = "2026-05-04T09:00:00.000Z".into();
    assert_eq!(
        encode(Some(&text(&stored)), Some(&base), &current),
        Err(ProviderError::Unsendable(TIMES_FIXED))
    );
    // Its title alone can change.
    let mut retitled = base.clone();
    retitled.master.title = "Renamed".into();
    assert!(encode(Some(&text(&stored)), Some(&base), &retitled).is_ok());
}

#[test]
fn an_occurrence_past_the_horizon_and_an_online_meetings_link_are_unsendable() {
    let (base, stored) = weekly_stored(None, None);
    let mut current = base.clone();
    current.master.rule = Some("FREQ=WEEKLY;BYDAY=MO".into());
    let mut far = stored.clone();
    far.master["recurrence"]["range"] = json!({"type": "noEnd", "startDate": "2026-05-04", "recurrenceTimeZone": "W. Europe Standard Time"});
    far.horizon = "2026-06-01".into();
    // Graph lists the instances up to the horizon's first instant, no further.
    let horizon = codec::horizon_instant(NaiveDate::from_ymd_opt(2026, 6, 1).unwrap());
    far.occurrences.retain(|occurrence| {
        chrono::DateTime::parse_from_rfc3339(&occurrence.start).unwrap() < horizon
    });
    assert_eq!(far.occurrences.len(), 4);
    assert_eq!(model(&far).problem, None);
    let far_base = {
        let mut series = base.clone();
        series.master = model(&far).master.unwrap();
        series
    };
    let mut skip = far_base.clone();
    skip.cancelled.insert("2026-07-06".into());
    assert_eq!(
        encode(Some(&text(&far)), Some(&far_base), &skip),
        Err(ProviderError::Unsendable(BEYOND_HORIZON))
    );
    let mut meeting = stored.clone();
    meeting.master["isOnlineMeeting"] = json!(true);
    meeting.master["onlineMeeting"] = json!({"joinUrl": "https://teams.example.test/j"});
    let mut base = base;
    base.master.meeting_url = Some("https://teams.example.test/j".into());
    let mut changed = base.clone();
    changed.master.meeting_url = Some("https://other.example.test/x".into());
    assert_eq!(
        encode(Some(&text(&meeting)), Some(&base), &changed),
        Err(ProviderError::Unsendable(MEETING_LINK))
    );
}

#[test]
fn an_edited_occurrence_sends_only_what_differs_from_the_series() {
    let (base, stored) = weekly_stored(None, None);
    let mut current = base.clone();
    let mut moved = codec::default_occurrence(&base.master, "2026-05-18T07:00:00.000Z").unwrap();
    moved.title = "Moved".into();
    current.overrides.insert("2026-05-18".into(), moved);
    let envelope = encode(Some(&text(&stored)), Some(&base), &current).unwrap();
    match envelope.occurrences.as_slice() {
        [OccurrenceOp::Patch { id, body, .. }] => {
            assert_eq!(id, "AAMk-occ-2");
            assert_eq!(body, &json!({"subject": "Moved"}));
        }
        other => panic!("{other:?}"),
    }
}

fn field_changes() -> impl Strategy<Value = Vec<bool>> {
    proptest::collection::vec(any::<bool>(), 5)
}

proptest! {
    #![proptest_config(ProptestConfig { cases: 64, ..ProptestConfig::default() })]

    /// A change writes exactly the fields that changed: never one more, so Outlook keeps what
    /// Mosaic doesn't carry (formatting, reminders, categories, attendees' answers).
    #[test]
    fn a_patch_holds_exactly_the_changed_fields(changes in field_changes()) {
        let base = state("Planning");
        let stored = stored_from(&encode(None, None, &base).unwrap());
        let mut current = base.clone();
        let mut expected = BTreeSet::new();
        if changes[0] { current.master.title = "Other".into(); expected.insert("subject"); }
        if changes[1] { current.master.description = "Notes".into(); expected.insert("body"); }
        if changes[2] { current.master.location = "Room".into(); expected.insert("location"); }
        if changes[3] {
            current.master.meeting_url = Some("https://meet.example.test/z".into());
            expected.insert("singleValueExtendedProperties");
        }
        if changes[4] {
            current.master.start = "2026-05-04T06:00:00.000Z".into();
            expected.extend(["start", "end", "isAllDay", "singleValueExtendedProperties"]);
            current.master.end = "2026-05-04T07:30:00.000Z".into();
        }
        let envelope = encode(Some(&text(&stored)), Some(&base), &current).unwrap();
        let keys: BTreeSet<&str> = envelope
            .master_patch
            .as_ref()
            .map(|patch| patch.as_object().unwrap().keys().map(String::as_str).collect())
            .unwrap_or_default();
        prop_assert_eq!(keys, expected);
    }
}

#[test]
fn a_series_with_more_instances_than_mosaic_reads_is_unsupported_and_derives_no_skip() {
    let start = NaiveDate::from_ymd_opt(2026, 3, 2).unwrap();
    let mut series = berlin_series(&mondays(start, 12), 12);
    // The listing stopped short: the provider keeps no instance and says so.
    series.occurrences.clear();
    series.truncated = true;
    let read = model(&series);
    assert_eq!(read.problem, Some(ReadOnlyReason::UnsupportedRecurrence));
    assert!(read.cancelled.is_empty(), "{:?}", read.cancelled);
    assert_eq!(
        codec::series_of(&read).read_only,
        Some(ReadOnlyReason::UnsupportedRecurrence)
    );
    // Stored with the flag, and read as not truncated when a payload has none.
    let stored = text(&series);
    assert!(stored.contains("\"truncated\":true"), "{stored}");
    series.truncated = false;
    assert!(!text(&series).contains("truncated"));
    let older: Payload = serde_json::from_str(&text(&series)).unwrap();
    assert!(!older.truncated);
    // Nothing is sent for it.
    series.truncated = true;
    let base = {
        let mut base = state("Standup");
        base.master = read.master.clone().unwrap();
        base
    };
    let mut retitled = base.clone();
    retitled.master.title = "Daily".into();
    assert_eq!(
        encode(Some(&text(&series)), Some(&base), &retitled),
        Err(ProviderError::Unsendable(codec::NOT_CHANGEABLE))
    );
}

#[test]
fn monthly_days_after_the_28th_and_29_february_are_not_sent_until_outlook_is_known() {
    let at = |start: &str, end: &str, rule: &str| EventState {
        start: start.into(),
        end: end.into(),
        timezone: "Europe/Zurich".into(),
        rule: Some(rule.into()),
        ..EventState::default()
    };
    let may4 = ("2026-05-04T07:00:00.000Z", "2026-05-04T08:00:00.000Z");
    let may31 = ("2026-05-31T07:00:00.000Z", "2026-05-31T08:00:00.000Z");
    let leap = ("2028-02-29T08:00:00.000Z", "2028-02-29T09:00:00.000Z");
    for (times, rule) in [
        (may4, "FREQ=MONTHLY;BYMONTHDAY=29"),
        (may4, "FREQ=MONTHLY;BYMONTHDAY=30"),
        (may4, "FREQ=MONTHLY;BYMONTHDAY=31"),
        (may31, "FREQ=MONTHLY"),
        (may31, "FREQ=MONTHLY;INTERVAL=2;UNTIL=20280630"),
        (leap, "FREQ=YEARLY"),
        (may4, "FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=29"),
        (may4, "FREQ=YEARLY;BYMONTH=4;BYMONTHDAY=31"),
    ] {
        let event = at(times.0, times.1, rule);
        assert_eq!(codec::recurrence_of(&event), None, "{rule}");
        assert_eq!(
            codec::canonical(&event),
            Err(ProviderError::Unsendable(CANT_REPEAT)),
            "{rule}"
        );
        // Not even created.
        let mut series = state("New");
        series.master = event;
        assert_eq!(
            encode(None, None, &series),
            Err(ProviderError::Unsendable(CANT_REPEAT)),
            "{rule}"
        );
    }
    for (times, rule) in [
        (may4, "FREQ=MONTHLY;BYMONTHDAY=28"),
        (may4, "FREQ=MONTHLY"),
        (may4, "FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=28"),
        (may31, "FREQ=YEARLY"),
    ] {
        assert!(
            codec::canonical(&at(times.0, times.1, rule)).is_ok(),
            "{rule}"
        );
    }
    // Read from Outlook, such a series still reads (its instances decide whether it matches).
    let graph = recurrence(
        json!({"type": "absoluteMonthly", "interval": 1, "dayOfMonth": 31}),
        "2026-05-31",
        NO_END(),
    );
    assert_eq!(
        codec::rule_of_recurrence(
            &graph,
            NaiveDate::from_ymd_opt(2026, 5, 31).unwrap(),
            Some("W. Europe Standard Time")
        )
        .as_deref(),
        Ok("FREQ=MONTHLY;BYMONTHDAY=31")
    );
}

#[test]
fn a_day_that_is_not_a_plain_weekday_code_is_refused_without_a_panic() {
    for rule in [
        "FREQ=WEEKLY;BYDAY=€",
        "FREQ=MONTHLY;BYDAY=1€",
        "FREQ=WEEKLY;BYDAY=MO,é",
        "FREQ=WEEKLY;BYDAY=M",
    ] {
        let state = EventState {
            start: "2026-05-04T07:00:00.000Z".into(),
            end: "2026-05-04T08:00:00.000Z".into(),
            timezone: "Europe/Zurich".into(),
            rule: Some(rule.into()),
            ..EventState::default()
        };
        assert_eq!(codec::recurrence_of(&state), None, "{rule}");
        assert_eq!(
            codec::canonical(&state),
            Err(ProviderError::Unsendable(CANT_REPEAT)),
            "{rule}"
        );
    }
}

#[test]
fn an_until_in_utc_on_the_next_date_ends_on_the_local_date_west_of_utc_across_a_clock_change() {
    // Mondays at 18:00 in Los Angeles: 02:00 UTC the next day before the clocks change on
    // 8 March 2026, 01:00 UTC after. The last one, 30 March, is 31 March in UTC.
    let state = EventState {
        start: "2026-03-03T02:00:00.000Z".into(),
        end: "2026-03-03T03:00:00.000Z".into(),
        timezone: "America/Los_Angeles".into(),
        rule: Some("FREQ=WEEKLY;UNTIL=20260331T010000Z".into()),
        ..EventState::default()
    };
    let written = codec::recurrence_of(&state).unwrap();
    assert_eq!(written["pattern"]["daysOfWeek"], json!(["monday"]));
    assert_eq!(
        written["range"],
        json!({"type": "endDate", "startDate": "2026-03-02", "endDate": "2026-03-30",
               "recurrenceTimeZone": "Pacific Standard Time"})
    );
    let read = codec::rule_of_recurrence(
        &written,
        NaiveDate::from_ymd_opt(2026, 3, 2).unwrap(),
        Some("Pacific Standard Time"),
    )
    .unwrap();
    assert_eq!(read, "FREQ=WEEKLY;BYDAY=MO;UNTIL=20260330");
    // Both rules give the same five occurrences, the evening of the end date included.
    let starts = |rule: &str| -> Vec<String> {
        let mut series = state.clone();
        series.rule = Some(rule.into());
        crate::planner::sync_expand(
            &codec::planner_event(&series),
            NaiveDate::from_ymd_opt(2026, 3, 1).unwrap(),
            NaiveDate::from_ymd_opt(2026, 4, 30).unwrap(),
        )
        .unwrap()
        .into_iter()
        .map(|(_, start, _)| start)
        .collect()
    };
    let sent = starts("FREQ=WEEKLY;UNTIL=20260331T010000Z");
    assert_eq!(sent.len(), 5, "{sent:?}");
    assert_eq!(sent.last().unwrap(), "2026-03-31T01:00:00.000Z");
    assert_eq!(starts(&read), sent);
    // And the series Outlook holds reads back as the same rule through canonical.
    assert_eq!(
        codec::canonical(&state).unwrap().rule.as_deref(),
        Some(read.as_str())
    );
}

/// Windows zone names as Outlook writes them, each the main name of its IANA zone in CLDR.
const WINDOWS_ZONES: [&str; 36] = [
    "Dateline Standard Time",
    "Hawaiian Standard Time",
    "Alaskan Standard Time",
    "Pacific Standard Time",
    "Mountain Standard Time",
    "US Mountain Standard Time",
    "Central Standard Time",
    "Central America Standard Time",
    "Canada Central Standard Time",
    "Eastern Standard Time",
    "SA Pacific Standard Time",
    "Atlantic Standard Time",
    "Newfoundland Standard Time",
    "E. South America Standard Time",
    "Argentina Standard Time",
    "Greenwich Standard Time",
    "GMT Standard Time",
    "W. Europe Standard Time",
    "Central Europe Standard Time",
    "Romance Standard Time",
    "Central European Standard Time",
    "GTB Standard Time",
    "FLE Standard Time",
    "Israel Standard Time",
    "South Africa Standard Time",
    "Russian Standard Time",
    "Arabian Standard Time",
    "Iran Standard Time",
    "Pakistan Standard Time",
    "India Standard Time",
    "Nepal Standard Time",
    "China Standard Time",
    "Singapore Standard Time",
    "Tokyo Standard Time",
    "AUS Eastern Standard Time",
    "New Zealand Standard Time",
];

#[test]
fn thirty_six_windows_zones_map_to_an_iana_zone_and_back() {
    use crate::calendar_sync::microsoft::zones;
    for windows in WINDOWS_ZONES {
        let iana = zones::iana_of(windows).unwrap_or_else(|| panic!("{windows}"));
        assert!(iana.parse::<chrono_tz::Tz>().is_ok(), "{windows} -> {iana}");
        assert_eq!(zones::windows_name(&iana), windows, "{iana}");
        assert!(zones::same_zone(windows, &iana));
        // An event Outlook wrote in that zone reads in its IANA zone.
        let mut event = single(
            "Call",
            "2026-05-04T10:00:00.0000000",
            "2026-05-04T11:00:00.0000000",
        );
        event["originalStartTimeZone"] = json!(windows);
        assert_eq!(model(&payload(event)).master.unwrap().timezone, iana);
    }
}

#[test]
fn an_all_day_event_answered_in_its_windows_zone_reads_as_its_dates() {
    // Without `Prefer: outlook.timezone="UTC"` Graph answers in the event's own zone.
    let mut day = single(
        "Holiday",
        "2026-05-04T00:00:00.0000000",
        "2026-05-05T00:00:00.0000000",
    );
    day["isAllDay"] = json!(true);
    day["start"]["timeZone"] = json!("W. Europe Standard Time");
    day["end"]["timeZone"] = json!("W. Europe Standard Time");
    let read = model(&payload(day.clone()));
    assert_eq!(read.problem, None);
    let master = read.master.unwrap();
    assert_eq!(
        (master.start.as_str(), master.end.as_str(), master.all_day),
        ("2026-05-04", "2026-05-05", true)
    );
    assert_eq!(master.timezone, "Europe/Berlin");
    // West of UTC too: the dates are the dates.
    day["start"]["timeZone"] = json!("Pacific Standard Time");
    day["end"]["timeZone"] = json!("Pacific Standard Time");
    day["originalStartTimeZone"] = json!("Pacific Standard Time");
    let master = model(&payload(day.clone())).master.unwrap();
    assert_eq!(
        (master.start.as_str(), master.end.as_str()),
        ("2026-05-04", "2026-05-05")
    );
    // Not midnight in its own zone: nothing to show.
    day["start"]["dateTime"] = json!("2026-05-04T09:00:00.0000000");
    assert_eq!(
        model(&payload(day)).problem,
        Some(ReadOnlyReason::Malformed)
    );
}

#[test]
fn the_same_meeting_link_written_with_spaces_is_no_change() {
    let (base, stored) = weekly_stored(None, None);
    let mut meeting = stored.clone();
    meeting.master["isOnlineMeeting"] = json!(true);
    meeting.master["onlineMeeting"] = json!({"joinUrl": "https://teams.example.test/j"});
    let mut base = base;
    base.master.meeting_url = Some("https://teams.example.test/j".into());
    let mut spaced = base.clone();
    spaced.master.meeting_url = Some("  https://teams.example.test/j ".into());
    spaced.master.title = "Renamed".into();
    let sent = encode(Some(&text(&meeting)), Some(&base), &spaced).unwrap();
    assert_eq!(sent.master_patch, Some(json!({"subject": "Renamed"})));
}

#[test]
fn the_version_doesnt_depend_on_the_order_graph_lists_edited_occurrences_in() {
    let (_, mut stored) = weekly_stored(None, Some(2));
    stored.occurrences[4].kind = "exception".into();
    let mut later = single(
        "Later",
        "2026-06-01T08:00:00.0000000",
        "2026-06-01T09:00:00.0000000",
    );
    later["type"] = json!("exception");
    later["changeKey"] = json!("ck-later");
    later["originalStart"] = json!(stored.occurrences[4].start);
    stored.exceptions.push(later);
    let one = codec::version(&stored, &context());
    stored.exceptions.reverse();
    assert_eq!(codec::version(&stored, &context()), one);
    // A change key that moves still changes it.
    stored.exceptions[0]["changeKey"] = json!("ck-later-2");
    assert_ne!(codec::version(&stored, &context()), one);
}
