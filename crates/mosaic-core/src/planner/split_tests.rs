//! "This and following events": cutting a recurring series at one occurrence (`split.rs`).

use super::*;

fn event(start: &str, end: &str, timezone: &str, rule: Option<&str>) -> CreateEvent {
    CreateEvent {
        title: "Standup".into(),
        description: String::new(),
        location: String::new(),
        meeting_url: None,
        participants: vec![],
        epic_id: None,
        color: None,
        // An all-day event's start is a date.
        all_day: start.len() == 10,
        start_value: start.into(),
        end_value: end.into(),
        timezone: timezone.into(),
        recurrence_rule: rule.map(Into::into),
    }
}

/// The input an editor sends to change `occurrence` and every later one without changing
/// anything: the occurrence's own times and the series' rule.
fn unchanged(series: &PlannerEvent, occurrence: &EventOccurrence) -> CreateEvent {
    CreateEvent {
        title: series.title.clone(),
        description: series.description.clone(),
        location: series.location.clone(),
        meeting_url: series.meeting_url.clone(),
        participants: series.participants.clone(),
        epic_id: series.epic_id.clone(),
        color: series.color.clone(),
        all_day: series.all_day,
        start_value: occurrence.start_value.clone(),
        end_value: occurrence.end_value.clone(),
        timezone: series.timezone.clone(),
        recurrence_rule: series.recurrence_rule.clone(),
    }
}

fn shown(store: &PlannerStore, from: &str, to: &str) -> Vec<EventOccurrence> {
    store.calendar_range(from, to).unwrap().events
}

fn times(occurrences: &[EventOccurrence]) -> Vec<(String, String)> {
    occurrences
        .iter()
        .map(|item| (item.start_value.clone(), item.end_value.clone()))
        .collect()
}

fn exceptions(store: &PlannerStore, series_id: &str) -> Vec<(String, String, Option<String>)> {
    let mut stmt = store
        .conn
        .prepare(
            "SELECT occurrence_key, action, replacement_event_id FROM event_exceptions
             WHERE series_id = ?1 ORDER BY occurrence_key",
        )
        .unwrap();
    stmt.query_map([series_id], |row| {
        Ok((row.get(0)?, row.get(1)?, row.get(2)?))
    })
    .unwrap()
    .collect::<std::result::Result<_, _>>()
    .unwrap()
}

fn stored(store: &PlannerStore, id: &str) -> PlannerEvent {
    store
        .list_events(true, true)
        .unwrap()
        .into_iter()
        .find(|item| item.id == id)
        .unwrap_or_else(|| {
            // A replacement isn't listed: read it directly.
            store
                .conn
                .query_row(
                    &format!(
                        "SELECT {} FROM events WHERE id = ?1",
                        calendar::EVENT_COLUMNS
                    ),
                    [id],
                    calendar::row_to_event,
                )
                .unwrap()
        })
}

fn import_all(store: &mut PlannerStore, content: &str) {
    let preview = store.preview_ical_import("file", content, "UTC").unwrap();
    let keys = preview
        .candidates
        .iter()
        .map(|candidate| candidate.key.clone())
        .collect::<Vec<_>>();
    store.import_ical(&preview, &keys, false).unwrap();
}

struct Case {
    name: &'static str,
    start: &'static str,
    end: &'static str,
    timezone: &'static str,
    rule: &'static str,
    /// The days the calendar is compared over.
    range: (&'static str, &'static str),
    /// Which occurrence in the range (counted from 0) the series is cut at.
    at: usize,
    /// The original's rule afterwards, and the new series'.
    original: &'static str,
    continued: &'static str,
}

const CASES: &[Case] = &[
    Case {
        name: "weekly, timed, across the start of summer time",
        start: "2026-03-02T08:00:00Z",
        end: "2026-03-02T08:30:00Z",
        timezone: "Europe/Zurich",
        rule: "FREQ=WEEKLY",
        range: ("2026-03-01", "2026-05-31"),
        at: 4,
        original: "FREQ=WEEKLY;UNTIL=20260323",
        continued: "FREQ=WEEKLY",
    },
    Case {
        name: "weekly, timed, across the end of summer time",
        start: "2026-10-05T16:00:00Z",
        end: "2026-10-05T17:00:00Z",
        timezone: "America/New_York",
        rule: "FREQ=WEEKLY",
        range: ("2026-10-01", "2026-12-15"),
        at: 5,
        original: "FREQ=WEEKLY;UNTIL=20261102",
        continued: "FREQ=WEEKLY",
    },
    Case {
        name: "every 2 weeks keeps the chosen occurrence's phase",
        start: "2026-01-05T09:00:00Z",
        end: "2026-01-05T10:00:00Z",
        timezone: "UTC",
        rule: "FREQ=WEEKLY;INTERVAL=2",
        range: ("2026-01-01", "2026-06-30"),
        at: 3,
        original: "FREQ=WEEKLY;INTERVAL=2;UNTIL=20260202",
        continued: "FREQ=WEEKLY;INTERVAL=2",
    },
    Case {
        name: "every 2 weeks on two weekdays, cut at the second weekday of a week",
        start: "2026-01-05T09:00:00Z",
        end: "2026-01-05T10:00:00Z",
        timezone: "Europe/Zurich",
        rule: "FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,WE",
        range: ("2026-01-01", "2026-04-30"),
        at: 5,
        original: "FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,WE;UNTIL=20260202",
        continued: "FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,WE",
    },
    Case {
        name: "weekdays, cut mid-week",
        start: "2026-04-06T07:00:00Z",
        end: "2026-04-06T07:15:00Z",
        timezone: "Europe/Zurich",
        rule: "FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR",
        range: ("2026-04-01", "2026-05-15"),
        at: 7,
        original: "FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR;UNTIL=20260414",
        continued: "FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR",
    },
    Case {
        name: "every 3 days",
        start: "2026-04-01T18:00:00Z",
        end: "2026-04-01T19:00:00Z",
        timezone: "Asia/Tokyo",
        rule: "FREQ=DAILY;INTERVAL=3",
        range: ("2026-04-01", "2026-05-31"),
        at: 6,
        original: "FREQ=DAILY;INTERVAL=3;UNTIL=20260417",
        continued: "FREQ=DAILY;INTERVAL=3",
    },
    Case {
        name: "all-day, last day of every month",
        start: "2026-01-31",
        end: "2026-02-01",
        timezone: "Europe/Zurich",
        rule: "FREQ=MONTHLY;BYMONTHDAY=-1",
        range: ("2026-01-01", "2026-12-31"),
        at: 2,
        original: "FREQ=MONTHLY;BYMONTHDAY=-1;UNTIL=20260228",
        continued: "FREQ=MONTHLY;BYMONTHDAY=-1",
    },
    Case {
        name: "the 15th and 30th of every second month",
        start: "2026-01-15T12:00:00Z",
        end: "2026-01-15T13:00:00Z",
        timezone: "UTC",
        rule: "FREQ=MONTHLY;INTERVAL=2;BYMONTHDAY=15,30",
        range: ("2026-01-01", "2026-12-31"),
        at: 3,
        original: "FREQ=MONTHLY;INTERVAL=2;BYMONTHDAY=15,30;UNTIL=20260315",
        continued: "FREQ=MONTHLY;INTERVAL=2;BYMONTHDAY=15,30",
    },
    Case {
        name: "monthly on the 31st skips short months on both sides",
        start: "2026-01-31",
        end: "2026-02-01",
        timezone: "UTC",
        rule: "FREQ=MONTHLY",
        range: ("2026-01-01", "2026-12-31"),
        at: 2,
        original: "FREQ=MONTHLY;UNTIL=20260331",
        continued: "FREQ=MONTHLY",
    },
    Case {
        name: "first Monday of the month (BYSETPOS)",
        start: "2026-01-05T15:00:00Z",
        end: "2026-01-05T16:00:00Z",
        timezone: "America/New_York",
        rule: "FREQ=MONTHLY;BYDAY=MO;BYSETPOS=1",
        range: ("2026-01-01", "2026-12-31"),
        at: 4,
        original: "FREQ=MONTHLY;BYDAY=MO;BYSETPOS=1;UNTIL=20260406",
        continued: "FREQ=MONTHLY;BYDAY=MO;BYSETPOS=1",
    },
    Case {
        name: "second Tuesday of every second month",
        start: "2026-01-13",
        end: "2026-01-14",
        timezone: "Europe/Zurich",
        rule: "FREQ=MONTHLY;INTERVAL=2;BYDAY=2TU",
        range: ("2026-01-01", "2026-12-31"),
        at: 2,
        original: "FREQ=MONTHLY;INTERVAL=2;BYDAY=2TU;UNTIL=20260310",
        continued: "FREQ=MONTHLY;INTERVAL=2;BYDAY=2TU",
    },
    Case {
        name: "every second year, all-day",
        start: "2022-06-10",
        end: "2022-06-11",
        timezone: "UTC",
        rule: "FREQ=YEARLY;INTERVAL=2",
        range: ("2026-01-01", "2026-12-31"),
        at: 0,
        original: "FREQ=YEARLY;INTERVAL=2;UNTIL=20240610",
        continued: "FREQ=YEARLY;INTERVAL=2",
    },
    Case {
        name: "a count leaves the original its occurrences and the rest to the new series",
        start: "2026-04-01T07:00:00Z",
        end: "2026-04-01T08:00:00Z",
        timezone: "Europe/Zurich",
        rule: "FREQ=DAILY;COUNT=10",
        range: ("2026-04-01", "2026-04-30"),
        at: 3,
        original: "FREQ=DAILY;UNTIL=20260403",
        continued: "FREQ=DAILY;COUNT=7",
    },
    Case {
        name: "a count on a rule only the RFC engine reads",
        start: "2026-01-30T10:00:00Z",
        end: "2026-01-30T11:00:00Z",
        timezone: "UTC",
        rule: "FREQ=MONTHLY;BYDAY=-1FR;COUNT=6",
        range: ("2026-01-01", "2026-12-31"),
        at: 2,
        original: "FREQ=MONTHLY;BYDAY=-1FR;UNTIL=20260227",
        continued: "FREQ=MONTHLY;BYDAY=-1FR;COUNT=4",
    },
    Case {
        name: "an end date stays the new series' end date",
        start: "2026-04-06T07:00:00Z",
        end: "2026-04-06T07:30:00Z",
        timezone: "Europe/Zurich",
        rule: "FREQ=WEEKLY;UNTIL=20260630",
        range: ("2026-04-01", "2026-07-31"),
        at: 2,
        original: "FREQ=WEEKLY;UNTIL=20260413",
        continued: "FREQ=WEEKLY;UNTIL=20260630",
    },
    Case {
        name: "an end written as a UTC instant",
        start: "2026-04-06T07:00:00Z",
        end: "2026-04-06T07:30:00Z",
        timezone: "Europe/Zurich",
        rule: "FREQ=DAILY;UNTIL=20260420T070000Z",
        range: ("2026-04-01", "2026-04-30"),
        at: 9,
        original: "FREQ=DAILY;UNTIL=20260414",
        continued: "FREQ=DAILY;UNTIL=20260420T070000Z",
    },
    Case {
        name: "a rule repeating within the day ends at an instant",
        start: "2026-04-06T00:00:00Z",
        end: "2026-04-06T01:00:00Z",
        timezone: "UTC",
        rule: "FREQ=HOURLY;INTERVAL=6;COUNT=12",
        range: ("2026-04-06", "2026-04-10"),
        at: 6,
        original: "FREQ=HOURLY;INTERVAL=6;UNTIL=20260407T060000Z",
        continued: "FREQ=HOURLY;INTERVAL=6;COUNT=6",
    },
];

#[test]
fn a_split_keeps_every_occurrence_once_at_the_same_time_and_in_phase() {
    for case in CASES {
        let mut store = PlannerStore::in_memory().unwrap();
        let series = store
            .create_event(event(case.start, case.end, case.timezone, Some(case.rule)))
            .unwrap();
        let (from, to) = case.range;
        let before = shown(&store, from, to);
        assert!(before.len() > case.at, "{}: {before:?}", case.name);
        let chosen = &before[case.at];

        let continued = store
            .replace_event_following(
                &series.id,
                series.revision,
                &chosen.occurrence_key,
                unchanged(&series, chosen),
            )
            .unwrap_or_else(|error| panic!("{}: {error}", case.name));

        assert_ne!(continued.id, series.id, "{}", case.name);
        assert_eq!(continued.series_id, None, "{}", case.name);
        let original = stored(&store, &series.id);
        assert_eq!(
            original.recurrence_rule.as_deref(),
            Some(case.original),
            "{}",
            case.name
        );
        assert_eq!(original.revision, series.revision + 1, "{}", case.name);
        assert_eq!(
            (&original.start_value, &original.end_value),
            (&series.start_value, &series.end_value),
            "{}",
            case.name
        );
        assert_eq!(
            continued.recurrence_rule.as_deref(),
            Some(case.continued),
            "{}",
            case.name
        );
        assert_eq!(continued.start_value, chosen.start_value, "{}", case.name);

        let after = shown(&store, from, to);
        assert_eq!(times(&after), times(&before), "{}", case.name);
        for (index, occurrence) in after.iter().enumerate() {
            let owner = if index < case.at {
                &series.id
            } else {
                &continued.id
            };
            assert_eq!(
                &occurrence.series_id, owner,
                "{}: occurrence {index} {occurrence:?}",
                case.name
            );
        }
        // Nothing appears or goes missing after the range either.
        let later = (
            chrono::NaiveDate::parse_from_str(to, "%Y-%m-%d").unwrap() + chrono::Days::new(1),
            chrono::NaiveDate::parse_from_str(to, "%Y-%m-%d").unwrap() + chrono::Days::new(371),
        );
        let later = shown(&store, &later.0.to_string(), &later.1.to_string());
        assert!(
            later.iter().all(|item| item.series_id == continued.id),
            "{}: the original shows after its end: {later:?}",
            case.name
        );
    }
}

#[test]
fn a_split_exports_as_two_events_that_import_back_to_the_same_occurrences() {
    for case in CASES {
        let mut store = PlannerStore::in_memory().unwrap();
        let series = store
            .create_event(event(case.start, case.end, case.timezone, Some(case.rule)))
            .unwrap();
        let (from, to) = case.range;
        let chosen = shown(&store, from, to).remove(case.at);
        let continued = store
            .replace_event_following(
                &series.id,
                series.revision,
                &chosen.occurrence_key,
                unchanged(&series, &chosen),
            )
            .unwrap();

        let exported = store.export_ical().unwrap();
        let unfolded = exported.replace("\r\n ", "");
        let uids = unfolded
            .split("\r\n")
            .filter(|line| line.starts_with("UID:"))
            .collect::<Vec<_>>();
        assert_eq!(
            uids,
            [
                format!("UID:mosaic-{}@local", series.id),
                format!("UID:mosaic-{}@local", continued.id)
            ],
            "{}",
            case.name
        );
        // RFC 5545 3.3.10: the end is a DATE for an all-day series, a UTC date-time otherwise.
        let until = unfolded
            .split("\r\n")
            .find(|line| line.starts_with("RRULE:"))
            .and_then(|line| line.split(';').find_map(|part| part.strip_prefix("UNTIL=")))
            .unwrap_or_else(|| panic!("{}: {unfolded}", case.name));
        if series.all_day {
            assert_eq!(until.len(), 8, "{}: {until}", case.name);
        } else {
            assert!(
                until.len() == 16 && until.ends_with('Z'),
                "{}: {until}",
                case.name
            );
        }

        let mut copy = PlannerStore::in_memory().unwrap();
        import_all(&mut copy, &exported);
        assert_eq!(copy.list_events(false, false).unwrap().len(), 2);
        assert_eq!(
            times(&shown(&copy, from, to)),
            times(&shown(&store, from, to)),
            "{}",
            case.name
        );
    }
}

/// A weekly Monday 09:00 Zurich standup from 2 March 2026, across the start of summer time.
fn standup(store: &mut PlannerStore) -> PlannerEvent {
    store
        .create_event(event(
            "2026-03-02T08:00:00Z",
            "2026-03-02T08:30:00Z",
            "Europe/Zurich",
            Some("FREQ=WEEKLY"),
        ))
        .unwrap()
}

#[test]
fn an_edit_applies_from_the_chosen_occurrence_on_at_the_new_local_time() {
    let mut store = PlannerStore::in_memory().unwrap();
    let first_epic = store
        .create_epic(CreateEpic {
            title: "Team".into(),
            description: String::new(),
            color: "#5b8def".into(),
        })
        .unwrap();
    let series = standup(&mut store);
    // The third occurrence (16 March) moves to 14:00 with a new title, place, epic and color.
    let mut input = event(
        "2026-03-16T13:00:00Z",
        "2026-03-16T14:00:00Z",
        "Europe/Zurich",
        Some("FREQ=WEEKLY"),
    );
    input.title = "Afternoon standup".into();
    input.location = "Room 2".into();
    input.epic_id = Some(first_epic.id.clone());
    input.color = Some("#ff8800".into());
    let continued = store
        .replace_event_following(&series.id, series.revision, "2026-03-16", input)
        .unwrap();

    let after = shown(&store, "2026-03-01", "2026-04-12");
    let summary = after
        .iter()
        .map(|item| {
            (
                item.title.as_str(),
                item.start_value.as_str(),
                item.series_id == continued.id,
            )
        })
        .collect::<Vec<_>>();
    assert_eq!(
        summary,
        [
            ("Standup", "2026-03-02T08:00:00.000Z", false),
            ("Standup", "2026-03-09T08:00:00.000Z", false),
            ("Afternoon standup", "2026-03-16T13:00:00.000Z", true),
            ("Afternoon standup", "2026-03-23T13:00:00.000Z", true),
            // 14:00 in Zurich is 12:00 UTC once summer time starts.
            ("Afternoon standup", "2026-03-30T12:00:00.000Z", true),
            ("Afternoon standup", "2026-04-06T12:00:00.000Z", true),
        ]
    );
    assert!(after[2..].iter().all(|item| {
        item.location == "Room 2"
            && item.epic_id.as_deref() == Some(first_epic.id.as_str())
            && item.color.as_deref() == Some("#ff8800")
    }));
    assert!(
        after[..2]
            .iter()
            .all(|item| item.location.is_empty() && item.epic_id.is_none())
    );
}

#[test]
fn a_new_rule_is_taken_as_written_from_the_chosen_occurrence() {
    let mut store = PlannerStore::in_memory().unwrap();
    let series = store
        .create_event(event(
            "2026-04-01T07:00:00Z",
            "2026-04-01T08:00:00Z",
            "Europe/Zurich",
            Some("FREQ=DAILY;COUNT=10"),
        ))
        .unwrap();
    // A different count is the caller's own: five more, every second day.
    let mut input = event(
        "2026-04-04T07:00:00Z",
        "2026-04-04T08:00:00Z",
        "Europe/Zurich",
        Some("FREQ=DAILY;INTERVAL=2;COUNT=5"),
    );
    input.title = "Every other day".into();
    let continued = store
        .replace_event_following(&series.id, series.revision, "2026-04-04", input)
        .unwrap();
    assert_eq!(
        continued.recurrence_rule.as_deref(),
        Some("FREQ=DAILY;INTERVAL=2;COUNT=5")
    );
    let days = shown(&store, "2026-04-01", "2026-04-30")
        .into_iter()
        .map(|item| item.start_value[..10].to_string())
        .collect::<Vec<_>>();
    assert_eq!(
        days,
        [
            "2026-04-01",
            "2026-04-02",
            "2026-04-03",
            "2026-04-04",
            "2026-04-06",
            "2026-04-08",
            "2026-04-10",
            "2026-04-12"
        ]
    );

    // No rule at all: the chosen occurrence becomes a single event and the later ones go.
    let mut store = PlannerStore::in_memory().unwrap();
    let series = standup(&mut store);
    let once = store
        .replace_event_following(
            &series.id,
            series.revision,
            "2026-03-16",
            event(
                "2026-03-16T08:00:00Z",
                "2026-03-16T08:30:00Z",
                "Europe/Zurich",
                None,
            ),
        )
        .unwrap();
    assert_eq!(once.recurrence_rule, None);
    let after = shown(&store, "2026-03-01", "2026-06-30");
    assert_eq!(after.len(), 3, "{after:?}");
    assert!(!after[2].recurring);
}

/// A daily 09:00 Zurich series from 6 April 2026 with: the 7th cancelled, the 8th moved to the
/// afternoon, the 10th (the one the tests cut at) retitled, the 12th cancelled and the 13th moved
/// to the evening.
fn daily_with_exceptions(store: &mut PlannerStore) -> PlannerEvent {
    let series = store
        .create_event(event(
            "2026-04-06T07:00:00Z",
            "2026-04-06T07:30:00Z",
            "Europe/Zurich",
            Some("FREQ=DAILY"),
        ))
        .unwrap();
    let revision = |store: &PlannerStore| stored(store, &series.id).revision;
    let at = revision(store);
    store
        .cancel_event_occurrence(&series.id, at, "2026-04-07")
        .unwrap();
    for (key, start, end, title) in [
        (
            "2026-04-08",
            "2026-04-08T13:00:00Z",
            "2026-04-08T13:30:00Z",
            "Moved before",
        ),
        (
            "2026-04-10",
            "2026-04-10T07:00:00Z",
            "2026-04-10T07:30:00Z",
            "Retitled",
        ),
        (
            "2026-04-13",
            "2026-04-13T17:00:00Z",
            "2026-04-13T17:30:00Z",
            "Moved after",
        ),
    ] {
        let mut input = event(start, end, "Europe/Zurich", None);
        input.title = title.into();
        let at = revision(store);
        store
            .replace_event_occurrence(&series.id, at, key, input)
            .unwrap();
    }
    let at = revision(store);
    store
        .cancel_event_occurrence(&series.id, at, "2026-04-12")
        .unwrap();
    stored(store, &series.id)
}

fn titles_by_day(store: &PlannerStore, from: &str, to: &str) -> Vec<(String, String)> {
    shown(store, from, to)
        .into_iter()
        .map(|item| (item.start_value[..16].to_string(), item.title))
        .collect()
}

#[test]
fn cancelled_and_edited_occurrences_from_the_cut_on_move_to_the_new_series() {
    let mut store = PlannerStore::in_memory().unwrap();
    let series = daily_with_exceptions(&mut store);
    let before = exceptions(&store, &series.id);
    let replacement = |key: &str| {
        before
            .iter()
            .find(|(found, _, _)| found == key)
            .and_then(|(_, _, id)| id.clone())
            .unwrap()
    };
    let (kept, superseded, moved) = (
        replacement("2026-04-08"),
        replacement("2026-04-10"),
        replacement("2026-04-13"),
    );

    // From the 10th on the standup is at 11:00 (two hours later), same days.
    let mut input = event(
        "2026-04-10T09:00:00Z",
        "2026-04-10T09:30:00Z",
        "Europe/Zurich",
        Some("FREQ=DAILY"),
    );
    input.title = "Late standup".into();
    let continued = store
        .replace_event_following(&series.id, series.revision, "2026-04-10", input)
        .unwrap();

    assert_eq!(
        exceptions(&store, &series.id),
        [
            ("2026-04-07".to_string(), "cancelled".to_string(), None),
            (
                "2026-04-08".to_string(),
                "replaced".to_string(),
                Some(kept.clone())
            ),
        ]
    );
    assert_eq!(
        exceptions(&store, &continued.id),
        [
            ("2026-04-12".to_string(), "cancelled".to_string(), None),
            (
                "2026-04-13".to_string(),
                "replaced".to_string(),
                Some(moved.clone())
            ),
        ]
    );
    // An occurrence the person moved themselves stays where they put it, now under the new series.
    let moved = stored(&store, &moved);
    assert_eq!(moved.series_id.as_deref(), Some(continued.id.as_str()));
    assert_eq!(moved.start_value, "2026-04-13T17:00:00.000Z");
    assert_eq!(moved.trashed_at, None);
    assert_eq!(
        stored(&store, &kept).series_id.as_deref(),
        Some(series.id.as_str())
    );
    // The edit replaces what the chosen occurrence itself had been changed to.
    assert!(stored(&store, &superseded).trashed_at.is_some());

    assert_eq!(
        titles_by_day(&store, "2026-04-06", "2026-04-14"),
        [
            ("2026-04-06T07:00".to_string(), "Standup".to_string()),
            ("2026-04-08T13:00".to_string(), "Moved before".to_string()),
            ("2026-04-09T07:00".to_string(), "Standup".to_string()),
            ("2026-04-10T09:00".to_string(), "Late standup".to_string()),
            ("2026-04-11T09:00".to_string(), "Late standup".to_string()),
            ("2026-04-13T17:00".to_string(), "Moved after".to_string()),
            ("2026-04-14T09:00".to_string(), "Late standup".to_string()),
        ]
    );
    // The moved occurrence still edits and cancels through its key, in the new series.
    let again = shown(&store, "2026-04-13", "2026-04-13").remove(0);
    assert_eq!(
        (again.series_id.as_str(), again.occurrence_key.as_str()),
        (continued.id.as_str(), "2026-04-13")
    );
    store
        .cancel_event_occurrence(&continued.id, continued.revision, "2026-04-13")
        .unwrap();
    assert!(shown(&store, "2026-04-13", "2026-04-13").is_empty());
}

#[test]
fn moved_exceptions_follow_a_change_of_day() {
    let mut store = PlannerStore::in_memory().unwrap();
    let series = daily_with_exceptions(&mut store);
    // The 10th and every later one move a day later: every second day from the 11th.
    let continued = store
        .replace_event_following(
            &series.id,
            series.revision,
            "2026-04-10",
            event(
                "2026-04-11T07:00:00Z",
                "2026-04-11T07:30:00Z",
                "Europe/Zurich",
                Some("FREQ=DAILY;INTERVAL=2"),
            ),
        )
        .unwrap();
    // The 12th was two days after the cut: its cancellation is two days after the new start. The
    // 13th was three days after, where a rule of every second day has no occurrence: dropped.
    assert_eq!(
        exceptions(&store, &continued.id),
        [("2026-04-13".to_string(), "cancelled".to_string(), None)]
    );
    assert_eq!(exceptions(&store, &series.id).len(), 2);
    let trashed = store
        .conn
        .query_row(
            "SELECT COUNT(*) FROM events WHERE title = 'Moved after' AND trashed_at IS NOT NULL",
            [],
            |row| row.get::<_, i64>(0),
        )
        .unwrap();
    assert_eq!(
        trashed, 1,
        "a dropped edit goes to Trash with its occurrence"
    );
    assert_eq!(
        titles_by_day(&store, "2026-04-09", "2026-04-17"),
        [
            ("2026-04-09T07:00".to_string(), "Standup".to_string()),
            ("2026-04-11T07:00".to_string(), "Standup".to_string()),
            ("2026-04-15T07:00".to_string(), "Standup".to_string()),
            ("2026-04-17T07:00".to_string(), "Standup".to_string()),
        ]
    );
}

#[test]
fn deleting_this_and_following_only_ends_the_series() {
    let mut store = PlannerStore::in_memory().unwrap();
    let series = daily_with_exceptions(&mut store);
    let events_before = store.summary().unwrap().events;
    let ended = store
        .cancel_event_following(&series.id, series.revision, "2026-04-10")
        .unwrap();
    assert_eq!(ended.id, series.id);
    assert_eq!(ended.revision, series.revision + 1);
    assert_eq!(
        ended.recurrence_rule.as_deref(),
        Some("FREQ=DAILY;UNTIL=20260409")
    );
    assert_eq!(store.summary().unwrap().events, events_before);
    assert_eq!(store.list_events(false, false).unwrap().len(), 1);
    let left = exceptions(&store, &series.id);
    assert_eq!(
        left.iter()
            .map(|(key, _, _)| key.as_str())
            .collect::<Vec<_>>(),
        ["2026-04-07", "2026-04-08"]
    );
    for title in ["Retitled", "Moved after"] {
        let trashed: bool = store
            .conn
            .query_row(
                "SELECT trashed_at IS NOT NULL FROM events WHERE title = ?1",
                [title],
                |row| row.get(0),
            )
            .unwrap();
        assert!(trashed, "{title}");
    }
    assert_eq!(
        titles_by_day(&store, "2026-04-01", "2026-05-31"),
        [
            ("2026-04-06T07:00".to_string(), "Standup".to_string()),
            ("2026-04-08T13:00".to_string(), "Moved before".to_string()),
            ("2026-04-09T07:00".to_string(), "Standup".to_string()),
        ]
    );
    let exported = store.export_ical().unwrap();
    assert_eq!(exported.matches("UID:").count(), 2, "{exported}");
    assert!(
        exported.contains("RRULE:FREQ=DAILY;UNTIL=20260409T215959Z"),
        "{exported}"
    );
}

#[test]
fn the_first_occurrence_changes_or_archives_the_entire_series() {
    let mut store = PlannerStore::in_memory().unwrap();
    let series = standup(&mut store);
    let mut input = event(
        "2026-03-02T09:00:00Z",
        "2026-03-02T09:30:00Z",
        "Europe/Zurich",
        Some("FREQ=WEEKLY;COUNT=4"),
    );
    input.title = "Later".into();
    let updated = store
        .replace_event_following(&series.id, series.revision, "2026-03-02", input)
        .unwrap();
    assert_eq!(updated.id, series.id);
    assert_eq!(updated.revision, series.revision + 1);
    assert_eq!(
        updated.recurrence_rule.as_deref(),
        Some("FREQ=WEEKLY;COUNT=4")
    );
    assert_eq!(store.list_events(true, true).unwrap().len(), 1);
    assert_eq!(store.summary().unwrap().events, 1);
    let actions = store
        .activity("event", &series.id)
        .unwrap()
        .into_iter()
        .map(|entry| entry.action)
        .collect::<Vec<_>>();
    assert_eq!(actions, ["created", "updated"]);

    let archived = store
        .cancel_event_following(&series.id, updated.revision, "2026-03-02")
        .unwrap();
    assert_eq!(archived.id, series.id);
    assert!(archived.archived_at.is_some());
    assert_eq!(
        archived.recurrence_rule.as_deref(),
        Some("FREQ=WEEKLY;COUNT=4")
    );
    assert!(shown(&store, "2026-03-01", "2026-04-30").is_empty());
}

#[test]
fn a_series_with_nothing_left_to_show_before_the_cut_is_changed_whole() {
    let mut store = PlannerStore::in_memory().unwrap();
    let series = store
        .create_event(event(
            "2026-04-06T07:00:00Z",
            "2026-04-06T07:30:00Z",
            "Europe/Zurich",
            Some("FREQ=DAILY;COUNT=6"),
        ))
        .unwrap();
    let mut revision = series.revision;
    for key in ["2026-04-06", "2026-04-07", "2026-04-10"] {
        revision = store
            .cancel_event_occurrence(&series.id, revision, key)
            .unwrap()
            .revision;
    }
    let mut input = event(
        "2026-04-08T08:00:00Z",
        "2026-04-08T08:30:00Z",
        "Europe/Zurich",
        Some("FREQ=DAILY;COUNT=6"),
    );
    input.title = "Later".into();
    let updated = store
        .replace_event_following(&series.id, revision, "2026-04-08", input)
        .unwrap();
    // No empty series is left behind: the same event now starts at the chosen occurrence, with
    // what is left of its count.
    assert_eq!(updated.id, series.id);
    assert_eq!(store.list_events(true, true).unwrap().len(), 1);
    assert_eq!(updated.start_value, "2026-04-08T08:00:00.000Z");
    assert_eq!(
        updated.recurrence_rule.as_deref(),
        Some("FREQ=DAILY;COUNT=4")
    );
    assert_eq!(
        exceptions(&store, &series.id),
        [("2026-04-10".to_string(), "cancelled".to_string(), None)]
    );
    assert_eq!(
        titles_by_day(&store, "2026-04-01", "2026-04-30"),
        [
            ("2026-04-08T08:00".to_string(), "Later".to_string()),
            ("2026-04-09T08:00".to_string(), "Later".to_string()),
            ("2026-04-11T08:00".to_string(), "Later".to_string()),
        ]
    );

    // With the 8th still showing, deleting from the 9th on only ends the series.
    let archived = store
        .cancel_event_following(&series.id, updated.revision, "2026-04-09")
        .unwrap();
    assert_eq!(archived.archived_at, None, "the 8th still shows before it");
    assert_eq!(
        archived.recurrence_rule.as_deref(),
        Some("FREQ=DAILY;UNTIL=20260408")
    );

    let mut store = PlannerStore::in_memory().unwrap();
    let series = standup(&mut store);
    let cancelled = store
        .cancel_event_occurrence(&series.id, series.revision, "2026-03-02")
        .unwrap();
    let archived = store
        .cancel_event_following(&series.id, cancelled.revision, "2026-03-09")
        .unwrap();
    assert!(archived.archived_at.is_some());
}

/// Edits one occurrence of `series` alone, giving it `title` and the times `start` to `end`.
fn edit_alone(store: &mut PlannerStore, series: &str, key: &str, title: &str, times: (&str, &str)) {
    let mut input = event(times.0, times.1, "Europe/Zurich", None);
    input.title = title.into();
    let revision = stored(store, series).revision;
    store
        .replace_event_occurrence(series, revision, key, input)
        .unwrap();
}

fn cancel_alone(store: &mut PlannerStore, series: &str, key: &str) {
    let revision = stored(store, series).revision;
    store
        .cancel_event_occurrence(series, revision, key)
        .unwrap();
}

fn daily(store: &mut PlannerStore) -> PlannerEvent {
    store
        .create_event(event(
            "2026-04-06T07:00:00Z",
            "2026-04-06T07:30:00Z",
            "Europe/Zurich",
            Some("FREQ=DAILY"),
        ))
        .unwrap()
}

fn is_trashed(store: &PlannerStore, title: &str) -> bool {
    store
        .conn
        .query_row(
            "SELECT trashed_at IS NOT NULL FROM events WHERE title = ?1",
            [title],
            |row| row.get(0),
        )
        .unwrap()
}

/// The series' exceptions as (key, action, the replacement's title).
fn exceptions_by_title(store: &PlannerStore, series_id: &str) -> Vec<(String, String, String)> {
    exceptions(store, series_id)
        .into_iter()
        .map(|(key, action, replacement)| {
            let title = replacement.map(|id| stored(store, &id).title);
            (key, action, title.unwrap_or_default())
        })
        .collect()
}

fn following(
    store: &mut PlannerStore,
    series: &str,
    key: &str,
    input: CreateEvent,
) -> PlannerEvent {
    let revision = stored(store, series).revision;
    store
        .replace_event_following(series, revision, key, input)
        .unwrap()
}

fn later(start: &str, end: &str, rule: &str) -> CreateEvent {
    let mut input = event(start, end, "Europe/Zurich", Some(rule));
    input.title = "Later".into();
    input
}

fn owned(rows: &[(&str, &str)]) -> Vec<(String, String)> {
    rows.iter()
        .map(|(a, b)| (a.to_string(), b.to_string()))
        .collect()
}

fn owned3(rows: &[(&str, &str, &str)]) -> Vec<(String, String, String)> {
    rows.iter()
        .map(|(a, b, c)| (a.to_string(), b.to_string(), c.to_string()))
        .collect()
}

#[test]
fn an_earlier_edit_of_the_first_occurrence_gives_way_to_a_change_from_it_on() {
    let mut store = PlannerStore::in_memory().unwrap();
    let series = standup(&mut store);
    edit_alone(
        &mut store,
        &series.id,
        "2026-03-02",
        "Once",
        ("2026-03-02T10:00:00Z", "2026-03-02T10:30:00Z"),
    );
    let updated = following(
        &mut store,
        &series.id,
        "2026-03-02",
        later(
            "2026-03-02T09:00:00Z",
            "2026-03-02T09:30:00Z",
            "FREQ=WEEKLY",
        ),
    );
    assert_eq!(updated.id, series.id, "the entire series, in place");
    // The day that was chosen shows the change like every later one, not its older edit.
    assert_eq!(
        titles_by_day(&store, "2026-03-01", "2026-03-17"),
        owned(&[
            ("2026-03-02T09:00", "Later"),
            ("2026-03-09T09:00", "Later"),
            ("2026-03-16T09:00", "Later"),
        ])
    );
    assert_eq!(exceptions(&store, &series.id), []);
    assert!(is_trashed(&store, "Once"), "the older edit goes to Trash");
    assert_eq!(store.list_events(false, false).unwrap().len(), 1);
}

#[test]
fn later_exceptions_follow_a_change_of_day_from_the_first_occurrence() {
    // A day later, at the same pace: every exception moves a day with its occurrence, and none
    // lands on its neighbour's.
    let mut store = PlannerStore::in_memory().unwrap();
    let series = daily(&mut store);
    cancel_alone(&mut store, &series.id, "2026-04-08");
    edit_alone(
        &mut store,
        &series.id,
        "2026-04-09",
        "First edit",
        ("2026-04-09T07:00:00Z", "2026-04-09T07:30:00Z"),
    );
    edit_alone(
        &mut store,
        &series.id,
        "2026-04-10",
        "Second edit",
        ("2026-04-10T13:00:00Z", "2026-04-10T13:30:00Z"),
    );
    let updated = following(
        &mut store,
        &series.id,
        "2026-04-06",
        later("2026-04-07T08:00:00Z", "2026-04-07T08:30:00Z", "FREQ=DAILY"),
    );
    assert_eq!(updated.id, series.id);
    assert_eq!(
        exceptions_by_title(&store, &series.id),
        owned3(&[
            ("2026-04-09", "cancelled", ""),
            ("2026-04-10", "replaced", "First edit"),
            ("2026-04-11", "replaced", "Second edit"),
        ])
    );
    // An edited occurrence keeps the times it was given.
    assert_eq!(
        titles_by_day(&store, "2026-04-01", "2026-04-12"),
        owned(&[
            ("2026-04-07T08:00", "Later"),
            ("2026-04-08T08:00", "Later"),
            ("2026-04-09T07:00", "First edit"),
            ("2026-04-10T13:00", "Second edit"),
            ("2026-04-12T08:00", "Later"),
        ])
    );

    // A day later and every second day: an exception whose place the new rule doesn't have is
    // dropped, as from any other occurrence.
    let mut store = PlannerStore::in_memory().unwrap();
    let series = daily(&mut store);
    cancel_alone(&mut store, &series.id, "2026-04-08");
    edit_alone(
        &mut store,
        &series.id,
        "2026-04-10",
        "Kept",
        ("2026-04-10T13:00:00Z", "2026-04-10T13:30:00Z"),
    );
    edit_alone(
        &mut store,
        &series.id,
        "2026-04-11",
        "No place",
        ("2026-04-11T07:00:00Z", "2026-04-11T07:30:00Z"),
    );
    following(
        &mut store,
        &series.id,
        "2026-04-06",
        later(
            "2026-04-07T08:00:00Z",
            "2026-04-07T08:30:00Z",
            "FREQ=DAILY;INTERVAL=2",
        ),
    );
    assert_eq!(
        exceptions_by_title(&store, &series.id),
        owned3(&[
            ("2026-04-09", "cancelled", ""),
            ("2026-04-11", "replaced", "Kept"),
        ])
    );
    assert!(is_trashed(&store, "No place"));
    assert!(!is_trashed(&store, "Kept"));
    assert_eq!(
        titles_by_day(&store, "2026-04-01", "2026-04-15"),
        owned(&[
            ("2026-04-07T08:00", "Later"),
            ("2026-04-10T13:00", "Kept"),
            ("2026-04-13T08:00", "Later"),
            ("2026-04-15T08:00", "Later"),
        ])
    );
}

#[test]
fn a_series_changed_whole_after_its_cancelled_start_drops_and_moves_its_exceptions_too() {
    let mut store = PlannerStore::in_memory().unwrap();
    let series = daily(&mut store);
    cancel_alone(&mut store, &series.id, "2026-04-06");
    cancel_alone(&mut store, &series.id, "2026-04-07");
    edit_alone(
        &mut store,
        &series.id,
        "2026-04-08",
        "Once",
        ("2026-04-08T10:00:00Z", "2026-04-08T10:30:00Z"),
    );
    // The same day: the chosen occurrence's older edit gives way.
    let updated = following(
        &mut store,
        &series.id,
        "2026-04-08",
        later("2026-04-08T08:00:00Z", "2026-04-08T08:30:00Z", "FREQ=DAILY"),
    );
    assert_eq!(updated.id, series.id);
    assert_eq!(updated.start_value, "2026-04-08T08:00:00.000Z");
    assert_eq!(exceptions(&store, &series.id), []);
    assert!(is_trashed(&store, "Once"));
    assert_eq!(
        titles_by_day(&store, "2026-04-01", "2026-04-09"),
        owned(&[("2026-04-08T08:00", "Later"), ("2026-04-09T08:00", "Later")])
    );

    // Another day: later exceptions move with their occurrences.
    let mut store = PlannerStore::in_memory().unwrap();
    let series = daily(&mut store);
    cancel_alone(&mut store, &series.id, "2026-04-06");
    cancel_alone(&mut store, &series.id, "2026-04-07");
    edit_alone(
        &mut store,
        &series.id,
        "2026-04-08",
        "Once",
        ("2026-04-08T10:00:00Z", "2026-04-08T10:30:00Z"),
    );
    cancel_alone(&mut store, &series.id, "2026-04-10");
    edit_alone(
        &mut store,
        &series.id,
        "2026-04-11",
        "Retitled",
        ("2026-04-11T07:00:00Z", "2026-04-11T07:30:00Z"),
    );
    let updated = following(
        &mut store,
        &series.id,
        "2026-04-08",
        later("2026-04-09T08:00:00Z", "2026-04-09T08:30:00Z", "FREQ=DAILY"),
    );
    assert_eq!(updated.id, series.id);
    assert_eq!(
        exceptions_by_title(&store, &series.id),
        owned3(&[
            ("2026-04-11", "cancelled", ""),
            ("2026-04-12", "replaced", "Retitled"),
        ])
    );
    assert!(is_trashed(&store, "Once"));
    assert_eq!(
        titles_by_day(&store, "2026-04-01", "2026-04-13"),
        owned(&[
            ("2026-04-09T08:00", "Later"),
            ("2026-04-10T08:00", "Later"),
            ("2026-04-11T07:00", "Retitled"),
            ("2026-04-13T08:00", "Later"),
        ])
    );
}

#[test]
fn deleting_from_the_first_occurrence_archives_the_series_with_its_edits_as_entire_series_does() {
    for cancelled_start in [false, true] {
        let mut store = PlannerStore::in_memory().unwrap();
        let series = daily(&mut store);
        let first = if cancelled_start {
            cancel_alone(&mut store, &series.id, "2026-04-06");
            "2026-04-07"
        } else {
            "2026-04-06"
        };
        edit_alone(
            &mut store,
            &series.id,
            first,
            "Once",
            (&format!("{first}T10:00:00Z"), &format!("{first}T10:30:00Z")),
        );
        edit_alone(
            &mut store,
            &series.id,
            "2026-04-09",
            "Other",
            ("2026-04-09T10:00:00Z", "2026-04-09T10:30:00Z"),
        );
        let before = titles_by_day(&store, "2026-04-01", "2026-04-12");
        let kept = exceptions(&store, &series.id);
        let revision = stored(&store, &series.id).revision;
        let archived = store
            .cancel_event_following(&series.id, revision, first)
            .unwrap();
        assert!(archived.archived_at.is_some());
        // Nothing of the series shows, its edited occurrences included, and nothing is listed.
        assert_eq!(shown(&store, "2026-04-01", "2026-04-30"), []);
        assert_eq!(store.list_events(false, false).unwrap(), []);
        // As for "Entire series": the edits stay with the archived series and return with it.
        assert_eq!(exceptions(&store, &series.id), kept);
        assert!(!is_trashed(&store, "Once") && !is_trashed(&store, "Other"));
        store.restore_event(&series.id, archived.revision).unwrap();
        assert_eq!(titles_by_day(&store, "2026-04-01", "2026-04-12"), before);
    }
}

#[test]
fn an_original_left_with_one_occurrence_is_a_series_of_one_that_round_trips() {
    let mut store = PlannerStore::in_memory().unwrap();
    let series = standup(&mut store);
    let mut input = event(
        "2026-03-09T10:00:00Z",
        "2026-03-09T10:30:00Z",
        "Europe/Zurich",
        Some("FREQ=WEEKLY"),
    );
    input.title = "Moved".into();
    let continued = store
        .replace_event_following(&series.id, series.revision, "2026-03-09", input)
        .unwrap();
    let original = stored(&store, &series.id);
    assert_eq!(
        original.recurrence_rule.as_deref(),
        Some("FREQ=WEEKLY;UNTIL=20260302")
    );
    let all = shown(&store, "2026-03-01", "2026-03-31");
    assert_eq!(
        all.iter()
            .filter(|item| item.series_id == series.id)
            .count(),
        1
    );
    assert_eq!(
        all.iter()
            .filter(|item| item.series_id == continued.id)
            .count(),
        4
    );
    // Its one occurrence is still an occurrence: it can be edited or cancelled on its own.
    store
        .cancel_event_occurrence(&series.id, original.revision, "2026-03-02")
        .unwrap();
    let original = stored(&store, &series.id);
    store
        .restore_event_occurrence(&series.id, original.revision, "2026-03-02")
        .unwrap();

    let exported = store.export_ical().unwrap();
    let mut copy = PlannerStore::in_memory().unwrap();
    import_all(&mut copy, &exported);
    assert_eq!(
        times(&shown(&copy, "2026-03-01", "2026-03-31")),
        times(&shown(&store, "2026-03-01", "2026-03-31"))
    );
}

#[test]
fn a_split_with_exceptions_round_trips_through_ics() {
    let mut store = PlannerStore::in_memory().unwrap();
    let series = daily_with_exceptions(&mut store);
    let mut input = event(
        "2026-04-10T09:00:00Z",
        "2026-04-10T09:30:00Z",
        "Europe/Zurich",
        Some("FREQ=DAILY;UNTIL=20260420"),
    );
    input.title = "Late standup".into();
    let continued = store
        .replace_event_following(&series.id, series.revision, "2026-04-10", input)
        .unwrap();
    let exported = store.export_ical().unwrap().replace("\r\n ", "");
    // Each series carries its own exclusions and overrides under its own UID.
    let blocks = exported
        .split("BEGIN:VEVENT")
        .skip(1)
        .map(|block| {
            let line = |name: &str| {
                block
                    .split("\r\n")
                    .find(|line| line.starts_with(name))
                    .unwrap_or_default()
                    .to_string()
            };
            (line("UID:"), line("RECURRENCE-ID"), line("EXDATE"))
        })
        .collect::<Vec<_>>();
    let (old, new) = (
        format!("UID:mosaic-{}@local", series.id),
        format!("UID:mosaic-{}@local", continued.id),
    );
    assert_eq!(
        blocks,
        [
            (
                old.clone(),
                String::new(),
                "EXDATE;TZID=Europe/Zurich:20260407T090000".to_string()
            ),
            (
                old,
                "RECURRENCE-ID;TZID=Europe/Zurich:20260408T090000".to_string(),
                String::new()
            ),
            (
                new.clone(),
                String::new(),
                "EXDATE;TZID=Europe/Zurich:20260412T110000".to_string()
            ),
            (
                new,
                "RECURRENCE-ID;TZID=Europe/Zurich:20260413T110000".to_string(),
                String::new()
            ),
        ]
    );
    let mut copy = PlannerStore::in_memory().unwrap();
    import_all(&mut copy, &exported);
    assert_eq!(
        titles_by_day(&copy, "2026-04-01", "2026-04-30"),
        titles_by_day(&store, "2026-04-01", "2026-04-30")
    );
}

#[test]
fn an_imported_series_keeps_its_uid_and_the_new_series_gets_its_own() {
    let mut store = PlannerStore::in_memory().unwrap();
    import_all(
        &mut store,
        "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:team@example.test\r\n\
         DTSTART;TZID=Europe/Zurich:20260406T090000\r\nDTEND;TZID=Europe/Zurich:20260406T093000\r\n\
         SUMMARY:Imported\r\nRRULE:FREQ=WEEKLY\r\nEXDATE;TZID=Europe/Zurich:20260427T090000\r\n\
         END:VEVENT\r\nEND:VCALENDAR\r\n",
    );
    let series = store.list_events(false, false).unwrap().remove(0);
    let chosen = shown(&store, "2026-04-20", "2026-04-20").remove(0);
    let continued = store
        .replace_event_following(
            &series.id,
            series.revision,
            &chosen.occurrence_key,
            unchanged(&series, &chosen),
        )
        .unwrap();
    let exported = store.export_ical().unwrap();
    assert!(exported.contains("UID:team@example.test\r\n"), "{exported}");
    assert!(
        exported.contains(&format!("UID:mosaic-{}@local\r\n", continued.id)),
        "{exported}"
    );
    assert_eq!(
        exceptions(&store, &continued.id),
        [("2026-04-27".to_string(), "cancelled".to_string(), None)]
    );
    // Importing the same file again still finds its series here.
    let again = store
        .preview_ical_import(
            "file",
            "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:team@example.test\r\n\
             DTSTART;TZID=Europe/Zurich:20260406T090000\r\nDTEND;TZID=Europe/Zurich:20260406T093000\r\n\
             SUMMARY:Imported\r\nRRULE:FREQ=WEEKLY\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n",
            "UTC",
        )
        .unwrap();
    assert_eq!(again.duplicates, 1);
}

#[test]
fn a_split_is_one_change_with_one_activity_entry() {
    let mut store = PlannerStore::in_memory().unwrap();
    let series = standup(&mut store);
    store
        .conn
        .execute(
            "INSERT INTO note_links(owner_kind, owner_id, path, heading, block_id)
             VALUES ('event', ?1, 'Meetings/Standup.md', '', '')",
            [&series.id],
        )
        .unwrap();
    let (revision, entries) = (
        store.summary().unwrap().revision,
        store.activity_page(None, None, None, 100).unwrap().len(),
    );
    let chosen = shown(&store, "2026-03-16", "2026-03-16").remove(0);
    let continued = store
        .replace_event_following(
            &series.id,
            series.revision,
            &chosen.occurrence_key,
            unchanged(&series, &chosen),
        )
        .unwrap();
    assert_eq!(store.summary().unwrap().revision, revision + 1);
    let activity = store.activity_page(None, None, None, 100).unwrap();
    assert_eq!(activity.len(), entries + 1);
    let entry = &activity[0];
    assert_eq!(
        (entry.entity_id.as_str(), entry.action.as_str()),
        (series.id.as_str(), "following-replaced")
    );
    assert_eq!(
        entry.summary,
        format!(
            "Edited occurrence 2026-03-16 and every later one, which continue as event {}",
            continued.id
        )
    );
    assert_eq!(
        entry
            .changes
            .iter()
            .map(|change| change.field.as_str())
            .collect::<Vec<_>>(),
        ["recurrence_rule"]
    );
    // What hangs off the series besides its own fields goes with the new one too.
    let linked: i64 = store
        .conn
        .query_row(
            "SELECT COUNT(*) FROM note_links WHERE owner_kind = 'event' AND owner_id = ?1
             AND path = 'Meetings/Standup.md'",
            [&continued.id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(linked, 1);

    let ended = store
        .cancel_event_following(&continued.id, continued.revision, "2026-03-30")
        .unwrap();
    assert_eq!(store.summary().unwrap().revision, revision + 2);
    let activity = store.activity_page(None, None, None, 100).unwrap();
    assert_eq!(activity.len(), entries + 2);
    assert_eq!(
        (
            activity[0].entity_id.as_str(),
            activity[0].action.as_str(),
            activity[0].summary.as_str()
        ),
        (
            ended.id.as_str(),
            "following-cancelled",
            "Cancelled occurrence 2026-03-30 and every later one"
        )
    );
}

#[test]
fn a_refused_split_changes_nothing() {
    let mut store = PlannerStore::in_memory().unwrap();
    let series = daily_with_exceptions(&mut store);
    let once = store
        .create_event(event(
            "2026-04-06T07:00:00Z",
            "2026-04-06T08:00:00Z",
            "Europe/Zurich",
            None,
        ))
        .unwrap();
    let replacement = exceptions(&store, &series.id)
        .into_iter()
        .find_map(|(_, _, id)| id)
        .unwrap();
    let snapshot = |store: &PlannerStore| {
        (
            store.summary().unwrap(),
            store.list_events(true, true).unwrap(),
            exceptions(store, &series.id),
            store.activity_page(None, None, None, 100).unwrap().len(),
        )
    };
    let before = snapshot(&store);
    let good = || {
        event(
            "2026-04-10T09:00:00Z",
            "2026-04-10T09:30:00Z",
            "Europe/Zurich",
            Some("FREQ=DAILY"),
        )
    };
    let code = |result: Result<PlannerEvent>| result.unwrap_err().code();

    // A stale revision, an event that isn't there, one that doesn't repeat, a replacement, and
    // an occurrence the series doesn't have.
    assert_eq!(
        code(store.replace_event_following(&series.id, 1, "2026-04-10", good())),
        "conflict"
    );
    assert_eq!(
        code(store.replace_event_following("missing", 1, "2026-04-10", good())),
        "not_found"
    );
    assert_eq!(
        code(store.replace_event_following(&once.id, once.revision, "2026-04-06", good())),
        "invalid"
    );
    assert_eq!(
        code(store.replace_event_following(&replacement, 1, "2026-04-08", good())),
        "invalid"
    );
    assert_eq!(
        code(store.replace_event_following(&series.id, series.revision, "2026-04-05", good())),
        "invalid"
    );
    assert_eq!(
        code(store.replace_event_following(&series.id, series.revision, "soon", good())),
        "invalid"
    );
    // The new series is checked like any event, after the original was read.
    let mut untitled = good();
    untitled.title = " ".into();
    let mut never = good();
    never.recurrence_rule = Some("FREQ=DAILY;UNTIL=20260101".into());
    let mut unknown_epic = good();
    unknown_epic.epic_id = Some("missing".into());
    let mut backwards = good();
    backwards.end_value = "2026-04-10T08:00:00Z".into();
    for (input, expected) in [
        (untitled, "invalid"),
        (never, "invalid"),
        (unknown_epic, "not_found"),
        (backwards, "invalid"),
    ] {
        assert_eq!(
            code(store.replace_event_following(&series.id, series.revision, "2026-04-10", input)),
            expected
        );
    }
    assert_eq!(
        code(store.cancel_event_following(&series.id, 1, "2026-04-10")),
        "conflict"
    );
    assert_eq!(
        code(store.cancel_event_following("missing", 1, "2026-04-10")),
        "not_found"
    );
    assert_eq!(
        code(store.cancel_event_following(&once.id, once.revision, "2026-04-06")),
        "invalid"
    );
    assert_eq!(
        code(store.cancel_event_following(&series.id, series.revision, "2026-04-05")),
        "invalid"
    );
    assert_eq!(snapshot(&store), before);
}

#[test]
fn a_series_that_began_long_ago_is_cut_without_walking_its_whole_past() {
    let mut store = PlannerStore::in_memory().unwrap();
    // More daily occurrences than one expansion may return.
    let series = store
        .create_event(event(
            "1990-01-01T08:00:00Z",
            "1990-01-01T08:30:00Z",
            "UTC",
            Some("FREQ=DAILY"),
        ))
        .unwrap();
    let ended = store
        .cancel_event_following(&series.id, series.revision, "2026-04-10")
        .unwrap();
    assert_eq!(
        ended.recurrence_rule.as_deref(),
        Some("FREQ=DAILY;UNTIL=20260409")
    );
    // A sparse rule is found by looking further back.
    let sparse = store
        .create_event(event(
            "1990-06-10",
            "1990-06-11",
            "UTC",
            Some("FREQ=YEARLY;INTERVAL=12"),
        ))
        .unwrap();
    let ended = store
        .cancel_event_following(&sparse.id, sparse.revision, "2026-06-10")
        .unwrap();
    assert_eq!(
        ended.recurrence_rule.as_deref(),
        Some("FREQ=YEARLY;INTERVAL=12;UNTIL=20140610")
    );
}

#[test]
fn the_service_refuses_a_split_where_the_planner_may_not_change() {
    let dir = tempfile::tempdir().unwrap();
    let app = crate::Workspace::open(dir.path()).unwrap();
    let series = app
        .planner
        .create_event(event(
            "2026-03-02T08:00:00Z",
            "2026-03-02T08:30:00Z",
            "Europe/Zurich",
            Some("FREQ=WEEKLY"),
        ))
        .unwrap();
    let restricted = crate::Workspace::open(dir.path())
        .unwrap()
        .with_source(crate::history::Source::Agent)
        .with_change_allowlist(vec!["Daily".into()]);
    let input = || {
        event(
            "2026-03-16T08:00:00Z",
            "2026-03-16T08:30:00Z",
            "Europe/Zurich",
            Some("FREQ=WEEKLY"),
        )
    };
    assert_eq!(
        restricted
            .planner
            .replace_event_following(&series.id, series.revision, "2026-03-16", input())
            .unwrap_err()
            .code(),
        "denied"
    );
    assert_eq!(
        restricted
            .planner
            .cancel_event_following(&series.id, series.revision, "2026-03-16")
            .unwrap_err()
            .code(),
        "denied"
    );
    let continued = app
        .planner
        .replace_event_following(&series.id, series.revision, "2026-03-16", input())
        .unwrap();
    assert_ne!(continued.id, series.id);
    assert_eq!(app.planner.events(false, false).unwrap().len(), 2);
}
