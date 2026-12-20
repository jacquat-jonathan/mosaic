//! `VTIMEZONE` definitions for the zones Mosaic writes times in.
//!
//! RFC 5545 asks for a definition of every `TZID` an item refers to. A server or client that
//! doesn't know the IANA name would otherwise read the time as floating or as UTC and show the
//! event at another hour, and Mosaic would never see it. Some programs go by the definition even
//! when they know the name, so a definition that is wrong for some year moves the event there
//! by an hour without Mosaic noticing.
//!
//! The definition is built from the zone database Mosaic itself uses, for a span of years the
//! caller names (from before the event starts to years after today): the clock changes the zone
//! has had in those years one by one, as far back as its present yearly rule doesn't reach, then
//! that rule, which runs on. The rule is taken from the latest years the database has, never
//! from the year the event started in.

use chrono::{DateTime, Datelike, Duration, NaiveDate, NaiveDateTime, Offset, TimeZone, Utc};
use chrono_tz::{OffsetComponents, OffsetName, Tz};

/// How many years after the latest one an item needs (today, the end of its series) a
/// definition spells out.
pub(super) const YEARS_AHEAD: i32 = 10;
/// The last year the zone database lists clock changes for.
const LAST_DATA_YEAR: i32 = 2099;
/// The years a yearly rule is read from: the calendar repeats after 28, so a rule such as "the
/// first Sunday on or after the 2nd" has then fallen on each of its seven days.
const RULE_YEARS: i32 = 28;
/// The most clock changes written one by one (a definition of some 250 lines). Twenty years of
/// two changes a year fit. Of a span that needs more, the changes of its first two years are
/// written and then as many as fit of the others: the latest ones, or, when those would begin
/// later than [`YEARS_BACK`] years ago, the ones from then on. So the definition is right where
/// the span starts, and from shortly before today for about fifteen years; a program that goes
/// by it may place occurrences of the other years an hour off.
pub(super) const MAX_SINGLE_CHANGES: usize = 40;
/// See [`MAX_SINGLE_CHANGES`].
const YEARS_BACK: i32 = 3;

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

fn weekday_code(date: NaiveDate) -> &'static str {
    match date.weekday() {
        chrono::Weekday::Mon => "MO",
        chrono::Weekday::Tue => "TU",
        chrono::Weekday::Wed => "WE",
        chrono::Weekday::Thu => "TH",
        chrono::Weekday::Fri => "FR",
        chrono::Weekday::Sat => "SA",
        chrono::Weekday::Sun => "SU",
    }
}

/// Whether no later day of `date`'s month has its weekday.
fn is_last_of_month(date: NaiveDate) -> bool {
    (date + Duration::days(7)).month() != date.month()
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

/// Which days of its month a yearly change falls on.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Days {
    /// The last such weekday of the month.
    Last,
    /// The first such weekday on or after this day of the month.
    From(u32),
}

/// One clock change a zone makes every year.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Yearly {
    month: u32,
    weekday: chrono::Weekday,
    days: Days,
    time: chrono::NaiveTime,
    from: i32,
    to: i32,
    daylight: bool,
}

impl Yearly {
    fn fits(&self, change: &Change) -> bool {
        let date = change.onset.date();
        date.month() == self.month
            && date.weekday() == self.weekday
            && change.onset.time() == self.time
            && change.from == self.from
            && change.to == self.to
            && change.daylight == self.daylight
            && match self.days {
                Days::Last => is_last_of_month(date),
                Days::From(first) => (first..first + 7).contains(&date.day()),
            }
    }

    fn rule(&self, weekday: &str) -> String {
        let month = self.month;
        match self.days {
            Days::Last => format!("FREQ=YEARLY;BYMONTH={month};BYDAY=-1{weekday}"),
            // The first, second, third or fourth such weekday of the month.
            Days::From(first) if first % 7 == 1 && first <= 22 => {
                format!(
                    "FREQ=YEARLY;BYMONTH={month};BYDAY={}{weekday}",
                    first / 7 + 1
                )
            }
            Days::From(first) => {
                let days: Vec<String> = (first..first + 7).map(|day| day.to_string()).collect();
                format!(
                    "FREQ=YEARLY;BYMONTH={month};BYMONTHDAY={};BYDAY={weekday}",
                    days.join(",")
                )
            }
        }
    }
}

fn fits(rule: &[Yearly], changes: &[Change]) -> bool {
    rule.len() == changes.len()
        && rule
            .iter()
            .zip(changes)
            .all(|(rule, change)| rule.fits(change))
}

/// The yearly rule `zone` follows in each of the `RULE_YEARS` years from `year` on: one entry
/// per clock change of a year. `None` when its changes follow no such rule in those years, or
/// when it has none.
fn yearly_rule(zone: Tz, year: i32) -> Option<Vec<Yearly>> {
    let years: Vec<Vec<Change>> = (year..year + RULE_YEARS)
        .map(|year| changes(zone, year))
        .collect();
    let pattern = years.first().filter(|changes| !changes.is_empty())?;
    let mut rule = Vec::new();
    for (index, change) in pattern.iter().enumerate() {
        let mut dates = Vec::new();
        for year in &years {
            dates.push(
                year.get(index)
                    .filter(|_| year.len() == pattern.len())?
                    .onset
                    .date(),
            );
        }
        let (first, last) = (
            dates.iter().map(Datelike::day).min()?,
            dates.iter().map(Datelike::day).max()?,
        );
        let days = if dates.iter().all(|date| is_last_of_month(*date)) {
            Days::Last
        } else if last - first == 6 {
            // Seen on each of its seven days, so the first of them is where the rule starts.
            Days::From(first)
        } else {
            return None;
        };
        rule.push(Yearly {
            month: change.onset.month(),
            weekday: change.onset.weekday(),
            days,
            time: change.onset.time(),
            from: change.from,
            to: change.to,
            daylight: change.daylight,
        });
    }
    years.iter().all(|year| fits(&rule, year)).then_some(rule)
}

/// One observance without a change: the clock `zone` has at the start of `year`, from the
/// beginning of time as far as this definition goes.
fn standing(zone: Tz, year: i32) -> Vec<String> {
    let mut lines = Vec::new();
    let (Some(start), Some(epoch)) = (
        NaiveDate::from_ymd_opt(year, 1, 1),
        NaiveDate::from_ymd_opt(1970, 1, 1),
    ) else {
        return lines;
    };
    let offset = zone.offset_from_utc_datetime(&start.and_time(chrono::NaiveTime::MIN));
    let seconds = offset.fix().local_minus_utc();
    observance(
        &mut lines,
        &Change {
            onset: epoch.and_time(chrono::NaiveTime::MIN),
            from: seconds,
            to: seconds,
            daylight: !offset.dst_offset().is_zero(),
            name: offset.abbreviation().map(str::to_string),
        },
        None,
    );
    lines
}

/// The lines of a `VTIMEZONE` for `zone`, named `id`, that gives the zone's offsets from `first`
/// (a year) through `last` at least, and after that those of the rule the zone follows last.
/// `today` is the year it is written in.
///
/// Changes that the zone's present yearly rule doesn't describe are written one by one, at most
/// [`MAX_SINGLE_CHANGES`] of them. The rule is the one the zone database holds for the years
/// from `last` on, so a zone that stopped changing its clock, or changed its rule, since `first`
/// is not continued with what it did then.
pub(super) fn definition(id: &str, zone: Tz, first: i32, today: i32, last: i32) -> Vec<String> {
    let rule_year = LAST_DATA_YEAR - RULE_YEARS + 1;
    let first = first.clamp(1970, rule_year);
    let last = last.clamp(first, LAST_DATA_YEAR);
    let mut lines = vec!["BEGIN:VTIMEZONE".to_string(), format!("TZID:{id}")];
    let rule = yearly_rule(zone, last.min(rule_year));
    // The rule is written from the earliest year since which every year followed it.
    let rule_from = rule.as_ref().map(|rule| {
        let mut year = last.min(rule_year);
        while year > first && fits(rule, &changes(zone, year - 1)) {
            year -= 1;
        }
        year
    });
    let mut singles: Vec<Change> = (first..rule_from.unwrap_or(last + 1))
        .flat_map(|year| changes(zone, year))
        .collect();
    if singles.len() > MAX_SINGLE_CHANGES {
        let head = singles
            .iter()
            .take_while(|change| change.onset.year() <= first + 1)
            .count()
            .min(MAX_SINGLE_CHANGES);
        let dropped = singles.len() - MAX_SINGLE_CHANGES;
        let recent = singles
            .iter()
            .position(|change| change.onset.year() >= today - YEARS_BACK)
            .unwrap_or(singles.len());
        // What is kept after the first years starts here.
        let from = recent.clamp(head, head + dropped);
        singles.truncate(from + MAX_SINGLE_CHANGES - head);
        singles.drain(head..from);
        if head == 0 {
            // Nothing changed in the first two years: say what the clock was then, which the
            // first change still written no longer does.
            lines.extend(standing(zone, first));
        }
    }
    for change in &singles {
        observance(&mut lines, change, None);
    }
    match (&rule, rule_from) {
        (Some(rule), Some(year)) => {
            for (yearly, change) in rule.iter().zip(changes(zone, year)) {
                let text = yearly.rule(weekday_code(change.onset.date()));
                observance(&mut lines, &change, Some(&text));
            }
        }
        // A zone whose clock doesn't change in these years.
        _ if singles.is_empty() => lines.extend(standing(zone, first)),
        // The last change written stays in force.
        _ => {}
    }
    lines.push("END:VTIMEZONE".to_string());
    lines
}

/// Reading a definition back by what it says, never by its name: for tests here and of the
/// items Mosaic writes.
#[cfg(test)]
pub(super) mod written {
    use chrono::{DateTime, Duration, NaiveDateTime, Utc};

    /// A definition as the importer's `VTIMEZONE` reader takes it from an iCalendar text: the
    /// offset before its first observance and its onsets.
    pub struct Written {
        initial: i32,
        onsets: Vec<(NaiveDateTime, i32)>,
    }

    impl Written {
        /// The definition of `tzid` in `content`, for the years from `first` through `last`.
        pub fn read(content: &str, tzid: &str, first: i32, last: i32) -> Self {
            let (initial, onsets) =
                crate::planner::sync_vtimezone_onsets(content, tzid, first - 1, last + 1)
                    .expect("the definition reads");
            Self { initial, onsets }
        }

        /// Seconds east of UTC at `at`.
        pub fn offset_at(&self, at: DateTime<Utc>) -> i32 {
            self.onsets
                .iter()
                .rev()
                .find(|(onset, _)| *onset <= at.naive_utc())
                .map_or(self.initial, |(_, to)| *to)
        }

        /// The instants at which the definition's clock shows `local`: one normally, two when a
        /// clock change repeats the hour, none when it skips it.
        pub fn instants(&self, local: NaiveDateTime) -> Vec<DateTime<Utc>> {
            let mut offsets: Vec<i32> = self.onsets.iter().map(|(_, to)| *to).collect();
            offsets.push(self.initial);
            offsets.sort_unstable();
            offsets.dedup();
            let mut found: Vec<DateTime<Utc>> = offsets
                .into_iter()
                .map(|offset| {
                    (
                        (local - Duration::seconds(i64::from(offset))).and_utc(),
                        offset,
                    )
                })
                .filter(|(at, offset)| self.offset_at(*at) == *offset)
                .map(|(at, _)| at)
                .collect();
            found.sort();
            found
        }
    }
}

#[cfg(test)]
mod tests {
    use super::written::Written;
    use super::*;

    const TODAY: i32 = 2026;

    fn text(id: &str, first: i32, last: i32) -> String {
        definition(id, id.parse().unwrap(), first, TODAY, last).join("\n")
    }

    fn document(id: &str, first: i32, last: i32) -> String {
        format!(
            "BEGIN:VCALENDAR\r\nVERSION:2.0\r\n{}\r\nEND:VCALENDAR\r\n",
            definition(id, id.parse().unwrap(), first, TODAY, last).join("\r\n")
        )
    }

    /// Every day at noon UTC of the years `first` through `last`, the definition written for
    /// those years gives the offset the zone database gives.
    fn agrees_with_the_zone_database(id: &str, first: i32, last: i32) {
        let written = Written::read(&document(id, first, last), id, first, last);
        agrees_in(&written, id, first..=last);
    }

    fn agrees_in(written: &Written, id: &str, years: std::ops::RangeInclusive<i32>) {
        let zone: Tz = id.parse().unwrap();
        let mut day = NaiveDate::from_ymd_opt(*years.start(), 1, 1)
            .unwrap()
            .and_hms_opt(12, 0, 0)
            .unwrap()
            .and_utc();
        while day.year() <= *years.end() {
            assert_eq!(
                written.offset_at(day),
                offset_at(zone, day),
                "{id}, read from its definition, on {day}"
            );
            day += Duration::days(1);
        }
    }

    #[test]
    fn a_zone_with_yearly_clock_changes_is_written_as_two_rules() {
        assert_eq!(
            text("Europe/Zurich", 2026, 2036),
            "BEGIN:VTIMEZONE\nTZID:Europe/Zurich\n\
             BEGIN:DAYLIGHT\nDTSTART:20260329T020000\nTZOFFSETFROM:+0100\nTZOFFSETTO:+0200\n\
             TZNAME:CEST\nRRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=-1SU\nEND:DAYLIGHT\n\
             BEGIN:STANDARD\nDTSTART:20261025T030000\nTZOFFSETFROM:+0200\nTZOFFSETTO:+0100\n\
             TZNAME:CET\nRRULE:FREQ=YEARLY;BYMONTH=10;BYDAY=-1SU\nEND:STANDARD\n\
             END:VTIMEZONE"
        );
        let new_york = text("America/New_York", 2026, 2036);
        assert!(new_york.contains(
            "DTSTART:20260308T020000\nTZOFFSETFROM:-0500\nTZOFFSETTO:-0400\nTZNAME:EDT\nRRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=2SU"
        ));
        assert!(new_york.contains(
            "DTSTART:20261101T020000\nTZOFFSETFROM:-0400\nTZOFFSETTO:-0500\nTZNAME:EST\nRRULE:FREQ=YEARLY;BYMONTH=11;BYDAY=1SU"
        ));
        // South of the equator the year starts in summer time.
        let sydney = text("Australia/Sydney", 2026, 2036);
        assert!(sydney.contains(
            "BEGIN:STANDARD\nDTSTART:20260405T030000\nTZOFFSETFROM:+1100\nTZOFFSETTO:+1000"
        ));
        assert!(sydney.contains("RRULE:FREQ=YEARLY;BYMONTH=10;BYDAY=1SU"));
    }

    #[test]
    fn a_rule_on_the_first_weekday_from_a_date_names_its_seven_days() {
        // Chile changes on the first Sunday on or after the 2nd of April and of September
        // (local Saturday night), which is neither a "first" nor a "second" Sunday.
        let santiago = text("America/Santiago", 2026, 2036);
        assert!(
            santiago.contains("BYMONTHDAY=") && santiago.matches("RRULE:").count() == 2,
            "{santiago}"
        );
        assert!(!santiago.contains("BYMONTHDAY=1,"), "{santiago}");
        for (id, first, last) in [
            ("America/Santiago", 2024, 2060),
            ("Asia/Jerusalem", 2014, 2060),
            ("America/Nuuk", 2025, 2060),
        ] {
            assert!(text(id, first, last).contains("RRULE:"), "{id}");
            agrees_with_the_zone_database(id, first, last);
        }
    }

    #[test]
    fn a_zone_without_clock_changes_is_one_fixed_offset() {
        assert_eq!(
            text("Asia/Tokyo", 2026, 2036),
            "BEGIN:VTIMEZONE\nTZID:Asia/Tokyo\nBEGIN:STANDARD\nDTSTART:19700101T000000\n\
             TZOFFSETFROM:+0900\nTZOFFSETTO:+0900\nTZNAME:JST\nEND:STANDARD\nEND:VTIMEZONE"
        );
        let kolkata = text("Asia/Kolkata", 2026, 2036);
        assert!(kolkata.contains("TZOFFSETTO:+0530"));
        assert!(!kolkata.contains("RRULE"));
    }

    #[test]
    fn a_zone_whose_rules_changed_gets_the_old_changes_one_by_one_and_the_rule_of_now() {
        // The United States moved their clock changes in 2007. Seen from 2004, the changes up
        // to 2006 are single ones and the rule is today's, from the year it began.
        let new_york = text("America/New_York", 2004, 2036);
        assert_eq!(new_york.matches("BEGIN:DAYLIGHT").count(), 4, "{new_york}");
        assert_eq!(new_york.matches("RRULE:").count(), 2);
        assert!(new_york.contains("DTSTART:20060402T020000\nTZOFFSETFROM:-0500\nTZOFFSETTO:-0400\nTZNAME:EDT\nEND:DAYLIGHT"));
        assert!(new_york.contains("DTSTART:20070311T020000\nTZOFFSETFROM:-0500\nTZOFFSETTO:-0400\nTZNAME:EDT\nRRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=2SU"));
        // Mexico stopped changing its clock in 2022: single changes until then, and no rule
        // that would carry summer time on.
        let mexico = text("America/Mexico_City", 2008, 2036);
        assert!(!mexico.contains("RRULE"), "{mexico}");
        assert_eq!(mexico.matches("BEGIN:DAYLIGHT").count(), 15);
        assert!(mexico.trim_end().ends_with(
            "BEGIN:STANDARD\nDTSTART:20221030T020000\nTZOFFSETFROM:-0500\nTZOFFSETTO:-0600\nTZNAME:CST\nEND:STANDARD\nEND:VTIMEZONE"
        ));
        // Egypt had none from 2015 and brought summer time back in 2023. It ends at the
        // midnight after the last Thursday of October, which can be the 1st of November: no
        // rule to state, so each change through the last year asked for.
        let cairo = text("Africa/Cairo", 2014, 2036);
        assert!(!cairo.contains("RRULE"), "{cairo}");
        assert!(!cairo.contains("DTSTART:2015") && !cairo.contains("DTSTART:2022"));
        assert!(cairo.contains(
            "DTSTART:20230428T000000\nTZOFFSETFROM:+0200\nTZOFFSETTO:+0300\nTZNAME:EEST\nEND:DAYLIGHT"
        ));
        assert!(cairo.contains("DTSTART:20360425T000000\nTZOFFSETFROM:+0200\nTZOFFSETTO:+0300"));
        // Turkey stopped in 2016; Morocco's changes follow Ramadan, which no rule states.
        let istanbul = text("Europe/Istanbul", 2010, 2036);
        assert!(!istanbul.contains("RRULE"));
        assert!(istanbul.matches("BEGIN:DAYLIGHT").count() >= 6);
        assert!(istanbul.contains("TZOFFSETTO:+0300"));
        assert!(!text("Africa/Casablanca", 2025, 2036).contains("RRULE"));
        for (id, first, last) in [
            ("America/New_York", 2004, 2036),
            ("America/Mexico_City", 2008, 2036),
            ("Africa/Cairo", 2014, 2036),
            ("Europe/Istanbul", 2010, 2036),
            ("Africa/Casablanca", 2025, 2036),
        ] {
            agrees_with_the_zone_database(id, first, last);
        }
    }

    #[test]
    fn definitions_agree_with_the_zone_database_for_every_day_they_cover() {
        // Both hemispheres, zones without clock changes, with half-hour changes, with rules
        // that changed or ended, with changes no rule states, and one that skipped a day.
        let zones = [
            "Europe/Zurich",
            "Europe/London",
            "Europe/Dublin",
            "Europe/Moscow",
            "Europe/Istanbul",
            "America/New_York",
            "America/Los_Angeles",
            "America/Phoenix",
            "America/Mexico_City",
            "America/Sao_Paulo",
            "America/Santiago",
            "America/Asuncion",
            "America/Havana",
            "America/St_Johns",
            "America/Caracas",
            "America/Nuuk",
            "Africa/Cairo",
            "Africa/Casablanca",
            "Africa/Windhoek",
            "Africa/Johannesburg",
            "Asia/Tokyo",
            "Asia/Kolkata",
            "Asia/Kathmandu",
            "Asia/Tehran",
            "Asia/Jerusalem",
            "Asia/Amman",
            "Asia/Gaza",
            "Asia/Pyongyang",
            "Australia/Sydney",
            "Australia/Lord_Howe",
            "Australia/Brisbane",
            "Pacific/Auckland",
            "Pacific/Apia",
            "Pacific/Fiji",
            "Pacific/Chatham",
            "Antarctica/Troll",
        ];
        let now = TODAY;
        for id in zones {
            for start in [1995, 2005, 2009, 2012, 2015, 2019, 2023, 2026, 2030] {
                let (first, last) = (start - 1, start.max(now) + YEARS_AHEAD);
                let lines = definition(id, id.parse().unwrap(), first, TODAY, last);
                assert_eq!(lines.first().map(String::as_str), Some("BEGIN:VTIMEZONE"));
                assert_eq!(lines.last().map(String::as_str), Some("END:VTIMEZONE"));
                for line in &lines {
                    assert!(line.is_ascii() && !line.contains(['\r', '\n']), "{line:?}");
                }
                let observances = lines
                    .iter()
                    .filter(|line| line.starts_with("BEGIN:"))
                    .count()
                    - 1;
                assert!(observances <= MAX_SINGLE_CHANGES + 4, "{id} from {start}");
                // The changes written one by one: those without a rule.
                let rules = lines
                    .iter()
                    .filter(|line| line.starts_with("RRULE:"))
                    .count();
                let written = Written::read(&document(id, first, last), id, first, last);
                if observances - rules < MAX_SINGLE_CHANGES {
                    agrees_in(&written, id, first..=last);
                } else {
                    // More single changes than are written: the start, and from before today
                    // through the years ahead.
                    agrees_in(&written, id, first..=first + 1);
                    agrees_in(&written, id, now - 2..=now + YEARS_AHEAD);
                }
            }
        }
    }

    #[test]
    fn a_span_with_more_single_changes_than_the_cap_keeps_its_start_and_its_latest_years() {
        // 1979 to 2006 are 56 single changes in New York; 40 are written.
        let id = "America/New_York";
        let lines = definition(id, id.parse().unwrap(), 1979, TODAY, 2036);
        let singles = lines
            .iter()
            .filter(|line| line.starts_with("BEGIN:"))
            .count()
            - 1
            - 2;
        assert_eq!(singles, MAX_SINGLE_CHANGES);
        assert!(lines.len() < 300, "{} lines", lines.len());
        let zone: Tz = id.parse().unwrap();
        let written = Written::read(&document(id, 1979, 2036), id, 1979, 2036);
        let agrees = |year: i32| {
            (1..=12).all(|month| {
                let at = NaiveDate::from_ymd_opt(year, month, 15)
                    .unwrap()
                    .and_hms_opt(12, 0, 0)
                    .unwrap()
                    .and_utc();
                written.offset_at(at) == offset_at(zone, at)
            })
        };
        // Right where the span starts and for its latest twenty years and on; the years
        // between are the ones given up.
        assert!((1979..=1980).all(agrees));
        assert!((1989..=2036).all(agrees));
        assert!(!(1981..=1988).all(agrees));

        // A span that reaches far ahead in a zone without a rule to state: the years from
        // before today on are the ones written, not the last ones of the span.
        let id = "Africa/Cairo";
        let lines = definition(id, id.parse().unwrap(), 2014, TODAY, 2060);
        assert_eq!(
            lines
                .iter()
                .filter(|line| line.starts_with("DTSTART:"))
                .count(),
            40
        );
        let written = Written::read(&document(id, 2014, 2060), id, 2014, 2060);
        agrees_in(&written, id, 2014..=2040);
    }

    #[test]
    fn the_planners_reader_takes_a_definition_for_the_zone_it_was_made_from() {
        for (id, first) in [
            ("Europe/Zurich", 2026),
            ("America/New_York", 2004),
            ("Australia/Sydney", 2026),
            ("Europe/Istanbul", 2010),
            ("Africa/Cairo", 2014),
            ("Australia/Lord_Howe", 2026),
        ] {
            let zone: Tz = id.parse().unwrap();
            let item = format!(
                "BEGIN:VCALENDAR\r\nVERSION:2.0\r\n{}\r\nBEGIN:VEVENT\r\nUID:z\r\nSUMMARY:Z\r\n\
                 DTSTART;TZID=Some Custom Name:20260715T090000\r\n\
                 DTEND;TZID=Some Custom Name:20260715T100000\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n",
                definition(id, zone, first, TODAY, 2036)
                    .join("\r\n")
                    .replace(&format!("TZID:{id}"), "TZID:Some Custom Name")
            );
            let (events, warnings) = crate::planner::sync_vevents(&item, "UTC").unwrap();
            assert!(warnings.is_empty(), "{id}: {warnings:?}");
            let expected = zone
                .with_ymd_and_hms(2026, 7, 15, 9, 0, 0)
                .unwrap()
                .with_timezone(&Utc)
                .to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
            assert_eq!(events[0].event.start_value, expected, "{id}");
        }
    }
}
