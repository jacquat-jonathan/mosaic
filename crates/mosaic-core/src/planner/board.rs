//! Work-in-progress limits on the Board's columns. A limit belongs to the vault's Board, so it is
//! kept in the planner database beside the tasks it counts, and an agent reads and sets it there.
//!
//! The table is additive and made on the first limit, without a schema version: Mosaic 1.2.0 opens
//! any planner at schema 7, never reads or rewrites a table it doesn't know, and its backups and
//! restores copy the whole database, so the limits survive it. A planner with no limits has no
//! `board_columns` table at all.

use super::service::PlannerService;
use super::{PlannerStore, TaskStatus, bump_store_revision, now, record_activity, sql_error};
use crate::error::{Error, Result};
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;

/// The highest limit a column takes: a Board column with more cards than this has no use for one.
pub const MAX_COLUMN_LIMIT: u32 = 999;

/// The Board's columns in their order on the Board.
const STATUSES: [TaskStatus; 5] = [
    TaskStatus::New,
    TaskStatus::Blocked,
    TaskStatus::InProgress,
    TaskStatus::InQa,
    TaskStatus::Done,
];

/// One Board column: how many cards it holds and its work-in-progress limit.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub struct BoardColumn {
    pub status: TaskStatus,
    /// The cards in this column on the active Board, in every epic and whatever the app's search or
    /// filters show: top-level tasks that aren't archived or in Trash, nor in an archived or
    /// trashed epic. Subtasks are shown inside their task's card and don't count.
    pub tasks: u32,
    /// At most this many cards are meant to be in the column; `None`: no limit. Never enforced:
    /// moving a task into a full column works and the Board shows it as over its limit.
    pub limit: Option<u32>,
}

impl BoardColumn {
    pub fn over_limit(&self) -> bool {
        self.limit.is_some_and(|limit| self.tasks > limit)
    }
}

pub fn status_title(status: TaskStatus) -> &'static str {
    match status {
        TaskStatus::New => "New",
        TaskStatus::Blocked => "Blocked",
        TaskStatus::InProgress => "In progress",
        TaskStatus::InQa => "In QA",
        TaskStatus::Done => "Done",
    }
}

fn has_table(conn: &Connection) -> Result<bool> {
    conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'board_columns')",
        [],
        |row| row.get(0),
    )
    .map_err(sql_error)
}

fn validate(limit: Option<u32>) -> Result<()> {
    match limit {
        Some(limit) if !(1..=MAX_COLUMN_LIMIT).contains(&limit) => Err(Error::Invalid(format!(
            "a column limit is a whole number from 1 to {MAX_COLUMN_LIMIT}, or none to remove it"
        ))),
        _ => Ok(()),
    }
}

fn columns_in(conn: &Connection) -> Result<Vec<BoardColumn>> {
    let mut counts = HashMap::new();
    let mut stmt = conn
        .prepare(
            "SELECT t.status, COUNT(*) FROM tasks t LEFT JOIN epics e ON e.id = t.epic_id
             WHERE t.parent_id IS NULL AND t.archived_at IS NULL AND t.trashed_at IS NULL
               AND e.archived_at IS NULL AND e.trashed_at IS NULL
             GROUP BY t.status",
        )
        .map_err(sql_error)?;
    for row in stmt
        .query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, u32>(1)?))
        })
        .map_err(sql_error)?
    {
        let (status, count) = row.map_err(sql_error)?;
        counts.insert(status, count);
    }
    let mut limits = HashMap::new();
    if has_table(conn)? {
        let mut stmt = conn
            .prepare("SELECT status, wip_limit FROM board_columns")
            .map_err(sql_error)?;
        for row in stmt
            .query_map([], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?))
            })
            .map_err(sql_error)?
        {
            let (status, limit) = row.map_err(sql_error)?;
            // A value this version wouldn't write (a newer Mosaic's, or a hand edit) is left alone
            // and read as no limit.
            if let Ok(limit) = u32::try_from(limit)
                && validate(Some(limit)).is_ok()
            {
                limits.insert(status, limit);
            }
        }
    }
    Ok(STATUSES
        .iter()
        .map(|&status| BoardColumn {
            status,
            tasks: counts.get(status.as_str()).copied().unwrap_or(0),
            limit: limits.get(status.as_str()).copied(),
        })
        .collect())
}

impl PlannerStore {
    /// Every Board column in order, with its card count and limit.
    pub fn board_columns(&self) -> Result<Vec<BoardColumn>> {
        columns_in(&self.conn)
    }

    /// Sets (`Some`) or removes (`None`) a column's limit, recorded in the planner's activity.
    /// Setting the limit it already has changes nothing.
    pub fn set_column_limit(
        &mut self,
        status: TaskStatus,
        limit: Option<u32>,
    ) -> Result<Vec<BoardColumn>> {
        validate(limit)?;
        let tx = super::write_transaction(&mut self.conn)?;
        let before = if has_table(&tx)? {
            tx.query_row(
                "SELECT wip_limit FROM board_columns WHERE status = ?1",
                [status.as_str()],
                |row| row.get::<_, i64>(0),
            )
            .optional()
            .map_err(sql_error)?
        } else {
            None
        };
        if before == limit.map(i64::from) {
            drop(tx);
            return self.board_columns();
        }
        let at = now();
        tx.execute_batch(
            "CREATE TABLE IF NOT EXISTS board_columns (
                status TEXT PRIMARY KEY,
                wip_limit INTEGER NOT NULL CHECK(wip_limit >= 1),
                updated_at TEXT NOT NULL
             )",
        )
        .map_err(sql_error)?;
        match limit {
            Some(limit) => tx.execute(
                "INSERT INTO board_columns(status, wip_limit, updated_at) VALUES (?1, ?2, ?3)
                 ON CONFLICT(status) DO UPDATE SET wip_limit = ?2, updated_at = ?3",
                params![status.as_str(), limit, at],
            ),
            None => tx.execute(
                "DELETE FROM board_columns WHERE status = ?1",
                [status.as_str()],
            ),
        }
        .map_err(sql_error)?;
        let title = status_title(status);
        let summary = match limit {
            Some(limit) => format!("Set the {title} column's limit to {limit}"),
            None => format!("Removed the {title} column's limit"),
        };
        let snapshot = |limit: Option<i64>| serde_json::json!({ "status": status, "limit": limit });
        record_activity(
            &tx,
            ("board_column", status.as_str()),
            &at,
            "updated",
            &summary,
            Some(&snapshot(before)),
            Some(&snapshot(limit.map(i64::from))),
        )?;
        bump_store_revision(&tx, &at)?;
        let columns = columns_in(&tx)?;
        tx.commit().map_err(sql_error)?;
        Ok(columns)
    }
}

impl PlannerService {
    pub fn board_columns(&self) -> Result<Vec<BoardColumn>> {
        self.store()?.board_columns()
    }

    pub fn set_column_limit(
        &self,
        status: TaskStatus,
        limit: Option<u32>,
    ) -> Result<Vec<BoardColumn>> {
        self.write_store()?.set_column_limit(status, limit)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::planner::{CreateEpic, CreateTask, SCHEMA_VERSION};

    fn add(
        store: &mut PlannerStore,
        status: TaskStatus,
        epic: Option<&str>,
        parent: Option<&str>,
    ) -> crate::planner::PlannerTask {
        store
            .create_task(CreateTask {
                epic_id: epic.map(str::to_string),
                parent_id: parent.map(str::to_string),
                title: "Task".into(),
                description: String::new(),
                status,
                due_date: None,
                estimate_minutes: None,
                recurrence_rule: None,
            })
            .unwrap()
    }

    fn column(columns: &[BoardColumn], status: TaskStatus) -> BoardColumn {
        columns.iter().find(|c| c.status == status).unwrap().clone()
    }

    #[test]
    fn limits_are_validated_set_read_back_and_removed() {
        let mut store = PlannerStore::in_memory().unwrap();
        let columns = store.board_columns().unwrap();
        let order: Vec<_> = columns.iter().map(|c| c.status).collect();
        assert_eq!(order, STATUSES);
        assert!(columns.iter().all(|c| c.limit.is_none() && c.tasks == 0));
        for refused in [0, MAX_COLUMN_LIMIT + 1] {
            assert!(matches!(
                store.set_column_limit(TaskStatus::InProgress, Some(refused)),
                Err(Error::Invalid(_))
            ));
        }
        let revision = store.summary().unwrap().revision;
        let set = store
            .set_column_limit(TaskStatus::InProgress, Some(5))
            .unwrap();
        assert_eq!(column(&set, TaskStatus::InProgress).limit, Some(5));
        assert_eq!(store.board_columns().unwrap(), set);
        assert_eq!(store.summary().unwrap().revision, revision + 1);
        // The same limit again changes nothing, not even the revision.
        store
            .set_column_limit(TaskStatus::InProgress, Some(5))
            .unwrap();
        assert_eq!(store.summary().unwrap().revision, revision + 1);
        store
            .set_column_limit(TaskStatus::Done, Some(MAX_COLUMN_LIMIT))
            .unwrap();
        let cleared = store
            .set_column_limit(TaskStatus::InProgress, None)
            .unwrap();
        assert_eq!(column(&cleared, TaskStatus::InProgress).limit, None);
        assert_eq!(
            column(&cleared, TaskStatus::Done).limit,
            Some(MAX_COLUMN_LIMIT)
        );
        let feed = store.activity("board_column", "in-progress").unwrap();
        let summaries: Vec<_> = feed.iter().map(|e| e.summary.as_str()).collect();
        assert_eq!(
            summaries,
            [
                "Set the In progress column's limit to 5",
                "Removed the In progress column's limit"
            ]
        );
    }

    #[test]
    fn a_column_counts_the_cards_on_the_active_board_and_is_never_a_block() {
        let mut store = PlannerStore::in_memory().unwrap();
        let epic = store
            .create_epic(CreateEpic {
                title: "Launch".into(),
                description: String::new(),
                color: "#5b8def".into(),
            })
            .unwrap();
        let shelved = store
            .create_epic(CreateEpic {
                title: "Later".into(),
                description: String::new(),
                color: "#5b8def".into(),
            })
            .unwrap();
        store
            .set_column_limit(TaskStatus::InProgress, Some(1))
            .unwrap();
        let parent = add(&mut store, TaskStatus::InProgress, Some(&epic.id), None).id;
        add(&mut store, TaskStatus::InProgress, None, None);
        // A subtask is part of its task's card.
        add(
            &mut store,
            TaskStatus::InProgress,
            Some(&epic.id),
            Some(&parent),
        );
        let archived = add(&mut store, TaskStatus::InProgress, None, None);
        store.archive_task(&archived.id, archived.revision).unwrap();
        add(&mut store, TaskStatus::InProgress, Some(&shelved.id), None);
        let shelved = store
            .list_epics(false, false)
            .unwrap()
            .into_iter()
            .find(|e| e.id == shelved.id)
            .unwrap();
        store.archive_epic(&shelved.id, shelved.revision).unwrap();
        add(&mut store, TaskStatus::New, None, None);

        let columns = store.board_columns().unwrap();
        let progress = column(&columns, TaskStatus::InProgress);
        assert_eq!((progress.tasks, progress.limit), (2, Some(1)));
        assert!(progress.over_limit());
        assert_eq!(column(&columns, TaskStatus::New).tasks, 1);
        assert!(!column(&columns, TaskStatus::New).over_limit());
    }

    /// Mosaic 1.2.0 reads planner schema 7 and refuses only a newer one. A limit leaves the schema
    /// at 7, 1.2.0's own writes leave the limit alone, and a planner it never saw a limit in has no
    /// new table at all.
    #[test]
    fn limits_keep_the_planner_readable_and_writable_by_mosaic_1_2_0() {
        let dir = tempfile::tempdir().unwrap();
        // A planner as 1.2.0 leaves it: schema 7, no board_columns table.
        drop(PlannerStore::open(dir.path()).unwrap());
        let database = dir.path().join(".mosaic/planner.sqlite3");
        let tables = |conn: &Connection| -> i64 {
            conn.query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE name = 'board_columns'",
                [],
                |row| row.get(0),
            )
            .unwrap()
        };
        let mut store = PlannerStore::open(dir.path()).unwrap();
        assert!(
            store
                .board_columns()
                .unwrap()
                .iter()
                .all(|c| c.limit.is_none())
        );
        assert_eq!(tables(&store.conn), 0, "reading makes no table");

        store.set_column_limit(TaskStatus::InQa, Some(3)).unwrap();
        drop(store);
        let old = Connection::open(&database).unwrap();
        let (user_version, meta): (i64, i64) = old
            .query_row(
                "SELECT (SELECT user_version FROM pragma_user_version), schema_version FROM planner_meta",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        assert_eq!((user_version, meta), (7, 7));
        assert_eq!(
            SCHEMA_VERSION, 7,
            "1.2.0 shipped schema 7; a bump would lock it out"
        );
        // 1.2.0 writes a task with the columns it knows and bumps the revision.
        old.execute_batch(
            "INSERT INTO tasks(id, title, description, status, position, revision, created_at,
                               updated_at)
             VALUES ('old', 'From 1.2.0', '', 'in-qa', 1024, 1, '2026-12-01T00:00:00.000Z',
                     '2026-12-01T00:00:00.000Z');
             UPDATE planner_meta SET revision = revision + 1;",
        )
        .unwrap();
        drop(old);

        let store = PlannerStore::open(dir.path()).unwrap();
        let qa = column(&store.board_columns().unwrap(), TaskStatus::InQa);
        assert_eq!((qa.tasks, qa.limit), (1, Some(3)));
    }

    #[test]
    fn an_agent_without_planner_scope_cant_set_a_limit() {
        let dir = tempfile::tempdir().unwrap();
        let agent = crate::Workspace::open(dir.path())
            .unwrap()
            .with_source(crate::history::Source::Agent)
            .with_change_allowlist(vec!["Daily".into()]);
        assert!(matches!(
            agent.planner.set_column_limit(TaskStatus::New, Some(2)),
            Err(Error::Denied(_))
        ));
        assert!(agent.planner.board_columns().is_ok());
    }
}
