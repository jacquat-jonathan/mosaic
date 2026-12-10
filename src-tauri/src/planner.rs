use crate::{AppState, CmdResult};
use mosaic_core::Error;
use mosaic_core::Workspace;
use mosaic_core::planner::{
    ActivityEntry, CalendarRange, CreateEpic, CreateEvent, CreateTask, CreateTodo,
    CreateWorkSession, Epic, FutureSessionPolicy, IcalImportPreview, IcalImportResult, MoveTask,
    PlannerEvent, PlannerStore, PlannerSummary, PlannerTask, Todo, UpdateEpic, UpdateEvent,
    UpdateTask, UpdateTodo, UpdateWorkSession, WorkSession,
};
use serde::Serialize;
use std::sync::Arc;
use tauri::{AppHandle, Emitter, Manager, State};

#[derive(Clone, Serialize)]
pub(crate) struct PlannerChanged {
    session: crate::VaultSession,
    root: String,
    revision: i64,
    affected_ids: Vec<String>,
}

pub(crate) fn changed(
    app: &AppHandle,
    workspace: &Arc<Workspace>,
    affected_ids: Vec<String>,
) -> CmdResult<()> {
    let Some(session) = app.state::<AppState>().session_for(workspace) else {
        return Ok(());
    };
    app.emit(
        "planner-changed",
        PlannerChanged {
            session,
            root: workspace.vault.root().display().to_string(),
            revision: workspace.planner.summary()?.revision,
            affected_ids,
        },
    )
    .ok();
    Ok(())
}

#[tauri::command(async)]
#[specta::specta]
pub(crate) fn planner_summary(state: State<AppState>) -> CmdResult<PlannerSummary> {
    state.get()?.planner.summary()
}

#[tauri::command(async)]
#[specta::specta]
pub(crate) fn planner_activity(
    state: State<AppState>,
    entity_kind: String,
    entity_id: String,
) -> CmdResult<Vec<ActivityEntry>> {
    state.get()?.planner.activity(&entity_kind, &entity_id)
}

#[tauri::command(async)]
#[specta::specta]
pub(crate) fn planner_epics(
    state: State<AppState>,
    include_archived: bool,
    include_trashed: bool,
) -> CmdResult<Vec<Epic>> {
    state
        .get()?
        .planner
        .epics(include_archived, include_trashed)
}

#[tauri::command(async)]
#[specta::specta]
pub(crate) fn planner_tasks(
    state: State<AppState>,
    include_archived: bool,
    include_trashed: bool,
) -> CmdResult<Vec<PlannerTask>> {
    state
        .get()?
        .planner
        .tasks(include_archived, include_trashed)
}

#[tauri::command(async)]
#[specta::specta]
pub(crate) fn planner_create_epic(
    app: AppHandle,
    state: State<AppState>,
    input: CreateEpic,
) -> CmdResult<Epic> {
    let workspace = state.get()?;
    let epic = workspace.planner.create_epic(input)?;
    changed(&app, &workspace, vec![epic.id.clone()])?;
    Ok(epic)
}

#[tauri::command(async)]
#[specta::specta]
pub(crate) fn planner_update_epic(
    app: AppHandle,
    state: State<AppState>,
    id: String,
    input: UpdateEpic,
) -> CmdResult<Epic> {
    let workspace = state.get()?;
    let (epic, affected) = workspace.planner.update_epic_changing(&id, input)?;
    changed(&app, &workspace, affected)?;
    Ok(epic)
}

macro_rules! epic_lifecycle {
    ($name:ident, $method:ident) => {
        #[tauri::command(async)]
        #[specta::specta]
        pub(crate) fn $name(
            app: AppHandle,
            state: State<AppState>,
            id: String,
            expected_revision: i64,
        ) -> CmdResult<Epic> {
            let workspace = state.get()?;
            let epic = workspace.planner.$method(&id, expected_revision)?;
            changed(&app, &workspace, vec![epic.id.clone()])?;
            Ok(epic)
        }
    };
}

epic_lifecycle!(planner_archive_epic, archive_epic);
epic_lifecycle!(planner_restore_epic, restore_epic);
epic_lifecycle!(planner_trash_epic, trash_epic);

#[tauri::command(async)]
#[specta::specta]
pub(crate) fn planner_create_task(
    app: AppHandle,
    state: State<AppState>,
    input: CreateTask,
) -> CmdResult<PlannerTask> {
    let workspace = state.get()?;
    let task = workspace.planner.create_task(input)?;
    changed(&app, &workspace, vec![task.id.clone()])?;
    Ok(task)
}

#[tauri::command(async)]
#[specta::specta]
pub(crate) fn planner_update_task(
    app: AppHandle,
    state: State<AppState>,
    id: String,
    input: UpdateTask,
) -> CmdResult<PlannerTask> {
    let workspace = state.get()?;
    let task = workspace.planner.update_task(&id, input)?;
    changed(&app, &workspace, vec![task.id.clone()])?;
    Ok(task)
}

#[tauri::command(async)]
#[specta::specta]
pub(crate) fn planner_move_task(
    app: AppHandle,
    state: State<AppState>,
    id: String,
    input: MoveTask,
) -> CmdResult<PlannerTask> {
    let workspace = state.get()?;
    let (task, affected) = workspace.planner.move_task_changing(&id, input)?;
    changed(&app, &workspace, affected)?;
    Ok(task)
}

#[tauri::command(async)]
#[specta::specta]
pub(crate) fn planner_complete_task(
    app: AppHandle,
    state: State<AppState>,
    id: String,
    expected_revision: i64,
    allow_incomplete_subtasks: bool,
    future_sessions: FutureSessionPolicy,
) -> CmdResult<PlannerTask> {
    let workspace = state.get()?;
    let task = workspace.planner.complete_task(
        &id,
        expected_revision,
        allow_incomplete_subtasks,
        future_sessions,
    )?;
    changed(&app, &workspace, vec![task.id.clone()])?;
    Ok(task)
}

/// Sets the task's reminder to `remind_at` (an RFC 3339 instant, stored in UTC), or clears it
/// when it's null.
#[tauri::command(async)]
#[specta::specta]
pub(crate) fn planner_set_task_reminder(
    app: AppHandle,
    state: State<AppState>,
    id: String,
    expected_revision: i64,
    remind_at: Option<String>,
) -> CmdResult<PlannerTask> {
    let workspace = state.get()?;
    let task = workspace
        .planner
        .set_task_reminder(&id, expected_revision, remind_at.as_deref())?;
    changed(&app, &workspace, vec![task.id.clone()])?;
    Ok(task)
}

macro_rules! task_lifecycle {
    ($name:ident, $method:ident) => {
        #[tauri::command(async)]
        #[specta::specta]
        pub(crate) fn $name(
            app: AppHandle,
            state: State<AppState>,
            id: String,
            expected_revision: i64,
        ) -> CmdResult<PlannerTask> {
            let workspace = state.get()?;
            let task = workspace.planner.$method(&id, expected_revision)?;
            changed(&app, &workspace, vec![task.id.clone()])?;
            Ok(task)
        }
    };
}

task_lifecycle!(planner_reopen_task, reopen_task);
task_lifecycle!(planner_archive_task, archive_task);
task_lifecycle!(planner_restore_task, restore_task);
task_lifecycle!(planner_trash_task, trash_task);

#[tauri::command(async)]
#[specta::specta]
pub(crate) fn planner_todos(state: State<AppState>) -> CmdResult<Vec<Todo>> {
    state.get()?.planner.todos()
}

#[tauri::command(async)]
#[specta::specta]
pub(crate) fn planner_create_todo(
    app: AppHandle,
    state: State<AppState>,
    input: CreateTodo,
) -> CmdResult<Todo> {
    let workspace = state.get()?;
    let todo = workspace.planner.create_todo(input)?;
    changed(&app, &workspace, vec![todo.id.clone()])?;
    Ok(todo)
}

#[tauri::command(async)]
#[specta::specta]
pub(crate) fn planner_update_todo(
    app: AppHandle,
    state: State<AppState>,
    id: String,
    input: UpdateTodo,
) -> CmdResult<Todo> {
    let workspace = state.get()?;
    let todo = workspace.planner.update_todo(&id, input)?;
    changed(&app, &workspace, vec![todo.id.clone()])?;
    Ok(todo)
}

/// Sets the to-do's reminder to `remind_at` (an RFC 3339 instant, stored in UTC), or clears it
/// when it's null.
#[tauri::command(async)]
#[specta::specta]
pub(crate) fn planner_set_todo_reminder(
    app: AppHandle,
    state: State<AppState>,
    id: String,
    expected_revision: i64,
    remind_at: Option<String>,
) -> CmdResult<Todo> {
    let workspace = state.get()?;
    let todo = workspace
        .planner
        .set_todo_reminder(&id, expected_revision, remind_at.as_deref())?;
    changed(&app, &workspace, vec![todo.id.clone()])?;
    Ok(todo)
}

/// Moves a to-do before `before_id`, or to the end of the list when it's null.
#[tauri::command(async)]
#[specta::specta]
pub(crate) fn planner_move_todo(
    app: AppHandle,
    state: State<AppState>,
    id: String,
    expected_revision: i64,
    before_id: Option<String>,
) -> CmdResult<Vec<Todo>> {
    let workspace = state.get()?;
    let todos = workspace
        .planner
        .move_todo(&id, expected_revision, before_id.as_deref())?;
    changed(&app, &workspace, vec![id])?;
    Ok(todos)
}

#[tauri::command(async)]
#[specta::specta]
pub(crate) fn planner_delete_todo(
    app: AppHandle,
    state: State<AppState>,
    id: String,
    expected_revision: i64,
) -> CmdResult<()> {
    let workspace = state.get()?;
    workspace.planner.delete_todo(&id, expected_revision)?;
    changed(&app, &workspace, vec![id])?;
    Ok(())
}

#[tauri::command(async)]
#[specta::specta]
pub(crate) fn planner_clear_completed_todos(
    app: AppHandle,
    state: State<AppState>,
) -> CmdResult<u32> {
    let workspace = state.get()?;
    let removed = workspace.planner.clear_completed_todos()?;
    changed(&app, &workspace, vec![])?;
    Ok(removed as u32)
}

#[tauri::command(async)]
#[specta::specta]
pub(crate) fn planner_work_sessions(
    state: State<AppState>,
    task_id: Option<String>,
    include_cancelled: bool,
) -> CmdResult<Vec<WorkSession>> {
    state
        .get()?
        .planner
        .work_sessions(task_id.as_deref(), include_cancelled)
}

#[tauri::command(async)]
#[specta::specta]
pub(crate) fn planner_create_work_session(
    app: AppHandle,
    state: State<AppState>,
    input: CreateWorkSession,
) -> CmdResult<WorkSession> {
    let workspace = state.get()?;
    let session = workspace.planner.create_work_session(input)?;
    changed(
        &app,
        &workspace,
        vec![session.id.clone(), session.task_id.clone()],
    )?;
    Ok(session)
}

#[tauri::command(async)]
#[specta::specta]
pub(crate) fn planner_update_work_session(
    app: AppHandle,
    state: State<AppState>,
    id: String,
    input: UpdateWorkSession,
) -> CmdResult<WorkSession> {
    let workspace = state.get()?;
    let session = workspace.planner.update_work_session(&id, input)?;
    changed(
        &app,
        &workspace,
        vec![session.id.clone(), session.task_id.clone()],
    )?;
    Ok(session)
}

#[tauri::command(async)]
#[specta::specta]
pub(crate) fn planner_cancel_work_session(
    app: AppHandle,
    state: State<AppState>,
    id: String,
    expected_revision: i64,
) -> CmdResult<WorkSession> {
    let workspace = state.get()?;
    let session = workspace
        .planner
        .cancel_work_session(&id, expected_revision)?;
    changed(
        &app,
        &workspace,
        vec![session.id.clone(), session.task_id.clone()],
    )?;
    Ok(session)
}

#[tauri::command(async)]
#[specta::specta]
pub(crate) fn planner_calendar_range(
    state: State<AppState>,
    from: String,
    to: String,
) -> CmdResult<CalendarRange> {
    state.get()?.planner.calendar_range(&from, &to)
}

#[tauri::command(async)]
#[specta::specta]
pub(crate) fn planner_events(
    state: State<AppState>,
    include_archived: bool,
    include_trashed: bool,
) -> CmdResult<Vec<PlannerEvent>> {
    state
        .get()?
        .planner
        .events(include_archived, include_trashed)
}

#[tauri::command(async)]
#[specta::specta]
pub(crate) fn planner_create_event(
    app: AppHandle,
    state: State<AppState>,
    input: CreateEvent,
) -> CmdResult<PlannerEvent> {
    let workspace = state.get()?;
    let event = workspace.planner.create_event(input)?;
    changed(&app, &workspace, vec![event.id.clone()])?;
    Ok(event)
}

#[tauri::command(async)]
#[specta::specta]
pub(crate) fn planner_update_event(
    app: AppHandle,
    state: State<AppState>,
    id: String,
    input: UpdateEvent,
) -> CmdResult<PlannerEvent> {
    let workspace = state.get()?;
    let event = workspace.planner.update_event(&id, input)?;
    changed(&app, &workspace, vec![event.id.clone()])?;
    Ok(event)
}

macro_rules! event_lifecycle {
    ($name:ident, $method:ident) => {
        #[tauri::command(async)]
        #[specta::specta]
        pub(crate) fn $name(
            app: AppHandle,
            state: State<AppState>,
            id: String,
            expected_revision: i64,
        ) -> CmdResult<PlannerEvent> {
            let workspace = state.get()?;
            let event = workspace.planner.$method(&id, expected_revision)?;
            changed(&app, &workspace, vec![event.id.clone()])?;
            Ok(event)
        }
    };
}

event_lifecycle!(planner_archive_event, archive_event);
event_lifecycle!(planner_restore_event, restore_event);
event_lifecycle!(planner_trash_event, trash_event);

#[tauri::command(async)]
#[specta::specta]
pub(crate) fn planner_cancel_event_occurrence(
    app: AppHandle,
    state: State<AppState>,
    series_id: String,
    expected_revision: i64,
    occurrence_key: String,
) -> CmdResult<PlannerEvent> {
    let workspace = state.get()?;
    let event = workspace.planner.cancel_event_occurrence(
        &series_id,
        expected_revision,
        &occurrence_key,
    )?;
    changed(&app, &workspace, vec![series_id])?;
    Ok(event)
}

#[tauri::command(async)]
#[specta::specta]
pub(crate) fn planner_replace_event_occurrence(
    app: AppHandle,
    state: State<AppState>,
    series_id: String,
    expected_revision: i64,
    occurrence_key: String,
    input: CreateEvent,
) -> CmdResult<PlannerEvent> {
    let workspace = state.get()?;
    let event = workspace.planner.replace_event_occurrence(
        &series_id,
        expected_revision,
        &occurrence_key,
        input,
    )?;
    changed(&app, &workspace, vec![series_id, event.id.clone()])?;
    Ok(event)
}

#[tauri::command(async)]
#[specta::specta]
pub(crate) fn planner_ical_preview(
    state: State<AppState>,
    source_kind: String,
    content: String,
    fallback_timezone: String,
) -> CmdResult<IcalImportPreview> {
    state
        .get()?
        .planner
        .preview_ical_import(&source_kind, &content, &fallback_timezone)
}

#[tauri::command(async)]
#[specta::specta]
pub(crate) fn planner_ical_import(
    app: AppHandle,
    state: State<AppState>,
    preview: IcalImportPreview,
    selected_keys: Vec<String>,
    allow_duplicates: bool,
) -> CmdResult<IcalImportResult> {
    let workspace = state.get()?;
    let result = workspace
        .planner
        .import_ical(&preview, &selected_keys, allow_duplicates)?;
    changed(&app, &workspace, result.imported_event_ids.clone())?;
    Ok(result)
}

#[tauri::command(async)]
#[specta::specta]
pub(crate) fn planner_ical_export(state: State<AppState>) -> CmdResult<String> {
    state.get()?.planner.export_ical()
}

#[tauri::command(async)]
#[specta::specta]
pub(crate) fn planner_ical_export_file(state: State<AppState>, path: String) -> CmdResult<String> {
    let content = state.get()?.planner.export_ical()?;
    let destination = std::path::PathBuf::from(&path);
    if destination.extension().and_then(|value| value.to_str()) != Some("ics") {
        return Err(Error::Invalid(
            "calendar export must use an .ics file".into(),
        ));
    }
    std::fs::write(&destination, content).map_err(|source| Error::Io {
        path: destination.display().to_string(),
        source,
    })?;
    Ok(destination.display().to_string())
}

#[tauri::command(async)]
#[specta::specta]
pub(crate) fn planner_export(state: State<AppState>, format: String) -> CmdResult<String> {
    match format.as_str() {
        "json" => state.get()?.planner.export_json(),
        "csv" => state.get()?.planner.export_csv(),
        _ => Err(Error::Invalid("planner export must be JSON or CSV".into())),
    }
}

#[tauri::command(async)]
#[specta::specta]
pub(crate) fn planner_export_file(
    state: State<AppState>,
    format: String,
    path: String,
) -> CmdResult<String> {
    let (extension, content) = match format.as_str() {
        "json" => ("json", state.get()?.planner.export_json()?),
        "csv" => ("csv", state.get()?.planner.export_csv()?),
        _ => return Err(Error::Invalid("planner export must be JSON or CSV".into())),
    };
    let destination = std::path::PathBuf::from(&path);
    if destination.extension().and_then(|value| value.to_str()) != Some(extension) {
        return Err(Error::Invalid(format!(
            "planner {format} export must use a .{extension} file"
        )));
    }
    std::fs::write(&destination, content).map_err(|source| Error::Io {
        path: destination.display().to_string(),
        source,
    })?;
    Ok(destination.display().to_string())
}

#[tauri::command(async)]
#[specta::specta]
pub(crate) fn planner_restore_backup(state: State<AppState>, path: String) -> CmdResult<String> {
    restore_backup(&*state.get()?, &path)
}

/// Replaces the planner of the open vault, and only when it failed to open as damaged: a working
/// planner still has a live connection that would keep writing to the file moved aside.
fn restore_backup(workspace: &Workspace, path: &str) -> CmdResult<String> {
    let root = workspace.vault.root();
    if std::path::Path::new(path) != root {
        return Err(Error::Invalid(
            "only the open vault's planner can be restored".into(),
        ));
    }
    match workspace.planner.unavailable() {
        Some(failure) if failure.code == "planner_corrupt" => {}
        _ => {
            return Err(Error::Invalid(
                "the planner isn't damaged, so there is no backup to restore".into(),
            ));
        }
    }
    PlannerStore::restore_last_backup(root).map(|restored| restored.display().to_string())
}

#[cfg(test)]
mod restore_tests {
    use super::*;

    #[test]
    fn restore_needs_the_open_vault_and_a_damaged_planner() {
        let dir = tempfile::tempdir().unwrap();
        drop(PlannerStore::open(dir.path()).unwrap());
        let database = dir.path().join(".mosaic/planner.sqlite3");
        let healthy = Workspace::open(dir.path()).unwrap();
        let root = healthy.vault.root().display().to_string();
        assert!(restore_backup(&healthy, &root).is_err());
        assert!(database.is_file());
        drop(healthy);

        std::fs::write(&database, "damaged database").unwrap();
        let damaged = Workspace::open(dir.path()).unwrap();
        assert!(damaged.planner.unavailable().is_some());
        // A journal left by whatever damaged the database.
        std::fs::write(dir.path().join(".mosaic/planner.sqlite3-journal"), "stale").unwrap();
        let other = tempfile::tempdir().unwrap();
        assert!(restore_backup(&damaged, &other.path().display().to_string()).is_err());
        let preserved = restore_backup(&damaged, &root).unwrap();
        assert_eq!(
            std::fs::read_to_string(&preserved).unwrap(),
            "damaged database"
        );
        assert_eq!(
            std::fs::read_to_string(format!("{preserved}-journal")).unwrap(),
            "stale"
        );
        assert!(!dir.path().join(".mosaic/planner.sqlite3-journal").exists());
        drop(damaged);
        assert!(
            Workspace::open(dir.path())
                .unwrap()
                .planner
                .unavailable()
                .is_none()
        );
    }
}

#[cfg(test)]
mod event_contract_tests {
    use super::*;
    use tauri::Listener;
    #[test]
    fn planner_event_matches_shared_wire_fixture() {
        let fixture: serde_json::Value =
            serde_json::from_str(include_str!("../../fixtures/events.json")).unwrap();
        let app = tauri::test::mock_builder()
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .unwrap();
        let received = std::sync::Arc::new(std::sync::Mutex::new(None));
        let observed = received.clone();
        app.listen("planner-changed", move |event| {
            *observed.lock().unwrap() =
                Some(serde_json::from_str::<serde_json::Value>(event.payload()).unwrap())
        });
        app.emit(
            "planner-changed",
            PlannerChanged {
                session: crate::VaultSession::mock(),
                root: "/mock/vault".into(),
                revision: 1,
                affected_ids: vec!["task-1".into()],
            },
        )
        .unwrap();
        assert_eq!(
            *received.lock().unwrap(),
            Some(fixture["planner-changed"].clone())
        );
    }
}
