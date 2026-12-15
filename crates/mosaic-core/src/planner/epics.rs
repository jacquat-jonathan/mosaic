use super::service::PlannerService;
use super::{
    CreateEpic, Epic, PlannerStore, UpdateEpic, bump_store_revision, expect_revision, now,
    record_activity, required_title, sql_error,
};
use crate::error::{Error, Result};
use rusqlite::{Row, Transaction, params};

fn row_to_epic(row: &Row<'_>) -> rusqlite::Result<Epic> {
    Ok(Epic {
        id: row.get(0)?,
        title: row.get(1)?,
        description: row.get(2)?,
        color: row.get(3)?,
        position: row.get(4)?,
        revision: row.get(5)?,
        created_at: row.get(6)?,
        updated_at: row.get(7)?,
        archived_at: row.get(8)?,
        trashed_at: row.get(9)?,
    })
}

fn epic_in(tx: &Transaction<'_>, id: &str) -> Result<Epic> {
    tx.query_row(
        "SELECT id, title, description, color, position, revision, created_at, updated_at,
                archived_at, trashed_at FROM epics WHERE id = ?1",
        [id],
        row_to_epic,
    )
    .map_err(|error| match error {
        rusqlite::Error::QueryReturnedNoRows => Error::NotFound(format!("planner epic/{id}")),
        other => sql_error(other),
    })
}

fn valid_color(color: &str) -> Result<String> {
    let color = color.trim();
    if color.is_empty() || color.len() > 64 {
        Err(Error::Invalid("epic color must be 1–64 characters".into()))
    } else {
        Ok(color.to_string())
    }
}

impl PlannerStore {
    pub fn list_epics(&self, include_archived: bool, include_trashed: bool) -> Result<Vec<Epic>> {
        let mut stmt = self
            .conn
            .prepare(
                "SELECT id, title, description, color, position, revision, created_at, updated_at,
                        archived_at, trashed_at
                 FROM epics
                 WHERE (?1 OR archived_at IS NULL OR trashed_at IS NOT NULL)
                   AND (?2 OR trashed_at IS NULL)
                 ORDER BY position, id",
            )
            .map_err(sql_error)?;
        stmt.query_map(params![include_archived, include_trashed], row_to_epic)
            .map_err(sql_error)?
            .collect::<std::result::Result<_, _>>()
            .map_err(sql_error)
    }

    pub fn create_epic(&mut self, input: CreateEpic) -> Result<Epic> {
        let title = required_title(&input.title, "epic")?;
        let color = valid_color(&input.color)?;
        let id = uuid::Uuid::new_v4().to_string();
        let at = now();
        let tx = super::write_transaction(&mut self.conn)?;
        let position: i64 = tx
            .query_row(
                "SELECT COALESCE(MAX(position), 0) + 1024 FROM epics",
                [],
                |row| row.get(0),
            )
            .map_err(sql_error)?;
        tx.execute(
            "INSERT INTO epics(id, title, description, color, position, revision, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, 1, ?6, ?6)",
            params![id, title, input.description, color, position, at],
        )
        .map_err(sql_error)?;
        let epic = epic_in(&tx, &id)?;
        record_activity(
            &tx,
            ("epic", &id),
            &at,
            "created",
            "Created epic",
            None,
            Some(serde_json::to_value(&epic).unwrap()),
        )?;
        bump_store_revision(&tx, &at)?;
        tx.commit().map_err(sql_error)?;
        Ok(epic)
    }

    pub fn update_epic(&mut self, id: &str, input: UpdateEpic) -> Result<Epic> {
        self.update_epic_changing(id, input).map(|(epic, _)| epic)
    }

    /// `update_epic`, also returning the id of every epic whose stored row changed: the epic and
    /// the ones renumbered to make room.
    pub fn update_epic_changing(
        &mut self,
        id: &str,
        input: UpdateEpic,
    ) -> Result<(Epic, Vec<String>)> {
        let mut ids = vec![id.to_string()];
        if let Some(position) = input.position {
            super::tasks::validate_position(position)?;
        }
        let tx = super::write_transaction(&mut self.conn)?;
        expect_revision(&tx, "epics", id, input.expected_revision)?;
        let before = epic_in(&tx, id)?;
        let title = match input.title {
            Some(title) => required_title(&title, "epic")?,
            None => before.title.clone(),
        };
        let color = match input.color {
            Some(color) => valid_color(&color)?,
            None => before.color.clone(),
        };
        let at = now();
        let position = match input.before_id.as_deref() {
            None => input.position.unwrap_or(before.position),
            Some(before_id) => {
                let mut stmt = tx
                    .prepare("SELECT id, position FROM epics WHERE id != ?1 ORDER BY position, id")
                    .map_err(sql_error)?;
                let siblings: Vec<(String, i64)> = stmt
                    .query_map([id], |row| Ok((row.get(0)?, row.get(1)?)))
                    .map_err(sql_error)?
                    .collect::<std::result::Result<_, _>>()
                    .map_err(sql_error)?;
                drop(stmt);
                let (position, renumbered) = super::tasks::place_before(&siblings, before_id)?;
                // Only the order changed for these, so they get a new revision but no history.
                for (sibling, sibling_position) in renumbered {
                    ids.push(sibling.clone());
                    tx.execute(
                        "UPDATE epics SET position = ?2, revision = revision + 1, updated_at = ?3
                         WHERE id = ?1",
                        params![sibling, sibling_position, at],
                    )
                    .map_err(sql_error)?;
                }
                position
            }
        };
        tx.execute(
            "UPDATE epics SET title = ?2, description = ?3, color = ?4, position = ?5,
                    revision = revision + 1, updated_at = ?6 WHERE id = ?1",
            params![
                id,
                title,
                input
                    .description
                    .unwrap_or_else(|| before.description.clone()),
                color,
                position,
                at
            ],
        )
        .map_err(sql_error)?;
        let after = epic_in(&tx, id)?;
        record_activity(
            &tx,
            ("epic", id),
            &at,
            "updated",
            "Updated epic",
            Some(serde_json::to_value(&before).unwrap()),
            Some(serde_json::to_value(&after).unwrap()),
        )?;
        bump_store_revision(&tx, &at)?;
        tx.commit().map_err(sql_error)?;
        Ok((after, ids))
    }

    pub fn archive_epic(&mut self, id: &str, expected_revision: i64) -> Result<Epic> {
        self.archive_epic_changing(id, expected_revision)
            .map(|(epic, _)| epic)
    }

    /// `archive_epic`, also returning the ids of the epic and of the tasks it unblocked: tasks in
    /// Blocked whose last blocker sat in the epic.
    pub fn archive_epic_changing(
        &mut self,
        id: &str,
        expected_revision: i64,
    ) -> Result<(Epic, Vec<String>)> {
        self.set_epic_lifecycle(id, expected_revision, "archived")
    }

    pub fn restore_epic(&mut self, id: &str, expected_revision: i64) -> Result<Epic> {
        self.set_epic_lifecycle(id, expected_revision, "restored")
            .map(|(epic, _)| epic)
    }

    pub fn trash_epic(&mut self, id: &str, expected_revision: i64) -> Result<Epic> {
        self.set_epic_lifecycle(id, expected_revision, "trashed")
            .map(|(epic, _)| epic)
    }

    fn set_epic_lifecycle(
        &mut self,
        id: &str,
        expected_revision: i64,
        action: &str,
    ) -> Result<(Epic, Vec<String>)> {
        let tx = super::write_transaction(&mut self.conn)?;
        expect_revision(&tx, "epics", id, expected_revision)?;
        let before = epic_in(&tx, id)?;
        if action == "trashed" && before.archived_at.is_none() {
            return Err(Error::Invalid(
                "archive an epic before moving it to Trash".into(),
            ));
        }
        let at = now();
        match action {
            "archived" => tx.execute(
                "UPDATE epics SET archived_at = COALESCE(archived_at, ?2), revision = revision + 1,
                        updated_at = ?2 WHERE id = ?1",
                params![id, at],
            ),
            "restored" => tx.execute(
                "UPDATE epics SET archived_at = NULL, trashed_at = NULL, revision = revision + 1,
                        updated_at = ?2 WHERE id = ?1",
                params![id, at],
            ),
            "trashed" => tx.execute(
                "UPDATE epics SET trashed_at = ?2, revision = revision + 1, updated_at = ?2
                        WHERE id = ?1",
                params![id, at],
            ),
            _ => return Err(Error::Invalid(format!("unknown epic action {action}"))),
        }
        .map_err(sql_error)?;
        let after = epic_in(&tx, id)?;
        record_activity(
            &tx,
            ("epic", id),
            &at,
            action,
            &format!("{} epic", uppercase_first(action)),
            Some(serde_json::to_value(&before).unwrap()),
            Some(serde_json::to_value(&after).unwrap()),
        )?;
        let mut changed = vec![id.to_string()];
        if action == "archived" {
            // Archiving an epic hides its tasks from planning, so theirs stop blocking, as when
            // the tasks themselves are archived. (An epic is archived before it can be trashed.)
            changed.extend(super::tasks::unblock_dependents(
                &tx,
                &super::tasks::epic_task_ids(&tx, id)?,
                &format!("epic {:?} was archived", after.title),
                &format!("epic {id} was archived"),
                &at,
            )?);
        }
        bump_store_revision(&tx, &at)?;
        tx.commit().map_err(sql_error)?;
        Ok((after, changed))
    }
}

fn uppercase_first(value: &str) -> String {
    let mut chars = value.chars();
    chars
        .next()
        .map(|first| first.to_uppercase().collect::<String>() + chars.as_str())
        .unwrap_or_default()
}

impl PlannerService {
    pub fn epics(&self, include_archived: bool, include_trashed: bool) -> Result<Vec<Epic>> {
        self.store()?.list_epics(include_archived, include_trashed)
    }

    pub fn create_epic(&self, input: CreateEpic) -> Result<Epic> {
        self.write_store()?.create_epic(input)
    }

    pub fn update_epic(&self, id: &str, input: UpdateEpic) -> Result<Epic> {
        self.write_store()?.update_epic(id, input)
    }

    pub fn update_epic_changing(&self, id: &str, input: UpdateEpic) -> Result<(Epic, Vec<String>)> {
        self.write_store()?.update_epic_changing(id, input)
    }

    pub fn archive_epic(&self, id: &str, expected_revision: i64) -> Result<Epic> {
        self.write_store()?.archive_epic(id, expected_revision)
    }

    pub fn archive_epic_changing(
        &self,
        id: &str,
        expected_revision: i64,
    ) -> Result<(Epic, Vec<String>)> {
        self.write_store()?
            .archive_epic_changing(id, expected_revision)
    }

    pub fn restore_epic(&self, id: &str, expected_revision: i64) -> Result<Epic> {
        self.write_store()?.restore_epic(id, expected_revision)
    }

    pub fn trash_epic(&self, id: &str, expected_revision: i64) -> Result<Epic> {
        self.write_store()?.trash_epic(id, expected_revision)
    }
}
