//! The to-do list: a short, ordered list of what to do next. A to-do is free text, or points at a
//! Board task and shows that task's live title and status. Ticking a to-do never changes its task.

use super::service::PlannerService;
use super::tasks::hidden_from_planning;
use super::{
    CreateTodo, PlannerStore, Todo, UpdateTodo, bump_store_revision, expect_revision,
    normalize_remind_at, now, record_activity, required_title, sql_error,
};
use crate::error::{Error, Result};
use rusqlite::{Connection, OptionalExtension, Row, params};

const COLUMNS: &str =
    "id, title, task_id, position, revision, created_at, updated_at, completed_at, remind_at";
const ORDER: &str = "ORDER BY position, created_at, id";
const GAP: i64 = 1024;

/// How a to-do appears in planner activity: its own text, or the task it points at.
fn todo_label(tx: &Connection, todo: &Todo) -> String {
    match todo.task_id.as_deref() {
        Some(task_id) => tx
            .query_row("SELECT title FROM tasks WHERE id = ?1", [task_id], |row| {
                row.get::<_, String>(0)
            })
            .map(|title| format!("to-do for task {title:?}"))
            .unwrap_or_else(|_| "to-do for a task".into()),
        None => format!("to-do {:?}", todo.title),
    }
}

fn snapshot(todo: &Todo) -> Option<serde_json::Value> {
    serde_json::to_value(todo).ok()
}

fn row_to_todo(row: &Row<'_>) -> rusqlite::Result<Todo> {
    Ok(Todo {
        id: row.get(0)?,
        title: row.get(1)?,
        task_id: row.get(2)?,
        position: row.get(3)?,
        revision: row.get(4)?,
        created_at: row.get(5)?,
        updated_at: row.get(6)?,
        completed_at: row.get(7)?,
        remind_at: row.get(8)?,
    })
}

fn todo_in(conn: &Connection, id: &str) -> Result<Todo> {
    conn.query_row(
        &format!("SELECT {COLUMNS} FROM todos WHERE id = ?1"),
        [id],
        row_to_todo,
    )
    .map_err(|error| match error {
        rusqlite::Error::QueryReturnedNoRows => Error::NotFound(format!("planner todo/{id}")),
        other => sql_error(other),
    })
}

fn all_todos(conn: &Connection) -> Result<Vec<Todo>> {
    let mut stmt = conn
        .prepare(&format!("SELECT {COLUMNS} FROM todos {ORDER}"))
        .map_err(sql_error)?;
    stmt.query_map([], row_to_todo)
        .map_err(sql_error)?
        .collect::<std::result::Result<_, _>>()
        .map_err(sql_error)
}

impl PlannerStore {
    pub fn list_todos(&self) -> Result<Vec<Todo>> {
        all_todos(&self.conn)
    }

    /// Adds a to-do at the end of the list.
    pub fn create_todo(&mut self, input: CreateTodo) -> Result<Todo> {
        self.create_todo_with_reminder(input, None)
    }

    /// Adds a to-do at the end of the list, with a reminder (any RFC 3339 instant, stored in UTC)
    /// in the same write, so a bad time adds nothing.
    pub fn create_todo_with_reminder(
        &mut self,
        input: CreateTodo,
        remind_at: Option<&str>,
    ) -> Result<Todo> {
        let remind_at = remind_at.map(normalize_remind_at).transpose()?;
        let tx = super::write_transaction(&mut self.conn)?;
        let title = match (input.task_id.as_deref(), input.title.trim().is_empty()) {
            (Some(_), true) => String::new(),
            (None, _) => required_title(&input.title, "to-do")?,
            (Some(_), false) => {
                return Err(Error::Invalid(
                    "a to-do has either its own text or a task, not both".into(),
                ));
            }
        };
        if let Some(task_id) = input.task_id.as_deref() {
            let exists: Option<i64> = tx
                .query_row("SELECT 1 FROM tasks WHERE id = ?1", [task_id], |row| {
                    row.get(0)
                })
                .optional()
                .map_err(sql_error)?;
            if exists.is_none() {
                return Err(Error::NotFound(format!("planner task/{task_id}")));
            }
            if hidden_from_planning(&tx, task_id)? {
                return Err(Error::Invalid(
                    "cannot add an archived or deleted task to the to-do list; restore it first"
                        .into(),
                ));
            }
            let listed: Option<i64> = tx
                .query_row("SELECT 1 FROM todos WHERE task_id = ?1", [task_id], |row| {
                    row.get(0)
                })
                .optional()
                .map_err(sql_error)?;
            if listed.is_some() {
                return Err(Error::Invalid(
                    "this task is already in the to-do list".into(),
                ));
            }
        }
        let id = uuid::Uuid::new_v4().to_string();
        let at = now();
        let position: i64 = tx
            .query_row(
                "SELECT COALESCE(MAX(position), 0) + ?1 FROM todos",
                [GAP],
                |row| row.get(0),
            )
            .map_err(sql_error)?;
        tx.execute(
            "INSERT INTO todos(id, title, task_id, position, revision, created_at, updated_at,
                               remind_at)
             VALUES (?1, ?2, ?3, ?4, 1, ?5, ?5, ?6)",
            params![id, title, input.task_id, position, at, remind_at],
        )
        .map_err(sql_error)?;
        let todo = todo_in(&tx, &id)?;
        record_activity(
            &tx,
            ("todo", &id),
            &at,
            "created",
            &format!("Added {}", todo_label(&tx, &todo)),
            None,
            snapshot(&todo),
        )?;
        bump_store_revision(&tx, &at)?;
        tx.commit().map_err(sql_error)?;
        Ok(todo)
    }

    /// Renames a free to-do, or ticks or unticks any to-do.
    pub fn update_todo(&mut self, id: &str, input: UpdateTodo) -> Result<Todo> {
        let tx = super::write_transaction(&mut self.conn)?;
        expect_revision(&tx, "todos", id, input.expected_revision)?;
        let before = todo_in(&tx, id)?;
        let title = match input.title {
            Some(_) if before.task_id.is_some() => {
                return Err(Error::Invalid(
                    "a task's to-do shows the task's title; rename the task instead".into(),
                ));
            }
            Some(title) => required_title(&title, "to-do")?,
            None => before.title.clone(),
        };
        let at = now();
        let completed_at = match input.done {
            Some(true) => before.completed_at.clone().or_else(|| Some(at.clone())),
            Some(false) => None,
            None => before.completed_at.clone(),
        };
        tx.execute(
            "UPDATE todos SET title = ?2, completed_at = ?3, revision = revision + 1,
                    updated_at = ?4 WHERE id = ?1",
            params![id, title, completed_at, at],
        )
        .map_err(sql_error)?;
        let after = todo_in(&tx, id)?;
        let what = if before.completed_at.is_none() && after.completed_at.is_some() {
            "Ticked"
        } else if before.completed_at.is_some() && after.completed_at.is_none() {
            "Unticked"
        } else {
            "Renamed"
        };
        record_activity(
            &tx,
            ("todo", id),
            &at,
            "updated",
            &format!("{what} {}", todo_label(&tx, &after)),
            snapshot(&before),
            snapshot(&after),
        )?;
        bump_store_revision(&tx, &at)?;
        tx.commit().map_err(sql_error)?;
        Ok(after)
    }

    /// Sets (`Some`, any RFC 3339 instant, stored in UTC) or clears (`None`) the to-do's reminder.
    pub fn set_todo_reminder(
        &mut self,
        id: &str,
        expected_revision: i64,
        remind_at: Option<&str>,
    ) -> Result<Todo> {
        let remind_at = remind_at.map(normalize_remind_at).transpose()?;
        let tx = super::write_transaction(&mut self.conn)?;
        expect_revision(&tx, "todos", id, expected_revision)?;
        let before = todo_in(&tx, id)?;
        let at = now();
        tx.execute(
            "UPDATE todos SET remind_at = ?2, revision = revision + 1, updated_at = ?3
             WHERE id = ?1",
            params![id, remind_at, at],
        )
        .map_err(sql_error)?;
        let after = todo_in(&tx, id)?;
        record_activity(
            &tx,
            ("todo", id),
            &at,
            "updated",
            &format!(
                "{} the reminder of {}",
                if after.remind_at.is_some() {
                    "Set"
                } else {
                    "Cleared"
                },
                todo_label(&tx, &after)
            ),
            snapshot(&before),
            snapshot(&after),
        )?;
        bump_store_revision(&tx, &at)?;
        tx.commit().map_err(sql_error)?;
        Ok(after)
    }

    /// Moves a to-do before `before_id`, or to the end when it is `None`, in one transaction:
    /// the list is renumbered when there's no gap left, so positions never collide.
    pub fn move_todo(
        &mut self,
        id: &str,
        expected_revision: i64,
        before_id: Option<&str>,
    ) -> Result<Vec<Todo>> {
        let tx = super::write_transaction(&mut self.conn)?;
        expect_revision(&tx, "todos", id, expected_revision)?;
        if before_id == Some(id) {
            return all_todos(&tx);
        }
        let mut list = all_todos(&tx)?;
        let from = list
            .iter()
            .position(|todo| todo.id == id)
            .ok_or_else(|| Error::NotFound(format!("planner todo/{id}")))?;
        let moved = list.remove(from);
        let moved_before = moved.clone();
        let to = match before_id {
            Some(before) => list
                .iter()
                .position(|todo| todo.id == before)
                .ok_or_else(|| Error::NotFound(format!("planner todo/{before}")))?,
            None => list.len(),
        };
        list.insert(to, moved);
        let at = now();
        for (index, todo) in list.iter().enumerate() {
            let position = (index as i64 + 1) * GAP;
            if todo.position != position {
                tx.execute(
                    "UPDATE todos SET position = ?2, revision = revision + 1, updated_at = ?3
                     WHERE id = ?1",
                    params![todo.id, position, at],
                )
                .map_err(sql_error)?;
            }
        }
        let after = todo_in(&tx, id)?;
        record_activity(
            &tx,
            ("todo", id),
            &at,
            "moved",
            &format!("Reordered {}", todo_label(&tx, &after)),
            snapshot(&moved_before),
            snapshot(&after),
        )?;
        bump_store_revision(&tx, &at)?;
        let list = all_todos(&tx)?;
        tx.commit().map_err(sql_error)?;
        Ok(list)
    }

    /// Removes a to-do. Its task, if any, stays on the Board.
    pub fn delete_todo(&mut self, id: &str, expected_revision: i64) -> Result<()> {
        let tx = super::write_transaction(&mut self.conn)?;
        expect_revision(&tx, "todos", id, expected_revision)?;
        let before = todo_in(&tx, id)?;
        let at = now();
        // The removed row is kept in its activity entry, so its text can be found again.
        record_activity(
            &tx,
            ("todo", id),
            &at,
            "deleted",
            &format!("Removed {}", todo_label(&tx, &before)),
            snapshot(&before),
            None,
        )?;
        tx.execute("DELETE FROM todos WHERE id = ?1", [id])
            .map_err(sql_error)?;
        bump_store_revision(&tx, &at)?;
        tx.commit().map_err(sql_error)
    }

    /// Removes every ticked to-do and returns how many went.
    pub fn clear_completed_todos(&mut self) -> Result<usize> {
        let tx = super::write_transaction(&mut self.conn)?;
        let at = now();
        for todo in all_todos(&tx)?
            .into_iter()
            .filter(|todo| todo.completed_at.is_some())
        {
            record_activity(
                &tx,
                ("todo", &todo.id),
                &at,
                "deleted",
                &format!("Cleared completed {}", todo_label(&tx, &todo)),
                snapshot(&todo),
                None,
            )?;
        }
        let removed = tx
            .execute("DELETE FROM todos WHERE completed_at IS NOT NULL", [])
            .map_err(sql_error)?;
        if removed > 0 {
            bump_store_revision(&tx, &at)?;
        }
        tx.commit().map_err(sql_error)?;
        Ok(removed)
    }
}

impl PlannerService {
    pub fn todos(&self) -> Result<Vec<Todo>> {
        self.store()?.list_todos()
    }

    pub fn create_todo(&self, input: CreateTodo) -> Result<Todo> {
        self.write_store()?.create_todo(input)
    }

    pub fn create_todo_with_reminder(
        &self,
        input: CreateTodo,
        remind_at: Option<&str>,
    ) -> Result<Todo> {
        self.write_store()?
            .create_todo_with_reminder(input, remind_at)
    }

    pub fn update_todo(&self, id: &str, input: UpdateTodo) -> Result<Todo> {
        self.write_store()?.update_todo(id, input)
    }

    pub fn set_todo_reminder(
        &self,
        id: &str,
        expected_revision: i64,
        remind_at: Option<&str>,
    ) -> Result<Todo> {
        self.write_store()?
            .set_todo_reminder(id, expected_revision, remind_at)
    }

    pub fn move_todo(
        &self,
        id: &str,
        expected_revision: i64,
        before_id: Option<&str>,
    ) -> Result<Vec<Todo>> {
        self.write_store()?
            .move_todo(id, expected_revision, before_id)
    }

    pub fn delete_todo(&self, id: &str, expected_revision: i64) -> Result<()> {
        self.write_store()?.delete_todo(id, expected_revision)
    }

    pub fn clear_completed_todos(&self) -> Result<usize> {
        self.write_store()?.clear_completed_todos()
    }
}
