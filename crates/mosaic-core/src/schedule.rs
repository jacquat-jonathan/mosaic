//! The small, human-readable schedule language used by vault agents.

use chrono::{DateTime, Datelike, Local, TimeZone, Timelike, Weekday};

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Schedule {
    EveryMinutes(i64),
    At {
        weekdays: Vec<Weekday>,
        hour: u32,
        minute: u32,
    },
}

/// The longest interval `every` accepts (a year), so a step in seconds can never overflow.
const MAX_INTERVAL_MINUTES: i64 = 366 * 24 * 60;

pub fn parse(text: &str) -> Result<Schedule, String> {
    let words: Vec<_> = text.split_whitespace().collect();
    if words.len() == 2 && words[0].eq_ignore_ascii_case("every") {
        // Split on a character boundary: the unit may be any character, `м` or `ｈ` included.
        let (at, unit) = words[1].char_indices().last().ok_or("missing interval")?;
        let n: i64 = words[1][..at]
            .parse()
            .map_err(|_| "interval must be like every 2h or every 30m")?;
        let minutes = match unit.to_ascii_lowercase() {
            'h' => n.checked_mul(60),
            'm' => Some(n),
            _ => return Err("interval must end in h or m".into()),
        };
        return match minutes {
            Some(m) if m > MAX_INTERVAL_MINUTES => Err("interval must be at most a year".into()),
            Some(m) if m > 0 => Ok(Schedule::EveryMinutes(m)),
            Some(_) => Err("interval must be positive".into()),
            None => Err("interval must be at most a year".into()),
        };
    }
    let (days, time) = match words.as_slice() {
        [time] => (all_days(), *time),
        [kind, time] if kind.eq_ignore_ascii_case("daily") => (all_days(), *time),
        [kind, time] if kind.eq_ignore_ascii_case("weekdays") => (
            vec![
                Weekday::Mon,
                Weekday::Tue,
                Weekday::Wed,
                Weekday::Thu,
                Weekday::Fri,
            ],
            *time,
        ),
        [day, time] => (
            vec![weekday(day).ok_or("day must be mon, tue, wed, thu, fri, sat or sun")?],
            *time,
        ),
        _ => return Err("use daily 08:00, weekdays 08:00, fri 17:00, or every 2h".into()),
    };
    let (h, m) = time.split_once(':').ok_or("time must be HH:MM")?;
    let (hour, minute): (u32, u32) = (
        h.parse().map_err(|_| "invalid hour")?,
        m.parse().map_err(|_| "invalid minute")?,
    );
    if hour > 23 || minute > 59 {
        return Err("time must be HH:MM".into());
    }
    Ok(Schedule::At {
        weekdays: days,
        hour,
        minute,
    })
}

fn all_days() -> Vec<Weekday> {
    vec![
        Weekday::Mon,
        Weekday::Tue,
        Weekday::Wed,
        Weekday::Thu,
        Weekday::Fri,
        Weekday::Sat,
        Weekday::Sun,
    ]
}

fn weekday(s: &str) -> Option<Weekday> {
    match s.to_ascii_lowercase().as_str() {
        "mon" | "monday" => Some(Weekday::Mon),
        "tue" | "tuesday" => Some(Weekday::Tue),
        "wed" | "wednesday" => Some(Weekday::Wed),
        "thu" | "thursday" => Some(Weekday::Thu),
        "fri" | "friday" => Some(Weekday::Fri),
        "sat" | "saturday" => Some(Weekday::Sat),
        "sun" | "sunday" => Some(Weekday::Sun),
        _ => None,
    }
}

/// Whether at least one occurrence falls in `(last, now]`.
pub fn due(schedule: &Schedule, last: DateTime<Local>, now: DateTime<Local>) -> bool {
    due_in(&Local, schedule, last, now)
}

/// `due` in the time zone `tz`.
fn due_in<Tz: TimeZone>(
    tz: &Tz,
    schedule: &Schedule,
    last: DateTime<Tz>,
    now: DateTime<Tz>,
) -> bool {
    if now <= last {
        return false;
    }
    match schedule {
        Schedule::EveryMinutes(n) => match n.checked_mul(60).filter(|step| *step > 0) {
            Some(step) => now.timestamp() / step > last.timestamp() / step,
            None => false,
        },
        Schedule::At {
            weekdays,
            hour,
            minute,
        } => {
            let mut day = last.date_naive();
            while day <= now.date_naive() {
                if weekdays.contains(&day.weekday())
                    && let Some(at) = occurrence(tz, day, *hour, *minute)
                    && at > last
                    && at <= now
                {
                    return true;
                }
                day = day.succ_opt().expect("next day");
            }
            false
        }
    }
}

/// The moment `hour:minute` on `day` in `tz`. At a clock change it still happens once: the first of
/// two (autumn), or, when the clock skips over it (spring), the first moment after the gap.
fn occurrence<Tz: TimeZone>(
    tz: &Tz,
    day: chrono::NaiveDate,
    hour: u32,
    minute: u32,
) -> Option<DateTime<Tz>> {
    let mut at = day.and_hms_opt(hour, minute, 0)?;
    // Gaps are at most a few hours; step to the first time that exists.
    for _ in 0..(4 * 60) {
        if let Some(found) = tz.from_local_datetime(&at).earliest() {
            return Some(found);
        }
        at += chrono::Duration::minutes(1);
    }
    None
}

/// The scheduler's next `last_checked`: now, or the one stored if it is later by no more than a
/// minute. A clock set ahead once and corrected would otherwise leave a future value that holds
/// every schedule until that date comes.
pub fn next_check(last_checked: i64, now: i64) -> i64 {
    if last_checked > now + 60 {
        now
    } else {
        last_checked.max(now)
    }
}

pub fn minute_start(now: DateTime<Local>) -> DateTime<Local> {
    now.with_second(0)
        .and_then(|n| n.with_nanosecond(0))
        .unwrap_or(now)
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::Duration;

    #[test]
    fn parses_short_forms() {
        assert_eq!(parse("every 2h"), Ok(Schedule::EveryMinutes(120)));
        assert_eq!(parse("every 30m"), Ok(Schedule::EveryMinutes(30)));
        assert!(
            matches!(parse("weekdays 08:00"), Ok(Schedule::At { weekdays, hour: 8, minute: 0 }) if weekdays.len() == 5)
        );
        assert!(
            matches!(parse("fri 17:00"), Ok(Schedule::At { weekdays, hour: 17, minute: 0 }) if weekdays == [Weekday::Fri])
        );
        assert!(parse("daily 25:00").is_err());
    }

    #[test]
    fn odd_intervals_are_refused_not_a_panic() {
        for text in [
            "every 30м",
            "every 2ｈ",
            "every 30分",
            "every м",
            "every 4611686018427387904m",
            "every 153722867280912931h",
            "every 527041m",
            "every 0m",
            "every -5h",
        ] {
            assert!(parse(text).is_err(), "{text}");
        }
        assert_eq!(parse("every 8784h"), Ok(Schedule::EveryMinutes(527_040)));
        // Never built by `parse`, but the variant is public.
        let now = Local::now();
        for n in [0, -1, i64::MAX] {
            assert!(!due(
                &Schedule::EveryMinutes(n),
                now - Duration::days(1),
                now
            ));
        }
    }

    proptest::proptest! {
        #[test]
        fn parsing_any_text_never_panics(text in "\\PC*", interval in "-?[0-9]{0,22}\\PC") {
            let _ = parse(&text);
            if let Ok(schedule) = parse(&format!("every {interval}")) {
                let now = Local::now();
                let _ = due(&schedule, now - Duration::days(400), now);
            }
        }
    }

    #[test]
    fn a_time_skipped_or_repeated_by_a_clock_change_still_runs_once() {
        let paris = chrono_tz::Europe::Paris;
        let daily = parse("daily 02:30").unwrap();
        let at = |y, mo, d, h, mi| {
            paris
                .with_ymd_and_hms(y, mo, d, h, mi, 0)
                .earliest()
                .unwrap()
        };
        // Spring: 02:30 doesn't exist on 29 March 2026; it runs when the clock reaches 03:00.
        assert!(due_in(
            &paris,
            &daily,
            at(2026, 3, 29, 1, 0),
            at(2026, 3, 29, 3, 5)
        ));
        assert!(!due_in(
            &paris,
            &daily,
            at(2026, 3, 29, 3, 5),
            at(2026, 3, 29, 23, 0)
        ));
        // Autumn: 02:30 happens twice on 25 October 2026; it runs at the first.
        let first = at(2026, 10, 25, 2, 30);
        assert!(due_in(&paris, &daily, at(2026, 10, 25, 1, 0), first));
        let second = first + Duration::hours(1);
        assert!(!due_in(&paris, &daily, first, second));
    }

    #[test]
    fn a_check_time_set_ahead_comes_back_to_now() {
        assert_eq!(next_check(1_000, 1_030), 1_030);
        // Ahead by up to a minute (two app processes, a slow tick): kept.
        assert_eq!(next_check(1_050, 1_000), 1_050);
        // The clock was set a year ahead and back: now again, so schedules run.
        assert_eq!(next_check(1_000 + 365 * 86_400, 1_000), 1_000);
    }

    #[test]
    fn interval_crossing_is_due_once() {
        // A fixed minute mid-interval: at the top of an hour, `now - 20s` would cross a boundary.
        let now = Local
            .timestamp_opt(1_800_000_000 / 3600 * 3600 + 30 * 60, 0)
            .unwrap();
        assert!(due(
            &Schedule::EveryMinutes(60),
            now - Duration::minutes(61),
            now
        ));
        assert!(!due(
            &Schedule::EveryMinutes(60),
            now - Duration::seconds(20),
            now
        ));
    }
}
