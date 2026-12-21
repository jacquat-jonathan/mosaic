use super::ical_color::normalize_color;
use super::service::PlannerService;
use super::{
    CreateEvent, PlannerEvent, PlannerStore, bump_store_revision, now, record_activity, sql_error,
    store_revision,
};
use crate::error::{Error, Result};
use chrono::{
    DateTime, Datelike, Duration, NaiveDate, NaiveDateTime, SecondsFormat, TimeZone, Utc,
};
use chrono_tz::Tz;
use rusqlite::{OptionalExtension, params};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub struct IcalImportCandidate {
    pub key: String,
    pub source_uid: String,
    pub recurrence_id: String,
    pub title: String,
    pub all_day: bool,
    pub start_value: String,
    pub end_value: String,
    pub timezone: String,
    pub recurrence_rule: Option<String>,
    pub duplicate: bool,
    pub event: CreateEvent,
    /// Occurrence keys of this series that EXDATE or a cancelled override removed.
    #[serde(default)]
    pub excluded_occurrences: Vec<String>,
    /// Occurrence this candidate overrides (RECURRENCE-ID), if it is an override.
    #[serde(default)]
    pub recurrence_key: Option<String>,
    /// Timezone `recurrence_key` was resolved in, so it can be redone for another series.
    #[serde(default)]
    pub recurrence_timezone: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub struct IcalImportPreview {
    pub planner_revision: i64,
    pub source_kind: String,
    pub candidates: Vec<IcalImportCandidate>,
    pub duplicates: usize,
    #[serde(default)]
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub struct IcalImportResult {
    pub planner_revision: i64,
    pub imported_event_ids: Vec<String>,
    pub skipped_duplicates: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub struct OverlayOccurrence {
    pub source_id: String,
    pub source_name: String,
    pub uid: String,
    pub title: String,
    pub description: String,
    pub location: String,
    pub meeting_url: Option<String>,
    pub all_day: bool,
    pub start_value: String,
    pub end_value: String,
    pub timezone: String,
    pub occurrence_key: String,
    pub color: Option<String>,
    pub read_only: bool,
}

#[derive(Debug, Clone)]
struct ParsedEvent {
    uid: String,
    recurrence_id: String,
    recurrence_key: Option<String>,
    excluded_occurrences: Vec<String>,
    key_timezone: String,
    cancelled: bool,
    revision: ParsedRevision,
    /// The event's own `COLOR`, normalized; `event.color` keeps an unrecognized value as written.
    color: Option<String>,
    event: CreateEvent,
}

#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
struct ParsedRevision {
    sequence: u32,
    last_modified: String,
    dtstamp: String,
    source_order: usize,
}

type IcalProperty<'a> = (&'a str, Vec<(&'a str, &'a str)>, &'a str);

fn unfolded(content: &str) -> Vec<String> {
    let mut result: Vec<String> = Vec::new();
    for raw in content.replace("\r\n", "\n").replace('\r', "\n").lines() {
        if (raw.starts_with(' ') || raw.starts_with('\t')) && !result.is_empty() {
            result.last_mut().unwrap().push_str(&raw[1..]);
        } else {
            result.push(raw.trim_start_matches('\u{feff}').to_string());
        }
    }
    result
}

fn split_unquoted(value: &str, delimiter: char) -> Vec<&str> {
    let mut quoted = false;
    let mut start = 0;
    let mut result = Vec::new();
    for (index, ch) in value.char_indices() {
        if ch == '"' {
            quoted = !quoted;
        }
        if ch == delimiter && !quoted {
            result.push(&value[start..index]);
            start = index + ch.len_utf8();
        }
    }
    result.push(&value[start..]);
    result
}

fn property(line: &str) -> Option<IcalProperty<'_>> {
    let mut quoted = false;
    let index = line.char_indices().find_map(|(index, ch)| {
        if ch == '"' {
            quoted = !quoted;
        }
        (ch == ':' && !quoted).then_some(index)
    })?;
    let parts = split_unquoted(&line[..index], ';');
    let parameters = parts
        .iter()
        .skip(1)
        .filter_map(|part| part.split_once('='))
        .map(|(key, value)| (key, value.trim_matches('"')))
        .collect();
    Some((parts[0], parameters, &line[index + 1..]))
}

fn text(value: &str) -> String {
    let mut output = String::new();
    let mut chars = value.chars();
    while let Some(ch) = chars.next() {
        if ch == '\\' {
            match chars.next() {
                Some('n' | 'N') => output.push('\n'),
                Some(ch @ ('\\' | ',' | ';')) => output.push(ch),
                Some(ch) => {
                    output.push('\\');
                    output.push(ch);
                }
                None => output.push('\\'),
            }
        } else {
            output.push(ch);
        }
    }
    output
}

fn title_marks_cancellation(title: &str) -> bool {
    let title = title.trim_start();
    ["canceled:", "cancelled:"].iter().any(|prefix| {
        title
            .get(..prefix.len())
            .is_some_and(|value| value.eq_ignore_ascii_case(prefix))
    })
}

fn canonical_timezone(value: &str) -> Result<(Tz, String)> {
    let value = value
        .strip_prefix('"')
        .and_then(|value| value.strip_suffix('"'))
        .unwrap_or(value);
    // Apple and Exchange sometimes prefix an IANA ID with a vendor namespace.
    let value = value
        .char_indices()
        .filter(|(_, ch)| *ch == '/')
        .map(|(index, _)| &value[index + 1..])
        .find(|suffix| suffix.parse::<Tz>().is_ok())
        .unwrap_or(value);
    let canonical = value.parse::<Tz>().ok().map(|_| value).or_else(|| {
        // Outlook writes Windows timezone IDs into otherwise standard iCalendar feeds. CLDR's
        // territory-independent mapping gives us the canonical IANA zone understood everywhere
        // else in the planner.
        localzone::win_zone_to_iana(value, None)
    });
    let canonical =
        canonical.ok_or_else(|| Error::Invalid(format!("unknown iCalendar timezone {value:?}")))?;
    let parsed = canonical
        .parse::<Tz>()
        .map_err(|_| Error::Invalid(format!("unknown iCalendar timezone {value:?}")))?;
    Ok((parsed, canonical.to_string()))
}

/// An instant as the planner stores it. RFC 3339 has four-digit years, so an instant outside
/// years 0–9999 (a local time at either end moved to UTC, or a very long duration) could be
/// neither stored nor read back: it is refused like any other unreadable time.
fn stored_instant(instant: DateTime<Utc>) -> Result<String> {
    if !(0..=9999).contains(&instant.year()) {
        return Err(Error::Invalid(format!(
            "iCalendar time {} is out of range",
            instant.format("%Y-%m-%d %H:%M")
        )));
    }
    Ok(instant.to_rfc3339_opts(SecondsFormat::Millis, true))
}

fn datetime(
    value: &str,
    params: &[(&str, &str)],
    fallback_timezone: &str,
) -> Result<(bool, String, String)> {
    let is_date = params.iter().any(|(key, value)| {
        key.eq_ignore_ascii_case("VALUE") && value.eq_ignore_ascii_case("DATE")
    }) || value.len() == 8;
    let timezone = params
        .iter()
        .find(|(key, _)| key.eq_ignore_ascii_case("TZID"))
        .map(|(_, value)| *value)
        .unwrap_or(fallback_timezone);
    let (tz, timezone) = canonical_timezone(if is_date || value.ends_with('Z') {
        fallback_timezone
    } else {
        timezone
    })?;
    if is_date {
        let date = NaiveDate::parse_from_str(value, "%Y%m%d")
            .map_err(|_| Error::Invalid(format!("invalid iCalendar date {value:?}")))?;
        return Ok((true, date.to_string(), timezone));
    }
    if value.ends_with('Z') {
        let time = NaiveDateTime::parse_from_str(value.trim_end_matches('Z'), "%Y%m%dT%H%M%S")
            .map_err(|_| Error::Invalid(format!("invalid iCalendar UTC time {value:?}")))?;
        return Ok((false, stored_instant(time.and_utc())?, timezone));
    }
    let time = NaiveDateTime::parse_from_str(value, "%Y%m%dT%H%M%S")
        .map_err(|_| Error::Invalid(format!("invalid iCalendar local time {value:?}")))?;
    // A local time a clock change skips is placed where the planner's own occurrences of that
    // time are: an `EXDATE` or `RECURRENCE-ID` written that way names the occurrence it means.
    let time = super::recurrence::local_datetime(tz, time)
        .map_err(|_| Error::Invalid(format!("iCalendar time {value:?} does not exist")))?;
    Ok((false, stored_instant(time.with_timezone(&Utc))?, timezone))
}

fn occurrence_date(value: &str, series_timezone: &str) -> Result<String> {
    if let Ok(date) = NaiveDate::parse_from_str(value, "%Y-%m-%d") {
        return Ok(date.to_string());
    }
    let (tz, _) = canonical_timezone(series_timezone)?;
    let instant = if let Ok(instant) = DateTime::parse_from_rfc3339(value) {
        Some(instant)
    } else if let Ok((_, parsed, _)) = datetime(value, &[], series_timezone) {
        DateTime::parse_from_rfc3339(&parsed).ok()
    } else {
        None
    };
    if let Some(instant) = instant {
        return Ok(instant.with_timezone(&tz).date_naive().to_string());
    }
    NaiveDate::parse_from_str(value, "%Y%m%d")
        .map(|date| date.to_string())
        .map_err(|_| Error::Invalid("invalid recurrence date-time".into()))
}

struct ParsedCalendar {
    events: Vec<ParsedEvent>,
    warnings: Vec<String>,
    /// The calendar-level color, see [`calendar_color`].
    color: Option<String>,
}

#[derive(Clone, Copy)]
struct IcalDuration {
    days: i64,
    seconds: i64,
}

fn ical_duration(value: &str) -> Result<IcalDuration> {
    let invalid = || Error::Invalid(format!("invalid iCalendar duration {value:?}"));
    let mut input = value
        .trim()
        .strip_prefix('+')
        .unwrap_or(value.trim())
        .chars();
    if input.next() != Some('P') {
        return Err(invalid());
    }
    let mut seconds = 0i64;
    let mut day_seconds = 0i64;
    let mut number = String::new();
    let mut time = false;
    let mut any = false;
    for ch in input {
        if ch.is_ascii_digit() {
            number.push(ch);
            continue;
        }
        if ch == 'T' && !time && number.is_empty() {
            time = true;
            continue;
        }
        let multiplier = match (ch, time) {
            ('W', false) => 604800,
            ('D', false) => 86400,
            ('H', true) => 3600,
            ('M', true) => 60,
            ('S', true) => 1,
            _ => return Err(invalid()),
        };
        let n = number.parse::<i64>().map_err(|_| invalid())?;
        let target = if time { &mut seconds } else { &mut day_seconds };
        *target = target
            .checked_add(n.checked_mul(multiplier).ok_or_else(invalid)?)
            .ok_or_else(invalid)?;
        number.clear();
        any = true;
    }
    if !any || !number.is_empty() {
        return Err(invalid());
    }
    Duration::try_seconds(seconds.checked_add(day_seconds).ok_or_else(invalid)?)
        .ok_or_else(invalid)?;
    Ok(IcalDuration {
        days: day_seconds / 86400,
        seconds,
    })
}

fn end_after(start: &(bool, String, String), duration: IcalDuration) -> Result<String> {
    let invalid = || Error::Invalid("iCalendar event duration is out of range".into());
    if start.0 {
        if duration.seconds != 0 {
            return Err(invalid());
        }
        return NaiveDate::parse_from_str(&start.1, "%Y-%m-%d")
            .map_err(|_| invalid())?
            .checked_add_signed(Duration::days(duration.days))
            .filter(|date| date.year() <= 9999)
            .map(|date| date.to_string())
            .ok_or_else(invalid);
    }
    let tz: Tz = start.2.parse().map_err(|_| invalid())?;
    let date = DateTime::parse_from_rfc3339(&start.1)
        .map_err(|_| invalid())?
        .with_timezone(&tz);
    // RFC durations add nominal days before exact hours, so P1D preserves wall time over DST.
    let days = duration.days;
    let local = date
        .naive_local()
        .checked_add_signed(Duration::days(days))
        .ok_or_else(invalid)?;
    let end = tz
        .from_local_datetime(&local)
        .earliest()
        .ok_or_else(invalid)?
        .checked_add_signed(Duration::seconds(duration.seconds))
        .ok_or_else(invalid)?;
    stored_instant(end.with_timezone(&Utc)).map_err(|_| invalid())
}

fn read_ical_date(
    field: &IcalProperty<'_>,
    fallback: &str,
    aliases: &HashMap<String, String>,
    warnings: &mut Vec<String>,
    title: &str,
) -> Result<(bool, String, String)> {
    let mut parameters = field.1.clone();
    for (key, value) in &mut parameters {
        if key.eq_ignore_ascii_case("TZID") {
            let unquoted = value.trim_matches('"');
            if let Some(alias) = aliases.get(*value).or_else(|| aliases.get(unquoted)) {
                *value = alias;
            }
            if canonical_timezone(value).is_err() && !field.2.ends_with('Z') {
                warnings.push(format!(
                    "{title}: unknown timezone {value:?}; using {fallback}."
                ));
                *value = fallback;
            }
        }
    }
    datetime(field.2.trim(), &parameters, fallback)
}

fn parse_event(
    lines: &[String],
    fallback: &str,
    aliases: &HashMap<String, String>,
    warnings: &mut Vec<String>,
    order: usize,
    calendar_cancelled: bool,
) -> Result<Vec<ParsedEvent>> {
    let fields = lines
        .iter()
        .filter_map(|line| property(line))
        .collect::<Vec<_>>();
    let get = |name: &str| {
        fields
            .iter()
            .find(|field| field.0.eq_ignore_ascii_case(name))
    };
    let uid = get("UID")
        .map(|field| field.2.trim().to_string())
        .filter(|uid| !uid.is_empty())
        .unwrap_or_else(|| {
            warnings.push(format!(
                "Event {} has no UID; generated a stable identifier.",
                order + 1
            ));
            format!(
                "mosaic-{}",
                Sha256::digest(lines.join("\n").as_bytes())
                    .iter()
                    .map(|byte| format!("{byte:02x}"))
                    .collect::<String>()
            )
        });
    let title = get("SUMMARY")
        .map(|field| text(field.2))
        .filter(|title| !title.trim().is_empty())
        .unwrap_or_else(|| "Untitled event".into());
    if get("EXRULE").is_some() {
        warnings.push(format!(
            "{title}: legacy EXRULE is not supported; use EXDATE exclusions."
        ));
    }
    if fields
        .iter()
        .filter(|field| field.0.eq_ignore_ascii_case("RRULE"))
        .count()
        > 1
    {
        warnings.push(format!(
            "{title}: multiple recurrence rules; kept the first rule."
        ));
    }
    if get("RECURRENCE-ID").is_some_and(|field| {
        field.1.iter().any(|(key, value)| {
            key.eq_ignore_ascii_case("RANGE") && value.eq_ignore_ascii_case("THISANDFUTURE")
        })
    }) {
        warnings.push(format!(
            "{title}: THISANDFUTURE changes apply to this occurrence only."
        ));
    }
    let cancelled = calendar_cancelled
        || get("STATUS").is_some_and(|field| field.2.trim().eq_ignore_ascii_case("CANCELLED"))
        || title_marks_cancellation(&title);
    let recurrence = get("RECURRENCE-ID");
    let recurrence_id = recurrence
        .map(|field| field.2.trim().to_string())
        .unwrap_or_default();
    let recurrence_key = recurrence
        .map(|field| read_ical_date(field, fallback, aliases, warnings, &title))
        .transpose()?
        .map(|value| value.1);
    let cancellation_start = ("DTSTART", vec![], "19700101T000000Z");
    let start = get("DTSTART")
        .or(if cancelled {
            recurrence.or(Some(&cancellation_start))
        } else {
            None
        })
        .ok_or_else(|| Error::Invalid(format!("VEVENT {uid:?} is missing DTSTART")))?;
    let utc_anchored = start.2.trim().ends_with('Z');
    let mut start = read_ical_date(start, fallback, aliases, warnings, &title)?;
    // A series anchored in UTC repeats at the same UTC time: re-anchoring it to the fallback
    // zone's wall clock would move it an hour at each DST change and break its UTC EXDATEs.
    if utc_anchored && !start.0 && get("RRULE").is_some() {
        start.2 = "UTC".into();
    }
    let mut excluded = Vec::new();
    for field in fields
        .iter()
        .filter(|field| field.0.eq_ignore_ascii_case("EXDATE"))
    {
        for value in field.2.split(',') {
            let field = (field.0, field.1.clone(), value);
            match read_ical_date(&field, fallback, aliases, warnings, &title) {
                Ok(value) => excluded.push(value.1),
                Err(error) => warnings.push(format!("{title}: ignored EXDATE: {error}")),
            }
        }
    }
    let end = if let Some(end) = get("DTEND") {
        let end = read_ical_date(end, fallback, aliases, warnings, &title)?;
        if end.0 != start.0 {
            return Err(Error::Invalid(format!(
                "VEVENT {uid:?} mixes date and date-time boundaries"
            )));
        }
        end.1
    } else {
        let duration = get("DURATION")
            .map(|field| ical_duration(field.2))
            .transpose()?
            .unwrap_or(IcalDuration {
                days: i64::from(start.0),
                seconds: 0,
            });
        end_after(&start, duration)?
    };
    // Some producers write an all-day event's DTEND equal to (or before) its DTSTART: read it as
    // the one day it names rather than dropping the event.
    let end = if start.0 && end <= start.1 {
        warnings.push(format!(
            "{title}: all-day end is not after its start; read as one day."
        ));
        end_after(
            &start,
            IcalDuration {
                days: 1,
                seconds: 0,
            },
        )?
    } else {
        end
    };
    if end < start.1 {
        return Err(Error::Invalid(format!(
            "{title}: event end must be after its start"
        )));
    }
    let rule = get("RRULE").map(|field| field.2.trim().to_string());
    let recurrence_rule = match super::recurrence::normalize_rule(rule).and_then(|rule| {
        if let Some(rule) = &rule {
            let zone = start
                .2
                .parse::<Tz>()
                .expect("read_ical_date gives a zone canonical_timezone accepted, or UTC");
            let tz: rrule::Tz = zone.into();
            let date = if start.0 {
                super::recurrence::local_datetime(
                    zone,
                    NaiveDate::parse_from_str(&start.1, "%Y-%m-%d")
                        .expect("read_ical_date writes all-day starts as %Y-%m-%d")
                        .and_hms_opt(0, 0, 0)
                        .unwrap(),
                )?
                .with_timezone(&tz)
            } else {
                DateTime::parse_from_rfc3339(&start.1)
                    .map_err(|_| Error::Invalid(format!("invalid start {:?}", start.1)))?
                    .with_timezone(&tz)
            };
            super::recurrence::validated_rfc_rule(rule, date)?;
            // The planner refuses a rule with no occurrence from the start, so preview says so
            // here and keeps the event once, rather than letting the import fail.
            super::recurrence::ensure_occurs(start.0, &start.1, &start.2, rule)?;
        }
        Ok(rule)
    }) {
        Ok(rule) => rule,
        Err(error) => {
            warnings.push(format!(
                "{title}: recurrence could not be read; kept the first occurrence ({error})."
            ));
            None
        }
    };
    let raw_color = get("COLOR")
        .map(|field| field.2.trim().to_string())
        .filter(|color| !color.is_empty());
    let color = raw_color.as_deref().and_then(normalize_color);
    let parsed = ParsedEvent {
        uid,
        recurrence_id,
        recurrence_key,
        excluded_occurrences: excluded,
        key_timezone: start.2.clone(),
        cancelled,
        revision: ParsedRevision {
            sequence: get("SEQUENCE")
                .and_then(|field| field.2.parse().ok())
                .unwrap_or(0),
            last_modified: get("LAST-MODIFIED")
                .map(|field| field.2.to_string())
                .unwrap_or_default(),
            dtstamp: get("DTSTAMP")
                .map(|field| field.2.to_string())
                .unwrap_or_default(),
            source_order: order,
        },
        color: color.clone(),
        event: CreateEvent {
            title,
            description: get("DESCRIPTION")
                .map(|field| text(field.2))
                .unwrap_or_default(),
            location: get("LOCATION")
                .map(|field| text(field.2))
                .unwrap_or_default(),
            meeting_url: get("URL")
                .or_else(|| get("CONFERENCE"))
                .map(|field| field.2.trim().to_string()),
            participants: fields
                .iter()
                .filter(|field| field.0.eq_ignore_ascii_case("ATTENDEE"))
                .map(|field| field.2.trim())
                .map(|value| {
                    if value
                        .get(..7)
                        .is_some_and(|prefix| prefix.eq_ignore_ascii_case("mailto:"))
                    {
                        &value[7..]
                    } else {
                        value
                    }
                })
                .map(str::to_string)
                .collect(),
            epic_id: None,
            color: color.or(raw_color),
            all_day: start.0,
            start_value: start.1,
            end_value: end,
            timezone: start.2,
            recurrence_rule,
        },
    };
    let mut result = vec![parsed];
    for field in fields
        .iter()
        .filter(|field| field.0.eq_ignore_ascii_case("RDATE"))
    {
        for value in field.2.split(',') {
            let added = (|| -> Result<ParsedEvent> {
                let (value, period) = value
                    .split_once('/')
                    .map_or((value, None), |(start, end)| (start, Some(end)));
                let date = read_ical_date(
                    &(field.0, field.1.clone(), value),
                    fallback,
                    aliases,
                    warnings,
                    &result[0].event.title,
                )?;
                if date.0 != result[0].event.all_day {
                    return Err(Error::Invalid("RDATE has a different date type".into()));
                }
                let mut event = result[0].clone();
                let unreadable = || Error::Invalid("the event's own dates can't be read".into());
                let duration = if event.event.all_day {
                    let date = |value: &str| {
                        NaiveDate::parse_from_str(value, "%Y-%m-%d").map_err(|_| unreadable())
                    };
                    date(&event.event.end_value)? - date(&event.event.start_value)?
                } else {
                    let instant =
                        |value: &str| DateTime::parse_from_rfc3339(value).map_err(|_| unreadable());
                    instant(&event.event.end_value)? - instant(&event.event.start_value)?
                };
                event.event.end_value = match period {
                    Some(end) if end.starts_with('P') || end.starts_with('+') => {
                        end_after(&date, ical_duration(end)?)?
                    }
                    Some(end) => {
                        read_ical_date(
                            &(field.0, field.1.clone(), end),
                            fallback,
                            aliases,
                            warnings,
                            &result[0].event.title,
                        )?
                        .1
                    }
                    None => end_after(
                        &date,
                        if event.event.all_day {
                            IcalDuration {
                                days: duration.num_days(),
                                seconds: 0,
                            }
                        } else {
                            IcalDuration {
                                days: 0,
                                seconds: duration.num_seconds(),
                            }
                        },
                    )?,
                };
                if event.event.end_value <= date.1 {
                    return Err(Error::Invalid("RDATE end must follow its start".into()));
                }
                event.recurrence_id = format!("RDATE:{}", date.1);
                event.recurrence_key = Some(date.1.clone());
                event.event.start_value = date.1;
                event.event.recurrence_rule = None;
                event.excluded_occurrences.clear();
                Ok(event)
            })();
            match added {
                Ok(event) => result.push(event),
                Err(error) => warnings.push(format!("Ignored RDATE: {error}")),
            }
        }
    }
    Ok(result)
}

/// `±HHMM[SS]` from TZOFFSETFROM / TZOFFSETTO, in seconds east of UTC.
fn utc_offset(value: &str) -> Option<i32> {
    let value = value.trim();
    let (sign, digits) = match value.as_bytes().first()? {
        b'+' => (1, &value[1..]),
        b'-' => (-1, &value[1..]),
        _ => return None,
    };
    if !(digits.len() == 4 || digits.len() == 6) || !digits.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let part =
        |range: std::ops::Range<usize>| digits.get(range).and_then(|v| v.parse::<i32>().ok());
    let seconds = part(0..2)? * 3600 + part(2..4)? * 60 + part(4..6).unwrap_or(0);
    Some(sign * seconds)
}

/// The clock changes a `VTIMEZONE` definition states between the start of `after_year` and the
/// start of `before_year`, as the definition's lines say and nothing else: the offset in force
/// before its first observance, and every onset (as a UTC time, with the offset from then on)
/// in order. `None` when the definition can't be read.
fn vtimezone_onsets(
    block: &[String],
    after_year: i32,
    before_year: i32,
) -> Option<(i32, Vec<(NaiveDateTime, i32)>)> {
    struct Observance {
        start: NaiveDateTime,
        from: i32,
        to: i32,
        rule: Option<String>,
        dates: Vec<NaiveDateTime>,
    }
    let mut observances = Vec::new();
    let mut current: Option<Vec<IcalProperty<'_>>> = None;
    for line in block {
        let Some(field) = property(line) else {
            continue;
        };
        let (name, value) = (field.0, field.2);
        if name.eq_ignore_ascii_case("BEGIN")
            && (value.eq_ignore_ascii_case("STANDARD") || value.eq_ignore_ascii_case("DAYLIGHT"))
        {
            current = Some(Vec::new());
        } else if name.eq_ignore_ascii_case("END") && current.is_some() {
            let fields = current.take()?;
            let get = |key: &str| {
                fields
                    .iter()
                    .find(|f| f.0.eq_ignore_ascii_case(key))
                    .map(|f| f.2.trim())
            };
            let local = |value: &str| {
                NaiveDateTime::parse_from_str(value.trim_end_matches('Z'), "%Y%m%dT%H%M%S").ok()
            };
            observances.push(Observance {
                start: local(get("DTSTART")?)?,
                from: utc_offset(get("TZOFFSETFROM")?)?,
                to: utc_offset(get("TZOFFSETTO")?)?,
                rule: get("RRULE").map(str::to_string),
                dates: fields
                    .iter()
                    .filter(|f| f.0.eq_ignore_ascii_case("RDATE"))
                    .flat_map(|f| f.2.split(','))
                    .filter_map(local)
                    .collect(),
            });
        } else if let Some(fields) = &mut current {
            fields.push(field);
        }
    }
    let first = observances.first()?;
    let window = |y: i32| NaiveDate::from_ymd_opt(y, 1, 1)?.and_hms_opt(0, 0, 0);
    let (after, before) = (window(after_year)?, window(before_year)?);
    // Real zones change offset a few times a year.
    let most = 64.max(usize::try_from(before_year.saturating_sub(after_year)).ok()? * 4);
    let mut onsets = Vec::new();
    for observance in &observances {
        let mut local_onsets = observance.dates.clone();
        local_onsets.push(observance.start);
        if let Some(rule) = &observance.rule {
            // Onsets are computed on the local clock, written as UTC so the library adds no zone.
            let set = format!(
                "DTSTART:{}Z\nRRULE:{rule}",
                observance.start.format("%Y%m%dT%H%M%S")
            )
            .parse::<rrule::RRuleSet>()
            .ok()?;
            // Walk the rule step by step with a bound: the library would walk every step from
            // DTSTART to the window, which for a sub-daily rule from year 0 never ends.
            let mut generated = Vec::new();
            for (steps, date) in (&set).into_iter().enumerate() {
                let local = date.naive_utc();
                if local >= before || generated.len() >= most {
                    break;
                }
                if steps >= 100_000 {
                    return None;
                }
                if local > after {
                    generated.push(local);
                }
            }
            local_onsets.extend(generated);
        }
        onsets.extend(local_onsets.into_iter().map(|local| {
            (
                local - Duration::seconds(i64::from(observance.from)),
                observance.to,
            )
        }));
    }
    onsets.sort();
    onsets.dedup();
    Some((first.from, onsets))
}

/// The clock changes the definition of `tzid` in an iCalendar text states for the years from
/// `after_year` to before `before_year`: see [`vtimezone_onsets`]. For tests that check a
/// definition Mosaic wrote by what it says, with the reader import uses.
#[cfg(test)]
pub(crate) fn sync_vtimezone_onsets(
    content: &str,
    tzid: &str,
    after_year: i32,
    before_year: i32,
) -> Option<(i32, Vec<(NaiveDateTime, i32)>)> {
    let lines = unfolded(content);
    let mut block: Option<Vec<String>> = None;
    for line in &lines {
        if line.eq_ignore_ascii_case("BEGIN:VTIMEZONE") {
            block = Some(Vec::new());
        } else if line.eq_ignore_ascii_case("END:VTIMEZONE") {
            let lines = block.take()?;
            if lines.iter().any(|line| {
                property(line).is_some_and(|field| {
                    field.0.eq_ignore_ascii_case("TZID") && field.2.trim() == tzid
                })
            }) {
                return vtimezone_onsets(&lines, after_year, before_year);
            }
        } else if let Some(block) = &mut block {
            block.push(line.clone());
        }
    }
    None
}

/// The IANA zone that keeps the same UTC offsets as a `VTIMEZONE` definition this year, for
/// custom zones such as Outlook's "Customized Time Zone" or `tzone://Microsoft/Utc`. A fixed
/// offset of whole hours maps to `UTC` or an `Etc/GMT±N` zone. `None` when nothing matches.
fn vtimezone_zone(block: &[String]) -> Option<String> {
    use chrono::Offset as _;
    let year = Utc::now().year();
    // Every onset (UTC instant, offset after it) from last year to next year.
    let (initial, onsets) = vtimezone_onsets(block, year - 1, year + 2)?;
    let offset_at = |at: NaiveDateTime| {
        onsets
            .iter()
            .rev()
            .find(|(onset, _)| *onset <= at)
            .map_or(initial, |(_, to)| *to)
    };
    let mut samples = vec![
        NaiveDate::from_ymd_opt(year, 1, 15)
            .unwrap()
            .and_hms_opt(12, 0, 0)
            .unwrap(),
        NaiveDate::from_ymd_opt(year, 7, 15)
            .unwrap()
            .and_hms_opt(12, 0, 0)
            .unwrap(),
    ];
    for (onset, _) in onsets.iter().filter(|(onset, _)| onset.year() == year) {
        samples.push(*onset - Duration::seconds(1));
        samples.push(*onset);
    }
    let expected = samples.iter().map(|at| offset_at(*at)).collect::<Vec<_>>();
    if expected.iter().all(|offset| *offset == expected[0]) {
        let offset = expected[0];
        if offset == 0 {
            return Some("UTC".into());
        }
        if offset % 3600 == 0 {
            // Etc zones count the other way: UTC+1 is Etc/GMT-1.
            let name = format!("Etc/GMT{:+}", -offset / 3600);
            return name.parse::<Tz>().is_ok().then_some(name);
        }
    }
    let matches = |zone: &Tz| {
        samples.iter().zip(&expected).all(|(at, offset)| {
            zone.offset_from_utc_datetime(at).fix().local_minus_utc() == *offset
        })
    };
    // Prefer the regions most feeds come from, then the first name alphabetically.
    let regions = [
        "Europe/",
        "America/",
        "Asia/",
        "Australia/",
        "Pacific/",
        "Africa/",
        "Atlantic/",
        "Indian/",
    ];
    regions.iter().find_map(|region| {
        chrono_tz::TZ_VARIANTS
            .iter()
            .filter(|zone| zone.name().starts_with(region))
            .find(|zone| matches(zone))
            .map(|zone| zone.name().to_string())
    })
}

fn parse(content: &str, fallback_timezone: &str) -> Result<ParsedCalendar> {
    if content.len() > 10 * 1024 * 1024 {
        return Err(Error::Invalid(
            "iCalendar input is larger than 10 MB".into(),
        ));
    }
    // Outlook and Windows tools often prefix feeds with a UTF-8 BOM.
    let content = content.strip_prefix('\u{feff}').unwrap_or(content);
    let lines = unfolded(content);
    let color = calendar_color(&lines);
    if !lines
        .iter()
        .any(|line| line.eq_ignore_ascii_case("BEGIN:VCALENDAR"))
        || !lines
            .iter()
            .any(|line| line.eq_ignore_ascii_case("END:VCALENDAR"))
    {
        return Err(Error::Invalid(
            "input is not a complete iCalendar document".into(),
        ));
    }
    let mut aliases = HashMap::<String, String>::new();
    let mut zone_id: Option<String> = None;
    let mut inside_zone = false;
    let mut zone_lines = Vec::new();
    for line in &lines {
        if line.eq_ignore_ascii_case("BEGIN:VTIMEZONE") {
            inside_zone = true;
            zone_id = None;
            zone_lines.clear();
        }
        if line.eq_ignore_ascii_case("END:VTIMEZONE") {
            inside_zone = false;
            // A custom zone with no IANA name: match its offsets and rules to one.
            if let Some(id) = &zone_id
                && !aliases.contains_key(id)
                && canonical_timezone(id).is_err()
                && let Some(zone) = vtimezone_zone(&zone_lines)
            {
                aliases.insert(id.clone(), zone);
            }
        }
        if !inside_zone {
            continue;
        }
        zone_lines.push(line.clone());
        if let Some((name, _, value)) = property(line) {
            if name.eq_ignore_ascii_case("TZID") {
                zone_id = Some(value.to_string());
            }
            if name.eq_ignore_ascii_case("X-LIC-LOCATION")
                && canonical_timezone(value).is_ok()
                && let Some(id) = &zone_id
            {
                aliases.insert(id.clone(), value.to_string());
            }
        }
    }
    let fallback = lines
        .iter()
        .filter_map(|line| property(line))
        .find(|field| field.0.eq_ignore_ascii_case("X-WR-TIMEZONE"))
        .and_then(|field| canonical_timezone(field.2).ok())
        .or_else(|| canonical_timezone(fallback_timezone).ok())
        .map(|value| value.1)
        .unwrap_or_else(|| "UTC".into());
    let mut result = Vec::new();
    let mut warnings = Vec::new();
    let mut current = Vec::new();
    let mut stack: Vec<String> = Vec::new();
    let mut calendar_cancelled = false;
    let mut event_count = 0;
    for line in lines {
        let Some((name, _, value)) = property(&line) else {
            continue;
        };
        if name.eq_ignore_ascii_case("BEGIN") {
            if value.eq_ignore_ascii_case("VEVENT") {
                if stack.last().is_some_and(|component| component == "VEVENT") {
                    warnings.push("Skipped an unterminated event.".into());
                    stack.pop();
                }
                current.clear();
                event_count += 1;
            }
            if value.eq_ignore_ascii_case("VCALENDAR") {
                calendar_cancelled = false;
            }
            stack.push(value.to_ascii_uppercase());
        } else if name.eq_ignore_ascii_case("END") {
            if value.eq_ignore_ascii_case("VEVENT") {
                match parse_event(
                    &current,
                    &fallback,
                    &aliases,
                    &mut warnings,
                    event_count,
                    calendar_cancelled,
                ) {
                    Ok(events) => result.extend(events),
                    Err(error) => warnings.push(format!("Skipped event {event_count}: {error}")),
                }
                current.clear();
            }
            if let Some(index) = stack
                .iter()
                .rposition(|component| component.eq_ignore_ascii_case(value))
            {
                stack.truncate(index);
            }
        } else if stack.last().is_some_and(|component| component == "VEVENT") {
            current.push(line);
        } else if stack
            .last()
            .is_some_and(|component| component == "VCALENDAR")
            && name.eq_ignore_ascii_case("METHOD")
        {
            calendar_cancelled = value.eq_ignore_ascii_case("CANCEL");
        }
    }
    if !current.is_empty() {
        warnings.push("Skipped an unterminated event.".into());
    }
    if result.is_empty() && event_count > 0 {
        return Err(Error::Invalid(format!(
            "iCalendar document has no readable events. {}",
            warnings
                .first()
                .map(String::as_str)
                .unwrap_or("Events are incomplete.")
        )));
    }
    let series_timezones = result
        .iter()
        .filter(|event| event.recurrence_id.is_empty())
        .map(|event| (event.uid.clone(), event.event.timezone.clone()))
        .collect::<HashMap<_, _>>();
    for event in &mut result {
        let timezone = series_timezones
            .get(&event.uid)
            .unwrap_or(&event.event.timezone)
            .clone();
        event.key_timezone = timezone;
    }
    let mut excluded_dates = HashMap::<String, HashSet<String>>::new();
    for event in &result {
        let excluded = excluded_dates.entry(event.uid.clone()).or_default();
        excluded.extend(event.excluded_occurrences.iter().cloned());
        if !event.recurrence_id.starts_with("RDATE:")
            && let Some(key) = &event.recurrence_key
        {
            excluded.insert(key.clone());
        }
    }
    result.retain(|event| {
        !event.recurrence_id.starts_with("RDATE:")
            || !excluded_dates
                .get(&event.uid)
                .is_some_and(|dates| dates.contains(&event.event.start_value))
    });
    let mut latest = HashMap::<String, usize>::new();
    for (index, event) in result.iter().enumerate() {
        let identity = candidate_key(&event.uid, &event.recurrence_id);
        if latest
            .get(&identity)
            .is_none_or(|current| event.revision > result[*current].revision)
        {
            latest.insert(identity, index);
        }
    }
    let events = result
        .into_iter()
        .enumerate()
        .filter_map(|(index, event)| {
            (latest.get(&candidate_key(&event.uid, &event.recurrence_id)) == Some(&index))
                .then_some(event)
        })
        .collect();
    warnings.sort();
    warnings.dedup();
    Ok(ParsedCalendar {
        events,
        warnings,
        color,
    })
}

/// The color a feed gives the whole calendar: RFC 7986 `COLOR`, else Apple's
/// `X-APPLE-CALENDAR-COLOR` (iCloud, Nextcloud and other CalDAV servers), each only as a property
/// of the `VCALENDAR` itself, never of an event, alarm or time zone inside it.
fn calendar_color(lines: &[String]) -> Option<String> {
    let mut stack: Vec<String> = Vec::new();
    let (mut color, mut apple) = (None, None);
    for line in lines {
        let Some((name, _, value)) = property(line) else {
            continue;
        };
        if name.eq_ignore_ascii_case("BEGIN") {
            stack.push(value.to_ascii_uppercase());
        } else if name.eq_ignore_ascii_case("END") {
            if let Some(index) = stack
                .iter()
                .rposition(|component| component.eq_ignore_ascii_case(value))
            {
                stack.truncate(index);
            }
        } else if stack
            .last()
            .is_some_and(|component| component == "VCALENDAR")
        {
            if color.is_none() && name.eq_ignore_ascii_case("COLOR") {
                color = normalize_color(value);
            } else if apple.is_none() && name.eq_ignore_ascii_case("X-APPLE-CALENDAR-COLOR") {
                apple = normalize_color(value);
            }
        }
    }
    color.or(apple)
}

/// The color `content` gives the whole calendar (see [`calendar_color`]), if any.
pub fn ical_calendar_color(content: &str) -> Option<String> {
    let content = content.strip_prefix('\u{feff}').unwrap_or(content);
    calendar_color(&unfolded(content))
}

pub fn validate_ical(content: &str, fallback_timezone: &str) -> Result<usize> {
    Ok(parse(content, fallback_timezone)?.events.len())
}

pub fn ical_warnings(content: &str, fallback_timezone: &str) -> Result<Vec<String>> {
    Ok(parse(content, fallback_timezone)?.warnings)
}

/// The key the planner gives the occurrence of `series` that an EXDATE or RECURRENCE-ID value
/// names (its local date for daily-or-coarser rules), or the value itself when none matches.
fn series_occurrence_key(series: &PlannerEvent, value: &str) -> String {
    occurrence_date(value, &series.timezone)
        .ok()
        .and_then(|date| NaiveDate::parse_from_str(&date, "%Y-%m-%d").ok())
        .and_then(|date| super::recurrence::expand(series, date, date).ok())
        .and_then(|found| {
            found
                .into_iter()
                .find(|(key, start, _)| key == value || start == value)
        })
        .map_or_else(|| value.to_string(), |(key, _, _)| key)
}

/// Whether this event is already in the planner: imported before from the same source, an event
/// Mosaic exported itself (`mosaic-<id>@local`) that is still here, or (for an override of one
/// occurrence, `recurrence_key`) an occurrence its series here has already edited.
/// Import sources are told apart: the same UID from another source counts as new.
fn already_imported(
    conn: &rusqlite::Connection,
    source_kind: &str,
    uid: &str,
    recurrence_id: &str,
    recurrence_key: Option<&str>,
) -> Result<bool> {
    let imported: bool = conn
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM event_imports WHERE source_kind = ?1
             AND source_uid = ?2 AND recurrence_id = ?3)",
            params![source_kind, uid, recurrence_id],
            |row| row.get(0),
        )
        .map_err(sql_error)?;
    if imported {
        return Ok(true);
    }
    let own_id = uid
        .strip_prefix("mosaic-")
        .and_then(|rest| rest.strip_suffix("@local"));
    if let Some(id) = own_id {
        let exists: bool = conn
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM events WHERE id = ?1 AND trashed_at IS NULL)",
                [id],
                |row| row.get(0),
            )
            .map_err(sql_error)?;
        if exists {
            return Ok(true);
        }
    }
    let (Some(key), false) = (recurrence_key, recurrence_id.is_empty()) else {
        return Ok(false);
    };
    let series_id: Option<String> = match own_id {
        Some(id) => Some(id.to_string()),
        None => conn
            .query_row(
                "SELECT imported_event_id FROM event_imports WHERE source_kind = ?1
                 AND source_uid = ?2 AND recurrence_id = '' ORDER BY imported_at DESC LIMIT 1",
                params![source_kind, uid],
                |row| row.get(0),
            )
            .optional()
            .map_err(sql_error)?,
    };
    let Some(series) = series_id
        .map(|id| {
            conn.query_row(
                &format!(
                    "SELECT {} FROM events WHERE id = ?1 AND trashed_at IS NULL",
                    super::calendar::EVENT_COLUMNS
                ),
                [&id],
                super::calendar::row_to_event,
            )
            .optional()
            .map_err(sql_error)
        })
        .transpose()?
        .flatten()
    else {
        return Ok(false);
    };
    let occurrence = series_occurrence_key(&series, key);
    conn.query_row(
        // Only an edited occurrence: an export writes that one as this override, while a
        // cancelled one is exported as an exclusion, so an override for it is news to keep.
        "SELECT EXISTS(SELECT 1 FROM event_exceptions WHERE series_id = ?1
         AND occurrence_key IN (?2, ?3) AND action = 'replaced')",
        params![series.id, occurrence, key],
        |row| row.get(0),
    )
    .map_err(sql_error)
}

fn candidate_key(uid: &str, recurrence_id: &str) -> String {
    format!("{uid}\u{0}{recurrence_id}")
}

impl PlannerStore {
    pub fn preview_ical_import(
        &self,
        source_kind: &str,
        content: &str,
        fallback_timezone: &str,
    ) -> Result<IcalImportPreview> {
        let parsed = parse(content, fallback_timezone)?;
        let mut exclusions = HashMap::<String, Vec<String>>::new();
        for item in &parsed.events {
            let values = exclusions.entry(item.uid.clone()).or_default();
            values.extend(item.excluded_occurrences.iter().cloned());
            if let Some(key) = &item.recurrence_key {
                values.push(key.clone());
            }
        }
        let mut candidates = Vec::with_capacity(parsed.events.len());
        for parsed in parsed.events.into_iter().filter(|event| !event.cancelled) {
            let duplicate = already_imported(
                &self.conn,
                source_kind,
                &parsed.uid,
                &parsed.recurrence_id,
                parsed.recurrence_key.as_deref(),
            )?;
            candidates.push(IcalImportCandidate {
                key: candidate_key(&parsed.uid, &parsed.recurrence_id),
                source_uid: parsed.uid.clone(),
                recurrence_id: parsed.recurrence_id.clone(),
                title: parsed.event.title.clone(),
                all_day: parsed.event.all_day,
                start_value: parsed.event.start_value.clone(),
                end_value: parsed.event.end_value.clone(),
                timezone: parsed.event.timezone.clone(),
                recurrence_rule: parsed.event.recurrence_rule.clone(),
                duplicate,
                excluded_occurrences: if parsed.recurrence_id.is_empty() {
                    exclusions.get(&parsed.uid).cloned().unwrap_or_default()
                } else {
                    vec![]
                },
                event: parsed.event,
                recurrence_key: parsed.recurrence_key,
                recurrence_timezone: Some(parsed.key_timezone),
            });
        }
        let duplicates = candidates.iter().filter(|item| item.duplicate).count();
        Ok(IcalImportPreview {
            planner_revision: store_revision(&self.conn)?,
            source_kind: source_kind.to_string(),
            candidates,
            duplicates,
            warnings: parsed.warnings,
        })
    }

    pub fn import_ical(
        &mut self,
        preview: &IcalImportPreview,
        selected_keys: &[String],
        allow_duplicates: bool,
    ) -> Result<IcalImportResult> {
        let selected = selected_keys.iter().cloned().collect::<HashSet<_>>();
        let known = preview
            .candidates
            .iter()
            .map(|candidate| candidate.key.clone())
            .collect::<HashSet<_>>();
        if !selected.is_subset(&known) {
            return Err(Error::Invalid(
                "iCalendar selection contains an unknown event".into(),
            ));
        }
        let tx = super::write_transaction(&mut self.conn)?;
        let at = now();
        let mut imported_event_ids = Vec::new();
        let mut skipped_duplicates = Vec::new();
        let mut series_ids = HashMap::<String, String>::new();
        // Exceptions this import wrote itself: an override may turn the cancellation its
        // series' own EXDATE / RECURRENCE-ID list made into its replacement, but never an
        // exception that was already stored (the user's edit or cancellation, or an earlier import).
        let mut own_exceptions = HashSet::<(String, String)>::new();
        // Series first, so their overrides can link to them whatever the file order.
        let mut ordered = preview
            .candidates
            .iter()
            .filter(|candidate| selected.contains(&candidate.key))
            .collect::<Vec<_>>();
        ordered.sort_by_key(|candidate| candidate.recurrence_key.is_some());
        for candidate in ordered {
            let duplicate = already_imported(
                &tx,
                &preview.source_kind,
                &candidate.source_uid,
                &candidate.recurrence_id,
                // A series imported in this same run has only the exceptions this run wrote.
                candidate
                    .recurrence_key
                    .as_deref()
                    .filter(|_| !series_ids.contains_key(&candidate.source_uid)),
            )?;
            if duplicate && !allow_duplicates {
                skipped_duplicates.push(candidate.key.clone());
                continue;
            }
            let mut input = candidate.event.clone();
            let mut series_id = None;
            let link_key = candidate.recurrence_key.clone();
            let mut exception_key = None;
            if candidate.recurrence_key.is_some() {
                // An override replaces one occurrence of its imported series; without
                // the series it stays a standalone event.
                series_id = match series_ids.get(&candidate.source_uid) {
                    Some(id) => Some(id.clone()),
                    None => tx
                        .query_row(
                            "SELECT imported_event_id FROM event_imports WHERE source_kind = ?1
                             AND source_uid = ?2 AND recurrence_id = '' ORDER BY imported_at DESC LIMIT 1",
                            params![preview.source_kind, candidate.source_uid],
                            |row| row.get(0),
                        )
                        .optional()
                        .map_err(sql_error)?,
                };
                // Link only when the series still recurs on that date; otherwise the
                // override would vanish from every listing, so keep it standalone.
                if let Some(id) = &series_id {
                    let series = match super::calendar::event_in(&tx, id) {
                        Ok(series) => Some(series),
                        Err(Error::NotFound(_)) => None,
                        Err(error) => return Err(error),
                    };
                    let key = link_key.clone().unwrap_or_default();
                    let timezone = series
                        .as_ref()
                        .map(|item| item.timezone.as_str())
                        .unwrap_or("UTC");
                    let link_date = occurrence_date(&key, timezone)
                        .ok()
                        .and_then(|value| NaiveDate::parse_from_str(&value, "%Y-%m-%d").ok());
                    let occurrence = match (series, link_date) {
                        (Some(series), Some(date))
                            if series.recurrence_rule.is_some()
                                && series.trashed_at.is_none()
                                && series.archived_at.is_none() =>
                        {
                            // A series that cannot be expanded keeps the override standalone.
                            super::recurrence::expand(&series, date, date)
                                .unwrap_or_default()
                                .into_iter()
                                .find(|(occurrence, start, _)| *occurrence == key || *start == key)
                        }
                        _ => None,
                    };
                    // A stored exception may name the occurrence by its date or its start.
                    let taken = match &occurrence {
                        Some((occurrence_key, start, _)) => {
                            let mut taken = false;
                            for stored in [occurrence_key, start] {
                                taken |= !own_exceptions.contains(&(id.clone(), stored.clone()))
                                    && tx
                                        .query_row(
                                            "SELECT EXISTS(SELECT 1 FROM event_exceptions
                                             WHERE series_id = ?1 AND occurrence_key = ?2)",
                                            params![id, stored],
                                            |row| row.get::<_, bool>(0),
                                        )
                                        .map_err(sql_error)?;
                            }
                            taken
                        }
                        None => false,
                    };
                    if let Some((occurrence_key, _, _)) = occurrence.filter(|_| !taken) {
                        input.recurrence_rule = None;
                        // Keyed like the planner's own edits (by date for daily-or-coarser
                        // rules), so it survives a later change of the series' time or zone.
                        exception_key = Some(occurrence_key);
                    } else {
                        series_id = None;
                    }
                }
            }
            let event = super::calendar::insert_event(&tx, input, series_id.as_deref(), &at)?;
            if let Some(series_id) = &series_id {
                tx.execute(
                    "INSERT INTO event_exceptions(series_id, occurrence_key, action, replacement_event_id)
                     VALUES (?1, ?2, 'replaced', ?3)
                     ON CONFLICT(series_id, occurrence_key) DO UPDATE SET action = 'replaced', replacement_event_id = ?3",
                    params![series_id, exception_key, event.id],
                )
                .map_err(sql_error)?;
                // The occurrence is now replaced: a second override of it can't take it over.
                own_exceptions
                    .remove(&(series_id.clone(), exception_key.clone().unwrap_or_default()));
                // Like an occurrence edited in the planner: the series changed, so clients
                // holding its old revision must reload it, and its history says why.
                let before = super::calendar::event_in(&tx, series_id)?;
                tx.execute(
                    "UPDATE events SET revision = revision + 1, updated_at = ?2 WHERE id = ?1",
                    params![series_id, at],
                )
                .map_err(sql_error)?;
                let after = super::calendar::event_in(&tx, series_id)?;
                record_activity(
                    &tx,
                    ("event", series_id),
                    &at,
                    "occurrence-replaced",
                    &format!(
                        "Imported occurrence {}",
                        link_key.as_deref().unwrap_or_default()
                    ),
                    Some(&before),
                    Some(&after),
                )?;
            } else if candidate.recurrence_key.is_none() {
                series_ids.insert(candidate.source_uid.clone(), event.id.clone());
                for excluded in &candidate.excluded_occurrences {
                    let key = &series_occurrence_key(&event, excluded);
                    let inserted = tx
                        .execute(
                            "INSERT INTO event_exceptions(series_id, occurrence_key, action, replacement_event_id)
                             VALUES (?1, ?2, 'cancelled', NULL)
                             ON CONFLICT(series_id, occurrence_key) DO NOTHING",
                            params![event.id, key],
                        )
                        .map_err(sql_error)?;
                    if inserted > 0 {
                        own_exceptions.insert((event.id.clone(), key.clone()));
                    }
                }
            }
            tx.execute(
                "INSERT INTO event_imports(source_kind, source_uid, recurrence_id, imported_event_id, imported_at)
                 VALUES (?1, ?2, ?3, ?4, ?5)",
                params![preview.source_kind, candidate.source_uid, candidate.recurrence_id, event.id, at],
            )
            .map_err(sql_error)?;
            record_activity(
                &tx,
                ("event", &event.id),
                &at,
                "imported",
                "Imported iCalendar event",
                None,
                Some(&event),
            )?;
            imported_event_ids.push(event.id);
        }
        if !imported_event_ids.is_empty() {
            bump_store_revision(&tx, &at)?;
        }
        let revision = store_revision(&tx)?;
        tx.commit().map_err(sql_error)?;
        Ok(IcalImportResult {
            planner_revision: revision,
            imported_event_ids,
            skipped_duplicates,
        })
    }

    pub fn export_ical(&self) -> Result<String> {
        let mut output = vec![
            "BEGIN:VCALENDAR".to_string(),
            "VERSION:2.0".to_string(),
            "PRODID:-//Mosaic//Planner//EN".to_string(),
            "CALSCALE:GREGORIAN".to_string(),
        ];
        for event in self.list_events(false, false)? {
            let mut stmt = self
                .conn
                .prepare(
                    "SELECT occurrence_key, action, replacement_event_id FROM event_exceptions
                     WHERE series_id = ?1 ORDER BY occurrence_key",
                )
                .map_err(sql_error)?;
            let exceptions = stmt
                .query_map([&event.id], |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, Option<String>>(2)?,
                    ))
                })
                .map_err(sql_error)?
                .collect::<std::result::Result<Vec<_>, _>>()
                .map_err(sql_error)?;
            // Exceptions name occurrences, which only a repeating series has.
            let exceptions = if event.recurrence_rule.is_some() {
                exceptions
            } else {
                Vec::new()
            };
            let exclusions = exceptions
                .iter()
                .filter(|(_, action, _)| action == "cancelled")
                .map(|(key, _, _)| occurrence_property(&event, key, "EXDATE"))
                .collect::<Result<Vec<_>>>()?;
            // An imported series keeps the UID it came with, so the calendar it came from (or a
            // re-import here) recognises it; Mosaic's own events get a Mosaic UID.
            // A UID must name one event: when several events here came from the same UID (an
            // import kept as a duplicate, or one from two sources), each gets its own.
            let uid = self
                .conn
                .query_row(
                    "SELECT i.source_uid FROM event_imports i WHERE i.imported_event_id = ?1
                     AND i.recurrence_id = ''
                     AND (SELECT COUNT(DISTINCT o.imported_event_id) FROM event_imports o
                          JOIN events e ON e.id = o.imported_event_id
                          WHERE o.source_uid = i.source_uid AND o.recurrence_id = ''
                          AND e.trashed_at IS NULL) = 1
                     ORDER BY i.imported_at LIMIT 1",
                    [&event.id],
                    |row| row.get::<_, String>(0),
                )
                .optional()
                .map_err(sql_error)?
                .unwrap_or_else(|| format!("mosaic-{}@local", event.id));
            write_event(&mut output, &event, &uid, None, &exclusions)?;
            for (key, action, replacement) in exceptions {
                if action == "cancelled" {
                } else if let Some(replacement) = replacement {
                    let replacement = self
                        .conn
                        .query_row(
                            "SELECT id, series_id, title, description, location, meeting_url,
                             participants_json, epic_id, color, all_day, start_value, end_value,
                             timezone, recurrence_rule, revision, created_at, updated_at,
                             archived_at, trashed_at FROM events WHERE id = ?1",
                            [replacement],
                            super::calendar::row_to_event,
                        )
                        .optional()
                        .map_err(sql_error)?;
                    if let Some(replacement) = replacement {
                        let recurrence_id = occurrence_property(&event, &key, "RECURRENCE-ID")?;
                        write_event(&mut output, &replacement, &uid, Some(&recurrence_id), &[])?;
                    }
                }
            }
        }
        output.push("END:VCALENDAR".into());
        let lines: Vec<String> = output.iter().map(|line| folded(line)).collect();
        Ok(format!("{}\r\n", lines.join("\r\n")))
    }
}

/// Fold one content line at 75 octets (RFC 5545 3.1) on char boundaries. Every entry in the
/// export is exactly one logical line, so any CR/LF left in an unescaped value (URL, ATTENDEE,
/// RRULE...) is dropped here instead of being allowed to inject extra properties.
/// A fold may split an escape sequence (folding is lexical), but avoids landing before a space
/// or tab when the segment has any other char, so importers that trim all leading whitespace of a continuation still unfold losslessly.
fn folded(line: &str) -> String {
    let chars: Vec<char> = line.chars().filter(|c| !matches!(c, '\r' | '\n')).collect();
    let mut result = String::with_capacity(chars.len() + chars.len() / 70 * 3);
    let (mut start, mut budget) = (0, 75);
    while start < chars.len() {
        let (mut end, mut used) = (start, 0);
        while end < chars.len() && used + chars[end].len_utf8() <= budget {
            used += chars[end].len_utf8();
            end += 1;
        }
        if end < chars.len() {
            let mut back = end;
            while back > start && matches!(chars[back], ' ' | '\t') {
                back -= 1;
            }
            if back > start {
                end = back;
            }
        }
        result.extend(&chars[start..end]);
        if end < chars.len() {
            result.push_str("\r\n ");
        }
        start = end;
        // A continuation line starts with one space that counts toward the 75 octets.
        budget = 74;
    }
    result
}

fn escaped(value: &str) -> String {
    value
        .replace("\r\n", "\n")
        .replace('\r', "\n")
        .replace('\\', "\\\\")
        .replace('\n', "\\n")
        .replace(',', "\\,")
        .replace(';', "\\;")
}

fn write_event(
    output: &mut Vec<String>,
    event: &PlannerEvent,
    uid: &str,
    recurrence_id: Option<&str>,
    extra_properties: &[String],
) -> Result<()> {
    output.push("BEGIN:VEVENT".into());
    output.push(format!("UID:{uid}"));
    output.push(format!(
        "DTSTAMP:{}",
        DateTime::parse_from_rfc3339(&event.updated_at)
            .unwrap_or_else(|_| Utc::now().into())
            .with_timezone(&Utc)
            .format("%Y%m%dT%H%M%SZ")
    ));
    if let Some(recurrence_id) = recurrence_id {
        output.push(recurrence_id.to_string());
    }
    if event.all_day {
        output.push(format!(
            "DTSTART;VALUE=DATE:{}",
            event.start_value.replace('-', "")
        ));
        output.push(format!(
            "DTEND;VALUE=DATE:{}",
            event.end_value.replace('-', "")
        ));
    } else {
        let tz: Tz = event
            .timezone
            .parse()
            .map_err(|_| Error::Invalid(format!("unknown timezone {:?}", event.timezone)))?;
        let start = DateTime::parse_from_rfc3339(&event.start_value)
            .map_err(|_| Error::Invalid("invalid event start".into()))?
            .with_timezone(&tz);
        let end = DateTime::parse_from_rfc3339(&event.end_value)
            .map_err(|_| Error::Invalid("invalid event end".into()))?
            .with_timezone(&tz);
        output.push(format!(
            "DTSTART;TZID={}:{}",
            event.timezone,
            start.format("%Y%m%dT%H%M%S")
        ));
        output.push(format!(
            "DTEND;TZID={}:{}",
            event.timezone,
            end.format("%Y%m%dT%H%M%S")
        ));
    }
    output.push(format!("SUMMARY:{}", escaped(&event.title)));
    if !event.description.is_empty() {
        output.push(format!("DESCRIPTION:{}", escaped(&event.description)));
    }
    if !event.location.is_empty() {
        output.push(format!("LOCATION:{}", escaped(&event.location)));
    }
    if let Some(url) = &event.meeting_url {
        output.push(format!("URL:{url}"));
    }
    for participant in &event.participants {
        output.push(format!("ATTENDEE:mailto:{participant}"));
    }
    if recurrence_id.is_none()
        && let Some(rule) = &event.recurrence_rule
    {
        output.push(format!("RRULE:{}", exported_rule(event, rule)?));
    }
    output.extend(extra_properties.iter().cloned());
    output.push("END:VEVENT".into());
    Ok(())
}

/// RFC 5545 3.3.10: UNTIL has DTSTART's value type, and is a UTC date-time when DTSTART is a
/// zoned date-time. The planner stores a local date (inclusive) or a floating local date-time;
/// both are read in the event's timezone, as `recurrence::validated_rfc_rule` reads them.
fn exported_rule(event: &PlannerEvent, rule: &str) -> Result<String> {
    let tz: Tz = event
        .timezone
        .parse()
        .map_err(|_| Error::Invalid(format!("unknown timezone {:?}", event.timezone)))?;
    rule.split(';')
        .map(|part| {
            let Some(value) = part.strip_prefix("UNTIL=") else {
                return Ok(part.to_string());
            };
            let invalid = || Error::Invalid("invalid recurrence UNTIL".into());
            let utc = value.ends_with('Z');
            if event.all_day {
                if !value.contains('T') {
                    return Ok(part.to_string());
                }
                let local =
                    NaiveDateTime::parse_from_str(value.trim_end_matches('Z'), "%Y%m%dT%H%M%S")
                        .map_err(|_| invalid())?;
                let date = if utc {
                    local.and_utc().with_timezone(&tz).date_naive()
                } else {
                    local.date()
                };
                return Ok(format!("UNTIL={}", date.format("%Y%m%d")));
            }
            if utc {
                return Ok(part.to_string());
            }
            let local = if value.len() == 8 {
                NaiveDate::parse_from_str(value, "%Y%m%d")
                    .ok()
                    .and_then(|date| date.and_hms_opt(23, 59, 59))
            } else {
                NaiveDateTime::parse_from_str(value, "%Y%m%dT%H%M%S").ok()
            }
            .ok_or_else(invalid)?;
            // A local time skipped by a DST change has no instant: keep what is stored rather
            // than failing the whole export.
            let Some(until) = tz.from_local_datetime(&local).latest() else {
                return Ok(part.to_string());
            };
            Ok(format!(
                "UNTIL={}",
                until.with_timezone(&Utc).format("%Y%m%dT%H%M%SZ")
            ))
        })
        .collect::<Result<Vec<_>>>()
        .map(|parts| parts.join(";"))
}

fn occurrence_property(event: &PlannerEvent, occurrence_key: &str, name: &str) -> Result<String> {
    if let Ok(instant) = DateTime::parse_from_rfc3339(occurrence_key) {
        return Ok(format!(
            "{name}:{}",
            instant.with_timezone(&Utc).format("%Y%m%dT%H%M%SZ")
        ));
    }
    let date = NaiveDate::parse_from_str(occurrence_key, "%Y-%m-%d")
        .map_err(|_| Error::Invalid("invalid event occurrence key".into()))?;
    if event.all_day {
        return Ok(format!("{name};VALUE=DATE:{}", date.format("%Y%m%d")));
    }
    let tz: Tz = event
        .timezone
        .parse()
        .map_err(|_| Error::Invalid(format!("unknown timezone {:?}", event.timezone)))?;
    let start = DateTime::parse_from_rfc3339(&event.start_value)
        .map_err(|_| Error::Invalid("invalid event start".into()))?
        .with_timezone(&tz);
    Ok(format!(
        "{name};TZID={}:{}",
        event.timezone,
        date.and_time(start.time()).format("%Y%m%dT%H%M%S")
    ))
}

pub fn overlay_occurrences(
    content: &str,
    source_id: &str,
    source_name: &str,
    fallback_color: Option<String>,
    from: &str,
    to: &str,
    fallback_timezone: &str,
) -> Result<Vec<OverlayOccurrence>> {
    let from_date = NaiveDate::parse_from_str(from, "%Y-%m-%d")
        .map_err(|_| Error::Invalid("overlay from must be an ISO date".into()))?;
    let to_date = NaiveDate::parse_from_str(to, "%Y-%m-%d")
        .map_err(|_| Error::Invalid("overlay to must be an ISO date".into()))?;
    if to_date < from_date || (to_date - from_date).num_days() > 370 {
        return Err(Error::Invalid(
            "calendar range must be ordered and at most 371 days".into(),
        ));
    }
    let parsed = parse(content, fallback_timezone)?;
    Ok(overlay_from(
        &parsed,
        source_id,
        source_name,
        fallback_color,
        from_date,
        to_date,
    ))
}

/// A feed parsed once, to be expanded for any number of ranges.
pub struct ParsedFeed(ParsedCalendar);

impl ParsedFeed {
    /// Parses `content`, reading floating times in `fallback_timezone`.
    pub fn parse(content: &str, fallback_timezone: &str) -> Result<Self> {
        parse(content, fallback_timezone).map(Self)
    }

    /// How many events the feed has.
    pub fn event_count(&self) -> usize {
        self.0.events.len()
    }

    /// What was skipped or adjusted while reading the feed.
    pub fn warnings(&self) -> &[String] {
        &self.0.warnings
    }

    /// The color the feed gives the whole calendar, if any.
    pub fn color(&self) -> Option<&str> {
        self.0.color.as_deref()
    }

    /// Like [`overlay_occurrences`], without parsing the feed again.
    pub fn overlay(
        &self,
        source_id: &str,
        source_name: &str,
        fallback_color: Option<String>,
        from: &str,
        to: &str,
    ) -> Result<Vec<OverlayOccurrence>> {
        let from_date = NaiveDate::parse_from_str(from, "%Y-%m-%d")
            .map_err(|_| Error::Invalid("overlay from must be an ISO date".into()))?;
        let to_date = NaiveDate::parse_from_str(to, "%Y-%m-%d")
            .map_err(|_| Error::Invalid("overlay to must be an ISO date".into()))?;
        if to_date < from_date || (to_date - from_date).num_days() > 370 {
            return Err(Error::Invalid(
                "calendar range must be ordered and at most 371 days".into(),
            ));
        }
        Ok(overlay_from(
            &self.0,
            source_id,
            source_name,
            fallback_color,
            from_date,
            to_date,
        ))
    }
}

fn overlay_from(
    parsed: &ParsedCalendar,
    source_id: &str,
    source_name: &str,
    fallback_color: Option<String>,
    from_date: NaiveDate,
    to_date: NaiveDate,
) -> Vec<OverlayOccurrence> {
    let calendar_color = parsed.color.clone().or(fallback_color);
    let parsed_events = &parsed.events;
    let mut exclusions = HashMap::<String, HashSet<String>>::new();
    let mut explicit_exclusions = HashMap::<String, HashSet<String>>::new();
    for event in parsed_events {
        explicit_exclusions
            .entry(event.uid.clone())
            .or_default()
            .extend(event.excluded_occurrences.iter().cloned());
        let excluded = exclusions.entry(event.uid.clone()).or_default();
        excluded.extend(event.excluded_occurrences.iter().cloned());
        if let Some(recurrence_key) = &event.recurrence_key {
            excluded.insert(recurrence_key.clone());
        }
    }
    let mut result = Vec::new();
    for parsed in parsed_events
        .iter()
        .filter(|event| !event.cancelled)
        .cloned()
    {
        let at = now();
        let is_exception = parsed.recurrence_key.is_some();
        let is_rdate = parsed.recurrence_id.starts_with("RDATE:");
        let event = PlannerEvent {
            id: parsed.uid.clone(),
            series_id: None,
            title: parsed.event.title,
            description: parsed.event.description,
            location: parsed.event.location,
            meeting_url: parsed.event.meeting_url,
            participants: parsed.event.participants,
            epic_id: None,
            // The event's own color, then the calendar's, then the subscription's.
            color: parsed.color.clone().or_else(|| calendar_color.clone()),
            all_day: parsed.event.all_day,
            start_value: parsed.event.start_value,
            end_value: parsed.event.end_value,
            timezone: parsed.event.timezone,
            recurrence_rule: if is_exception {
                None
            } else {
                parsed.event.recurrence_rule
            },
            revision: 1,
            created_at: at.clone(),
            updated_at: at,
            archived_at: None,
            trashed_at: None,
        };
        // One event that cannot be expanded must not hide the rest of the feed.
        let Ok(expanded) = super::recurrence::expand(&event, from_date, to_date) else {
            continue;
        };
        for (key, start, end) in expanded {
            if is_rdate
                && explicit_exclusions
                    .get(&parsed.uid)
                    .is_some_and(|excluded| excluded.contains(&start))
            {
                continue;
            }
            // An exclusion names the occurrence by its start, or (a date-form EXDATE or
            // RECURRENCE-ID on a timed series) by its local date, the occurrence key.
            if !is_exception
                && exclusions
                    .get(&parsed.uid)
                    .is_some_and(|excluded| excluded.contains(&start) || excluded.contains(&key))
            {
                continue;
            }
            result.push(OverlayOccurrence {
                source_id: source_id.to_string(),
                source_name: source_name.to_string(),
                uid: parsed.uid.clone(),
                title: event.title.clone(),
                description: event.description.clone(),
                location: event.location.clone(),
                meeting_url: event.meeting_url.clone(),
                all_day: event.all_day,
                start_value: start,
                end_value: end,
                timezone: event.timezone.clone(),
                occurrence_key: if is_rdate && !event.all_day {
                    event.start_value.clone()
                } else {
                    key
                },
                color: event.color.clone(),
                read_only: true,
            });
        }
    }
    let mut seen = HashSet::new();
    result.retain(|event| seen.insert((event.uid.clone(), event.start_value.clone())));
    result.sort_by(|a, b| {
        a.start_value
            .cmp(&b.start_value)
            .then_with(|| a.title.cmp(&b.title))
    });
    result
}

impl PlannerService {
    pub fn preview_ical_import(
        &self,
        source_kind: &str,
        content: &str,
        fallback_timezone: &str,
    ) -> Result<IcalImportPreview> {
        self.store()?
            .preview_ical_import(source_kind, content, fallback_timezone)
    }

    pub fn import_ical(
        &self,
        preview: &IcalImportPreview,
        selected_keys: &[String],
        allow_duplicates: bool,
    ) -> Result<IcalImportResult> {
        self.write_store()?
            .import_ical(preview, selected_keys, allow_duplicates)
    }

    pub fn export_ical(&self) -> Result<String> {
        self.store()?.export_ical()
    }
}

/// One `VEVENT` as calendar sync reads it: the same reading an import uses, so a synced event and
/// an imported one are understood alike.
#[derive(Debug, Clone)]
pub(crate) struct SyncVevent {
    pub uid: String,
    /// The `RECURRENCE-ID` value as written; empty for the series itself, `RDATE:<start>` for an
    /// occurrence an `RDATE` adds.
    pub recurrence_id: String,
    /// The occurrence `recurrence_id` names, as the planner stores a start.
    pub recurrence_key: Option<String>,
    /// The starts `EXDATE` removes.
    pub excluded_occurrences: Vec<String>,
    pub cancelled: bool,
    pub event: CreateEvent,
}

/// Every event of an iCalendar document, with the warnings an import would show.
pub(crate) fn sync_vevents(
    content: &str,
    fallback_timezone: &str,
) -> Result<(Vec<SyncVevent>, Vec<String>)> {
    let parsed = parse(content, fallback_timezone)?;
    Ok((
        parsed
            .events
            .into_iter()
            .map(|event| SyncVevent {
                uid: event.uid,
                recurrence_id: event.recurrence_id,
                recurrence_key: event.recurrence_key,
                excluded_occurrences: event.excluded_occurrences,
                cancelled: event.cancelled,
                event: event.event,
            })
            .collect(),
        parsed.warnings,
    ))
}

/// See [`series_occurrence_key`].
pub(crate) fn sync_occurrence_key(series: &PlannerEvent, value: &str) -> String {
    series_occurrence_key(series, value)
}

/// The occurrence of `series` a `RECURRENCE-ID` names (its key and start), if the series has it.
pub(crate) fn sync_override_occurrence(
    series: &PlannerEvent,
    recurrence_key: &str,
) -> Option<(String, String)> {
    let date = occurrence_date(recurrence_key, &series.timezone)
        .ok()
        .and_then(|value| NaiveDate::parse_from_str(&value, "%Y-%m-%d").ok())?;
    super::recurrence::expand(series, date, date)
        .ok()?
        .into_iter()
        .find(|(key, start, _)| key == recurrence_key || start == recurrence_key)
        .map(|(key, start, _)| (key, start))
}

/// Every occurrence of `series` whose day falls in `[from, to]`: its key, start and end, as the
/// calendar shows them. A provider that lists occurrences itself compares them with these.
pub(crate) fn sync_expand(
    series: &PlannerEvent,
    from: NaiveDate,
    to: NaiveDate,
) -> Result<Vec<(String, String, String)>> {
    super::recurrence::expand(series, from, to)
}

/// The start of the occurrence of `series` whose key is `key`, if the series has it.
pub(crate) fn sync_occurrence_start(series: &PlannerEvent, key: &str) -> Option<String> {
    sync_override_occurrence(series, key).map(|(_, start)| start)
}

/// See [`exported_rule`].
pub(crate) fn sync_exported_rule(event: &PlannerEvent, rule: &str) -> Result<String> {
    exported_rule(event, rule)
}

/// A text value escaped as RFC 5545 3.3.11 asks.
pub(crate) fn sync_escaped(value: &str) -> String {
    escaped(value)
}

/// One content line folded at 75 octets.
pub(crate) fn sync_folded(line: &str) -> String {
    folded(line)
}

/// A local time in `zone` as the planner places it: the first of two when a clock change
/// repeats it, moved on by the gap when a clock change skips it.
pub(crate) fn sync_local_datetime(zone: Tz, local: chrono::NaiveDateTime) -> Result<DateTime<Tz>> {
    super::recurrence::local_datetime(zone, local)
}

#[cfg(test)]
mod compatibility_tests {
    use super::*;

    fn calendar(events: &str) -> String {
        format!("BEGIN:VCALENDAR\nVERSION:2.0\n{events}\nEND:VCALENDAR\n")
    }

    fn event(fields: &str) -> String {
        format!("BEGIN:VEVENT\n{fields}\nEND:VEVENT")
    }

    fn overlays(content: &str, from: &str, to: &str) -> Vec<OverlayOccurrence> {
        overlay_occurrences(content, "test", "Test", None, from, to, "UTC").unwrap()
    }

    #[test]
    fn utc_anchored_series_keep_their_utc_time_and_exclusions_across_dst() {
        let content = calendar(&event(
            "UID:utc\nSUMMARY:Sync\nDTSTART:20260105T140000Z\nDTEND:20260105T143000Z\nRRULE:FREQ=WEEKLY\nEXDATE:20260406T140000Z",
        ));
        let found = overlay_occurrences(
            &content,
            "s",
            "S",
            None,
            "2026-03-23",
            "2026-04-13",
            "Europe/Zurich",
        )
        .unwrap()
        .into_iter()
        .map(|item| item.start_value)
        .collect::<Vec<_>>();
        assert_eq!(
            found,
            vec![
                "2026-03-23T14:00:00.000Z",
                "2026-03-30T14:00:00.000Z",
                "2026-04-13T14:00:00.000Z"
            ]
        );
    }

    #[test]
    fn one_event_that_cannot_be_expanded_does_not_hide_the_feed() {
        let content = calendar(&format!(
            "{}\n{}",
            event("UID:ok\nSUMMARY:Fine\nDTSTART:20260310T090000Z\nDTEND:20260310T100000Z"),
            // Far more than the expansion limit in one day.
            event(
                "UID:bad\nSUMMARY:Busy\nDTSTART:20260310T000000Z\nDTEND:20260310T000001Z\nRRULE:FREQ=SECONDLY"
            ),
        ));
        let found = overlays(&content, "2026-03-10", "2026-03-10");
        assert!(found.iter().any(|item| item.uid == "ok"));
    }

    #[test]
    fn date_form_exclusions_apply_to_timed_series_in_feeds() {
        let content = calendar(&format!(
            "{}\n{}",
            event(
                "UID:s\nSUMMARY:Daily\nDTSTART;TZID=Europe/Zurich:20260401T090000\nDTEND;TZID=Europe/Zurich:20260401T093000\nRRULE:FREQ=DAILY\nEXDATE;VALUE=DATE:20260402"
            ),
            event(
                "UID:s\nSUMMARY:Moved\nRECURRENCE-ID;VALUE=DATE:20260403\nDTSTART;TZID=Europe/Zurich:20260403T150000\nDTEND;TZID=Europe/Zurich:20260403T153000"
            ),
        ));
        let found = overlay_occurrences(
            &content,
            "s",
            "S",
            None,
            "2026-04-02",
            "2026-04-03",
            "Europe/Zurich",
        )
        .unwrap()
        .into_iter()
        .map(|item| (item.start_value, item.title))
        .collect::<Vec<_>>();
        assert_eq!(
            found,
            vec![("2026-04-03T13:00:00.000Z".to_string(), "Moved".to_string())]
        );
    }

    #[test]
    fn a_series_with_no_occurrence_from_its_start_imports_once_with_a_warning() {
        // Wednesday start, Mondays only, ending that Friday: the rule itself never occurs.
        let content = calendar(&format!(
            "{}\n{}",
            event(
                "UID:split\nSUMMARY:Split\nDTSTART:20260311T090000Z\nDTEND:20260311T100000Z\nRRULE:FREQ=WEEKLY;BYDAY=MO;UNTIL=20260313T235959Z"
            ),
            event("UID:other\nSUMMARY:Other\nDTSTART:20260312T090000Z\nDTEND:20260312T100000Z"),
        ));
        let mut store = PlannerStore::in_memory().unwrap();
        let preview = store.preview_ical_import("file", &content, "UTC").unwrap();
        assert!(
            preview
                .warnings
                .iter()
                .any(|w| w.starts_with("Split: recurrence could not be read")),
            "{:?}",
            preview.warnings
        );
        let keys = preview
            .candidates
            .iter()
            .map(|c| c.key.clone())
            .collect::<Vec<_>>();
        let imported = store.import_ical(&preview, &keys, false).unwrap();
        assert_eq!(imported.imported_event_ids.len(), 2);
        assert_eq!(
            store
                .calendar_range("2026-03-11", "2026-03-12")
                .unwrap()
                .events
                .len(),
            2
        );
    }

    #[test]
    fn custom_vtimezone_definitions_map_to_a_zone_with_the_same_rules() {
        let zone =
            |id: &str, body: &str| format!("BEGIN:VTIMEZONE\nTZID:{id}\n{body}\nEND:VTIMEZONE");
        let central_europe = zone(
            "Customized Time Zone",
            "BEGIN:STANDARD\nDTSTART:16010101T030000\nTZOFFSETFROM:+0200\nTZOFFSETTO:+0100\nRRULE:FREQ=YEARLY;BYDAY=-1SU;BYMONTH=10\nEND:STANDARD\nBEGIN:DAYLIGHT\nDTSTART:16010101T020000\nTZOFFSETFROM:+0100\nTZOFFSETTO:+0200\nRRULE:FREQ=YEARLY;BYDAY=-1SU;BYMONTH=3\nEND:DAYLIGHT",
        );
        let utc = zone(
            "tzone://Microsoft/Utc",
            "BEGIN:STANDARD\nDTSTART:16010101T000000\nTZOFFSETFROM:+0000\nTZOFFSETTO:+0000\nEND:STANDARD",
        );
        let content = calendar(&format!(
            "{central_europe}\n{utc}\n{}\n{}",
            event(
                "UID:a\nSUMMARY:Winter\nDTSTART;TZID=Customized Time Zone:20260310T090000\nDTEND;TZID=Customized Time Zone:20260310T100000"
            ),
            event(
                "UID:b\nSUMMARY:Summer\nDTSTART;TZID=\"tzone://Microsoft/Utc\":20260710T090000\nDTEND;TZID=\"tzone://Microsoft/Utc\":20260710T100000"
            ),
        ));
        let found = overlay_occurrences(
            &content,
            "s",
            "S",
            None,
            "2026-03-01",
            "2026-07-31",
            "America/New_York",
        )
        .unwrap();
        assert_eq!(found[0].start_value, "2026-03-10T08:00:00.000Z");
        assert_eq!(found[1].start_value, "2026-07-10T09:00:00.000Z");
        assert_eq!(found[1].timezone, "UTC");
        assert!(ical_warnings(&content, "UTC").unwrap().is_empty());
    }

    #[test]
    fn rich_event_properties_and_nested_components_do_not_break_import() {
        let content = calendar(&event(concat!(
            "UID:rich\nDTSTART;TZID=Europe/Zurich:20261105T090000\nDURATION:PT90M\n",
            "SUMMARY;LANGUAGE=fr:Réunion\nDESCRIPTION:Line one\\nLine two\n  indented\n",
            "LOCATION:Room\\, A\\; floor 2\nURL:https://example.test/meeting\n",
            "ATTENDEE;CN=\"Person: One; Team\";ROLE=REQ-PARTICIPANT;PARTSTAT=ACCEPTED:MAILTO:one@example.test\n",
            "ORGANIZER;CN=Host:mailto:host@example.test\nATTACH;FMTTYPE=application/pdf:https://example.test/agenda\n",
            "CATEGORIES:Work,Planning\nCLASS:PRIVATE\nCOMMENT:Optional\nCONTACT:Host\nGEO:47.3;8.5\n",
            "PERCENT-COMPLETE:20\nPRIORITY:1\nRELATED-TO:parent\nRESOURCES:Projector\nTRANSP:OPAQUE\n",
            "CREATED:20261101T000000Z\nDTSTAMP:20261102T000000Z\nSEQUENCE:2\nX-PROVIDER-FIELD:anything\n",
            "BEGIN:VALARM\nACTION:DISPLAY\nTRIGGER:-PT15M\nSUMMARY:Alarm title\nDESCRIPTION:Alarm description\nDURATION:PT5M\nREPEAT:2\nEND:VALARM"
        )));
        let mut store = PlannerStore::in_memory().unwrap();
        let preview = store.preview_ical_import("rich", &content, "UTC").unwrap();
        assert!(preview.warnings.is_empty(), "{:?}", preview.warnings);
        let candidate = &preview.candidates[0];
        assert_eq!(candidate.title, "Réunion");
        assert_eq!(candidate.event.description, "Line one\nLine two indented");
        assert_eq!(candidate.event.location, "Room, A; floor 2");
        assert_eq!(candidate.event.participants, ["one@example.test"]);
        assert_eq!(candidate.start_value, "2026-11-05T08:00:00.000Z");
        assert_eq!(candidate.end_value, "2026-11-05T09:30:00.000Z");
        store
            .import_ical(&preview, std::slice::from_ref(&candidate.key), false)
            .unwrap();
        assert_eq!(store.list_events(false, false).unwrap().len(), 1);
        assert_eq!(text(r"literal \\n; real \n"), "literal \\n; real \n");
    }

    #[test]
    fn broken_events_and_optional_fields_are_isolated_with_warnings() {
        let content = calendar(&[
            event("UID:broken\nDTSTART:not-a-date"),
            event("UID:optional\nDTSTART;TZID=Unknown/Zone:20261105T090000\nEXDATE:broken\nRRULE:FREQ=UNKNOWN"),
            event("DTSTART;VALUE=DATE:20261106\nSUMMARY:No ID"),
        ].join("\n"));
        let mut store = PlannerStore::in_memory().unwrap();
        let preview = store
            .preview_ical_import("mixed", &content, "Europe/Zurich")
            .unwrap();
        assert_eq!(preview.candidates.len(), 2);
        assert!(
            preview
                .warnings
                .iter()
                .any(|warning| warning.contains("Skipped event"))
        );
        assert!(
            preview
                .warnings
                .iter()
                .any(|warning| warning.contains("unknown timezone"))
        );
        assert!(
            preview
                .warnings
                .iter()
                .any(|warning| warning.contains("EXDATE"))
        );
        assert!(
            preview
                .warnings
                .iter()
                .any(|warning| warning.contains("first occurrence"))
        );
        assert!(
            preview
                .warnings
                .iter()
                .any(|warning| warning.contains("no UID"))
        );
        assert_eq!(preview.candidates[0].recurrence_rule, None);
        let selected = preview
            .candidates
            .iter()
            .map(|candidate| candidate.key.clone())
            .collect::<Vec<_>>();
        store.import_ical(&preview, &selected, false).unwrap();
        assert_eq!(
            store
                .preview_ical_import("mixed", &content, "Europe/Zurich")
                .unwrap()
                .duplicates,
            2
        );
        assert!(validate_ical(&calendar(&event("UID:bad\nDTSTART:bad")), "UTC").is_err());
        assert_eq!(validate_ical(&calendar(""), "UTC").unwrap(), 0);
        assert!(validate_ical("BEGIN:VCALENDAR\nBEGIN:VEVENT", "UTC").is_err());
    }

    #[test]
    fn common_advanced_recurrence_rules_expand_and_import() {
        for (rule, from, to, expected) in [
            (
                "FREQ=DAILY;COUNT=3",
                "2026-01-01",
                "2026-01-07",
                vec!["2026-01-01", "2026-01-02", "2026-01-03"],
            ),
            (
                "FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=1;COUNT=2",
                "2026-01-31",
                "2027-02-05",
                vec!["2026-02-01", "2027-02-01"],
            ),
            (
                "FREQ=MONTHLY;BYDAY=1MO;COUNT=2",
                "2026-01-01",
                "2026-03-01",
                vec!["2026-01-05", "2026-02-02"],
            ),
            (
                "FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-1;COUNT=2",
                "2026-01-01",
                "2026-03-01",
                vec!["2026-01-30", "2026-02-27"],
            ),
            (
                "FREQ=YEARLY;BYYEARDAY=100;COUNT=1",
                "2026-01-01",
                "2026-12-31",
                vec!["2026-04-10"],
            ),
            (
                "FREQ=DAILY;UNTIL=20260102T085959Z",
                "2026-01-01",
                "2026-01-05",
                vec!["2026-01-01"],
            ),
            (
                "FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=1;UNTIL=20261231",
                "2026-01-01",
                "2026-12-31",
                vec!["2026-02-01"],
            ),
        ] {
            let content = calendar(&event(&format!(
                "UID:advanced\nDTSTART:20260101T090000Z\nDURATION:PT1H\nRRULE:{rule}"
            )));
            let preview = PlannerStore::in_memory()
                .unwrap()
                .preview_ical_import("advanced", &content, "UTC")
                .unwrap();
            assert!(
                preview.warnings.is_empty(),
                "{rule}: {:?}",
                preview.warnings
            );
            assert_eq!(
                overlays(&content, from, to)
                    .iter()
                    .map(|item| item.occurrence_key.as_str())
                    .collect::<Vec<_>>(),
                expected,
                "{rule}"
            );
            let mut store = PlannerStore::in_memory().unwrap();
            store
                .import_ical(&preview, &[preview.candidates[0].key.clone()], false)
                .unwrap();
        }
    }

    #[test]
    fn subdaily_exclusions_and_additional_periods_keep_exact_instants() {
        let content = calendar(&event(concat!(
            "UID:subdaily\nDTSTART:20261105T090000Z\nDURATION:PT30M\n",
            "RRULE:FREQ=HOURLY;COUNT=3\nEXDATE:20261105T100000Z,20261106T090000Z\n",
            "RDATE:20261105T120000Z\nRDATE;VALUE=PERIOD:20261106T090000Z/PT2H,20261106T120000Z/20261106T140000Z"
        )));
        let items = overlays(&content, "2026-11-05", "2026-11-06");
        assert_eq!(
            items
                .iter()
                .map(|item| item.start_value.as_str())
                .collect::<Vec<_>>(),
            [
                "2026-11-05T09:00:00.000Z",
                "2026-11-05T11:00:00.000Z",
                "2026-11-05T12:00:00.000Z",
                "2026-11-06T12:00:00.000Z"
            ]
        );
        assert_eq!(items.last().unwrap().end_value, "2026-11-06T14:00:00.000Z");
        let mut store = PlannerStore::in_memory().unwrap();
        let preview = store
            .preview_ical_import("periods", &content, "UTC")
            .unwrap();
        let selected = preview
            .candidates
            .iter()
            .map(|item| item.key.clone())
            .collect::<Vec<_>>();
        store.import_ical(&preview, &selected, false).unwrap();
        let range = store.calendar_range("2026-11-05", "2026-11-06").unwrap();
        assert_eq!(range.events.len(), 4);
        let recurring = store
            .list_events(false, false)
            .unwrap()
            .into_iter()
            .find(|event| event.recurrence_rule.is_some())
            .unwrap();
        let keys = range
            .events
            .iter()
            .filter(|event| event.event_id == recurring.id)
            .map(|event| event.occurrence_key.clone())
            .collect::<HashSet<_>>();
        assert_eq!(
            keys.len(),
            2,
            "subdaily occurrences must have independent UI identities"
        );
        let exported = store.export_ical().unwrap();
        assert_eq!(overlays(&exported, "2026-11-05", "2026-11-06").len(), 4);
    }

    #[test]
    fn imported_subdaily_occurrences_can_be_cancelled_independently() {
        let content = calendar(&event(
            "UID:hourly\nDTSTART:20261105T090000Z\nDURATION:PT30M\nRRULE:FREQ=HOURLY;COUNT=3",
        ));
        let mut store = PlannerStore::in_memory().unwrap();
        let preview = store
            .preview_ical_import("hourly", &content, "UTC")
            .unwrap();
        store
            .import_ical(&preview, &[preview.candidates[0].key.clone()], false)
            .unwrap();
        let range = store.calendar_range("2026-11-05", "2026-11-05").unwrap();
        let event = store.list_events(false, false).unwrap().remove(0);
        let second = &range.events[1];
        assert_ne!(range.events[0].occurrence_key, second.occurrence_key);
        store
            .cancel_event_occurrence(&event.id, event.revision, &second.occurrence_key)
            .unwrap();
        let remaining = store.calendar_range("2026-11-05", "2026-11-05").unwrap();
        assert_eq!(remaining.events.len(), 2);
        assert!(
            remaining
                .events
                .iter()
                .all(|event| event.start_value != second.start_value)
        );
        assert_eq!(
            overlays(&store.export_ical().unwrap(), "2026-11-05", "2026-11-05").len(),
            2
        );
    }

    #[test]
    fn timezone_aliases_bom_and_non_event_components_are_supported() {
        let content = format!(
            "\u{feff}BEGIN:VCALENDAR\r\nVERSION:2.0\r\nX-WR-TIMEZONE:Europe/Zurich\r\nBEGIN:VTIMEZONE\r\nTZID:custom-zone\r\nX-LIC-LOCATION:Europe/Zurich\r\nBEGIN:STANDARD\r\nDTSTART:19701025T030000\r\nTZOFFSETFROM:+0200\r\nTZOFFSETTO:+0100\r\nEND:STANDARD\r\nEND:VTIMEZONE\r\nBEGIN:VTODO\r\nSUMMARY:Task\r\nDTSTART:invalid\r\nEND:VTODO\r\n{}\r\n{}\r\nEND:VCALENDAR",
            event("UID:alias\nDTSTART;TZID=custom-zone:20261105T090000"),
            event("UID:prefixed\nDTSTART;TZID=/vendor.example/Europe/Zurich:20261105T090000")
        );
        let parsed = parse(&content, "UTC").unwrap();
        assert!(parsed.warnings.is_empty(), "{:?}", parsed.warnings);
        assert_eq!(parsed.events.len(), 2);
        for event in parsed.events {
            assert_eq!(event.event.start_value, "2026-11-05T08:00:00.000Z");
        }
    }

    #[test]
    fn nominal_days_exact_hours_and_zero_duration_follow_calendar_semantics() {
        for (duration, expected) in [
            ("P1D", "2026-03-29T07:00:00.000Z"),
            ("PT24H", "2026-03-29T08:00:00.000Z"),
            ("PT0S", "2026-03-28T08:00:00.000Z"),
        ] {
            let content = calendar(&event(&format!(
                "UID:duration\nDTSTART;TZID=Europe/Zurich:20260328T090000\nDURATION:{duration}"
            )));
            let mut store = PlannerStore::in_memory().unwrap();
            let preview = store
                .preview_ical_import("duration", &content, "UTC")
                .unwrap();
            assert_eq!(preview.candidates[0].end_value, expected, "{duration}");
            store
                .import_ical(&preview, &[preview.candidates[0].key.clone()], false)
                .unwrap();
        }
        let content = calendar(&event("UID:instant\nDTSTART:20261105T090000Z"));
        let items = overlays(&content, "2026-11-05", "2026-11-05");
        assert_eq!(items[0].start_value, items[0].end_value);
        for duration in ["P999999999999999999999D", "-P1D", "PT", "P1Y"] {
            assert!(ical_duration(duration).is_err());
        }
    }

    #[test]
    fn cancellations_without_dtstart_suppress_previous_revisions() {
        let content = calendar(
            &[
                event("UID:series\nDTSTART:20261105T090000Z\nRRULE:FREQ=DAILY;COUNT=3\nSEQUENCE:1"),
                event("UID:series\nRECURRENCE-ID:20261106T090000Z\nSTATUS:CANCELLED\nSEQUENCE:2"),
                event("UID:deleted\nDTSTART:20261105T110000Z\nSEQUENCE:1"),
                event("UID:deleted\nSTATUS:CANCELLED\nSEQUENCE:2"),
            ]
            .join("\n"),
        );
        let items = overlays(&content, "2026-11-05", "2026-11-07");
        assert_eq!(items.len(), 2);
        assert!(items.iter().all(|item| item.uid == "series"));
        assert_eq!(items[1].start_value, "2026-11-07T09:00:00.000Z");
    }

    fn colored_overlays(content: &str, fallback: Option<&str>) -> Vec<(String, Option<String>)> {
        overlay_occurrences(
            content,
            "test",
            "Test",
            fallback.map(str::to_string),
            "2026-11-05",
            "2026-11-05",
            "UTC",
        )
        .unwrap()
        .into_iter()
        .map(|item| (item.uid, item.color))
        .collect()
    }

    #[test]
    fn overlay_colors_come_from_the_event_then_the_calendar_then_the_subscription() {
        let events = [
            event("UID:own\nDTSTART:20261105T090000Z\nCOLOR:turquoise"),
            event("UID:hex\nDTSTART:20261105T100000Z\nCOLOR;VALUE=TEXT:#FF2968FF"),
            event("UID:inherits\nDTSTART:20261105T110000Z"),
            event("UID:unknown\nDTSTART:20261105T120000Z\nCOLOR:Blue Category"),
        ]
        .join("\n");
        let color = |items: &[(String, Option<String>)], uid: &str| {
            items
                .iter()
                .find(|item| item.0 == uid)
                .and_then(|item| item.1.clone())
        };

        // RFC 7986 COLOR on the calendar.
        let content = calendar(&format!("COLOR:DarkOrange\n{events}"));
        let items = colored_overlays(&content, Some("#5b8def"));
        assert_eq!(color(&items, "own").as_deref(), Some("#40e0d0"));
        assert_eq!(color(&items, "hex").as_deref(), Some("#ff2968"));
        assert_eq!(color(&items, "inherits").as_deref(), Some("#ff8c00"));
        assert_eq!(color(&items, "unknown").as_deref(), Some("#ff8c00"));

        // Apple's calendar color, folded and after the events; COLOR still wins over it.
        let apple = calendar(&format!("{events}\nX-APPLE-CALENDAR-COLOR:#1B\n ADF8FF"));
        let items = colored_overlays(&apple, Some("#5b8def"));
        assert_eq!(color(&items, "inherits").as_deref(), Some("#1badf8"));
        let both = calendar(&format!(
            "X-APPLE-CALENDAR-COLOR:#1BADF8\n{events}\nCOLOR:purple"
        ));
        let items = colored_overlays(&both, Some("#5b8def"));
        assert_eq!(color(&items, "inherits").as_deref(), Some("#800080"));

        // Without a usable calendar color the subscription's color applies, then none.
        let plain = calendar(&format!("COLOR:not-a-color\n{events}"));
        let items = colored_overlays(&plain, Some("#5b8def"));
        assert_eq!(color(&items, "own").as_deref(), Some("#40e0d0"));
        assert_eq!(color(&items, "inherits").as_deref(), Some("#5b8def"));
        assert_eq!(color(&items, "unknown").as_deref(), Some("#5b8def"));
        let items = colored_overlays(&plain, None);
        assert_eq!(color(&items, "inherits"), None);
    }

    #[test]
    fn only_properties_of_the_calendar_itself_set_its_color() {
        let content = calendar(
            &[
                "BEGIN:VTIMEZONE\nTZID:Test\nCOLOR:red\nEND:VTIMEZONE".to_string(),
                event(concat!(
                    "UID:alarm\nDTSTART:20261105T090000Z\nX-APPLE-CALENDAR-COLOR:#00ff00\n",
                    "BEGIN:VALARM\nACTION:DISPLAY\nCOLOR:yellow\nTRIGGER:-PT5M\nEND:VALARM",
                )),
            ]
            .join("\n"),
        );
        assert_eq!(ical_calendar_color(&content), None);
        let items = colored_overlays(&content, Some("#5b8def"));
        assert_eq!(items, [("alarm".to_string(), Some("#5b8def".to_string()))]);
        assert_eq!(
            ical_calendar_color(
                "\u{feff}BEGIN:VCALENDAR\r\nX-APPLE-CALENDAR-COLOR:#0B8043\r\nEND:VCALENDAR\r\n"
            )
            .as_deref(),
            Some("#0b8043")
        );
    }

    #[test]
    fn imported_event_colors_are_normalized_or_kept_as_written() {
        let content = calendar(
            &[
                event("UID:named\nDTSTART:20261105T090000Z\nCOLOR:Turquoise"),
                event("UID:apple\nDTSTART:20261105T100000Z\nCOLOR:#FF2968FF"),
                event("UID:other\nDTSTART:20261105T110000Z\nCOLOR:Blue Category"),
                event("UID:none\nDTSTART:20261105T120000Z"),
            ]
            .join("\n"),
        );
        let store = PlannerStore::in_memory().unwrap();
        let preview = store
            .preview_ical_import("colors", &content, "UTC")
            .unwrap();
        let color = |uid: &str| {
            preview
                .candidates
                .iter()
                .find(|candidate| candidate.source_uid == uid)
                .unwrap()
                .event
                .color
                .clone()
        };
        assert_eq!(color("named").as_deref(), Some("#40e0d0"));
        assert_eq!(color("apple").as_deref(), Some("#ff2968"));
        assert_eq!(color("other").as_deref(), Some("Blue Category"));
        assert_eq!(color("none"), None);
    }
}

#[cfg(test)]
#[path = "ical_hostile_tests.rs"]
mod hostile_tests;
