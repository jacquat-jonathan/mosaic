//! The to-do list: a short, ordered list of what to do next. A to-do is free text, or points at a
//! Board task and shows that task's live title and status. Ticking a to-do never changes its task.

use super::service::PlannerService;
use super::tasks::hidden_from_planning;
use super::{
    CreateTodo, PlannerStore, Todo, TodoSection, UpdateTodo, bump_store_revision, expect_revision,
    normalize_remind_at, now, record_activity, required_title, sql_error,
};
use crate::error::{Error, Result};
use rusqlite::{Connection, OptionalExtension, Row, params};

const COLUMNS: &str = "id, title, task_id, position, revision, created_at, updated_at, completed_at, remind_at, section_id";
const SECTION_COLUMNS: &str = "id, title, position, revision, created_at, updated_at";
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
        section_id: row.get(9)?,
    })
}

fn section_snapshot(section: &TodoSection) -> Option<serde_json::Value> {
    serde_json::to_value(section).ok()
}

fn row_to_section(row: &Row<'_>) -> rusqlite::Result<TodoSection> {
    Ok(TodoSection {
        id: row.get(0)?,
        title: row.get(1)?,
        position: row.get(2)?,
        revision: row.get(3)?,
        created_at: row.get(4)?,
        updated_at: row.get(5)?,
    })
}

fn section_in(conn: &Connection, id: &str) -> Result<TodoSection> {
    conn.query_row(
        &format!("SELECT {SECTION_COLUMNS} FROM todo_sections WHERE id = ?1"),
        [id],
        row_to_section,
    )
    .map_err(|error| match error {
        rusqlite::Error::QueryReturnedNoRows => {
            Error::NotFound(format!("planner todo_section/{id}"))
        }
        other => sql_error(other),
    })
}

fn all_sections(conn: &Connection) -> Result<Vec<TodoSection>> {
    let mut stmt = conn
        .prepare(&format!(
            "SELECT {SECTION_COLUMNS} FROM todo_sections {ORDER}"
        ))
        .map_err(sql_error)?;
    stmt.query_map([], row_to_section)
        .map_err(sql_error)?
        .collect::<std::result::Result<_, _>>()
        .map_err(sql_error)
}

fn ensure_section_exists(conn: &Connection, section_id: Option<&str>) -> Result<()> {
    if let Some(sid) = section_id {
        section_in(conn, sid)?;
    }
    Ok(())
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
        ensure_section_exists(&tx, input.section_id.as_deref())?;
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
                               remind_at, section_id)
             VALUES (?1, ?2, ?3, ?4, 1, ?5, ?5, ?6, ?7)",
            params![
                id,
                title,
                input.task_id,
                position,
                at,
                remind_at,
                input.section_id
            ],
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
            snapshot(&todo).as_ref(),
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
            snapshot(&before).as_ref(),
            snapshot(&after).as_ref(),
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
            snapshot(&before).as_ref(),
            snapshot(&after).as_ref(),
        )?;
        bump_store_revision(&tx, &at)?;
        tx.commit().map_err(sql_error)?;
        Ok(after)
    }

    /// Moves a to-do before `before_id`, or to the end when it is `None`, in one transaction,
    /// keeping its current section.
    pub fn move_todo(
        &mut self,
        id: &str,
        expected_revision: i64,
        before_id: Option<&str>,
    ) -> Result<Vec<Todo>> {
        let current_section = todo_in(&self.conn, id)?.section_id;
        self.move_todo_to(id, expected_revision, current_section.as_deref(), before_id)
    }

    /// Moves a to-do into `section_id` (`None` for the default unsectioned group) and before
    /// `before_id` (or to the end when `None`), in one transaction.
    pub fn move_todo_to(
        &mut self,
        id: &str,
        expected_revision: i64,
        section_id: Option<&str>,
        before_id: Option<&str>,
    ) -> Result<Vec<Todo>> {
        let tx = super::write_transaction(&mut self.conn)?;
        expect_revision(&tx, "todos", id, expected_revision)?;
        ensure_section_exists(&tx, section_id)?;
        let mut list = all_todos(&tx)?;
        let from = list
            .iter()
            .position(|todo| todo.id == id)
            .ok_or_else(|| Error::NotFound(format!("planner todo/{id}")))?;
        let mut moved = list.remove(from);
        let moved_before = moved.clone();
        let section_changed = moved.section_id.as_deref() != section_id;
        if before_id == Some(id) && !section_changed {
            return all_todos(&tx);
        }
        moved.section_id = section_id.map(str::to_string);
        let to = match before_id {
            Some(before) if before != id => list
                .iter()
                .position(|todo| todo.id == before)
                .ok_or_else(|| Error::NotFound(format!("planner todo/{before}")))?,
            Some(_) => from.min(list.len()),
            None => list.len(),
        };
        list.insert(to, moved);
        let at = now();
        for (index, todo) in list.iter().enumerate() {
            let position = (index as i64 + 1) * GAP;
            let is_moved = todo.id == id;
            if todo.position != position || (is_moved && section_changed) {
                tx.execute(
                    "UPDATE todos SET position = ?2, section_id = ?3, revision = revision + 1,
                            updated_at = ?4
                     WHERE id = ?1",
                    params![todo.id, position, todo.section_id, at],
                )
                .map_err(sql_error)?;
            }
        }
        let after = todo_in(&tx, id)?;
        let verb = if section_changed {
            "Moved"
        } else {
            "Reordered"
        };
        record_activity(
            &tx,
            ("todo", id),
            &at,
            "moved",
            &format!("{verb} {}", todo_label(&tx, &after)),
            snapshot(&moved_before).as_ref(),
            snapshot(&after).as_ref(),
        )?;
        bump_store_revision(&tx, &at)?;
        let list = all_todos(&tx)?;
        tx.commit().map_err(sql_error)?;
        Ok(list)
    }

    pub fn list_todo_sections(&self) -> Result<Vec<TodoSection>> {
        all_sections(&self.conn)
    }

    pub fn create_todo_section(&mut self, title: &str) -> Result<TodoSection> {
        let title = required_title(title, "to-do section")?;
        let tx = super::write_transaction(&mut self.conn)?;
        let id = uuid::Uuid::new_v4().to_string();
        let at = now();
        let position: i64 = tx
            .query_row(
                "SELECT COALESCE(MAX(position), 0) + ?1 FROM todo_sections",
                [GAP],
                |row| row.get(0),
            )
            .map_err(sql_error)?;
        tx.execute(
            "INSERT INTO todo_sections(id, title, position, revision, created_at, updated_at)
             VALUES (?1, ?2, ?3, 1, ?4, ?4)",
            params![id, title, position, at],
        )
        .map_err(sql_error)?;
        let section = section_in(&tx, &id)?;
        record_activity(
            &tx,
            ("todo_section", &id),
            &at,
            "created",
            &format!("Created to-do section {:?}", section.title),
            None,
            section_snapshot(&section).as_ref(),
        )?;
        bump_store_revision(&tx, &at)?;
        tx.commit().map_err(sql_error)?;
        Ok(section)
    }

    pub fn update_todo_section(
        &mut self,
        id: &str,
        expected_revision: i64,
        title: &str,
    ) -> Result<TodoSection> {
        let title = required_title(title, "to-do section")?;
        let tx = super::write_transaction(&mut self.conn)?;
        expect_revision(&tx, "todo_sections", id, expected_revision)?;
        let before = section_in(&tx, id)?;
        let at = now();
        tx.execute(
            "UPDATE todo_sections SET title = ?2, revision = revision + 1, updated_at = ?3
             WHERE id = ?1",
            params![id, title, at],
        )
        .map_err(sql_error)?;
        let after = section_in(&tx, id)?;
        record_activity(
            &tx,
            ("todo_section", id),
            &at,
            "updated",
            &format!("Renamed to-do section {:?}", after.title),
            section_snapshot(&before).as_ref(),
            section_snapshot(&after).as_ref(),
        )?;
        bump_store_revision(&tx, &at)?;
        tx.commit().map_err(sql_error)?;
        Ok(after)
    }

    pub fn move_todo_section(
        &mut self,
        id: &str,
        expected_revision: i64,
        before_id: Option<&str>,
    ) -> Result<Vec<TodoSection>> {
        let tx = super::write_transaction(&mut self.conn)?;
        expect_revision(&tx, "todo_sections", id, expected_revision)?;
        if before_id == Some(id) {
            return all_sections(&tx);
        }
        let mut list = all_sections(&tx)?;
        let from = list
            .iter()
            .position(|section| section.id == id)
            .ok_or_else(|| Error::NotFound(format!("planner todo_section/{id}")))?;
        let moved = list.remove(from);
        let moved_before = moved.clone();
        let to = match before_id {
            Some(before) => list
                .iter()
                .position(|section| section.id == before)
                .ok_or_else(|| Error::NotFound(format!("planner todo_section/{before}")))?,
            None => list.len(),
        };
        list.insert(to, moved);
        let at = now();
        for (index, section) in list.iter().enumerate() {
            let position = (index as i64 + 1) * GAP;
            if section.position != position {
                tx.execute(
                    "UPDATE todo_sections SET position = ?2, revision = revision + 1,
                            updated_at = ?3
                     WHERE id = ?1",
                    params![section.id, position, at],
                )
                .map_err(sql_error)?;
            }
        }
        let after = section_in(&tx, id)?;
        record_activity(
            &tx,
            ("todo_section", id),
            &at,
            "moved",
            &format!("Reordered to-do section {:?}", after.title),
            section_snapshot(&moved_before).as_ref(),
            section_snapshot(&after).as_ref(),
        )?;
        bump_store_revision(&tx, &at)?;
        let list = all_sections(&tx)?;
        tx.commit().map_err(sql_error)?;
        Ok(list)
    }

    /// Removes a section; its to-dos stay in the list under the default unsectioned group.
    pub fn delete_todo_section(&mut self, id: &str, expected_revision: i64) -> Result<()> {
        let tx = super::write_transaction(&mut self.conn)?;
        expect_revision(&tx, "todo_sections", id, expected_revision)?;
        let before = section_in(&tx, id)?;
        let at = now();
        tx.execute(
            "UPDATE todos SET section_id = NULL, revision = revision + 1, updated_at = ?2
             WHERE section_id = ?1",
            params![id, at],
        )
        .map_err(sql_error)?;
        record_activity(
            &tx,
            ("todo_section", id),
            &at,
            "deleted",
            &format!("Removed to-do section {:?}", before.title),
            section_snapshot(&before).as_ref(),
            None,
        )?;
        tx.execute("DELETE FROM todo_sections WHERE id = ?1", [id])
            .map_err(sql_error)?;
        bump_store_revision(&tx, &at)?;
        tx.commit().map_err(sql_error)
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
            snapshot(&before).as_ref(),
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
                snapshot(&todo).as_ref(),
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

    pub fn move_todo_to(
        &self,
        id: &str,
        expected_revision: i64,
        section_id: Option<&str>,
        before_id: Option<&str>,
    ) -> Result<Vec<Todo>> {
        self.write_store()?
            .move_todo_to(id, expected_revision, section_id, before_id)
    }

    pub fn todo_sections(&self) -> Result<Vec<TodoSection>> {
        self.store()?.list_todo_sections()
    }

    pub fn create_todo_section(&self, title: &str) -> Result<TodoSection> {
        self.write_store()?.create_todo_section(title)
    }

    pub fn update_todo_section(
        &self,
        id: &str,
        expected_revision: i64,
        title: &str,
    ) -> Result<TodoSection> {
        self.write_store()?
            .update_todo_section(id, expected_revision, title)
    }

    pub fn move_todo_section(
        &self,
        id: &str,
        expected_revision: i64,
        before_id: Option<&str>,
    ) -> Result<Vec<TodoSection>> {
        self.write_store()?
            .move_todo_section(id, expected_revision, before_id)
    }

    pub fn delete_todo_section(&self, id: &str, expected_revision: i64) -> Result<()> {
        self.write_store()?
            .delete_todo_section(id, expected_revision)
    }

    pub fn delete_todo(&self, id: &str, expected_revision: i64) -> Result<()> {
        self.write_store()?.delete_todo(id, expected_revision)
    }

    pub fn clear_completed_todos(&self) -> Result<usize> {
        self.write_store()?.clear_completed_todos()
    }
}
