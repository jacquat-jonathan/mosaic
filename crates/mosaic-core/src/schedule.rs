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
                    && let Some(at) = Local
                        .with_ymd_and_hms(day.year(), day.month(), day.day(), *hour, *minute, 0)
                        .single()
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
