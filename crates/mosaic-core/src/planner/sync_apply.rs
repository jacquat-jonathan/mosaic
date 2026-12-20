//! Calendar sync's reading and writing of one event series in the planner: the series as a
//! [`SeriesState`], and making the stored series match a remote one (or a saved state) while
//! touching only the rows that differ, so applying the same thing twice changes nothing.

use super::calendar::{
    EVENT_COLUMNS, event_in, insert_event, normalize_optional, retire_replacements, row_to_event,
    series_exceptions, validated_event,
};
use super::{
    CreateEvent, PlannerEvent, bump_store_revision, record_activity_because, sql_error,
    sync_exported_rule, sync_occurrence_key, sync_override_occurrence,
};
use crate::calendar_sync::{EventState, RemoteContent, SeriesState};
use crate::error::Result;
use rusqlite::{Connection, OptionalExtension, Transaction, params};
use std::collections::{BTreeMap, BTreeSet};

fn event_state(event: &PlannerEvent) -> EventState {
    EventState {
        title: event.title.clone(),
        description: event.description.clone(),
        location: event.location.clone(),
        meeting_url: event.meeting_url.clone(),
        all_day: event.all_day,
        start: event.start_value.clone(),
        end: event.end_value.clone(),
        timezone: event.timezone.clone(),
        rule: event.recurrence_rule.clone(),
    }
}

fn event_row(conn: &Connection, id: &str) -> Result<Option<PlannerEvent>> {
    conn.query_row(
        &format!("SELECT {EVENT_COLUMNS} FROM events WHERE id = ?1"),
        [id],
        row_to_event,
    )
    .optional()
    .map_err(sql_error)
}

/// The series `event_id` as sync sees it, or `None` when there is no such event. An occurrence
/// whose replacement is in Trash is hidden in the calendar, so it counts as cancelled.
pub(super) fn snapshot(conn: &Connection, event_id: &str) -> Result<Option<SeriesState>> {
    let Some(master) = event_row(conn, event_id)? else {
        return Ok(None);
    };
    let mut state = SeriesState {
        deleted: master.trashed_at.is_some(),
        master: event_state(&master),
        cancelled: BTreeSet::new(),
        overrides: BTreeMap::new(),
    };
    if master.recurrence_rule.is_none() {
        return Ok(Some(state));
    }
    for (key, (action, replacement)) in series_exceptions(conn, event_id)? {
        if action == "cancelled" {
            state.cancelled.insert(key);
            continue;
        }
        let Some(replacement) = replacement else {
            // The replacement row is gone: the calendar shows the occurrence as the series has it.
            continue;
        };
        match event_row(conn, &replacement)? {
            Some(event)
                if event.trashed_at.is_none() && event.series_id.as_deref() == Some(event_id) =>
            {
                state.overrides.insert(key, event_state(&event));
            }
            _ => {
                state.cancelled.insert(key);
            }
        }
    }
    Ok(Some(state))
}

/// The series to store: either read from a remote item (occurrences still named as the remote
/// names them) or a saved state (occurrences already by key).
pub(super) enum Target<'a> {
    Remote(&'a RemoteContent),
    State(&'a SeriesState),
}

pub(super) struct Applied {
    pub event_id: String,
    /// A remote edited occurrence names an occurrence the series doesn't have: it isn't shown.
    pub stale_override: bool,
}

fn input_from_state(state: &EventState) -> CreateEvent {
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

/// Whether two repeat rules mean the same for `event`: the same text, or the same once written
/// the way an export writes them (an `UNTIL` date and its UTC instant are one rule).
fn same_rule(event: &PlannerEvent, stored: Option<&str>, new: Option<&str>) -> bool {
    match (stored, new) {
        (None, None) => true,
        (Some(stored), Some(new)) => {
            stored == new
                || matches!(
                    (sync_exported_rule(event, stored), sync_exported_rule(event, new)),
                    (Ok(a), Ok(b)) if a == b
                )
        }
        _ => false,
    }
}

/// Writes `input` over the event `existing` (or inserts it), keeping what sync doesn't carry:
/// epic and colour always, participants unless `participants` is set. Returns the stored event
/// and whether anything was written.
fn upsert_event(
    tx: &Transaction<'_>,
    existing: Option<&PlannerEvent>,
    series_id: Option<&str>,
    input: &CreateEvent,
    participants: bool,
    deleted: bool,
    at: &str,
) -> Result<(PlannerEvent, bool)> {
    let Some(existing) = existing else {
        let mut input = input.clone();
        input.epic_id = None;
        let event = insert_event(tx, input, series_id, at)?;
        if deleted {
            tx.execute(
                "UPDATE events SET archived_at = ?2, trashed_at = ?2 WHERE id = ?1",
                params![event.id, at],
            )
            .map_err(sql_error)?;
            return Ok((event_in(tx, &event.id)?, true));
        }
        return Ok((event, true));
    };
    let mut checked = input.clone();
    // The epic is the event's own here; validation would refuse one that has since been trashed.
    checked.epic_id = None;
    let row = validated_event(tx, &checked, series_id)?;
    let meeting_url = normalize_optional(input.meeting_url.clone());
    let mut target = existing.clone();
    target.title = row.title;
    target.description = input.description.clone();
    target.location = input.location.clone();
    target.meeting_url = meeting_url;
    target.all_day = input.all_day;
    target.start_value = row.start;
    target.end_value = row.end;
    target.timezone = row.timezone;
    if !same_rule(
        &target,
        existing.recurrence_rule.as_deref(),
        row.recurrence_rule.as_deref(),
    ) {
        target.recurrence_rule = row.recurrence_rule;
    }
    if participants {
        target.participants = serde_json::from_str(&row.participants_json).unwrap_or_default();
    }
    if deleted != existing.trashed_at.is_some() {
        if deleted {
            target.archived_at = existing
                .archived_at
                .clone()
                .or_else(|| Some(at.to_string()));
            target.trashed_at = Some(at.to_string());
        } else {
            // An event that comes back is shown again, as restoring it from Trash would.
            target.archived_at = None;
            target.trashed_at = None;
        }
    }
    if &target == existing {
        return Ok((target, false));
    }
    tx.execute(
        "UPDATE events SET title = ?2, description = ?3, location = ?4, meeting_url = ?5,
          participants_json = ?6, all_day = ?7, start_value = ?8, end_value = ?9, timezone = ?10,
          recurrence_rule = ?11, archived_at = ?12, trashed_at = ?13, revision = revision + 1,
          updated_at = ?14 WHERE id = ?1",
        params![
            existing.id,
            target.title,
            target.description,
            target.location,
            target.meeting_url,
            serde_json::to_string(&target.participants)
                .map_err(|error| crate::error::Error::Invalid(error.to_string()))?,
            target.all_day,
            target.start_value,
            target.end_value,
            target.timezone,
            target.recurrence_rule,
            target.archived_at,
            target.trashed_at,
            at
        ],
    )
    .map_err(sql_error)?;
    Ok((event_in(tx, &existing.id)?, true))
}

/// Makes the stored series match `target`. `event_id` is the series to rewrite, or `None` to add
/// a new event. `summary` and `reason` go to the event's activity when something changed.
pub(super) fn apply(
    tx: &Transaction<'_>,
    event_id: Option<&str>,
    target: Target<'_>,
    at: &str,
    summary: &str,
    reason: Option<&str>,
) -> Result<Applied> {
    let existing = match event_id {
        Some(id) => event_row(tx, id)?,
        None => None,
    };
    let (input, participants, deleted) = match &target {
        Target::Remote(content) => (
            content.master.clone(),
            // A remote event without attendees says nothing about the people noted in Mosaic.
            existing.is_none() || !content.master.participants.is_empty(),
            false,
        ),
        Target::State(state) => (input_from_state(&state.master), false, state.deleted),
    };
    let (master, mut changed) = upsert_event(
        tx,
        existing.as_ref(),
        None,
        &input,
        participants,
        deleted,
        at,
    )?;
    let mut stale_override = false;
    let mut cancelled = BTreeSet::new();
    let mut overrides = BTreeMap::<String, CreateEvent>::new();
    if master.recurrence_rule.is_some() {
        match &target {
            Target::Remote(content) => {
                for value in &content.excluded {
                    cancelled.insert(sync_occurrence_key(&master, value));
                }
                for item in &content.overrides {
                    let occurrence = sync_override_occurrence(&master, &item.recurrence_key);
                    match (occurrence, item.cancelled) {
                        (Some((key, _)), true) => {
                            cancelled.insert(key);
                        }
                        (None, true) => {
                            cancelled.insert(sync_occurrence_key(&master, &item.recurrence_key));
                        }
                        (Some((key, _)), false) => {
                            let mut event = item.event.clone();
                            event.recurrence_rule = None;
                            overrides.insert(key, event);
                        }
                        (None, false) => stale_override = true,
                    }
                }
            }
            Target::State(state) => {
                cancelled = state.cancelled.clone();
                overrides = state
                    .overrides
                    .iter()
                    .map(|(key, event)| {
                        let mut input = input_from_state(event);
                        input.recurrence_rule = None;
                        (key.clone(), input)
                    })
                    .collect();
            }
        }
        for key in overrides.keys() {
            cancelled.remove(key);
        }
    }
    let stored = series_exceptions(tx, &master.id)?;
    let mut exceptions_changed = false;
    for key in stored.keys() {
        if !cancelled.contains(key) && !overrides.contains_key(key) {
            tx.execute(
                "DELETE FROM event_exceptions WHERE series_id = ?1 AND occurrence_key = ?2",
                params![master.id, key],
            )
            .map_err(sql_error)?;
            exceptions_changed = true;
        }
    }
    for key in &cancelled {
        if stored
            .get(key)
            .is_some_and(|(action, _)| action == "cancelled")
        {
            continue;
        }
        tx.execute(
            "INSERT INTO event_exceptions(series_id, occurrence_key, action, replacement_event_id)
             VALUES (?1, ?2, 'cancelled', NULL)
             ON CONFLICT(series_id, occurrence_key) DO UPDATE SET action = 'cancelled',
               replacement_event_id = NULL",
            params![master.id, key],
        )
        .map_err(sql_error)?;
        exceptions_changed = true;
    }
    for (key, input) in &overrides {
        let current = match stored.get(key) {
            Some((action, Some(id))) if action == "replaced" => event_row(tx, id)?
                .filter(|event| event.series_id.as_deref() == Some(master.id.as_str())),
            _ => None,
        };
        let remote_participants = matches!(target, Target::Remote(_))
            && (current.is_none() || !input.participants.is_empty());
        let (event, written) = upsert_event(
            tx,
            current.as_ref(),
            Some(&master.id),
            input,
            remote_participants,
            false,
            at,
        )?;
        if current.is_none() {
            tx.execute(
                "INSERT INTO event_exceptions(series_id, occurrence_key, action, replacement_event_id)
                 VALUES (?1, ?2, 'replaced', ?3)
                 ON CONFLICT(series_id, occurrence_key) DO UPDATE SET action = 'replaced',
                   replacement_event_id = ?3",
                params![master.id, key, event.id],
            )
            .map_err(sql_error)?;
        }
        exceptions_changed |= written;
    }
    if exceptions_changed {
        retire_replacements(tx, &master.id, at)?;
        if existing.is_some() {
            // As when an occurrence is edited in the planner: holders of the old revision reload.
            tx.execute(
                "UPDATE events SET revision = revision + 1, updated_at = ?2 WHERE id = ?1",
                params![master.id, at],
            )
            .map_err(sql_error)?;
        }
        changed = true;
    }
    let after = event_in(tx, &master.id)?;
    if changed {
        let action = match (&existing, deleted) {
            (None, _) => "imported",
            (Some(before), true) if before.trashed_at.is_none() => "trashed",
            (Some(before), false) if before.trashed_at.is_some() => "restored",
            _ => "updated",
        };
        record_activity_because(
            tx,
            ("event", &after.id),
            at,
            action,
            summary,
            reason,
            existing.as_ref(),
            Some(&after),
        )?;
        bump_store_revision(tx, at)?;
    }
    Ok(Applied {
        event_id: after.id,
        stale_override,
    })
}

/// Moves the event to Trash because it is gone from its remote calendar.
pub(super) fn trash(tx: &Transaction<'_>, event_id: &str, at: &str, reason: &str) -> Result<()> {
    let Some(before) = event_row(tx, event_id)? else {
        return Ok(());
    };
    if before.trashed_at.is_some() {
        return Ok(());
    }
    tx.execute(
        "UPDATE events SET archived_at = COALESCE(archived_at, ?2), trashed_at = ?2,
          revision = revision + 1, updated_at = ?2 WHERE id = ?1",
        params![event_id, at],
    )
    .map_err(sql_error)?;
    let after = event_in(tx, event_id)?;
    record_activity_because(
        tx,
        ("event", event_id),
        at,
        "trashed",
        "Moved event to Trash",
        Some(reason),
        Some(&before),
        Some(&after),
    )?;
    bump_store_revision(tx, at)?;
    Ok(())
}
