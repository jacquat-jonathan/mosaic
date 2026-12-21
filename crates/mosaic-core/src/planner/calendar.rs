use super::service::PlannerService;
use super::{
    CalendarRange, CalendarWorkSession, CreateEvent, CreateWorkSession, DayWorkload, DueMarker,
    EventOccurrence, PlannerEvent, PlannerStore, SkippedEvent, TaskSpan, TaskStatus, UpdateEvent,
    UpdateWorkSession, WorkSession, bump_store_revision, expect_revision, now, record_activity,
    required_title, sql_error,
};
use crate::error::{Error, Result};
use crate::planner::tasks::{hidden_from_planning, task_in};
use chrono::{DateTime, NaiveDate, SecondsFormat, Utc};
use chrono_tz::Tz;
use rusqlite::{OptionalExtension, Row, Transaction, params};
use std::collections::{BTreeMap, HashMap};

fn row_to_session(row: &Row<'_>) -> rusqlite::Result<WorkSession> {
    Ok(WorkSession {
        id: row.get(0)?,
        task_id: row.get(1)?,
        all_day: row.get(2)?,
        start_value: row.get(3)?,
        end_value: row.get(4)?,
        timezone: row.get(5)?,
        state: row.get(6)?,
        revision: row.get(7)?,
        created_at: row.get(8)?,
        updated_at: row.get(9)?,
    })
}

fn session_in(tx: &Transaction<'_>, id: &str) -> Result<WorkSession> {
    tx.query_row(
        "SELECT id, task_id, all_day, start_value, end_value, timezone, state, revision,
                created_at, updated_at FROM work_sessions WHERE id = ?1",
        [id],
        row_to_session,
    )
    .map_err(|error| match error {
        rusqlite::Error::QueryReturnedNoRows => {
            Error::NotFound(format!("planner work_session/{id}"))
        }
        other => sql_error(other),
    })
}

/// `what` names the item in errors: "work-session" or "event".
fn normalize_range(
    what: &str,
    all_day: bool,
    start: &str,
    end: &str,
    timezone: &str,
    allow_zero: bool,
) -> Result<(String, String, String)> {
    let timezone = timezone.trim();
    if timezone.is_empty() {
        return Err(Error::Invalid(format!("{what} timezone cannot be empty")));
    }
    // The calendar places a range on its days through this zone; an unknown one would make
    // it vanish from every week instead of failing here.
    timezone
        .parse::<Tz>()
        .map_err(|_| Error::Invalid(format!("unknown IANA timezone {timezone:?}")))?;
    if all_day {
        let start_date = NaiveDate::parse_from_str(start.trim(), "%Y-%m-%d")
            .map_err(|_| Error::Invalid(format!("{start:?} isn't an ISO all-day start date")))?;
        let end_date = NaiveDate::parse_from_str(end.trim(), "%Y-%m-%d")
            .map_err(|_| Error::Invalid(format!("{end:?} isn't an ISO all-day end date")))?;
        if end_date <= start_date {
            return Err(Error::Invalid(format!(
                "{what} end must be after its start"
            )));
        }
        Ok((
            start_date.to_string(),
            end_date.to_string(),
            timezone.to_string(),
        ))
    } else {
        let start_time = DateTime::parse_from_rfc3339(start)
            .map_err(|_| Error::Invalid(format!("{start:?} isn't an RFC 3339 instant")))?;
        let end_time = DateTime::parse_from_rfc3339(end)
            .map_err(|_| Error::Invalid(format!("{end:?} isn't an RFC 3339 instant")))?;
        if end_time < start_time || (!allow_zero && end_time == start_time) {
            return Err(Error::Invalid(format!(
                "{what} end must be after its start"
            )));
        }
        Ok((
            start_time
                .with_timezone(&Utc)
                .to_rfc3339_opts(SecondsFormat::Millis, true),
            end_time
                .with_timezone(&Utc)
                .to_rfc3339_opts(SecondsFormat::Millis, true),
            timezone.to_string(),
        ))
    }
}

pub(super) fn row_to_event(row: &Row<'_>) -> rusqlite::Result<PlannerEvent> {
    let participants: String = row.get(6)?;
    Ok(PlannerEvent {
        id: row.get(0)?,
        series_id: row.get(1)?,
        title: row.get(2)?,
        description: row.get(3)?,
        location: row.get(4)?,
        meeting_url: row.get(5)?,
        participants: serde_json::from_str(&participants).unwrap_or_default(),
        epic_id: row.get(7)?,
        color: row.get(8)?,
        all_day: row.get(9)?,
        start_value: row.get(10)?,
        end_value: row.get(11)?,
        timezone: row.get(12)?,
        recurrence_rule: row.get(13)?,
        revision: row.get(14)?,
        created_at: row.get(15)?,
        updated_at: row.get(16)?,
        archived_at: row.get(17)?,
        trashed_at: row.get(18)?,
    })
}

pub(super) const EVENT_COLUMNS: &str = "id, series_id, title, description, location, meeting_url,
    participants_json, epic_id, color, all_day, start_value, end_value, timezone,
    recurrence_rule, revision, created_at, updated_at, archived_at, trashed_at";

pub(super) fn event_in(tx: &Transaction<'_>, id: &str) -> Result<PlannerEvent> {
    tx.query_row(
        &format!("SELECT {EVENT_COLUMNS} FROM events WHERE id = ?1"),
        [id],
        row_to_event,
    )
    .map_err(|error| match error {
        rusqlite::Error::QueryReturnedNoRows => Error::NotFound(format!("planner event/{id}")),
        other => sql_error(other),
    })
}

fn validate_event_range(
    all_day: bool,
    start: &str,
    end: &str,
    timezone: &str,
) -> Result<(String, String, String)> {
    normalize_range("event", all_day, start, end, timezone, true)
}

pub(super) fn normalize_optional(value: Option<String>) -> Option<String> {
    value.and_then(|value| {
        let value = value.trim().to_string();
        (!value.is_empty()).then_some(value)
    })
}

/// An event's validated columns, shared by every write.
pub(super) struct EventRow {
    pub(super) title: String,
    pub(super) start: String,
    pub(super) end: String,
    pub(super) timezone: String,
    pub(super) recurrence_rule: Option<String>,
    pub(super) participants_json: String,
}

pub(super) fn validated_event(
    tx: &Transaction<'_>,
    input: &CreateEvent,
    series_id: Option<&str>,
) -> Result<EventRow> {
    let title = required_title(&input.title, "event")?;
    let (start, end, timezone) = validate_event_range(
        input.all_day,
        &input.start_value,
        &input.end_value,
        &input.timezone,
    )?;
    let recurrence_rule = super::recurrence::normalize_rule(input.recurrence_rule.clone())?;
    if let Some(rule) = &recurrence_rule {
        super::recurrence::ensure_occurs(input.all_day, &start, &timezone, rule)?;
    }
    if series_id.is_some() && recurrence_rule.is_some() {
        return Err(Error::Invalid(
            "a replacement occurrence cannot itself recur".into(),
        ));
    }
    if let Some(epic_id) = input.epic_id.as_deref() {
        let exists: bool = tx
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM epics WHERE id = ?1 AND trashed_at IS NULL)",
                [epic_id],
                |row| row.get(0),
            )
            .map_err(sql_error)?;
        if !exists {
            return Err(Error::NotFound(format!("planner epic/{epic_id}")));
        }
    }
    let participants = input
        .participants
        .iter()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .collect::<Vec<_>>();
    let participants_json =
        serde_json::to_string(&participants).map_err(|error| Error::Invalid(error.to_string()))?;
    Ok(EventRow {
        title,
        start,
        end,
        timezone,
        recurrence_rule,
        participants_json,
    })
}

pub(super) fn insert_event(
    tx: &Transaction<'_>,
    input: CreateEvent,
    series_id: Option<&str>,
    at: &str,
) -> Result<PlannerEvent> {
    let row = validated_event(tx, &input, series_id)?;
    let id = uuid::Uuid::new_v4().to_string();
    tx.execute(
        "INSERT INTO events(id, series_id, title, description, location, meeting_url,
          participants_json, epic_id, color, all_day, start_value, end_value, timezone,
          recurrence_rule, revision, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, 1, ?15, ?15)",
        params![
            id,
            series_id,
            row.title,
            input.description,
            input.location,
            normalize_optional(input.meeting_url),
            row.participants_json,
            input.epic_id,
            normalize_optional(input.color),
            input.all_day,
            row.start,
            row.end,
            row.timezone,
            row.recurrence_rule,
            at
        ],
    )
    .map_err(sql_error)?;
    event_in(tx, &id)
}

/// Rewrites an occurrence's existing replacement, so editing one occurrence again doesn't leave
/// the previous replacement behind.
fn overwrite_replacement(
    tx: &Transaction<'_>,
    id: &str,
    series_id: &str,
    input: CreateEvent,
    at: &str,
) -> Result<PlannerEvent> {
    let row = validated_event(tx, &input, Some(series_id))?;
    tx.execute(
        "UPDATE events SET title = ?2, description = ?3, location = ?4, meeting_url = ?5,
          participants_json = ?6, epic_id = ?7, color = ?8, all_day = ?9,
          start_value = ?10, end_value = ?11, timezone = ?12, recurrence_rule = NULL,
          archived_at = NULL, trashed_at = NULL, revision = revision + 1, updated_at = ?13
         WHERE id = ?1",
        params![
            id,
            row.title,
            input.description,
            input.location,
            normalize_optional(input.meeting_url),
            row.participants_json,
            input.epic_id,
            normalize_optional(input.color),
            input.all_day,
            row.start,
            row.end,
            row.timezone,
            at
        ],
    )
    .map_err(sql_error)?;
    event_in(tx, id)
}

/// The replacement an exception of `series_id` points at, if it still exists.
fn current_replacement(
    tx: &Transaction<'_>,
    series_id: &str,
    occurrence_key: &str,
) -> Result<Option<String>> {
    tx.query_row(
        "SELECT e.id FROM event_exceptions x JOIN events e ON e.id = x.replacement_event_id
         WHERE x.series_id = ?1 AND x.occurrence_key = ?2 AND e.series_id = ?1",
        params![series_id, occurrence_key],
        |row| row.get(0),
    )
    .optional()
    .map_err(sql_error)
}

/// Replacements nothing points at any more are kept (imports and history refer to them) but
/// put in Trash, out of every listing.
pub(super) fn retire_replacements(tx: &Transaction<'_>, series_id: &str, at: &str) -> Result<()> {
    tx.execute(
        "UPDATE events SET archived_at = COALESCE(archived_at, ?2),
          trashed_at = COALESCE(trashed_at, ?2), updated_at = ?2
         WHERE series_id = ?1 AND trashed_at IS NULL AND id NOT IN (
           SELECT replacement_event_id FROM event_exceptions
           WHERE series_id = ?1 AND replacement_event_id IS NOT NULL)",
        params![series_id, at],
    )
    .map_err(sql_error)?;
    Ok(())
}

/// Rewrites a one-off event or a whole series with `input`, checking its revision. Returns the
/// event before and after; the caller records the activity.
pub(super) fn update_event_in(
    tx: &Transaction<'_>,
    id: &str,
    input: UpdateEvent,
    at: &str,
) -> Result<(PlannerEvent, PlannerEvent)> {
    let title = required_title(&input.title, "event")?;
    let (start, end, timezone) = validate_event_range(
        input.all_day,
        &input.start_value,
        &input.end_value,
        &input.timezone,
    )?;
    let recurrence_rule = super::recurrence::normalize_rule(input.recurrence_rule)?;
    if let Some(rule) = &recurrence_rule {
        super::recurrence::ensure_occurs(input.all_day, &start, &timezone, rule)?;
    }
    let participants = input
        .participants
        .into_iter()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .collect::<Vec<_>>();
    let participants_json =
        serde_json::to_string(&participants).map_err(|error| Error::Invalid(error.to_string()))?;
    expect_revision(tx, "events", id, input.expected_revision)?;
    let before = event_in(tx, id)?;
    if before.series_id.is_some() {
        return Err(Error::Invalid(
            "edit a replacement through its parent series occurrence".into(),
        ));
    }
    super::sync_store::ensure_writable(tx, id)?;
    if let Some(epic_id) = input.epic_id.as_deref() {
        let exists: bool = tx
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM epics WHERE id = ?1 AND trashed_at IS NULL)",
                [epic_id],
                |row| row.get(0),
            )
            .map_err(sql_error)?;
        if !exists {
            return Err(Error::NotFound(format!("planner epic/{epic_id}")));
        }
    }
    tx.execute(
        "UPDATE events SET title = ?2, description = ?3, location = ?4, meeting_url = ?5,
          participants_json = ?6, epic_id = ?7, color = ?8, all_day = ?9,
          start_value = ?10, end_value = ?11, timezone = ?12, recurrence_rule = ?13,
          revision = revision + 1, updated_at = ?14 WHERE id = ?1",
        params![
            id,
            title,
            input.description,
            input.location,
            normalize_optional(input.meeting_url),
            participants_json,
            input.epic_id,
            normalize_optional(input.color),
            input.all_day,
            start,
            end,
            timezone,
            recurrence_rule,
            at
        ],
    )
    .map_err(sql_error)?;
    // A series that stops repeating has no occurrences to cancel or replace: its old
    // exceptions would otherwise hide or replace the single event.
    if recurrence_rule.is_none() {
        tx.execute("DELETE FROM event_exceptions WHERE series_id = ?1", [id])
            .map_err(sql_error)?;
        retire_replacements(tx, id, at)?;
    }
    let after = event_in(tx, id)?;
    // Compared as stored: a series whose times are fixed may take this unless its times moved.
    super::sync_store::ensure_writable_change(tx, &before, &after)?;
    Ok((before, after))
}

/// The local days a planned session covers: (first, last), both inclusive. None for a malformed row.
fn session_days(
    all_day: bool,
    start: &str,
    end: &str,
    timezone: &str,
) -> Option<(NaiveDate, NaiveDate)> {
    if all_day {
        let first = NaiveDate::parse_from_str(start, "%Y-%m-%d").ok()?;
        let end = NaiveDate::parse_from_str(end, "%Y-%m-%d").ok()?;
        // The end date is exclusive.
        let last = end.pred_opt()?.max(first);
        return Some((first, last));
    }
    let tz: Tz = timezone.parse().ok()?;
    let start = DateTime::parse_from_rfc3339(start)
        .ok()?
        .with_timezone(&Utc);
    let end = DateTime::parse_from_rfc3339(end).ok()?.with_timezone(&Utc);
    let first = start.with_timezone(&tz).date_naive();
    Some((
        first,
        super::recurrence::last_local_date(start, end, tz).max(first),
    ))
}

impl PlannerStore {
    pub fn list_work_sessions(
        &self,
        task_id: Option<&str>,
        include_cancelled: bool,
    ) -> Result<Vec<WorkSession>> {
        let mut stmt = self
            .conn
            .prepare(
                "SELECT id, task_id, all_day, start_value, end_value, timezone, state, revision,
                        created_at, updated_at FROM work_sessions
                 WHERE (?1 IS NULL OR task_id = ?1) AND (?2 OR state != 'cancelled')
                 ORDER BY all_day DESC, start_value, id",
            )
            .map_err(sql_error)?;
        stmt.query_map(params![task_id, include_cancelled], row_to_session)
            .map_err(sql_error)?
            .collect::<std::result::Result<_, _>>()
            .map_err(sql_error)
    }

    /// One span per task with planned work sessions (trashed tasks left out), for the Board's
    /// timeline: one query instead of a session list per task.
    pub fn task_spans(&self) -> Result<Vec<TaskSpan>> {
        let mut stmt = self
            .conn
            .prepare(
                "SELECT s.task_id, s.all_day, s.start_value, s.end_value, s.timezone
                 FROM work_sessions s JOIN tasks t ON t.id = s.task_id
                 WHERE s.state = 'planned' AND t.trashed_at IS NULL
                 ORDER BY s.task_id",
            )
            .map_err(sql_error)?;
        let rows = stmt
            .query_map([], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, bool>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, String>(4)?,
                ))
            })
            .map_err(sql_error)?
            .collect::<std::result::Result<Vec<_>, _>>()
            .map_err(sql_error)?;
        let mut spans: BTreeMap<String, (NaiveDate, NaiveDate, u32)> = BTreeMap::new();
        for (task_id, all_day, start, end, timezone) in rows {
            let Some((first, last)) = session_days(all_day, &start, &end, &timezone) else {
                continue;
            };
            spans
                .entry(task_id)
                .and_modify(|span| {
                    span.0 = span.0.min(first);
                    span.1 = span.1.max(last);
                    span.2 += 1;
                })
                .or_insert((first, last, 1));
        }
        Ok(spans
            .into_iter()
            .map(|(task_id, (first, last, sessions))| TaskSpan {
                task_id,
                first_day: first.to_string(),
                last_day: last.to_string(),
                sessions,
            })
            .collect())
    }

    pub fn create_work_session(&mut self, input: CreateWorkSession) -> Result<WorkSession> {
        let (start, end, timezone) = normalize_range(
            "work-session",
            input.all_day,
            &input.start_value,
            &input.end_value,
            &input.timezone,
            false,
        )?;
        let id = uuid::Uuid::new_v4().to_string();
        let at = now();
        let tx = super::write_transaction(&mut self.conn)?;
        let task = task_in(&tx, &input.task_id)?;
        if task.archived_at.is_some()
            || task.trashed_at.is_some()
            || task.status == TaskStatus::Done
        {
            return Err(Error::Invalid(
                "work sessions can only be added to active incomplete tasks".into(),
            ));
        }
        if hidden_from_planning(&tx, &task.id)? {
            return Err(Error::Invalid(
                "work sessions can't be added to a task whose parent task or epic is archived or trashed; restore it first".into(),
            ));
        }
        tx.execute(
            "INSERT INTO work_sessions(id, task_id, all_day, start_value, end_value, timezone,
                                       state, revision, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'planned', 1, ?7, ?7)",
            params![id, input.task_id, input.all_day, start, end, timezone, at],
        )
        .map_err(sql_error)?;
        let session = session_in(&tx, &id)?;
        record_activity(
            &tx,
            ("work_session", &id),
            &at,
            "created",
            "Created work session",
            None,
            Some(&session),
        )?;
        record_activity(
            &tx,
            ("task", &task.id),
            &at,
            "session-created",
            "Added a work session",
            None,
            Some(&session),
        )?;
        bump_store_revision(&tx, &at)?;
        tx.commit().map_err(sql_error)?;
        Ok(session)
    }

    pub fn update_work_session(
        &mut self,
        id: &str,
        input: UpdateWorkSession,
    ) -> Result<WorkSession> {
        let (start, end, timezone) = normalize_range(
            "work-session",
            input.all_day,
            &input.start_value,
            &input.end_value,
            &input.timezone,
            false,
        )?;
        let tx = super::write_transaction(&mut self.conn)?;
        expect_revision(&tx, "work_sessions", id, input.expected_revision)?;
        let before = session_in(&tx, id)?;
        if before.state == "cancelled" {
            return Err(Error::Invalid(
                "a cancelled work session cannot be moved or resized".into(),
            ));
        }
        if hidden_from_planning(&tx, &before.task_id)? {
            return Err(Error::Invalid(
                "a work session can't be moved or resized while its task, a parent task or its epic is archived or trashed; restore it first".into(),
            ));
        }
        let at = now();
        tx.execute(
            "UPDATE work_sessions SET all_day = ?2, start_value = ?3, end_value = ?4,
                    timezone = ?5, revision = revision + 1, updated_at = ?6 WHERE id = ?1",
            params![id, input.all_day, start, end, timezone, at],
        )
        .map_err(sql_error)?;
        let after = session_in(&tx, id)?;
        record_activity(
            &tx,
            ("work_session", id),
            &at,
            "rescheduled",
            "Moved or resized work session",
            Some(&before),
            Some(&after),
        )?;
        record_activity(
            &tx,
            ("task", &after.task_id),
            &at,
            "session-rescheduled",
            "Moved or resized a work session",
            Some(&before),
            Some(&after),
        )?;
        bump_store_revision(&tx, &at)?;
        tx.commit().map_err(sql_error)?;
        Ok(after)
    }

    pub fn cancel_work_session(&mut self, id: &str, expected_revision: i64) -> Result<WorkSession> {
        let tx = super::write_transaction(&mut self.conn)?;
        expect_revision(&tx, "work_sessions", id, expected_revision)?;
        let before = session_in(&tx, id)?;
        let at = now();
        tx.execute(
            "UPDATE work_sessions SET state = 'cancelled', revision = revision + 1,
                    updated_at = ?2 WHERE id = ?1",
            params![id, at],
        )
        .map_err(sql_error)?;
        let after = session_in(&tx, id)?;
        record_activity(
            &tx,
            ("work_session", id),
            &at,
            "cancelled",
            "Cancelled work session",
            Some(&before),
            Some(&after),
        )?;
        record_activity(
            &tx,
            ("task", &after.task_id),
            &at,
            "session-cancelled",
            "Cancelled a work session",
            Some(&before),
            Some(&after),
        )?;
        bump_store_revision(&tx, &at)?;
        tx.commit().map_err(sql_error)?;
        Ok(after)
    }

    pub fn list_events(
        &self,
        include_archived: bool,
        include_trashed: bool,
    ) -> Result<Vec<PlannerEvent>> {
        let mut stmt = self
            .conn
            .prepare(&format!(
                "SELECT {EVENT_COLUMNS} FROM events
                 WHERE series_id IS NULL
                   AND (?1 OR archived_at IS NULL OR trashed_at IS NOT NULL)
                   AND (?2 OR trashed_at IS NULL) ORDER BY start_value, id"
            ))
            .map_err(sql_error)?;
        stmt.query_map(params![include_archived, include_trashed], row_to_event)
            .map_err(sql_error)?
            .collect::<std::result::Result<_, _>>()
            .map_err(sql_error)
    }

    pub fn create_event(&mut self, input: CreateEvent) -> Result<PlannerEvent> {
        let at = now();
        let tx = super::write_transaction(&mut self.conn)?;
        let event = insert_event(&tx, input, None, &at)?;
        record_activity(
            &tx,
            ("event", &event.id),
            &at,
            "created",
            "Created event",
            None,
            Some(&event),
        )?;
        bump_store_revision(&tx, &at)?;
        tx.commit().map_err(sql_error)?;
        Ok(event)
    }

    pub fn update_event(&mut self, id: &str, input: UpdateEvent) -> Result<PlannerEvent> {
        let tx = super::write_transaction(&mut self.conn)?;
        let at = now();
        let (before, after) = update_event_in(&tx, id, input, &at)?;
        record_activity(
            &tx,
            ("event", id),
            &at,
            "updated",
            "Updated event series",
            Some(&before),
            Some(&after),
        )?;
        bump_store_revision(&tx, &at)?;
        tx.commit().map_err(sql_error)?;
        Ok(after)
    }

    fn event_lifecycle(
        &mut self,
        id: &str,
        expected_revision: i64,
        action: &str,
    ) -> Result<PlannerEvent> {
        let tx = super::write_transaction(&mut self.conn)?;
        expect_revision(&tx, "events", id, expected_revision)?;
        let before = event_in(&tx, id)?;
        if before.series_id.is_some() {
            return Err(Error::Invalid(
                "this is one occurrence of a series: cancel or edit it through the series".into(),
            ));
        }
        // Archiving only hides an event in Mosaic; Trash deletes it, also in a synced calendar.
        if action == "trashed" || (action == "restored" && before.trashed_at.is_some()) {
            super::sync_store::ensure_writable(&tx, id)?;
        }
        let at = now();
        match action {
            "archived" => {
                tx.execute(
                    "UPDATE events SET archived_at = COALESCE(archived_at, ?2),
                     revision = revision + 1, updated_at = ?2 WHERE id = ?1",
                    params![id, at],
                )
                .map_err(sql_error)?;
            }
            "restored" => {
                tx.execute(
                    "UPDATE events SET archived_at = NULL, trashed_at = NULL,
                     revision = revision + 1, updated_at = ?2 WHERE id = ?1",
                    params![id, at],
                )
                .map_err(sql_error)?;
            }
            "trashed" => {
                if before.archived_at.is_none() {
                    return Err(Error::Invalid(
                        "archive an event before moving it to Trash".into(),
                    ));
                }
                tx.execute(
                    "UPDATE events SET trashed_at = COALESCE(trashed_at, ?2),
                     revision = revision + 1, updated_at = ?2 WHERE id = ?1",
                    params![id, at],
                )
                .map_err(sql_error)?;
            }
            _ => return Err(Error::Invalid(format!("unknown event lifecycle {action}"))),
        }
        let after = event_in(&tx, id)?;
        record_activity(
            &tx,
            ("event", id),
            &at,
            action,
            &format!("{} event", action.trim_end_matches('d')),
            Some(&before),
            Some(&after),
        )?;
        bump_store_revision(&tx, &at)?;
        tx.commit().map_err(sql_error)?;
        Ok(after)
    }

    pub fn archive_event(&mut self, id: &str, revision: i64) -> Result<PlannerEvent> {
        self.event_lifecycle(id, revision, "archived")
    }

    pub fn restore_event(&mut self, id: &str, revision: i64) -> Result<PlannerEvent> {
        self.event_lifecycle(id, revision, "restored")
    }

    pub fn trash_event(&mut self, id: &str, revision: i64) -> Result<PlannerEvent> {
        self.event_lifecycle(id, revision, "trashed")
    }

    pub fn cancel_event_occurrence(
        &mut self,
        series_id: &str,
        expected_revision: i64,
        occurrence_key: &str,
    ) -> Result<PlannerEvent> {
        let tx = super::write_transaction(&mut self.conn)?;
        expect_revision(&tx, "events", series_id, expected_revision)?;
        let before = event_in(&tx, series_id)?;
        super::sync_store::ensure_writable(&tx, series_id)?;
        if before.recurrence_rule.is_none() || !contains_occurrence(&before, occurrence_key)? {
            return Err(Error::Invalid(
                "the requested occurrence does not belong to this series".into(),
            ));
        }
        let at = now();
        tx.execute(
            "INSERT INTO event_exceptions(series_id, occurrence_key, action, replacement_event_id)
             VALUES (?1, ?2, 'cancelled', NULL)
             ON CONFLICT(series_id, occurrence_key) DO UPDATE SET action = 'cancelled', replacement_event_id = NULL",
            params![series_id, occurrence_key],
        )
        .map_err(sql_error)?;
        retire_replacements(&tx, series_id, &at)?;
        tx.execute(
            "UPDATE events SET revision = revision + 1, updated_at = ?2 WHERE id = ?1",
            params![series_id, at],
        )
        .map_err(sql_error)?;
        let after = event_in(&tx, series_id)?;
        record_activity(
            &tx,
            ("event", series_id),
            &at,
            "occurrence-cancelled",
            &format!("Cancelled occurrence {occurrence_key}"),
            Some(&before),
            Some(&after),
        )?;
        bump_store_revision(&tx, &at)?;
        tx.commit().map_err(sql_error)?;
        Ok(after)
    }

    /// Brings back an occurrence that was cancelled or replaced, as the series has it.
    pub fn restore_event_occurrence(
        &mut self,
        series_id: &str,
        expected_revision: i64,
        occurrence_key: &str,
    ) -> Result<PlannerEvent> {
        let tx = super::write_transaction(&mut self.conn)?;
        expect_revision(&tx, "events", series_id, expected_revision)?;
        let before = event_in(&tx, series_id)?;
        super::sync_store::ensure_writable(&tx, series_id)?;
        let removed = tx
            .execute(
                "DELETE FROM event_exceptions WHERE series_id = ?1 AND occurrence_key = ?2",
                params![series_id, occurrence_key],
            )
            .map_err(sql_error)?;
        if removed == 0 {
            return Err(Error::NotFound(format!(
                "no cancelled or edited occurrence {occurrence_key} in planner event/{series_id}"
            )));
        }
        let at = now();
        retire_replacements(&tx, series_id, &at)?;
        tx.execute(
            "UPDATE events SET revision = revision + 1, updated_at = ?2 WHERE id = ?1",
            params![series_id, at],
        )
        .map_err(sql_error)?;
        let after = event_in(&tx, series_id)?;
        record_activity(
            &tx,
            ("event", series_id),
            &at,
            "occurrence-restored",
            &format!("Restored occurrence {occurrence_key}"),
            Some(&before),
            Some(&after),
        )?;
        bump_store_revision(&tx, &at)?;
        tx.commit().map_err(sql_error)?;
        Ok(after)
    }

    pub fn replace_event_occurrence(
        &mut self,
        series_id: &str,
        expected_revision: i64,
        occurrence_key: &str,
        input: CreateEvent,
    ) -> Result<PlannerEvent> {
        let tx = super::write_transaction(&mut self.conn)?;
        expect_revision(&tx, "events", series_id, expected_revision)?;
        let series = event_in(&tx, series_id)?;
        super::sync_store::ensure_writable(&tx, series_id)?;
        if series.recurrence_rule.is_none() || !contains_occurrence(&series, occurrence_key)? {
            return Err(Error::Invalid(
                "the requested occurrence does not belong to this series".into(),
            ));
        }
        let at = now();
        let replacement = match current_replacement(&tx, series_id, occurrence_key)? {
            Some(existing) => overwrite_replacement(&tx, &existing, series_id, input, &at)?,
            None => insert_event(&tx, input, Some(series_id), &at)?,
        };
        tx.execute(
            "INSERT INTO event_exceptions(series_id, occurrence_key, action, replacement_event_id)
             VALUES (?1, ?2, 'replaced', ?3)
             ON CONFLICT(series_id, occurrence_key) DO UPDATE SET action = 'replaced', replacement_event_id = ?3",
            params![series_id, occurrence_key, replacement.id],
        )
        .map_err(sql_error)?;
        retire_replacements(&tx, series_id, &at)?;
        tx.execute(
            "UPDATE events SET revision = revision + 1, updated_at = ?2 WHERE id = ?1",
            params![series_id, at],
        )
        .map_err(sql_error)?;
        record_activity(
            &tx,
            ("event", series_id),
            &at,
            "occurrence-replaced",
            &format!("Edited occurrence {occurrence_key}"),
            None,
            Some(&replacement),
        )?;
        bump_store_revision(&tx, &at)?;
        tx.commit().map_err(sql_error)?;
        Ok(replacement)
    }

    pub fn calendar_range(&self, from: &str, to: &str) -> Result<CalendarRange> {
        let from_date = NaiveDate::parse_from_str(from, "%Y-%m-%d")
            .map_err(|_| Error::Invalid("calendar from must be an ISO date".into()))?;
        let to_date = NaiveDate::parse_from_str(to, "%Y-%m-%d")
            .map_err(|_| Error::Invalid("calendar to must be an ISO date".into()))?;
        if to_date < from_date || (to_date - from_date).num_days() > 370 {
            return Err(Error::Invalid(
                "calendar range must be ordered and at most 371 days".into(),
            ));
        }
        // Compare and answer with the dates as parsed: "2026-3-1" is a date chrono accepts but
        // compares wrongly as text against due dates.
        let (from, to) = (from_date.to_string(), to_date.to_string());
        let (from, to) = (from.as_str(), to.as_str());

        let events = self.list_events(false, false)?;
        let mut event_occurrences = Vec::new();
        let mut skipped = Vec::new();
        for event in events {
            // Only a repeating series has occurrences an exception can name.
            let exceptions = if event.recurrence_rule.is_some() {
                series_exceptions(&self.conn, &event.id)?
            } else {
                Exceptions::new()
            };
            // One event that cannot be expanded must not fail the whole range, but it is
            // reported rather than silently missing.
            let expanded_keys = match super::recurrence::expand(&event, from_date, to_date) {
                Ok(expanded) => expanded,
                Err(error) => {
                    skipped.push(SkippedEvent {
                        event_id: event.id.clone(),
                        title: event.title.clone(),
                        reason: error.to_string(),
                    });
                    continue;
                }
            };
            for (key, start, end) in expanded_keys {
                if let Some((action, replacement_id)) =
                    applied_exception(&exceptions, &start, &key).map(|key| &exceptions[key])
                    && (action == "cancelled" || replacement_id.is_some())
                {
                    continue;
                }
                let mut expanded = occurrence(
                    &event,
                    &event.id,
                    key,
                    start,
                    end,
                    event.recurrence_rule.is_some(),
                );
                if expanded.color.is_none() {
                    expanded.color = epic_color(&self.conn, expanded.epic_id.as_deref())?;
                }
                event_occurrences.push(expanded);
            }
            // A replacement can move its occurrence to another day, so it is found through its
            // own dates rather than the original one, and keeps the original occurrence key that
            // later edits and cancellations of that occurrence go through.
            for (exception_key, (action, replacement_id)) in &exceptions {
                let (true, Some(replacement_id)) = (action == "replaced", replacement_id) else {
                    continue;
                };
                let Some(replacement) = self
                    .conn
                    .query_row(
                        &format!("SELECT {EVENT_COLUMNS} FROM events WHERE id = ?1"),
                        [replacement_id],
                        row_to_event,
                    )
                    .optional()
                    .map_err(sql_error)?
                else {
                    continue;
                };
                let replacement_occurrences =
                    super::recurrence::expand(&replacement, from_date, to_date).unwrap_or_default();
                if replacement_occurrences.is_empty() {
                    continue;
                }
                // Only an occurrence the series still has is replaced, and only by the exception
                // that applies to it (an occurrence can be keyed by its date or its instant).
                let Ok(Some((key, start, _))) = find_occurrence(&event, exception_key) else {
                    continue;
                };
                if applied_exception(&exceptions, &start, &key) != Some(exception_key.as_str()) {
                    continue;
                }
                for (_, replacement_start, replacement_end) in replacement_occurrences {
                    let mut expanded = occurrence(
                        &replacement,
                        &event.id,
                        exception_key.clone(),
                        replacement_start,
                        replacement_end,
                        true,
                    );
                    if expanded.color.is_none() {
                        expanded.color = epic_color(&self.conn, expanded.epic_id.as_deref())?;
                    }
                    event_occurrences.push(expanded);
                }
            }
        }
        event_occurrences.sort_by(|a, b| {
            a.start_value
                .cmp(&b.start_value)
                .then_with(|| a.title.cmp(&b.title))
        });

        let tasks = self.list_tasks(false, false)?;
        let task_by_id: HashMap<&str, &super::PlannerTask> =
            tasks.iter().map(|task| (task.id.as_str(), task)).collect();
        let mut sessions = self.list_work_sessions(None, false)?;
        sessions.retain(|session| session_overlaps(session, from_date, to_date));
        let mut work_sessions = Vec::new();
        let mut workload = BTreeMap::<String, i64>::new();
        let mut date = from_date;
        while date <= to_date {
            workload.insert(date.to_string(), 0);
            date = date
                .succ_opt()
                .ok_or_else(|| Error::Invalid("calendar range overflow".into()))?;
        }
        for session in sessions {
            // A planned session whose task is archived or trashed (directly or through its
            // parent or epic) stays in the store so restoring the task brings it back, but it
            // is hidden like its task. It must not fail the whole range.
            let Some(task) = task_by_id.get(session.task_id.as_str()) else {
                continue;
            };
            let color = epic_color(&self.conn, task.epic_id.as_deref())?;
            let (day, minutes) = session_workload(&session, task.estimate_minutes)?;
            if let Some(total) = workload.get_mut(&day) {
                *total += minutes;
            }
            work_sessions.push(CalendarWorkSession {
                session,
                task_title: task.title.clone(),
                task_status: task.status,
                epic_id: task.epic_id.clone(),
                color,
            });
        }
        drop(task_by_id);

        let mut due_markers = Vec::new();
        let mut unscheduled_tasks = Vec::new();
        for task in tasks {
            if let Some(due_date) = task.due_date.as_deref()
                && due_date >= from
                && due_date <= to
            {
                due_markers.push(DueMarker {
                    task_id: task.id.clone(),
                    title: task.title.clone(),
                    date: due_date.to_string(),
                    status: task.status,
                    epic_id: task.epic_id.clone(),
                    color: epic_color(&self.conn, task.epic_id.as_deref())?,
                });
            }
            if task.status != TaskStatus::Done {
                unscheduled_tasks.push(task);
            }
        }
        due_markers.sort_by(|a, b| a.date.cmp(&b.date).then_with(|| a.title.cmp(&b.title)));
        unscheduled_tasks.sort_by(|a, b| a.position.cmp(&b.position).then_with(|| a.id.cmp(&b.id)));

        Ok(CalendarRange {
            from: from.to_string(),
            to: to.to_string(),
            events: event_occurrences,
            work_sessions,
            due_markers,
            unscheduled_tasks,
            workload: workload
                .into_iter()
                .map(|(date, minutes)| DayWorkload { date, minutes })
                .collect(),
            skipped,
        })
    }
}

fn occurrence(
    event: &PlannerEvent,
    series_id: &str,
    occurrence_key: String,
    start_value: String,
    end_value: String,
    recurring: bool,
) -> EventOccurrence {
    EventOccurrence {
        event_id: event.id.clone(),
        series_id: series_id.to_string(),
        occurrence_key,
        title: event.title.clone(),
        description: event.description.clone(),
        location: event.location.clone(),
        meeting_url: event.meeting_url.clone(),
        participants: event.participants.clone(),
        epic_id: event.epic_id.clone(),
        color: event.color.clone(),
        all_day: event.all_day,
        start_value,
        end_value,
        timezone: event.timezone.clone(),
        recurring,
    }
}

pub(super) type Exceptions = BTreeMap<String, (String, Option<String>)>;

/// Occurrence key -> (action, replacement event id) for every exception of a series.
pub(super) fn series_exceptions(
    conn: &rusqlite::Connection,
    series_id: &str,
) -> Result<Exceptions> {
    let mut stmt = conn
        .prepare(
            "SELECT occurrence_key, action, replacement_event_id FROM event_exceptions
             WHERE series_id = ?1",
        )
        .map_err(sql_error)?;
    stmt.query_map([series_id], |row| {
        Ok((
            row.get::<_, String>(0)?,
            (row.get::<_, String>(1)?, row.get::<_, Option<String>>(2)?),
        ))
    })
    .map_err(sql_error)?
    .collect::<std::result::Result<_, _>>()
    .map_err(sql_error)
}

/// The key of the exception that applies to the occurrence with this key and start: one keyed
/// by its exact start wins over one keyed by its date.
pub(super) fn applied_exception<'a>(
    exceptions: &'a Exceptions,
    start: &str,
    key: &str,
) -> Option<&'a str> {
    exceptions
        .get_key_value(start)
        .or_else(|| exceptions.get_key_value(key))
        .map(|(key, _)| key.as_str())
}

fn contains_occurrence(event: &PlannerEvent, key: &str) -> Result<bool> {
    Ok(find_occurrence(event, key)?.is_some())
}

/// The occurrence of `event` that `key` names, by its occurrence key or its start.
pub(super) fn find_occurrence(
    event: &PlannerEvent,
    key: &str,
) -> Result<Option<(String, String, String)>> {
    let date = if let Ok(date) = NaiveDate::parse_from_str(key, "%Y-%m-%d") {
        date
    } else {
        let instant = DateTime::parse_from_rfc3339(key).map_err(|_| {
            Error::Invalid("occurrence key must be an ISO date or timestamp".into())
        })?;
        let tz: Tz = event
            .timezone
            .parse()
            .map_err(|_| Error::Invalid("invalid event timezone".into()))?;
        instant.with_timezone(&tz).date_naive()
    };
    Ok(super::recurrence::expand(event, date, date)?
        .into_iter()
        .find(|(candidate, start, _)| candidate == key || start == key))
}

fn epic_color(conn: &rusqlite::Connection, epic_id: Option<&str>) -> Result<Option<String>> {
    let Some(epic_id) = epic_id else {
        return Ok(None);
    };
    conn.query_row("SELECT color FROM epics WHERE id = ?1", [epic_id], |row| {
        row.get(0)
    })
    .optional()
    .map_err(sql_error)
}

fn session_overlaps(session: &WorkSession, from: NaiveDate, to: NaiveDate) -> bool {
    if session.all_day {
        let Ok(start) = NaiveDate::parse_from_str(&session.start_value, "%Y-%m-%d") else {
            return false;
        };
        let Ok(end) = NaiveDate::parse_from_str(&session.end_value, "%Y-%m-%d") else {
            return false;
        };
        return start <= to && end > from;
    }
    let Ok(timezone) = session.timezone.parse::<Tz>() else {
        return false;
    };
    let Ok(start) = DateTime::parse_from_rfc3339(&session.start_value) else {
        return false;
    };
    let Ok(end) = DateTime::parse_from_rfc3339(&session.end_value) else {
        return false;
    };
    // The end is exclusive: a session ending at local midnight doesn't reach the next day.
    start.with_timezone(&timezone).date_naive() <= to
        && super::recurrence::last_local_date(
            start.with_timezone(&Utc),
            end.with_timezone(&Utc),
            timezone,
        ) >= from
}

fn session_workload(session: &WorkSession, estimate: Option<i64>) -> Result<(String, i64)> {
    if session.all_day {
        return Ok((session.start_value.clone(), estimate.unwrap_or(60)));
    }
    let timezone: Tz = session
        .timezone
        .parse()
        .map_err(|_| Error::Invalid(format!("unknown IANA timezone {:?}", session.timezone)))?;
    let start = DateTime::parse_from_rfc3339(&session.start_value)
        .map_err(|_| Error::Invalid("invalid session start".into()))?;
    let end = DateTime::parse_from_rfc3339(&session.end_value)
        .map_err(|_| Error::Invalid("invalid session end".into()))?;
    Ok((
        start.with_timezone(&timezone).date_naive().to_string(),
        (end - start).num_minutes().max(0),
    ))
}

impl PlannerService {
    pub fn work_sessions(
        &self,
        task_id: Option<&str>,
        include_cancelled: bool,
    ) -> Result<Vec<WorkSession>> {
        self.store()?.list_work_sessions(task_id, include_cancelled)
    }

    pub fn task_spans(&self) -> Result<Vec<TaskSpan>> {
        self.store()?.task_spans()
    }

    pub fn create_work_session(&self, input: CreateWorkSession) -> Result<WorkSession> {
        self.write_store()?.create_work_session(input)
    }

    pub fn update_work_session(&self, id: &str, input: UpdateWorkSession) -> Result<WorkSession> {
        self.write_store()?.update_work_session(id, input)
    }

    pub fn cancel_work_session(&self, id: &str, expected_revision: i64) -> Result<WorkSession> {
        self.write_store()?
            .cancel_work_session(id, expected_revision)
    }

    pub fn events(
        &self,
        include_archived: bool,
        include_trashed: bool,
    ) -> Result<Vec<PlannerEvent>> {
        self.store()?.list_events(include_archived, include_trashed)
    }

    pub fn create_event(&self, input: CreateEvent) -> Result<PlannerEvent> {
        self.write_store()?.create_event(input)
    }

    pub fn update_event(&self, id: &str, input: UpdateEvent) -> Result<PlannerEvent> {
        self.write_store()?.update_event(id, input)
    }

    pub fn archive_event(&self, id: &str, revision: i64) -> Result<PlannerEvent> {
        self.write_store()?.archive_event(id, revision)
    }

    pub fn restore_event(&self, id: &str, revision: i64) -> Result<PlannerEvent> {
        self.write_store()?.restore_event(id, revision)
    }

    pub fn trash_event(&self, id: &str, revision: i64) -> Result<PlannerEvent> {
        self.write_store()?.trash_event(id, revision)
    }

    pub fn cancel_event_occurrence(
        &self,
        series_id: &str,
        revision: i64,
        occurrence_key: &str,
    ) -> Result<PlannerEvent> {
        self.write_store()?
            .cancel_event_occurrence(series_id, revision, occurrence_key)
    }

    pub fn replace_event_occurrence(
        &self,
        series_id: &str,
        revision: i64,
        occurrence_key: &str,
        input: CreateEvent,
    ) -> Result<PlannerEvent> {
        self.write_store()?
            .replace_event_occurrence(series_id, revision, occurrence_key, input)
    }

    pub fn restore_event_occurrence(
        &self,
        series_id: &str,
        revision: i64,
        occurrence_key: &str,
    ) -> Result<PlannerEvent> {
        self.write_store()?
            .restore_event_occurrence(series_id, revision, occurrence_key)
    }

    pub fn calendar_range(&self, from: &str, to: &str) -> Result<CalendarRange> {
        self.store()?.calendar_range(from, to)
    }
}
