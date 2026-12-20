use crate::{AppState, CmdResult};
use mosaic_core::Error;
use mosaic_core::Workspace;
use mosaic_core::planner::{
    ActivityEntry, BoardColumn, CalendarRange, CreateEpic, CreateEvent, CreateTask, CreateTodo,
    CreateWorkSession, Epic, FutureSessionPolicy, IcalImportPreview, IcalImportResult, MoveTask,
    OccurrenceScope, PlannerEvent, PlannerStore, PlannerSummary, PlannerTask, TaskSpan, Todo,
    TodoSection, UpdateEpic, UpdateEvent, UpdateTask, UpdateTodo, UpdateWorkSession, WorkSession,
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

/// The last planner revision announced, and for which workspace: the `.mosaic` watcher also sees
/// the app's own writes (their journal files), which a command has already announced.
static LAST_ANNOUNCED: std::sync::Mutex<Option<(usize, i64)>> = std::sync::Mutex::new(None);

/// Records `revision` as announced for `workspace`; false when it already was.
fn announce(workspace: &Arc<Workspace>, revision: i64) -> bool {
    let key = (Arc::as_ptr(workspace) as usize, revision);
    let mut last = LAST_ANNOUNCED.lock().unwrap_or_else(|p| p.into_inner());
    if *last == Some(key) {
        return false;
    }
    *last = Some(key);
    true
}

/// Emits `planner-changed` after a write. Best effort: the write has committed, so failing to
/// read the new revision must not turn it into an error the caller would retry.
pub(crate) fn changed(
    app: &AppHandle,
    workspace: &Arc<Workspace>,
    affected_ids: Vec<String>,
) -> CmdResult<()> {
    emit_changed(app, workspace, affected_ids, false);
    Ok(())
}

/// For the `.mosaic` watcher: emits only when the planner's revision moved since the last
/// announcement, so the app's own writes aren't reloaded twice.
pub(crate) fn changed_on_disk(app: &AppHandle, workspace: &Arc<Workspace>) {
    emit_changed(app, workspace, Vec::new(), true);
}

fn emit_changed(
    app: &AppHandle,
    workspace: &Arc<Workspace>,
    affected_ids: Vec<String>,
    only_new: bool,
) {
    let Some(session) = app.state::<AppState>().session_for(workspace) else {
        return;
    };
    let Ok(summary) = workspace.planner.summary() else {
        return;
    };
    if !announce(workspace, summary.revision) && only_new {
        return;
    }
    app.emit(
        "planner-changed",
        PlannerChanged {
            session,
            root: workspace.vault.root().display().to_string(),
            revision: summary.revision,
            affected_ids,
        },
    )
    .ok();
    // What changed in a synced calendar is sent a few seconds later.
    crate::calendar_sync::planner_changed(app);
}

#[tauri::command(async)]
#[specta::specta]
pub(crate) fn planner_summary(
    state: State<AppState>,
    generation: String,
) -> CmdResult<PlannerSummary> {
    state.get_for(&generation)?.planner.summary()
}

/// The Board's columns with their card counts and work-in-progress limits.
#[tauri::command(async)]
#[specta::specta]
pub(crate) fn planner_board_columns(
    state: State<AppState>,
    generation: String,
) -> CmdResult<Vec<BoardColumn>> {
    state.get_for(&generation)?.planner.board_columns()
}

/// Sets a Board column's limit, or removes it with `limit: null`.
#[tauri::command(async)]
#[specta::specta]
pub(crate) fn planner_set_column_limit(
    app: AppHandle,
    state: State<AppState>,
    status: mosaic_core::planner::TaskStatus,
    limit: Option<u32>,
    generation: String,
) -> CmdResult<Vec<BoardColumn>> {
    let workspace = state.get_for(&generation)?;
    let columns = workspace.planner.set_column_limit(status, limit)?;
    changed(&app, &workspace, Vec::new())?;
    Ok(columns)
}

#[tauri::command(async)]
#[specta::specta]
pub(crate) fn planner_activity(
    state: State<AppState>,
    entity_kind: String,
    entity_id: String,
    generation: String,
) -> CmdResult<Vec<ActivityEntry>> {
    state
        .get_for(&generation)?
        .planner
        .activity(&entity_kind, &entity_id)
}

#[tauri::command(async)]
#[specta::specta]
pub(crate) fn planner_epics(
    state: State<AppState>,
    include_archived: bool,
    include_trashed: bool,
    generation: String,
) -> CmdResult<Vec<Epic>> {
    state
        .get_for(&generation)?
        .planner
        .epics(include_archived, include_trashed)
}

#[tauri::command(async)]
#[specta::specta]
pub(crate) fn planner_tasks(
    state: State<AppState>,
    include_archived: bool,
    include_trashed: bool,
    generation: String,
) -> CmdResult<Vec<PlannerTask>> {
    state
        .get_for(&generation)?
        .planner
        .tasks(include_archived, include_trashed)
}

#[tauri::command(async)]
#[specta::specta]
pub(crate) fn planner_create_epic(
    app: AppHandle,
    state: State<AppState>,
    input: CreateEpic,
    generation: String,
) -> CmdResult<Epic> {
    let workspace = state.get_for(&generation)?;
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
    generation: String,
) -> CmdResult<Epic> {
    let workspace = state.get_for(&generation)?;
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
            generation: String,
        ) -> CmdResult<Epic> {
            let workspace = state.get_for(&generation)?;
            let epic = workspace.planner.$method(&id, expected_revision)?;
            changed(&app, &workspace, vec![epic.id.clone()])?;
            Ok(epic)
        }
    };
}

/// Archives an epic; tasks in Blocked whose last blocker sat in it move to New and are announced.
#[tauri::command(async)]
#[specta::specta]
pub(crate) fn planner_archive_epic(
    app: AppHandle,
    state: State<AppState>,
    id: String,
    expected_revision: i64,
    generation: String,
) -> CmdResult<Epic> {
    let workspace = state.get_for(&generation)?;
    let (epic, affected) = workspace
        .planner
        .archive_epic_changing(&id, expected_revision)?;
    changed(&app, &workspace, affected)?;
    Ok(epic)
}

epic_lifecycle!(planner_restore_epic, restore_epic);
epic_lifecycle!(planner_trash_epic, trash_epic);

#[tauri::command(async)]
#[specta::specta]
pub(crate) fn planner_create_task(
    app: AppHandle,
    state: State<AppState>,
    input: CreateTask,
    generation: String,
) -> CmdResult<PlannerTask> {
    let workspace = state.get_for(&generation)?;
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
    generation: String,
) -> CmdResult<PlannerTask> {
    let workspace = state.get_for(&generation)?;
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
    generation: String,
) -> CmdResult<PlannerTask> {
    let workspace = state.get_for(&generation)?;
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
    generation: String,
) -> CmdResult<PlannerTask> {
    let workspace = state.get_for(&generation)?;
    let (task, affected) = workspace.planner.complete_task_changing(
        &id,
        expected_revision,
        allow_incomplete_subtasks,
        future_sessions,
    )?;
    changed(&app, &workspace, affected)?;
    Ok(task)
}

/// Makes task `task_id` wait on task `blocked_by` (refused for a loop, a task's own parent or
/// sub-task, or a task in Trash). Returns the waiting task with its new `blocked_by`.
#[tauri::command(async)]
#[specta::specta]
pub(crate) fn planner_add_task_dependency(
    app: AppHandle,
    state: State<AppState>,
    task_id: String,
    blocked_by: String,
    generation: String,
) -> CmdResult<PlannerTask> {
    let workspace = state.get_for(&generation)?;
    let task = workspace
        .planner
        .add_task_dependency(&task_id, &blocked_by)?;
    changed(&app, &workspace, vec![task_id, blocked_by])?;
    Ok(task)
}

/// Stops task `task_id` waiting on task `blocked_by`. Returns the task.
#[tauri::command(async)]
#[specta::specta]
pub(crate) fn planner_remove_task_dependency(
    app: AppHandle,
    state: State<AppState>,
    task_id: String,
    blocked_by: String,
    generation: String,
) -> CmdResult<PlannerTask> {
    let workspace = state.get_for(&generation)?;
    let task = workspace
        .planner
        .remove_task_dependency(&task_id, &blocked_by)?;
    changed(&app, &workspace, vec![task_id, blocked_by])?;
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
    generation: String,
) -> CmdResult<PlannerTask> {
    let workspace = state.get_for(&generation)?;
    let task = workspace
        .planner
        .set_task_reminder(&id, expected_revision, remind_at.as_deref())?;
    changed(&app, &workspace, vec![task.id.clone()])?;
    Ok(task)
}

/// Archiving or trashing can unblock tasks waiting on this one: they are announced too.
macro_rules! task_lifecycle_changing {
    ($name:ident, $method:ident) => {
        #[tauri::command(async)]
        #[specta::specta]
        pub(crate) fn $name(
            app: AppHandle,
            state: State<AppState>,
            id: String,
            expected_revision: i64,
            generation: String,
        ) -> CmdResult<PlannerTask> {
            let workspace = state.get_for(&generation)?;
            let (task, affected) = workspace.planner.$method(&id, expected_revision)?;
            changed(&app, &workspace, affected)?;
            Ok(task)
        }
    };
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
            generation: String,
        ) -> CmdResult<PlannerTask> {
            let workspace = state.get_for(&generation)?;
            let task = workspace.planner.$method(&id, expected_revision)?;
            changed(&app, &workspace, vec![task.id.clone()])?;
            Ok(task)
        }
    };
}

task_lifecycle!(planner_reopen_task, reopen_task);
task_lifecycle_changing!(planner_archive_task, archive_task_changing);
task_lifecycle!(planner_restore_task, restore_task);
task_lifecycle_changing!(planner_trash_task, trash_task_changing);

#[tauri::command(async)]
#[specta::specta]
pub(crate) fn planner_todos(state: State<AppState>, generation: String) -> CmdResult<Vec<Todo>> {
    state.get_for(&generation)?.planner.todos()
}

#[tauri::command(async)]
#[specta::specta]
pub(crate) fn planner_create_todo(
    app: AppHandle,
    state: State<AppState>,
    input: CreateTodo,
    generation: String,
) -> CmdResult<Todo> {
    let workspace = state.get_for(&generation)?;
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
    generation: String,
) -> CmdResult<Todo> {
    let workspace = state.get_for(&generation)?;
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
    generation: String,
) -> CmdResult<Todo> {
    let workspace = state.get_for(&generation)?;
    let todo = workspace
        .planner
        .set_todo_reminder(&id, expected_revision, remind_at.as_deref())?;
    changed(&app, &workspace, vec![todo.id.clone()])?;
    Ok(todo)
}

/// Moves a to-do into `section_id` (`None` for the default unsectioned group) and before
/// `before_id` (or to the end when it's null).
#[tauri::command(async)]
#[specta::specta]
pub(crate) fn planner_move_todo(
    app: AppHandle,
    state: State<AppState>,
    id: String,
    expected_revision: i64,
    before_id: Option<String>,
    section_id: Option<String>,
    generation: String,
) -> CmdResult<Vec<Todo>> {
    let workspace = state.get_for(&generation)?;
    let todos = workspace.planner.move_todo_to(
        &id,
        expected_revision,
        section_id.as_deref(),
        before_id.as_deref(),
    )?;
    changed(&app, &workspace, vec![id])?;
    Ok(todos)
}

#[tauri::command(async)]
#[specta::specta]
pub(crate) fn planner_todo_sections(
    state: State<AppState>,
    generation: String,
) -> CmdResult<Vec<TodoSection>> {
    state.get_for(&generation)?.planner.todo_sections()
}

#[tauri::command(async)]
#[specta::specta]
pub(crate) fn planner_create_todo_section(
    app: AppHandle,
    state: State<AppState>,
    title: String,
    generation: String,
) -> CmdResult<TodoSection> {
    let workspace = state.get_for(&generation)?;
    let section = workspace.planner.create_todo_section(&title)?;
    changed(&app, &workspace, vec![section.id.clone()])?;
    Ok(section)
}

#[tauri::command(async)]
#[specta::specta]
pub(crate) fn planner_update_todo_section(
    app: AppHandle,
    state: State<AppState>,
    id: String,
    expected_revision: i64,
    title: String,
    generation: String,
) -> CmdResult<TodoSection> {
    let workspace = state.get_for(&generation)?;
    let section = workspace
        .planner
        .update_todo_section(&id, expected_revision, &title)?;
    changed(&app, &workspace, vec![section.id.clone()])?;
    Ok(section)
}

#[tauri::command(async)]
#[specta::specta]
pub(crate) fn planner_move_todo_section(
    app: AppHandle,
    state: State<AppState>,
    id: String,
    expected_revision: i64,
    before_id: Option<String>,
    generation: String,
) -> CmdResult<Vec<TodoSection>> {
    let workspace = state.get_for(&generation)?;
    let sections =
        workspace
            .planner
            .move_todo_section(&id, expected_revision, before_id.as_deref())?;
    changed(&app, &workspace, vec![id])?;
    Ok(sections)
}

#[tauri::command(async)]
#[specta::specta]
pub(crate) fn planner_delete_todo_section(
    app: AppHandle,
    state: State<AppState>,
    id: String,
    expected_revision: i64,
    generation: String,
) -> CmdResult<()> {
    let workspace = state.get_for(&generation)?;
    workspace
        .planner
        .delete_todo_section(&id, expected_revision)?;
    changed(&app, &workspace, vec![id])?;
    Ok(())
}

#[tauri::command(async)]
#[specta::specta]
pub(crate) fn planner_delete_todo(
    app: AppHandle,
    state: State<AppState>,
    id: String,
    expected_revision: i64,
    generation: String,
) -> CmdResult<()> {
    let workspace = state.get_for(&generation)?;
    workspace.planner.delete_todo(&id, expected_revision)?;
    changed(&app, &workspace, vec![id])?;
    Ok(())
}

#[tauri::command(async)]
#[specta::specta]
pub(crate) fn planner_clear_completed_todos(
    app: AppHandle,
    state: State<AppState>,
    generation: String,
) -> CmdResult<u32> {
    let workspace = state.get_for(&generation)?;
    let removed = workspace.planner.clear_completed_todos()?;
    changed(&app, &workspace, vec![])?;
    Ok(removed as u32)
}

/// Days covered by each task's planned work sessions, for the Board's timeline.
#[tauri::command(async)]
#[specta::specta]
pub(crate) fn planner_task_spans(
    state: State<AppState>,
    generation: String,
) -> CmdResult<Vec<TaskSpan>> {
    state.get_for(&generation)?.planner.task_spans()
}

#[tauri::command(async)]
#[specta::specta]
pub(crate) fn planner_work_sessions(
    state: State<AppState>,
    task_id: Option<String>,
    include_cancelled: bool,
    generation: String,
) -> CmdResult<Vec<WorkSession>> {
    state
        .get_for(&generation)?
        .planner
        .work_sessions(task_id.as_deref(), include_cancelled)
}

#[tauri::command(async)]
#[specta::specta]
pub(crate) fn planner_create_work_session(
    app: AppHandle,
    state: State<AppState>,
    input: CreateWorkSession,
    generation: String,
) -> CmdResult<WorkSession> {
    let workspace = state.get_for(&generation)?;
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
    generation: String,
) -> CmdResult<WorkSession> {
    let workspace = state.get_for(&generation)?;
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
    generation: String,
) -> CmdResult<WorkSession> {
    let workspace = state.get_for(&generation)?;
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
    generation: String,
) -> CmdResult<CalendarRange> {
    state
        .get_for(&generation)?
        .planner
        .calendar_range(&from, &to)
}

#[tauri::command(async)]
#[specta::specta]
pub(crate) fn planner_events(
    state: State<AppState>,
    include_archived: bool,
    include_trashed: bool,
    generation: String,
) -> CmdResult<Vec<PlannerEvent>> {
    state
        .get_for(&generation)?
        .planner
        .events(include_archived, include_trashed)
}

#[tauri::command(async)]
#[specta::specta]
pub(crate) fn planner_create_event(
    app: AppHandle,
    state: State<AppState>,
    input: CreateEvent,
    generation: String,
) -> CmdResult<PlannerEvent> {
    let workspace = state.get_for(&generation)?;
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
    generation: String,
) -> CmdResult<PlannerEvent> {
    let workspace = state.get_for(&generation)?;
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
            generation: String,
        ) -> CmdResult<PlannerEvent> {
            let workspace = state.get_for(&generation)?;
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
    scope: Option<OccurrenceScope>,
    generation: String,
) -> CmdResult<PlannerEvent> {
    let workspace = state.get_for(&generation)?;
    let event = match scope.unwrap_or_default() {
        OccurrenceScope::Occurrence => workspace.planner.cancel_event_occurrence(
            &series_id,
            expected_revision,
            &occurrence_key,
        )?,
        OccurrenceScope::Following => workspace.planner.cancel_event_following(
            &series_id,
            expected_revision,
            &occurrence_key,
        )?,
    };
    changed(&app, &workspace, vec![series_id])?;
    Ok(event)
}

#[tauri::command(async)]
#[specta::specta]
// Tauri injects app/state alongside the flat arguments shared with the generated UI bindings.
#[allow(clippy::too_many_arguments)]
pub(crate) fn planner_replace_event_occurrence(
    app: AppHandle,
    state: State<AppState>,
    series_id: String,
    expected_revision: i64,
    occurrence_key: String,
    input: CreateEvent,
    scope: Option<OccurrenceScope>,
    generation: String,
) -> CmdResult<PlannerEvent> {
    let workspace = state.get_for(&generation)?;
    let event = match scope.unwrap_or_default() {
        OccurrenceScope::Occurrence => workspace.planner.replace_event_occurrence(
            &series_id,
            expected_revision,
            &occurrence_key,
            input,
        )?,
        // The series from that occurrence on: a new event, or the same one when it was the first.
        OccurrenceScope::Following => workspace.planner.replace_event_following(
            &series_id,
            expected_revision,
            &occurrence_key,
            input,
        )?,
    };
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
    generation: String,
) -> CmdResult<IcalImportPreview> {
    state.get_for(&generation)?.planner.preview_ical_import(
        &source_kind,
        &content,
        &fallback_timezone,
    )
}

#[tauri::command(async)]
#[specta::specta]
pub(crate) fn planner_ical_import(
    app: AppHandle,
    state: State<AppState>,
    preview: IcalImportPreview,
    selected_keys: Vec<String>,
    allow_duplicates: bool,
    generation: String,
) -> CmdResult<IcalImportResult> {
    let workspace = state.get_for(&generation)?;
    let result = workspace
        .planner
        .import_ical(&preview, &selected_keys, allow_duplicates)?;
    changed(&app, &workspace, result.imported_event_ids.clone())?;
    Ok(result)
}

#[tauri::command(async)]
#[specta::specta]
pub(crate) fn planner_ical_export(state: State<AppState>, generation: String) -> CmdResult<String> {
    state.get_for(&generation)?.planner.export_ical()
}

#[tauri::command(async)]
#[specta::specta]
pub(crate) fn planner_ical_export_file(
    state: State<AppState>,
    path: String,
    generation: String,
) -> CmdResult<String> {
    let content = state.get_for(&generation)?.planner.export_ical()?;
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
pub(crate) fn planner_export(
    state: State<AppState>,
    format: String,
    generation: String,
) -> CmdResult<String> {
    match format.as_str() {
        "json" => state.get_for(&generation)?.planner.export_json(),
        "csv" => state.get_for(&generation)?.planner.export_csv(),
        _ => Err(Error::Invalid("planner export must be JSON or CSV".into())),
    }
}

#[tauri::command(async)]
#[specta::specta]
pub(crate) fn planner_export_file(
    state: State<AppState>,
    format: String,
    path: String,
    generation: String,
) -> CmdResult<String> {
    let (extension, content) = match format.as_str() {
        "json" => ("json", state.get_for(&generation)?.planner.export_json()?),
        "csv" => ("csv", state.get_for(&generation)?.planner.export_csv()?),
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
pub(crate) fn planner_restore_backup(
    state: State<AppState>,
    path: String,
    generation: String,
) -> CmdResult<String> {
    restore_backup(&*state.get_for(&generation)?, &path)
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
mod announce_tests {
    use super::*;

    #[test]
    fn the_watcher_skips_a_revision_a_command_already_announced() {
        let dir = tempfile::tempdir().unwrap();
        let open = || {
            Arc::new(Workspace::new(
                mosaic_core::Vault::open(dir.path()).unwrap(),
                mosaic_core::index::Index::in_memory().unwrap(),
            ))
        };
        let (first, second) = (open(), open());
        // A command announces revision 3; the watcher then sees the same write on disk.
        assert!(announce(&first, 3));
        assert!(!announce(&first, 3));
        // An agent's write moves the revision on: announced.
        assert!(announce(&first, 4));
        // The same number in another workspace is another planner.
        assert!(announce(&second, 4));
    }
}

#[cfg(test)]
mod session_tests {
    use super::*;
    use serde_json::{Value, json};
    use tauri::ipc::{CallbackFn, InvokeBody};
    use tauri::test::{INVOKE_KEY, get_ipc_response, mock_builder, mock_context, noop_assets};
    use tauri::webview::InvokeRequest;

    #[test]
    fn planner_commands_refuse_an_earlier_activation_after_switching_a_to_b_and_back() {
        let a = tempfile::tempdir().unwrap();
        let b = tempfile::tempdir().unwrap();
        let open = |dir: &tempfile::TempDir| {
            Arc::new(Workspace::new(
                mosaic_core::Vault::open(dir.path()).unwrap(),
                mosaic_core::index::Index::in_memory().unwrap(),
            ))
        };
        let state = AppState::default();
        let first = state.install(open(&a)).generation;
        state.install(open(&b));
        let current = state.install(open(&a)).generation;
        let app = mock_builder()
            .manage(state)
            .invoke_handler(tauri::generate_handler![planner_tasks, planner_summary])
            .build(mock_context(noop_assets()))
            .unwrap();
        let window = tauri::WebviewWindowBuilder::new(&app, "main", Default::default())
            .build()
            .unwrap();
        let call = |cmd: &str, args: Value| -> Result<Value, Value> {
            get_ipc_response(
                &window,
                InvokeRequest {
                    cmd: cmd.into(),
                    callback: CallbackFn(0),
                    error: CallbackFn(1),
                    url: "tauri://localhost".parse().unwrap(),
                    body: InvokeBody::Json(args),
                    headers: Default::default(),
                    invoke_key: INVOKE_KEY.into(),
                },
            )
            .map(|body| body.deserialize::<Value>().unwrap())
        };
        // Writes take an AppHandle the mock runtime can't give; every command takes its workspace
        // with the same `get_for(&generation)`.
        let summary = |generation: &str| call("planner_summary", json!({"generation": generation}));
        let list = |generation: &str| {
            call(
                "planner_tasks",
                json!({"includeArchived": false, "includeTrashed": false, "generation": generation}),
            )
        };
        for stale in [first.as_str(), ""] {
            assert_eq!(summary(stale).unwrap_err()["code"], "stale_session");
            assert_eq!(list(stale).unwrap_err()["code"], "stale_session");
        }
        assert_eq!(list(&current).unwrap(), json!([]));
        assert_eq!(summary(&current).unwrap()["tasks"], 0);
    }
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
