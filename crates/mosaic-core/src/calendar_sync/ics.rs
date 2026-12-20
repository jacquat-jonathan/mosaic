//! iCalendar items for calendar sync (CalDAV resources).
//!
//! Reading uses the planner's importer, so a synced event is understood exactly like an imported
//! one. Writing never regenerates an item from Mosaic's model: the stored text is kept line for
//! line, and only the properties of the fields that changed in Mosaic are rewritten. Attendees,
//! organizer, alarms, `X-` properties, time zone definitions and components Mosaic doesn't know
//! come back out as they went in (a rewritten line may be folded differently).

use super::model::{
    DecodeContext, EventState, ReadOnlyReason, RemoteContent, RemoteOverride, RemoteSeries,
    SeriesState,
};
use super::provider::EncodeRequest;
use crate::planner::{
    PlannerEvent, SyncVevent, sync_escaped, sync_exported_rule, sync_folded, sync_local_datetime,
    sync_override_occurrence, sync_vevents,
};
use chrono::{DateTime, Datelike, NaiveDate, Utc};
use chrono_tz::Tz;
use std::collections::{BTreeMap, HashMap, HashSet};

/// How deep components may be nested in an item. Real items go three deep (an alarm in an event
/// in a calendar); the tree is walked and freed recursively, so its depth has to be bounded.
const MAX_DEPTH: usize = 16;
/// How many `VEVENT`s one item may hold and still be read. A series with an edited occurrence
/// every day for ten years stays below it; an item above it is unreadable, not a reason to spend
/// minutes on it at every pass.
pub(super) const MAX_EVENTS_PER_ITEM: usize = 5000;

/// One content line. `raw` is how it was written (folds included) while it is untouched.
#[derive(Debug, Clone)]
struct Line {
    raw: Option<String>,
    text: String,
}

impl Line {
    fn new(text: String) -> Self {
        Self { raw: None, text }
    }
}

#[derive(Debug, Clone)]
enum Node {
    Property(Line),
    Component(Component),
}

#[derive(Debug, Clone)]
struct Component {
    /// Upper case.
    name: String,
    begin: Line,
    end: Line,
    nodes: Vec<Node>,
}

/// A content line taken apart: `NAME;PARAM=value:VALUE`.
struct Parsed<'a> {
    name: &'a str,
    parameters: Vec<(&'a str, &'a str)>,
    value: &'a str,
}

fn parsed(text: &str) -> Option<Parsed<'_>> {
    let mut quoted = false;
    let colon = text.char_indices().find_map(|(index, ch)| {
        if ch == '"' {
            quoted = !quoted;
        }
        (ch == ':' && !quoted).then_some(index)
    })?;
    let head = &text[..colon];
    let mut parts = Vec::new();
    let (mut quoted, mut start) = (false, 0);
    for (index, ch) in head.char_indices() {
        if ch == '"' {
            quoted = !quoted;
        }
        if ch == ';' && !quoted {
            parts.push(&head[start..index]);
            start = index + 1;
        }
    }
    parts.push(&head[start..]);
    Some(Parsed {
        name: parts[0].trim(),
        parameters: parts[1..]
            .iter()
            .filter_map(|part| part.split_once('='))
            .collect(),
        value: &text[colon + 1..],
    })
}

fn is_named(line: &Line, name: &str) -> bool {
    parsed(&line.text).is_some_and(|parsed| parsed.name.eq_ignore_ascii_case(name))
}

/// The logical lines of `content`: a physical line that starts with a space or tab continues the
/// one before it. Empty lines are dropped.
fn logical_lines(content: &str) -> Vec<Line> {
    let content = content.strip_prefix('\u{feff}').unwrap_or(content);
    let mut lines: Vec<Line> = Vec::new();
    for physical in content
        .split('\n')
        .flat_map(|line| line.strip_suffix('\r').unwrap_or(line).split('\r'))
    {
        if physical.is_empty() {
            continue;
        }
        match lines.last_mut() {
            Some(last) if physical.starts_with([' ', '\t']) => {
                let raw = last.raw.get_or_insert_with(String::new);
                raw.push_str("\r\n");
                raw.push_str(physical);
                last.text.push_str(&physical[1..]);
            }
            _ => lines.push(Line {
                raw: Some(physical.to_string()),
                text: physical.to_string(),
            }),
        }
    }
    lines
}

impl Component {
    fn properties<'a>(&'a self, name: &'a str) -> impl Iterator<Item = &'a Line> + 'a {
        self.nodes.iter().filter_map(move |node| match node {
            Node::Property(line) if is_named(line, name) => Some(line),
            _ => None,
        })
    }

    fn has(&self, name: &str) -> bool {
        self.properties(name).next().is_some()
    }

    fn value(&self, name: &str) -> Option<String> {
        self.properties(name)
            .next()
            .and_then(|line| parsed(&line.text).map(|parsed| parsed.value.trim().to_string()))
    }

    fn remove(&mut self, name: &str) -> bool {
        let before = self.nodes.len();
        self.nodes
            .retain(|node| !matches!(node, Node::Property(line) if is_named(line, name)));
        self.nodes.len() != before
    }

    /// Appends a property after the component's last one, before any component inside it
    /// (alarms stay at the end).
    fn add(&mut self, text: String) {
        let at = self
            .nodes
            .iter()
            .position(|node| matches!(node, Node::Component(_)))
            .unwrap_or(self.nodes.len());
        self.nodes.insert(at, Node::Property(Line::new(text)));
    }

    /// Writes a property that occurs once: in place of the existing one, else appended.
    fn set(&mut self, name: &str, text: String) {
        let mut text = Some(text);
        self.nodes.retain_mut(|node| match node {
            Node::Property(line) if is_named(line, name) => match text.take() {
                Some(text) => {
                    *line = Line::new(text);
                    true
                }
                None => false,
            },
            _ => true,
        });
        if let Some(text) = text {
            self.add(text);
        }
    }

    /// Gives a property that occurs once a new value, keeping the parameters it has
    /// (`SUMMARY;LANGUAGE=de:`), except those that describe the old value itself.
    fn set_value(&mut self, name: &str, value: &str) {
        let head = self.properties(name).next().and_then(|line| {
            let field = parsed(&line.text)?;
            let mut head = field.name.to_string();
            for (key, parameter) in &field.parameters {
                let stale = ["ALTREP", "ENCODING", "CHARSET", "VALUE", "FMTTYPE"]
                    .iter()
                    .any(|gone| key.trim().eq_ignore_ascii_case(gone));
                if !stale {
                    head.push_str(&format!(";{key}={parameter}"));
                }
            }
            Some(head)
        });
        let head = head.unwrap_or_else(|| name.to_string());
        self.set(name, format!("{head}:{value}"));
    }

    fn write(&self, output: &mut Vec<String>) {
        let emit = |line: &Line, output: &mut Vec<String>| {
            output.push(match &line.raw {
                Some(raw) => raw.clone(),
                None => sync_folded(&line.text),
            });
        };
        emit(&self.begin, output);
        for node in &self.nodes {
            match node {
                Node::Property(line) => emit(line, output),
                Node::Component(component) => component.write(output),
            }
        }
        emit(&self.end, output);
    }
}

/// An iCalendar document: its components in order, normally one `VCALENDAR`.
#[derive(Debug, Clone)]
struct Document {
    components: Vec<Component>,
}

impl Document {
    fn parse(content: &str) -> Result<Self, String> {
        let mut stack: Vec<Component> = Vec::new();
        let mut components = Vec::new();
        for line in logical_lines(content) {
            let Some(field) = parsed(&line.text) else {
                return Err("a line is not a property".into());
            };
            if field.name.eq_ignore_ascii_case("BEGIN") {
                if stack.len() >= MAX_DEPTH {
                    return Err("components are nested too deeply".into());
                }
                let name = field.value.trim().to_ascii_uppercase();
                stack.push(Component {
                    name,
                    begin: line.clone(),
                    end: line,
                    nodes: Vec::new(),
                });
            } else if field.name.eq_ignore_ascii_case("END") {
                let name = field.value.trim().to_ascii_uppercase();
                let Some(mut component) = stack.pop() else {
                    return Err("a component ends that never began".into());
                };
                if component.name != name {
                    return Err("components are not properly nested".into());
                }
                component.end = line;
                match stack.last_mut() {
                    Some(parent) => parent.nodes.push(Node::Component(component)),
                    None => components.push(component),
                }
            } else {
                match stack.last_mut() {
                    Some(component) => component.nodes.push(Node::Property(line)),
                    None => return Err("a property is outside every component".into()),
                }
            }
        }
        if !stack.is_empty() {
            return Err("a component is not ended".into());
        }
        Ok(Self { components })
    }

    fn serialize(&self) -> String {
        let mut output = Vec::new();
        for component in &self.components {
            component.write(&mut output);
        }
        format!("{}\r\n", output.join("\r\n"))
    }

    fn calendar_mut(&mut self) -> Result<&mut Component, String> {
        self.components
            .iter_mut()
            .find(|component| component.name == "VCALENDAR")
            .ok_or_else(|| "there is no VCALENDAR".to_string())
    }

    fn events(&self) -> impl Iterator<Item = &Component> {
        self.components
            .iter()
            .filter(|component| component.name == "VCALENDAR")
            .flat_map(|calendar| calendar.nodes.iter())
            .filter_map(|node| match node {
                Node::Component(component) if component.name == "VEVENT" => Some(component),
                _ => None,
            })
    }

    /// What the events of each UID say about scheduling and about features Mosaic can't edit,
    /// from one walk over the document.
    fn facts(&self, context: &DecodeContext) -> HashMap<String, Facts> {
        #[derive(Default)]
        struct Seen {
            facts: Facts,
            organizer: Option<String>,
            attendees: bool,
            masters: usize,
            recurrence_ids: HashSet<Option<String>>,
        }
        let mut all = HashMap::<String, Seen>::new();
        for event in self.events() {
            let Some(uid) = event.value("UID") else {
                continue;
            };
            let seen = all.entry(uid).or_default();
            let facts = &mut seen.facts;
            seen.attendees |= event.has("ATTENDEE");
            if let Some(value) = event.value("ORGANIZER") {
                seen.organizer = Some(address(&value));
            }
            match event.properties("RECURRENCE-ID").next() {
                None => {
                    seen.masters += 1;
                    let rules = event.properties("RRULE").count();
                    facts.has_rule |= rules > 0;
                    facts.repeats_in_utc = rules > 0
                        && event
                            .value("DTSTART")
                            .is_some_and(|start| start.len() > 8 && start.ends_with('Z'));
                    if event.has("RDATE") {
                        facts.unsupported = Some(ReadOnlyReason::UnsupportedRecurrenceDates);
                    } else if event.has("EXRULE") {
                        facts.unsupported = Some(ReadOnlyReason::UnsupportedExclusionRule);
                    } else if rules > 1 {
                        facts.unsupported = Some(ReadOnlyReason::UnsupportedRecurrence);
                    }
                }
                Some(line) => {
                    let field = parsed(&line.text);
                    if field.as_ref().is_some_and(|field| {
                        field.parameters.iter().any(|(key, value)| {
                            key.eq_ignore_ascii_case("RANGE")
                                && value.eq_ignore_ascii_case("THISANDFUTURE")
                        })
                    }) {
                        facts.unsupported = facts
                            .unsupported
                            .or(Some(ReadOnlyReason::ThisAndFutureOverride));
                    }
                    let value = field.map(|field| field.value.trim().to_string());
                    facts.duplicates |= !seen.recurrence_ids.insert(value);
                }
            }
        }
        all.into_iter()
            .map(|(uid, seen)| {
                let mut facts = seen.facts;
                facts.found = seen.masters > 0 || !seen.recurrence_ids.is_empty();
                facts.duplicates |= seen.masters > 1;
                facts.scheduling = match seen.organizer {
                    Some(organizer) if !context.own_addresses.contains(&organizer) => {
                        Some(ReadOnlyReason::OrganizerIsSomeoneElse)
                    }
                    Some(_) if seen.attendees => Some(ReadOnlyReason::OrganizedWithAttendees),
                    None if seen.attendees => Some(ReadOnlyReason::HasAttendees),
                    _ => None,
                };
                (uid, facts)
            })
            .collect()
    }
}

#[derive(Debug, Default)]
struct Facts {
    /// The document has an event with this UID.
    found: bool,
    /// The same event (or the same occurrence) is in the document more than once.
    duplicates: bool,
    has_rule: bool,
    /// The series' start is written in UTC, so it repeats on UTC's clock, not a local one.
    repeats_in_utc: bool,
    scheduling: Option<ReadOnlyReason>,
    unsupported: Option<ReadOnlyReason>,
}

/// A calendar user address as compared: lower case, without `mailto:`.
pub(super) fn address(value: &str) -> String {
    let value = value.trim();
    let value = if value
        .get(..7)
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case("mailto:"))
    {
        &value[7..]
    } else {
        value
    };
    value.trim().to_ascii_lowercase()
}

fn nothing_to_show(key: String, uid: &str, title: &str, reason: ReadOnlyReason) -> RemoteSeries {
    RemoteSeries {
        key,
        uid: uid.to_string(),
        title: title.to_string(),
        content: None,
        read_only: Some(reason),
    }
}

fn standalone(event: &SyncVevent, reason: ReadOnlyReason) -> RemoteSeries {
    let mut master = event.event.clone();
    master.recurrence_rule = None;
    RemoteSeries {
        key: format!("{}\u{0}{}", event.uid, event.recurrence_id),
        uid: event.uid.clone(),
        title: master.title.clone(),
        content: Some(RemoteContent {
            master,
            excluded: Vec::new(),
            overrides: Vec::new(),
        }),
        read_only: Some(reason),
    }
}

/// The events of `payload` by UID, read with UTC as the zone of everything that names none: the
/// calendar's own default zone (`X-WR-TIMEZONE`) is left out for this reading.
fn read_in_utc(payload: &str) -> HashMap<String, Vec<SyncVevent>> {
    let without_default: String = payload
        .split_inclusive('\n')
        .filter(|line| {
            !line
                .get(..13)
                .is_some_and(|name| name.eq_ignore_ascii_case("X-WR-TIMEZONE"))
        })
        .collect();
    let mut by_uid = HashMap::<String, Vec<SyncVevent>>::new();
    if let Ok((events, _)) = sync_vevents(&without_default, "UTC") {
        for event in events {
            by_uid.entry(event.uid.clone()).or_default().push(event);
        }
    }
    by_uid
}

/// Whether `payload` has an event whose UID is exactly `uid`.
pub(super) fn has_uid(payload: &str, uid: &str) -> bool {
    logical_lines(payload).iter().any(|line| {
        parsed(&line.text).is_some_and(|field| {
            field.name.eq_ignore_ascii_case("UID") && field.value.trim() == uid
        })
    })
}

/// Reads an iCalendar item: see [`super::SyncProvider::decode`].
pub fn decode(payload: &str, context: &DecodeContext) -> Vec<RemoteSeries> {
    let unreadable = || {
        vec![nothing_to_show(
            String::new(),
            "",
            "",
            ReadOnlyReason::Unreadable,
        )]
    };
    let Ok((events, warnings)) = sync_vevents(payload, &context.default_timezone) else {
        return unreadable();
    };
    if events.len() > MAX_EVENTS_PER_ITEM {
        return unreadable();
    }
    let document = Document::parse(payload).ok();
    let mut all_facts = document
        .as_ref()
        .map(|document| document.facts(context))
        .unwrap_or_default();
    // The item read once more as if its zone were UTC, the first time a series needs it.
    let mut in_utc: Option<HashMap<String, Vec<SyncVevent>>> = None;
    let unknown_zone = warnings
        .iter()
        .any(|warning| warning.contains("unknown timezone"));
    let mut order = Vec::new();
    let mut groups = HashMap::<String, Vec<SyncVevent>>::new();
    for event in events {
        if !groups.contains_key(&event.uid) {
            order.push(event.uid.clone());
        }
        groups.entry(event.uid.clone()).or_default().push(event);
    }
    let mut result = Vec::new();
    for uid in order {
        let mut group = groups.remove(&uid).unwrap_or_default();
        let facts = all_facts.remove(&uid).unwrap_or_default();
        if facts.repeats_in_utc
            && group
                .iter()
                .any(|event| event.recurrence_id.is_empty() && event.event.timezone != "UTC")
        {
            // Read in the account's zone (or the one the calendar names for itself), a series
            // written in UTC would follow that zone's clock changes, an hour off for half the
            // year.
            let read = in_utc.get_or_insert_with(|| read_in_utc(payload));
            if let Some(events) = read.remove(&uid) {
                group = events;
            }
        }
        let mut reason = facts.scheduling.or(facts.unsupported);
        if document.is_some() && (!facts.found || facts.duplicates) {
            reason = reason.or(Some(ReadOnlyReason::Malformed));
        }
        let is_added = |event: &SyncVevent| event.recurrence_id.starts_with("RDATE:");
        let master = group.iter().find(|event| event.recurrence_id.is_empty());
        let children = group
            .iter()
            .filter(|event| !event.recurrence_id.is_empty() && !is_added(event));
        let detached = reason.unwrap_or(ReadOnlyReason::DetachedOccurrence);
        match master {
            Some(master) if master.cancelled => result.push(nothing_to_show(
                uid.clone(),
                &uid,
                &master.event.title,
                ReadOnlyReason::Cancelled,
            )),
            Some(master) => {
                let recurring = master.event.recurrence_rule.is_some();
                if facts.has_rule && !recurring {
                    reason = reason.or(Some(ReadOnlyReason::UnsupportedRecurrence));
                }
                let mut overrides = Vec::new();
                for child in children {
                    match (&child.recurrence_key, recurring) {
                        (Some(key), true) => overrides.push(RemoteOverride {
                            recurrence_key: key.clone(),
                            cancelled: child.cancelled,
                            event: child.event.clone(),
                        }),
                        _ if child.cancelled => {}
                        _ => result.push(standalone(child, detached)),
                    }
                }
                result.push(RemoteSeries {
                    key: uid.clone(),
                    uid: uid.clone(),
                    title: master.event.title.clone(),
                    content: Some(RemoteContent {
                        master: master.event.clone(),
                        excluded: master.excluded_occurrences.clone(),
                        overrides,
                    }),
                    read_only: reason,
                });
            }
            None => {
                for child in children.filter(|child| !child.cancelled) {
                    result.push(standalone(child, detached));
                }
            }
        }
        for added in group
            .iter()
            .filter(|event| is_added(event) && !event.cancelled)
        {
            result.push(standalone(
                added,
                reason.unwrap_or(ReadOnlyReason::UnsupportedRecurrenceDates),
            ));
        }
    }
    if result.is_empty() {
        return unreadable();
    }
    let several = result.len() > 1;
    for series in &mut result {
        if series.read_only.is_some() {
            continue;
        }
        series.read_only = if several {
            Some(ReadOnlyReason::MultipleEventsInResource)
        } else if unknown_zone {
            Some(ReadOnlyReason::UnknownTimezone)
        } else if document.is_none() {
            Some(ReadOnlyReason::Malformed)
        } else {
            None
        };
    }
    result
}

/// How a time is written: as a date, in UTC, floating, or in a named zone (the `TZID` parameter
/// as the item spells it).
#[derive(Debug, Clone, PartialEq, Eq)]
enum TimeForm {
    Date,
    Utc,
    Floating,
    Zoned(String),
}

fn zone(state: &EventState) -> Result<Tz, String> {
    state
        .timezone
        .parse()
        .map_err(|_| format!("unknown time zone {:?}", state.timezone))
}

fn instant(value: &str) -> Result<DateTime<Utc>, String> {
    DateTime::parse_from_rfc3339(value)
        .map(|instant| instant.with_timezone(&Utc))
        .map_err(|_| "an event time can't be read".to_string())
}

/// The form `state`'s times are written in. The item's own form is kept while the event stays in
/// its zone (`keep`), so a UTC or floating time, or a zone the item defines itself, stays so.
fn time_form(original: Option<&Line>, keep: bool, state: &EventState) -> TimeForm {
    if state.all_day {
        return TimeForm::Date;
    }
    if let (true, Some(field)) = (keep, original.and_then(|line| parsed(&line.text))) {
        let is_date = field.value.trim().len() == 8
            || field.parameters.iter().any(|(key, value)| {
                key.eq_ignore_ascii_case("VALUE") && value.eq_ignore_ascii_case("DATE")
            });
        if !is_date {
            if field.value.trim().ends_with('Z') {
                return TimeForm::Utc;
            }
            return match field
                .parameters
                .iter()
                .find(|(key, _)| key.eq_ignore_ascii_case("TZID"))
            {
                Some((_, zone)) => TimeForm::Zoned(zone.to_string()),
                None => TimeForm::Floating,
            };
        }
    }
    if state.timezone == "UTC" {
        TimeForm::Utc
    } else {
        TimeForm::Zoned(state.timezone.clone())
    }
}

fn local_line(
    name: &str,
    form: &TimeForm,
    local: chrono::NaiveDateTime,
    zone: Tz,
) -> Option<String> {
    let text = local.format("%Y%m%dT%H%M%S");
    Some(match form {
        TimeForm::Date => format!("{name};VALUE=DATE:{}", local.format("%Y%m%d")),
        TimeForm::Floating => format!("{name}:{text}"),
        TimeForm::Zoned(id) => format!("{name};TZID={id}:{text}"),
        // A local time a clock change skips is the instant the planner shows it at.
        TimeForm::Utc => format!(
            "{name}:{}",
            sync_local_datetime(zone, local)
                .ok()?
                .with_timezone(&Utc)
                .format("%Y%m%dT%H%M%SZ")
        ),
    })
}

/// `NAME:value` for a start or end as the planner stores it.
fn time_line(
    name: &str,
    form: &TimeForm,
    state: &EventState,
    value: &str,
) -> Result<String, String> {
    if state.all_day {
        let date = NaiveDate::parse_from_str(value, "%Y-%m-%d")
            .map_err(|_| "an all-day date can't be read".to_string())?;
        return Ok(format!("{name};VALUE=DATE:{}", date.format("%Y%m%d")));
    }
    let at = instant(value)?;
    if *form == TimeForm::Utc {
        return Ok(format!("{name}:{}", at.format("%Y%m%dT%H%M%SZ")));
    }
    let zone = zone(state)?;
    local_line(name, form, at.with_timezone(&zone).naive_local(), zone)
        .ok_or_else(|| "an event time can't be written".to_string())
}

/// `EXDATE` or `RECURRENCE-ID` for the occurrence `key` of the series `master`, in the form its
/// start is written in. An occurrence that can't be named is an error: leaving it out would send
/// a series that has the occurrence Mosaic cancelled or edited.
fn occurrence_line(
    name: &str,
    master: &EventState,
    form: &TimeForm,
    key: &str,
) -> Result<String, String> {
    let unnamed = || "an occurrence of the series can't be written".to_string();
    let zone = zone(master)?;
    if let Ok(date) = NaiveDate::parse_from_str(key, "%Y-%m-%d") {
        if master.all_day {
            return Ok(format!("{name};VALUE=DATE:{}", date.format("%Y%m%d")));
        }
        let start = instant(&master.start)?.with_timezone(&zone);
        return local_line(name, form, date.and_time(start.time()), zone).ok_or_else(unnamed);
    }
    let at = instant(key).map_err(|_| unnamed())?;
    if master.all_day {
        return Ok(format!(
            "{name};VALUE=DATE:{}",
            at.with_timezone(&zone).format("%Y%m%d")
        ));
    }
    if *form == TimeForm::Utc {
        return Ok(format!("{name}:{}", at.format("%Y%m%dT%H%M%SZ")));
    }
    local_line(name, form, at.with_timezone(&zone).naive_local(), zone).ok_or_else(unnamed)
}

pub(super) fn planner_event(state: &EventState) -> PlannerEvent {
    PlannerEvent {
        id: String::new(),
        series_id: None,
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
        revision: 0,
        created_at: String::new(),
        updated_at: String::new(),
        archived_at: None,
        trashed_at: None,
    }
}

/// What rewriting one event changed.
#[derive(Debug, Default, Clone, Copy)]
struct Touched {
    any: bool,
    /// A change other calendars treat as a new revision (RFC 5546): times or recurrence.
    significant: bool,
    /// Start, end, all-day or zone changed.
    timing: bool,
}

/// Rewrites the properties of `event` for the fields that differ between `base` and `current`
/// (every field when there is no base). Returns what changed and the form its times have.
fn write_event(
    event: &mut Component,
    base: Option<&EventState>,
    current: &EventState,
    series: bool,
) -> Result<(Touched, TimeForm), String> {
    let mut touched = Touched::default();
    let differs = |same: bool| base.is_none() || !same;
    if differs(base.is_some_and(|base| base.title == current.title)) {
        event.set_value("SUMMARY", &sync_escaped(&current.title));
        touched.any = true;
    }
    if differs(base.is_some_and(|base| base.description == current.description)) {
        if current.description.is_empty() {
            event.remove("DESCRIPTION");
        } else {
            event.set_value("DESCRIPTION", &sync_escaped(&current.description));
        }
        // Outlook's HTML copy of the description would keep showing the old text.
        event.remove("X-ALT-DESC");
        touched.any = true;
    }
    if differs(base.is_some_and(|base| base.location == current.location)) {
        if current.location.is_empty() {
            event.remove("LOCATION");
        } else {
            event.set_value("LOCATION", &sync_escaped(&current.location));
        }
        // Apple's structured copy of the place would keep pointing at the old one.
        event.remove("X-APPLE-STRUCTURED-LOCATION");
        touched.any = true;
    }
    if differs(base.is_some_and(|base| base.meeting_url == current.meeting_url)) {
        match &current.meeting_url {
            Some(url) => event.set_value("URL", url),
            None => {
                event.remove("URL");
                event.remove("CONFERENCE");
            }
        }
        touched.any = true;
    }
    let rule_changed = series && differs(base.is_some_and(|base| base.rule == current.rule));
    let start_is_utc = event
        .value("DTSTART")
        .is_some_and(|value| value.ends_with('Z'));
    // A series anchored in UTC repeats at a fixed UTC time; one Mosaic repeats on a zone's clock
    // has to say so, or it would drift an hour at each clock change.
    let needs_zone = series
        && current.rule.is_some()
        && !current.all_day
        && current.timezone != "UTC"
        && start_is_utc
        && rule_changed;
    let same_zone = base
        .is_some_and(|base| base.timezone == current.timezone && base.all_day == current.all_day);
    let form = time_form(
        event.properties("DTSTART").next(),
        same_zone && !needs_zone,
        current,
    );
    touched.timing = needs_zone
        || differs(base.is_some_and(|base| {
            base.all_day == current.all_day
                && base.start == current.start
                && base.end == current.end
                && base.timezone == current.timezone
        }));
    if touched.timing {
        event.set(
            "DTSTART",
            time_line("DTSTART", &form, current, &current.start)?,
        );
        event.set("DTEND", time_line("DTEND", &form, current, &current.end)?);
        event.remove("DURATION");
        touched.any = true;
        touched.significant = true;
    }
    if rule_changed {
        match &current.rule {
            Some(rule) => {
                let rule = sync_exported_rule(&planner_event(current), rule)
                    .map_err(|error| error.to_string())?;
                event.set("RRULE", format!("RRULE:{rule}"));
            }
            None => {
                event.remove("RRULE");
            }
        }
        touched.any = true;
        touched.significant = true;
    }
    Ok((touched, form))
}

/// Marks `event` as revised now.
fn stamp(event: &mut Component, now: &str, significant: bool) {
    if significant {
        let sequence = event
            .value("SEQUENCE")
            .and_then(|value| value.parse::<u64>().ok())
            .unwrap_or(0);
        event.set(
            "SEQUENCE",
            format!("SEQUENCE:{}", sequence.saturating_add(1)),
        );
    }
    event.set("LAST-MODIFIED", format!("LAST-MODIFIED:{now}"));
    event.set("DTSTAMP", format!("DTSTAMP:{now}"));
}

fn is_event_of(node: &Node, uid: &str) -> bool {
    matches!(node, Node::Component(component)
        if component.name == "VEVENT" && component.value("UID").as_deref() == Some(uid))
}

/// The `TZID`s on the lines of `calendar`'s events: those Mosaic wrote (`written`), or those it
/// found.
fn zones_named(calendar: &Component, written: bool) -> Vec<String> {
    let mut zones = Vec::new();
    for node in &calendar.nodes {
        let Node::Component(event) = node else {
            continue;
        };
        if event.name != "VEVENT" {
            continue;
        }
        for node in &event.nodes {
            let Node::Property(line) = node else {
                continue;
            };
            if line.raw.is_none() != written {
                continue;
            }
            let Some(field) = parsed(&line.text) else {
                continue;
            };
            for (key, value) in field.parameters {
                let value = value.trim_matches('"').to_string();
                if key.eq_ignore_ascii_case("TZID") && !zones.contains(&value) {
                    zones.push(value);
                }
            }
        }
    }
    zones
}

/// The years `state` itself names: its start, its end, and where its repeat rule ends (its
/// `UNTIL`, or the latest year its `COUNT` can reach).
fn years_named(state: &EventState) -> Vec<i32> {
    let year = |value: &str| {
        instant(value)
            .map(|at| at.year())
            .or_else(|_| NaiveDate::parse_from_str(value, "%Y-%m-%d").map(|date| date.year()))
            .ok()
    };
    let start = year(&state.start);
    let parts: Vec<(String, &str)> = state
        .rule
        .as_deref()
        .unwrap_or_default()
        .split(';')
        .filter_map(|part| part.split_once('='))
        .map(|(name, value)| (name.trim().to_ascii_uppercase(), value.trim()))
        .collect();
    let part = |name: &str| {
        parts
            .iter()
            .find(|(key, _)| key == name)
            .map(|(_, value)| *value)
    };
    let until = part("UNTIL").and_then(|value| value.get(..4)?.parse::<i32>().ok());
    // A series that ends after a number of occurrences: no rule spreads them further apart
    // than one per its largest unit (a `BYMONTH` makes that a year, and so on), so this many
    // of those units after the start is the latest it can end. Estimated, not expanded: the
    // count can be anything.
    let counted = part("COUNT")
        .and_then(|value| value.parse::<i64>().ok())
        .zip(start)
        .map(|(count, start)| {
            let unit_days = if part("FREQ") == Some("YEARLY") || part("BYMONTH").is_some() {
                366
            } else if part("FREQ") == Some("MONTHLY") || part("BYMONTHDAY").is_some() {
                31
            } else if part("FREQ") == Some("WEEKLY") || part("BYDAY").is_some() {
                7
            } else {
                1
            };
            let interval = part("INTERVAL")
                .and_then(|value| value.parse::<i64>().ok())
                .unwrap_or(1)
                .clamp(1, 1000);
            let years = (count.clamp(0, 100_000) * interval * unit_days / 365 + 1).min(200);
            start + i32::try_from(years).unwrap_or(200)
        });
    [start, year(&state.end), until, counted]
        .into_iter()
        .flatten()
        .collect()
}

/// Adds a `VTIMEZONE` for every zone Mosaic wrote a time in that is new to the item and that the
/// item doesn't define, so a server or client that doesn't know the zone by name still places
/// the event at its hour. `known` are the zones the item named before Mosaic changed it: an item
/// that used a zone without defining it stays as its author made it.
///
/// A definition covers the year before the series' earliest time through
/// [`super::vtimezone::YEARS_AHEAD`] years after the latest of today, the series' last time and
/// the end of its rule (by date or by count): a series that began long ago is still happening
/// now, under the zone's rules of now.
fn define_zones(
    calendar: &mut Component,
    series: &SeriesState,
    known: &[String],
    now: DateTime<Utc>,
) -> Result<(), String> {
    let defined: HashSet<String> = calendar
        .nodes
        .iter()
        .filter_map(|node| match node {
            Node::Component(zone) if zone.name == "VTIMEZONE" => zone.value("TZID"),
            _ => None,
        })
        .collect();
    let years: Vec<i32> = std::iter::once(&series.master)
        .chain(series.overrides.values())
        .flat_map(years_named)
        .collect();
    let first = years.iter().min().copied().unwrap_or(now.year()) - 1;
    let last = years.iter().copied().fold(now.year(), i32::max) + super::vtimezone::YEARS_AHEAD;
    let mut definitions = BTreeMap::new();
    for id in zones_named(calendar, true) {
        let Ok(zone) = id.parse::<Tz>() else {
            continue;
        };
        if defined.contains(&id) || known.contains(&id) || zone == Tz::UTC {
            continue;
        }
        let lines = super::vtimezone::definition(&id, zone, first, now.year(), last);
        if lines.is_empty() {
            continue;
        }
        let parsed = Document::parse(&lines.join("\r\n"))?;
        definitions.insert(id, parsed.components);
    }
    // Before the first component, where definitions go.
    let at = calendar
        .nodes
        .iter()
        .position(|node| matches!(node, Node::Component(_)))
        .unwrap_or(calendar.nodes.len());
    calendar.nodes.splice(
        at..at,
        definitions.into_values().flatten().map(Node::Component),
    );
    Ok(())
}

/// Writes an iCalendar item: see [`super::SyncProvider::encode`].
pub fn encode(request: &EncodeRequest<'_>, default_timezone: &str) -> Result<String, String> {
    let now = request.now.format("%Y%m%dT%H%M%SZ").to_string();
    let uid = request.uid;
    let current = request.current;
    let (mut document, base) = match request.base_payload {
        Some(payload) => (Document::parse(payload)?, request.base),
        None => (
            Document::parse(&format!(
                "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Mosaic//Calendar Sync//EN\r\nCALSCALE:GREGORIAN\r\nBEGIN:VEVENT\r\nUID:{uid}\r\nDTSTAMP:{now}\r\nCREATED:{now}\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n"
            ))?,
            None,
        ),
    };
    // The occurrence each edited occurrence in the item stands for, as Mosaic keyed it when the
    // item was read.
    let mut child_keys = HashMap::<String, (Option<String>, bool)>::new();
    if let (Some(payload), Some(base)) = (request.base_payload, base) {
        let series = planner_event(&base.master);
        let (events, _) =
            sync_vevents(payload, default_timezone).map_err(|error| error.to_string())?;
        for event in events.iter().filter(|event| event.uid == uid) {
            if let Some(key) = &event.recurrence_key {
                child_keys.insert(
                    event.recurrence_id.clone(),
                    (
                        sync_override_occurrence(&series, key).map(|(key, _)| key),
                        event.cancelled,
                    ),
                );
            }
        }
    }
    let calendar = document.calendar_mut()?;
    let known_zones = zones_named(calendar, false);
    let is_master = |node: &Node| {
        is_event_of(node, uid)
            && matches!(node, Node::Component(component) if !component.has("RECURRENCE-ID"))
    };
    let master_at = calendar
        .nodes
        .iter()
        .position(is_master)
        .ok_or_else(|| "the item has no event with this identity".to_string())?;
    let Node::Component(master) = &mut calendar.nodes[master_at] else {
        unreachable!("is_master only matches components");
    };
    let (mut touched, form) =
        write_event(master, base.map(|base| &base.master), &current.master, true)?;
    let cancelled_changed = base.is_none_or(|base| base.cancelled != current.cancelled);
    if (cancelled_changed || (touched.timing && !current.cancelled.is_empty()))
        && (master.has("EXDATE") || !current.cancelled.is_empty())
    {
        master.remove("EXDATE");
        for key in &current.cancelled {
            master.add(occurrence_line("EXDATE", &current.master, &form, key)?);
        }
        touched.any = true;
        touched.significant = true;
    }
    let master_timing = touched.timing;
    let template = master.clone();
    // Edited occurrences already in the item: rewritten, kept, or removed.
    let mut written = HashSet::new();
    let mut index = 0;
    while index < calendar.nodes.len() {
        let node = &mut calendar.nodes[index];
        let Node::Component(child) = node else {
            index += 1;
            continue;
        };
        if child.name != "VEVENT"
            || child.value("UID").as_deref() != Some(uid)
            || !child.has("RECURRENCE-ID")
        {
            index += 1;
            continue;
        }
        let recurrence_id = child.value("RECURRENCE-ID").unwrap_or_default();
        let Some((Some(key), cancelled)) = child_keys.get(&recurrence_id).cloned() else {
            // Not an occurrence Mosaic could place: left exactly as it is.
            index += 1;
            continue;
        };
        if let Some(state) = current
            .overrides
            .get(&key)
            .filter(|_| !written.contains(&key))
        {
            let before = base.and_then(|base| base.overrides.get(&key));
            let (mut child_touched, _) = write_event(child, before, state, false)?;
            if master_timing {
                let line = occurrence_line("RECURRENCE-ID", &current.master, &form, &key)?;
                child.set("RECURRENCE-ID", line);
                child_touched.any = true;
                child_touched.significant = true;
            }
            if child_touched.any {
                stamp(child, &now, child_touched.significant);
                touched.any = true;
            }
            written.insert(key);
            index += 1;
        } else if cancelled && current.cancelled.contains(&key) {
            index += 1;
        } else {
            calendar.nodes.remove(index);
            touched.any = true;
            touched.significant = true;
        }
    }
    // Occurrences edited in Mosaic that the item doesn't have yet: a copy of the series' event
    // (its alarms and other properties included) with the occurrence's own details.
    let mut insert_at = calendar
        .nodes
        .iter()
        .rposition(|node| is_event_of(node, uid))
        .map_or(calendar.nodes.len(), |last| last + 1);
    for (key, state) in &current.overrides {
        if written.contains(key) {
            continue;
        }
        let recurrence_id = occurrence_line("RECURRENCE-ID", &current.master, &form, key)?;
        let mut child = template.clone();
        for name in ["RRULE", "EXDATE", "RDATE", "EXRULE", "SEQUENCE", "CREATED"] {
            child.remove(name);
        }
        child.set("RECURRENCE-ID", recurrence_id);
        write_event(&mut child, None, state, false)?;
        stamp(&mut child, &now, false);
        calendar.nodes.insert(insert_at, Node::Component(child));
        insert_at += 1;
        touched.any = true;
        touched.significant = true;
    }
    if touched.any
        && let Node::Component(master) = &mut calendar.nodes[master_at]
    {
        stamp(
            master,
            &now,
            touched.significant && request.base_payload.is_some(),
        );
    }
    define_zones(calendar, current, &known_zones, request.now)?;
    Ok(document.serialize())
}
