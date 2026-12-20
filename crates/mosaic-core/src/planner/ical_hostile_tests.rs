//! Hostile input through every way outside data reaches the iCalendar reader and the recurrence
//! engine: an imported file, a subscribed feed, and an event row as the planner database holds it
//! (written by another version or edited by hand). Each must give a well-formed result (or a clean
//! error) without panicking, keep the good events around the bad one, and finish in bounded time.

use super::*;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::time::{Duration as StdDuration, Instant};

fn calendar(events: &str) -> String {
    format!("BEGIN:VCALENDAR\r\nVERSION:2.0\r\n{events}\r\nEND:VCALENDAR\r\n")
}

fn event(fields: &str) -> String {
    format!("BEGIN:VEVENT\r\n{fields}\r\nEND:VEVENT")
}

const GOOD: &str = "UID:good\r\nSUMMARY:Good\r\nDTSTART:20260310T090000Z\r\nDTEND:20260310T100000Z";

/// Calendar ranges a caller (the UI, MCP or the CLI) may ask for, including the extremes the
/// date parser accepts.
const RANGES: &[(&str, &str)] = &[
    ("2026-03-01", "2026-03-31"),
    ("0000-01-01", "0000-12-31"),
    ("9999-01-01", "9999-12-31"),
    ("+262142-01-01", "+262142-12-31"),
    ("-262143-01-01", "-262143-12-31"),
];

/// Hostile VEVENT bodies (and whole-document oddities), each placed next to a good event.
fn hostile_events() -> Vec<(&'static str, String)> {
    let cases: Vec<(&'static str, &str)> = vec![
        ("empty VEVENT", ""),
        (
            "missing DTSTART",
            "UID:a\r\nSUMMARY:x\r\nDTEND:20260310T100000Z",
        ),
        (
            "unknown TZID",
            "UID:a\r\nDTSTART;TZID=Mars/Olympus:20260310T090000\r\nDTEND;TZID=Mars/Olympus:20260310T100000\r\nRRULE:FREQ=DAILY",
        ),
        (
            "garbage TZID",
            "UID:a\r\nDTSTART;TZID=\"//\u{0};;\":20260310T090000\r\nDTEND;TZID=/////:20260310T100000\r\nRRULE:FREQ=WEEKLY",
        ),
        (
            "empty TZID",
            "UID:a\r\nDTSTART;TZID=:20260310T090000\r\nDURATION:PT1H\r\nRRULE:FREQ=DAILY;COUNT=3",
        ),
        (
            "DTSTART too short",
            "UID:a\r\nDTSTART:2026031\r\nDURATION:P1D",
        ),
        (
            "DTSTART too long",
            "UID:a\r\nDTSTART:20260310T0900000Z\r\nDURATION:PT1H",
        ),
        (
            "DTSTART cut",
            "UID:a\r\nDTSTART:20260310T09\r\nDURATION:PT1H",
        ),
        ("DTSTART empty", "UID:a\r\nDTSTART:\r\nDURATION:PT1H"),
        (
            "DTSTART non-ASCII",
            "UID:a\r\nDTSTART:2026é310\r\nDURATION:P1D",
        ),
        (
            "date UNTIL on a timed start",
            "UID:a\r\nDTSTART:20260310T090000Z\r\nDTEND:20260310T100000Z\r\nRRULE:FREQ=DAILY;UNTIL=20260320",
        ),
        (
            "timed UNTIL on a date start",
            "UID:a\r\nDTSTART;VALUE=DATE:20260310\r\nRRULE:FREQ=DAILY;UNTIL=20260320T090000Z",
        ),
        (
            "garbage UNTIL",
            "UID:a\r\nDTSTART:20260310T090000Z\r\nDTEND:20260310T100000Z\r\nRRULE:FREQ=DAILY;UNTIL=2026",
        ),
        (
            "UNTIL month 13",
            "UID:a\r\nDTSTART:20260310T090000Z\r\nDTEND:20260310T100000Z\r\nRRULE:FREQ=DAILY;UNTIL=20261310T000000Z",
        ),
        (
            "COUNT zero",
            "UID:a\r\nDTSTART:20260310T090000Z\r\nDTEND:20260310T100000Z\r\nRRULE:FREQ=DAILY;COUNT=0",
        ),
        (
            "COUNT past u32",
            "UID:a\r\nDTSTART:20260310T090000Z\r\nDTEND:20260310T100000Z\r\nRRULE:FREQ=DAILY;COUNT=99999999999",
        ),
        (
            "COUNT huge secondly",
            "UID:a\r\nDTSTART:20260310T090000Z\r\nDTEND:20260310T090001Z\r\nRRULE:FREQ=SECONDLY;COUNT=4294967295",
        ),
        (
            "INTERVAL zero",
            "UID:a\r\nDTSTART:20260310T090000Z\r\nDTEND:20260310T100000Z\r\nRRULE:FREQ=DAILY;INTERVAL=0",
        ),
        (
            "INTERVAL huge",
            "UID:a\r\nDTSTART:20260310T090000Z\r\nDTEND:20260310T100000Z\r\nRRULE:FREQ=MINUTELY;INTERVAL=4294967295",
        ),
        (
            "impossible rule",
            "UID:a\r\nDTSTART;VALUE=DATE:20260310\r\nRRULE:FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=30",
        ),
        (
            "BYSETPOS out of range",
            "UID:a\r\nDTSTART:20260310T090000Z\r\nDTEND:20260310T100000Z\r\nRRULE:FREQ=MONTHLY;BYDAY=MO;BYSETPOS=400",
        ),
        (
            "secondly for ever",
            "UID:a\r\nDTSTART:20260310T000000Z\r\nDTEND:20260310T000001Z\r\nRRULE:FREQ=SECONDLY",
        ),
        (
            "year 0 timed",
            "UID:a\r\nDTSTART:00000101T000000Z\r\nDTEND:00000101T010000Z\r\nRRULE:FREQ=DAILY",
        ),
        (
            "year 0 date",
            "UID:a\r\nDTSTART;VALUE=DATE:00000101\r\nRRULE:FREQ=WEEKLY",
        ),
        (
            "year 0 local, before UTC year 0",
            "UID:a\r\nDTSTART;TZID=Asia/Tokyo:00000101T000000\r\nDTEND;TZID=Asia/Tokyo:00000101T010000\r\nRRULE:FREQ=DAILY",
        ),
        (
            "year 9999 local, after UTC year 9999",
            "UID:a\r\nDTSTART;TZID=America/Los_Angeles:99991231T230000\r\nDTEND;TZID=America/Los_Angeles:99991231T233000\r\nRRULE:FREQ=DAILY",
        ),
        (
            "year 9999 local with RDATE",
            "UID:a\r\nDTSTART;TZID=America/Los_Angeles:99991231T230000\r\nDURATION:PT30M\r\nRDATE:20260310T090000Z",
        ),
        (
            "year 0 local with RDATE",
            "UID:a\r\nDTSTART;TZID=Asia/Tokyo:00000101T000000\r\nDTEND;TZID=Asia/Tokyo:00000101T003000\r\nRDATE:20260310T090000Z",
        ),
        (
            "year 99999",
            "UID:a\r\nDTSTART:999990101T000000Z\r\nDTEND:999990101T010000Z",
        ),
        (
            "year 99999 date",
            "UID:a\r\nDTSTART;VALUE=DATE:999990101\r\nDTEND;VALUE=DATE:999990102",
        ),
        (
            "duration past year 9999",
            "UID:a\r\nDTSTART:20260310T090000Z\r\nDURATION:P90000000D\r\nRDATE:20260311T090000Z\r\nRRULE:FREQ=DAILY",
        ),
        (
            "all-day duration past year 9999",
            "UID:a\r\nDTSTART;VALUE=DATE:20260310\r\nDURATION:P90000000D\r\nRDATE;VALUE=DATE:20260312\r\nRRULE:FREQ=YEARLY",
        ),
        (
            "duration past the calendar",
            "UID:a\r\nDTSTART:20260310T090000Z\r\nDURATION:PT9999999999999H",
        ),
        (
            "end past year 9999",
            "UID:a\r\nDTSTART:20260310T090000Z\r\nDTEND;TZID=America/Los_Angeles:99991231T230000\r\nRDATE:20260311T090000Z",
        ),
        (
            "ten-thousand-year daily all-day event",
            "UID:a\r\nDTSTART;VALUE=DATE:00010101\r\nDTEND;VALUE=DATE:99991231\r\nRRULE:FREQ=DAILY",
        ),
        (
            "ten-thousand-year daily timed event",
            "UID:a\r\nDTSTART:00010101T000000Z\r\nDTEND:99991231T000000Z\r\nRRULE:FREQ=DAILY",
        ),
        (
            "counted rule from year 1",
            "UID:a\r\nDTSTART;VALUE=DATE:00010101\r\nRRULE:FREQ=DAILY;COUNT=100000",
        ),
        (
            "EXDATE garbage",
            "UID:a\r\nDTSTART:20260310T090000Z\r\nDTEND:20260310T100000Z\r\nRRULE:FREQ=DAILY\r\nEXDATE:zzz,,20261399T000000Z,\r\nEXDATE;TZID=Nope:2026\r\nEXDATE;VALUE=DATE:999990101",
        ),
        (
            "RDATE garbage",
            "UID:a\r\nDTSTART:20260310T090000Z\r\nDTEND:20260310T100000Z\r\nRDATE:/,20260311T090000Z/,20260312T090000Z/P,20260313T090000Z/PT99999999999999H,x/y",
        ),
        (
            "RECURRENCE-ID garbage",
            "UID:good\r\nRECURRENCE-ID:garbage\r\nDTSTART:20260311T090000Z\r\nDTEND:20260311T100000Z",
        ),
        (
            "RECURRENCE-ID year 99999",
            "UID:good\r\nRECURRENCE-ID;VALUE=DATE:999990101\r\nDTSTART:20260311T090000Z\r\nDTEND:20260311T100000Z",
        ),
        (
            "SEQUENCE overflow",
            "UID:a\r\nSEQUENCE:999999999999999999999\r\nDTSTART:20260310T090000Z\r\nDTEND:20260310T100000Z",
        ),
        (
            "DURATION garbage",
            "UID:a\r\nDTSTART:20260310T090000Z\r\nDURATION:P-1DT\u{e9}",
        ),
        (
            "nested VEVENT",
            "UID:a\r\nBEGIN:VEVENT\r\nDTSTART:20260310T090000Z\r\nBEGIN:VALARM\r\nEND:VEVENT",
        ),
        (
            "lines with no colon",
            "UID:a\r\nDTSTART\r\n;;;\r\n:\r\nDTSTART:20260310T090000Z\r\nDTEND:20260310T100000Z",
        ),
    ];
    cases
        .into_iter()
        .map(|(name, body)| (name, event(body)))
        .collect()
}

/// Custom time zones are matched to an IANA zone by running their rules: hostile ones too.
fn hostile_zones() -> Vec<(&'static str, String)> {
    let zone = |body: &str| {
        format!(
            "BEGIN:VTIMEZONE\r\nTZID:Custom\r\n{body}\r\nEND:VTIMEZONE\r\n{}",
            event(
                "UID:z\r\nDTSTART;TZID=Custom:20260310T090000\r\nDTEND;TZID=Custom:20260310T100000\r\nRRULE:FREQ=WEEKLY"
            )
        )
    };
    vec![
        (
            "zone with year 0 onset",
            zone(
                "BEGIN:STANDARD\r\nDTSTART:00000101T000000\r\nTZOFFSETFROM:+9959\r\nTZOFFSETTO:-995959\r\nRRULE:FREQ=SECONDLY\r\nEND:STANDARD",
            ),
        ),
        (
            "zone with year 9999 onset",
            zone(
                "BEGIN:DAYLIGHT\r\nDTSTART:99991231T235959\r\nTZOFFSETFROM:-9959\r\nTZOFFSETTO:+9959\r\nRDATE:99991231T235959,zzz\r\nEND:DAYLIGHT",
            ),
        ),
        (
            "zone with garbage rule",
            zone(
                "BEGIN:STANDARD\r\nDTSTART:20000101T000000\r\nTZOFFSETFROM:+0100\r\nTZOFFSETTO:+0100\r\nRRULE:FREQ=YEARLY;BYMONTH=13;COUNT=0\r\nEND:STANDARD",
            ),
        ),
        (
            "zone with bad offsets",
            zone(
                "BEGIN:STANDARD\r\nDTSTART:20000101T000000\r\nTZOFFSETFROM:+\r\nTZOFFSETTO:é\r\nEND:STANDARD",
            ),
        ),
        (
            "zone with nothing in it",
            zone("BEGIN:STANDARD\r\nEND:STANDARD"),
        ),
    ]
}

/// Whole documents that are not a calendar at all, or barely one.
fn hostile_documents() -> Vec<(&'static str, String)> {
    // A line folded in the middle of "é" (C3 A9), then decoded the way a lenient reader would.
    let folded = String::from_utf8_lossy(
        b"BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:f\r\nSUMMARY:Caf\xc3\r\n \xa9\r\nDTSTART:20260310T090000Z\r\nDTEND:20260310T100000Z\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n",
    )
    .into_owned();
    vec![
        ("empty file", String::new()),
        ("only whitespace", " \r\n\t\r\n".into()),
        ("only a BOM", "\u{feff}".into()),
        ("no end", "BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\n".into()),
        (
            "events only",
            "BEGIN:VEVENT\r\nDTSTART:20260310T090000Z\r\nEND:VEVENT".into(),
        ),
        ("calendar with no events", calendar("")),
        (
            "calendar with only an empty event",
            calendar("BEGIN:VEVENT\r\nEND:VEVENT"),
        ),
        ("fold in the middle of a character", folded),
        (
            "continuation lines only",
            " \r\n \r\n\tBEGIN:VCALENDAR\r\nEND:VCALENDAR".into(),
        ),
        (
            "fold right after a multi-byte character",
            calendar(&event(
                "UID:f\r\nSUMMARY:日本\r\n 語\r\nDTSTART:20260310T090000Z\r\nDTEND:20260310T100000Z",
            )),
        ),
    ]
}

/// Runs `check` for every case, catching panics, and fails listing every case that panicked
/// or broke an expectation.
fn run_all(cases: Vec<(&'static str, String)>, check: impl Fn(&str, &str) -> Option<String>) {
    let mut failures = Vec::new();
    for (name, content) in cases {
        let started = Instant::now();
        eprintln!("case {name}");
        match catch_unwind(AssertUnwindSafe(|| check(name, &content))) {
            Ok(None) => {}
            Ok(Some(problem)) => failures.push(format!("{name}: {problem}")),
            Err(_) => failures.push(format!("{name}: panicked")),
        }
        // Debug builds on a shared CI machine are slow, but nothing here may run away.
        if started.elapsed() > StdDuration::from_secs(20) {
            failures.push(format!("{name}: took {:?}", started.elapsed()));
        }
    }
    assert!(failures.is_empty(), "{failures:#?}");
}

/// Imports `content` through the planner's own preview and import, then shows the calendar over
/// every range. Returns what went wrong, if anything.
fn import_and_show(content: &str, expect_good: bool) -> Option<String> {
    let mut store = PlannerStore::in_memory().unwrap();
    let preview = match store.preview_ical_import("file:hostile.ics", content, "Europe/Zurich") {
        Ok(preview) => preview,
        Err(_) if !expect_good => return None,
        Err(error) => return Some(format!("preview failed: {error}")),
    };
    if expect_good && !preview.candidates.iter().any(|c| c.source_uid == "good") {
        return Some(format!(
            "the good event was lost; warnings: {:?}",
            preview.warnings
        ));
    }
    for candidate in &preview.candidates {
        for value in [&candidate.start_value, &candidate.end_value] {
            let readable = if candidate.all_day {
                NaiveDate::parse_from_str(value, "%Y-%m-%d").is_ok()
            } else {
                DateTime::parse_from_rfc3339(value).is_ok()
            };
            if !readable {
                return Some(format!("preview offered unreadable date {value:?}"));
            }
        }
    }
    let keys = preview
        .candidates
        .iter()
        .map(|c| c.key.clone())
        .collect::<Vec<_>>();
    // One bad event must not make the whole import fail.
    if let Err(error) = store.import_ical(&preview, &keys, true) {
        return Some(format!("import failed: {error}"));
    }
    // A range at the very edge of the calendar may be refused; it must not panic.
    for (from, to) in RANGES {
        let _ = store.calendar_range(from, to);
    }
    let range = store.calendar_range("2026-03-01", "2026-03-31").unwrap();
    if expect_good && !range.events.iter().any(|e| e.title == "Good") {
        return Some("the good event is missing from the calendar".into());
    }
    if let Err(error) = store.export_ical() {
        return Some(format!("export failed: {error}"));
    }
    None
}

/// Reads `content` as a subscribed feed and shows it over every range.
fn show_as_feed(content: &str, expect_good: bool) -> Option<String> {
    let feed = match ParsedFeed::parse(content, "Europe/Zurich") {
        Ok(feed) => feed,
        Err(_) if !expect_good => return None,
        Err(error) => return Some(format!("feed failed: {error}")),
    };
    // A range at the very edge of the calendar may be refused; it must not panic.
    for (from, to) in RANGES {
        let _ = feed.overlay("s", "S", None, from, to);
    }
    let shown = feed
        .overlay("s", "S", None, "2026-03-01", "2026-03-31")
        .unwrap();
    if expect_good && !shown.iter().any(|item| item.uid == "good") {
        return Some("the good event is missing from the feed".into());
    }
    None
}

#[test]
fn hostile_events_neither_panic_nor_hide_the_rest_of_an_import() {
    let mut cases = hostile_events();
    cases.extend(hostile_zones());
    run_all(cases, |_, body| {
        import_and_show(&calendar(&format!("{}\r\n{body}", event(GOOD))), true)
            .or_else(|| import_and_show(&calendar(&format!("{body}\r\n{}", event(GOOD))), true))
    });
}

#[test]
fn hostile_events_neither_panic_nor_hide_the_rest_of_a_feed() {
    let mut cases = hostile_events();
    cases.extend(hostile_zones());
    run_all(cases, |_, body| {
        show_as_feed(&calendar(&format!("{}\r\n{body}", event(GOOD))), true)
            .or_else(|| show_as_feed(&calendar(&format!("{body}\r\n{}", event(GOOD))), true))
    });
}

#[test]
fn hostile_documents_give_an_error_or_a_well_formed_result() {
    run_all(hostile_documents(), |_, content| {
        import_and_show(content, false).or_else(|| show_as_feed(content, false))
    });
}

#[test]
fn a_fold_inside_a_character_keeps_the_event() {
    let content = String::from_utf8_lossy(
        b"BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:f\r\nSUMMARY:Caf\xc3\r\n \xa9\r\nDTSTART:20260310T090000Z\r\nDTEND:20260310T100000Z\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n",
    )
    .into_owned();
    let store = PlannerStore::in_memory().unwrap();
    let preview = store
        .preview_ical_import("file:fold.ics", &content, "UTC")
        .unwrap();
    assert_eq!(preview.candidates.len(), 1);
}

#[test]
fn an_imported_time_that_a_clock_change_skips_is_moved_forward_and_the_file_comes_in() {
    // 02:30 on the night the clocks go from 02:00 to 03:00 in Zurich does not exist. The
    // event is placed at the next time that does (03:30 there, 01:30 UTC), as the planner
    // places its own repeating events, and the event next to it is imported as it is.
    let content = calendar(&format!(
        "{}\r\n{}",
        event(
            "UID:gap\r\nSUMMARY:Night shift\r\nDTSTART;TZID=Europe/Zurich:20260329T023000\r\nDTEND;TZID=Europe/Zurich:20260329T043000"
        ),
        event(GOOD)
    ));
    let mut store = PlannerStore::in_memory().unwrap();
    let preview = store
        .preview_ical_import("file:gap.ics", &content, "Europe/Zurich")
        .unwrap();
    assert_eq!(preview.warnings, Vec::<String>::new());
    let found: Vec<(&str, &str, &str, &str)> = preview
        .candidates
        .iter()
        .map(|candidate| {
            (
                candidate.title.as_str(),
                candidate.start_value.as_str(),
                candidate.end_value.as_str(),
                candidate.timezone.as_str(),
            )
        })
        .collect();
    assert_eq!(
        found,
        [
            (
                "Night shift",
                "2026-03-29T01:30:00.000Z",
                "2026-03-29T02:30:00.000Z",
                "Europe/Zurich"
            ),
            (
                "Good",
                "2026-03-10T09:00:00.000Z",
                "2026-03-10T10:00:00.000Z",
                "Europe/Zurich"
            ),
        ]
    );
    let keys: Vec<String> = preview
        .candidates
        .iter()
        .map(|candidate| candidate.key.clone())
        .collect();
    let imported = store.import_ical(&preview, &keys, false).unwrap();
    assert_eq!(imported.imported_event_ids.len(), 2);
    // A subscribed feed with the same event shows it at the same moment.
    let shown = overlay_occurrences(
        &content,
        "feed",
        "Feed",
        None,
        "2026-03-29",
        "2026-03-29",
        "Europe/Zurich",
    )
    .unwrap();
    assert_eq!(shown.len(), 1);
    assert_eq!(shown[0].start_value, "2026-03-29T01:30:00.000Z");
}

/// Event rows as the planner database might hold them: written by another version, or edited
/// by hand. Each is (all_day, start, end, timezone, rule).
const HOSTILE_ROWS: &[(bool, &str, &str, &str, Option<&str>)] = &[
    (false, "garbage", "garbage", "UTC", Some("FREQ=DAILY")),
    (
        false,
        "2026-03-10T09:00:00Z",
        "2026-03-10T10:00:00Z",
        "Nowhere/Land",
        Some("FREQ=DAILY"),
    ),
    (
        false,
        "2026-03-10T09:00:00Z",
        "2026-03-10T10:00:00Z",
        "",
        None,
    ),
    (
        false,
        "2026-03-10T09:00:00Z",
        "2026-03-10T10:00:00Z",
        "UTC",
        Some(""),
    ),
    (
        false,
        "2026-03-10T09:00:00Z",
        "2026-03-10T10:00:00Z",
        "UTC",
        Some("FREQ=DAILY;UNTIL=2026"),
    ),
    (
        false,
        "2026-03-10T09:00:00Z",
        "2026-03-10T10:00:00Z",
        "UTC",
        Some("FREQ=DAILY;COUNT=0"),
    ),
    (
        false,
        "2026-03-10T09:00:00Z",
        "2026-03-10T10:00:00Z",
        "UTC",
        Some("FREQ=DAILY;INTERVAL=0"),
    ),
    (
        false,
        "2026-03-10T09:00:00Z",
        "2026-03-10T10:00:00Z",
        "UTC",
        Some("FREQ=SECONDLY"),
    ),
    (
        false,
        "2026-03-10T09:00:00Z",
        "2026-03-10T10:00:00Z",
        "UTC",
        Some("FREQ=SECONDLY;COUNT=100000"),
    ),
    (
        false,
        "2026-03-10T09:00:00Z",
        "2026-03-10T10:00:00Z",
        "UTC",
        Some("FREQ=DAILY;UNTIL=20260320T090000"),
    ),
    (
        false,
        "2026-03-10T09:00:00Z",
        "2026-03-10T10:00:00Z",
        "UTC",
        Some("FREQ=DAILY;UNTIL=99999999T999999Z"),
    ),
    (
        false,
        "2026-03-10T09:00:00Z",
        "2026-03-10T10:00:00Z",
        "UTC",
        Some("FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=30"),
    ),
    (
        false,
        "2026-03-10T10:00:00Z",
        "2026-03-10T09:00:00Z",
        "UTC",
        Some("FREQ=DAILY"),
    ),
    (
        false,
        "0000-01-01T00:00:00Z",
        "9999-12-31T23:59:59Z",
        "UTC",
        Some("FREQ=DAILY"),
    ),
    (
        false,
        "0000-01-01T00:00:00Z",
        "0000-01-01T01:00:00Z",
        "UTC",
        Some("FREQ=DAILY;COUNT=100000"),
    ),
    (
        false,
        "9999-12-31T23:30:00Z",
        "9999-12-31T23:59:59Z",
        "Pacific/Kiritimati",
        Some("FREQ=DAILY"),
    ),
    (
        false,
        "2026-03-10T23:30:00Z",
        "2026-03-11T00:30:00Z",
        "Pacific/Kiritimati",
        Some("FREQ=DAILY"),
    ),
    (
        false,
        "2026-03-10T23:30:00Z",
        "2026-03-11T00:30:00Z",
        "UTC",
        Some("FREQ=MINUTELY;BYHOUR=23"),
    ),
    (true, "garbage", "garbage", "UTC", Some("FREQ=DAILY")),
    (true, "2026-03-10", "2026-03-09", "UTC", Some("FREQ=DAILY")),
    (
        true,
        "2026-03-10",
        "+262142-12-31",
        "UTC",
        Some("FREQ=DAILY"),
    ),
    (
        true,
        "2026-03-10",
        "+262142-12-31",
        "UTC",
        Some("FREQ=DAILY;BYHOUR=1"),
    ),
    (
        true,
        "-262143-01-01",
        "+262142-12-31",
        "UTC",
        Some("FREQ=YEARLY"),
    ),
    (
        true,
        "-262143-01-01",
        "-262143-01-02",
        "UTC",
        Some("FREQ=WEEKLY"),
    ),
    (
        true,
        "-262143-01-01",
        "-262143-01-02",
        "UTC",
        Some("FREQ=WEEKLY;COUNT=5"),
    ),
    (
        true,
        "-262143-01-01",
        "-262143-01-02",
        "UTC",
        Some("FREQ=MONTHLY;BYMONTHDAY=-1"),
    ),
    (
        true,
        "+262142-12-25",
        "+262142-12-31",
        "UTC",
        Some("FREQ=WEEKLY;BYDAY=MO,SU"),
    ),
    (
        true,
        "+262142-12-25",
        "+262142-12-31",
        "UTC",
        Some("FREQ=DAILY;BYSETPOS=1"),
    ),
    (true, "+262142-12-30", "+262142-12-31", "UTC", None),
    (true, "0001-01-01", "9999-12-31", "UTC", Some("FREQ=DAILY")),
    (
        true,
        "0001-01-01",
        "0001-01-02",
        "UTC",
        Some("FREQ=DAILY;COUNT=100000"),
    ),
    (
        true,
        "-0001-01-01",
        "-0001-01-02",
        "UTC",
        Some("FREQ=DAILY;COUNT=100000"),
    ),
];

#[test]
fn hostile_stored_events_neither_panic_nor_hide_the_rest_of_the_calendar() {
    let cases = HOSTILE_ROWS
        .iter()
        .enumerate()
        .map(|(index, row)| {
            (
                Box::leak(format!("row {index}: {row:?}").into_boxed_str()) as &'static str,
                String::new(),
            )
        })
        .collect::<Vec<_>>();
    run_all(cases, |name, _| {
        let index: usize = name[4..name.find(':').unwrap()].parse().unwrap();
        let (all_day, start, end, timezone, rule) = HOSTILE_ROWS[index];
        let store = PlannerStore::in_memory().unwrap();
        for (id, title, all_day, start, end, timezone, rule) in [
            ("bad", "Bad", all_day, start, end, timezone, rule),
            (
                "good",
                "Good",
                false,
                "2026-03-10T09:00:00.000Z",
                "2026-03-10T10:00:00.000Z",
                "UTC",
                Some("FREQ=WEEKLY"),
            ),
        ] {
            store
                .conn
                .execute(
                    "INSERT INTO events(id, title, description, location, all_day, start_value,
                     end_value, timezone, recurrence_rule, revision, created_at, updated_at)
                     VALUES (?1, ?2, '', '', ?3, ?4, ?5, ?6, ?7, 1, '2026-01-01T00:00:00.000Z',
                     '2026-01-01T00:00:00.000Z')",
                    params![id, title, all_day, start, end, timezone, rule],
                )
                .unwrap();
        }
        // A range at the very edge of the calendar may be refused; it must not panic.
        for (from, to) in RANGES {
            let _ = store.calendar_range(from, to);
        }
        let range = store.calendar_range("2026-03-01", "2026-03-31").unwrap();
        if !range.events.iter().any(|e| e.title == "Good") {
            return Some("the good event is missing".into());
        }
        if let Err(error) = store.export_ical() {
            // A row the planner itself would refuse may be refused by export; it must not panic.
            let _ = error;
        }
        None
    });
}

#[test]
fn completing_a_repeating_task_due_at_the_edge_of_the_calendar_completes_it() {
    use super::super::{CreateTask, FutureSessionPolicy, TaskStatus};
    for due in ["-262143-01-01", "+262142-12-31"] {
        for rule in [
            "FREQ=WEEKLY",
            "FREQ=WEEKLY;BYDAY=MO,SU",
            "FREQ=DAILY",
            "FREQ=MONTHLY",
        ] {
            let mut store = PlannerStore::in_memory().unwrap();
            let task = store
                .create_task(CreateTask {
                    epic_id: None,
                    parent_id: None,
                    title: "Edge".into(),
                    description: String::new(),
                    status: TaskStatus::InProgress,
                    due_date: Some(due.into()),
                    estimate_minutes: None,
                    recurrence_rule: Some(rule.into()),
                })
                .unwrap();
            let done = store
                .complete_task(&task.id, task.revision, true, FutureSessionPolicy::Keep)
                .unwrap_or_else(|error| panic!("{due} {rule}: {error}"));
            assert_eq!(done.status, TaskStatus::Done, "{due} {rule}");
        }
    }
}

#[test]
fn repeating_tasks_with_extreme_due_dates_do_not_panic() {
    use super::super::recurrence::next_occurrence;
    let dates = [
        NaiveDate::MIN,
        NaiveDate::MAX,
        NaiveDate::from_ymd_opt(0, 1, 1).unwrap(),
        NaiveDate::from_ymd_opt(9999, 12, 31).unwrap(),
    ];
    let rules = [
        "FREQ=DAILY",
        "FREQ=DAILY;INTERVAL=366",
        "FREQ=WEEKLY",
        "FREQ=WEEKLY;INTERVAL=366;BYDAY=MO,SU",
        "FREQ=MONTHLY;BYMONTHDAY=31",
        "FREQ=MONTHLY;INTERVAL=366",
        "FREQ=YEARLY;INTERVAL=366",
    ];
    let mut failures = Vec::new();
    for rule in rules {
        for anchor in dates {
            for not_before in dates {
                if catch_unwind(|| next_occurrence(rule, anchor, not_before)).is_err() {
                    failures.push(format!("{rule} {anchor} {not_before}"));
                }
            }
        }
    }
    assert!(failures.is_empty(), "{failures:#?}");
}
