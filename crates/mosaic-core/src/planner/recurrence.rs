use super::PlannerEvent;
use crate::error::{Error, Result};
use chrono::{DateTime, Datelike, Days, NaiveDate, NaiveDateTime, TimeZone, Utc, Weekday};
use chrono_tz::Tz;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Frequency {
    Daily,
    Weekly,
    Monthly,
    Yearly,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct Rule {
    frequency: Frequency,
    interval: u32,
    weekdays: Vec<Weekday>,
    month_days: Vec<i32>,
    week_start: Option<Weekday>,
    until: Option<NaiveDate>,
    count: Option<u32>,
}

fn parse_weekday(value: &str) -> Option<Weekday> {
    match value {
        "MO" => Some(Weekday::Mon),
        "TU" => Some(Weekday::Tue),
        "WE" => Some(Weekday::Wed),
        "TH" => Some(Weekday::Thu),
        "FR" => Some(Weekday::Fri),
        "SA" => Some(Weekday::Sat),
        "SU" => Some(Weekday::Sun),
        _ => None,
    }
}

fn parse_rule(value: &str) -> Result<Rule> {
    let value = value.trim().strip_prefix("RRULE:").unwrap_or(value.trim());
    let mut frequency = None;
    let mut interval = 1;
    let mut weekdays = Vec::new();
    let mut month_days = Vec::new();
    let mut week_start = None;
    let mut until = None;
    let mut count = None;
    for part in value.split(';') {
        let (key, value) = part
            .split_once('=')
            .ok_or_else(|| Error::Invalid(format!("invalid recurrence part {part:?}")))?;
        match key.to_ascii_uppercase().as_str() {
            "FREQ" => {
                frequency = Some(match value.to_ascii_uppercase().as_str() {
                    "DAILY" => Frequency::Daily,
                    "WEEKLY" => Frequency::Weekly,
                    "MONTHLY" => Frequency::Monthly,
                    "YEARLY" => Frequency::Yearly,
                    _ => {
                        return Err(Error::Invalid(
                            "recurrence frequency must be DAILY, WEEKLY, MONTHLY or YEARLY".into(),
                        ));
                    }
                });
            }
            "INTERVAL" => {
                interval = value
                    .parse::<u32>()
                    .ok()
                    .filter(|value| *value > 0 && *value <= 366)
                    .ok_or_else(|| Error::Invalid("recurrence interval must be 1–366".into()))?;
            }
            "BYDAY" => {
                weekdays = value
                    .split(',')
                    .map(|day| {
                        parse_weekday(&day.to_ascii_uppercase()).ok_or_else(|| {
                            Error::Invalid(format!("unsupported recurrence weekday {day:?}"))
                        })
                    })
                    .collect::<Result<Vec<_>>>()?;
            }
            "BYMONTHDAY" => {
                month_days = value
                    .split(',')
                    .map(|day| {
                        day.parse::<i32>()
                            .ok()
                            .filter(|day| *day != 0 && (-31..=31).contains(day))
                            .ok_or_else(|| {
                                Error::Invalid("BYMONTHDAY must contain days 1–31 or -31–-1".into())
                            })
                    })
                    .collect::<Result<Vec<_>>>()?;
            }
            "WKST" => {
                week_start = Some(parse_weekday(&value.to_ascii_uppercase()).ok_or_else(|| {
                    Error::Invalid(format!("unsupported recurrence week start {value:?}"))
                })?);
            }
            "UNTIL" => {
                let value = value.trim_end_matches('Z');
                let value = value.get(..8).unwrap_or(value);
                until = Some(NaiveDate::parse_from_str(value, "%Y%m%d").map_err(|_| {
                    Error::Invalid("recurrence UNTIL must start with YYYYMMDD".into())
                })?);
            }
            "COUNT" => {
                count = Some(
                    value
                        .parse::<u32>()
                        .ok()
                        .filter(|value| *value > 0 && *value <= 100_000)
                        .ok_or_else(|| {
                            Error::Invalid("recurrence COUNT must be 1–100000".into())
                        })?,
                );
            }
            other => {
                return Err(Error::Invalid(format!(
                    "unsupported recurrence field {other:?}"
                )));
            }
        }
    }
    let frequency = frequency.ok_or_else(|| Error::Invalid("recurrence rule needs FREQ".into()))?;
    if frequency == Frequency::Weekly && !month_days.is_empty() {
        return Err(Error::Invalid(
            "BYMONTHDAY cannot be used with WEEKLY recurrence".into(),
        ));
    }
    if count.is_some() && until.is_some() {
        return Err(Error::Invalid(
            "recurrence rule cannot have both COUNT and UNTIL".into(),
        ));
    }
    if frequency == Frequency::Yearly && (!month_days.is_empty() || !weekdays.is_empty()) {
        return Err(Error::Invalid(
            "BYDAY and BYMONTHDAY are not supported with YEARLY recurrence".into(),
        ));
    }
    Ok(Rule {
        frequency,
        interval,
        weekdays,
        month_days,
        week_start,
        until,
        count,
    })
}

pub(super) fn normalize_rule(value: Option<String>) -> Result<Option<String>> {
    let Some(value) = value else { return Ok(None) };
    if value.trim().is_empty() {
        return Ok(None);
    }
    let value = value
        .trim()
        .strip_prefix("RRULE:")
        .unwrap_or(value.trim())
        .to_ascii_uppercase();
    if let Some(days) = value
        .split(';')
        .find_map(|part| part.strip_prefix("BYMONTHDAY="))
    {
        parse_rule(&format!("FREQ=MONTHLY;BYMONTHDAY={days}"))?;
    }
    // Keep the compact representation used by existing local events, while accepting the full
    // RFC recurrence grammar for imported calendars (COUNT, YEARLY, ordinal BYDAY, BYSETPOS, ...).
    let rule = match parse_rule(&value) {
        Ok(rule)
            if !value
                .split(';')
                .any(|part| part.starts_with("UNTIL=") && part[6..].contains('T')) =>
        {
            rule
        }
        _ => {
            let mut parsed = value
                .parse::<rrule::RRule<rrule::Unvalidated>>()
                .map_err(|error| Error::Invalid(format!("invalid recurrence rule: {error}")))?;
            let mut probe = rrule::Tz::UTC
                .with_ymd_and_hms(2000, 1, 1, 0, 0, 0)
                .unwrap();
            if let Some(until) = parsed.get_until() {
                probe = until.with_timezone(&rrule::Tz::UTC);
                parsed = parsed.until(probe);
            }
            parsed
                .validate(probe)
                .map_err(|error| Error::Invalid(format!("invalid recurrence rule: {error}")))?;
            return Ok(Some(value));
        }
    };
    let frequency = match rule.frequency {
        Frequency::Daily => "DAILY",
        Frequency::Weekly => "WEEKLY",
        Frequency::Monthly => "MONTHLY",
        Frequency::Yearly => "YEARLY",
    };
    let mut parts = vec![format!("FREQ={frequency}")];
    if rule.interval != 1 {
        parts.push(format!("INTERVAL={}", rule.interval));
    }
    if !rule.weekdays.is_empty() {
        let weekdays = rule
            .weekdays
            .iter()
            .map(|day| match day {
                Weekday::Mon => "MO",
                Weekday::Tue => "TU",
                Weekday::Wed => "WE",
                Weekday::Thu => "TH",
                Weekday::Fri => "FR",
                Weekday::Sat => "SA",
                Weekday::Sun => "SU",
            })
            .collect::<Vec<_>>()
            .join(",");
        parts.push(format!("BYDAY={weekdays}"));
    }
    if !rule.month_days.is_empty() {
        parts.push(format!(
            "BYMONTHDAY={}",
            rule.month_days
                .iter()
                .map(i32::to_string)
                .collect::<Vec<_>>()
                .join(",")
        ));
    }
    if let Some(week_start) = rule.week_start {
        parts.push(format!("WKST={}", weekday_name(week_start)));
    }
    if let Some(until) = rule.until {
        parts.push(format!("UNTIL={}", until.format("%Y%m%d")));
    }
    if let Some(count) = rule.count {
        parts.push(format!("COUNT={count}"));
    }
    Ok(Some(parts.join(";")))
}

fn weekday_name(day: Weekday) -> &'static str {
    match day {
        Weekday::Mon => "MO",
        Weekday::Tue => "TU",
        Weekday::Wed => "WE",
        Weekday::Thu => "TH",
        Weekday::Fri => "FR",
        Weekday::Sat => "SA",
        Weekday::Sun => "SU",
    }
}

fn start_of_week(date: NaiveDate, week_start: Weekday) -> NaiveDate {
    let offset =
        (7 + date.weekday().num_days_from_monday() - week_start.num_days_from_monday()) % 7;
    date - chrono::Duration::days(i64::from(offset))
}

fn occurs(rule: &Rule, base: NaiveDate, date: NaiveDate) -> bool {
    if !matches_pattern(rule, base, date) {
        return false;
    }
    let Some(count) = rule.count else { return true };
    // COUNT limits the number of occurrences, so `date` must be among the first `count` matches.
    let mut seen = 0;
    let mut day = base;
    while day <= date {
        if matches_pattern(rule, base, day) {
            seen += 1;
            if seen > count {
                return false;
            }
        }
        let Some(next) = day.succ_opt() else { break };
        day = next;
    }
    true
}

/// The same rule with COUNT turned into the date of its last occurrence (or dropped when that
/// falls after `to`), so testing each day of a range doesn't rescan from the series start.
fn count_resolved(mut rule: Rule, base: NaiveDate, to: NaiveDate) -> Rule {
    let Some(count) = rule.count.take() else {
        return rule;
    };
    let mut seen = 0;
    let mut day = base;
    while day <= to {
        if matches_pattern(&rule, base, day) {
            seen += 1;
            if seen == count {
                rule.until = Some(day);
                break;
            }
        }
        let Some(next) = day.succ_opt() else { break };
        day = next;
    }
    rule
}

fn matches_pattern(rule: &Rule, base: NaiveDate, date: NaiveDate) -> bool {
    if date < base || rule.until.is_some_and(|until| date > until) {
        return false;
    }
    // RFC 5545: negative days count back from the end of the month. Testing real dates
    // naturally skips impossible instances such as February 30 without shifting them.
    if !rule.month_days.is_empty() {
        let last_day = (28..=31)
            .rev()
            .find(|day| date.with_day(*day).is_some())
            .unwrap();
        if !rule.month_days.iter().any(|day| {
            let wanted = if *day > 0 {
                *day
            } else {
                last_day as i32 + day + 1
            };
            date.day() as i32 == wanted
        }) {
            return false;
        }
    }
    match rule.frequency {
        Frequency::Daily => {
            let days = (date - base).num_days();
            days % i64::from(rule.interval) == 0
                && (rule.weekdays.is_empty() || rule.weekdays.contains(&date.weekday()))
        }
        Frequency::Weekly => {
            let weekdays = if rule.weekdays.is_empty() {
                vec![base.weekday()]
            } else {
                rule.weekdays.clone()
            };
            let week_start = rule.week_start.unwrap_or(Weekday::Mon);
            let weeks =
                (start_of_week(date, week_start) - start_of_week(base, week_start)).num_days() / 7;
            weeks % i64::from(rule.interval) == 0 && weekdays.contains(&date.weekday())
        }
        Frequency::Monthly => {
            let months = (date.year() - base.year()) * 12
                + i32::try_from(date.month()).unwrap_or(0)
                - i32::try_from(base.month()).unwrap_or(0);
            months >= 0
                && months % i32::try_from(rule.interval).unwrap_or(1) == 0
                && (rule.weekdays.is_empty() || rule.weekdays.contains(&date.weekday()))
                && (!rule.month_days.is_empty()
                    || !rule.weekdays.is_empty()
                    || date.day() == base.day())
        }
        Frequency::Yearly => {
            let years = date.year() - base.year();
            years % i32::try_from(rule.interval).unwrap_or(1) == 0
                && date.month() == base.month()
                && date.day() == base.day()
        }
    }
}

pub(super) fn local_datetime(tz: Tz, value: NaiveDateTime) -> Result<DateTime<Tz>> {
    // Ambiguous (fall-back) times resolve to the first occurrence. A time inside a spring-forward
    // gap is shifted forward by the gap length (02:30 -> 03:30), by applying the UTC offset that
    // was in force the day before (assumes no other offset change in between).
    if let Some(resolved) = tz.from_local_datetime(&value).earliest() {
        return Ok(resolved);
    }
    use chrono::Offset as _;
    let before = value - chrono::Duration::days(1);
    let offset = tz
        .from_local_datetime(&before)
        .earliest()
        .ok_or_else(|| Error::Invalid(format!("{value} does not exist in {tz}")))?
        .offset()
        .fix();
    Ok(
        (value - chrono::Duration::seconds(i64::from(offset.local_minus_utc())))
            .and_utc()
            .with_timezone(&tz),
    )
}

/// Last local date a timed occurrence touches. The end instant is exclusive, so a
/// non-empty event ending at exactly 00:00 belongs only to the previous day; a
/// zero-length event still belongs to its own day.
pub(super) fn last_local_date(start: DateTime<Utc>, end: DateTime<Utc>, tz: Tz) -> NaiveDate {
    let last = if end > start {
        end - chrono::Duration::nanoseconds(1)
    } else {
        end
    };
    last.with_timezone(&tz).date_naive()
}

/// Returns occurrence key, normalized start and normalized end. Recurring timed events are rebuilt
/// from their local wall clock, which keeps (for example) 09:00 stable across DST transitions.
pub(super) fn expand(
    event: &PlannerEvent,
    from: NaiveDate,
    to: NaiveDate,
) -> Result<Vec<(String, String, String)>> {
    if let Some(rule) = event.recurrence_rule.as_deref()
        && (parse_rule(rule).is_err()
            || rule
                .split(';')
                .any(|part| part.starts_with("UNTIL=") && part[6..].contains('T')))
    {
        return expand_rfc(event, rule, from, to);
    }
    let tz: Tz = event
        .timezone
        .parse()
        .map_err(|_| Error::Invalid(format!("unknown IANA timezone {:?}", event.timezone)))?;
    if event.all_day {
        let start = NaiveDate::parse_from_str(&event.start_value, "%Y-%m-%d")
            .map_err(|_| Error::Invalid("invalid all-day event start".into()))?;
        let end = NaiveDate::parse_from_str(&event.end_value, "%Y-%m-%d")
            .map_err(|_| Error::Invalid("invalid all-day event end".into()))?;
        let duration = (end - start).num_days();
        if event.recurrence_rule.is_none() {
            return Ok(if end > from && start <= to {
                vec![(start.to_string(), start.to_string(), end.to_string())]
            } else {
                vec![]
            });
        }
        let rule = event
            .recurrence_rule
            .as_deref()
            .map(parse_rule)
            .transpose()?
            .map(|rule| count_resolved(rule, start, to));
        let mut result = Vec::new();
        let mut date = start.max(
            from.checked_sub_days(Days::new(duration.max(0) as u64))
                .unwrap_or(from),
        );
        while date <= to {
            if rule
                .as_ref()
                .map_or(date == start, |rule| occurs(rule, start, date))
            {
                let occurrence_end = date + chrono::Duration::days(duration);
                if occurrence_end > from && date <= to {
                    result.push((
                        date.to_string(),
                        date.to_string(),
                        occurrence_end.to_string(),
                    ));
                }
            }
            date = date
                .succ_opt()
                .ok_or_else(|| Error::Invalid("calendar range overflow".into()))?;
        }
        return Ok(result);
    }

    let start_utc = DateTime::parse_from_rfc3339(&event.start_value)
        .map_err(|_| Error::Invalid("invalid timed event start".into()))?
        .with_timezone(&Utc);
    let end_utc = DateTime::parse_from_rfc3339(&event.end_value)
        .map_err(|_| Error::Invalid("invalid timed event end".into()))?
        .with_timezone(&Utc);
    let duration = end_utc - start_utc;
    let local_start = start_utc.with_timezone(&tz);
    if event.recurrence_rule.is_none() {
        return Ok(
            if last_local_date(start_utc, end_utc, tz) >= from && local_start.date_naive() <= to {
                vec![(
                    local_start.date_naive().to_string(),
                    start_utc.to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
                    end_utc.to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
                )]
            } else {
                vec![]
            },
        );
    }
    let base_date = local_start.date_naive();
    let time = local_start.time();
    let rule = event
        .recurrence_rule
        .as_deref()
        .map(parse_rule)
        .transpose()?
        .map(|rule| count_resolved(rule, base_date, to));
    let mut result = Vec::new();
    // An occurrence that started up to its duration (plus its start time and a DST hour)
    // before `from` can still reach it.
    let lookback = u64::try_from(duration.num_days().max(0)).unwrap_or(0) + 2;
    let mut date = base_date.max(from.checked_sub_days(Days::new(lookback)).unwrap_or(from));
    while date <= to {
        if rule
            .as_ref()
            .map_or(date == base_date, |rule| occurs(rule, base_date, date))
        {
            let start = local_datetime(tz, date.and_time(time))?.with_timezone(&Utc);
            let end = start + duration;
            let local_end_date = last_local_date(start, end, tz);
            if local_end_date >= from && date <= to {
                result.push((
                    date.to_string(),
                    start.to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
                    end.to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
                ));
            }
        }
        date = date
            .succ_opt()
            .ok_or_else(|| Error::Invalid("calendar range overflow".into()))?;
    }
    Ok(result)
}

/// `rule` with a UTC `UNTIL` rewritten as the same moment on `zone`'s wall clock.
fn floating_until(rule: &str, zone: Tz) -> Result<String> {
    rule.split(';')
        .map(|part| match part.strip_prefix("UNTIL=") {
            Some(value) if value.ends_with('Z') => {
                let instant =
                    NaiveDateTime::parse_from_str(value.trim_end_matches('Z'), "%Y%m%dT%H%M%S")
                        .map_err(|_| Error::Invalid("invalid recurrence UNTIL".into()))?;
                Ok(format!(
                    "UNTIL={}",
                    instant
                        .and_utc()
                        .with_timezone(&zone)
                        .naive_local()
                        .format("%Y%m%dT%H%M%S")
                ))
            }
            _ => Ok(part.to_string()),
        })
        .collect::<Result<Vec<_>>>()
        .map(|parts| parts.join(";"))
}

fn expand_rfc(
    event: &PlannerEvent,
    rule: &str,
    from: NaiveDate,
    to: NaiveDate,
) -> Result<Vec<(String, String, String)>> {
    let zone = event
        .timezone
        .parse::<Tz>()
        .map_err(|_| Error::Invalid("invalid recurrence timezone".into()))?;
    // The library runs on the event's wall clock, written as UTC so it adds no zone of its own;
    // each local time is then placed with `local_datetime`, like the hand-written engine. The
    // library on its own drops an occurrence whose local time falls in a DST gap.
    let wall = |local: NaiveDateTime| rrule::Tz::UTC.from_utc_datetime(&local);
    let start_utc = if event.all_day {
        None
    } else {
        Some(
            DateTime::parse_from_rfc3339(&event.start_value)
                .map_err(|_| Error::Invalid("invalid recurring start".into()))?
                .with_timezone(&Utc),
        )
    };
    let start_local = match start_utc {
        Some(start) => start.with_timezone(&zone).naive_local(),
        None => NaiveDate::parse_from_str(&event.start_value, "%Y-%m-%d")
            .map_err(|_| Error::Invalid("invalid recurring start".into()))?
            .and_hms_opt(0, 0, 0)
            .unwrap(),
    };
    // All-day lengths are whole calendar days: adding them as 24-hour spans to local midnight
    // lands an hour short or over across a DST change.
    let all_day_days = if event.all_day {
        let end = NaiveDate::parse_from_str(&event.end_value, "%Y-%m-%d")
            .map_err(|_| Error::Invalid("invalid recurring end".into()))?;
        Some(u64::try_from((end - start_local.date()).num_days().max(0)).unwrap_or(0))
    } else {
        None
    };
    let duration = match (all_day_days, start_utc) {
        (Some(days), _) => chrono::Duration::days(i64::try_from(days).unwrap_or(0)),
        (None, Some(start)) => DateTime::parse_from_rfc3339(&event.end_value)
            .map_err(|_| Error::Invalid("invalid recurring end".into()))?
            .with_timezone(&Utc)
            .signed_duration_since(start),
        (None, None) => unreachable!("timed events have a start instant"),
    };
    let precise_keys = rule.split(';').any(|part| {
        matches!(
            part.split('=').next(),
            Some("BYHOUR" | "BYMINUTE" | "BYSECOND")
        ) || matches!(part, "FREQ=HOURLY" | "FREQ=MINUTELY" | "FREQ=SECONDLY")
    });
    let parts = rule
        .split(';')
        .filter_map(|part| part.split_once('='))
        .collect::<Vec<_>>();
    let part = |name: &str| parts.iter().find(|(key, _)| *key == name).map(|(_, v)| *v);
    let wall_rule = floating_until(rule, zone)?;
    let validated = validated_rfc_rule(&wall_rule, wall(start_local))?;
    // Same lookback as the local expansion: an occurrence starting up to its duration (plus
    // its start time and a DST hour) before `from` can still reach it.
    let after_date = from
        .checked_sub_days(Days::new(
            u64::try_from(duration.num_days().max(0)).unwrap_or(0) + 2,
        ))
        .ok_or_else(|| Error::Invalid("calendar range overflow".into()))?;
    let after = after_date.and_hms_opt(0, 0, 0).unwrap();
    let before = to
        .succ_opt()
        .ok_or_else(|| Error::Invalid("calendar range overflow".into()))?
        .and_hms_opt(0, 0, 0)
        .unwrap();
    // The library walks every step from DTSTART, so a sub-daily rule that started years ago
    // would take minutes. Without COUNT, the steps before the range don't matter: start the
    // walk from the last whole step before it.
    let step_seconds = match part("FREQ") {
        Some("HOURLY") => Some(3600),
        Some("MINUTELY") => Some(60),
        Some("SECONDLY") => Some(1),
        _ => None,
    }
    .map(|unit| {
        unit * i64::from(
            part("INTERVAL")
                .and_then(|v| v.parse::<u32>().ok())
                .unwrap_or(1)
                .max(1),
        )
    });
    let (walk_start, validated) = match step_seconds {
        Some(step) if part("COUNT").is_none() && after > start_local => {
            let steps = (after - start_local).num_seconds() / step;
            let moved = start_local + chrono::Duration::seconds(steps * step);
            match validated_rfc_rule(&wall_rule, wall(moved)) {
                Ok(rule) => (moved, rule),
                // UNTIL ended before the range.
                Err(_) => return Ok(Vec::new()),
            }
        }
        _ => (start_local, validated),
    };
    let set = rrule::RRuleSet::new(wall(walk_start)).rrule(validated);
    // Bound the work as well as the output: steps before the range count too.
    const MAX_STEPS: usize = 1_000_000;
    const MAX_OCCURRENCES: usize = 10_000;
    let budget = std::time::Duration::from_millis(500);
    let started = std::time::Instant::now();
    let mut locals = Vec::new();
    for (steps, date) in (&set).into_iter().enumerate() {
        let local = date.naive_utc();
        if local >= before {
            break;
        }
        if local >= after {
            locals.push(local);
            if locals.len() > MAX_OCCURRENCES {
                return Err(Error::Invalid(
                    "calendar recurrence exceeds the expansion limit".into(),
                ));
            }
        }
        if steps >= MAX_STEPS || (steps % 4096 == 4095 && started.elapsed() > budget) {
            return Err(Error::Invalid(
                "calendar recurrence is too costly to expand".into(),
            ));
        }
    }
    let mut result: Vec<(String, String, String)> = Vec::new();
    for local in locals {
        let day = local.date();
        if let Some(days) = all_day_days {
            let Some(end) = day.checked_add_days(Days::new(days)) else {
                continue;
            };
            if end > from && day <= to {
                result.push((day.to_string(), day.to_string(), end.to_string()));
            }
            continue;
        }
        let start = local_datetime(zone, local)?.with_timezone(&Utc);
        let Some(end) = start.checked_add_signed(duration) else {
            continue;
        };
        // An occurrence ending exactly at midnight belongs to the day before only.
        if last_local_date(start, end, zone) < from || day > to {
            continue;
        }
        let start_value = start.to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
        // A sub-daily step inside a DST gap lands on the step after it.
        if result.last().is_some_and(|last| last.1 == start_value) {
            continue;
        }
        result.push((
            if precise_keys {
                start_value.clone()
            } else {
                day.to_string()
            },
            start_value,
            end.to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
        ));
    }
    Ok(result)
}

/// Refuses a rule that gives the event no occurrence from its real start (for example an UNTIL
/// before the start): the event would be stored but shown nowhere.
pub(super) fn ensure_occurs(
    all_day: bool,
    start_value: &str,
    timezone: &str,
    rule: &str,
) -> Result<()> {
    let zone = timezone
        .parse::<Tz>()
        .map_err(|_| Error::Invalid(format!("unknown IANA timezone {timezone:?}")))?;
    let tz: rrule::Tz = zone.into();
    let start = if all_day {
        let date = NaiveDate::parse_from_str(start_value, "%Y-%m-%d")
            .map_err(|_| Error::Invalid("invalid recurring start".into()))?;
        local_datetime(zone, date.and_hms_opt(0, 0, 0).unwrap())?.with_timezone(&tz)
    } else {
        DateTime::parse_from_rfc3339(start_value)
            .map_err(|_| Error::Invalid("invalid recurring start".into()))?
            .with_timezone(&tz)
    };
    let never =
        || Error::Invalid("the repeat rule has no occurrence on or after the event's start".into());
    let validated = validated_rfc_rule(rule, start).map_err(|_| never())?;
    (&rrule::RRuleSet::new(start).rrule(validated))
        .into_iter()
        .next()
        .map(|_| ())
        .ok_or_else(never)
}

/// Adapt date-only and floating UNTIL values to the event's timezone before validation.
pub(super) fn validated_rfc_rule(rule: &str, start: DateTime<rrule::Tz>) -> Result<rrule::RRule> {
    let mut parsed = rule
        .parse::<rrule::RRule<rrule::Unvalidated>>()
        .map_err(|error| Error::Invalid(format!("invalid recurrence rule: {error}")))?;
    if let Some(value) = rule.split(';').find_map(|part| part.strip_prefix("UNTIL="))
        && !value.ends_with('Z')
    {
        let local = if value.len() == 8 {
            NaiveDate::parse_from_str(value, "%Y%m%d")
                .ok()
                .and_then(|date| date.and_hms_opt(23, 59, 59))
        } else {
            NaiveDateTime::parse_from_str(value, "%Y%m%dT%H%M%S").ok()
        }
        .ok_or_else(|| Error::Invalid("invalid recurrence UNTIL".into()))?;
        let until = start
            .timezone()
            .from_local_datetime(&local)
            .latest()
            .ok_or_else(|| Error::Invalid("invalid recurrence UNTIL".into()))?;
        parsed = parsed.until(until.with_timezone(&rrule::Tz::UTC));
    }
    parsed
        .validate(start)
        .map_err(|error| Error::Invalid(format!("invalid recurrence rule: {error}")))
}

/// How a Board task repeats: a small RRULE subset, stricter than events' because a task repeats
/// one occurrence at a time, when it is completed.
#[derive(Debug, Clone, PartialEq, Eq)]
struct TaskRule {
    frequency: Frequency,
    interval: u32,
    /// WEEKLY only; empty means the anchor's weekday.
    weekdays: Vec<Weekday>,
    /// MONTHLY only; `None` means the anchor's day of the month.
    month_day: Option<u32>,
}

/// A number written only with ASCII digits: `str::parse` would also take a leading `+`, which the
/// UI's rule parser (`ui/src/views/planner/taskRepeat.ts`) refuses.
fn parse_digits(field: &str) -> Option<u32> {
    if field.is_empty() || !field.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    field.parse().ok()
}

fn parse_task_rule(value: &str) -> Result<TaskRule> {
    let value = value.trim().to_ascii_uppercase();
    let value = value.strip_prefix("RRULE:").unwrap_or(&value);
    let mut frequency = None;
    let mut interval = None;
    let mut weekdays: Option<Vec<Weekday>> = None;
    let mut month_day = None;
    for part in value.split(';').filter(|part| !part.trim().is_empty()) {
        let (key, field) = part
            .split_once('=')
            .ok_or_else(|| Error::Invalid(format!("invalid repeat rule part {part:?}")))?;
        let duplicate = || Error::Invalid(format!("repeat rule has {key} twice"));
        match key {
            "FREQ" => {
                let parsed = match field {
                    "DAILY" => Frequency::Daily,
                    "WEEKLY" => Frequency::Weekly,
                    "MONTHLY" => Frequency::Monthly,
                    "YEARLY" => Frequency::Yearly,
                    _ => {
                        return Err(Error::Invalid(
                            "a task repeats DAILY, WEEKLY, MONTHLY or YEARLY".into(),
                        ));
                    }
                };
                if frequency.replace(parsed).is_some() {
                    return Err(duplicate());
                }
            }
            "INTERVAL" => {
                let parsed = parse_digits(field)
                    .filter(|value| (1..=366).contains(value))
                    .ok_or_else(|| Error::Invalid("repeat INTERVAL must be 1–366".into()))?;
                if interval.replace(parsed).is_some() {
                    return Err(duplicate());
                }
            }
            "BYDAY" => {
                let mut days = field
                    .split(',')
                    .map(|day| {
                        parse_weekday(day.trim()).ok_or_else(|| {
                            Error::Invalid(format!(
                                "repeat BYDAY takes plain weekdays (MO, TU, …), not {day:?}"
                            ))
                        })
                    })
                    .collect::<Result<Vec<_>>>()?;
                days.sort_by_key(|day| day.num_days_from_monday());
                days.dedup();
                if weekdays.replace(days).is_some() {
                    return Err(duplicate());
                }
            }
            "BYMONTHDAY" => {
                let parsed = parse_digits(field)
                    .filter(|day| (1..=31).contains(day))
                    .ok_or_else(|| {
                        Error::Invalid("repeat BYMONTHDAY must be one day, 1–31".into())
                    })?;
                if month_day.replace(parsed).is_some() {
                    return Err(duplicate());
                }
            }
            "COUNT" | "UNTIL" => {
                return Err(Error::Invalid(format!(
                    "a task repeats until you turn repeating off, so {key} isn't supported"
                )));
            }
            other => {
                return Err(Error::Invalid(format!(
                    "{other} isn't supported in a task's repeat rule; use FREQ, INTERVAL, BYDAY \
                     or BYMONTHDAY"
                )));
            }
        }
    }
    let frequency = frequency.ok_or_else(|| Error::Invalid("a repeat rule needs FREQ".into()))?;
    let weekdays = weekdays.unwrap_or_default();
    if !weekdays.is_empty() && frequency != Frequency::Weekly {
        return Err(Error::Invalid("repeat BYDAY needs FREQ=WEEKLY".into()));
    }
    if month_day.is_some() && frequency != Frequency::Monthly {
        return Err(Error::Invalid(
            "repeat BYMONTHDAY needs FREQ=MONTHLY".into(),
        ));
    }
    Ok(TaskRule {
        frequency,
        interval: interval.unwrap_or(1),
        weekdays,
        month_day,
    })
}

/// A Board task's repeat rule in its stored form (`FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,TH`), or
/// `None` for an empty one. Refuses COUNT, UNTIL, WKST and anything else outside FREQ, INTERVAL,
/// BYDAY (weekly) and one BYMONTHDAY (monthly).
pub(super) fn normalize_task_rule(value: &str) -> Result<Option<String>> {
    if value.trim().is_empty() {
        return Ok(None);
    }
    let rule = parse_task_rule(value)?;
    let frequency = match rule.frequency {
        Frequency::Daily => "DAILY",
        Frequency::Weekly => "WEEKLY",
        Frequency::Monthly => "MONTHLY",
        Frequency::Yearly => "YEARLY",
    };
    let mut parts = vec![format!("FREQ={frequency}")];
    if rule.interval != 1 {
        parts.push(format!("INTERVAL={}", rule.interval));
    }
    if !rule.weekdays.is_empty() {
        let days: Vec<&str> = rule.weekdays.iter().map(|day| weekday_name(*day)).collect();
        parts.push(format!("BYDAY={}", days.join(",")));
    }
    if let Some(day) = rule.month_day {
        parts.push(format!("BYMONTHDAY={day}"));
    }
    Ok(Some(parts.join(";")))
}

/// `day` of the month `months` after `year`/`month` (1-based), clamped to that month's last day:
/// the 31st in April is the 30th, the 29th of February in 2027 the 28th.
fn clamped_day(year: i32, month: u32, months: i64, day: u32) -> Option<NaiveDate> {
    let index = i64::from(year) * 12 + i64::from(month) - 1 + months;
    let year = i32::try_from(index.div_euclid(12)).ok()?;
    let month = u32::try_from(index.rem_euclid(12)).ok()? + 1;
    (28..=day.max(28))
        .rev()
        .find_map(|last| NaiveDate::from_ymd_opt(year, month, day.min(last)))
}

/// The next date a repeating task is due: the first occurrence of `rule` strictly after `anchor`
/// (the old due date, or the day it was completed when it had none) and not before `not_before`
/// (the completion day), so completing late doesn't create a task that is already overdue.
/// INTERVAL counts days, weeks (Monday-based), months or years from the anchor's; a month day past
/// the month's end falls on its last day.
pub(super) fn next_occurrence(
    rule: &str,
    anchor: NaiveDate,
    not_before: NaiveDate,
) -> Result<NaiveDate> {
    let rule = parse_task_rule(rule)?;
    let too_far = || Error::Invalid("the next repeat would be too far in the future".into());
    let floor = anchor.succ_opt().ok_or_else(too_far)?.max(not_before);
    let interval = i64::from(rule.interval);
    match rule.frequency {
        Frequency::Daily => {
            let days = (floor - anchor).num_days();
            let steps = (days + interval - 1) / interval;
            anchor
                .checked_add_days(Days::new(
                    u64::try_from(steps * interval).map_err(|_| too_far())?,
                ))
                .ok_or_else(too_far)
        }
        Frequency::Weekly => {
            let weekdays = if rule.weekdays.is_empty() {
                vec![anchor.weekday()]
            } else {
                rule.weekdays
            };
            let first_week = start_of_week(anchor, Weekday::Mon);
            let mut day = floor;
            // Within `interval` weeks every wanted weekday comes round in a counted week.
            for _ in 0..(7 * interval + 7) {
                let weeks = (start_of_week(day, Weekday::Mon) - first_week).num_days() / 7;
                if weeks % interval == 0 && weekdays.contains(&day.weekday()) {
                    return Ok(day);
                }
                day = day.succ_opt().ok_or_else(too_far)?;
            }
            Err(too_far())
        }
        Frequency::Monthly | Frequency::Yearly => {
            let (step, day) = if rule.frequency == Frequency::Monthly {
                (interval, rule.month_day.unwrap_or(anchor.day()))
            } else {
                (interval * 12, anchor.day())
            };
            let months_to_floor = i64::from(floor.year() - anchor.year()) * 12
                + i64::from(floor.month())
                - i64::from(anchor.month());
            // Start one step before the floor's month: a clamped day can land before the floor.
            let mut months = (months_to_floor.max(0) / step).saturating_sub(1) * step;
            for _ in 0..4 {
                let date =
                    clamped_day(anchor.year(), anchor.month(), months, day).ok_or_else(too_far)?;
                if date >= floor {
                    return Ok(date);
                }
                months += step;
            }
            Err(too_far())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn event() -> PlannerEvent {
        PlannerEvent {
            id: "event".into(),
            series_id: None,
            title: "Standup".into(),
            description: String::new(),
            location: String::new(),
            meeting_url: None,
            participants: vec![],
            epic_id: None,
            color: None,
            all_day: false,
            start_value: "2026-03-23T08:00:00.000Z".into(),
            end_value: "2026-03-23T09:00:00.000Z".into(),
            timezone: "Europe/Zurich".into(),
            recurrence_rule: Some("FREQ=DAILY;UNTIL=20260331".into()),
            revision: 1,
            created_at: String::new(),
            updated_at: String::new(),
            archived_at: None,
            trashed_at: None,
        }
    }

    fn daily_at(start: &str, end: &str) -> PlannerEvent {
        let mut e = event();
        e.start_value = start.into();
        e.end_value = end.into();
        e.recurrence_rule = Some("FREQ=DAILY".into());
        e
    }

    #[test]
    fn dst_gap_occurrence_is_shifted_forward_not_an_error() {
        // 02:30 Europe/Zurich does not exist on 2026-03-29.
        let e = daily_at("2026-03-27T01:30:00.000Z", "2026-03-27T02:00:00.000Z");
        let d = |day| NaiveDate::from_ymd_opt(2026, 3, day).unwrap();
        let o = expand(&e, d(28), d(30)).unwrap();
        assert_eq!(o.len(), 3);
        assert_eq!(o[0].1, "2026-03-28T01:30:00.000Z");
        assert_eq!(o[1].1, "2026-03-29T01:30:00.000Z"); // 03:30 CEST
        assert_eq!(o[1].2, "2026-03-29T02:00:00.000Z");
        assert_eq!(o[2].1, "2026-03-30T00:30:00.000Z");
    }

    #[test]
    fn dst_ambiguous_occurrence_uses_first_instant() {
        // 02:30 Europe/Zurich happens twice on 2026-10-25; the earlier (CEST) one wins.
        let e = daily_at("2026-10-23T00:30:00.000Z", "2026-10-23T01:00:00.000Z");
        let d = |day| NaiveDate::from_ymd_opt(2026, 10, day).unwrap();
        let o = expand(&e, d(25), d(25)).unwrap();
        assert_eq!(o.len(), 1);
        assert_eq!(o[0].1, "2026-10-25T00:30:00.000Z");
    }

    #[test]
    fn dst_gap_shifts_by_the_gap_length_for_half_hour_and_midnight_gaps() {
        // Lord Howe: 02:00 -> 02:30 on 2026-10-04, so 02:15 becomes 02:45 (+11:00).
        let mut e = daily_at("2026-10-01T15:45:00.000Z", "2026-10-01T16:15:00.000Z");
        e.timezone = "Australia/Lord_Howe".into();
        let d = |day| NaiveDate::from_ymd_opt(2026, 10, day).unwrap();
        let o = expand(&e, d(4), d(4)).unwrap();
        assert_eq!(o[0].0, "2026-10-04");
        assert_eq!(o[0].1, "2026-10-03T15:45:00.000Z");
        assert_eq!(o[0].2, "2026-10-03T16:15:00.000Z");
        // Havana: 00:00 -> 01:00 on 2026-03-08, so 00:30 becomes 01:30 (-04:00).
        let mut e = daily_at("2026-03-05T05:30:00.000Z", "2026-03-05T06:30:00.000Z");
        e.timezone = "America/Havana".into();
        let d = |day| NaiveDate::from_ymd_opt(2026, 3, day).unwrap();
        let o = expand(&e, d(8), d(8)).unwrap();
        assert_eq!(o[0].0, "2026-03-08");
        assert_eq!(o[0].1, "2026-03-08T05:30:00.000Z");
        assert_eq!(o[0].2, "2026-03-08T06:30:00.000Z");
    }

    fn utc_timed(start: &str, end: &str, rule: Option<&str>) -> PlannerEvent {
        let mut event = event();
        event.timezone = "UTC".into();
        event.start_value = start.into();
        event.end_value = end.into();
        event.recurrence_rule = rule.map(Into::into);
        event
    }

    fn days(event: &PlannerEvent, from: (u32, u32), to: (u32, u32)) -> Vec<String> {
        expand(
            event,
            NaiveDate::from_ymd_opt(2026, from.0, from.1).unwrap(),
            NaiveDate::from_ymd_opt(2026, to.0, to.1).unwrap(),
        )
        .unwrap()
        .into_iter()
        .map(|occurrence| occurrence.0)
        .collect()
    }

    #[test]
    fn timed_event_ending_at_midnight_stays_on_its_start_day() {
        let event = utc_timed("2026-03-27T22:00:00.000Z", "2026-03-28T00:00:00.000Z", None);
        assert_eq!(days(&event, (3, 27), (3, 27)), vec!["2026-03-27"]);
        assert!(days(&event, (3, 28), (3, 28)).is_empty());
        // Ending one millisecond past midnight still reaches the next day.
        let event = utc_timed("2026-03-27T22:00:00.000Z", "2026-03-28T00:00:00.001Z", None);
        assert_eq!(days(&event, (3, 28), (3, 28)), vec!["2026-03-27"]);
    }

    #[test]
    fn recurring_timed_event_ending_at_midnight_stays_on_its_start_day() {
        let event = utc_timed(
            "2026-03-27T22:00:00.000Z",
            "2026-03-28T00:00:00.000Z",
            Some("FREQ=DAILY;UNTIL=20260330"),
        );
        assert_eq!(days(&event, (3, 28), (3, 28)), vec!["2026-03-28"]);
        assert_eq!(days(&event, (3, 29), (3, 29)), vec!["2026-03-29"]);
        let all = days(&event, (3, 27), (3, 30));
        assert_eq!(all.len(), 4);
    }

    #[test]
    fn zero_length_timed_events_appear_on_their_day() {
        let midnight = utc_timed("2026-03-28T00:00:00.000Z", "2026-03-28T00:00:00.000Z", None);
        assert_eq!(days(&midnight, (3, 28), (3, 28)), vec!["2026-03-28"]);
        assert!(days(&midnight, (3, 27), (3, 27)).is_empty());
        let recurring = utc_timed(
            "2026-03-28T00:00:00.000Z",
            "2026-03-28T00:00:00.000Z",
            Some("FREQ=DAILY;UNTIL=20260330"),
        );
        assert_eq!(
            days(&recurring, (3, 28), (3, 29)),
            vec!["2026-03-28", "2026-03-29"]
        );
        assert!(days(&recurring, (3, 27), (3, 27)).is_empty());
    }

    #[test]
    fn all_day_end_stays_exclusive() {
        let mut event = utc_timed("2026-03-27", "2026-03-28", None);
        event.all_day = true;
        assert_eq!(days(&event, (3, 27), (3, 27)), vec!["2026-03-27"]);
        assert!(days(&event, (3, 28), (3, 28)).is_empty());
    }

    #[test]
    fn recurring_wall_clock_survives_dst() {
        let occurrences = expand(
            &event(),
            NaiveDate::from_ymd_opt(2026, 3, 27).unwrap(),
            NaiveDate::from_ymd_opt(2026, 3, 30).unwrap(),
        )
        .unwrap();
        assert_eq!(occurrences[0].1, "2026-03-27T08:00:00.000Z");
        assert_eq!(occurrences[2].1, "2026-03-29T07:00:00.000Z");
    }

    #[test]
    fn supported_rules_are_normalized_and_invalid_fields_rejected() {
        assert_eq!(
            normalize_rule(Some(
                "RRULE:FREQ=WEEKLY;BYDAY=MO,WE;INTERVAL=2;WKST=SU".into()
            ))
            .unwrap(),
            Some("FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,WE;WKST=SU".into())
        );
        assert!(normalize_rule(Some("FREQ=YEARLY".into())).is_ok());
        assert!(normalize_rule(Some("FREQ=DAILY;COUNT=3".into())).is_ok());
        assert!(normalize_rule(Some("FREQ=WEEKLY;WKST=NO".into())).is_err());
        assert_eq!(
            normalize_rule(Some("FREQ=MONTHLY;BYMONTHDAY=1,15,-1;INTERVAL=2".into())).unwrap(),
            Some("FREQ=MONTHLY;INTERVAL=2;BYMONTHDAY=1,15,-1".into())
        );
        for rule in [
            "FREQ=MONTHLY;BYMONTHDAY=0",
            "FREQ=MONTHLY;BYMONTHDAY=32",
            "FREQ=MONTHLY;BYMONTHDAY=-32",
            "FREQ=MONTHLY;BYMONTHDAY=",
            "FREQ=WEEKLY;BYMONTHDAY=1",
        ] {
            assert!(normalize_rule(Some(rule.into())).is_err(), "{rule}");
        }
    }

    #[test]
    fn yearly_and_count_rules_expand() {
        let mut event = event();
        event.all_day = true;
        event.start_value = "2024-02-29".into();
        event.end_value = "2024-03-01".into();
        event.recurrence_rule = Some("FREQ=YEARLY".into());
        let days = |event: &PlannerEvent| {
            expand(
                event,
                NaiveDate::from_ymd_opt(2024, 1, 1).unwrap(),
                NaiveDate::from_ymd_opt(2033, 1, 1).unwrap(),
            )
            .unwrap()
            .into_iter()
            .map(|occurrence| occurrence.0)
            .collect::<Vec<_>>()
        };
        assert_eq!(days(&event), vec!["2024-02-29", "2028-02-29", "2032-02-29"]);
        event.start_value = "2026-11-03".into();
        event.end_value = "2026-11-04".into();
        event.recurrence_rule = Some("FREQ=YEARLY;INTERVAL=2".into());
        assert_eq!(
            days(&event),
            vec!["2026-11-03", "2028-11-03", "2030-11-03", "2032-11-03"]
        );
        event.recurrence_rule = Some("FREQ=DAILY;INTERVAL=2;COUNT=3".into());
        assert_eq!(days(&event), vec!["2026-11-03", "2026-11-05", "2026-11-07"]);
        event.recurrence_rule = Some("FREQ=WEEKLY;COUNT=2".into());
        assert_eq!(days(&event), vec!["2026-11-03", "2026-11-10"]);
    }

    #[test]
    fn month_days_skip_invalid_dates_and_support_negative_days_and_leap_years() {
        let mut event = event();
        event.all_day = true;
        event.start_value = "2028-01-31".into();
        event.end_value = "2028-02-01".into();
        event.recurrence_rule = Some("FREQ=MONTHLY;BYMONTHDAY=31,-1;UNTIL=20280430".into());
        let occurrences = expand(
            &event,
            NaiveDate::from_ymd_opt(2028, 1, 1).unwrap(),
            NaiveDate::from_ymd_opt(2028, 5, 31).unwrap(),
        )
        .unwrap();
        assert_eq!(
            occurrences
                .iter()
                .map(|occurrence| occurrence.0.as_str())
                .collect::<Vec<_>>(),
            vec!["2028-01-31", "2028-02-29", "2028-03-31", "2028-04-30"]
        );
        event.recurrence_rule = Some("FREQ=MONTHLY;BYMONTHDAY=31".into());
        assert_eq!(
            expand(
                &event,
                NaiveDate::from_ymd_opt(2028, 2, 1).unwrap(),
                NaiveDate::from_ymd_opt(2028, 4, 30).unwrap()
            )
            .unwrap()
            .iter()
            .map(|occurrence| occurrence.0.as_str())
            .collect::<Vec<_>>(),
            vec!["2028-03-31"]
        );
    }

    #[test]
    fn month_days_combine_with_weekdays_and_intervals() {
        let base = NaiveDate::from_ymd_opt(2026, 1, 1).unwrap();
        let rule = parse_rule("FREQ=MONTHLY;INTERVAL=2;BYMONTHDAY=1,2,3,4,5,6,7;BYDAY=MO").unwrap();
        assert!(occurs(
            &rule,
            base,
            NaiveDate::from_ymd_opt(2026, 3, 2).unwrap()
        ));
        assert!(!occurs(
            &rule,
            base,
            NaiveDate::from_ymd_opt(2026, 2, 2).unwrap()
        ));
        assert!(!occurs(
            &rule,
            base,
            NaiveDate::from_ymd_opt(2026, 3, 3).unwrap()
        ));
        let daily = parse_rule("FREQ=DAILY;BYMONTHDAY=-1").unwrap();
        assert!(occurs(
            &daily,
            base,
            NaiveDate::from_ymd_opt(2026, 2, 28).unwrap()
        ));
        assert!(!occurs(
            &daily,
            base,
            NaiveDate::from_ymd_opt(2026, 2, 27).unwrap()
        ));
    }

    #[test]
    fn week_start_controls_multi_week_intervals() {
        let mut event = event();
        event.start_value = "2026-03-25T08:00:00.000Z".into();
        event.end_value = "2026-03-25T09:00:00.000Z".into();
        event.recurrence_rule = Some("FREQ=WEEKLY;INTERVAL=2;BYDAY=SU;WKST=SU".into());

        let occurrences = expand(
            &event,
            NaiveDate::from_ymd_opt(2026, 3, 25).unwrap(),
            NaiveDate::from_ymd_opt(2026, 4, 12).unwrap(),
        )
        .unwrap();

        assert_eq!(
            occurrences
                .iter()
                .map(|occurrence| occurrence.0.as_str())
                .collect::<Vec<_>>(),
            vec!["2026-04-05"]
        );
    }

    #[test]
    fn rfc_all_day_occurrences_keep_whole_days_across_a_dst_change() {
        // Ordinal BYDAY takes the RFC path; Zurich falls back on 2026-10-25, the last Sunday.
        let mut event = event();
        event.all_day = true;
        event.start_value = "2026-09-27".into();
        event.end_value = "2026-09-28".into();
        event.recurrence_rule = Some("FREQ=MONTHLY;BYDAY=-1SU".into());
        let d = |month, day| NaiveDate::from_ymd_opt(2026, month, day).unwrap();
        assert_eq!(
            expand(&event, d(10, 25), d(10, 25)).unwrap(),
            vec![(
                "2026-10-25".to_string(),
                "2026-10-25".to_string(),
                "2026-10-26".to_string()
            )]
        );
        assert!(expand(&event, d(10, 26), d(10, 26)).unwrap().is_empty());
        // Spring forward (2027-03-28) must not stretch a two-day occurrence into a third.
        event.end_value = "2026-09-29".into();
        let spring = expand(
            &event,
            NaiveDate::from_ymd_opt(2027, 3, 28).unwrap(),
            NaiveDate::from_ymd_opt(2027, 3, 31).unwrap(),
        )
        .unwrap();
        assert_eq!(spring.len(), 1);
        assert_eq!(spring[0].2, "2027-03-30");
    }

    #[test]
    fn recurring_events_longer_than_a_day_reach_ranges_days_after_their_start() {
        // Monday 22:00 to Thursday 02:00 (52 hours), on the local and the RFC path.
        let d = |day| NaiveDate::from_ymd_opt(2026, 4, day).unwrap();
        for rule in ["FREQ=WEEKLY", "FREQ=MONTHLY;BYDAY=1MO"] {
            let mut event = utc_timed(
                "2026-04-06T22:00:00.000Z",
                "2026-04-09T02:00:00.000Z",
                Some(rule),
            );
            event.timezone = "UTC".into();
            for day in [7, 8, 9] {
                let found = expand(&event, d(day), d(day)).unwrap();
                assert_eq!(found.len(), 1, "{rule} on 2026-04-{day:02}");
                assert_eq!(found[0].1, "2026-04-06T22:00:00.000Z");
            }
            assert!(expand(&event, d(10), d(10)).unwrap().is_empty(), "{rule}");
        }
    }

    #[test]
    fn rfc_ranges_bordering_a_midnight_dst_gap_still_expand() {
        // Havana skips 00:00–01:00 on 2026-03-08, Cairo on 2026-04-24. A timed UNTIL takes the
        // RFC path, whose range boundaries are local midnights.
        let mut havana = daily_at("2026-03-01T15:00:00.000Z", "2026-03-01T16:00:00.000Z");
        havana.timezone = "America/Havana".into();
        havana.recurrence_rule = Some("FREQ=DAILY;UNTIL=20261231T235959Z".into());
        let d = |month, day| NaiveDate::from_ymd_opt(2026, month, day).unwrap();
        for day in [7, 8, 9, 10] {
            assert_eq!(
                expand(&havana, d(3, day), d(3, day)).unwrap().len(),
                1,
                "03-{day}"
            );
        }
        let mut cairo = havana.clone();
        cairo.timezone = "Africa/Cairo".into();
        cairo.all_day = true;
        cairo.start_value = "2026-04-24".into();
        cairo.end_value = "2026-04-25".into();
        cairo.recurrence_rule = Some("FREQ=WEEKLY;BYDAY=FR;UNTIL=20261231T235959Z".into());
        assert_eq!(
            expand(&cairo, d(4, 23), d(4, 26)).unwrap()[0].0,
            "2026-04-24".to_string()
        );
    }

    #[test]
    fn sub_daily_rules_from_long_ago_start_near_the_range() {
        let d = |y, m, day| NaiveDate::from_ymd_opt(y, m, day).unwrap();
        let mut event = utc_timed(
            "1970-01-01T00:00:00.000Z",
            "1970-01-01T00:05:00.000Z",
            Some("FREQ=MINUTELY;INTERVAL=15"),
        );
        let found = expand(&event, d(2026, 3, 10), d(2026, 3, 10)).unwrap();
        assert_eq!(found.len(), 96);
        assert_eq!(found[0].1, "2026-03-10T00:00:00.000Z");
        // The jump keeps the library's wall-clock stepping across DST changes.
        event.timezone = "Europe/Zurich".into();
        event.start_value = "2025-01-01T08:00:00.000Z".into();
        event.end_value = "2025-01-01T08:30:00.000Z".into();
        event.recurrence_rule = Some("FREQ=HOURLY;INTERVAL=5".into());
        let jumped = expand(&event, d(2026, 4, 1), d(2026, 4, 2)).unwrap();
        let tz: rrule::Tz = "Europe/Zurich".parse::<Tz>().unwrap().into();
        let start = DateTime::parse_from_rfc3339(&event.start_value)
            .unwrap()
            .with_timezone(&tz);
        let walked = rrule::RRuleSet::new(start)
            .rrule(validated_rfc_rule("FREQ=HOURLY;INTERVAL=5", start).unwrap())
            .after(tz.with_ymd_and_hms(2026, 4, 1, 0, 0, 0).unwrap())
            .before(tz.with_ymd_and_hms(2026, 4, 3, 0, 0, 0).unwrap())
            .all(100)
            .dates
            .into_iter()
            .map(|date| {
                date.with_timezone(&Utc)
                    .to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
            })
            .collect::<Vec<_>>();
        assert_eq!(jumped.into_iter().map(|o| o.1).collect::<Vec<_>>(), walked);
    }

    #[test]
    fn expansion_that_would_walk_millions_of_steps_is_refused() {
        // COUNT must be counted from the start, so no jump: the step budget stops it.
        let event = utc_timed(
            "1970-01-01T00:00:00.000Z",
            "1970-01-01T00:00:01.000Z",
            Some("FREQ=SECONDLY;COUNT=2000000000"),
        );
        let d = NaiveDate::from_ymd_opt(2026, 3, 10).unwrap();
        let error = expand(&event, d, d).unwrap_err();
        assert!(
            matches!(&error, Error::Invalid(m) if m.contains("too costly")),
            "{error:?}"
        );
    }

    #[test]
    fn rfc_occurrence_ending_at_midnight_stays_on_its_start_day() {
        let event = utc_timed(
            "2026-03-27T22:00:00.000Z",
            "2026-03-28T00:00:00.000Z",
            Some("FREQ=WEEKLY;UNTIL=20261231T235959Z"),
        );
        assert!(days(&event, (3, 28), (3, 28)).is_empty());
        assert_eq!(days(&event, (3, 27), (3, 27)), vec!["2026-03-27"]);
    }

    #[test]
    fn count_rules_end_after_their_last_occurrence() {
        let mut event = event();
        event.all_day = true;
        event.start_value = "2000-01-01".into();
        event.end_value = "2000-01-02".into();
        event.recurrence_rule = Some("FREQ=DAILY;COUNT=10000".into());
        let found = expand(
            &event,
            NaiveDate::from_ymd_opt(2027, 5, 17).unwrap(),
            NaiveDate::from_ymd_opt(2027, 5, 22).unwrap(),
        )
        .unwrap();
        // 2000-01-01 plus 9,999 days.
        assert_eq!(
            found.into_iter().map(|o| o.0).collect::<Vec<_>>(),
            vec!["2027-05-17", "2027-05-18"]
        );
    }

    #[test]
    fn a_rule_must_occur_from_the_real_start() {
        assert!(
            ensure_occurs(
                false,
                "2026-03-02T09:00:00Z",
                "UTC",
                "FREQ=DAILY;UNTIL=20260101"
            )
            .is_err()
        );
        assert!(
            ensure_occurs(
                false,
                "2026-03-02T09:00:00Z",
                "UTC",
                "FREQ=MONTHLY;BYDAY=1MO;UNTIL=20200101T000000Z"
            )
            .is_err()
        );
        assert!(ensure_occurs(true, "2026-03-02", "UTC", "FREQ=DAILY;UNTIL=20260302").is_ok());
        assert!(
            ensure_occurs(false, "2026-03-04T09:00:00Z", "UTC", "FREQ=WEEKLY;BYDAY=MO").is_ok()
        );
    }

    use proptest::strategy::Strategy as _;

    proptest::proptest! {
        #![proptest_config(proptest::prelude::ProptestConfig { cases: 400, ..Default::default() })]
        /// The hand-written engine and the RFC library agree on the rules both accept, in zones
        /// whose clocks jump at midnight or by half an hour as well as ordinary ones.
        #[test]
        fn both_recurrence_engines_agree(
            zone in proptest::sample::select(vec![
                "UTC", "Europe/Zurich", "America/Havana", "Africa/Cairo",
                "America/Santiago", "Australia/Lord_Howe", "America/New_York",
            ]),
            all_day in proptest::bool::ANY,
            start_day in 0u64..730,
            minute in proptest::sample::select(vec![0u32, 30, 9 * 60, 23 * 60 + 30]),
            length in proptest::sample::select(vec![30i64, 60, 24 * 60, 3 * 24 * 60]),
            freq in 0usize..4,
            interval in 1u32..4,
            weekdays in proptest::sample::subsequence(vec!["MO", "WE", "FR", "SU"], 0..3),
            month_day in proptest::option::of(1i32..29),
            limit in proptest::option::of(proptest::prop_oneof![
                (1u32..40).prop_map(|count| format!("COUNT={count}")),
                (30u64..400).prop_map(|days| format!("UNTIL=+{days}")),
            ]),
            offset in 0u64..400,
            span in 0u64..40,
        ) {
            use proptest::prelude::*;
            let base = NaiveDate::from_ymd_opt(2025, 1, 1).unwrap() + Days::new(start_day);
            let mut parts = vec![format!("FREQ={}", ["DAILY", "WEEKLY", "MONTHLY", "YEARLY"][freq])];
            if interval > 1 {
                parts.push(format!("INTERVAL={interval}"));
            }
            if freq == 1 && !weekdays.is_empty() {
                parts.push(format!("BYDAY={}", weekdays.join(",")));
            }
            if freq == 2 && let Some(day) = month_day {
                parts.push(format!("BYMONTHDAY={day}"));
            }
            if let Some(limit) = &limit {
                parts.push(match limit.strip_prefix("UNTIL=+") {
                    Some(days) => format!(
                        "UNTIL={}",
                        (base + Days::new(days.parse().unwrap())).format("%Y%m%d")
                    ),
                    None => limit.clone(),
                });
            }
            let rule = parts.join(";");
            prop_assume!(parse_rule(&rule).is_ok());
            let tz: Tz = zone.parse().unwrap();
            let mut event = event();
            event.timezone = zone.into();
            event.all_day = all_day;
            event.recurrence_rule = Some(rule.clone());
            if all_day {
                event.start_value = base.to_string();
                event.end_value = (base + Days::new(1 + u64::try_from(length / 1440).unwrap())).to_string();
            } else {
                let start = local_datetime(tz, base.and_hms_opt(minute / 60, minute % 60, 0).unwrap())
                    .unwrap()
                    .with_timezone(&Utc);
                event.start_value = start.to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
                event.end_value = (start + chrono::Duration::minutes(length))
                    .to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
            }
            let from = base + Days::new(offset);
            let to = from + Days::new(span);
            let local = expand(&event, from, to).unwrap();
            let library = expand_rfc(&event, &rule, from, to).unwrap();
            prop_assert_eq!(local, library, "{} in {} from {}", rule, zone, event.start_value);
        }
    }

    #[test]
    fn non_ascii_until_is_an_error_not_a_panic() {
        for until in [
            "2026032é",           // 2-byte char straddles byte 8
            "202603€",            // 3-byte char straddles byte 8
            "202603😀",           // 4-byte char straddles byte 8
            "é2026032",           // multi-byte char first
            "２０２６０３２７",   // full-width digits
            "日本語日本語日本語", // long, all multi-byte
        ] {
            let error = parse_rule(&format!("FREQ=DAILY;UNTIL={until}")).unwrap_err();
            assert!(
                matches!(&error, Error::Invalid(m) if m == "recurrence UNTIL must start with YYYYMMDD"),
                "{until:?} gave {error:?}"
            );
        }
        assert!(parse_rule("FREQ=DAILY;UNTIL=20260331T235959Z").is_ok());
    }
}

#[cfg(test)]
mod task_rule_tests {
    use super::*;

    fn d(text: &str) -> NaiveDate {
        NaiveDate::parse_from_str(text, "%Y-%m-%d").unwrap()
    }

    fn next(rule: &str, anchor: &str, not_before: &str) -> String {
        next_occurrence(rule, d(anchor), d(not_before))
            .unwrap()
            .to_string()
    }

    #[test]
    fn rules_are_normalized_and_only_the_task_subset_is_accepted() {
        let ok = |rule: &str| normalize_task_rule(rule).unwrap();
        assert_eq!(ok(""), None);
        assert_eq!(ok("rrule:freq=daily"), Some("FREQ=DAILY".into()));
        assert_eq!(
            ok("FREQ=WEEKLY;BYDAY=FR,MO,MO;INTERVAL=2;"),
            Some("FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,FR".into())
        );
        assert_eq!(
            ok("FREQ=MONTHLY;BYMONTHDAY=31"),
            Some("FREQ=MONTHLY;BYMONTHDAY=31".into())
        );
        assert_eq!(ok("FREQ=YEARLY;INTERVAL=1"), Some("FREQ=YEARLY".into()));
        for (rule, says) in [
            ("FREQ=DAILY;COUNT=3", "COUNT isn't supported"),
            ("FREQ=DAILY;UNTIL=20270101", "UNTIL isn't supported"),
            ("FREQ=WEEKLY;WKST=SU", "WKST isn't supported"),
            ("FREQ=HOURLY", "DAILY, WEEKLY, MONTHLY or YEARLY"),
            ("FREQ=MONTHLY;BYDAY=MO", "BYDAY needs FREQ=WEEKLY"),
            ("FREQ=WEEKLY;BYDAY=1MO", "plain weekdays"),
            ("FREQ=WEEKLY;BYMONTHDAY=3", "BYMONTHDAY needs FREQ=MONTHLY"),
            ("FREQ=MONTHLY;BYMONTHDAY=1,15", "one day"),
            ("FREQ=MONTHLY;BYMONTHDAY=-1", "one day"),
            ("FREQ=DAILY;INTERVAL=0", "INTERVAL"),
            ("FREQ=DAILY;INTERVAL=+3", "INTERVAL"),
            ("FREQ=MONTHLY;BYMONTHDAY=+3", "one day"),
            ("FREQ=DAILY;FREQ=WEEKLY", "twice"),
            ("INTERVAL=2", "needs FREQ"),
            ("FREQ=DAILY;BYSETPOS=1", "BYSETPOS isn't supported"),
        ] {
            let error = normalize_task_rule(rule).unwrap_err().to_string();
            assert!(error.contains(says), "{rule}: {error}");
        }
    }

    #[test]
    fn daily_and_every_few_days_count_from_the_anchor() {
        assert_eq!(next("FREQ=DAILY", "2026-12-14", "2026-12-14"), "2026-12-15");
        // Completed late: the days already gone are skipped, today is still fine.
        assert_eq!(next("FREQ=DAILY", "2026-12-01", "2026-12-15"), "2026-12-15");
        assert_eq!(
            next("FREQ=DAILY;INTERVAL=3", "2026-12-01", "2026-12-15"),
            "2026-12-16"
        );
        // Completed early: the next one still comes after the old due date.
        assert_eq!(
            next("FREQ=DAILY;INTERVAL=2", "2026-12-20", "2026-12-15"),
            "2026-12-22"
        );
    }

    #[test]
    fn weekdays_skip_the_weekend() {
        let weekdays = "FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR";
        // Friday 2026-12-18 -> Monday.
        assert_eq!(next(weekdays, "2026-12-18", "2026-12-18"), "2026-12-21");
        assert_eq!(next(weekdays, "2026-12-15", "2026-12-15"), "2026-12-16");
        // Completed on a Saturday with no due date: Monday.
        assert_eq!(next(weekdays, "2026-12-19", "2026-12-19"), "2026-12-21");
    }

    #[test]
    fn weekly_without_days_keeps_the_anchor_weekday_and_every_two_weeks_counts_from_its_week() {
        assert_eq!(
            next("FREQ=WEEKLY", "2026-12-16", "2026-12-16"),
            "2026-12-23"
        );
        let fortnightly = "FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,TH";
        // Anchor Tuesday 2026-12-15 (week of the 14th): Thursday the 17th is in the same week.
        assert_eq!(next(fortnightly, "2026-12-15", "2026-12-15"), "2026-12-17");
        // After that, the next counted week starts on the 28th.
        assert_eq!(next(fortnightly, "2026-12-17", "2026-12-17"), "2026-12-28");
        // Completed weeks late: the counted weeks stay those of the anchor (the 28th, then the
        // week of 11 January), so the week of the 4th is skipped.
        assert_eq!(next(fortnightly, "2026-12-17", "2027-01-05"), "2027-01-11");
        assert_eq!(
            next("FREQ=WEEKLY;INTERVAL=2", "2026-12-16", "2026-12-16"),
            "2026-12-30"
        );
    }

    #[test]
    fn monthly_days_past_the_month_end_fall_on_its_last_day() {
        let end = "FREQ=MONTHLY;BYMONTHDAY=31";
        assert_eq!(next(end, "2027-01-31", "2027-01-31"), "2027-02-28");
        assert_eq!(next(end, "2027-02-28", "2027-02-28"), "2027-03-31");
        assert_eq!(next(end, "2027-03-31", "2027-03-31"), "2027-04-30");
        assert_eq!(next(end, "2028-01-31", "2028-01-31"), "2028-02-29");
        // Without BYMONTHDAY the anchor's day is kept, clamped where needed.
        assert_eq!(
            next("FREQ=MONTHLY", "2027-01-31", "2027-01-31"),
            "2027-02-28"
        );
        assert_eq!(
            next("FREQ=MONTHLY", "2027-01-15", "2027-01-15"),
            "2027-02-15"
        );
        // Every 3 months from the anchor's month, completed months late.
        assert_eq!(
            next("FREQ=MONTHLY;INTERVAL=3", "2027-01-10", "2027-05-20"),
            "2027-07-10"
        );
        // A day this month that is still ahead.
        assert_eq!(
            next("FREQ=MONTHLY;BYMONTHDAY=20", "2027-01-10", "2027-01-10"),
            "2027-01-20"
        );
    }

    #[test]
    fn yearly_on_february_29_falls_on_the_28th_outside_leap_years() {
        assert_eq!(
            next("FREQ=YEARLY", "2028-02-29", "2028-02-29"),
            "2029-02-28"
        );
        assert_eq!(
            next("FREQ=YEARLY", "2028-02-29", "2031-06-01"),
            "2032-02-29"
        );
        assert_eq!(
            next("FREQ=YEARLY;INTERVAL=4", "2028-02-29", "2028-03-01"),
            "2032-02-29"
        );
        assert_eq!(
            next("FREQ=YEARLY", "2026-12-15", "2026-12-15"),
            "2027-12-15"
        );
    }
}
