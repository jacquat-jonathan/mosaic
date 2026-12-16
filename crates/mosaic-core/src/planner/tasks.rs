use super::recurrence::{next_occurrence, normalize_task_rule};
use super::service::PlannerService;
use super::{
    CreateTask, FutureSessionPolicy, MoveTask, PlannerStore, PlannerTask, TaskStatus, UpdateTask,
    bump_store_revision, expect_revision, normalize_remind_at, now, record_activity,
    record_activity_because, required_title, sql_error,
};
use crate::error::{Error, Result};
use chrono::NaiveDate;
use rusqlite::{Connection, OptionalExtension, Row, Transaction, params};
use std::collections::HashMap;

/// The columns `row_to_task` reads, in order. `blocked_by` comes from `task_dependencies` (a
/// comma-separated list; ids are UUIDs).
pub(super) const TASK_COLUMNS: &str = "id, epic_id, parent_id, title, description, status,
    due_date, estimate_minutes, position, revision, created_at, updated_at, completed_at,
    archived_at, trashed_at, remind_at, recurrence_rule, repeated_as,
    (SELECT GROUP_CONCAT(blocked_by) FROM task_dependencies
     WHERE task_dependencies.task_id = tasks.id)";

pub(super) fn row_to_task(row: &Row<'_>) -> rusqlite::Result<PlannerTask> {
    let status: String = row.get(5)?;
    let blocked_by: Option<String> = row.get(18)?;
    let mut blocked_by: Vec<String> = blocked_by
        .map(|ids| ids.split(',').map(str::to_string).collect())
        .unwrap_or_default();
    blocked_by.sort();
    Ok(PlannerTask {
        id: row.get(0)?,
        epic_id: row.get(1)?,
        parent_id: row.get(2)?,
        title: row.get(3)?,
        description: row.get(4)?,
        status: TaskStatus::parse(&status).map_err(|error| {
            rusqlite::Error::FromSqlConversionFailure(
                5,
                rusqlite::types::Type::Text,
                Box::new(std::io::Error::other(error.to_string())),
            )
        })?,
        due_date: row.get(6)?,
        estimate_minutes: row.get(7)?,
        position: row.get(8)?,
        revision: row.get(9)?,
        created_at: row.get(10)?,
        updated_at: row.get(11)?,
        completed_at: row.get(12)?,
        archived_at: row.get(13)?,
        trashed_at: row.get(14)?,
        remind_at: row.get(15)?,
        recurrence_rule: row.get(16)?,
        repeated_as: row.get(17)?,
        blocked_by,
    })
}

pub(super) fn task_in(conn: &Connection, id: &str) -> Result<PlannerTask> {
    conn.query_row(
        &format!("SELECT {TASK_COLUMNS} FROM tasks WHERE id = ?1"),
        [id],
        row_to_task,
    )
    .map_err(|error| match error {
        rusqlite::Error::QueryReturnedNoRows => Error::NotFound(format!("planner task/{id}")),
        other => sql_error(other),
    })
}

fn validate_due_date(value: Option<String>) -> Result<Option<String>> {
    value
        .map(|date| {
            NaiveDate::parse_from_str(date.trim(), "%Y-%m-%d")
                .map(|parsed| parsed.to_string())
                .map_err(|_| Error::Invalid(format!("{date:?} isn't a date like 2026-10-13")))
        })
        .transpose()
}

fn validate_estimate(value: Option<i64>) -> Result<Option<i64>> {
    match value {
        Some(minutes) if minutes < 0 => {
            Err(Error::Invalid("task estimate cannot be negative".into()))
        }
        other => Ok(other),
    }
}

fn status_label(status: TaskStatus) -> &'static str {
    match status {
        TaskStatus::New => "New",
        TaskStatus::Blocked => "Blocked",
        TaskStatus::InProgress => "In progress",
        TaskStatus::InQa => "In QA",
        TaskStatus::Done => "Done",
    }
}

fn ensure_epic(tx: &Transaction<'_>, epic_id: Option<&str>) -> Result<()> {
    let Some(epic_id) = epic_id else {
        return Ok(());
    };
    let exists = tx
        .query_row(
            "SELECT 1 FROM epics WHERE id = ?1 AND trashed_at IS NULL",
            [epic_id],
            |_| Ok(()),
        )
        .optional()
        .map_err(sql_error)?
        .is_some();
    if exists {
        Ok(())
    } else {
        Err(Error::NotFound(format!("planner epic/{epic_id}")))
    }
}

fn next_position(
    tx: &Transaction<'_>,
    epic_id: Option<&str>,
    parent_id: Option<&str>,
    status: TaskStatus,
) -> Result<i64> {
    tx.query_row(
        // Subtasks share one list under their parent, whatever their status.
        "SELECT COALESCE(MAX(position), 0) + 1024 FROM tasks
         WHERE epic_id IS ?1 AND parent_id IS ?2 AND (?2 IS NOT NULL OR status = ?3)",
        params![epic_id, parent_id, status.as_str()],
        |row| row.get(0),
    )
    .map_err(sql_error)
}

/// Positions stay well inside what SQLite and JavaScript hold exactly, so `MAX(position) + 1024`
/// can't overflow.
pub(super) const MAX_POSITION: i64 = 1 << 52;

pub(super) fn validate_position(position: i64) -> Result<i64> {
    if position.unsigned_abs() > MAX_POSITION.unsigned_abs() {
        Err(Error::Invalid(format!(
            "position must be between -{MAX_POSITION} and {MAX_POSITION}"
        )))
    } else {
        Ok(position)
    }
}

/// Where to put an item just before `before_id` among `siblings` (id and position, in order, without
/// the item itself): the new position, and the siblings whose position has to change because no
/// gap was left.
pub(super) fn place_before(
    siblings: &[(String, i64)],
    before_id: &str,
) -> Result<(i64, Vec<(String, i64)>)> {
    let index = siblings
        .iter()
        .position(|(id, _)| id == before_id)
        .ok_or_else(|| {
            Error::Invalid(format!(
                "{before_id} isn't in the destination to place this before"
            ))
        })?;
    let next = siblings[index].1;
    let position = match index.checked_sub(1).map(|previous| siblings[previous].1) {
        None => next.checked_sub(1024),
        Some(previous) if next - previous > 1 => Some(previous + (next - previous) / 2),
        Some(_) => None,
    };
    if let Some(position) = position.filter(|position| validate_position(*position).is_ok()) {
        return Ok((position, Vec::new()));
    }
    let renumbered = siblings
        .iter()
        .enumerate()
        .map(|(at, (id, _))| {
            let slot = if at < index { at } else { at + 1 };
            (id.clone(), (slot as i64 + 1) * 1024)
        })
        .zip(siblings)
        .filter(|((_, new), (_, old))| new != old)
        .map(|(changed, _)| changed)
        .collect();
    Ok(((index as i64 + 1) * 1024, renumbered))
}

fn descendant_ids(tx: &Transaction<'_>, id: &str) -> Result<Vec<String>> {
    let mut stmt = tx
        .prepare(
            "WITH RECURSIVE descendants(id) AS (
                SELECT id FROM tasks WHERE parent_id = ?1
                UNION ALL
                SELECT tasks.id FROM tasks JOIN descendants ON tasks.parent_id = descendants.id
             ) SELECT id FROM descendants",
        )
        .map_err(sql_error)?;
    stmt.query_map([id], |row| row.get(0))
        .map_err(sql_error)?
        .collect::<std::result::Result<_, _>>()
        .map_err(sql_error)
}

/// Every task in epic `epic_id`, with the sub-tasks under them (whatever epic those name).
pub(super) fn epic_task_ids(tx: &Transaction<'_>, epic_id: &str) -> Result<Vec<String>> {
    let mut stmt = tx
        .prepare(
            "WITH RECURSIVE in_epic(id) AS (
                SELECT id FROM tasks WHERE epic_id = ?1
                UNION
                SELECT tasks.id FROM tasks JOIN in_epic ON tasks.parent_id = in_epic.id
             ) SELECT id FROM in_epic ORDER BY id",
        )
        .map_err(sql_error)?;
    stmt.query_map([epic_id], |row| row.get(0))
        .map_err(sql_error)?
        .collect::<std::result::Result<_, _>>()
        .map_err(sql_error)
}

/// Tasks hidden from active planning: `archived_tree` holds every task that is archived, sits in
/// an archived epic or under an archived task, and `trashed_tree` the same for trash.
const HIDDEN_TASK_TREES: &str = "WITH RECURSIVE
     archived_tree(id) AS (
         SELECT tasks.id FROM tasks
         LEFT JOIN epics ON epics.id = tasks.epic_id
         WHERE tasks.archived_at IS NOT NULL OR epics.archived_at IS NOT NULL
         UNION
         SELECT child.id FROM tasks child
         JOIN archived_tree parent ON child.parent_id = parent.id
     ),
     trashed_tree(id) AS (
         SELECT tasks.id FROM tasks
         LEFT JOIN epics ON epics.id = tasks.epic_id
         WHERE tasks.trashed_at IS NOT NULL OR epics.trashed_at IS NOT NULL
         UNION
         SELECT child.id FROM tasks child
         JOIN trashed_tree parent ON child.parent_id = parent.id
     )";

/// Whether `list_tasks(false, false)` leaves this task out because it, a parent task or its
/// epic is archived or trashed.
pub(super) fn hidden_from_planning(conn: &Connection, id: &str) -> Result<bool> {
    conn.query_row(
        &format!(
            "{HIDDEN_TASK_TREES}
             SELECT ?1 IN (SELECT id FROM archived_tree) OR ?1 IN (SELECT id FROM trashed_tree)"
        ),
        [id],
        |row| row.get(0),
    )
    .map_err(sql_error)
}

/// Refuses a destination that active planning hides, so a created or moved task doesn't
/// silently drop off the Board and calendar together with its work sessions. Call it after
/// `ensure_epic` and after checking that the parent exists.
fn ensure_planning_destination(
    tx: &Transaction<'_>,
    epic_id: Option<&str>,
    parent_id: Option<&str>,
) -> Result<()> {
    if let Some(epic_id) = epic_id {
        let archived: bool = tx
            .query_row(
                "SELECT archived_at IS NOT NULL FROM epics WHERE id = ?1",
                [epic_id],
                |row| row.get(0),
            )
            .map_err(sql_error)?;
        if archived {
            return Err(Error::Invalid(
                "cannot put a task in an archived epic; restore the epic first".into(),
            ));
        }
    }
    if let Some(parent_id) = parent_id
        && hidden_from_planning(tx, parent_id)?
    {
        return Err(Error::Invalid(
            "cannot put a task under a task that is archived or trashed, or sits under one; \
             restore that task first"
                .into(),
        ));
    }
    Ok(())
}

/// Refuses changing a task that is archived or in Trash, or sits under a task that is: it is out of
/// planning, and the Board shows it read-only until that task is restored. Lifecycle changes
/// (archive, restore, trash) don't ask this. A task in an archived epic stays editable: archiving
/// an epic leaves its tasks untouched.
fn ensure_editable(tx: &Transaction<'_>, id: &str) -> Result<()> {
    let hidden: bool = tx
        .query_row(
            "WITH RECURSIVE up(id, parent_id, hidden) AS (
                 SELECT id, parent_id, archived_at IS NOT NULL OR trashed_at IS NOT NULL
                 FROM tasks WHERE id = ?1
                 UNION
                 SELECT tasks.id, tasks.parent_id,
                        tasks.archived_at IS NOT NULL OR tasks.trashed_at IS NOT NULL
                 FROM tasks JOIN up ON tasks.id = up.parent_id
             ) SELECT COALESCE(MAX(hidden), 0) FROM up",
            [id],
            |row| row.get(0),
        )
        .map_err(sql_error)?;
    if hidden {
        return Err(Error::Invalid(
            "this task is archived or in Trash, or sits under a task that is; restore that task \
             first"
                .into(),
        ));
    }
    Ok(())
}

/// Restoring a task whose epic or parent task is still archived or trashed would leave it hidden
/// from planning, and no longer archived so it couldn't be moved to Trash either: refuse it, as
/// `ensure_planning_destination` refuses putting a task there.
fn ensure_restorable(tx: &Transaction<'_>, task: &PlannerTask) -> Result<()> {
    if let Some(epic_id) = task.epic_id.as_deref() {
        let hidden: Option<bool> = tx
            .query_row(
                "SELECT archived_at IS NOT NULL OR trashed_at IS NOT NULL FROM epics WHERE id = ?1",
                [epic_id],
                |row| row.get(0),
            )
            .optional()
            .map_err(sql_error)?;
        if hidden.unwrap_or(false) {
            return Err(Error::Invalid(
                "cannot restore a task whose epic is archived or trashed; restore the epic first"
                    .into(),
            ));
        }
    }
    if let Some(parent_id) = task.parent_id.as_deref()
        && hidden_from_planning(tx, parent_id)?
    {
        return Err(Error::Invalid(
            "cannot restore a task whose parent task is archived or trashed, or sits under one; \
             restore that task first"
                .into(),
        ));
    }
    Ok(())
}

impl PlannerStore {
    pub fn list_tasks(
        &self,
        include_archived: bool,
        include_trashed: bool,
    ) -> Result<Vec<PlannerTask>> {
        let mut stmt = self
            .conn
            .prepare(&format!(
                "{HIDDEN_TASK_TREES}
                 SELECT {TASK_COLUMNS}
                 FROM tasks
                 -- Trash keeps `archived_at`, so the archived filter covers only what isn't trashed.
                 WHERE (?1 OR id NOT IN (SELECT id FROM archived_tree)
                        OR id IN (SELECT id FROM trashed_tree))
                   AND (?2 OR id NOT IN (SELECT id FROM trashed_tree))
                 ORDER BY COALESCE(epic_id, ''), COALESCE(parent_id, ''), status, position, id"
            ))
            .map_err(sql_error)?;
        stmt.query_map(params![include_archived, include_trashed], row_to_task)
            .map_err(sql_error)?
            .collect::<std::result::Result<_, _>>()
            .map_err(sql_error)
    }

    pub fn create_task(&mut self, input: CreateTask) -> Result<PlannerTask> {
        let title = required_title(&input.title, "task")?;
        let due_date = validate_due_date(input.due_date)?;
        let estimate_minutes = validate_estimate(input.estimate_minutes)?;
        let recurrence_rule = validate_repeat(input.recurrence_rule.as_deref())?;
        if recurrence_rule.is_some() && input.parent_id.is_some() {
            return Err(Error::Invalid(ONLY_TOP_LEVEL_REPEATS.into()));
        }
        let id = uuid::Uuid::new_v4().to_string();
        let at = now();
        let tx = super::write_transaction(&mut self.conn)?;
        ensure_epic(&tx, input.epic_id.as_deref())?;
        if let Some(parent_id) = input.parent_id.as_deref() {
            let parent = task_in(&tx, parent_id)?;
            if parent.epic_id != input.epic_id {
                return Err(Error::Invalid(
                    "a subtask must belong to the same epic as its parent".into(),
                ));
            }
        }
        ensure_planning_destination(&tx, input.epic_id.as_deref(), input.parent_id.as_deref())?;
        let position = next_position(
            &tx,
            input.epic_id.as_deref(),
            input.parent_id.as_deref(),
            input.status,
        )?;
        let completed_at = (input.status == TaskStatus::Done).then_some(at.clone());
        tx.execute(
            "INSERT INTO tasks(id, epic_id, parent_id, title, description, status, due_date,
                               estimate_minutes, position, revision, created_at, updated_at, completed_at,
                               recurrence_rule)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, 1, ?10, ?10, ?11, ?12)",
            params![
                id,
                input.epic_id,
                input.parent_id,
                title,
                input.description,
                input.status.as_str(),
                due_date,
                estimate_minutes,
                position,
                at,
                completed_at,
                recurrence_rule
            ],
        )
        .map_err(sql_error)?;
        let task = task_in(&tx, &id)?;
        record_activity(
            &tx,
            ("task", &id),
            &at,
            "created",
            &format!("Created task {:?}", task.title),
            None,
            Some(serde_json::to_value(&task).unwrap()),
        )?;
        bump_store_revision(&tx, &at)?;
        tx.commit().map_err(sql_error)?;
        Ok(task)
    }

    pub fn update_task(&mut self, id: &str, input: UpdateTask) -> Result<PlannerTask> {
        let tx = super::write_transaction(&mut self.conn)?;
        expect_revision(&tx, "tasks", id, input.expected_revision)?;
        ensure_editable(&tx, id)?;
        let before = task_in(&tx, id)?;
        let title = match input.title {
            Some(title) => required_title(&title, "task")?,
            None => before.title.clone(),
        };
        let due_date = match (input.due_date, input.clear_due_date) {
            (Some(value), _) => validate_due_date(Some(value))?,
            (None, true) => None,
            (None, false) => before.due_date.clone(),
        };
        let estimate_minutes = match (input.estimate_minutes, input.clear_estimate) {
            (Some(value), _) => validate_estimate(Some(value))?,
            (None, true) => None,
            (None, false) => before.estimate_minutes,
        };
        let recurrence_rule = match (input.recurrence_rule, input.clear_recurrence) {
            (Some(value), _) => validate_repeat(Some(&value))?,
            (None, true) => None,
            (None, false) => before.recurrence_rule.clone(),
        };
        if recurrence_rule.is_some() && before.parent_id.is_some() {
            return Err(Error::Invalid(ONLY_TOP_LEVEL_REPEATS.into()));
        }
        let at = now();
        tx.execute(
            "UPDATE tasks SET title = ?2, description = ?3, due_date = ?4, estimate_minutes = ?5,
                    revision = revision + 1, updated_at = ?6, recurrence_rule = ?7 WHERE id = ?1",
            params![
                id,
                title,
                input
                    .description
                    .unwrap_or_else(|| before.description.clone()),
                due_date,
                estimate_minutes,
                at,
                recurrence_rule
            ],
        )
        .map_err(sql_error)?;
        let after = task_in(&tx, id)?;
        record_activity(
            &tx,
            ("task", id),
            &at,
            "updated",
            &updated_summary(&before, &after),
            Some(serde_json::to_value(&before).unwrap()),
            Some(serde_json::to_value(&after).unwrap()),
        )?;
        bump_store_revision(&tx, &at)?;
        tx.commit().map_err(sql_error)?;
        Ok(after)
    }

    /// Sets (`Some`, any RFC 3339 instant, stored in UTC) or clears (`None`) the task's reminder.
    pub fn set_task_reminder(
        &mut self,
        id: &str,
        expected_revision: i64,
        remind_at: Option<&str>,
    ) -> Result<PlannerTask> {
        let remind_at = remind_at.map(normalize_remind_at).transpose()?;
        let tx = super::write_transaction(&mut self.conn)?;
        expect_revision(&tx, "tasks", id, expected_revision)?;
        ensure_editable(&tx, id)?;
        let before = task_in(&tx, id)?;
        let at = now();
        tx.execute(
            "UPDATE tasks SET remind_at = ?2, revision = revision + 1, updated_at = ?3
             WHERE id = ?1",
            params![id, remind_at, at],
        )
        .map_err(sql_error)?;
        let after = task_in(&tx, id)?;
        let summary = match &after.remind_at {
            Some(when) => format!("Set a reminder on task {:?} for {when}", after.title),
            None => format!("Removed the reminder from task {:?}", after.title),
        };
        record_activity(
            &tx,
            ("task", id),
            &at,
            "updated",
            &summary,
            Some(serde_json::to_value(&before).unwrap()),
            Some(serde_json::to_value(&after).unwrap()),
        )?;
        bump_store_revision(&tx, &at)?;
        tx.commit().map_err(sql_error)?;
        Ok(after)
    }

    pub fn move_task(&mut self, id: &str, input: MoveTask) -> Result<PlannerTask> {
        self.move_task_changing(id, input).map(|(task, _)| task)
    }

    /// `move_task`, also returning the id of every task whose stored row changed: the task, the
    /// subtasks that followed it to another epic and the siblings renumbered to make room.
    pub fn move_task_changing(
        &mut self,
        id: &str,
        input: MoveTask,
    ) -> Result<(PlannerTask, Vec<String>)> {
        validate_position(input.position)?;
        let mut renumbered_ids = Vec::new();
        let tx = super::write_transaction(&mut self.conn)?;
        expect_revision(&tx, "tasks", id, input.expected_revision)?;
        ensure_editable(&tx, id)?;
        let current = task_in(&tx, id)?;
        if current.status != input.status
            && matches!(current.status, TaskStatus::Done)
                != matches!(input.status, TaskStatus::Done)
        {
            return Err(Error::Invalid(
                "use the complete or reopen operation when crossing the Done boundary".into(),
            ));
        }
        ensure_epic(&tx, input.epic_id.as_deref())?;
        if input.parent_id.as_deref() == Some(id) {
            return Err(Error::Invalid("a task cannot be its own parent".into()));
        }
        if input.parent_id.is_some() && current.recurrence_rule.is_some() {
            return Err(Error::Invalid(
                "a repeating task can't become a sub-task; turn off repeating first".into(),
            ));
        }
        if let Some(parent_id) = input.parent_id.as_deref() {
            let parent = task_in(&tx, parent_id)?;
            if parent.epic_id != input.epic_id {
                return Err(Error::Invalid(
                    "a subtask must belong to the same epic as its parent".into(),
                ));
            }
            if descendant_ids(&tx, id)?
                .iter()
                .any(|child| child == parent_id)
            {
                return Err(Error::Invalid(
                    "moving this task there would create a hierarchy cycle".into(),
                ));
            }
        }
        // Reordering or changing status where the task already is stays allowed, even in an
        // archived epic: only a new place has to be visible.
        if input.epic_id != current.epic_id || input.parent_id != current.parent_id {
            ensure_planning_destination(&tx, input.epic_id.as_deref(), input.parent_id.as_deref())?;
        }
        let at = now();
        let position = match input.before_id.as_deref() {
            None => input.position,
            Some(before_id) => {
                // Top-level tasks are ordered within their Board column; subtasks within their
                // parent, where every status shares one list.
                let mut stmt = tx
                    .prepare(
                        "SELECT id, position FROM tasks
                         WHERE epic_id IS ?1 AND parent_id IS ?2
                           AND (?2 IS NOT NULL OR status = ?3) AND id != ?4
                         ORDER BY position, id",
                    )
                    .map_err(sql_error)?;
                let siblings: Vec<(String, i64)> = stmt
                    .query_map(
                        params![input.epic_id, input.parent_id, input.status.as_str(), id],
                        |row| Ok((row.get(0)?, row.get(1)?)),
                    )
                    .map_err(sql_error)?
                    .collect::<std::result::Result<_, _>>()
                    .map_err(sql_error)?;
                drop(stmt);
                let (position, renumbered) = place_before(&siblings, before_id)?;
                // Only the order changed for these, so they get a new revision but no history.
                for (sibling, sibling_position) in renumbered {
                    renumbered_ids.push(sibling.clone());
                    tx.execute(
                        "UPDATE tasks SET position = ?2, revision = revision + 1, updated_at = ?3
                         WHERE id = ?1",
                        params![sibling, sibling_position, at],
                    )
                    .map_err(sql_error)?;
                }
                position
            }
        };

        // Subtasks follow their parent's epic; a move within the same epic leaves them untouched.
        let mut ids = vec![id.to_string()];
        if input.epic_id != current.epic_id {
            ids.extend(descendant_ids(&tx, id)?);
        }
        let before: HashMap<String, PlannerTask> = ids
            .iter()
            .map(|task_id| Ok((task_id.clone(), task_in(&tx, task_id)?)))
            .collect::<Result<_>>()?;
        tx.execute(
            "UPDATE tasks SET epic_id = ?2, parent_id = ?3, status = ?4, position = ?5,
                    completed_at = CASE WHEN ?4 = 'done' THEN COALESCE(completed_at, ?6) ELSE NULL END,
                    revision = revision + 1, updated_at = ?6 WHERE id = ?1",
            params![
                id,
                input.epic_id,
                input.parent_id,
                input.status.as_str(),
                position,
                at
            ],
        )
        .map_err(sql_error)?;
        if ids.len() > 1 {
            tx.execute(
                "WITH RECURSIVE descendants(id) AS (
                    SELECT id FROM tasks WHERE parent_id = ?1
                    UNION ALL
                    SELECT tasks.id FROM tasks JOIN descendants ON tasks.parent_id = descendants.id
                 ) UPDATE tasks SET epic_id = ?2, revision = revision + 1, updated_at = ?3
                   WHERE id IN (SELECT id FROM descendants)",
                params![id, input.epic_id, at],
            )
            .map_err(sql_error)?;
        }
        for task_id in &ids {
            let after = task_in(&tx, task_id)?;
            let previous = &before[task_id];
            let summary = if task_id != id {
                format!(
                    "Moved task {:?} along with its parent task {id}",
                    after.title
                )
            } else if previous.status != after.status {
                format!(
                    "Moved task {:?} from {} to {}",
                    after.title,
                    status_label(previous.status),
                    status_label(after.status)
                )
            } else if previous.epic_id != after.epic_id {
                format!("Moved task {:?} to another epic", after.title)
            } else if previous.parent_id != after.parent_id {
                format!("Changed the parent of task {:?}", after.title)
            } else {
                format!("Reordered task {:?} within its column", after.title)
            };
            record_activity(
                &tx,
                ("task", task_id),
                &at,
                "moved",
                &summary,
                Some(serde_json::to_value(previous).unwrap()),
                Some(serde_json::to_value(&after).unwrap()),
            )?;
        }
        bump_store_revision(&tx, &at)?;
        let result = task_in(&tx, id)?;
        tx.commit().map_err(sql_error)?;
        ids.extend(renumbered_ids);
        Ok((result, ids))
    }

    pub fn complete_task(
        &mut self,
        id: &str,
        expected_revision: i64,
        allow_incomplete_subtasks: bool,
        future_sessions: FutureSessionPolicy,
    ) -> Result<PlannerTask> {
        self.complete_task_changing(
            id,
            expected_revision,
            allow_incomplete_subtasks,
            future_sessions,
        )
        .map(|(task, _)| task)
    }

    /// `complete_task`, also returning the id of every task it changed: the task, the tasks it
    /// unblocked and, for a repeating task, the next one and its copied sub-tasks.
    pub fn complete_task_changing(
        &mut self,
        id: &str,
        expected_revision: i64,
        allow_incomplete_subtasks: bool,
        future_sessions: FutureSessionPolicy,
    ) -> Result<(PlannerTask, Vec<String>)> {
        let tx = super::write_transaction(&mut self.conn)?;
        expect_revision(&tx, "tasks", id, expected_revision)?;
        ensure_editable(&tx, id)?;
        // Completing again would log a second completion and cancel sessions kept the first time.
        if task_in(&tx, id)?.status == TaskStatus::Done {
            return Err(Error::Invalid("task is already done".into()));
        }
        if !allow_incomplete_subtasks {
            let incomplete: i64 = tx
                .query_row(
                    // An archived or trashed subtask hides everything under it, as on the Board.
                    "WITH RECURSIVE visible(id) AS (
                        SELECT id FROM tasks
                        WHERE parent_id = ?1 AND archived_at IS NULL AND trashed_at IS NULL
                        UNION ALL SELECT tasks.id FROM tasks JOIN visible ON tasks.parent_id = visible.id
                        WHERE tasks.archived_at IS NULL AND tasks.trashed_at IS NULL
                     ) SELECT COUNT(*) FROM tasks WHERE id IN (SELECT id FROM visible)
                       AND status != 'done'",
                    [id],
                    |row| row.get(0),
                )
                .map_err(sql_error)?;
            if incomplete > 0 {
                return Err(Error::Invalid(format!(
                    "task has {incomplete} incomplete subtasks; confirm before completing it"
                )));
            }
        }
        let before = task_in(&tx, id)?;
        let at = now();
        tx.execute(
            "UPDATE tasks SET status = 'done', completed_at = COALESCE(completed_at, ?2),
                    revision = revision + 1, updated_at = ?2 WHERE id = ?1",
            params![id, at],
        )
        .map_err(sql_error)?;
        if future_sessions == FutureSessionPolicy::Cancel {
            let today = chrono::Local::now().date_naive().to_string();
            let mut stmt = tx
                .prepare(
                    "SELECT id FROM work_sessions WHERE task_id = ?1 AND state = 'planned'
                     AND ((all_day = 1 AND start_value > ?2) OR (all_day = 0 AND start_value > ?3))",
                )
                .map_err(sql_error)?;
            let session_ids: Vec<String> = stmt
                .query_map(params![id, today, at], |row| row.get(0))
                .map_err(sql_error)?
                .collect::<std::result::Result<_, _>>()
                .map_err(sql_error)?;
            drop(stmt);
            for session_id in session_ids {
                tx.execute(
                    "UPDATE work_sessions SET state = 'cancelled', revision = revision + 1,
                            updated_at = ?2 WHERE id = ?1",
                    params![session_id, at],
                )
                .map_err(sql_error)?;
                record_activity_because(
                    &tx,
                    ("work_session", &session_id),
                    &at,
                    "cancelled",
                    &format!("Cancelled planned work session of task {:?}", before.title),
                    Some(&format!(
                        "task {id} was completed and its future sessions were set to be cancelled"
                    )),
                    Some(serde_json::json!({"task_id": id, "state": "planned"})),
                    Some(serde_json::json!({"task_id": id, "state": "cancelled"})),
                )?;
            }
        }
        let mut changed = vec![id.to_string()];
        changed.extend(repeat_completed(&tx, id, &at)?);
        let after = task_in(&tx, id)?;
        record_activity(
            &tx,
            ("task", id),
            &at,
            "completed",
            &format!(
                "Completed task {:?} (status {} -> done)",
                after.title,
                status_label(before.status)
            ),
            Some(serde_json::to_value(&before).unwrap()),
            Some(serde_json::to_value(&after).unwrap()),
        )?;
        changed.extend(unblock_dependents(
            &tx,
            &[id.to_string()],
            &format!("{:?} is done", after.title),
            &format!("task {id} was completed"),
            &at,
        )?);
        bump_store_revision(&tx, &at)?;
        tx.commit().map_err(sql_error)?;
        Ok((after, changed))
    }

    pub fn reopen_task(&mut self, id: &str, expected_revision: i64) -> Result<PlannerTask> {
        let tx = super::write_transaction(&mut self.conn)?;
        expect_revision(&tx, "tasks", id, expected_revision)?;
        ensure_editable(&tx, id)?;
        let before = task_in(&tx, id)?;
        if before.status != TaskStatus::Done {
            return Err(Error::Invalid(
                "only a done task can be reopened; move it to change its status".into(),
            ));
        }
        let at = now();
        tx.execute(
            "UPDATE tasks SET status = 'new', completed_at = NULL, revision = revision + 1,
                    updated_at = ?2 WHERE id = ?1",
            params![id, at],
        )
        .map_err(sql_error)?;
        let after = task_in(&tx, id)?;
        record_activity(
            &tx,
            ("task", id),
            &at,
            "reopened",
            &format!("Reopened task {:?} (status done -> new)", after.title),
            Some(serde_json::to_value(&before).unwrap()),
            Some(serde_json::to_value(&after).unwrap()),
        )?;
        bump_store_revision(&tx, &at)?;
        tx.commit().map_err(sql_error)?;
        Ok(after)
    }

    pub fn archive_task(&mut self, id: &str, expected_revision: i64) -> Result<PlannerTask> {
        self.archive_task_changing(id, expected_revision)
            .map(|(task, _)| task)
    }

    /// `archive_task`, also returning the ids of the task and of the tasks it unblocked.
    pub fn archive_task_changing(
        &mut self,
        id: &str,
        expected_revision: i64,
    ) -> Result<(PlannerTask, Vec<String>)> {
        self.set_task_lifecycle(id, expected_revision, "archived")
    }

    pub fn restore_task(&mut self, id: &str, expected_revision: i64) -> Result<PlannerTask> {
        self.set_task_lifecycle(id, expected_revision, "restored")
            .map(|(task, _)| task)
    }

    pub fn trash_task(&mut self, id: &str, expected_revision: i64) -> Result<PlannerTask> {
        self.trash_task_changing(id, expected_revision)
            .map(|(task, _)| task)
    }

    /// `trash_task`, also returning the ids of the task and of the tasks it unblocked.
    pub fn trash_task_changing(
        &mut self,
        id: &str,
        expected_revision: i64,
    ) -> Result<(PlannerTask, Vec<String>)> {
        self.set_task_lifecycle(id, expected_revision, "trashed")
    }

    fn set_task_lifecycle(
        &mut self,
        id: &str,
        expected_revision: i64,
        action: &str,
    ) -> Result<(PlannerTask, Vec<String>)> {
        let tx = super::write_transaction(&mut self.conn)?;
        expect_revision(&tx, "tasks", id, expected_revision)?;
        let before = task_in(&tx, id)?;
        if action == "trashed" && before.archived_at.is_none() {
            return Err(Error::Invalid(
                "archive a task before moving it to Trash".into(),
            ));
        }
        if action == "restored" {
            ensure_restorable(&tx, &before)?;
        }
        let at = now();
        let changed = match action {
            "archived" => tx.execute(
                "UPDATE tasks SET archived_at = COALESCE(archived_at, ?2), revision = revision + 1,
                        updated_at = ?2 WHERE id = ?1",
                params![id, at],
            ),
            "restored" => tx.execute(
                "UPDATE tasks SET archived_at = NULL, trashed_at = NULL, revision = revision + 1,
                        updated_at = ?2 WHERE id = ?1",
                params![id, at],
            ),
            "trashed" => tx.execute(
                "UPDATE tasks SET trashed_at = ?2, revision = revision + 1, updated_at = ?2
                        WHERE id = ?1",
                params![id, at],
            ),
            _ => return Err(Error::Invalid(format!("unknown task action {action}"))),
        };
        changed.map_err(sql_error)?;
        let after = task_in(&tx, id)?;
        record_activity(
            &tx,
            ("task", id),
            &at,
            action,
            &format!("{} task {:?}", capitalize(action), after.title),
            Some(serde_json::to_value(&before).unwrap()),
            Some(serde_json::to_value(&after).unwrap()),
        )?;
        let mut changed = vec![id.to_string()];
        if action != "restored" {
            // Archiving or trashing a task hides its sub-tasks too, so theirs stop blocking.
            let mut hidden = vec![id.to_string()];
            hidden.extend(descendant_ids(&tx, id)?);
            let (because, reason) = if action == "archived" {
                (format!("{:?} was archived", after.title), "archived")
            } else {
                (format!("{:?} was moved to Trash", after.title), "trashed")
            };
            changed.extend(unblock_dependents(
                &tx,
                &hidden,
                &because,
                &format!("task {id} was {reason}"),
                &at,
            )?);
        }
        bump_store_revision(&tx, &at)?;
        tx.commit().map_err(sql_error)?;
        Ok((after, changed))
    }

    /// Makes `task_id` wait on `blocked_by`. Refuses a task waiting on itself, on its own parent
    /// or sub-task (they are already related), on or from a task in Trash, and a loop of waits.
    /// Adding a pair that exists changes nothing. Neither task's revision changes, so an open
    /// editor doesn't conflict; the planner revision does.
    pub fn add_task_dependency(&mut self, task_id: &str, blocked_by: &str) -> Result<PlannerTask> {
        if task_id == blocked_by {
            return Err(Error::Invalid("a task can't wait on itself".into()));
        }
        let tx = super::write_transaction(&mut self.conn)?;
        let before = task_in(&tx, task_id)?;
        let blocker = task_in(&tx, blocked_by)?;
        if before.blocked_by.iter().any(|id| id == blocked_by) {
            return Ok(before);
        }
        if in_trash(&tx, task_id)? || in_trash(&tx, blocked_by)? {
            return Err(Error::Invalid(
                "a task in Trash can't wait on or block another task; restore it first".into(),
            ));
        }
        let related = descendant_ids(&tx, task_id)?
            .iter()
            .chain(descendant_ids(&tx, blocked_by)?.iter())
            .any(|id| id == task_id || id == blocked_by);
        if related {
            return Err(Error::Invalid(format!(
                "{:?} can't wait on {:?}: one is a sub-task of the other",
                before.title, blocker.title
            )));
        }
        let loops: bool = tx
            .query_row(
                "WITH RECURSIVE waits(id) AS (
                    SELECT blocked_by FROM task_dependencies WHERE task_id = ?1
                    UNION
                    SELECT d.blocked_by FROM task_dependencies d JOIN waits ON d.task_id = waits.id
                 ) SELECT EXISTS(SELECT 1 FROM waits WHERE id = ?2)",
                params![blocked_by, task_id],
                |row| row.get(0),
            )
            .map_err(sql_error)?;
        if loops {
            return Err(Error::Invalid(format!(
                "{:?} can't wait on {:?}, because {:?} already waits on {:?}",
                before.title, blocker.title, blocker.title, before.title
            )));
        }
        let at = now();
        tx.execute(
            "INSERT INTO task_dependencies(task_id, blocked_by, created_at) VALUES (?1, ?2, ?3)",
            params![task_id, blocked_by, at],
        )
        .map_err(sql_error)?;
        let after = task_in(&tx, task_id)?;
        record_activity(
            &tx,
            ("task", task_id),
            &at,
            "dependency-added",
            &format!(
                "Task {:?} now waits on task {:?}",
                after.title, blocker.title
            ),
            Some(serde_json::to_value(&before).unwrap()),
            Some(serde_json::to_value(&after).unwrap()),
        )?;
        bump_store_revision(&tx, &at)?;
        tx.commit().map_err(sql_error)?;
        Ok(after)
    }

    /// Stops `task_id` waiting on `blocked_by`; a pair that doesn't exist changes nothing. The
    /// task keeps its status: a Blocked task stays Blocked until it is moved.
    pub fn remove_task_dependency(
        &mut self,
        task_id: &str,
        blocked_by: &str,
    ) -> Result<PlannerTask> {
        let tx = super::write_transaction(&mut self.conn)?;
        let before = task_in(&tx, task_id)?;
        if !before.blocked_by.iter().any(|id| id == blocked_by) {
            return Ok(before);
        }
        let blocker_title: String = tx
            .query_row(
                "SELECT title FROM tasks WHERE id = ?1",
                [blocked_by],
                |row| row.get(0),
            )
            .map_err(sql_error)?;
        let at = now();
        tx.execute(
            "DELETE FROM task_dependencies WHERE task_id = ?1 AND blocked_by = ?2",
            params![task_id, blocked_by],
        )
        .map_err(sql_error)?;
        let after = task_in(&tx, task_id)?;
        record_activity(
            &tx,
            ("task", task_id),
            &at,
            "dependency-removed",
            &format!(
                "Task {:?} no longer waits on task {:?}",
                after.title, blocker_title
            ),
            Some(serde_json::to_value(&before).unwrap()),
            Some(serde_json::to_value(&after).unwrap()),
        )?;
        bump_store_revision(&tx, &at)?;
        tx.commit().map_err(sql_error)?;
        Ok(after)
    }
}

const ONLY_TOP_LEVEL_REPEATS: &str =
    "only a top-level task can repeat; its sub-tasks are copied with it";

fn validate_repeat(value: Option<&str>) -> Result<Option<String>> {
    value
        .map(normalize_task_rule)
        .transpose()
        .map(Option::flatten)
}

/// Whether the task, a parent task or its epic is in Trash.
fn in_trash(conn: &Connection, id: &str) -> Result<bool> {
    conn.query_row(
        &format!("{HIDDEN_TASK_TREES} SELECT ?1 IN (SELECT id FROM trashed_tree)"),
        [id],
        |row| row.get(0),
    )
    .map_err(sql_error)
}

/// Whether a blocker no longer holds anything up: it is done, or it is hidden from planning
/// (archived or in Trash, itself or through its parent task or epic).
fn blocker_cleared(conn: &Connection, id: &str) -> Result<bool> {
    let done: bool = conn
        .query_row(
            "SELECT status = 'done' FROM tasks WHERE id = ?1",
            [id],
            |row| row.get(0),
        )
        .map_err(sql_error)?;
    Ok(done || hidden_from_planning(conn, id)?)
}

/// Moves to New every Blocked task that waits on one of `cleared` and has no blocker left, with
/// an activity entry saying why (`because`, e.g. `"Write spec" is done`). Returns their ids.
/// Nothing ever moves a task into Blocked automatically.
pub(super) fn unblock_dependents(
    tx: &Transaction<'_>,
    cleared: &[String],
    because: &str,
    reason: &str,
    at: &str,
) -> Result<Vec<String>> {
    let mut dependents: Vec<String> = Vec::new();
    {
        let mut stmt = tx
            .prepare(
                "SELECT DISTINCT task_id FROM task_dependencies WHERE blocked_by = ?1
                 ORDER BY task_id",
            )
            .map_err(sql_error)?;
        for blocker in cleared {
            for dependent in stmt
                .query_map([blocker], |row| row.get::<_, String>(0))
                .map_err(sql_error)?
            {
                let dependent = dependent.map_err(sql_error)?;
                if !dependents.contains(&dependent) {
                    dependents.push(dependent);
                }
            }
        }
    }
    let mut unblocked = Vec::new();
    for dependent in dependents {
        let before = task_in(tx, &dependent)?;
        if before.status != TaskStatus::Blocked || hidden_from_planning(tx, &dependent)? {
            continue;
        }
        let mut all_clear = true;
        for blocker in &before.blocked_by {
            if !blocker_cleared(tx, blocker)? {
                all_clear = false;
                break;
            }
        }
        if !all_clear {
            continue;
        }
        // A top-level task goes to the end of New; a sub-task keeps its place under its parent.
        let position = match before.parent_id {
            None => next_position(tx, before.epic_id.as_deref(), None, TaskStatus::New)?,
            Some(_) => before.position,
        };
        tx.execute(
            "UPDATE tasks SET status = 'new', position = ?2, revision = revision + 1,
                    updated_at = ?3 WHERE id = ?1",
            params![dependent, position, at],
        )
        .map_err(sql_error)?;
        let after = task_in(tx, &dependent)?;
        record_activity_because(
            tx,
            ("task", &dependent),
            at,
            "unblocked",
            &format!(
                "Moved task {:?} from Blocked to New: {because}",
                after.title
            ),
            Some(reason),
            Some(serde_json::to_value(&before).unwrap()),
            Some(serde_json::to_value(&after).unwrap()),
        )?;
        unblocked.push(dependent);
    }
    Ok(unblocked)
}

/// For a repeating task that was just completed and hasn't repeated yet: creates the next one in
/// the same epic (status New, due on the rule's next date, same title, description, estimate and
/// rule) with copies of its direct sub-tasks, and records it in `repeated_as`. Dependencies are
/// not copied. When the task or its epic is archived or in Trash the copy is skipped with an
/// activity entry saying why. Returns the ids of the tasks it created.
fn repeat_completed(tx: &Transaction<'_>, id: &str, at: &str) -> Result<Vec<String>> {
    let task = task_in(tx, id)?;
    let Some(rule) = task.recurrence_rule.clone() else {
        return Ok(Vec::new());
    };
    if task.repeated_as.is_some() || task.parent_id.is_some() {
        return Ok(Vec::new());
    }
    let today = chrono::Local::now().date_naive();
    let anchor = task
        .due_date
        .as_deref()
        .and_then(|date| NaiveDate::parse_from_str(date, "%Y-%m-%d").ok())
        .unwrap_or(today);
    let next_due = if hidden_from_planning(tx, id)? {
        Err("it is archived or in Trash, or its epic is".to_string())
    } else {
        next_occurrence(&rule, anchor, today).map_err(|error| error.to_string())
    };
    let next_due = match next_due {
        Ok(date) => date.to_string(),
        Err(why) => {
            record_activity(
                tx,
                ("task", id),
                at,
                "repeat-skipped",
                &format!(
                    "Didn't create the next repeat of task {:?}: {why}",
                    task.title
                ),
                None,
                None,
            )?;
            return Ok(Vec::new());
        }
    };
    let next_id = uuid::Uuid::new_v4().to_string();
    let position = next_position(tx, task.epic_id.as_deref(), None, TaskStatus::New)?;
    tx.execute(
        "INSERT INTO tasks(id, epic_id, parent_id, title, description, status, due_date,
                           estimate_minutes, position, revision, created_at, updated_at,
                           recurrence_rule)
         VALUES (?1, ?2, NULL, ?3, ?4, 'new', ?5, ?6, ?7, 1, ?8, ?8, ?9)",
        params![
            next_id,
            task.epic_id,
            task.title,
            task.description,
            next_due,
            task.estimate_minutes,
            position,
            at,
            rule
        ],
    )
    .map_err(sql_error)?;
    let because = format!("task {id} repeats and was completed");
    let next = task_in(tx, &next_id)?;
    record_activity_because(
        tx,
        ("task", &next_id),
        at,
        "created",
        &format!(
            "Created task {:?} due {next_due}, the next repeat of task {id}",
            next.title
        ),
        Some(&because),
        None,
        Some(serde_json::to_value(&next).unwrap()),
    )?;
    let mut created = vec![next_id.clone()];
    let subtasks: Vec<(String, String, Option<i64>, i64)> = {
        let mut stmt = tx
            .prepare(
                "SELECT title, description, estimate_minutes, position FROM tasks
                 WHERE parent_id = ?1 AND archived_at IS NULL AND trashed_at IS NULL
                 ORDER BY position, id",
            )
            .map_err(sql_error)?;
        stmt.query_map([id], |row| {
            Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?))
        })
        .map_err(sql_error)?
        .collect::<std::result::Result<_, _>>()
        .map_err(sql_error)?
    };
    for (title, description, estimate_minutes, position) in subtasks {
        let sub_id = uuid::Uuid::new_v4().to_string();
        tx.execute(
            "INSERT INTO tasks(id, epic_id, parent_id, title, description, status,
                               estimate_minutes, position, revision, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, 'new', ?6, ?7, 1, ?8, ?8)",
            params![
                sub_id,
                task.epic_id,
                next_id,
                title,
                description,
                estimate_minutes,
                position,
                at
            ],
        )
        .map_err(sql_error)?;
        let sub = task_in(tx, &sub_id)?;
        record_activity_because(
            tx,
            ("task", &sub_id),
            at,
            "created",
            &format!(
                "Created sub-task {:?} of the next repeat of task {id}",
                sub.title
            ),
            Some(&because),
            None,
            Some(serde_json::to_value(&sub).unwrap()),
        )?;
        created.push(sub_id);
    }
    tx.execute(
        "UPDATE tasks SET repeated_as = ?2 WHERE id = ?1",
        params![id, next_id],
    )
    .map_err(sql_error)?;
    Ok(created)
}

impl PlannerService {
    pub fn tasks(&self, include_archived: bool, include_trashed: bool) -> Result<Vec<PlannerTask>> {
        self.store()?.list_tasks(include_archived, include_trashed)
    }

    pub fn create_task(&self, input: CreateTask) -> Result<PlannerTask> {
        self.write_store()?.create_task(input)
    }

    pub fn update_task(&self, id: &str, input: UpdateTask) -> Result<PlannerTask> {
        self.write_store()?.update_task(id, input)
    }

    pub fn set_task_reminder(
        &self,
        id: &str,
        expected_revision: i64,
        remind_at: Option<&str>,
    ) -> Result<PlannerTask> {
        self.write_store()?
            .set_task_reminder(id, expected_revision, remind_at)
    }

    pub fn move_task(&self, id: &str, input: MoveTask) -> Result<PlannerTask> {
        self.write_store()?.move_task(id, input)
    }

    pub fn move_task_changing(
        &self,
        id: &str,
        input: MoveTask,
    ) -> Result<(PlannerTask, Vec<String>)> {
        self.write_store()?.move_task_changing(id, input)
    }

    pub fn complete_task(
        &self,
        id: &str,
        expected_revision: i64,
        allow_incomplete_subtasks: bool,
        future_sessions: FutureSessionPolicy,
    ) -> Result<PlannerTask> {
        self.write_store()?.complete_task(
            id,
            expected_revision,
            allow_incomplete_subtasks,
            future_sessions,
        )
    }

    pub fn complete_task_changing(
        &self,
        id: &str,
        expected_revision: i64,
        allow_incomplete_subtasks: bool,
        future_sessions: FutureSessionPolicy,
    ) -> Result<(PlannerTask, Vec<String>)> {
        self.write_store()?.complete_task_changing(
            id,
            expected_revision,
            allow_incomplete_subtasks,
            future_sessions,
        )
    }

    pub fn reopen_task(&self, id: &str, expected_revision: i64) -> Result<PlannerTask> {
        self.write_store()?.reopen_task(id, expected_revision)
    }

    pub fn archive_task_changing(
        &self,
        id: &str,
        expected_revision: i64,
    ) -> Result<(PlannerTask, Vec<String>)> {
        self.write_store()?
            .archive_task_changing(id, expected_revision)
    }

    pub fn trash_task_changing(
        &self,
        id: &str,
        expected_revision: i64,
    ) -> Result<(PlannerTask, Vec<String>)> {
        self.write_store()?
            .trash_task_changing(id, expected_revision)
    }

    pub fn add_task_dependency(&self, task_id: &str, blocked_by: &str) -> Result<PlannerTask> {
        self.write_store()?.add_task_dependency(task_id, blocked_by)
    }

    pub fn remove_task_dependency(&self, task_id: &str, blocked_by: &str) -> Result<PlannerTask> {
        self.write_store()?
            .remove_task_dependency(task_id, blocked_by)
    }

    pub fn archive_task(&self, id: &str, expected_revision: i64) -> Result<PlannerTask> {
        self.write_store()?.archive_task(id, expected_revision)
    }

    pub fn restore_task(&self, id: &str, expected_revision: i64) -> Result<PlannerTask> {
        self.write_store()?.restore_task(id, expected_revision)
    }

    pub fn trash_task(&self, id: &str, expected_revision: i64) -> Result<PlannerTask> {
        self.write_store()?.trash_task(id, expected_revision)
    }
}

fn capitalize(word: &str) -> String {
    let mut chars = word.chars();
    chars
        .next()
        .map(|first| first.to_uppercase().chain(chars).collect())
        .unwrap_or_default()
}

/// `Updated task "Title": title, due_date` — names the fields so the summary stands alone.
fn updated_summary(before: &PlannerTask, after: &PlannerTask) -> String {
    let fields: Vec<String> = super::diff_snapshots(
        serde_json::to_value(before).ok().as_ref(),
        serde_json::to_value(after).ok().as_ref(),
    )
    .into_iter()
    .map(|change| change.field)
    .collect();
    if fields.is_empty() {
        format!("Updated task {:?} (no field changed)", after.title)
    } else {
        format!("Updated task {:?}: {}", after.title, fields.join(", "))
    }
}
