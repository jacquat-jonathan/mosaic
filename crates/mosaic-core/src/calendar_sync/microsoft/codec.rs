//! Outlook events (Microsoft Graph JSON) and Mosaic's event series, both ways.
//!
//! A stored item ([`Payload`]) is a series master or single event as Graph answered it, the
//! instances Graph listed for a series up to the calendar's instance horizon, and its edited
//! occurrences. Decoding reads it into a [`Model`]: the series as Mosaic shows it, with skipped
//! occurrences derived from the instances Graph didn't list, and the facts that decide whether
//! Mosaic may change it.
//!
//! Encoding ([`encode`]) gives an [`Envelope`]: what to send (the new event, or the changed
//! fields of the master and the operations on single occurrences) and `intended`, the model the
//! server will hold once the envelope is sent. Decoding an envelope reads `intended`, so the
//! engine's read-back compares what was sent with what came back, field by field.
//!
//! Every decision that a change can't be sent ([`ProviderError::Unsendable`]) is taken here,
//! before any request: the provider sends an envelope whole or not at all.

use super::zones;
use crate::calendar_sync::model::{
    DecodeContext, EventState, ReadOnlyReason, RemoteContent, RemoteOverride, RemoteSeries,
};
use crate::calendar_sync::provider::{EncodeRequest, ProviderError};
use crate::planner::{CreateEvent, PlannerEvent, sync_expand, sync_occurrence_start};
use chrono::{DateTime, Datelike, NaiveDate, NaiveDateTime, NaiveTime, TimeZone, Utc, Weekday};
use chrono_tz::Tz;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet, HashMap};

/// The property set Mosaic's own extended properties are named in. Not a secret: a fixed name.
pub const PROPERTY_SET: &str = "{6d1f5a3c-8b2e-4f7a-9c41-0e5d2b8a7f36}";
/// The extended property that carries Mosaic's identity of an event it created.
pub const UID_PROPERTY: &str = "MosaicUid";
/// The extended property that carries a meeting link set in Mosaic (Outlook has no field).
pub const MEETING_PROPERTY: &str = "MosaicMeetingUrl";
/// The extended property that carries the IANA zone Mosaic wrote times in.
pub const ZONE_PROPERTY: &str = "MosaicTimeZone";

/// The largest stored item; a larger one reads as unreadable.
pub const MAX_PAYLOAD_BYTES: usize = 2 * 1024 * 1024;
/// The most instances a series may have up to the horizon.
pub const MAX_INSTANCES: usize = 20_000;

/// A repeat rule Graph has no pattern for.
pub const CANT_REPEAT: &str = "Outlook can't repeat an event this way";
/// An occurrence after the calendar's instance horizon.
pub const BEYOND_HORIZON: &str = "Outlook events can be changed in Mosaic up to five years ahead";
/// The join link of an online meeting.
pub const MEETING_LINK: &str = "Outlook's meeting link can't be changed here";
/// A change of the times or the rule of a series with edited or skipped occurrences.
pub const TIMES_FIXED: &str = "this series has changed or skipped occurrences, and Outlook would drop them if its times changed";
/// A change of an event Mosaic reads as read-only (a backstop: the engine doesn't plan one).
pub const NOT_CHANGEABLE: &str = "Mosaic can't change this event as Outlook holds it";

/// The id of one of Mosaic's extended properties, as Graph names it.
pub fn property_id(name: &str) -> String {
    format!("String {PROPERTY_SET} Name {name}")
}

/// One instance of a series as Graph listed it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Occurrence {
    /// `originalStart`, as Graph sent it.
    #[serde(rename = "s")]
    pub start: String,
    #[serde(rename = "i")]
    pub id: String,
    /// `occurrence` or `exception`.
    #[serde(rename = "t")]
    pub kind: String,
    #[serde(rename = "k", default)]
    pub change_key: String,
    #[serde(rename = "e", default, skip_serializing_if = "Option::is_none")]
    pub etag: Option<String>,
    #[serde(rename = "c", default, skip_serializing_if = "std::ops::Not::not")]
    pub cancelled: bool,
}

/// What the provider stores for one item.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Payload {
    pub v: u32,
    /// The master or single event, as Graph answered it.
    pub master: Value,
    /// A series' instances from its start to the horizon.
    #[serde(default)]
    pub occurrences: Vec<Occurrence>,
    /// A series' edited occurrences, each as Graph answered it.
    #[serde(default)]
    pub exceptions: Vec<Value>,
    /// The calendar's instance horizon when this was read (`YYYY-MM-DD`).
    pub horizon: String,
    /// The series has more instances up to the horizon than Mosaic reads: none were kept, and
    /// the series reads as `unsupported_recurrence` with nothing derived from them.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub truncated: bool,
}

/// One series as Mosaic reads an item: what to show, and what decides whether it may change.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Model {
    pub uid: String,
    pub title: String,
    /// `None`: nothing to show (cancelled or unreadable).
    pub master: Option<EventState>,
    /// The starts of skipped occurrences, as the planner stores a start.
    #[serde(default)]
    pub cancelled: BTreeSet<String>,
    /// Edited occurrences by their original start.
    #[serde(default)]
    pub overrides: BTreeMap<String, EventState>,
    /// Someone else organises it, or it has attendees.
    #[serde(default)]
    pub scheduling: Option<ReadOnlyReason>,
    /// Its meeting link is the join link of an online meeting.
    #[serde(default)]
    pub online_meeting: bool,
    /// It can't be read or repeated as Mosaic needs.
    #[serde(default)]
    pub problem: Option<ReadOnlyReason>,
}

/// One operation on a single occurrence.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum OccurrenceOp {
    /// Skips it (`DELETE`).
    Delete {
        id: String,
        etag: Option<String>,
        start: String,
    },
    /// Changes it (`PATCH` with the changed fields only).
    Patch {
        id: String,
        etag: Option<String>,
        start: String,
        body: Value,
    },
}

/// What [`encode`] gives: what to send, and what the server will hold once it is sent.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Envelope {
    pub v: u32,
    pub intended: Model,
    /// The new event (`POST`); `None` for a change.
    #[serde(default)]
    pub create: Option<Value>,
    /// The `@odata.etag` the change is conditional on.
    #[serde(default)]
    pub etag: Option<String>,
    /// The changed fields of the master; `None` when none changed.
    #[serde(default)]
    pub master_patch: Option<Value>,
    #[serde(default)]
    pub occurrences: Vec<OccurrenceOp>,
    /// The instance horizon the change was encoded against.
    #[serde(default)]
    pub horizon: Option<String>,
}

// ---------------------------------------------------------------------------------------------
// Reading

/// The text of a JSON field.
fn text<'v>(value: &'v Value, field: &str) -> Option<&'v str> {
    value.get(field).and_then(Value::as_str)
}

/// The value of one of Mosaic's extended properties on an event.
pub fn extended(event: &Value, name: &str) -> Option<String> {
    let id = property_id(name);
    event
        .get("singleValueExtendedProperties")?
        .as_array()?
        .iter()
        .find(|property| text(property, "id").is_some_and(|found| found.eq_ignore_ascii_case(&id)))
        .and_then(|property| text(property, "value"))
        .map(str::to_string)
}

/// A description as compared: line endings normalised, trailing whitespace trimmed.
pub fn normalize_description(value: &str) -> String {
    value
        .replace("\r\n", "\n")
        .replace('\r', "\n")
        .trim_end()
        .to_string()
}

fn millis(instant: DateTime<Utc>) -> String {
    instant.to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

fn zone_of(name: &str) -> Option<Tz> {
    name.parse::<Tz>().ok()
}

fn local_instant(zone: Tz, local: NaiveDateTime) -> Option<DateTime<Utc>> {
    crate::planner::sync_local_datetime(zone, local)
        .ok()
        .map(|time| time.with_timezone(&Utc))
}

/// A `dateTimeTimeZone` as the planner stores a start or end: a UTC instant, or a date for an
/// all-day event, read in `zone` when its time is not midnight.
fn read_time(value: &Value, all_day: bool, zone: Option<&str>) -> Option<String> {
    let raw = text(value, "dateTime")?;
    let local = NaiveDateTime::parse_from_str(raw, "%Y-%m-%dT%H:%M:%S%.f").ok()?;
    let named = text(value, "timeZone").unwrap_or("UTC");
    let instant = || -> Option<DateTime<Utc>> {
        let iana = zones::iana_of(named)?;
        local_instant(zone_of(&iana)?, local)
    };
    if all_day {
        if local.time() == NaiveTime::MIN {
            return Some(local.date().to_string());
        }
        let in_zone = instant()?.with_timezone(&zone_of(zone?)?);
        return (in_zone.time() == NaiveTime::MIN).then(|| in_zone.date_naive().to_string());
    }
    instant().map(millis)
}

/// An `originalStart` as the key Mosaic gives an occurrence: a UTC instant, or a date for an
/// all-day series (the date in `zone` when Graph's instant is not midnight UTC).
pub fn occurrence_key(original: &str, all_day: bool, zone: &str) -> Option<String> {
    let instant = DateTime::parse_from_rfc3339(original)
        .ok()?
        .with_timezone(&Utc);
    if !all_day {
        return Some(millis(instant));
    }
    if instant.time() == NaiveTime::MIN {
        return Some(instant.date_naive().to_string());
    }
    Some(
        instant
            .with_timezone(&zone_of(zone)?)
            .date_naive()
            .to_string(),
    )
}

fn location_of(event: &Value) -> String {
    let several: Vec<&str> = event
        .get("locations")
        .and_then(Value::as_array)
        .map(|all| {
            all.iter()
                .filter_map(|one| text(one, "displayName"))
                .filter(|name| !name.trim().is_empty())
                .collect()
        })
        .unwrap_or_default();
    if several.len() > 1 {
        return several.join("; ");
    }
    event
        .get("location")
        .and_then(|location| text(location, "displayName"))
        .unwrap_or_default()
        .to_string()
}

fn online_join_url(event: &Value) -> Option<String> {
    if event.get("isOnlineMeeting").and_then(Value::as_bool) != Some(true) {
        return None;
    }
    event
        .get("onlineMeeting")
        .and_then(|meeting| text(meeting, "joinUrl"))
        .map(str::to_string)
        .filter(|url| !url.is_empty())
}

/// The fields of one Graph event (a master, single or edited occurrence) in `zone`.
fn event_state(event: &Value, zone: &str) -> Option<EventState> {
    let all_day = event.get("isAllDay").and_then(Value::as_bool)?;
    let start = read_time(event.get("start")?, all_day, Some(zone))?;
    let end = read_time(event.get("end")?, all_day, Some(zone))?;
    let meeting_url = online_join_url(event)
        .or_else(|| extended(event, MEETING_PROPERTY).filter(|url| !url.trim().is_empty()));
    Some(EventState {
        title: text(event, "subject").unwrap_or_default().to_string(),
        description: normalize_description(
            event
                .get("body")
                .and_then(|body| text(body, "content"))
                .unwrap_or_default(),
        ),
        location: location_of(event),
        meeting_url,
        all_day,
        start,
        end,
        timezone: zone.to_string(),
        rule: None,
    })
}

/// Whether someone else organises an event, or it has attendees (S3).
fn scheduling(event: &Value, context: &DecodeContext) -> Option<ReadOnlyReason> {
    let organizer = event
        .get("organizer")
        .and_then(|organizer| organizer.get("emailAddress"))
        .and_then(|address| text(address, "address"))
        .map(crate::calendar_sync::ics::address)
        .filter(|address| !address.is_empty());
    let own = |address: &str| context.own_addresses.iter().any(|mine| mine == address);
    let is_organizer = event.get("isOrganizer").and_then(Value::as_bool);
    let attendees = event
        .get("attendees")
        .and_then(Value::as_array)
        .is_some_and(|all| !all.is_empty());
    match organizer.as_deref() {
        Some(address) if !own(address) => Some(ReadOnlyReason::OrganizerIsSomeoneElse),
        None if is_organizer == Some(false) => Some(ReadOnlyReason::OrganizerIsSomeoneElse),
        Some(_) if attendees => Some(ReadOnlyReason::OrganizedWithAttendees),
        None if attendees => Some(ReadOnlyReason::HasAttendees),
        _ => None,
    }
}

const DAYS: [(&str, &str, Weekday); 7] = [
    ("monday", "MO", Weekday::Mon),
    ("tuesday", "TU", Weekday::Tue),
    ("wednesday", "WE", Weekday::Wed),
    ("thursday", "TH", Weekday::Thu),
    ("friday", "FR", Weekday::Fri),
    ("saturday", "SA", Weekday::Sat),
    ("sunday", "SU", Weekday::Sun),
];
const INDEXES: [(&str, i32); 5] = [
    ("first", 1),
    ("second", 2),
    ("third", 3),
    ("fourth", 4),
    ("last", -1),
];

fn day_of_graph(name: &str) -> Option<usize> {
    DAYS.iter()
        .position(|(graph, _, _)| graph.eq_ignore_ascii_case(name))
}

fn day_of_rule(name: &str) -> Option<usize> {
    DAYS.iter().position(|(_, rule, _)| *rule == name)
}

/// The repeat rule a Graph `recurrence` stands for, in the form Mosaic writes rules. `start` is
/// the master's start date in its zone. `Err`: Mosaic can't repeat the event this way.
#[allow(clippy::result_unit_err)] // One reason only: no rule Mosaic can repeat.
pub fn rule_of_recurrence(
    recurrence: &Value,
    start: NaiveDate,
    original_zone: Option<&str>,
) -> Result<String, ()> {
    let pattern = recurrence.get("pattern").ok_or(())?;
    let range = recurrence.get("range").ok_or(())?;
    let interval = pattern.get("interval").and_then(Value::as_u64).unwrap_or(1);
    if interval == 0 || interval > 366 {
        return Err(());
    }
    let days = || -> Result<Vec<usize>, ()> {
        let mut found: Vec<usize> = pattern
            .get("daysOfWeek")
            .and_then(Value::as_array)
            .ok_or(())?
            .iter()
            .map(|day| day.as_str().and_then(day_of_graph).ok_or(()))
            .collect::<Result<_, _>>()?;
        found.sort_unstable();
        found.dedup();
        if found.is_empty() { Err(()) } else { Ok(found) }
    };
    let index = || -> Result<i32, ()> {
        let name = text(pattern, "index").unwrap_or("first");
        INDEXES
            .iter()
            .find(|(graph, _)| graph.eq_ignore_ascii_case(name))
            .map(|(_, index)| *index)
            .ok_or(())
    };
    let day_list = |days: &[usize]| {
        days.iter()
            .map(|day| DAYS[*day].1)
            .collect::<Vec<_>>()
            .join(",")
    };
    let relative = |days: &[usize], index: i32| match days {
        [day] => format!("BYDAY={index}{}", DAYS[*day].1),
        several => format!("BYDAY={};BYSETPOS={index}", day_list(several)),
    };
    let month = || {
        pattern
            .get("month")
            .and_then(Value::as_u64)
            .filter(|month| (1..=12).contains(month))
            .ok_or(())
    };
    let day_of_month = || {
        pattern
            .get("dayOfMonth")
            .and_then(Value::as_u64)
            .filter(|day| (1..=31).contains(day))
            .ok_or(())
    };
    let mut parts = Vec::new();
    let every = |frequency: &str, parts: &mut Vec<String>| {
        parts.push(format!("FREQ={frequency}"));
        if interval != 1 {
            parts.push(format!("INTERVAL={interval}"));
        }
    };
    match text(pattern, "type").ok_or(())? {
        "daily" => every("DAILY", &mut parts),
        "weekly" => {
            every("WEEKLY", &mut parts);
            parts.push(format!("BYDAY={}", day_list(&days()?)));
            let first = text(pattern, "firstDayOfWeek").unwrap_or("sunday");
            let first = day_of_graph(first).ok_or(())?;
            // Monday and no WKST are the same rule.
            if first != 0 {
                parts.push(format!("WKST={}", DAYS[first].1));
            }
        }
        "absoluteMonthly" => {
            every("MONTHLY", &mut parts);
            parts.push(format!("BYMONTHDAY={}", day_of_month()?));
        }
        "relativeMonthly" => {
            every("MONTHLY", &mut parts);
            parts.push(relative(&days()?, index()?));
        }
        "absoluteYearly" => {
            let (month, day) = (month()?, day_of_month()?);
            every("YEARLY", &mut parts);
            if (month, day) != (u64::from(start.month()), u64::from(start.day())) {
                parts.push(format!("BYMONTH={month};BYMONTHDAY={day}"));
            }
        }
        "relativeYearly" => {
            let month = month()?;
            every("YEARLY", &mut parts);
            parts.push(format!("BYMONTH={month}"));
            parts.push(relative(&days()?, index()?));
        }
        _ => return Err(()),
    }
    let start_date = text(range, "startDate")
        .and_then(|date| NaiveDate::parse_from_str(date, "%Y-%m-%d").ok())
        .ok_or(())?;
    if start_date != start {
        return Err(());
    }
    if let (Some(zone), Some(original)) = (
        text(range, "recurrenceTimeZone").filter(|zone| !zone.is_empty()),
        original_zone,
    ) && !zones::same_zone(zone, original)
    {
        return Err(());
    }
    match text(range, "type").ok_or(())? {
        "noEnd" => {}
        "numbered" => {
            let count = range
                .get("numberOfOccurrences")
                .and_then(Value::as_u64)
                .filter(|count| (1..=100_000).contains(count))
                .ok_or(())?;
            parts.push(format!("COUNT={count}"));
        }
        "endDate" => {
            let end = text(range, "endDate")
                .and_then(|date| NaiveDate::parse_from_str(date, "%Y-%m-%d").ok())
                .ok_or(())?;
            parts.push(format!("UNTIL={}", end.format("%Y%m%d")));
        }
        _ => return Err(()),
    }
    let rule = parts.join(";");
    // A rule the planner can't read is no rule Mosaic can repeat.
    let mut probe = probe_event(&rule, start);
    probe.recurrence_rule = Some(rule.clone());
    sync_expand(&probe, start, start).map_err(|_| ())?;
    Ok(rule)
}

/// An all-day planner event on `start` with `rule`, to ask the planner whether it reads a rule.
fn probe_event(rule: &str, start: NaiveDate) -> PlannerEvent {
    planner_event(&EventState {
        all_day: true,
        start: start.to_string(),
        end: start.succ_opt().unwrap_or(start).to_string(),
        timezone: "UTC".into(),
        rule: Some(rule.to_string()),
        ..EventState::default()
    })
}

/// The planner event a state describes, for the planner's expansion.
pub fn planner_event(state: &EventState) -> PlannerEvent {
    crate::calendar_sync::ics::planner_event(state)
}

/// The master's start date in its zone.
fn start_date(state: &EventState) -> Option<NaiveDate> {
    if state.all_day {
        return NaiveDate::parse_from_str(&state.start, "%Y-%m-%d").ok();
    }
    let instant = DateTime::parse_from_rfc3339(&state.start).ok()?;
    Some(
        instant
            .with_timezone(&zone_of(&state.timezone)?)
            .date_naive(),
    )
}

/// The first instant after a series' instances are listed: the horizon's midnight in UTC.
pub fn horizon_instant(horizon: NaiveDate) -> DateTime<Utc> {
    horizon.and_time(NaiveTime::MIN).and_utc()
}

/// Whether an occurrence key lies at or after the horizon.
fn beyond(key: &str, horizon: NaiveDate) -> bool {
    match DateTime::parse_from_rfc3339(key) {
        Ok(instant) => instant.with_timezone(&Utc) >= horizon_instant(horizon),
        Err(_) => NaiveDate::parse_from_str(key, "%Y-%m-%d").is_ok_and(|date| date >= horizon),
    }
}

/// The starts of every occurrence of `master` from its start to the horizon, by Mosaic's own
/// expansion. `None`: the planner can't expand it, or it has too many.
fn expansion(master: &EventState, horizon: NaiveDate) -> Option<BTreeSet<String>> {
    let from = start_date(master)?;
    let event = planner_event(master);
    let found = sync_expand(&event, from.pred_opt()?, horizon).ok()?;
    if found.len() > MAX_INSTANCES {
        return None;
    }
    Some(
        found
            .into_iter()
            .map(|(_, start, _)| start)
            .filter(|start| start.as_str() >= master.start.as_str() || master.all_day)
            .filter(|start| !beyond(start, horizon))
            .collect(),
    )
}

/// Reads a stored item.
pub fn model_of_payload(payload: &Payload, context: &DecodeContext) -> Model {
    let master = &payload.master;
    let title = text(master, "subject").unwrap_or_default().to_string();
    let uid = extended(master, UID_PROPERTY)
        // Mosaic's own property set: whatever identity Mosaic wrote there, it gave the event
        // (an event created again keeps the identity it had, which may be Outlook's).
        .filter(|uid| !uid.trim().is_empty())
        .or_else(|| text(master, "iCalUId").map(str::to_string))
        .or_else(|| text(master, "id").map(str::to_string))
        .unwrap_or_default();
    let nothing = |problem| Model {
        uid: uid.clone(),
        title: title.clone(),
        problem: Some(problem),
        ..Model::default()
    };
    if text(master, "id").is_none() || text(master, "changeKey").is_none() {
        return nothing(ReadOnlyReason::Malformed);
    }
    if master.get("isCancelled").and_then(Value::as_bool) == Some(true) {
        return nothing(ReadOnlyReason::Cancelled);
    }
    let recurring = master
        .get("recurrence")
        .is_some_and(|value| !value.is_null());
    let original = text(master, "originalStartTimeZone");
    let read_zone = zones::read_zone(original, extended(master, ZONE_PROPERTY).as_deref());
    let mut problem = None;
    let zone = match read_zone {
        Some(zone) if zone_of(&zone).is_some() => zone,
        _ => {
            if recurring {
                problem = Some(ReadOnlyReason::UnknownTimezone);
            }
            context.default_timezone.clone()
        }
    };
    let Some(mut state) = event_state(master, &zone) else {
        return nothing(ReadOnlyReason::Malformed);
    };
    let mut model = Model {
        uid,
        title,
        scheduling: scheduling(master, context),
        online_meeting: online_join_url(master).is_some(),
        ..Model::default()
    };
    if recurring {
        let rule = start_date(&state).ok_or(()).and_then(|start| {
            rule_of_recurrence(
                master.get("recurrence").unwrap_or(&Value::Null),
                start,
                original,
            )
        });
        match rule {
            Ok(rule) => {
                state.rule = Some(rule);
                match occurrences_of(payload, &state, &zone) {
                    Some((cancelled, overrides)) => {
                        model.cancelled = cancelled;
                        model.overrides = overrides;
                    }
                    None => {
                        problem = problem.or(Some(ReadOnlyReason::UnsupportedRecurrence));
                    }
                }
            }
            Err(()) => problem = problem.or(Some(ReadOnlyReason::UnsupportedRecurrence)),
        }
    }
    model.master = Some(state);
    model.problem = problem;
    model
}

type Occurrences = (BTreeSet<String>, BTreeMap<String, EventState>);

/// The skipped and edited occurrences of a series: every instance Graph listed must be one of
/// Mosaic's expansion of the rule, or nothing is derived (`None`: the rule doesn't match).
fn occurrences_of(payload: &Payload, master: &EventState, zone: &str) -> Option<Occurrences> {
    let horizon = NaiveDate::parse_from_str(&payload.horizon, "%Y-%m-%d").ok()?;
    if payload.truncated || payload.occurrences.len() > MAX_INSTANCES {
        return None;
    }
    let expanded = expansion(master, horizon)?;
    let mut listed = BTreeSet::new();
    let mut cancelled = BTreeSet::new();
    for occurrence in &payload.occurrences {
        let key = occurrence_key(&occurrence.start, master.all_day, zone)?;
        if !expanded.contains(&key) {
            return None;
        }
        if occurrence.cancelled {
            cancelled.insert(key.clone());
        }
        listed.insert(key);
    }
    cancelled.extend(expanded.difference(&listed).cloned());
    let mut overrides = BTreeMap::new();
    for exception in &payload.exceptions {
        let key = text(exception, "originalStart")
            .and_then(|start| occurrence_key(start, master.all_day, zone))?;
        if !expanded.contains(&key) {
            return None;
        }
        if exception.get("isCancelled").and_then(Value::as_bool) == Some(true) {
            cancelled.insert(key);
            continue;
        }
        let state = event_state(exception, zone)?;
        overrides.insert(key, state);
    }
    Some((cancelled, overrides))
}

fn create_event(state: &EventState) -> CreateEvent {
    CreateEvent {
        title: state.title.clone(),
        description: state.description.clone(),
        location: state.location.clone(),
        meeting_url: state.meeting_url.clone(),
        participants: Vec::new(),
        epic_id: None,
        color: None,
        all_day: state.all_day,
        start_value: state.start.clone(),
        end_value: state.end.clone(),
        timezone: state.timezone.clone(),
        recurrence_rule: state.rule.clone(),
    }
}

/// What Mosaic shows for a model, and whether it may change it.
pub fn series_of(model: &Model) -> RemoteSeries {
    let exceptions = !model.cancelled.is_empty() || !model.overrides.is_empty();
    let read_only = model
        .problem
        .or(model.scheduling)
        .or(exceptions.then_some(ReadOnlyReason::SeriesTimesFixed));
    RemoteSeries {
        key: model.uid.clone(),
        uid: model.uid.clone(),
        title: model.title.clone(),
        content: model.master.as_ref().map(|master| RemoteContent {
            master: create_event(master),
            excluded: model.cancelled.iter().cloned().collect(),
            overrides: model
                .overrides
                .iter()
                .map(|(key, state)| RemoteOverride {
                    recurrence_key: key.clone(),
                    cancelled: false,
                    event: create_event(state),
                })
                .collect(),
        }),
        read_only,
    }
}

/// Reads a stored item or an envelope as its model. `None`: neither.
pub fn model_of(text: &str, context: &DecodeContext) -> Option<Model> {
    if text.len() > MAX_PAYLOAD_BYTES {
        return None;
    }
    let value: Value = serde_json::from_str(text).ok()?;
    if value.get("intended").is_some() {
        return serde_json::from_value::<Envelope>(value)
            .ok()
            .map(|envelope| envelope.intended);
    }
    let payload: Payload = serde_json::from_value(value).ok()?;
    Some(model_of_payload(&payload, context))
}

/// See [`crate::calendar_sync::SyncProvider::decode`].
pub fn decode(text: &str, context: &DecodeContext) -> Vec<RemoteSeries> {
    let model = model_of(text, context).unwrap_or_else(|| Model {
        problem: Some(ReadOnlyReason::Unreadable),
        ..Model::default()
    });
    vec![series_of(&model)]
}

/// The version of a stored item: `<master changeKey>~<hash>~<horizon>`. The hash covers every
/// instance (id, type, change key) and the skipped occurrences; a single event has `-`.
pub fn version(payload: &Payload, context: &DecodeContext) -> String {
    let change_key = text(&payload.master, "changeKey").unwrap_or_default();
    let recurring = payload
        .master
        .get("recurrence")
        .is_some_and(|value| !value.is_null());
    if !recurring {
        return format!("{change_key}~-~{}", payload.horizon);
    }
    let mut instances: Vec<String> = payload
        .occurrences
        .iter()
        .map(|occurrence| {
            format!(
                "{}\u{0}{}\u{0}{}\u{0}{}",
                occurrence.id, occurrence.kind, occurrence.change_key, occurrence.cancelled
            )
        })
        .collect();
    instances.sort();
    let mut hash = Sha256::new();
    for instance in &instances {
        hash.update(instance.as_bytes());
        hash.update(b"\n");
    }
    // In a fixed order, whatever order Graph listed them in.
    let mut exception_keys: Vec<&str> = payload
        .exceptions
        .iter()
        .map(|exception| text(exception, "changeKey").unwrap_or_default())
        .collect();
    exception_keys.sort_unstable();
    for key in exception_keys {
        hash.update(key.as_bytes());
        hash.update(b"\n");
    }
    for cancelled in model_of_payload(payload, context).cancelled {
        hash.update(cancelled.as_bytes());
        hash.update(b"\n");
    }
    let digest: String = hash
        .finalize()
        .iter()
        .take(8)
        .map(|byte| format!("{byte:02x}"))
        .collect();
    format!("{change_key}~{digest}~{}", payload.horizon)
}

/// The parts of a version: the master's change key, whether it is a single event, the horizon.
pub fn version_parts(version: &str) -> Option<(&str, bool, NaiveDate)> {
    let mut parts = version.rsplitn(3, '~');
    let horizon = NaiveDate::parse_from_str(parts.next()?, "%Y-%m-%d").ok()?;
    let hash = parts.next()?;
    let change_key = parts.next()?;
    Some((change_key, hash == "-", horizon))
}

// ---------------------------------------------------------------------------------------------
// Writing

/// A rule's parts, upper case, by name.
fn rule_parts(rule: &str) -> Option<HashMap<String, String>> {
    let rule = rule.trim();
    let rule = rule.strip_prefix("RRULE:").unwrap_or(rule);
    let mut parts = HashMap::new();
    for part in rule.split(';').filter(|part| !part.is_empty()) {
        let (name, value) = part.split_once('=')?;
        if parts
            .insert(
                name.trim().to_ascii_uppercase(),
                value.trim().to_ascii_uppercase(),
            )
            .is_some()
        {
            return None;
        }
    }
    Some(parts)
}

/// The Graph `recurrence` of a series state. `None`: Graph has no pattern for its rule.
pub fn recurrence_of(state: &EventState) -> Option<Value> {
    let rule = state.rule.as_deref()?;
    let parts = rule_parts(rule)?;
    const KNOWN: [&str; 9] = [
        "FREQ",
        "INTERVAL",
        "BYDAY",
        "BYMONTHDAY",
        "BYMONTH",
        "BYSETPOS",
        "WKST",
        "COUNT",
        "UNTIL",
    ];
    if parts.keys().any(|name| !KNOWN.contains(&name.as_str())) {
        return None;
    }
    let zone = zone_of(&state.timezone)?;
    let start = start_date(state)?;
    let interval: u64 = match parts.get("INTERVAL") {
        Some(value) => value.parse().ok().filter(|n| (1..=366).contains(n))?,
        None => 1,
    };
    let single = |name: &str| -> Option<Option<i64>> {
        match parts.get(name) {
            None => Some(None),
            Some(value) if !value.contains(',') => value.parse().ok().map(Some),
            Some(_) => None,
        }
    };
    let by_month = single("BYMONTH")?;
    let by_month_day = single("BYMONTHDAY")?;
    let by_set_pos = single("BYSETPOS")?;
    // BYDAY entries: an optional ordinal and a day.
    let by_day: Vec<(Option<i64>, usize)> = match parts.get("BYDAY") {
        None => Vec::new(),
        Some(value) => value
            .split(',')
            .map(|entry| {
                let split = entry.len().checked_sub(2)?;
                // Not `split_at`: a byte that isn't a character boundary would panic.
                let (ordinal, day) = (entry.get(..split)?, entry.get(split..)?);
                let ordinal = if ordinal.is_empty() {
                    None
                } else {
                    Some(ordinal.trim_start_matches('+').parse::<i64>().ok()?)
                };
                Some((ordinal, day_of_rule(day)?))
            })
            .collect::<Option<_>>()?,
    };
    let index_name = |index: i64| {
        INDEXES
            .iter()
            .find(|(_, known)| i64::from(*known) == index)
            .map(|(name, _)| *name)
    };
    let graph_days =
        |days: &[usize]| -> Vec<Value> { days.iter().map(|day| json!(DAYS[*day].0)).collect() };
    let first_day = match parts.get("WKST") {
        Some(day) => DAYS[day_of_rule(day)?].0,
        None => "monday",
    };
    let start_day = DAYS
        .iter()
        .position(|(_, _, weekday)| *weekday == start.weekday())?;
    // A relative pattern: one day with an ordinal, or days with one BYSETPOS.
    let relative = || -> Option<(Vec<usize>, &'static str)> {
        match (by_day.as_slice(), by_set_pos) {
            ([(Some(ordinal), day)], None) => Some((vec![*day], index_name(*ordinal)?)),
            (days, Some(position))
                if !days.is_empty() && days.iter().all(|(ordinal, _)| ordinal.is_none()) =>
            {
                Some((
                    days.iter().map(|(_, day)| *day).collect(),
                    index_name(position)?,
                ))
            }
            _ => None,
        }
    };
    let pattern = match parts.get("FREQ")?.as_str() {
        "DAILY" => {
            if by_month.is_some()
                || by_month_day.is_some()
                || by_set_pos.is_some()
                || !by_day.is_empty()
            {
                return None;
            }
            json!({"type": "daily", "interval": interval, "firstDayOfWeek": first_day})
        }
        "WEEKLY" => {
            if by_month.is_some() || by_month_day.is_some() || by_set_pos.is_some() {
                return None;
            }
            let mut days: Vec<usize> = if by_day.is_empty() {
                vec![start_day]
            } else if by_day.iter().all(|(ordinal, _)| ordinal.is_none()) {
                by_day.iter().map(|(_, day)| *day).collect()
            } else {
                return None;
            };
            days.sort_unstable();
            days.dedup();
            json!({"type": "weekly", "interval": interval, "daysOfWeek": graph_days(&days),
                   "firstDayOfWeek": first_day})
        }
        "MONTHLY" => {
            if by_month.is_some() {
                return None;
            }
            match (by_month_day, by_day.is_empty()) {
                // Not on the 29th to 31st: how Outlook repeats those in shorter months is not
                // known (A32), and Mosaic skips such months.
                (Some(day), true) if (1..=28).contains(&day) && by_set_pos.is_none() => {
                    json!({"type": "absoluteMonthly", "interval": interval, "dayOfMonth": day,
                           "firstDayOfWeek": first_day})
                }
                (None, true) if by_set_pos.is_none() && start.day() <= 28 => {
                    json!({"type": "absoluteMonthly", "interval": interval,
                           "dayOfMonth": start.day(), "firstDayOfWeek": first_day})
                }
                (None, false) => {
                    let (days, index) = relative()?;
                    json!({"type": "relativeMonthly", "interval": interval,
                           "daysOfWeek": graph_days(&days), "index": index,
                           "firstDayOfWeek": first_day})
                }
                _ => return None,
            }
        }
        "YEARLY" => {
            let month = match by_month {
                Some(month) if (1..=12).contains(&month) => month,
                Some(_) => return None,
                None => i64::from(start.month()),
            };
            match (by_month_day, by_day.is_empty()) {
                (day, true) if by_set_pos.is_none() => {
                    let day = day.unwrap_or(i64::from(start.day()));
                    // A day every year has in that month: not 29 February (A32).
                    let longest = match month {
                        2 => 28,
                        4 | 6 | 9 | 11 => 30,
                        _ => 31,
                    };
                    if !(1..=longest).contains(&day) {
                        return None;
                    }
                    json!({"type": "absoluteYearly", "interval": interval, "month": month,
                           "dayOfMonth": day, "firstDayOfWeek": first_day})
                }
                (None, false) => {
                    let (days, index) = relative()?;
                    json!({"type": "relativeYearly", "interval": interval, "month": month,
                           "daysOfWeek": graph_days(&days), "index": index,
                           "firstDayOfWeek": first_day})
                }
                _ => return None,
            }
        }
        _ => return None,
    };
    let windows = zones::windows_name(&state.timezone);
    let mut range = json!({"startDate": start.to_string(), "recurrenceTimeZone": windows});
    match (parts.get("COUNT"), parts.get("UNTIL")) {
        (Some(_), Some(_)) => return None,
        (Some(count), None) => {
            let count: u64 = count.parse().ok().filter(|n| (1..=100_000).contains(n))?;
            range["type"] = json!("numbered");
            range["numberOfOccurrences"] = json!(count);
        }
        (None, Some(until)) => {
            let date = if until.len() == 8 {
                NaiveDate::parse_from_str(until, "%Y%m%d").ok()?
            } else {
                let local =
                    NaiveDateTime::parse_from_str(until.trim_end_matches('Z'), "%Y%m%dT%H%M%S")
                        .ok()?;
                if until.ends_with('Z') {
                    local.and_utc().with_timezone(&zone).date_naive()
                } else {
                    local.date()
                }
            };
            range["type"] = json!("endDate");
            range["endDate"] = json!(date.to_string());
        }
        (None, None) => range["type"] = json!("noEnd"),
    }
    Some(json!({"pattern": pattern, "range": range}))
}

/// A state as the server will hold it once written: the rule in the form Mosaic reads Graph's,
/// the description and times normalised. Refused when Graph can't repeat it this way.
pub fn canonical(state: &EventState) -> Result<EventState, ProviderError> {
    let mut canonical = state.clone();
    canonical.description = normalize_description(&state.description);
    canonical.meeting_url = state
        .meeting_url
        .as_deref()
        .map(str::trim)
        .filter(|url| !url.is_empty())
        .map(str::to_string);
    if !state.all_day {
        for time in [&mut canonical.start, &mut canonical.end] {
            if let Ok(instant) = DateTime::parse_from_rfc3339(time) {
                *time = millis(instant.with_timezone(&Utc));
            }
        }
    }
    if state.rule.is_some() {
        let unsendable = || ProviderError::Unsendable(CANT_REPEAT);
        let recurrence = recurrence_of(state).ok_or_else(unsendable)?;
        let start = start_date(state).ok_or_else(unsendable)?;
        let windows = zones::windows_name(&state.timezone);
        canonical.rule = Some(
            rule_of_recurrence(&recurrence, start, Some(&windows)).map_err(|()| unsendable())?,
        );
    }
    Ok(canonical)
}

/// Whether two rules of a series are the same for Graph.
fn same_rule(a: &EventState, b: &EventState) -> bool {
    match (&a.rule, &b.rule) {
        (None, None) => true,
        (Some(x), Some(y)) if x == y => true,
        (Some(_), Some(_)) => match (recurrence_of(a), recurrence_of(b)) {
            (Some(x), Some(y)) => x == y,
            _ => false,
        },
        _ => false,
    }
}

/// Whether two states have the same start, end, all-day flag, zone and rule for Graph.
fn same_timing(a: &EventState, b: &EventState) -> bool {
    a.all_day == b.all_day
        && a.start == b.start
        && a.end == b.end
        && zones::same_zone(&a.timezone, &b.timezone)
        && same_rule(a, b)
}

/// A `dateTimeTimeZone` for a start or end: wall time in the event's zone, named the Windows
/// way.
fn time_value(value: &str, all_day: bool, zone: &str) -> Value {
    let windows = zones::windows_name(zone);
    if all_day {
        return json!({"dateTime": format!("{value}T00:00:00"), "timeZone": windows});
    }
    let wall = DateTime::parse_from_rfc3339(value)
        .ok()
        .zip(zone_of(zone))
        .map(|(instant, zone)| instant.with_timezone(&zone).naive_local())
        .map(|local| local.format("%Y-%m-%dT%H:%M:%S").to_string())
        .unwrap_or_else(|| value.to_string());
    json!({"dateTime": wall, "timeZone": windows})
}

fn property(name: &str, value: &str) -> Value {
    json!({"id": property_id(name), "value": value})
}

/// The fields of `current` that differ from `base` (every field without a base), as a Graph
/// event body. `occurrence`: the body of a single occurrence, which has no rule.
fn body_of(
    base: Option<&EventState>,
    current: &EventState,
    occurrence: bool,
) -> Result<Map<String, Value>, ProviderError> {
    let mut body = Map::new();
    let mut properties = Vec::new();
    let differs = |same: bool| base.is_none() || !same;
    if differs(base.is_some_and(|base| base.title == current.title)) {
        body.insert("subject".into(), json!(current.title));
    }
    if differs(base.is_some_and(|base| base.description == current.description)) {
        body.insert(
            "body".into(),
            json!({"contentType": "text", "content": current.description}),
        );
    }
    if differs(base.is_some_and(|base| base.location == current.location)) {
        body.insert("location".into(), json!({"displayName": current.location}));
    }
    if differs(base.is_some_and(|base| base.meeting_url == current.meeting_url))
        && (base.is_some() || current.meeting_url.is_some())
    {
        properties.push(property(
            MEETING_PROPERTY,
            current.meeting_url.as_deref().unwrap_or_default(),
        ));
    }
    let times_differ = differs(base.is_some_and(|base| {
        base.all_day == current.all_day
            && base.start == current.start
            && base.end == current.end
            && zones::same_zone(&base.timezone, &current.timezone)
    }));
    let rule_differs = !occurrence && differs(base.is_some_and(|base| same_rule(base, current)));
    if times_differ {
        if !occurrence {
            body.insert("isAllDay".into(), json!(current.all_day));
        }
        body.insert(
            "start".into(),
            time_value(&current.start, current.all_day, &current.timezone),
        );
        body.insert(
            "end".into(),
            time_value(&current.end, current.all_day, &current.timezone),
        );
        properties.push(property(ZONE_PROPERTY, &current.timezone));
    }
    // A new start moves the recurrence's start date: the rule goes with the times.
    if !occurrence && (rule_differs || (times_differ && current.rule.is_some())) {
        // `null` only for a series that becomes a single event, never for a rule Graph can't
        // hold, which would turn the series into one.
        let recurrence = match current.rule {
            Some(_) => recurrence_of(current).ok_or(ProviderError::Unsendable(CANT_REPEAT))?,
            None => Value::Null,
        };
        body.insert("recurrence".into(), recurrence);
    }
    if !properties.is_empty() {
        body.insert(
            "singleValueExtendedProperties".into(),
            Value::Array(properties),
        );
    }
    Ok(body)
}

/// A stable id for a repeated create of one event (`transactionId`).
pub fn transaction_id(uid: &str) -> String {
    let digest = Sha256::digest(uid.as_bytes());
    let hex: String = digest
        .iter()
        .take(16)
        .map(|byte| format!("{byte:02x}"))
        .collect();
    format!(
        "{}-{}-{}-{}-{}",
        &hex[..8],
        &hex[8..12],
        &hex[12..16],
        &hex[16..20],
        &hex[20..32]
    )
}

/// The occurrence of `master` a planner key names, as its start. `None`: the series has no such
/// occurrence.
fn start_of_key(master: &EventState, key: &str) -> Option<String> {
    if DateTime::parse_from_rfc3339(key).is_ok() && !master.all_day {
        return Some(millis(
            DateTime::parse_from_rfc3339(key).ok()?.with_timezone(&Utc),
        ));
    }
    sync_occurrence_start(&planner_event(master), key)
}

/// See [`crate::calendar_sync::SyncProvider::encode`]. `horizon` is the calendar's instance
/// horizon for an event the server doesn't have yet.
pub fn encode(
    request: &EncodeRequest<'_>,
    context: &DecodeContext,
    horizon: NaiveDate,
) -> Result<String, ProviderError> {
    let current = request.current;
    let master = canonical(&current.master)?;
    let stored = request
        .base_payload
        .map(|text| {
            serde_json::from_str::<Payload>(text)
                .map_err(|_| ProviderError::Incomplete("the stored event can't be read".into()))
        })
        .transpose()?;
    let Some(stored) = stored else {
        let body = create_body(request.uid, &master)?;
        // The series goes alone; its skipped and edited occurrences follow with the next pass.
        let intended = Model {
            uid: request.uid.to_string(),
            title: master.title.clone(),
            master: Some(master),
            ..Model::default()
        };
        return envelope(Envelope {
            v: 1,
            intended,
            create: Some(body),
            etag: None,
            master_patch: None,
            occurrences: Vec::new(),
            horizon: Some(horizon.to_string()),
        });
    };
    let server = model_of_payload(&stored, context);
    // The engine plans no change of an event it reads as read-only; nothing is sent for one if
    // it ever asks.
    if server.problem.is_some() {
        return Err(ProviderError::Unsendable(NOT_CHANGEABLE));
    }
    let horizon = NaiveDate::parse_from_str(&stored.horizon, "%Y-%m-%d").unwrap_or(horizon);
    let base = request.base.map(|base| &base.master);
    let link = |url: &Option<String>| -> Option<String> {
        url.as_deref()
            .map(str::trim)
            .filter(|url| !url.is_empty())
            .map(str::to_string)
    };
    if let Some(base) = base
        && server.online_meeting
        && link(&base.meeting_url) != link(&current.master.meeting_url)
    {
        return Err(ProviderError::Unsendable(MEETING_LINK));
    }
    let timing_changed = base.is_none_or(|base| !same_timing(base, &current.master));
    let has_exceptions = !server.cancelled.is_empty() || !server.overrides.is_empty();
    if timing_changed && has_exceptions {
        return Err(ProviderError::Unsendable(TIMES_FIXED));
    }
    let mut occurrences = Vec::new();
    let (cancelled, overrides) = if timing_changed {
        // Graph rebuilds the occurrences after a change of times: the operations on them go
        // with the next pass, named by the ids the read-back lists.
        (server.cancelled.clone(), server.overrides.clone())
    } else {
        let by_start: HashMap<String, &Occurrence> = stored
            .occurrences
            .iter()
            .filter_map(|occurrence| {
                occurrence_key(&occurrence.start, master.all_day, &master.timezone)
                    .map(|key| (key, occurrence))
            })
            .collect();
        let located = |start: &str| -> Result<&Occurrence, ProviderError> {
            if beyond(start, horizon) {
                return Err(ProviderError::Unsendable(BEYOND_HORIZON));
            }
            by_start.get(start).copied().ok_or_else(|| {
                ProviderError::Incomplete("the occurrence is not among those Outlook listed".into())
            })
        };
        let mut cancelled = BTreeSet::new();
        for key in &current.cancelled {
            let Some(start) = start_of_key(&current.master, key) else {
                continue;
            };
            if !server.cancelled.contains(&start) {
                let occurrence = located(&start)?;
                occurrences.push(OccurrenceOp::Delete {
                    id: occurrence.id.clone(),
                    etag: occurrence.etag.clone(),
                    start: start.clone(),
                });
            }
            cancelled.insert(start);
        }
        let mut overrides = BTreeMap::new();
        for (key, state) in &current.overrides {
            let Some(start) = start_of_key(&current.master, key) else {
                continue;
            };
            let mut state = canonical(state)?;
            state.rule = None;
            if server.overrides.get(&start) != Some(&state) && !cancelled.contains(&start) {
                let occurrence = located(&start)?;
                let before = server.overrides.get(&start).cloned().or_else(|| {
                    server
                        .master
                        .as_ref()
                        .and_then(|master| default_occurrence(master, &start))
                });
                let body = body_of(before.as_ref(), &state, true)?;
                if !body.is_empty() {
                    occurrences.push(OccurrenceOp::Patch {
                        id: occurrence.id.clone(),
                        etag: occurrence.etag.clone(),
                        start: start.clone(),
                        body: Value::Object(body),
                    });
                }
            }
            overrides.insert(start, state);
        }
        (cancelled, overrides)
    };
    let patch = body_of(base, &master, false)?;
    let intended = Model {
        uid: server.uid.clone(),
        title: master.title.clone(),
        master: Some(master),
        cancelled,
        overrides,
        scheduling: server.scheduling,
        online_meeting: server.online_meeting,
        problem: None,
    };
    // Sent as a new event only when the server lost the old one (the engine creates it again
    // from what it last read): the series first, then its skipped and edited occurrences
    // ([`operations_after_create`]). An invitation or an online meeting isn't made again.
    let create = if intended.scheduling.is_none() && !intended.online_meeting {
        Some(create_body(
            request.uid,
            intended.master.as_ref().unwrap_or(&current.master),
        )?)
    } else {
        None
    };
    envelope(Envelope {
        v: 1,
        intended,
        create,
        etag: text(&stored.master, "@odata.etag").map(str::to_string),
        master_patch: (!patch.is_empty()).then_some(Value::Object(patch)),
        occurrences,
        horizon: Some(stored.horizon.clone()),
    })
}

/// What gives a series that was created again its skipped and edited occurrences, as
/// operations on the occurrences Outlook lists for it now (`created`, read right after the
/// `POST`).
pub fn operations_after_create(
    intended: &Model,
    created: &Payload,
) -> Result<Vec<OccurrenceOp>, ProviderError> {
    let Some(master) = &intended.master else {
        return Ok(Vec::new());
    };
    let by_start: HashMap<String, &Occurrence> = created
        .occurrences
        .iter()
        .filter_map(|occurrence| {
            occurrence_key(&occurrence.start, master.all_day, &master.timezone)
                .map(|key| (key, occurrence))
        })
        .collect();
    let find = |start: &str| {
        by_start.get(start).copied().ok_or_else(|| {
            ProviderError::Incomplete("the occurrence is not among those Outlook listed".into())
        })
    };
    let mut operations = Vec::new();
    for start in &intended.cancelled {
        let occurrence = find(start)?;
        operations.push(OccurrenceOp::Delete {
            id: occurrence.id.clone(),
            etag: occurrence.etag.clone(),
            start: start.clone(),
        });
    }
    for (start, state) in &intended.overrides {
        if intended.cancelled.contains(start) {
            continue;
        }
        let occurrence = find(start)?;
        let body = body_of(default_occurrence(master, start).as_ref(), state, true)?;
        if !body.is_empty() {
            operations.push(OccurrenceOp::Patch {
                id: occurrence.id.clone(),
                etag: occurrence.etag.clone(),
                start: start.clone(),
                body: Value::Object(body),
            });
        }
    }
    Ok(operations)
}

/// The body of a new event: every field, Mosaic's properties and a stable `transactionId`.
fn create_body(uid: &str, master: &EventState) -> Result<Value, ProviderError> {
    let mut body = body_of(None, master, false)?;
    let mut properties = vec![
        property(UID_PROPERTY, uid),
        property(ZONE_PROPERTY, &master.timezone),
    ];
    if let Some(url) = &master.meeting_url {
        properties.push(property(MEETING_PROPERTY, url));
    }
    body.insert(
        "singleValueExtendedProperties".into(),
        Value::Array(properties),
    );
    body.insert("transactionId".into(), json!(transaction_id(uid)));
    Ok(Value::Object(body))
}

fn envelope(envelope: Envelope) -> Result<String, ProviderError> {
    serde_json::to_string(&envelope)
        .map_err(|_| ProviderError::Incomplete("the change couldn't be written".into()))
}

/// The occurrence's state as the series gives it, for an occurrence that has no edit yet: the
/// master's fields at the occurrence's own times.
pub fn default_occurrence(master: &EventState, start: &str) -> Option<EventState> {
    let mut state = master.clone();
    state.rule = None;
    if master.all_day {
        let from = NaiveDate::parse_from_str(&master.start, "%Y-%m-%d").ok()?;
        let to = NaiveDate::parse_from_str(&master.end, "%Y-%m-%d").ok()?;
        let at = NaiveDate::parse_from_str(start, "%Y-%m-%d").ok()?;
        state.start = at.to_string();
        state.end = (at + (to - from)).to_string();
    } else {
        let from = DateTime::parse_from_rfc3339(&master.start).ok()?;
        let to = DateTime::parse_from_rfc3339(&master.end).ok()?;
        let at = DateTime::parse_from_rfc3339(start).ok()?;
        state.start = millis(at.with_timezone(&Utc));
        state.end = millis((at + (to - from)).with_timezone(&Utc));
    }
    Some(state)
}

/// Utc midnight of a date, for tests and the fake.
pub fn midnight(date: NaiveDate) -> DateTime<Utc> {
    Utc.from_utc_datetime(&date.and_time(NaiveTime::MIN))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn series(rule: Option<&str>) -> EventState {
        EventState {
            title: "Review".into(),
            start: "2026-05-04T07:00:00.000Z".into(),
            end: "2026-05-04T08:00:00.000Z".into(),
            timezone: "Europe/Zurich".into(),
            rule: rule.map(str::to_string),
            ..EventState::default()
        }
    }

    #[test]
    fn a_rule_graph_cant_hold_is_refused_and_never_sent_as_no_rule() {
        let base = series(Some("FREQ=WEEKLY;BYDAY=MO"));
        // A rule with no Graph pattern would have gone out as `"recurrence": null`, turning the
        // series into a single event.
        let current = series(Some("FREQ=HOURLY"));
        assert_eq!(
            body_of(Some(&base), &current, false),
            Err(ProviderError::Unsendable(CANT_REPEAT))
        );
        assert_eq!(
            create_body("mosaic-e1@local", &current),
            Err(ProviderError::Unsendable(CANT_REPEAT))
        );
        // A series that becomes a single event says so with `null`.
        let body = body_of(Some(&base), &series(None), false).unwrap();
        assert_eq!(body.get("recurrence"), Some(&Value::Null));
    }
}
