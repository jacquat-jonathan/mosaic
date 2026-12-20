//! `VTIMEZONE` definitions for the zones Mosaic writes times in.
//!
//! RFC 5545 asks for a definition of every `TZID` an item refers to. A server or client that
//! doesn't know the IANA name would otherwise read the time as floating or as UTC and show the
//! event at another hour, and Mosaic would never see it. The definition is built from the zone
//! database Mosaic itself uses: a yearly rule when the zone's clock changes follow one for the
//! years ahead, otherwise every change of a bounded window, one by one.

use chrono::{DateTime, Datelike, Duration, NaiveDate, NaiveDateTime, Offset, TimeZone, Utc};
use chrono_tz::{OffsetComponents, OffsetName, Tz};

/// How many years after the first one a yearly rule must hold to be written as a rule, and how
/// many years of single changes are written when it doesn't.
const YEARS_AHEAD: i32 = 10;

/// One change of a zone's clock.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Change {
    /// The local time at which it happens, on the clock in force until then.
    onset: NaiveDateTime,
    /// Seconds east of UTC before and after.
    from: i32,
    to: i32,
    daylight: bool,
    name: Option<String>,
}

fn offset_at(zone: Tz, at: DateTime<Utc>) -> i32 {
    zone.offset_from_utc_datetime(&at.naive_utc())
        .fix()
        .local_minus_utc()
}

/// The clock changes of `zone` in `year` (by UTC), in order. Looks at each day's start and
/// narrows a day whose ends differ down to the second.
fn changes(zone: Tz, year: i32) -> Vec<Change> {
    let Some(first) = NaiveDate::from_ymd_opt(year, 1, 1) else {
        return Vec::new();
    };
    let mut found = Vec::new();
    let mut day = first.and_time(chrono::NaiveTime::MIN).and_utc();
    while day.year() == year {
        let next = day + Duration::days(1);
        if offset_at(zone, day) != offset_at(zone, next) {
            let (mut before, mut after) = (day, next);
            while after - before > Duration::seconds(1) {
                let middle = before + (after - before) / 2;
                if offset_at(zone, middle) == offset_at(zone, before) {
                    before = middle;
                } else {
                    after = middle;
                }
            }
            let from = offset_at(zone, before);
            let offset = zone.offset_from_utc_datetime(&after.naive_utc());
            found.push(Change {
                onset: after.naive_utc() + Duration::seconds(i64::from(from)),
                from,
                to: offset.fix().local_minus_utc(),
                daylight: !offset.dst_offset().is_zero(),
                name: offset.abbreviation().map(str::to_string),
            });
        }
        day = next;
    }
    found
}

/// `BYDAY` for the weekday of `date` as it falls in its month: the last one when no later one
/// fits in the month, else the first, second, third or fourth.
fn by_day(date: NaiveDate) -> String {
    let weekday = match date.weekday() {
        chrono::Weekday::Mon => "MO",
        chrono::Weekday::Tue => "TU",
        chrono::Weekday::Wed => "WE",
        chrono::Weekday::Thu => "TH",
        chrono::Weekday::Fri => "FR",
        chrono::Weekday::Sat => "SA",
        chrono::Weekday::Sun => "SU",
    };
    let last = (date + Duration::days(7)).month() != date.month();
    if last {
        format!("-1{weekday}")
    } else {
        format!("{}{weekday}", (date.day() - 1) / 7 + 1)
    }
}

fn offset_text(seconds: i32) -> String {
    let sign = if seconds < 0 { '-' } else { '+' };
    let seconds = seconds.unsigned_abs();
    let (hours, minutes, rest) = (seconds / 3600, seconds % 3600 / 60, seconds % 60);
    if rest == 0 {
        format!("{sign}{hours:02}{minutes:02}")
    } else {
        format!("{sign}{hours:02}{minutes:02}{rest:02}")
    }
}

fn observance(lines: &mut Vec<String>, change: &Change, rule: Option<&str>) {
    let kind = if change.daylight {
        "DAYLIGHT"
    } else {
        "STANDARD"
    };
    lines.push(format!("BEGIN:{kind}"));
    lines.push(format!("DTSTART:{}", change.onset.format("%Y%m%dT%H%M%S")));
    lines.push(format!("TZOFFSETFROM:{}", offset_text(change.from)));
    lines.push(format!("TZOFFSETTO:{}", offset_text(change.to)));
    if let Some(name) = change.name.as_deref().filter(|name| {
        name.chars()
            .all(|c| c.is_ascii_alphanumeric() || "+-".contains(c))
    }) {
        lines.push(format!("TZNAME:{name}"));
    }
    if let Some(rule) = rule {
        lines.push(format!("RRULE:{rule}"));
    }
    lines.push(format!("END:{kind}"));
}

/// Whether the changes of each of the years after `year` are those of `year` on the same
/// weekday of the same month at the same time.
fn follows_a_yearly_rule(zone: Tz, year: i32, pattern: &[Change]) -> bool {
    let shape = |change: &Change| {
        (
            change.onset.month(),
            by_day(change.onset.date()),
            change.onset.time(),
            change.from,
            change.to,
            change.daylight,
        )
    };
    let wanted: Vec<_> = pattern.iter().map(shape).collect();
    (1..=YEARS_AHEAD).all(|ahead| {
        changes(zone, year + ahead)
            .iter()
            .map(shape)
            .collect::<Vec<_>>()
            == wanted
    })
}

/// The lines of a `VTIMEZONE` for `zone`, named `id`, that is right from `year` on.
pub(super) fn definition(id: &str, zone: Tz, year: i32) -> Vec<String> {
    let year = year.clamp(1970, 2200);
    let mut lines = vec!["BEGIN:VTIMEZONE".to_string(), format!("TZID:{id}")];
    let pattern = changes(zone, year);
    if pattern.is_empty() && (1..=YEARS_AHEAD).all(|ahead| changes(zone, year + ahead).is_empty()) {
        // A zone whose clock doesn't change.
        let Some(start) = NaiveDate::from_ymd_opt(year, 1, 1) else {
            return Vec::new();
        };
        let at = start.and_time(chrono::NaiveTime::MIN).and_utc();
        let offset = zone.offset_from_utc_datetime(&at.naive_utc());
        let seconds = offset.fix().local_minus_utc();
        observance(
            &mut lines,
            &Change {
                onset: NaiveDate::from_ymd_opt(1970, 1, 1)
                    .unwrap_or(start)
                    .and_time(chrono::NaiveTime::MIN),
                from: seconds,
                to: seconds,
                daylight: false,
                name: offset.abbreviation().map(str::to_string),
            },
            None,
        );
    } else if !pattern.is_empty() && follows_a_yearly_rule(zone, year, &pattern) {
        for change in &pattern {
            let rule = format!(
                "FREQ=YEARLY;BYMONTH={};BYDAY={}",
                change.onset.month(),
                by_day(change.onset.date())
            );
            observance(&mut lines, change, Some(&rule));
        }
    } else {
        // No rule to state: each change of the years ahead on its own. Before the first of them
        // the clock is the one its `TZOFFSETFROM` names.
        let all: Vec<Change> = (0..=YEARS_AHEAD)
            .flat_map(|ahead| changes(zone, year + ahead))
            .collect();
        for change in &all {
            observance(&mut lines, change, None);
        }
    }
    lines.push("END:VTIMEZONE".to_string());
    lines
}

#[cfg(test)]
mod tests {
    use super::*;

    fn text(id: &str, year: i32) -> String {
        definition(id, id.parse().unwrap(), year).join("\n")
    }

    #[test]
    fn a_zone_with_yearly_clock_changes_is_written_as_two_rules() {
        assert_eq!(
            text("Europe/Zurich", 2026),
            "BEGIN:VTIMEZONE\nTZID:Europe/Zurich\n\
             BEGIN:DAYLIGHT\nDTSTART:20260329T020000\nTZOFFSETFROM:+0100\nTZOFFSETTO:+0200\n\
             TZNAME:CEST\nRRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=-1SU\nEND:DAYLIGHT\n\
             BEGIN:STANDARD\nDTSTART:20261025T030000\nTZOFFSETFROM:+0200\nTZOFFSETTO:+0100\n\
             TZNAME:CET\nRRULE:FREQ=YEARLY;BYMONTH=10;BYDAY=-1SU\nEND:STANDARD\n\
             END:VTIMEZONE"
        );
        let new_york = text("America/New_York", 2026);
        assert!(new_york.contains(
            "DTSTART:20260308T020000\nTZOFFSETFROM:-0500\nTZOFFSETTO:-0400\nTZNAME:EDT\nRRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=2SU"
        ));
        assert!(new_york.contains(
            "DTSTART:20261101T020000\nTZOFFSETFROM:-0400\nTZOFFSETTO:-0500\nTZNAME:EST\nRRULE:FREQ=YEARLY;BYMONTH=11;BYDAY=1SU"
        ));
        // South of the equator the year starts in summer time.
        let sydney = text("Australia/Sydney", 2026);
        assert!(sydney.contains(
            "BEGIN:STANDARD\nDTSTART:20260405T030000\nTZOFFSETFROM:+1100\nTZOFFSETTO:+1000"
        ));
        assert!(sydney.contains("RRULE:FREQ=YEARLY;BYMONTH=10;BYDAY=1SU"));
    }

    #[test]
    fn a_zone_without_clock_changes_is_one_fixed_offset() {
        assert_eq!(
            text("Asia/Tokyo", 2026),
            "BEGIN:VTIMEZONE\nTZID:Asia/Tokyo\nBEGIN:STANDARD\nDTSTART:19700101T000000\n\
             TZOFFSETFROM:+0900\nTZOFFSETTO:+0900\nTZNAME:JST\nEND:STANDARD\nEND:VTIMEZONE"
        );
        let kolkata = text("Asia/Kolkata", 2026);
        assert!(kolkata.contains("TZOFFSETTO:+0530"));
        assert!(!kolkata.contains("RRULE"));
    }

    #[test]
    fn a_zone_whose_rules_changed_lists_each_change_of_the_window() {
        // Europe/Istanbul stopped changing its clock in 2016: seen from 2010 there is no rule
        // that holds for the ten years ahead.
        let istanbul = text("Europe/Istanbul", 2010);
        assert!(!istanbul.contains("RRULE"));
        assert!(istanbul.matches("BEGIN:DAYLIGHT").count() >= 6);
        assert!(istanbul.contains("TZOFFSETTO:+0300"));
        // And every definition agrees with the zone database for the years it covers.
        for (id, year) in [
            ("Europe/Zurich", 2026),
            ("America/New_York", 2026),
            ("Australia/Sydney", 2026),
            ("Europe/Istanbul", 2010),
            ("Africa/Casablanca", 2026),
            ("Australia/Lord_Howe", 2026),
        ] {
            let zone: Tz = id.parse().unwrap();
            let lines = definition(id, zone, year);
            assert_eq!(lines.first().map(String::as_str), Some("BEGIN:VTIMEZONE"));
            assert_eq!(lines.last().map(String::as_str), Some("END:VTIMEZONE"));
            for line in &lines {
                assert!(line.is_ascii() && !line.contains(['\r', '\n']), "{line:?}");
            }
            // The planner's own reader takes the definition for the zone it was made from.
            let item = format!(
                "BEGIN:VCALENDAR\r\nVERSION:2.0\r\n{}\r\nBEGIN:VEVENT\r\nUID:z\r\nSUMMARY:Z\r\n\
                 DTSTART;TZID=Some Custom Name:{year}0715T090000\r\n\
                 DTEND;TZID=Some Custom Name:{year}0715T100000\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n",
                lines
                    .join("\r\n")
                    .replace(&format!("TZID:{id}"), "TZID:Some Custom Name")
            );
            let (events, warnings) = crate::planner::sync_vevents(&item, "UTC").unwrap();
            assert!(warnings.is_empty(), "{id}: {warnings:?}");
            let expected = zone
                .with_ymd_and_hms(year, 7, 15, 9, 0, 0)
                .unwrap()
                .with_timezone(&Utc)
                .to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
            assert_eq!(events[0].event.start_value, expected, "{id}");
        }
    }
}
