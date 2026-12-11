use super::service::PlannerService;
use super::{
    ACTIVITY_SELECT, ActivityEntry, PlannerStore, PlannerSummary, activity_row, now, sql_error,
};
use crate::error::Result;
use serde::Serialize;

#[derive(Debug, Serialize)]
struct PlannerExport {
    format_version: u32,
    exported_at: String,
    summary: PlannerSummary,
    epics: Vec<super::Epic>,
    tasks: Vec<super::PlannerTask>,
    work_sessions: Vec<super::WorkSession>,
    events: Vec<super::PlannerEvent>,
    event_exceptions: Vec<EventException>,
    todos: Vec<super::Todo>,
    todo_sections: Vec<super::TodoSection>,
    activity: Vec<ActivityEntry>,
}

/// A cancelled or replaced occurrence of a recurring event.
#[derive(Debug, Serialize)]
struct EventException {
    series_id: String,
    occurrence_key: String,
    action: String,
    replacement_event_id: Option<String>,
}

/// One export and the state it was taken at.
#[derive(Debug)]
pub struct PlannerExportSnapshot {
    pub revision: i64,
    pub exported_at: String,
    pub content: String,
}

impl PlannerStore {
    fn all_activity(&self) -> Result<Vec<ActivityEntry>> {
        let mut statement = self
            .conn
            .prepare(&format!("{ACTIVITY_SELECT} ORDER BY id"))
            .map_err(sql_error)?;
        statement
            .query_map([], activity_row)
            .map_err(sql_error)?
            .collect::<std::result::Result<_, _>>()
            .map_err(sql_error)
    }

    /// Every event, including the ones that replace an occurrence of a series (which `list_events`
    /// leaves out because the calendar shows them through their series).
    fn all_events(&self) -> Result<Vec<super::PlannerEvent>> {
        let mut statement = self
            .conn
            .prepare(&format!(
                "SELECT {} FROM events ORDER BY start_value, id",
                super::calendar::EVENT_COLUMNS
            ))
            .map_err(sql_error)?;
        statement
            .query_map([], super::calendar::row_to_event)
            .map_err(sql_error)?
            .collect::<std::result::Result<_, _>>()
            .map_err(sql_error)
    }

    fn all_event_exceptions(&self) -> Result<Vec<EventException>> {
        let mut statement = self
            .conn
            .prepare(
                "SELECT series_id, occurrence_key, action, replacement_event_id
                 FROM event_exceptions ORDER BY series_id, occurrence_key",
            )
            .map_err(sql_error)?;
        statement
            .query_map([], |row| {
                Ok(EventException {
                    series_id: row.get(0)?,
                    occurrence_key: row.get(1)?,
                    action: row.get(2)?,
                    replacement_event_id: row.get(3)?,
                })
            })
            .map_err(sql_error)?
            .collect::<std::result::Result<_, _>>()
            .map_err(sql_error)
    }

    pub fn export_json(&self) -> Result<String> {
        let read = self.conn.unchecked_transaction().map_err(sql_error)?;
        let json = self.export_json_at(&now())?;
        read.finish().map_err(sql_error)?;
        Ok(json)
    }

    /// The JSON export stamped with `exported_at`, so the same planner revision gives the same
    /// bytes (MCP pages one export over several calls).
    pub fn export_json_at(&self, exported_at: &str) -> Result<String> {
        let export = PlannerExport {
            format_version: 2,
            exported_at: exported_at.to_string(),
            summary: self.summary()?,
            epics: self.list_epics(true, true)?,
            tasks: self.list_tasks(true, true)?,
            work_sessions: self.list_work_sessions(None, true)?,
            events: self.all_events()?,
            event_exceptions: self.all_event_exceptions()?,
            todos: self.list_todos()?,
            todo_sections: self.list_todo_sections()?,
            activity: self.all_activity()?,
        };
        serde_json::to_string_pretty(&export)
            .map(|value| format!("{value}\n"))
            .map_err(|error| crate::error::Error::Invalid(error.to_string()))
    }

    pub fn export_csv(&self) -> Result<String> {
        let mut output = vec![
            "entity_type,id,parent_id,epic_id,status,title,start,end,due_date,estimate_minutes,archived_at,trashed_at,remind_at".to_string(),
        ];
        for epic in self.list_epics(true, true)? {
            output.push(csv_row(&[
                "epic",
                &epic.id,
                "",
                &epic.id,
                "",
                &epic.title,
                "",
                "",
                "",
                "",
                epic.archived_at.as_deref().unwrap_or(""),
                epic.trashed_at.as_deref().unwrap_or(""),
                "",
            ]));
        }
        for task in self.list_tasks(true, true)? {
            output.push(csv_row(&[
                "task",
                &task.id,
                task.parent_id.as_deref().unwrap_or(""),
                task.epic_id.as_deref().unwrap_or(""),
                task.status.as_str(),
                &task.title,
                "",
                "",
                task.due_date.as_deref().unwrap_or(""),
                &task
                    .estimate_minutes
                    .map(|value| value.to_string())
                    .unwrap_or_default(),
                task.archived_at.as_deref().unwrap_or(""),
                task.trashed_at.as_deref().unwrap_or(""),
                task.remind_at.as_deref().unwrap_or(""),
            ]));
        }
        for session in self.list_work_sessions(None, true)? {
            output.push(csv_row(&[
                "work_session",
                &session.id,
                &session.task_id,
                "",
                &session.state,
                "",
                &session.start_value,
                &session.end_value,
                "",
                "",
                "",
                "",
                "",
            ]));
        }
        // `parent_id` is the series an occurrence replacement belongs to.
        for event in self.all_events()? {
            output.push(csv_row(&[
                "event",
                &event.id,
                event.series_id.as_deref().unwrap_or(""),
                event.epic_id.as_deref().unwrap_or(""),
                "",
                &event.title,
                &event.start_value,
                &event.end_value,
                "",
                "",
                event.archived_at.as_deref().unwrap_or(""),
                event.trashed_at.as_deref().unwrap_or(""),
                "",
            ]));
        }
        // `parent_id` is the series, `status` cancelled or replaced, `start` the occurrence and
        // `id` the replacement event, if any.
        for exception in self.all_event_exceptions()? {
            output.push(csv_row(&[
                "event_exception",
                exception.replacement_event_id.as_deref().unwrap_or(""),
                &exception.series_id,
                "",
                &exception.action,
                "",
                &exception.occurrence_key,
                "",
                "",
                "",
                "",
                "",
                "",
            ]));
        }
        // `parent_id` is the linked task, `status` done or open, `end` when it was ticked.
        for todo in self.list_todos()? {
            output.push(csv_row(&[
                "todo",
                &todo.id,
                todo.task_id.as_deref().unwrap_or(""),
                "",
                if todo.completed_at.is_some() {
                    "done"
                } else {
                    "open"
                },
                &todo.title,
                "",
                todo.completed_at.as_deref().unwrap_or(""),
                "",
                "",
                "",
                "",
                todo.remind_at.as_deref().unwrap_or(""),
            ]));
        }
        Ok(format!("{}\r\n", output.join("\r\n")))
    }
}

/// The `title` column: free text, which may come from an imported calendar or an agent.
const CSV_TITLE: usize = 5;

fn csv_row(values: &[&str]) -> String {
    values
        .iter()
        .enumerate()
        .map(|(column, value)| {
            // Spreadsheets evaluate a cell starting with one of these as a formula, quoted or
            // not; a leading apostrophe makes them show it as text.
            let value =
                if column == CSV_TITLE && value.starts_with(['=', '+', '-', '@', '\t', '\r']) {
                    format!("'{value}")
                } else {
                    (*value).to_string()
                };
            format!("\"{}\"", value.replace('"', "\"\""))
        })
        .collect::<Vec<_>>()
        .join(",")
}

impl PlannerService {
    pub fn export_json(&self) -> Result<String> {
        self.store()?.export_json()
    }

    pub fn export_csv(&self) -> Result<String> {
        let store = self.store()?;
        let read = store.conn.unchecked_transaction().map_err(sql_error)?;
        let csv = store.export_csv()?;
        read.finish().map_err(sql_error)?;
        Ok(csv)
    }

    /// The `json` or `csv` export with the planner revision it reflects, read under one lock.
    /// `exported_at` stamps the JSON export (default now; CSV has no timestamp), so the same
    /// revision and stamp give the same bytes.
    pub fn export_snapshot(
        &self,
        format: &str,
        exported_at: Option<&str>,
    ) -> Result<PlannerExportSnapshot> {
        let store = self.store()?;
        let exported_at = exported_at.map_or_else(now, str::to_string);
        // One read transaction: another process (the app while an agent pages an export) can't
        // change the planner between the reads, so the content matches its revision.
        let read = store.conn.unchecked_transaction().map_err(sql_error)?;
        let revision = store.summary()?.revision;
        let content = match format {
            "json" => store.export_json_at(&exported_at)?,
            "csv" => store.export_csv()?,
            _ => {
                return Err(crate::error::Error::Invalid(
                    "planner export must be JSON or CSV".into(),
                ));
            }
        };
        read.finish().map_err(sql_error)?;
        Ok(PlannerExportSnapshot {
            revision,
            exported_at,
            content,
        })
    }
}
