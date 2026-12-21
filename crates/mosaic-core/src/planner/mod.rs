//! Independent per-vault planning data. Markdown checkboxes remain note content; this module owns
//! epics, tasks, work sessions and their activity history in `<vault>/.mosaic/planner.sqlite3`.

mod board;
pub use board::{BoardColumn, MAX_COLUMN_LIMIT, status_title};
mod calendar;
mod epics;
mod export;
pub use export::PlannerExportSnapshot;
mod ical;
mod ical_color;
mod recurrence;
mod schema;
mod service;
mod split;
mod sync_apply;
mod sync_store;
mod tasks;
mod todos;

#[cfg(test)]
mod activity_golden;
#[cfg(test)]
mod split_tests;
#[cfg(test)]
mod tests;

use crate::error::{Error, Result};
use chrono::{SecondsFormat, Utc};
use rusqlite::{Connection, OptionalExtension, Transaction, params};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

#[cfg(test)]
pub(crate) use ical::sync_vtimezone_onsets;
pub use ical::{
    IcalImportCandidate, IcalImportPreview, IcalImportResult, OverlayOccurrence, ParsedFeed,
    ical_calendar_color, ical_warnings, overlay_occurrences, validate_ical,
};
pub(crate) use ical::{
    SyncVevent, sync_escaped, sync_expand, sync_exported_rule, sync_folded, sync_local_datetime,
    sync_occurrence_key, sync_occurrence_start, sync_override_occurrence, sync_vevents,
};
pub use service::{PlannerService, PlannerUnavailable};
#[cfg(test)]
pub(crate) use sync_store::{CREATE_GIVEN_UP, CREATE_REFUSED};
pub use sync_store::{
    EventSyncInfo, GUARD_CHANGED, NewSyncAccount, SYNC_CHANGES_REFUSED_PASSES,
    SYNC_CREATE_REFUSED_PASSES, SYNC_LOG_LIMIT, SYNC_RESOLVED_CONFLICT_LIMIT, SYNC_SCHEMA_VERSION,
    SyncAccount, SyncAccountStatus, SyncAction, SyncCalendar, SyncChange, SyncConflict,
    SyncConflictKind, SyncDirection, SyncGuardTrip, SyncLinkState, SyncLogEntry,
    UNSENDABLE_SENTINEL, VAULT_COPY,
};
pub(crate) use sync_store::{Link, LogEntry, PushPlan, ReconcileMode};

pub const SCHEMA_VERSION: i64 = 7;

#[derive(Debug)]
pub struct PlannerStore {
    pub(super) conn: Connection,
    path: Option<PathBuf>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub struct PlannerSummary {
    pub schema_version: i64,
    pub revision: i64,
    pub epics: usize,
    pub tasks: usize,
    pub work_sessions: usize,
    pub events: usize,
    pub is_empty: bool,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub enum TaskStatus {
    New,
    Blocked,
    InProgress,
    InQa,
    Done,
}

impl TaskStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::New => "new",
            Self::Blocked => "blocked",
            Self::InProgress => "in-progress",
            Self::InQa => "in-qa",
            Self::Done => "done",
        }
    }

    fn parse(value: &str) -> Result<Self> {
        match value {
            "new" => Ok(Self::New),
            "blocked" => Ok(Self::Blocked),
            "in-progress" => Ok(Self::InProgress),
            "in-qa" => Ok(Self::InQa),
            "done" => Ok(Self::Done),
            _ => Err(Error::Invalid(format!(
                "unknown planner task status {value:?}"
            ))),
        }
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub enum FutureSessionPolicy {
    Cancel,
    Keep,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub struct Epic {
    pub id: String,
    pub title: String,
    pub description: String,
    pub color: String,
    pub position: i64,
    pub revision: i64,
    pub created_at: String,
    pub updated_at: String,
    pub archived_at: Option<String>,
    pub trashed_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub struct CreateEpic {
    pub title: String,
    pub description: String,
    pub color: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub struct UpdateEpic {
    pub expected_revision: i64,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub color: Option<String>,
    #[serde(default)]
    pub position: Option<i64>,
    /// Put the epic just before this one instead of at `position`; epics are renumbered in the same
    /// transaction when there's no gap left.
    #[serde(default)]
    pub before_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub struct PlannerTask {
    pub id: String,
    pub epic_id: Option<String>,
    pub parent_id: Option<String>,
    pub title: String,
    pub description: String,
    pub status: TaskStatus,
    pub due_date: Option<String>,
    pub estimate_minutes: Option<i64>,
    pub position: i64,
    pub revision: i64,
    pub created_at: String,
    pub updated_at: String,
    pub completed_at: Option<String>,
    pub archived_at: Option<String>,
    pub trashed_at: Option<String>,
    /// When to remind the person about this task: a UTC RFC 3339 instant such as
    /// `2026-12-10T08:00:00Z`, or `None`. The app notifies once when it passes, unless the task is
    /// done, archived or trashed by then.
    pub remind_at: Option<String>,
    /// The tasks this one waits on (their ids, sorted). A blocker stops holding it up once it is
    /// done, archived or in Trash; the Board derives "blocks" from the other tasks' lists.
    #[serde(default)]
    pub blocked_by: Vec<String>,
    /// How a top-level task repeats: `FREQ=DAILY|WEEKLY|MONTHLY|YEARLY` with optional `INTERVAL`,
    /// `BYDAY` (weekly) or one `BYMONTHDAY` (monthly). Completing it creates the next task.
    #[serde(default)]
    pub recurrence_rule: Option<String>,
    /// The task created when this repeating task was completed, so completing it again after
    /// reopening doesn't create a second one.
    #[serde(default)]
    pub repeated_as: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub struct CreateTask {
    #[serde(default)]
    pub epic_id: Option<String>,
    #[serde(default)]
    pub parent_id: Option<String>,
    pub title: String,
    pub description: String,
    pub status: TaskStatus,
    #[serde(default)]
    pub due_date: Option<String>,
    #[serde(default)]
    pub estimate_minutes: Option<i64>,
    /// Repeat rule for a top-level task (see [`PlannerTask::recurrence_rule`]); empty or `None`
    /// for a task that doesn't repeat.
    #[serde(default)]
    pub recurrence_rule: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub struct UpdateTask {
    pub expected_revision: i64,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub due_date: Option<String>,
    pub clear_due_date: bool,
    #[serde(default)]
    pub estimate_minutes: Option<i64>,
    pub clear_estimate: bool,
    /// New repeat rule (top-level tasks only). Use `clear_recurrence` to stop repeating.
    #[serde(default)]
    pub recurrence_rule: Option<String>,
    #[serde(default)]
    pub clear_recurrence: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub struct MoveTask {
    pub expected_revision: i64,
    #[serde(default)]
    pub epic_id: Option<String>,
    #[serde(default)]
    pub parent_id: Option<String>,
    pub status: TaskStatus,
    /// Ignored when `before_id` is set.
    pub position: i64,
    /// Put the task just before this task of the destination column (for a subtask: of its
    /// parent's subtasks, whatever their status) instead of at `position`; they are renumbered in
    /// the same transaction when there's no gap left.
    #[serde(default)]
    pub before_id: Option<String>,
}

/// A custom section in the to-do list. Deleting a section leaves its to-dos unsectioned.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub struct TodoSection {
    pub id: String,
    pub title: String,
    pub position: i64,
    pub revision: i64,
    pub created_at: String,
    pub updated_at: String,
}

/// One line of the to-do list: free text, or a Board task shown with its live title and status.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub struct Todo {
    pub id: String,
    /// The text of a free to-do; empty for one that points at a task.
    pub title: String,
    pub task_id: Option<String>,
    pub position: i64,
    pub revision: i64,
    pub created_at: String,
    pub updated_at: String,
    pub completed_at: Option<String>,
    /// When to remind the person about this to-do (UTC RFC 3339), or `None`. Not fired once ticked.
    pub remind_at: Option<String>,
    /// Custom section this to-do belongs to, or `None` for the default unsectioned "To do" group.
    pub section_id: Option<String>,
}

/// Exactly one of a non-empty `title` (a free to-do) or a `task_id` (a Board task).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub struct CreateTodo {
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub task_id: Option<String>,
    #[serde(default)]
    pub section_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub struct UpdateTodo {
    pub expected_revision: i64,
    /// New text; only for a free to-do.
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub done: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub struct WorkSession {
    pub id: String,
    pub task_id: String,
    pub all_day: bool,
    /// RFC 3339 UTC instant for timed sessions; ISO date for all-day sessions.
    pub start_value: String,
    /// RFC 3339 UTC instant for timed sessions; exclusive ISO date for all-day sessions.
    pub end_value: String,
    pub timezone: String,
    pub state: String,
    pub revision: i64,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub struct PlannerEvent {
    pub id: String,
    pub series_id: Option<String>,
    pub title: String,
    pub description: String,
    pub location: String,
    pub meeting_url: Option<String>,
    pub participants: Vec<String>,
    pub epic_id: Option<String>,
    pub color: Option<String>,
    pub all_day: bool,
    /// RFC 3339 UTC instant for timed events; ISO date for all-day events.
    pub start_value: String,
    /// RFC 3339 UTC instant for timed events; exclusive ISO date for all-day events.
    pub end_value: String,
    pub timezone: String,
    pub recurrence_rule: Option<String>,
    pub revision: i64,
    pub created_at: String,
    pub updated_at: String,
    pub archived_at: Option<String>,
    pub trashed_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub struct CreateEvent {
    pub title: String,
    pub description: String,
    pub location: String,
    #[serde(default)]
    pub meeting_url: Option<String>,
    pub participants: Vec<String>,
    #[serde(default)]
    pub epic_id: Option<String>,
    #[serde(default)]
    pub color: Option<String>,
    pub all_day: bool,
    pub start_value: String,
    pub end_value: String,
    pub timezone: String,
    #[serde(default)]
    pub recurrence_rule: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub struct UpdateEvent {
    pub expected_revision: i64,
    pub title: String,
    pub description: String,
    pub location: String,
    #[serde(default)]
    pub meeting_url: Option<String>,
    pub participants: Vec<String>,
    #[serde(default)]
    pub epic_id: Option<String>,
    #[serde(default)]
    pub color: Option<String>,
    pub all_day: bool,
    pub start_value: String,
    pub end_value: String,
    pub timezone: String,
    #[serde(default)]
    pub recurrence_rule: Option<String>,
}

/// How much of a recurring series a change to one of its occurrences covers: that `occurrence`
/// only, or it and every later one (`following`, "This and following events").
#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub enum OccurrenceScope {
    #[default]
    Occurrence,
    Following,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub struct EventOccurrence {
    pub event_id: String,
    pub series_id: String,
    pub occurrence_key: String,
    pub title: String,
    pub description: String,
    pub location: String,
    pub meeting_url: Option<String>,
    pub participants: Vec<String>,
    pub epic_id: Option<String>,
    pub color: Option<String>,
    pub all_day: bool,
    pub start_value: String,
    pub end_value: String,
    pub timezone: String,
    pub recurring: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub struct CalendarWorkSession {
    pub session: WorkSession,
    pub task_title: String,
    pub task_status: TaskStatus,
    pub epic_id: Option<String>,
    pub color: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub struct DueMarker {
    pub task_id: String,
    pub title: String,
    pub date: String,
    pub status: TaskStatus,
    pub epic_id: Option<String>,
    pub color: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub struct DayWorkload {
    pub date: String,
    pub minutes: i64,
}

/// The days a task's planned work sessions cover, for the Board's timeline: each session is placed on
/// the days of its own timezone (an all-day session's end is exclusive), then the earliest and latest
/// are kept. Cancelled sessions don't count.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub struct TaskSpan {
    pub task_id: String,
    /// ISO date of the first day with a planned session.
    pub first_day: String,
    /// ISO date of the last day with a planned session (inclusive).
    pub last_day: String,
    pub sessions: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub struct CalendarRange {
    pub from: String,
    pub to: String,
    pub events: Vec<EventOccurrence>,
    pub work_sessions: Vec<CalendarWorkSession>,
    pub due_markers: Vec<DueMarker>,
    pub unscheduled_tasks: Vec<PlannerTask>,
    pub workload: Vec<DayWorkload>,
    /// Events that exist but could not be shown in this range, and why.
    #[serde(default)]
    pub skipped: Vec<SkippedEvent>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub struct SkippedEvent {
    pub event_id: String,
    pub title: String,
    pub reason: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub struct CreateWorkSession {
    pub task_id: String,
    pub all_day: bool,
    pub start_value: String,
    pub end_value: String,
    pub timezone: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub struct UpdateWorkSession {
    pub expected_revision: i64,
    pub all_day: bool,
    pub start_value: String,
    pub end_value: String,
    pub timezone: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub struct ActivityEntry {
    pub id: i64,
    pub entity_kind: String,
    pub entity_id: String,
    /// When the change happened: UTC, RFC 3339 with milliseconds.
    pub occurred_at: String,
    /// Machine-readable kind: `created`, `updated`, `moved`, `completed`, `reopened`,
    /// `archived`, `restored`, `trashed`, `cancelled`, …
    pub action: String,
    /// One self-contained sentence saying what happened.
    pub summary: String,
    /// Who made the change: `app` (a person), `cli`, `agent` (an AI over MCP) or `external`.
    /// `None` for entries written before this was recorded.
    pub source: Option<String>,
    /// The agent's name (the MCP client, e.g. `claude-code`), when known.
    pub actor: Option<String>,
    /// Why this happened when it was a consequence of another change, e.g. a session cancelled
    /// because its task was completed.
    pub reason: Option<String>,
    /// Every field that changed, with its old and new value (`from` is `null` for a field that
    /// was unset, `to` is `null` when it was cleared). Empty when only the snapshots exist and
    /// nothing differs; derived from the snapshots for entries written before this existed.
    pub changes: Vec<ActivityChange>,
    /// The whole record before the change (`null` for creation).
    #[cfg_attr(feature = "specta", specta(type = Option<specta_typescript::Unknown>))]
    pub before: Option<serde_json::Value>,
    /// The whole record after the change.
    #[cfg_attr(feature = "specta", specta(type = Option<specta_typescript::Unknown>))]
    pub after: Option<serde_json::Value>,
    /// The entry as one plain-text line: see [`ActivityEntry::to_text`].
    pub text: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub struct ActivityChange {
    pub field: String,
    #[cfg_attr(feature = "specta", specta(type = Option<specta_typescript::Unknown>))]
    pub from: Option<serde_json::Value>,
    #[cfg_attr(feature = "specta", specta(type = Option<specta_typescript::Unknown>))]
    pub to: Option<serde_json::Value>,
}

/// Bookkeeping that changes on every edit and says nothing a reader needs.
const NOISY_FIELDS: [&str; 2] = ["revision", "updated_at"];

/// The fields that differ between two snapshots, in alphabetical field order (stable).
pub(super) fn diff_snapshots(
    before: Option<&serde_json::Value>,
    after: Option<&serde_json::Value>,
) -> Vec<ActivityChange> {
    let (Some(serde_json::Value::Object(before)), Some(serde_json::Value::Object(after))) =
        (before, after)
    else {
        return Vec::new();
    };
    let keys = after
        .keys()
        .chain(before.keys().filter(|key| !after.contains_key(*key)));
    keys.filter(|key| !NOISY_FIELDS.contains(&key.as_str()))
        .filter_map(|key| {
            let (from, to) = (before.get(key), after.get(key));
            (from != to).then(|| ActivityChange {
                field: key.clone(),
                from: from.filter(|v| !v.is_null()).cloned(),
                to: to.filter(|v| !v.is_null()).cloned(),
            })
        })
        .collect()
}

fn short_value(value: &Option<serde_json::Value>) -> String {
    match value {
        None => "none".into(),
        Some(serde_json::Value::String(text)) => {
            let text = text.replace('\n', " ");
            if text.chars().count() > 60 {
                format!("\"{}…\"", text.chars().take(60).collect::<String>())
            } else {
                format!("\"{text}\"")
            }
        }
        Some(other) => other.to_string(),
    }
}

impl ActivityEntry {
    /// One line a person or an AI can read without the JSON:
    /// `2026-11-05T10:00:00.000Z | agent:claude-code | task 1234 | moved | Moved task from … |
    /// status: "new" -> "in-progress" | reason: …`. Entries from before the actor was recorded
    /// say `unknown`.
    pub fn to_text(&self) -> String {
        let who = match (self.source.as_deref(), self.actor.as_deref()) {
            (Some(source), Some(actor)) => format!("{source}:{actor}"),
            (Some(source), None) => source.to_string(),
            (None, _) => "unknown".to_string(),
        };
        let mut line = format!(
            "{} | {who} | {} {} | {} | {}",
            self.occurred_at, self.entity_kind, self.entity_id, self.action, self.summary
        );
        if !self.changes.is_empty() {
            let changes: Vec<String> = self
                .changes
                .iter()
                .map(|c| {
                    format!(
                        "{}: {} -> {}",
                        c.field,
                        short_value(&c.from),
                        short_value(&c.to)
                    )
                })
                .collect();
            line.push_str(&format!(" | {}", changes.join("; ")));
        }
        if let Some(reason) = &self.reason {
            line.push_str(&format!(" | reason: {reason}"));
        }
        line
    }
}

impl PlannerStore {
    pub fn open(vault_root: &Path) -> Result<Self> {
        let (conn, path) = schema::open(vault_root)?;
        sync_store::restore_triggers(&conn)?;
        Ok(Self {
            conn,
            path: Some(path),
        })
    }

    /// [`PlannerStore::open`] of a vault whose `.mosaic` folder is already there, making no
    /// folder above it: a restore's staging that a stopped process removed stays removed.
    pub(crate) fn open_existing(vault_root: &Path) -> Result<Self> {
        let (conn, path) = schema::open_existing(vault_root)?;
        Ok(Self {
            conn,
            path: Some(path),
        })
    }

    pub fn in_memory() -> Result<Self> {
        Ok(Self {
            conn: schema::in_memory()?,
            path: None,
        })
    }

    pub fn path(&self) -> Option<&Path> {
        self.path.as_deref()
    }

    pub fn restore_last_backup(vault_root: &Path) -> Result<PathBuf> {
        schema::restore_last_backup(vault_root)
    }

    pub fn summary(&self) -> Result<PlannerSummary> {
        let (schema_version, revision): (i64, i64) = self
            .conn
            .query_row(
                "SELECT schema_version, revision FROM planner_meta WHERE id = 1",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .map_err(sql_error)?;
        let epics = count(&self.conn, "epics")?;
        let tasks = count(&self.conn, "tasks")?;
        let work_sessions = count(&self.conn, "work_sessions")?;
        let events = count(&self.conn, "events")?;
        Ok(PlannerSummary {
            schema_version,
            revision,
            epics,
            tasks,
            work_sessions,
            events,
            is_empty: epics == 0 && tasks == 0 && work_sessions == 0 && events == 0,
        })
    }

    /// Records who is making changes through this store from now on.
    pub fn set_activity_context(&self, source: &str, actor: Option<&str>) -> Result<()> {
        self.conn
            .execute(
                "UPDATE activity_context SET source = ?1, actor = ?2 WHERE id = 1",
                params![source, actor],
            )
            .map(drop)
            .map_err(sql_error)
    }

    pub fn activity(&self, entity_kind: &str, entity_id: &str) -> Result<Vec<ActivityEntry>> {
        let mut stmt = self
            .conn
            .prepare(&format!(
                "{ACTIVITY_SELECT} WHERE entity_kind = ?1 AND entity_id = ?2 ORDER BY id"
            ))
            .map_err(sql_error)?;
        stmt.query_map(params![entity_kind, entity_id], activity_row)
            .map_err(sql_error)?
            .collect::<std::result::Result<_, _>>()
            .map_err(sql_error)
    }

    /// Activity newest first, at most `limit` entries with an id below `before_id`: the whole
    /// planner's, one kind's (`entity_kind`), or one item's (`entity_kind` and `entity_id`).
    pub fn activity_page(
        &self,
        entity_kind: Option<&str>,
        entity_id: Option<&str>,
        before_id: Option<i64>,
        limit: usize,
    ) -> Result<Vec<ActivityEntry>> {
        if entity_id.is_some() && entity_kind.is_none() {
            return Err(Error::Invalid(
                "an activity entity_id needs its entity_kind".into(),
            ));
        }
        let mut stmt = self
            .conn
            .prepare(&format!(
                "{ACTIVITY_SELECT} WHERE {} ORDER BY id DESC LIMIT ?4",
                activity_filter(entity_kind.is_some(), entity_id.is_some())
            ))
            .map_err(sql_error)?;
        let limit = i64::try_from(limit).unwrap_or(i64::MAX);
        stmt.query_map(
            params![entity_kind, entity_id, before_id.unwrap_or(i64::MAX), limit],
            activity_row,
        )
        .map_err(sql_error)?
        .collect::<std::result::Result<_, _>>()
        .map_err(sql_error)
    }
}

/// One `WHERE` per filter shape (`?1` kind, `?2` id, `?3` the id to page below): with
/// `?1 IS NULL OR …` SQLite can't use `activity_entity`, and one item's history scanned the whole
/// table from the newest entry.
fn activity_filter(kind: bool, id: bool) -> &'static str {
    match (kind, id) {
        (true, true) => "entity_kind = ?1 AND entity_id = ?2 AND id < ?3 AND ?1 = ?1 AND ?2 = ?2",
        (true, false) => "entity_kind = ?1 AND id < ?3 AND ?2 IS NULL",
        (false, _) => "id < ?3 AND ?1 IS NULL AND ?2 IS NULL",
    }
}

pub(super) const ACTIVITY_SELECT: &str = "SELECT id, entity_kind, entity_id, occurred_at, action,
    summary, before_json, after_json, source, actor, reason, changes_json FROM activity";

pub(super) fn activity_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<ActivityEntry> {
    let before: Option<String> = row.get(6)?;
    let after: Option<String> = row.get(7)?;
    let changes: Option<String> = row.get(11)?;
    let before: Option<serde_json::Value> =
        before.and_then(|value| serde_json::from_str(&value).ok());
    let after: Option<serde_json::Value> =
        after.and_then(|value| serde_json::from_str(&value).ok());
    // Entries from before changes were stored get them from their snapshots.
    let changes = changes
        .and_then(|value| serde_json::from_str(&value).ok())
        .unwrap_or_else(|| diff_snapshots(before.as_ref(), after.as_ref()));
    let mut entry = ActivityEntry {
        id: row.get(0)?,
        entity_kind: row.get(1)?,
        entity_id: row.get(2)?,
        occurred_at: row.get(3)?,
        action: row.get(4)?,
        summary: row.get(5)?,
        source: row.get(8)?,
        actor: row.get(9)?,
        reason: row.get(10)?,
        changes,
        before,
        after,
        text: String::new(),
    };
    entry.text = entry.to_text();
    Ok(entry)
}

impl PlannerService {
    pub fn summary(&self) -> Result<PlannerSummary> {
        self.store()?.summary()
    }

    pub fn activity(&self, entity_kind: &str, entity_id: &str) -> Result<Vec<ActivityEntry>> {
        self.store()?.activity(entity_kind, entity_id)
    }

    pub fn activity_page(
        &self,
        entity_kind: Option<&str>,
        entity_id: Option<&str>,
        before_id: Option<i64>,
        limit: usize,
    ) -> Result<Vec<ActivityEntry>> {
        self.store()?
            .activity_page(entity_kind, entity_id, before_id, limit)
    }
}

pub(super) fn now() -> String {
    Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true)
}

/// Opens a write transaction that takes SQLite's write lock up front (`BEGIN IMMEDIATE`). The
/// app and `mosaic mcp` share the planner database: a deferred transaction that reads first and
/// then writes fails with SQLITE_BUSY at once when the other side wrote in between, whereas
/// taking the lock at BEGIN lets the connection's busy timeout wait for the other writer.
pub(super) fn write_transaction(conn: &mut Connection) -> Result<Transaction<'_>> {
    conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .map_err(sql_error)
}

pub(super) fn sql_error(error: rusqlite::Error) -> Error {
    if matches!(
        error.sqlite_error_code(),
        Some(rusqlite::ErrorCode::DatabaseCorrupt | rusqlite::ErrorCode::NotADatabase)
    ) {
        return Error::Planner {
            code: crate::error::ErrorCode::PlannerCorrupt,
            message: error.to_string(),
        };
    }
    Error::Io {
        path: "planner".into(),
        source: std::io::Error::other(error.to_string()),
    }
}

pub(super) fn count(conn: &Connection, table: &str) -> Result<usize> {
    let sql = match table {
        "epics" => "SELECT COUNT(*) FROM epics",
        "tasks" => "SELECT COUNT(*) FROM tasks",
        "work_sessions" => "SELECT COUNT(*) FROM work_sessions",
        "events" => "SELECT COUNT(*) FROM events",
        _ => return Err(Error::Invalid(format!("unknown planner table {table}"))),
    };
    conn.query_row(sql, [], |row| row.get::<_, i64>(0))
        .map(|value| value as usize)
        .map_err(sql_error)
}

pub(super) fn store_revision(conn: &Connection) -> Result<i64> {
    conn.query_row(
        "SELECT revision FROM planner_meta WHERE id = 1",
        [],
        |row| row.get(0),
    )
    .map_err(sql_error)
}

pub(super) fn bump_store_revision(tx: &Transaction<'_>, at: &str) -> Result<i64> {
    tx.execute(
        "UPDATE planner_meta SET revision = revision + 1, updated_at = ?1 WHERE id = 1",
        [at],
    )
    .map_err(sql_error)?;
    store_revision(tx)
}

pub(super) fn record_activity<T: serde::Serialize + ?Sized>(
    tx: &Transaction<'_>,
    entity: (&str, &str),
    at: &str,
    action: &str,
    summary: &str,
    before: Option<&T>,
    after: Option<&T>,
) -> Result<()> {
    record_activity_because(tx, entity, at, action, summary, None, before, after)
}

/// Appends an activity entry stamped with who is acting (see `set_activity_context`) and the
/// field-level changes between the snapshots. `reason` explains a consequence of another change.
#[allow(clippy::too_many_arguments)]
pub(super) fn record_activity_because<T: serde::Serialize + ?Sized>(
    tx: &Transaction<'_>,
    entity: (&str, &str),
    at: &str,
    action: &str,
    summary: &str,
    reason: Option<&str>,
    before: Option<&T>,
    after: Option<&T>,
) -> Result<()> {
    let (entity_kind, entity_id) = entity;
    let json = |e: serde_json::Error| Error::Invalid(e.to_string());
    // Snapshots of what changed, serialized here so callers pass the records themselves.
    let before = before.map(serde_json::to_value).transpose().map_err(json)?;
    let after = after.map(serde_json::to_value).transpose().map_err(json)?;
    let changes =
        serde_json::to_string(&diff_snapshots(before.as_ref(), after.as_ref())).map_err(json)?;
    let before = before
        .map(|value| serde_json::to_string(&value))
        .transpose()
        .map_err(json)?;
    let after = after
        .map(|value| serde_json::to_string(&value))
        .transpose()
        .map_err(json)?;
    tx.execute(
        "INSERT INTO activity(entity_kind, entity_id, occurred_at, action, summary, before_json,
                              after_json, source, actor, reason, changes_json)
         SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, source, actor, ?8, ?9 FROM activity_context",
        params![
            entity_kind,
            entity_id,
            at,
            action,
            summary,
            before,
            after,
            reason,
            changes
        ],
    )
    .map_err(sql_error)?;
    Ok(())
}

pub(super) fn current_revision(tx: &Transaction<'_>, table: &str, id: &str) -> Result<Option<i64>> {
    let sql = match table {
        "epics" => "SELECT revision FROM epics WHERE id = ?1",
        "tasks" => "SELECT revision FROM tasks WHERE id = ?1",
        "work_sessions" => "SELECT revision FROM work_sessions WHERE id = ?1",
        "events" => "SELECT revision FROM events WHERE id = ?1",
        "todos" => "SELECT revision FROM todos WHERE id = ?1",
        "todo_sections" => "SELECT revision FROM todo_sections WHERE id = ?1",
        _ => return Err(Error::Invalid(format!("unknown planner table {table}"))),
    };
    tx.query_row(sql, [id], |row| row.get(0))
        .optional()
        .map_err(sql_error)
}

pub(super) fn expect_revision(
    tx: &Transaction<'_>,
    table: &str,
    id: &str,
    expected: i64,
) -> Result<()> {
    match current_revision(tx, table, id)? {
        None => Err(Error::NotFound(format!("planner {table}/{id}"))),
        Some(current) if current != expected => Err(Error::Conflict {
            path: format!("planner/{table}/{id}"),
            current_hash: current.to_string(),
        }),
        Some(_) => Ok(()),
    }
}

/// A reminder time as stored: any RFC 3339 instant (with an offset) becomes UTC to the second,
/// e.g. `2026-12-10T09:00:00+01:00` is stored as `2026-12-10T08:00:00Z`.
pub(super) fn normalize_remind_at(value: &str) -> Result<String> {
    chrono::DateTime::parse_from_rfc3339(value.trim())
        .map(|instant| {
            instant
                .with_timezone(&Utc)
                .to_rfc3339_opts(SecondsFormat::Secs, true)
        })
        .map_err(|_| {
            Error::Invalid(format!(
                "{value:?} isn't a reminder time like 2026-12-10T08:00:00Z"
            ))
        })
}

pub(super) fn required_title(title: &str, kind: &str) -> Result<String> {
    let title = title.trim();
    if title.is_empty() {
        Err(Error::Invalid(format!("{kind} title cannot be empty")))
    } else {
        Ok(title.to_string())
    }
}
