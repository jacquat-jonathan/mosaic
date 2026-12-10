//! MCP server over stdio: one typed tool per core operation. Tool errors are returned as tool results
//! (`is_error`) with a stable code, so the model can recover (e.g. re-read after a `conflict`).

use base64::Engine;
use mosaic_core::planner::{
    CreateEpic, CreateEvent, CreateTask, CreateTodo, CreateWorkSession, FutureSessionPolicy,
    MoveTask, PlannerEvent, PlannerTask, TaskStatus, Todo, UpdateEpic, UpdateEvent, UpdateTask,
    UpdateTodo, UpdateWorkSession,
};
use mosaic_core::settings::Settings;
use mosaic_core::{Error, Workspace};
use rmcp::handler::server::{router::tool::ToolRouter, wrapper::Parameters};
use rmcp::model::{
    CallToolRequestParams, CallToolResponse, CallToolResult, ContentBlock, GetPromptRequestParams,
    GetPromptResponse, GetPromptResult, Implementation, InitializeRequestParams, InitializeResult,
    ListPromptsResult, ListResourcesResult, PaginatedRequestParams, Prompt, PromptArgument,
    PromptMessage, ReadResourceRequestParams, ReadResourceResponse, ReadResourceResult, Resource,
    ResourceContents, Role, ServerCapabilities, ServerConfig,
};
use rmcp::service::RequestContext;
use rmcp::{ErrorData, RoleServer, ServerHandler, ServiceExt, tool, tool_handler, tool_router};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant};

mod subscriptions;

type ToolResult = Result<String, String>;

/// Added to results of changes that were proposed instead of made (folders under review).
const REVIEW_NOTE: &str = "Proposed, not applied: the person reviews changes in this folder and will accept or reject it in the Mosaic app. Your later reads and edits of this file build on the proposal. Check the outcome with list_proposals.";

/// A write's result, with a note when it became a proposal.
fn written(w: mosaic_core::Written) -> ToolResult {
    if w.review.is_some() {
        let mut v = serde_json::to_value(&w).map_err(|e| e.to_string())?;
        v["note"] = REVIEW_NOTE.into();
        ok(v)
    } else {
        ok(w)
    }
}

/// A move's result, with a note when the move itself or some of its link changes were proposed.
fn renamed_value(r: &mosaic_core::api::Renamed) -> Result<serde_json::Value, String> {
    let mut v = serde_json::to_value(r).map_err(|e| e.to_string())?;
    if r.review.is_some() || !r.proposed_links_in.is_empty() {
        v["note"] = REVIEW_NOTE.into();
    }
    Ok(v)
}

/// A tool's result as compact JSON (indentation would add a third to every result).
fn ok<T: Serialize>(value: T) -> ToolResult {
    serde_json::to_string(&value).map_err(|e| e.to_string())
}

/// The one-time refusal after the app switched vaults (see `MosaicMcp::switched`).
fn vault_changed(from: &std::path::Path, to: &std::path::Path) -> String {
    serde_json::json!({
        "code": "vault_changed",
        "from": from.display().to_string(),
        "to": to.display().to_string(),
        "message": format!(
            "Not run: the person switched the Mosaic app from the vault at {} to the vault at {}, and this server now works on the new one. Paths, files and proposals you saw before belong to the old vault. If this call is meant for the new vault, make it again; otherwise tell the person.",
            from.display(),
            to.display()
        ),
    })
    .to_string()
}

fn err(e: Error) -> String {
    serde_json::to_string(&e).unwrap_or_else(|_| e.to_string())
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct TesseraStatusArgs {
    /// Most recent runs to include (default 20), newest first, without their transcripts.
    limit: Option<usize>,
}

/// A workflow by name. Unknown arguments are ignored: a run's chain comes only from the run that
/// started this server (`MOSAIC_TESSERA_RUN`), never from the caller.
#[derive(Deserialize, JsonSchema)]
struct WorkflowArg {
    /// The workflow's name, as `get_tessera_status` or `list_agents` gives it.
    name: String,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct PathArg {
    /// Vault-relative path, e.g. `Projects/Plan.md`.
    path: String,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct ListArgs {
    /// Folder to list, vault-relative. Empty for the vault root.
    #[serde(default)]
    dir: String,
    /// Include everything below the folder.
    #[serde(default)]
    recursive: bool,
    /// Most entries to return (default 2000).
    #[serde(default)]
    limit: Option<usize>,
    /// Entries to skip, to continue a listing that came back truncated (its `next_offset`).
    #[serde(default)]
    offset: Option<usize>,
}

/// `list_files`' default page size.
const LIST_LIMIT: usize = 2000;

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct SearchArgs {
    /// Words to find (all must match, prefix match). Supports "exact phrase", tag:name, path:folder.
    query: String,
    /// Maximum results (default 20).
    limit: Option<usize>,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct ProposalsArgs {
    /// Maximum proposals (default 30): pending ones first, then recent decisions.
    limit: Option<usize>,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct IdArg {
    /// A proposal id from list_proposals.
    id: i64,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct QueryArgs {
    /// The query, e.g. `tag:project status=active due<today+7 sort:due limit:20`. See the tool description.
    query: String,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct DaysArgs {
    /// First day, `2026-10-01`. Default: today.
    from: Option<String>,
    /// Last day (at most 62 days after `from`). Default: `from` plus 6 days.
    to: Option<String>,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct CarryOverArgs {
    /// The day to carry tasks into, `2026-10-04`. Default: today.
    day: Option<String>,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct CreateArgs {
    /// Vault-relative path of the new file, including its extension (`.md`, `.canvas`, …).
    path: String,
    /// Full content of the new file.
    #[serde(default)]
    content: String,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct SetPreferencesArgs {
    /// Only the preferences to change, e.g. `{"link_style": "markdown"}`. `folder_colors` changes
    /// only the folders it names: `{"Projects": "blue", "Old": null}` (null removes a color).
    patch: serde_json::Map<String, serde_json::Value>,
    /// The `revision` from the get_vault_preferences you read before this change.
    expected_revision: String,
}
#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct TemplateRuleArg {
    /// Vault-relative folder the rule applies to (and its subfolders); "" for the whole vault.
    folder: String,
    /// The template (a .md file inside the templates folder), or null for a Blank note that stops
    /// inheriting a parent folder's template.
    template: Option<String>,
}
#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct SetTemplateConfigArgs {
    /// Vault-relative folder holding the templates (not the vault root).
    folder: String,
    /// Every per-folder default, replacing the current list (one rule per folder).
    rules: Vec<TemplateRuleArg>,
    /// The `revision` from the get_template_config you read before this change.
    expected_revision: String,
}
#[derive(Serialize)]
struct Starter {
    name: &'static str,
    content: &'static str,
}
#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct TemplatesArgs {
    path: Option<String>,
}
#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct NoteArgs {
    /// Destination note path, including .md. Defaults resolve using its parent folder.
    path: String,
    /// Explicit template path inside the configured Templates folder. Omit to use folder defaults.
    template: Option<String>,
    /// Explicitly choose an empty note instead of the folder default.
    #[serde(default)]
    blank: bool,
    /// RFC3339 with timezone offset. Reuse the preview context timestamp at creation.
    timestamp: Option<String>,
    /// Source hash from render_template; a changed template is refused.
    expected_template_hash: Option<String>,
}
impl From<NoteArgs> for mosaic_core::templates::TemplateRequest {
    fn from(a: NoteArgs) -> Self {
        Self {
            path: a.path,
            template: a.template,
            blank: a.blank,
            timestamp: a.timestamp,
            expected_template_hash: a.expected_template_hash,
        }
    }
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct EditArgs {
    path: String,
    /// The complete new content of the file.
    content: String,
    /// Hash from `read_file`; the write is refused if the file changed since (recommended).
    expected_hash: Option<String>,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct PatchArgs {
    path: String,
    /// Exact text to replace; must occur exactly once in the file.
    find: String,
    /// Replacement text.
    replace: String,
    /// Hash from `read_file`; the edit is refused if the file changed since.
    expected_hash: Option<String>,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct AppendArgs {
    path: String,
    /// Text to add at the end (a newline is inserted first if needed). Creates the file if missing.
    content: String,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct RenameArgs {
    /// Current vault-relative path of the file or folder.
    from: String,
    /// New vault-relative path.
    to: String,
    /// Rewrite links in other notes to follow the move (default true).
    update_links: Option<bool>,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct HistoryArgs {
    path: String,
    /// Maximum versions (default 20), newest first.
    limit: Option<usize>,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct RestoreArgs {
    path: String,
    /// Version id from `file_history`.
    id: i64,
    /// Hash from `read_file`; the restore is refused if the file changed since.
    expected_hash: Option<String>,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct MoveArgs {
    /// Vault-relative paths of the files and folders to move.
    paths: Vec<String>,
    /// Destination folder (created if missing; "" for the vault root).
    folder: String,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct ImportArgs {
    /// Vault-relative path for the new file, e.g. `Attachments/chart.png`.
    path: String,
    /// The file's bytes, base64-encoded (at most 20 MB).
    data: String,
}

#[derive(Clone, Copy, Deserialize, JsonSchema)]
#[serde(rename_all = "kebab-case")]
enum PlannerTaskStatusArg {
    New,
    Blocked,
    InProgress,
    InQa,
    Done,
}

impl From<PlannerTaskStatusArg> for TaskStatus {
    fn from(value: PlannerTaskStatusArg) -> Self {
        match value {
            PlannerTaskStatusArg::New => Self::New,
            PlannerTaskStatusArg::Blocked => Self::Blocked,
            PlannerTaskStatusArg::InProgress => Self::InProgress,
            PlannerTaskStatusArg::InQa => Self::InQa,
            PlannerTaskStatusArg::Done => Self::Done,
        }
    }
}

#[derive(Clone, Copy, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
enum FutureSessionPolicyArg {
    Cancel,
    Keep,
}

impl From<FutureSessionPolicyArg> for FutureSessionPolicy {
    fn from(value: FutureSessionPolicyArg) -> Self {
        match value {
            FutureSessionPolicyArg::Cancel => Self::Cancel,
            FutureSessionPolicyArg::Keep => Self::Keep,
        }
    }
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct PlannerListArgs {
    /// Include archived items (default false).
    #[serde(default)]
    include_archived: bool,
    /// Include items in Trash (default false).
    #[serde(default)]
    include_trashed: bool,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct PlannerTaskIdArgs {
    /// Planner task UUID, obtained from list_planner_tasks.
    id: String,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct CreatePlannerTaskArgs {
    /// Epic UUID from list_planner_epics, or null for Unassigned.
    #[serde(default)]
    epic_id: Option<String>,
    /// Parent task UUID for a subtask, or null for a top-level task.
    #[serde(default)]
    parent_id: Option<String>,
    title: String,
    #[serde(default)]
    description: String,
    /// Initial status; defaults to new. Completing an existing task uses complete_planner_task.
    #[serde(default)]
    status: Option<PlannerTaskStatusArg>,
    /// ISO date such as 2026-10-27.
    #[serde(default)]
    due_date: Option<String>,
    #[serde(default)]
    estimate_minutes: Option<i64>,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct UpdatePlannerTaskArgs {
    /// Planner task UUID.
    id: String,
    /// Revision returned by the latest read; stale revisions are refused.
    expected_revision: i64,
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    description: Option<String>,
    /// ISO date such as 2026-10-27. Use clear_due_date to remove it.
    #[serde(default)]
    due_date: Option<String>,
    #[serde(default)]
    clear_due_date: bool,
    #[serde(default)]
    estimate_minutes: Option<i64>,
    #[serde(default)]
    clear_estimate: bool,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct MovePlannerTaskArgs {
    /// Planner task UUID.
    id: String,
    /// Revision returned by the latest read; stale revisions are refused.
    expected_revision: i64,
    /// Complete destination epic UUID, or null for Unassigned.
    #[serde(default)]
    epic_id: Option<String>,
    /// Complete destination parent UUID, or null for a top-level task.
    #[serde(default)]
    parent_id: Option<String>,
    /// Complete destination status. Use complete_planner_task/reopen_planner_task to cross Done.
    status: PlannerTaskStatusArg,
    /// Board position. Omit to append after the other tasks in the destination group.
    #[serde(default)]
    position: Option<i64>,
    /// Put the task just before this task of the destination group instead (position is then
    /// ignored); Mosaic renumbers the group when needed.
    #[serde(default)]
    before_id: Option<String>,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct CompletePlannerTaskArgs {
    id: String,
    /// Revision returned by the latest read; stale revisions are refused.
    expected_revision: i64,
    /// Confirm completion even when subtasks remain incomplete (default false).
    #[serde(default)]
    allow_incomplete_subtasks: bool,
    /// What to do with future scheduled work sessions; defaults to cancel.
    #[serde(default)]
    future_sessions: Option<FutureSessionPolicyArg>,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct PlannerTaskRevisionArgs {
    id: String,
    /// Revision returned by the latest read; stale revisions are refused.
    expected_revision: i64,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct SetPlannerTaskReminderArgs {
    /// Planner task UUID.
    id: String,
    /// Revision returned by the latest read; stale revisions are refused.
    expected_revision: i64,
    /// When to remind the person: an RFC 3339 instant with its offset, e.g.
    /// 2026-12-10T09:00:00+01:00 or 2026-12-10T08:00:00Z. Stored in UTC.
    remind_at: String,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct ListPlannerTodosArgs {
    /// Also list ticked-off to-dos (default false: only what is left to do).
    #[serde(default)]
    include_done: bool,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct AddPlannerTodoArgs {
    /// The to-do's text, e.g. "Call the bank". Leave it out when adding a Board task.
    #[serde(default)]
    title: Option<String>,
    /// A Board task UUID to put on the list instead of text; the to-do shows the task's live
    /// title and status. A task can be on the list once.
    #[serde(default)]
    task_id: Option<String>,
    /// Optional reminder: an RFC 3339 instant with the person's offset, e.g.
    /// 2026-12-10T17:00:00+01:00. Stored in UTC.
    #[serde(default)]
    remind_at: Option<String>,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct PlannerTodoRevisionArgs {
    /// To-do UUID from list_planner_todos.
    id: String,
    /// Revision returned by the latest read; stale revisions are refused.
    expected_revision: i64,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct UpdatePlannerTodoArgs {
    /// To-do UUID from list_planner_todos.
    id: String,
    /// Revision returned by the latest read; stale revisions are refused.
    expected_revision: i64,
    /// The new text. Only for a to-do with its own text; a Board task's to-do shows the task's
    /// title, so rename the task with update_planner_task instead.
    title: String,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct SetPlannerTodoReminderArgs {
    /// To-do UUID from list_planner_todos.
    id: String,
    /// Revision returned by the latest read; stale revisions are refused.
    expected_revision: i64,
    /// When to remind the person: an RFC 3339 instant with its offset, e.g.
    /// 2026-12-10T17:00:00+01:00 or 2026-12-10T16:00:00Z. Stored in UTC.
    remind_at: String,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct MovePlannerTodoArgs {
    /// To-do UUID from list_planner_todos.
    id: String,
    /// Revision returned by the latest read; stale revisions are refused.
    expected_revision: i64,
    /// Put it just before this to-do; leave it out to move it to the end of the list.
    #[serde(default)]
    before_id: Option<String>,
}

/// A line of the to-do list as the person sees it.
#[derive(Serialize)]
struct TodoView {
    id: String,
    revision: i64,
    /// The to-do's own text, or its Board task's title.
    text: String,
    done: bool,
    completed_at: Option<String>,
    /// When the person is reminded (UTC), or null.
    remind_at: Option<String>,
    /// The Board task this to-do stands for, or null for a to-do with its own text.
    task: Option<TodoTaskView>,
    position: i64,
}

#[derive(Serialize)]
struct TodoTaskView {
    id: String,
    title: String,
    status: TaskStatus,
    epic_id: Option<String>,
    due_date: Option<String>,
    archived: bool,
    trashed: bool,
}

/// The ids of the tasks active planning shows, and of those not in Trash: a task counts as
/// archived or trashed when it, a parent task or its epic is.
struct TaskVisibility {
    active: std::collections::HashSet<String>,
    not_trashed: std::collections::HashSet<String>,
}

impl TaskVisibility {
    fn of(ws: &Workspace) -> std::result::Result<Self, String> {
        let ids = |tasks: Vec<PlannerTask>| tasks.into_iter().map(|task| task.id).collect();
        Ok(Self {
            active: ids(ws.planner.tasks(false, false).map_err(err)?),
            not_trashed: ids(ws.planner.tasks(true, false).map_err(err)?),
        })
    }
}

fn todo_views(
    todos: Vec<Todo>,
    tasks: &[PlannerTask],
    visibility: &TaskVisibility,
) -> Vec<TodoView> {
    todos
        .into_iter()
        .map(|todo| {
            let task = todo
                .task_id
                .as_deref()
                .and_then(|id| tasks.iter().find(|task| task.id == id))
                .map(|task| TodoTaskView {
                    id: task.id.clone(),
                    title: task.title.clone(),
                    status: task.status,
                    epic_id: task.epic_id.clone(),
                    due_date: task.due_date.clone(),
                    archived: !visibility.active.contains(&task.id),
                    trashed: !visibility.not_trashed.contains(&task.id),
                });
            TodoView {
                id: todo.id,
                revision: todo.revision,
                text: task.as_ref().map_or(todo.title, |task| task.title.clone()),
                done: todo.completed_at.is_some(),
                completed_at: todo.completed_at,
                remind_at: todo.remind_at,
                task,
                position: todo.position,
            }
        })
        .collect()
}

#[derive(Clone, Copy, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
enum ActivityKindArg {
    Epic,
    Task,
    Event,
    WorkSession,
    Todo,
}

impl ActivityKindArg {
    fn as_str(self) -> &'static str {
        match self {
            Self::Epic => "epic",
            Self::Task => "task",
            Self::Event => "event",
            Self::WorkSession => "work_session",
            Self::Todo => "todo",
        }
    }
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct PlannerActivityArgs {
    /// Only this kind of item. Omit for the whole planner's feed.
    #[serde(default)]
    entity_kind: Option<ActivityKindArg>,
    /// Only this item's entries (its UUID); needs entity_kind.
    #[serde(default)]
    entity_id: Option<String>,
    /// next_before_id from the previous page, for older entries.
    #[serde(default)]
    before_id: Option<i64>,
    /// Entries per page, newest first (default 50, at most 200).
    #[serde(default)]
    limit: Option<usize>,
    /// Also return each entry's full before/after records (default false; `changes` already lists
    /// every changed field).
    #[serde(default)]
    include_snapshots: bool,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct CreatePlannerEpicArgs {
    title: String,
    #[serde(default)]
    description: String,
    /// CSS color such as #3b82f6 (default #6477d4, the app's).
    #[serde(default)]
    color: Option<String>,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct UpdatePlannerEpicArgs {
    /// Epic UUID from list_planner_epics.
    id: String,
    /// Revision returned by the latest read; stale revisions are refused with code conflict.
    expected_revision: i64,
    /// Fields left out keep their current value.
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    description: Option<String>,
    /// CSS color such as #3b82f6.
    #[serde(default)]
    color: Option<String>,
    /// Board order: epics are listed by ascending position.
    #[serde(default)]
    position: Option<i64>,
    /// Put the epic just before this epic instead (position is then ignored); Mosaic renumbers the
    /// epics when needed.
    #[serde(default)]
    before_id: Option<String>,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct PlannerEpicRevisionArgs {
    /// Epic UUID from list_planner_epics.
    id: String,
    /// Revision returned by the latest read; stale revisions are refused with code conflict.
    expected_revision: i64,
}

#[derive(Clone, Copy, Deserialize, JsonSchema, PartialEq)]
#[serde(rename_all = "lowercase")]
enum ExportFormatArg {
    Json,
    Csv,
}

impl ExportFormatArg {
    fn as_str(self) -> &'static str {
        match self {
            Self::Json => "json",
            Self::Csv => "csv",
        }
    }
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct ExportPlannerArgs {
    /// json: the full backup (epics, tasks, work sessions, events and all activity); csv: one row
    /// per epic, task, work session and event.
    format: ExportFormatArg,
    /// next_cursor from the previous page; omit for the first page.
    #[serde(default)]
    cursor: Option<String>,
    /// Page size in bytes (default 256000, between 4096 and 1000000). Pages end at a line break.
    #[serde(default)]
    max_bytes: Option<usize>,
}

const ACTIVITY_PAGE: usize = 50;
const MAX_ACTIVITY_PAGE: usize = 200;
const EXPORT_PAGE: usize = 256_000;
const EXPORT_PAGE_RANGE: (usize, usize) = (4096, 1_000_000);
const DEFAULT_EPIC_COLOR: &str = "#6477d4";

/// Where a paged export continues: `format:revision:offset:exported_at`.
struct ExportCursor {
    format: String,
    revision: i64,
    offset: usize,
    exported_at: String,
}

impl ExportCursor {
    fn encode(&self) -> String {
        format!(
            "{}:{}:{}:{}",
            self.format, self.revision, self.offset, self.exported_at
        )
    }

    fn decode(cursor: &str) -> Option<Self> {
        let mut parts = cursor.splitn(4, ':');
        Some(Self {
            format: parts.next()?.to_string(),
            revision: parts.next()?.parse().ok()?,
            offset: parts.next()?.parse().ok()?,
            exported_at: parts.next().filter(|at| !at.is_empty())?.to_string(),
        })
    }
}

/// The end of the page of `content` starting at `offset`: the last line break within `max` bytes,
/// or the last character boundary when one line is longer than that.
fn export_page_end(content: &str, offset: usize, max: usize) -> usize {
    let limit = offset.saturating_add(max);
    if limit >= content.len() {
        return content.len();
    }
    let window = &content.as_bytes()[offset..limit];
    if let Some(newline) = window.iter().rposition(|&b| b == b'\n') {
        return offset + newline + 1;
    }
    let mut end = limit;
    while !content.is_char_boundary(end) {
        end -= 1;
    }
    if end == offset {
        // A character longer than the page: take it whole.
        end = limit;
        while !content.is_char_boundary(end) {
            end += 1;
        }
    }
    end
}

/// The fixed source the app's iCalendar import uses, so an agent's import and the person's see each
/// other's events as duplicates.
const ICAL_SOURCE: &str = "ics-file";

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct PlannerEventIdArgs {
    /// Event UUID, from list_planner_events or get_planner_calendar (an occurrence's series_id).
    id: String,
    /// The event's revision from the latest read (get_planner_calendar's series_revision); stale
    /// revisions are refused with code conflict.
    expected_revision: i64,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct CalendarArgs {
    /// First day, YYYY-MM-DD (default today).
    #[serde(default)]
    from: Option<String>,
    /// Last day, inclusive, YYYY-MM-DD (default 6 days after `from`). At most 371 days in all.
    #[serde(default)]
    to: Option<String>,
    /// Also return every open Board task that could be scheduled (not limited to the range;
    /// default false).
    #[serde(default)]
    include_unscheduled_tasks: bool,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct CreatePlannerEventArgs {
    title: String,
    #[serde(default)]
    description: String,
    #[serde(default)]
    location: String,
    /// Video-call link.
    #[serde(default)]
    meeting_url: Option<String>,
    /// Names or email addresses.
    #[serde(default)]
    participants: Vec<String>,
    /// Epic UUID from list_planner_epics; the event takes the epic's color.
    #[serde(default)]
    epic_id: Option<String>,
    /// CSS color such as #3b82f6, overriding the epic's.
    #[serde(default)]
    color: Option<String>,
    /// All-day event (default false: timed).
    #[serde(default)]
    all_day: bool,
    /// Timed: RFC 3339 with offset, e.g. 2026-11-20T09:00:00+01:00 (stored in UTC). All-day:
    /// YYYY-MM-DD.
    start_value: String,
    /// Timed: RFC 3339 with offset. All-day: YYYY-MM-DD, exclusive (a one-day event on the 20th
    /// ends on the 21st).
    end_value: String,
    /// IANA timezone the event lives in, e.g. Europe/Paris. Recurrences repeat at the same local
    /// time in it.
    timezone: String,
    /// RFC 5545 RRULE without the `RRULE:` prefix, e.g. FREQ=WEEKLY;BYDAY=MO,WE or
    /// FREQ=MONTHLY;BYMONTHDAY=-1;COUNT=6. Omit for a one-off event.
    #[serde(default)]
    recurrence_rule: Option<String>,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct UpdatePlannerEventArgs {
    /// Event UUID (a series or one-off event, not a replaced occurrence).
    id: String,
    /// Revision from the latest read; stale revisions are refused with code conflict.
    expected_revision: i64,
    /// Fields left out keep their current value.
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    description: Option<String>,
    #[serde(default)]
    location: Option<String>,
    /// "" removes it.
    #[serde(default)]
    meeting_url: Option<String>,
    /// The complete new list.
    #[serde(default)]
    participants: Option<Vec<String>>,
    /// "" removes the epic.
    #[serde(default)]
    epic_id: Option<String>,
    /// "" removes the color override.
    #[serde(default)]
    color: Option<String>,
    #[serde(default)]
    all_day: Option<bool>,
    /// Same formats as create_planner_event. When switching between timed and all-day, pass both
    /// start_value and end_value.
    #[serde(default)]
    start_value: Option<String>,
    #[serde(default)]
    end_value: Option<String>,
    #[serde(default)]
    timezone: Option<String>,
    /// "" makes the event a one-off.
    #[serde(default)]
    recurrence_rule: Option<String>,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct CancelOccurrenceArgs {
    /// The recurring event's UUID (series_id in get_planner_calendar).
    series_id: String,
    /// The series' revision (series_revision in get_planner_calendar).
    expected_revision: i64,
    /// The occurrence's key in its series: occurrence_key from get_planner_calendar, passed back
    /// unchanged. For a moved occurrence it is its original slot's key, not the date it is shown on.
    occurrence_key: String,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct ReplaceOccurrenceArgs {
    /// The recurring event's UUID (series_id in get_planner_calendar).
    series_id: String,
    /// The series' revision (series_revision in get_planner_calendar).
    expected_revision: i64,
    /// The occurrence's key in its series: occurrence_key from get_planner_calendar, passed back
    /// unchanged. For a moved occurrence it is its original slot's key, not the date it is shown on.
    occurrence_key: String,
    /// New start, same formats as create_planner_event.
    start_value: String,
    /// New end, same formats as create_planner_event.
    end_value: String,
    /// Fields left out are taken from the series.
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    description: Option<String>,
    #[serde(default)]
    location: Option<String>,
    #[serde(default)]
    meeting_url: Option<String>,
    #[serde(default)]
    participants: Option<Vec<String>>,
    #[serde(default)]
    epic_id: Option<String>,
    #[serde(default)]
    color: Option<String>,
    #[serde(default)]
    all_day: Option<bool>,
    #[serde(default)]
    timezone: Option<String>,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct WorkSessionListArgs {
    /// Only this Board task's sessions (UUID from list_planner_tasks).
    #[serde(default)]
    task_id: Option<String>,
    /// Include cancelled sessions (default false).
    #[serde(default)]
    include_cancelled: bool,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct CreateWorkSessionArgs {
    /// Board task UUID from list_planner_tasks.
    task_id: String,
    /// All-day session (default false: timed).
    #[serde(default)]
    all_day: bool,
    /// Timed: RFC 3339 with offset, e.g. 2026-11-20T14:00:00+01:00. All-day: YYYY-MM-DD.
    start_value: String,
    /// Timed: RFC 3339 with offset, after the start. All-day: YYYY-MM-DD, exclusive.
    end_value: String,
    /// IANA timezone, e.g. Europe/Paris.
    timezone: String,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct UpdateWorkSessionArgs {
    /// Work session UUID.
    id: String,
    /// Revision from the latest read; stale revisions are refused with code conflict.
    expected_revision: i64,
    /// Fields left out keep their current value.
    #[serde(default)]
    all_day: Option<bool>,
    #[serde(default)]
    start_value: Option<String>,
    #[serde(default)]
    end_value: Option<String>,
    #[serde(default)]
    timezone: Option<String>,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct IcalPreviewArgs {
    /// The iCalendar (.ics) text.
    content: String,
    /// IANA timezone for floating times (no TZID and no Z), default this computer's zone.
    #[serde(default)]
    fallback_timezone: Option<String>,
}

/// Floating iCalendar times are read in this computer's zone unless the caller names one, as in
/// the app and the subscription tools.
fn ical_fallback_timezone(requested: Option<String>) -> String {
    requested.unwrap_or_else(mosaic_core::calendar_subscriptions::local_timezone)
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct IcalImportArgs {
    /// The same iCalendar (.ics) text you previewed.
    content: String,
    /// The same fallback_timezone you previewed with (default this computer's zone).
    #[serde(default)]
    fallback_timezone: Option<String>,
    /// What to import: candidate keys or source_uids from preview_ical_import. A source_uid selects
    /// every candidate with that UID (a recurring series and its overrides). Default: everything.
    /// An entry that matches no candidate refuses the whole import.
    #[serde(default)]
    select: Option<Vec<String>>,
    /// Import events already imported before again (default false: they're skipped).
    #[serde(default)]
    allow_duplicates: bool,
}

/// An event occurrence in `get_planner_calendar`, with the revision a change to its series needs.
#[derive(Serialize)]
struct CalendarOccurrence {
    #[serde(flatten)]
    occurrence: mosaic_core::planner::EventOccurrence,
    series_revision: Option<i64>,
}

#[derive(Serialize)]
struct CalendarView {
    from: String,
    to: String,
    events: Vec<CalendarOccurrence>,
    work_sessions: Vec<mosaic_core::planner::CalendarWorkSession>,
    due_markers: Vec<mosaic_core::planner::DueMarker>,
    workload: Vec<mosaic_core::planner::DayWorkload>,
    #[serde(skip_serializing_if = "Option::is_none")]
    unscheduled_tasks: Option<Vec<mosaic_core::planner::PlannerTask>>,
}

/// `Some("")` → `None`; otherwise the given value or the current one.
fn merged(given: Option<String>, current: Option<String>) -> Option<String> {
    match given {
        Some(value) if value.trim().is_empty() => None,
        Some(value) => Some(value),
        None => current,
    }
}

/// Notes listed as MCP resources at most (clients show them in a picker).
const MAX_RESOURCES: usize = 5000;

/// `Folder/My note.md` → `mosaic:///Folder/My%20note.md`.
fn resource_uri(path: &str) -> String {
    let mut out = String::from("mosaic:///");
    for c in path.chars() {
        match c {
            ' ' => out.push_str("%20"),
            '%' => out.push_str("%25"),
            '#' => out.push_str("%23"),
            '?' => out.push_str("%3F"),
            c => out.push(c),
        }
    }
    out
}

/// The vault path in a `mosaic:///…` URI (percent-decoded).
fn resource_path(uri: &str) -> Option<String> {
    let rest = uri
        .strip_prefix("mosaic:///")
        .or_else(|| uri.strip_prefix("mosaic://"))?;
    let hex = |b: u8| (b as char).to_digit(16).map(|d| d as u8);
    let bytes = rest.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%'
            && let (Some(hi), Some(lo)) = (
                bytes.get(i + 1).and_then(|&b| hex(b)),
                bytes.get(i + 2).and_then(|&b| hex(b)),
            )
        {
            out.push(hi * 16 + lo);
            i += 3;
            continue;
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8(out).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_tool_that_panics_is_answered_with_an_internal_error() {
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(1)
            .build()
            .unwrap();
        let answer = runtime
            .block_on(contained("broken_tool", || panic!("tool bug")))
            .expect("an answer, not a protocol error");
        let text = format!("{answer:?}");
        assert!(text.contains("is_error: Some(true)"), "{text}");
        assert!(text.contains(r#"\"code\":\"internal\""#), "{text}");
        assert!(text.contains("broken_tool"), "{text}");
        let fine = runtime
            .block_on(contained("fine", || {
                Ok(CallToolResult::success(vec![ContentBlock::text("ok")]).into())
            }))
            .unwrap();
        assert!(!format!("{fine:?}").contains("internal"));
    }

    #[test]
    fn rmcp_warnings_reach_stderr_but_chatter_does_not() {
        use tracing::Subscriber;
        let warn = tracing::Metadata::new(
            "w",
            "rmcp::transport",
            tracing::Level::WARN,
            None,
            None,
            None,
            tracing::field::FieldSet::new(&[], tracing::callsite::Identifier(&CALLSITE)),
            tracing::metadata::Kind::EVENT,
        );
        assert!(StderrWarnings.enabled(&warn));
        assert_eq!(
            StderrWarnings.max_level_hint(),
            Some(tracing::level_filters::LevelFilter::WARN)
        );
        tracing::subscriber::with_default(Capture, || {
            tracing::warn!(target: "rmcp::service", size = 3, "line too long; dropped");
            tracing::info!("not shown");
        });
        let lines = CAPTURED.lock().unwrap().clone();
        assert_eq!(lines.len(), 1, "{lines:?}");
        assert_eq!(
            lines[0],
            "mosaic mcp: WARN rmcp::service: line too long; dropped size=3"
        );
    }

    struct Callsite;
    static CALLSITE: Callsite = Callsite;
    impl tracing::callsite::Callsite for Callsite {
        fn set_interest(&self, _: tracing::subscriber::Interest) {}
        fn metadata(&self) -> &tracing::Metadata<'_> {
            unreachable!()
        }
    }

    static CAPTURED: std::sync::Mutex<Vec<String>> = std::sync::Mutex::new(Vec::new());

    /// `StderrWarnings`, with its lines kept for the test instead of printed.
    struct Capture;
    impl tracing::Subscriber for Capture {
        fn enabled(&self, metadata: &tracing::Metadata<'_>) -> bool {
            StderrWarnings.enabled(metadata)
        }
        fn new_span(&self, a: &tracing::span::Attributes<'_>) -> tracing::span::Id {
            StderrWarnings.new_span(a)
        }
        fn record(&self, _: &tracing::span::Id, _: &tracing::span::Record<'_>) {}
        fn record_follows_from(&self, _: &tracing::span::Id, _: &tracing::span::Id) {}
        fn event(&self, event: &tracing::Event<'_>) {
            CAPTURED.lock().unwrap().push(StderrWarnings::line(event));
        }
        fn enter(&self, _: &tracing::span::Id) {}
        fn exit(&self, _: &tracing::span::Id) {}
    }

    #[test]
    fn ical_import_reads_floating_times_in_this_computers_zone_by_default() {
        assert_eq!(
            ical_fallback_timezone(None),
            mosaic_core::calendar_subscriptions::local_timezone()
        );
        assert_eq!(
            ical_fallback_timezone(Some("Asia/Tokyo".into())),
            "Asia/Tokyo"
        );
    }

    #[test]
    fn resource_uris_round_trip() {
        for p in ["Home.md", "Folder/My note #1?.md", "Ünïcode/100% done.md"] {
            assert_eq!(resource_path(&resource_uri(p)).as_deref(), Some(p));
        }
        assert_eq!(
            resource_path("mosaic:///a%2"),
            Some("a%2".into()),
            "a broken escape stays as text"
        );
        assert_eq!(resource_path("file:///x"), None);
    }

    /// The server answers the handshake before walking the vault: opening it doesn't index, and
    /// the first index-backed call does.
    #[tokio::test]
    async fn opening_doesnt_index_and_the_first_search_does() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("Note.md"), "findme\n").unwrap();
        let ws = open_for_agent(dir.path(), None).unwrap();
        assert_eq!(ws.index().hash_of("Note.md").unwrap(), None);
        let mcp = MosaicMcp::new(
            Some(ws),
            VaultMode::Pinned,
            Some(dir.path().to_path_buf()),
            None,
        );
        let found = mcp
            .search(Parameters(SearchArgs {
                query: "findme".into(),
                limit: None,
            }))
            .await
            .unwrap();
        assert!(found.contains("Note.md"), "{found}");
    }
}

/// Largest file an agent can add in one `import_file` call.
const MAX_IMPORT_BYTES: usize = 20 * 1024 * 1024;

/// The longest JSON-RPC message the server reads: a 20 MB `import_file` in base64 (4/3 of it) with
/// room for the rest of the call. Longer lines are dropped by the transport without a reply.
const MAX_MESSAGE_BYTES: usize = 32 * 1024 * 1024;

/// `import_file`'s data: base64 with or without padding, line breaks and spaces ignored, at most
/// `MAX_IMPORT_BYTES` once decoded.
fn decode_import(data: &str) -> Result<Vec<u8>, Error> {
    use base64::Engine;
    use base64::engine::{DecodePaddingMode, GeneralPurpose, GeneralPurposeConfig};
    let engine = GeneralPurpose::new(
        &base64::alphabet::STANDARD,
        GeneralPurposeConfig::new().with_decode_padding_mode(DecodePaddingMode::Indifferent),
    );
    let compact: String = data.chars().filter(|c| !c.is_ascii_whitespace()).collect();
    let bytes = engine
        .decode(compact)
        .map_err(|e| Error::Invalid(format!("data isn't valid base64: {e}")))?;
    if bytes.len() > MAX_IMPORT_BYTES {
        return Err(Error::Invalid(format!(
            "the file is {:.1} MB; the limit is 20 MB",
            bytes.len() as f64 / 1_048_576.0
        )));
    }
    Ok(bytes)
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct RenderArgs {
    /// Vault-relative path of a .canvas (or .svg) file.
    path: String,
    /// Dark theme (default false).
    dark: Option<bool>,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct CopyArgs {
    /// Vault-relative path of the file to copy.
    from: String,
    /// Vault-relative path of the new copy. Must not exist yet.
    to: String,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct SetTaskArgs {
    /// Vault-relative path of the note, from the `query` row.
    path: String,
    /// 1-based line of the task (`task.line` in a `query task:…` row).
    line: usize,
    /// The task's text as `query` returned it (`task.text`); refused with `conflict` if the line
    /// no longer holds it.
    text: String,
    /// true ticks it (`- [x]`), false unticks it (`- [ ]`).
    done: bool,
}

#[derive(Clone, Copy, Deserialize, JsonSchema)]
#[serde(rename_all = "kebab-case")]
enum TaskWorkflowArg {
    New,
    Blocked,
    InProgress,
    InQa,
    Done,
}

impl TaskWorkflowArg {
    fn as_str(self) -> &'static str {
        match self {
            Self::New => "new",
            Self::Blocked => "blocked",
            Self::InProgress => "in-progress",
            Self::InQa => "in-qa",
            Self::Done => "done",
        }
    }
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct SetTaskWorkflowArgs {
    /// Vault-relative path of the note, from the `query` row.
    path: String,
    /// 1-based line of the task (`task.line`).
    line: usize,
    /// The task's text as `query` returned it (`task.text`, with or without its
    /// `<!-- mosaic:state=… -->` annotation).
    text: String,
    /// The state you read (`task.workflow`); refused with `conflict` if it changed since.
    expected_state: TaskWorkflowArg,
    /// The new state. `done` ticks the checkbox; the others untick it.
    state: TaskWorkflowArg,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct MentionsArgs {
    /// Vault-relative path of the note whose title and aliases to look for.
    path: String,
    /// Maximum notes to report (default 30); each contributes at most 3 mentions.
    limit: Option<usize>,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct LinkMentionArgs {
    /// The note that mentions it (`source` from list_unlinked_mentions).
    source: String,
    /// 1-based line of the mention (`line`).
    line: usize,
    /// The words to turn into a link (`text`).
    text: String,
    /// Vault-relative path of the note to link to.
    target: String,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct ChangeIdArg {
    /// Change id: `id` from list_ai_activity or file_history.
    id: i64,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct VersionIdArg {
    /// Version id from file_history or list_ai_activity.
    id: i64,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct MoveIdArg {
    /// Unfinished move id from list_unfinished_renames.
    id: i64,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct ActivityArgs {
    /// Maximum changes (default 50), newest first.
    limit: Option<usize>,
}

/// Which vault the server works on: one given on the command line, or whichever is open in the app.
#[derive(Clone, Copy, PartialEq)]
pub enum VaultMode {
    /// `--vault` or `$MOSAIC_VAULT`: always this folder.
    Pinned,
    /// No vault given: the vault open in the Mosaic app, switching when the human switches.
    FollowApp,
}

/// Added to Tessera results while the app's scheduler isn't checking in.
const SCHEDULER_INACTIVE_NOTE: &str = "Mosaic's scheduler isn't running for this vault (the app is closed, on another vault, or was stopped). Runs shown as running may have ended without being recorded. Pauses take effect and run requests wait until Mosaic is open on this vault; a request not picked up within 10 minutes is skipped.";

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| i64::try_from(d.as_millis()).unwrap_or(i64::MAX))
        .unwrap_or(0)
}

/// The vault's shared state for a Tessera write, as the app opens it. The scope is checked first
/// (core checks it again), so a refused write doesn't give the vault a state folder either.
fn tessera_state(ws: &Workspace) -> Result<mosaic_core::vault_state::VaultState, String> {
    ws.check_app_write(mosaic_core::api::AppScope::Agents)
        .map_err(err)?;
    mosaic_core::vault_state::VaultState::open(ws.vault.root()).map_err(err)
}

/// The scheduler's status as stored, with whether the app is checking in.
fn tessera_status(ws: &Workspace, limit: usize) -> ToolResult {
    use mosaic_core::tessera;
    let state = mosaic_core::vault_state::VaultState::peek(ws.vault.root()).map_err(err)?;
    let (mut status, last_checked) = match &state {
        Some(state) => (
            tessera::stored_status(ws, state).map_err(err)?,
            state.tessera().map_err(err)?,
        ),
        // Mosaic never opened this vault: nothing stored yet.
        None => {
            let cfg = mosaic_core::settings::TesseraSettings::default();
            (
                tessera::status(ws, cfg.clone(), |_| false, |_| 0).map_err(err)?,
                cfg,
            )
        }
    };
    let active = tessera::scheduler_active(&last_checked, now_ms() / 1_000);
    status
        .runs
        .sort_by(|a, b| b.started.cmp(&a.started).then(b.id.cmp(&a.id)));
    status.runs.truncate(limit);
    // Redacted with the transcripts, which say what each run read, then without them.
    tessera::redact_for_agents(ws, &mut status);
    for run in &mut status.runs {
        run.transcript = Default::default();
    }
    let mut v = serde_json::to_value(&status).map_err(|e| e.to_string())?;
    v["scheduler_active"] = active.into();
    if !active {
        v["note"] = SCHEDULER_INACTIVE_NOTE.into();
    }
    ok(v)
}

#[derive(Clone)]
pub struct MosaicMcp {
    /// `None` until a vault opens: the server still answers the MCP handshake and lists its tools,
    /// and tools explain what to do (see `no_vault`). It only ever moves from `None` to `Some`.
    ws: Arc<RwLock<Option<Arc<Workspace>>>>,
    mode: VaultMode,
    /// The pinned `--vault` folder, retried while it can't be opened. Never replaced by the app's.
    pinned: Option<PathBuf>,
    /// `--may-change`, re-applied when another vault opens.
    may_change: Option<Vec<String>>,
    /// Whether clients know about the vault's resources and prompts: true when a vault was open at
    /// startup, set once they're told it opened later.
    announced: Arc<std::sync::atomic::AtomicBool>,
    /// The MCP client's name, recorded with every change in the file history.
    actor: Arc<RwLock<Option<String>>>,
    /// This session's proposal token, kept across vault reopens (see `proposal_session_token`).
    proposal_session: String,
    /// Follow mode: the vault the app switched away from and the one it switched to, until the
    /// next tool call is refused once to tell the agent (see `call_tool`).
    switched: Arc<Mutex<Option<(PathBuf, PathBuf)>>>,
    tool_router: ToolRouter<Self>,
    /// The app's calendar subscriptions (see `subscriptions`); `None` without an app data folder.
    feeds: Option<Arc<dyn subscriptions::Feeds>>,
    /// When this server last walked the vault, and which vault (it can follow the app's).
    last_sync: Arc<Mutex<Option<(PathBuf, Instant)>>>,
}

/// Opens `root` for an agent: as the agent, with `--may-change` and the workflow run this server
/// works for. Every open (at startup, the lazy first one and each follow-mode switch) goes through
/// here. The index isn't synced: answering the handshake and quick calls mustn't wait for a walk
/// of a large vault, and the first index-backed call syncs when the app isn't keeping it current
/// (`MosaicMcp::fresh`).
pub fn open_for_agent(
    root: &std::path::Path,
    may_change: Option<&[String]>,
) -> mosaic_core::Result<Workspace> {
    let mut ws = Workspace::open(root)?
        .validating()
        .with_source(mosaic_core::history::Source::Agent);
    if let Some(only) = may_change {
        ws = ws.with_change_allowlist(only.to_vec());
    }
    // A workflow run's server stamps its run on every change, so the app can continue the run's
    // workflow chain from any note it creates (with any tool).
    if let Ok(Some(run)) = mosaic_core::tessera::parent_run_from_env() {
        ws = ws.with_run(run);
    }
    Ok(ws)
}

/// The app's watcher marks the index every 2 s; older than this, it isn't running.
const APP_HEARTBEAT_AGE: Duration = Duration::from_secs(5);
/// Calls closer together than this share one walk of the vault.
const RESYNC_AFTER: Duration = Duration::from_millis(500);

/// The vault the app has open (the last one it opened), if it still exists.
fn app_vault() -> Option<PathBuf> {
    Settings::load().last_vault.filter(|p| p.is_dir())
}

#[tool_router(router = tool_router)]
impl MosaicMcp {
    pub fn new(
        ws: Option<Workspace>,
        mode: VaultMode,
        pinned: Option<PathBuf>,
        may_change: Option<Vec<String>>,
    ) -> Self {
        let proposal_session = mosaic_core::api::proposal_session_token();
        Self {
            announced: Arc::new(std::sync::atomic::AtomicBool::new(ws.is_some())),
            ws: Arc::new(RwLock::new(
                ws.map(|w| Arc::new(w.with_proposal_session(&proposal_session))),
            )),
            proposal_session,
            switched: Default::default(),
            mode,
            pinned,
            may_change,
            actor: Arc::new(RwLock::new(None)),
            tool_router: Self::tool_router() + Self::subscription_router(),
            feeds: subscriptions::app_feeds(),
            last_sync: Default::default(),
        }
    }

    /// The workspace for this call, with the folder rules read once for the whole call (see
    /// `Workspace::freeze_rules`). Only reached after `call_tool` (or another entry point) has
    /// checked that a vault is open; the slot never goes back to `None`.
    fn ws(&self) -> mosaic_core::api::RulesFrozen<Arc<Workspace>> {
        Workspace::frozen(
            self.workspace()
                .expect("entry points check for an open vault first"),
        )
    }

    /// To-dos as the person sees them, with their Board tasks' titles and statuses.
    fn todo_result(&self, todos: Vec<Todo>) -> ToolResult {
        let ws = self.ws();
        let tasks = ws.planner.tasks(true, true).map_err(err)?;
        ok(todo_views(todos, &tasks, &TaskVisibility::of(&ws)?))
    }

    fn one_todo(&self, todo: Todo) -> ToolResult {
        let ws = self.ws();
        let tasks = ws.planner.tasks(true, true).map_err(err)?;
        ok(todo_views(vec![todo], &tasks, &TaskVisibility::of(&ws)?).pop())
    }

    fn tick_todo(&self, a: PlannerTodoRevisionArgs, done: bool) -> ToolResult {
        let todo = self
            .ws()
            .planner
            .update_todo(
                &a.id,
                UpdateTodo {
                    expected_revision: a.expected_revision,
                    title: None,
                    done: Some(done),
                },
            )
            .map_err(err)?;
        self.one_todo(todo)
    }

    /// The current workspace, if any. In follow mode, switches first if the app opened another
    /// vault (or opens the app's vault when none was open yet). A pinned server only ever retries
    /// its own folder.
    fn workspace(&self) -> Option<Arc<Workspace>> {
        let current = self.ws.read().unwrap_or_else(|p| p.into_inner()).clone();
        let wanted = match self.mode {
            VaultMode::FollowApp => app_vault(),
            VaultMode::Pinned if current.is_none() => self.pinned.clone(),
            VaultMode::Pinned => None,
        };
        if let Some(root) = wanted
            && current.as_ref().is_none_or(|c| root != c.vault.root())
            && let Ok(next) = open_for_agent(&root, self.may_change.as_deref())
        {
            let next = Arc::new(next.with_proposal_session(&self.proposal_session));
            if let Some(name) = self
                .actor
                .read()
                .unwrap_or_else(|p| p.into_inner())
                .as_deref()
            {
                next.set_actor(name);
            }
            // Not synced here: the first index-backed call does it (`fresh`), unless the app's
            // watcher keeps the index current.
            let mut slot = self.ws.write().unwrap_or_else(|p| p.into_inner());
            // Another call may have switched meanwhile: keep whichever came first.
            let unchanged = match (&*slot, &current) {
                (None, None) => true,
                (Some(a), Some(b)) => Arc::ptr_eq(a, b),
                _ => false,
            };
            if !unchanged {
                return slot.clone();
            }
            if let Some(old) = &current {
                // The agent's next call is refused once, and clients relist resources and prompts.
                *self.switched.lock().unwrap_or_else(|p| p.into_inner()) =
                    Some((old.vault.root().to_path_buf(), root.clone()));
                self.announced
                    .store(false, std::sync::atomic::Ordering::SeqCst);
            }
            *slot = Some(next.clone());
            return Some(next);
        }
        current
    }

    /// The MCP client's name, recorded with every change; a vault opened later picks it up in
    /// `workspace()`.
    fn remember_actor(&self, name: String) {
        if let Some(ws) = self.workspace() {
            ws.set_actor(&name);
        }
        *self.actor.write().unwrap_or_else(|p| p.into_inner()) = Some(name);
    }

    /// `pause_agents` / `resume_agents`: the new pause state.
    fn set_all_paused(&self, paused: bool) -> ToolResult {
        let ws = self.ws();
        let state = tessera_state(&ws)?;
        mosaic_core::tessera::pause_all(&ws, &state, paused).map_err(err)?;
        ok(serde_json::json!({ "paused": paused }))
    }

    /// `pause_agent` / `resume_agent`, by the workflow's name as the app knows it.
    fn set_agent_paused(&self, name: &str, paused: bool) -> ToolResult {
        let ws = self.ws();
        // Refused (scope) before the name lookup.
        let state = tessera_state(&ws)?;
        let agent = ws.agent(name).map_err(err)?;
        mosaic_core::tessera::pause_agent(&ws, &state, &agent.name, paused).map_err(err)?;
        ok(serde_json::json!({ "agent": agent.name, "paused": paused }))
    }

    /// Opens the vault if it can be opened now. When it opens during this request, tells the
    /// client (once) that resources and prompts changed: it listed them empty before.
    async fn open_vault(&self, peer: &rmcp::Peer<RoleServer>) -> Option<Arc<Workspace>> {
        let ws = self.workspace()?;
        if !self
            .announced
            .swap(true, std::sync::atomic::Ordering::SeqCst)
        {
            let _ = peer.notify_resource_list_changed().await;
            let _ = peer.notify_prompt_list_changed().await;
        }
        Some(ws)
    }

    /// Why no vault is open, and what the human can do about it: returned by every tool but
    /// `vault_guide` until a vault opens.
    fn no_vault(&self) -> String {
        let message = match (&self.mode, &self.pinned) {
            (VaultMode::Pinned, Some(path)) => format!(
                "The Mosaic vault this server is pinned to ({}, from --vault or MOSAIC_VAULT) can't be opened: it was moved, renamed or isn't mounted. Ask the human to update the MCP registration: remove `--vault ...` so it follows the vault open in the Mosaic app (the command is in Mosaic › Settings › AI › Connections), or point it at the vault's current folder.",
                path.display()
            ),
            _ => "No Mosaic vault is open yet. Ask the human to open (or create) a vault in the Mosaic app; this server picks it up on the next call, without restarting.".to_string(),
        };
        let code = mosaic_core::Error::NoVault(String::new()).code();
        serde_json::json!({ "code": code, "message": message }).to_string()
    }

    /// A warning when a pinned vault isn't the one the human is looking at in the app.
    fn mismatch_note(&self) -> Option<String> {
        if self.mode != VaultMode::Pinned {
            return None;
        }
        let root = self.workspace()?.vault.root().to_path_buf();
        let app = app_vault()?;
        (app != root).then(|| {
            format!(
                "Note: this server is pinned to the vault {} (--vault), but the Mosaic app has {} open. Files you write may not be where the human is looking; mention it to them.\n\n",
                root.display(),
                app.display()
            )
        })
    }

    /// Picks up changes made by the app or other tools before answering index-backed questions.
    /// Skipped while the app's watcher keeps this index current, and right after the last walk
    /// (an agent's burst of calls), so a call costs a walk of the vault only when it's needed.
    fn fresh(&self) {
        let ws = self.ws();
        if ws.index().watched_within(APP_HEARTBEAT_AGE) {
            return;
        }
        let mut last = self.last_sync.lock().unwrap_or_else(|p| p.into_inner());
        if last
            .as_ref()
            .is_some_and(|(root, at)| root == ws.vault.root() && at.elapsed() < RESYNC_AFTER)
        {
            return;
        }
        if ws.sync(|_, _| {}).is_ok() {
            *last = Some((ws.vault.root().to_path_buf(), Instant::now()));
        }
    }

    #[tool(
        description = "Explain the vault's conventions: link syntax, frontmatter, canvases, charts, diagrams and editing rules. Read this once before editing."
    )]
    async fn vault_guide(&self) -> String {
        format!(
            "{}{}",
            self.mismatch_note().unwrap_or_default(),
            crate::AGENT_GUIDE
        )
    }

    #[tool(
        description = "List files and folders (vault-relative paths, kind, size, modified time). Returns an array. When there are more than `limit` entries (default 2000), it returns {entries, truncated: true, total, next_offset} instead: call again with that offset for the rest."
    )]
    async fn list_files(&self, Parameters(a): Parameters<ListArgs>) -> ToolResult {
        let entries = self.ws().files.list(&a.dir, a.recursive).map_err(err)?;
        let offset = a.offset.unwrap_or(0);
        let limit = a.limit.unwrap_or(LIST_LIMIT).max(1);
        if offset == 0 && entries.len() <= limit {
            return ok(entries);
        }
        let total = entries.len();
        let page: Vec<_> = entries.into_iter().skip(offset).take(limit).collect();
        let next = offset + page.len();
        ok(serde_json::json!({
            "entries": page,
            "truncated": next < total,
            "total": total,
            "next_offset": (next < total).then_some(next),
        }))
    }

    #[tool(
        description = "Read a file. Returns its content (null for binary files) and a hash to pass as expected_hash when editing."
    )]
    async fn read_file(&self, Parameters(a): Parameters<PathArg>) -> ToolResult {
        self.ws().files.read(&a.path).map_err(err).and_then(ok)
    }

    #[tool(
        description = "Cheap overview of a file: title, frontmatter, tags, headings, outgoing links (resolved) and backlinks. Use before reading large notes."
    )]
    async fn outline(&self, Parameters(a): Parameters<PathArg>) -> ToolResult {
        self.fresh();
        self.ws().links.outline(&a.path).map_err(err).and_then(ok)
    }

    #[tool(
        description = "Full-text search over file names, titles and contents. Returns paths, titles and snippets with matches in **bold**."
    )]
    async fn search(&self, Parameters(a): Parameters<SearchArgs>) -> ToolResult {
        self.fresh();
        let mut hits = self
            .ws()
            .search(&a.query, a.limit.unwrap_or(20))
            .map_err(err)?;
        for h in &mut hits {
            h.snippet = h.snippet_marked("**", "**");
        }
        ok(hits)
    }

    #[tool(
        description = "Structured query over the vault's notes: by tag, folder, frontmatter field, date and links. More precise than search. Filters (prefix - to negate): tag:project (nested tags match; tag:a|b for either), folder:Projects, kind:markdown|canvas, links-to:Note (notes linking to it), linked-from:Note (notes it links to), has:field. Comparisons on frontmatter fields and on title, name, folder, tags, modified: status=active, status!=done, priority>2, due<=today+7, title~draft (contains); a|b matches either; list fields match if any item does; dates as 2026-10-02, today, today-7. Uppercase OR separates alternative AND groups, e.g. `tag:work status=active OR tag:idea priority>2`. Also sort:due or sort:-modified (descending), limit:N (default 100), show:a,b (columns), and plain words for full-text search. Quote values with spaces: status=\"in progress\". Returns matching notes with title, modified time, tags and frontmatter, the columns worth showing, and the total before limit. Tasks: task:open (or done, moved, cancelled, all; task:open|moved) returns Markdown checkbox tasks (`- [ ] text`) instead of notes, not the app-only planner's tasks. Each row has a `task` (line, status, mark, text, workflow, depth, parent line, due). Filters then apply per task: its own text, status, due (from 📅 2026-10-05 on its line, else the note's due) and line, then its note's fields; tag: matches #tags in the task or the note's frontmatter tags; plain words must appear in the task text. E.g. task:open folder:Daily, task:open due<=today sort:due. Tick one with set_task; move it between workflow states (task.workflow) with set_task_workflow."
    )]
    async fn query(&self, Parameters(a): Parameters<QueryArgs>) -> ToolResult {
        self.fresh();
        self.ws().query(&a.query).map_err(err).and_then(ok)
    }

    #[tool(
        description = "Markdown checkbox tasks by day, separate from the app-only planner: for each day from `from` to `to` (default: today and the 6 days after), its daily note (a note named after the date, e.g. `Daily/2026-10-04.md`) and its tasks — the daily note's checkboxes (daily: true) plus tasks in other notes due that day with `📅 2026-10-04` (daily: false). Each task has path, line, status (open, done, moved, cancelled), text, depth and parent (subtasks). Also `overdue`: dated tasks still open after their day. Use it to plan or summarise a week."
    )]
    async fn tasks_by_day(&self, Parameters(a): Parameters<DaysArgs>) -> ToolResult {
        self.fresh();
        let today = mosaic_core::days::today();
        let from = a.from.unwrap_or_else(|| today.clone());
        let to = match a.to {
            Some(t) => t,
            None => mosaic_core::days::plus_days(&from, 6).map_err(err)?,
        };
        self.ws().days(&from, &to, &today).map_err(err).and_then(ok)
    }

    #[tool(
        description = "The person's agents: files in the vault's `Agents/` folder (a note `Agents/Name.md`, or a skill folder `Agents/Name/SKILL.md`) that define how an agent acts. Each has name, title, description, path, schedule, on (event triggers such as `created in Daily/`), model, may_change (folders it may write without review, plus app-data scopes such as `planner:` it may change directly) and its instructions. When the person points you at one of these files (or names an agent), act as that agent: follow its instructions, don't treat it as an ordinary document. The same agents are slash commands (MCP prompts) in Claude Code."
    )]
    async fn list_agents(&self) -> ToolResult {
        self.fresh();
        self.ws().agents().map_err(err).and_then(ok)
    }

    #[tool(
        description = "Carry unfinished Markdown checkbox tasks over to a day (default today), without changing app-only planner tasks: the open tasks of the most recent daily note before that day move into the day's note (created beside it if missing), each with its open subtasks; the old note keeps them as `- [>] task`. Returns from, to, moved (count) and created. Running it again moves nothing more."
    )]
    async fn carry_over(&self, Parameters(a): Parameters<CarryOverArgs>) -> ToolResult {
        self.fresh();
        let day = a.day.unwrap_or_else(mosaic_core::days::today);
        self.ws()
            .carry_over(&day, None, None)
            .map_err(err)
            .and_then(ok)
    }

    #[tool(
        description = "List planner epics with their IDs, colors, positions, revisions and lifecycle state. Use an epic ID when assigning a planner task. These are app-owned planner items, separate from Markdown checkboxes."
    )]
    async fn list_planner_epics(&self, Parameters(a): Parameters<PlannerListArgs>) -> ToolResult {
        self.ws()
            .planner
            .epics(a.include_archived, a.include_trashed)
            .map_err(err)
            .and_then(ok)
    }

    #[tool(
        description = "List app-owned planner tasks, including IDs, hierarchy, epic, status, due date, estimate, reminder (remind_at, UTC), board position and revision. Separate from Markdown checkbox tasks. Include archived or trashed tasks only when requested."
    )]
    async fn list_planner_tasks(&self, Parameters(a): Parameters<PlannerListArgs>) -> ToolResult {
        self.ws()
            .planner
            .tasks(a.include_archived, a.include_trashed)
            .map_err(err)
            .and_then(ok)
    }

    #[tool(
        description = "Read one app-owned planner task by UUID. Returns its latest revision, which must be passed to every change so concurrent edits are refused instead of overwritten."
    )]
    async fn get_planner_task(&self, Parameters(a): Parameters<PlannerTaskIdArgs>) -> ToolResult {
        let task = self
            .ws()
            .planner
            .tasks(true, true)
            .map_err(err)?
            .into_iter()
            .find(|task| task.id == a.id)
            .ok_or_else(|| err(Error::NotFound(format!("planner task/{}", a.id))))?;
        ok(task)
    }

    #[tool(
        description = "Read the complete activity history of one app-owned planner task, oldest first. Each entry says when (occurred_at, UTC), who (source: app, cli, agent or external, plus actor: the agent name; both absent on old entries), what (action and a self-contained summary), exactly which fields changed (changes: field, from, to — status transitions appear as the status field), why when it was a consequence of another change (reason), and a one-line `text` rendering. The full before/after snapshots are included too."
    )]
    async fn planner_task_history(
        &self,
        Parameters(a): Parameters<PlannerTaskIdArgs>,
    ) -> ToolResult {
        // Refuse an unknown task rather than returning an ambiguous empty history.
        self.ws()
            .planner
            .tasks(true, true)
            .map_err(err)?
            .into_iter()
            .find(|task| task.id == a.id)
            .ok_or_else(|| err(Error::NotFound(format!("planner task/{}", a.id))))?;
        self.ws()
            .planner
            .activity("task", &a.id)
            .map_err(err)
            .and_then(ok)
    }

    #[tool(
        description = "Create an app-owned planner task or subtask. Use list_planner_epics for epic IDs and list_planner_tasks for parent IDs. Returns the created task and revision. Applied directly, never reviewed; refused (code denied) when you are restricted to certain folders without `planner:`."
    )]
    async fn create_planner_task(
        &self,
        Parameters(a): Parameters<CreatePlannerTaskArgs>,
    ) -> ToolResult {
        self.ws()
            .planner
            .create_task(CreateTask {
                epic_id: a.epic_id,
                parent_id: a.parent_id,
                title: a.title,
                description: a.description,
                status: a.status.unwrap_or(PlannerTaskStatusArg::New).into(),
                due_date: a.due_date,
                estimate_minutes: a.estimate_minutes,
            })
            .map_err(err)
            .and_then(ok)
    }

    #[tool(
        description = "Edit an app-owned planner task's title, description, due date or estimate. Pass the latest expected_revision from get/list; a stale revision returns conflict. This does not move, complete or archive the task. Applied directly, never reviewed; refused (code denied) when you are restricted to certain folders without `planner:`."
    )]
    async fn update_planner_task(
        &self,
        Parameters(a): Parameters<UpdatePlannerTaskArgs>,
    ) -> ToolResult {
        self.ws()
            .planner
            .update_task(
                &a.id,
                UpdateTask {
                    expected_revision: a.expected_revision,
                    title: a.title,
                    description: a.description,
                    due_date: a.due_date,
                    clear_due_date: a.clear_due_date,
                    estimate_minutes: a.estimate_minutes,
                    clear_estimate: a.clear_estimate,
                },
            )
            .map_err(err)
            .and_then(ok)
    }

    #[tool(
        description = "Move or reorder an app-owned planner task by supplying its complete destination epic, parent and non-Done status. Omit position to append in the destination. Use complete_planner_task or reopen_planner_task when crossing Done. Applied directly, never reviewed; refused (code denied) when you are restricted to certain folders without `planner:`."
    )]
    async fn move_planner_task(
        &self,
        Parameters(a): Parameters<MovePlannerTaskArgs>,
    ) -> ToolResult {
        let status: TaskStatus = a.status.into();
        let position = match a.position {
            Some(position) => position,
            None => {
                self.ws()
                    .planner
                    .tasks(true, true)
                    .map_err(err)?
                    .into_iter()
                    .filter(|task| {
                        task.id != a.id
                            && task.epic_id == a.epic_id
                            && task.parent_id == a.parent_id
                            && (a.parent_id.is_some() || task.status == status)
                    })
                    .map(|task| task.position)
                    .max()
                    .unwrap_or(0)
                    + 1024
            }
        };
        self.ws()
            .planner
            .move_task(
                &a.id,
                MoveTask {
                    expected_revision: a.expected_revision,
                    epic_id: a.epic_id,
                    parent_id: a.parent_id,
                    status,
                    position,
                    before_id: a.before_id,
                },
            )
            .map_err(err)
            .and_then(ok)
    }

    #[tool(
        description = "Complete an app-owned planner task. By default this refuses incomplete subtasks and cancels future work sessions. Set the confirmation/policy fields deliberately when another outcome is intended. Applied directly, never reviewed; refused (code denied) when you are restricted to certain folders without `planner:`."
    )]
    async fn complete_planner_task(
        &self,
        Parameters(a): Parameters<CompletePlannerTaskArgs>,
    ) -> ToolResult {
        self.ws()
            .planner
            .complete_task(
                &a.id,
                a.expected_revision,
                a.allow_incomplete_subtasks,
                a.future_sessions
                    .unwrap_or(FutureSessionPolicyArg::Cancel)
                    .into(),
            )
            .map_err(err)
            .and_then(ok)
    }

    #[tool(
        description = "Reopen a completed app-owned planner task as New. Pass its latest expected_revision. Move it afterward if another active status is wanted. Applied directly, never reviewed; refused (code denied) when you are restricted to certain folders without `planner:`."
    )]
    async fn reopen_planner_task(
        &self,
        Parameters(a): Parameters<PlannerTaskRevisionArgs>,
    ) -> ToolResult {
        self.ws()
            .planner
            .reopen_task(&a.id, a.expected_revision)
            .map_err(err)
            .and_then(ok)
    }

    #[tool(
        description = "Archive an app-owned planner task while keeping it recoverable. Pass its latest expected_revision. Applied directly, never reviewed; refused (code denied) when you are restricted to certain folders without `planner:`."
    )]
    async fn archive_planner_task(
        &self,
        Parameters(a): Parameters<PlannerTaskRevisionArgs>,
    ) -> ToolResult {
        self.ws()
            .planner
            .archive_task(&a.id, a.expected_revision)
            .map_err(err)
            .and_then(ok)
    }

    #[tool(
        description = "Restore an archived or trashed app-owned planner task. Pass its latest expected_revision. Applied directly, never reviewed; refused (code denied) when you are restricted to certain folders without `planner:`."
    )]
    async fn restore_planner_task(
        &self,
        Parameters(a): Parameters<PlannerTaskRevisionArgs>,
    ) -> ToolResult {
        self.ws()
            .planner
            .restore_task(&a.id, a.expected_revision)
            .map_err(err)
            .and_then(ok)
    }

    #[tool(
        description = "Move an archived app-owned planner task to Trash, where it remains recoverable. Archive it first and pass its latest expected_revision. Applied directly, never reviewed; refused (code denied) when you are restricted to certain folders without `planner:`."
    )]
    async fn trash_planner_task(
        &self,
        Parameters(a): Parameters<PlannerTaskRevisionArgs>,
    ) -> ToolResult {
        self.ws()
            .planner
            .trash_task(&a.id, a.expected_revision)
            .map_err(err)
            .and_then(ok)
    }

    #[tool(
        description = "Set when Mosaic reminds the person about an app-owned planner task: a native notification and a Notifications entry once remind_at has passed, unless the task is done, archived or trashed by then. Replaces any earlier reminder (a new time notifies again). remind_at is an RFC 3339 instant with its offset; it is stored and returned in UTC (the task's remind_at). Pass the latest expected_revision. Applied directly, never reviewed; refused (code denied) when you are restricted to certain folders without `planner:`."
    )]
    async fn set_planner_task_reminder(
        &self,
        Parameters(a): Parameters<SetPlannerTaskReminderArgs>,
    ) -> ToolResult {
        self.ws()
            .planner
            .set_task_reminder(&a.id, a.expected_revision, Some(&a.remind_at))
            .map_err(err)
            .and_then(ok)
    }

    #[tool(
        description = "Remove the reminder from an app-owned planner task (its remind_at becomes null). Pass the latest expected_revision. Applied directly, never reviewed; refused (code denied) when you are restricted to certain folders without `planner:`."
    )]
    async fn clear_planner_task_reminder(
        &self,
        Parameters(a): Parameters<PlannerTaskRevisionArgs>,
    ) -> ToolResult {
        self.ws()
            .planner
            .set_task_reminder(&a.id, a.expected_revision, None)
            .map_err(err)
            .and_then(ok)
    }

    #[tool(
        description = "List the person's to-do list in its order: a short list of what to do next, kept in the Mosaic app (Plan › To-do list), separate from Board tasks and Markdown checkboxes. Each to-do has id, revision, text, done, completed_at, remind_at (UTC, or null) and position; a to-do that stands for a Board task also has `task` (id, title, status, epic_id, due_date, archived, trashed) and shows the task's title as its text. Ticked-off to-dos are left out unless include_done."
    )]
    async fn list_planner_todos(
        &self,
        Parameters(a): Parameters<ListPlannerTodosArgs>,
    ) -> ToolResult {
        let todos = self.ws().planner.todos().map_err(err)?;
        let todos = todos
            .into_iter()
            .filter(|todo| a.include_done || todo.completed_at.is_none())
            .collect();
        self.todo_result(todos)
    }

    #[tool(
        description = "Add a to-do at the end of the person's to-do list: either its own text (title) or a Board task (task_id from list_planner_tasks; not archived or trashed, and not already on the list). With remind_at (an RFC 3339 instant with the person's offset), Mosaic reminds the person then: a notification and a Notifications entry, unless the to-do is ticked off by then. Returns the to-do with its id and revision. Applied directly, never reviewed; refused (code denied) when you are restricted to certain folders without `planner:`."
    )]
    async fn add_planner_todo(&self, Parameters(a): Parameters<AddPlannerTodoArgs>) -> ToolResult {
        let todo = self
            .ws()
            .planner
            .create_todo_with_reminder(
                CreateTodo {
                    title: a.title.unwrap_or_default(),
                    task_id: a.task_id,
                },
                a.remind_at.as_deref(),
            )
            .map_err(err)?;
        self.one_todo(todo)
    }

    #[tool(
        description = "Change the text of a to-do that has its own text. A Board task's to-do shows the task's title: rename the task with update_planner_task instead. Pass the latest expected_revision. Applied directly, never reviewed; refused (code denied) when you are restricted to certain folders without `planner:`."
    )]
    async fn update_planner_todo(
        &self,
        Parameters(a): Parameters<UpdatePlannerTodoArgs>,
    ) -> ToolResult {
        let todo = self
            .ws()
            .planner
            .update_todo(
                &a.id,
                UpdateTodo {
                    expected_revision: a.expected_revision,
                    title: Some(a.title),
                    done: None,
                },
            )
            .map_err(err)?;
        self.one_todo(todo)
    }

    #[tool(
        description = "Tick off a to-do. For a Board task's to-do this only ticks the to-do: the task keeps its status (complete it with complete_planner_task). A ticked-off to-do no longer reminds the person. Pass the latest expected_revision. Applied directly, never reviewed; refused (code denied) when you are restricted to certain folders without `planner:`."
    )]
    async fn complete_planner_todo(
        &self,
        Parameters(a): Parameters<PlannerTodoRevisionArgs>,
    ) -> ToolResult {
        self.tick_todo(a, true)
    }

    #[tool(
        description = "Untick a ticked-off to-do, so it is to do again. Pass the latest expected_revision. Applied directly, never reviewed; refused (code denied) when you are restricted to certain folders without `planner:`."
    )]
    async fn reopen_planner_todo(
        &self,
        Parameters(a): Parameters<PlannerTodoRevisionArgs>,
    ) -> ToolResult {
        self.tick_todo(a, false)
    }

    #[tool(
        description = "Remove a to-do from the to-do list for good. A Board task's to-do only leaves the list; the task stays on the Board. Pass the latest expected_revision. Applied directly, never reviewed; refused (code denied) when you are restricted to certain folders without `planner:`."
    )]
    async fn remove_planner_todo(
        &self,
        Parameters(a): Parameters<PlannerTodoRevisionArgs>,
    ) -> ToolResult {
        self.ws()
            .planner
            .delete_todo(&a.id, a.expected_revision)
            .map_err(err)?;
        ok(serde_json::json!({ "removed": a.id }))
    }

    #[tool(
        description = "Move a to-do in the list: just before before_id, or to the end when before_id is left out. Returns the whole list in its new order, done to-dos included; other to-dos' revisions may change. Pass the latest expected_revision. Applied directly, never reviewed; refused (code denied) when you are restricted to certain folders without `planner:`."
    )]
    async fn move_planner_todo(
        &self,
        Parameters(a): Parameters<MovePlannerTodoArgs>,
    ) -> ToolResult {
        let todos = self
            .ws()
            .planner
            .move_todo(&a.id, a.expected_revision, a.before_id.as_deref())
            .map_err(err)?;
        self.todo_result(todos)
    }

    #[tool(
        description = "Set when Mosaic reminds the person about a to-do: a notification and a Notifications entry once remind_at has passed, unless the to-do is ticked off by then. Replaces any earlier reminder (a new time notifies again). remind_at is an RFC 3339 instant with the person's offset (5 pm on 10 December in Paris is 2026-12-10T17:00:00+01:00); it is stored and returned in UTC. Pass the latest expected_revision. Applied directly, never reviewed; refused (code denied) when you are restricted to certain folders without `planner:`."
    )]
    async fn set_planner_todo_reminder(
        &self,
        Parameters(a): Parameters<SetPlannerTodoReminderArgs>,
    ) -> ToolResult {
        let todo = self
            .ws()
            .planner
            .set_todo_reminder(&a.id, a.expected_revision, Some(&a.remind_at))
            .map_err(err)?;
        self.one_todo(todo)
    }

    #[tool(
        description = "Remove the reminder from a to-do (its remind_at becomes null). Pass the latest expected_revision. Applied directly, never reviewed; refused (code denied) when you are restricted to certain folders without `planner:`."
    )]
    async fn clear_planner_todo_reminder(
        &self,
        Parameters(a): Parameters<PlannerTodoRevisionArgs>,
    ) -> ToolResult {
        let todo = self
            .ws()
            .planner
            .set_todo_reminder(&a.id, a.expected_revision, None)
            .map_err(err)?;
        self.one_todo(todo)
    }

    #[tool(
        description = "The planner at a glance: its revision (it rises with every planner change, so a changed revision means something changed since your last read), schema version, how many epics, tasks, work sessions and calendar events it holds (archived and trashed included), and whether it is empty."
    )]
    async fn get_planner_summary(&self) -> ToolResult {
        self.ws().planner.summary().map_err(err).and_then(ok)
    }

    #[tool(
        description = "The planner's activity feed, newest first: what changed on the Board and in the calendar, when (occurred_at, UTC), by whom (source: app, cli, agent or external; actor: the agent name), what (action and a self-contained summary), which fields (changes: field, from, to), why when it was a consequence (reason), plus a one-line `text`. Filter by entity_kind (epic, task, event, work_session, todo) and entity_id for one item. Pages of `limit` entries; pass next_before_id as before_id for older ones (null: no more). Full before/after records only with include_snapshots. For one task's whole history oldest first, use planner_task_history."
    )]
    async fn list_planner_activity(
        &self,
        Parameters(a): Parameters<PlannerActivityArgs>,
    ) -> ToolResult {
        let limit = a.limit.unwrap_or(ACTIVITY_PAGE).clamp(1, MAX_ACTIVITY_PAGE);
        // One more than the page shows whether older entries remain.
        let mut entries = self
            .ws()
            .planner
            .activity_page(
                a.entity_kind.map(ActivityKindArg::as_str),
                a.entity_id.as_deref(),
                a.before_id,
                limit + 1,
            )
            .map_err(err)?;
        let more = entries.len() > limit;
        entries.truncate(limit);
        let next_before_id = more.then(|| entries.last().map(|e| e.id)).flatten();
        if !a.include_snapshots {
            for entry in &mut entries {
                entry.before = None;
                entry.after = None;
            }
        }
        ok(serde_json::json!({ "entries": entries, "next_before_id": next_before_id }))
    }

    #[tool(
        description = "Create a planner epic: a colored group of Board tasks (and calendar events). Returns the epic with its id and revision; pass the id as epic_id to create_planner_task or move_planner_task. Applied directly, never reviewed; refused (code denied) when you are restricted to certain folders without `planner:`."
    )]
    async fn create_planner_epic(
        &self,
        Parameters(a): Parameters<CreatePlannerEpicArgs>,
    ) -> ToolResult {
        self.ws()
            .planner
            .create_epic(CreateEpic {
                title: a.title,
                description: a.description,
                color: a.color.unwrap_or_else(|| DEFAULT_EPIC_COLOR.into()),
            })
            .map_err(err)
            .and_then(ok)
    }

    #[tool(
        description = "Change a planner epic's title, description, color or Board position. Pass only the fields to change and the latest expected_revision; a stale one returns conflict and changes nothing. Applied directly, never reviewed; refused (code denied) when you are restricted to certain folders without `planner:`."
    )]
    async fn update_planner_epic(
        &self,
        Parameters(a): Parameters<UpdatePlannerEpicArgs>,
    ) -> ToolResult {
        self.ws()
            .planner
            .update_epic(
                &a.id,
                UpdateEpic {
                    expected_revision: a.expected_revision,
                    title: a.title,
                    description: a.description,
                    color: a.color,
                    position: a.position,
                    before_id: a.before_id,
                },
            )
            .map_err(err)
            .and_then(ok)
    }

    #[tool(
        description = "Archive a planner epic: it leaves the Board but stays recoverable; its tasks are untouched. Pass its latest expected_revision. Applied directly, never reviewed; refused (code denied) when you are restricted to certain folders without `planner:`."
    )]
    async fn archive_planner_epic(
        &self,
        Parameters(a): Parameters<PlannerEpicRevisionArgs>,
    ) -> ToolResult {
        self.ws()
            .planner
            .archive_epic(&a.id, a.expected_revision)
            .map_err(err)
            .and_then(ok)
    }

    #[tool(
        description = "Restore an archived or trashed planner epic to the Board. Pass its latest expected_revision. Applied directly, never reviewed; refused (code denied) when you are restricted to certain folders without `planner:`."
    )]
    async fn restore_planner_epic(
        &self,
        Parameters(a): Parameters<PlannerEpicRevisionArgs>,
    ) -> ToolResult {
        self.ws()
            .planner
            .restore_epic(&a.id, a.expected_revision)
            .map_err(err)
            .and_then(ok)
    }

    #[tool(
        description = "Move an archived planner epic to Trash, where it remains recoverable. Archive it first and pass its latest expected_revision. Applied directly, never reviewed; refused (code denied) when you are restricted to certain folders without `planner:`."
    )]
    async fn trash_planner_epic(
        &self,
        Parameters(a): Parameters<PlannerEpicRevisionArgs>,
    ) -> ToolResult {
        self.ws()
            .planner
            .trash_epic(&a.id, a.expected_revision)
            .map_err(err)
            .and_then(ok)
    }

    #[tool(
        description = "Export the whole planner as the app's backup export, returned as the tool result: format json (epics, tasks, work sessions, events with their cancelled or replaced occurrences, to-dos and all activity, archived and trashed included) or csv (one row per epic, task, work session, event, event exception and to-do). Mosaic writes no file; save it with create_file if the person wants one in the vault. Large exports come in pages ending at a line break: `content` is this page, and next_cursor (null on the last page) fetches the next with the same format; the pages joined are one export. A cursor is refused with code conflict once the planner changed; start again without one."
    )]
    async fn export_planner(&self, Parameters(a): Parameters<ExportPlannerArgs>) -> ToolResult {
        let format = a.format.as_str();
        let max = a
            .max_bytes
            .unwrap_or(EXPORT_PAGE)
            .clamp(EXPORT_PAGE_RANGE.0, EXPORT_PAGE_RANGE.1);
        let cursor = match a.cursor.as_deref() {
            None => None,
            Some(text) => Some(
                ExportCursor::decode(text)
                    .filter(|c| c.format == format)
                    .ok_or_else(|| {
                        err(Error::Invalid(
                            "unknown export cursor: pass next_cursor unchanged, with the same format"
                                .into(),
                        ))
                    })?,
            ),
        };
        let snapshot = self
            .ws()
            .planner
            .export_snapshot(format, cursor.as_ref().map(|c| c.exported_at.as_str()))
            .map_err(err)?;
        let (revision, content) = (snapshot.revision, &snapshot.content);
        let offset = match &cursor {
            None => 0,
            Some(c) if c.revision != revision => {
                return Err(err(Error::Conflict {
                    path: "planner/export".into(),
                    current_hash: revision.to_string(),
                }));
            }
            Some(c) if c.offset >= content.len() || !content.is_char_boundary(c.offset) => {
                return Err(err(Error::Invalid(
                    "unknown export cursor: pass next_cursor unchanged".into(),
                )));
            }
            Some(c) => c.offset,
        };
        let end = export_page_end(content, offset, max);
        let next_cursor = (end < content.len()).then(|| {
            ExportCursor {
                format: format.into(),
                revision,
                offset: end,
                exported_at: snapshot.exported_at.clone(),
            }
            .encode()
        });
        ok(serde_json::json!({
            "format": format,
            "revision": revision,
            "exported_at": snapshot.exported_at,
            "total_bytes": content.len(),
            "offset": offset,
            "content": &content[offset..end],
            "next_cursor": next_cursor,
        }))
    }

    /// A series or one-off event, archived and trashed included.
    fn planner_event(&self, id: &str) -> Result<PlannerEvent, String> {
        self.ws()
            .planner
            .events(true, true)
            .map_err(err)?
            .into_iter()
            .find(|event| event.id == id)
            .ok_or_else(|| err(Error::NotFound(format!("planner event/{id}"))))
    }

    #[tool(
        description = "List the planner calendar's events: one-off events and recurring series (one entry per series, with its recurrence_rule), with id, revision, title, start_value/end_value (timed: RFC 3339 in UTC; all-day: YYYY-MM-DD, end exclusive), timezone, epic and lifecycle state. To see what happens on given days, with each recurrence expanded, use get_planner_calendar. Include archived or trashed events only when requested."
    )]
    async fn list_planner_events(&self, Parameters(a): Parameters<PlannerListArgs>) -> ToolResult {
        self.ws()
            .planner
            .events(a.include_archived, a.include_trashed)
            .map_err(err)
            .and_then(ok)
    }

    #[tool(
        description = "The planner calendar for a range of days (from/to as YYYY-MM-DD, default today and the 6 days after; at most 371 days). Returns `events`: every occurrence in the range, recurring series expanded, cancelled occurrences left out and replaced ones shown as their replacement on its own dates (replacement: event_id differs from series_id); each has series_id, series_revision and occurrence_key (the key of the occurrence in its series: for a moved occurrence, its original slot's key, not the date it is shown on; pass it back unchanged), which is what update_planner_event, cancel_planner_event_occurrence and replace_planner_event_occurrence take. Also `work_sessions` (Board tasks scheduled in the range: session id and revision, task_id, task title and status), `due_markers` (Board tasks due in the range) and `workload` (scheduled minutes per day). Times are RFC 3339 in UTC; all-day values are dates with an exclusive end. Separate from Markdown checkbox tasks (tasks_by_day)."
    )]
    async fn get_planner_calendar(&self, Parameters(a): Parameters<CalendarArgs>) -> ToolResult {
        let from = a.from.unwrap_or_else(mosaic_core::days::today);
        let to = match a.to {
            Some(to) => to,
            None => mosaic_core::days::plus_days(&from, 6).map_err(err)?,
        };
        let ws = self.ws();
        let range = ws.planner.calendar_range(&from, &to).map_err(err)?;
        let revisions: std::collections::HashMap<String, i64> = ws
            .planner
            .events(false, false)
            .map_err(err)?
            .into_iter()
            .map(|event| (event.id, event.revision))
            .collect();
        ok(CalendarView {
            from: range.from,
            to: range.to,
            events: range
                .events
                .into_iter()
                .map(|occurrence| CalendarOccurrence {
                    series_revision: revisions.get(&occurrence.series_id).copied(),
                    occurrence,
                })
                .collect(),
            work_sessions: range.work_sessions,
            due_markers: range.due_markers,
            workload: range.workload,
            unscheduled_tasks: a
                .include_unscheduled_tasks
                .then_some(range.unscheduled_tasks),
        })
    }

    #[tool(
        description = "Create a planner calendar event, one-off or recurring. Timed events take RFC 3339 times with an offset (2026-11-20T09:00:00+01:00); all-day events take YYYY-MM-DD with an exclusive end. timezone is an IANA name (Europe/Paris). recurrence_rule is an RRULE such as FREQ=WEEKLY;BYDAY=MO. Returns the event with its id and revision. Applied directly, never reviewed; refused (code denied) when you are restricted to certain folders without `planner:`."
    )]
    async fn create_planner_event(
        &self,
        Parameters(a): Parameters<CreatePlannerEventArgs>,
    ) -> ToolResult {
        self.ws()
            .planner
            .create_event(CreateEvent {
                title: a.title,
                description: a.description,
                location: a.location,
                meeting_url: a.meeting_url,
                participants: a.participants,
                epic_id: a.epic_id,
                color: a.color,
                all_day: a.all_day,
                start_value: a.start_value,
                end_value: a.end_value,
                timezone: a.timezone,
                recurrence_rule: a.recurrence_rule,
            })
            .map_err(err)
            .and_then(ok)
    }

    #[tool(
        description = "Change a planner calendar event or a whole recurring series. Pass only the fields to change; \"\" removes meeting_url, epic_id, color or recurrence_rule. Pass the latest expected_revision; a stale one returns conflict. To change one occurrence of a series, use replace_planner_event_occurrence. Applied directly, never reviewed; refused (code denied) when you are restricted to certain folders without `planner:`."
    )]
    async fn update_planner_event(
        &self,
        Parameters(a): Parameters<UpdatePlannerEventArgs>,
    ) -> ToolResult {
        let current = self.planner_event(&a.id)?;
        self.ws()
            .planner
            .update_event(
                &a.id,
                UpdateEvent {
                    expected_revision: a.expected_revision,
                    title: a.title.unwrap_or(current.title),
                    description: a.description.unwrap_or(current.description),
                    location: a.location.unwrap_or(current.location),
                    meeting_url: merged(a.meeting_url, current.meeting_url),
                    participants: a.participants.unwrap_or(current.participants),
                    epic_id: merged(a.epic_id, current.epic_id),
                    color: merged(a.color, current.color),
                    all_day: a.all_day.unwrap_or(current.all_day),
                    start_value: a.start_value.unwrap_or(current.start_value),
                    end_value: a.end_value.unwrap_or(current.end_value),
                    timezone: a.timezone.unwrap_or(current.timezone),
                    recurrence_rule: merged(a.recurrence_rule, current.recurrence_rule),
                },
            )
            .map_err(err)
            .and_then(ok)
    }

    #[tool(
        description = "Archive a planner calendar event or recurring series: it leaves the calendar but stays recoverable. Pass its latest expected_revision. Applied directly, never reviewed; refused (code denied) when you are restricted to certain folders without `planner:`."
    )]
    async fn archive_planner_event(
        &self,
        Parameters(a): Parameters<PlannerEventIdArgs>,
    ) -> ToolResult {
        self.ws()
            .planner
            .archive_event(&a.id, a.expected_revision)
            .map_err(err)
            .and_then(ok)
    }

    #[tool(
        description = "Restore an archived or trashed planner calendar event to the calendar. Pass its latest expected_revision. Applied directly, never reviewed; refused (code denied) when you are restricted to certain folders without `planner:`."
    )]
    async fn restore_planner_event(
        &self,
        Parameters(a): Parameters<PlannerEventIdArgs>,
    ) -> ToolResult {
        self.ws()
            .planner
            .restore_event(&a.id, a.expected_revision)
            .map_err(err)
            .and_then(ok)
    }

    #[tool(
        description = "Move an archived planner calendar event to Trash, where it remains recoverable. Archive it first and pass its latest expected_revision. Applied directly, never reviewed; refused (code denied) when you are restricted to certain folders without `planner:`."
    )]
    async fn trash_planner_event(
        &self,
        Parameters(a): Parameters<PlannerEventIdArgs>,
    ) -> ToolResult {
        self.ws()
            .planner
            .trash_event(&a.id, a.expected_revision)
            .map_err(err)
            .and_then(ok)
    }

    #[tool(
        description = "Cancel one occurrence of a recurring planner event, leaving the rest of the series. Take series_id, series_revision (as expected_revision) and occurrence_key from get_planner_calendar. Returns the series with its new revision. Applied directly, never reviewed; refused (code denied) when you are restricted to certain folders without `planner:`."
    )]
    async fn cancel_planner_event_occurrence(
        &self,
        Parameters(a): Parameters<CancelOccurrenceArgs>,
    ) -> ToolResult {
        self.ws()
            .planner
            .cancel_event_occurrence(&a.series_id, a.expected_revision, &a.occurrence_key)
            .map_err(err)
            .and_then(ok)
    }

    #[tool(
        description = "Move or change one occurrence of a recurring planner event, leaving the rest of the series. Take series_id, series_revision (as expected_revision) and occurrence_key from get_planner_calendar; give the occurrence's new start_value and end_value, and any field that differs from the series. Replacing it again later replaces the replacement. Returns the replacement event. Applied directly, never reviewed; refused (code denied) when you are restricted to certain folders without `planner:`."
    )]
    async fn replace_planner_event_occurrence(
        &self,
        Parameters(a): Parameters<ReplaceOccurrenceArgs>,
    ) -> ToolResult {
        let series = self.planner_event(&a.series_id)?;
        self.ws()
            .planner
            .replace_event_occurrence(
                &a.series_id,
                a.expected_revision,
                &a.occurrence_key,
                CreateEvent {
                    title: a.title.unwrap_or(series.title),
                    description: a.description.unwrap_or(series.description),
                    location: a.location.unwrap_or(series.location),
                    meeting_url: merged(a.meeting_url, series.meeting_url),
                    participants: a.participants.unwrap_or(series.participants),
                    epic_id: merged(a.epic_id, series.epic_id),
                    color: merged(a.color, series.color),
                    all_day: a.all_day.unwrap_or(series.all_day),
                    start_value: a.start_value,
                    end_value: a.end_value,
                    timezone: a.timezone.unwrap_or(series.timezone),
                    recurrence_rule: None,
                },
            )
            .map_err(err)
            .and_then(ok)
    }

    #[tool(
        description = "List work sessions: blocks of time on the calendar for a Board task, optionally for one task. Each has id, task_id, all_day, start_value/end_value (timed: RFC 3339 in UTC; all-day: YYYY-MM-DD, end exclusive), timezone, state and revision. get_planner_calendar shows them by day with their task's title."
    )]
    async fn list_planner_work_sessions(
        &self,
        Parameters(a): Parameters<WorkSessionListArgs>,
    ) -> ToolResult {
        self.ws()
            .planner
            .work_sessions(a.task_id.as_deref(), a.include_cancelled)
            .map_err(err)
            .and_then(ok)
    }

    #[tool(
        description = "Schedule a Board task on the calendar as a work session. Timed sessions take RFC 3339 times with an offset; all-day sessions take YYYY-MM-DD with an exclusive end. Returns the session with its id and revision. Applied directly, never reviewed; refused (code denied) when you are restricted to certain folders without `planner:`."
    )]
    async fn create_planner_work_session(
        &self,
        Parameters(a): Parameters<CreateWorkSessionArgs>,
    ) -> ToolResult {
        self.ws()
            .planner
            .create_work_session(CreateWorkSession {
                task_id: a.task_id,
                all_day: a.all_day,
                start_value: a.start_value,
                end_value: a.end_value,
                timezone: a.timezone,
            })
            .map_err(err)
            .and_then(ok)
    }

    #[tool(
        description = "Move or resize a work session. Pass only the fields to change and its latest expected_revision; a stale one returns conflict. Cancelled sessions can't be changed. Applied directly, never reviewed; refused (code denied) when you are restricted to certain folders without `planner:`."
    )]
    async fn update_planner_work_session(
        &self,
        Parameters(a): Parameters<UpdateWorkSessionArgs>,
    ) -> ToolResult {
        let current = self
            .ws()
            .planner
            .work_sessions(None, true)
            .map_err(err)?
            .into_iter()
            .find(|session| session.id == a.id)
            .ok_or_else(|| err(Error::NotFound(format!("planner work_session/{}", a.id))))?;
        self.ws()
            .planner
            .update_work_session(
                &a.id,
                UpdateWorkSession {
                    expected_revision: a.expected_revision,
                    all_day: a.all_day.unwrap_or(current.all_day),
                    start_value: a.start_value.unwrap_or(current.start_value),
                    end_value: a.end_value.unwrap_or(current.end_value),
                    timezone: a.timezone.unwrap_or(current.timezone),
                },
            )
            .map_err(err)
            .and_then(ok)
    }

    #[tool(
        description = "Cancel a work session: it leaves the calendar (list_planner_work_sessions still shows it with include_cancelled). Pass its latest expected_revision. Applied directly, never reviewed; refused (code denied) when you are restricted to certain folders without `planner:`."
    )]
    async fn cancel_planner_work_session(
        &self,
        Parameters(a): Parameters<PlannerTaskRevisionArgs>,
    ) -> ToolResult {
        self.ws()
            .planner
            .cancel_work_session(&a.id, a.expected_revision)
            .map_err(err)
            .and_then(ok)
    }

    #[tool(
        description = "Read an iCalendar (.ics) text and show what importing it into the planner calendar would add, without changing anything. Returns candidates (key, source_uid, title, times, timezone, recurrence_rule, recurrence_key for an override of one occurrence, and duplicate: already imported before), the number of duplicates and warnings about skipped or adjusted data. Import with import_ical and the same content."
    )]
    async fn preview_ical_import(&self, Parameters(a): Parameters<IcalPreviewArgs>) -> ToolResult {
        let preview = self
            .ws()
            .planner
            .preview_ical_import(
                ICAL_SOURCE,
                &a.content,
                &ical_fallback_timezone(a.fallback_timezone.clone()),
            )
            .map_err(err)?;
        ok(serde_json::json!({
            "planner_revision": preview.planner_revision,
            "duplicates": preview.duplicates,
            "warnings": preview.warnings,
            "candidates": preview.candidates.iter().map(|c| serde_json::json!({
                "key": c.key,
                "source_uid": c.source_uid,
                "recurrence_id": c.recurrence_id,
                "recurrence_key": c.recurrence_key,
                "title": c.title,
                "location": c.event.location,
                "all_day": c.all_day,
                "start_value": c.start_value,
                "end_value": c.end_value,
                "timezone": c.timezone,
                "recurrence_rule": c.recurrence_rule,
                "duplicate": c.duplicate,
            })).collect::<Vec<_>>(),
        }))
    }

    #[tool(
        description = "Import events from iCalendar (.ics) text into the planner calendar: all of them, or those named in `select` (keys or source_uids from preview_ical_import). Events imported before are skipped unless allow_duplicates. Returns imported_event_ids and skipped_duplicates. Applied directly, never reviewed; refused (code denied) when you are restricted to certain folders without `planner:`."
    )]
    async fn import_ical(&self, Parameters(a): Parameters<IcalImportArgs>) -> ToolResult {
        let ws = self.ws();
        let preview = ws
            .planner
            .preview_ical_import(
                ICAL_SOURCE,
                &a.content,
                &ical_fallback_timezone(a.fallback_timezone.clone()),
            )
            .map_err(err)?;
        let keys: Vec<String> = match a.select {
            None => preview.candidates.iter().map(|c| c.key.clone()).collect(),
            Some(select) => {
                let mut keys = Vec::new();
                for wanted in select {
                    let matched: Vec<&String> = preview
                        .candidates
                        .iter()
                        .filter(|c| c.key == wanted || c.source_uid == wanted)
                        .map(|c| &c.key)
                        .collect();
                    if matched.is_empty() {
                        return Err(err(Error::Invalid(format!(
                            "{wanted:?} matches no event in this calendar; use a key or source_uid from preview_ical_import"
                        ))));
                    }
                    for key in matched {
                        if !keys.contains(key) {
                            keys.push(key.clone());
                        }
                    }
                }
                keys
            }
        };
        ws.planner
            .import_ical(&preview, &keys, a.allow_duplicates)
            .map_err(err)
            .and_then(ok)
    }

    #[tool(
        description = "Export the planner calendar's events (series with their cancelled and replaced occurrences) as iCalendar text, returned as the tool result. Mosaic writes no file; save it with create_file if the person wants one in the vault."
    )]
    async fn export_ical(&self) -> ToolResult {
        self.ws().planner.export_ical().map_err(err)
    }

    #[tool(
        description = "Your changes waiting for the person's review (in folders where they review agents' changes), and their decisions on recent ones: status pending, accepted, rejected (with their reason), withdrawn, or undone (accepted, then undone by the person: the file no longer has your change). stale means the file changed since you proposed; overwrote means they accepted it anyway, replacing their own changes made since."
    )]
    async fn list_proposals(&self, Parameters(a): Parameters<ProposalsArgs>) -> ToolResult {
        self.ws()
            .review()
            .list(true, a.limit.unwrap_or(30))
            .map_err(err)
            .and_then(ok)
    }

    #[tool(description = "Take back one of your pending proposals (the file stays as it is).")]
    async fn withdraw_proposal(&self, Parameters(a): Parameters<IdArg>) -> ToolResult {
        self.ws()
            .review()
            .withdraw(a.id)
            .map_err(err)
            .and_then(|_| ok(serde_json::json!({ "withdrawn": a.id })))
    }

    #[tool(
        description = "Create a new file (fails if it exists). Use .md for notes, .canvas for boards, .vl.json for charts, .dot for graphs."
    )]
    async fn create_file(&self, Parameters(a): Parameters<CreateArgs>) -> ToolResult {
        self.ws()
            .files
            .create(&a.path, &a.content)
            .map_err(err)
            .and_then(written)
    }

    #[tool(
        description = "Discover readable Markdown templates. Provide the destination note path to see its folder default and inherited rule. For a new report, render the chosen/default template, fill its sections using your investigation instructions, then create_file with the completed report."
    )]
    async fn list_templates(&self, Parameters(a): Parameters<TemplatesArgs>) -> ToolResult {
        self.fresh();
        self.ws()
            .list_templates(a.path.as_deref())
            .map_err(err)
            .and_then(ok)
    }
    #[tool(
        description = "Read vault-scoped preferences from Settings: agents and daily folders, daily filename format, where new notes and attachments go, generated link syntax, startup note and folder colors, plus the `revision` set_vault_preferences needs. Settings changes never move existing files. Settings naming a path hidden from you come back blank and are listed in `hidden`."
    )]
    async fn get_vault_preferences(&self) -> ToolResult {
        self.ws()
            .revised_vault_preferences()
            .map_err(err)
            .and_then(ok)
    }
    #[tool(
        description = "Change vault preferences, as the person would in Settings. Pass only the keys to change and the `revision` from get_vault_preferences; a stale revision returns conflict (read again). Settable: daily_notes_enabled, daily_folder, daily_template, daily_format (YYYY-MM-DD, DD-MM-YYYY, YYYYMMDD), new_note_location (current, root, folder), new_note_folder, attachment_location (next-to-note, folder), attachment_folder, show_attachments_in_tree, link_style (wiki, markdown), startup_note, and folder_colors: per folder a preset (red, orange, green, blue, purple) or null to remove it; other folders keep theirs. Paths are vault-relative. The agents folder and HTML preview permissions are the person's alone and are refused. Changes never move files. Returns the new preferences and revision. Applied directly, never reviewed; refused (code denied) when you are restricted to certain folders without `settings:`."
    )]
    async fn set_vault_preferences(
        &self,
        Parameters(a): Parameters<SetPreferencesArgs>,
    ) -> ToolResult {
        self.ws()
            .change_vault_preferences(serde_json::Value::Object(a.patch), &a.expected_revision)
            .map_err(err)
            .and_then(ok)
    }
    #[tool(
        description = "Read the template defaults from Settings › Templates: the templates `folder` and per-folder `rules` (a folder's default template, or null for Blank; subfolders inherit, the longest match wins), plus the `revision` set_template_config needs. Rules for folders hidden from you are left out (`hidden` then lists `rules`)."
    )]
    async fn get_template_config(&self) -> ToolResult {
        self.ws()
            .revised_template_config()
            .map_err(err)
            .and_then(ok)
    }
    #[tool(
        description = "Replace the template defaults, as the person would in Settings › Templates: the templates folder and the full list of per-folder rules (send every rule you want to keep). Each template must be a .md file inside the templates folder, and each folder may have one rule. Pass the `revision` from get_template_config; a stale revision returns conflict (read again). Rules you can't see are kept. Template files themselves are ordinary notes: write them with create_file. Returns the new config and revision. Applied directly, never reviewed; refused (code denied) when you are restricted to certain folders without `settings:`."
    )]
    async fn set_template_config(
        &self,
        Parameters(a): Parameters<SetTemplateConfigArgs>,
    ) -> ToolResult {
        let config = mosaic_core::templates::TemplateConfig {
            version: 1,
            folder: a.folder,
            rules: a
                .rules
                .into_iter()
                .map(|r| mosaic_core::templates::TemplateRule {
                    folder: r.folder,
                    template: r.template,
                })
                .collect(),
        };
        self.ws()
            .change_template_config(config, &a.expected_revision)
            .map_err(err)
            .and_then(ok)
    }
    #[tool(
        description = "The starter templates Settings › Templates offers (meeting, retro, …): file name and Markdown with placeholders such as {{title}} and {{date}}. Writes nothing; to add one, create_file it in the templates folder from get_template_config."
    )]
    async fn list_template_starters(&self) -> ToolResult {
        ok(mosaic_core::templates::STARTERS
            .iter()
            .map(|&(name, content)| Starter { name, content })
            .collect::<Vec<_>>())
    }
    #[tool(
        description = "Read the vault's folder rules for agents (Settings › AI): which folders are read-only to you, and where your changes become proposals for review. Rules on or inside folders hidden from you are only counted (`hidden_rules`). Read only: the person sets these rules and no tool changes them."
    )]
    async fn get_agent_rules(&self) -> ToolResult {
        self.ws().agent_rules_view().map_err(err).and_then(ok)
    }
    #[tool(
        description = "Preview a new note using its folder default, an explicit template or Blank. Returns rendered Markdown, source hash, default provenance and title/date/time context; writes nothing. Use the same timestamp and expected_template_hash when creating a scaffold."
    )]
    async fn render_template(&self, Parameters(a): Parameters<NoteArgs>) -> ToolResult {
        self.fresh();
        self.ws()
            .render_template(&a.into())
            .map_err(err)
            .and_then(ok)
    }
    #[tool(
        description = "Create a new Markdown note scaffold using its folder default, explicit template or Blank. Never overwrites. Normal history, folder permissions and review apply. To save an AI report whose template sections you have filled, use create_file with the completed content instead."
    )]
    async fn create_note(&self, Parameters(a): Parameters<NoteArgs>) -> ToolResult {
        self.fresh();
        self.ws().create_note(&a.into()).map_err(err).and_then(|n| {
            let mut v = serde_json::to_value(&n).map_err(|e| e.to_string())?;
            if n.written.review.is_some() {
                v["note"] = REVIEW_NOTE.into();
            }
            ok(v)
        })
    }

    #[tool(
        description = "Replace the whole content of a file (creates it if missing). Prefer patch_file for small changes."
    )]
    async fn edit_file(&self, Parameters(a): Parameters<EditArgs>) -> ToolResult {
        self.ws()
            .files
            .write(&a.path, &a.content, a.expected_hash.as_deref())
            .map_err(err)
            .and_then(written)
    }

    #[tool(
        description = "Replace one exact, unique snippet of a text file. The safest way to make a targeted edit."
    )]
    async fn patch_file(&self, Parameters(a): Parameters<PatchArgs>) -> ToolResult {
        self.ws()
            .files
            .patch(&a.path, &a.find, &a.replace, a.expected_hash.as_deref())
            .map_err(err)
            .and_then(written)
    }

    #[tool(
        description = "Append text to the end of a file (created if missing). Good for logs and journals."
    )]
    async fn append_to_file(&self, Parameters(a): Parameters<AppendArgs>) -> ToolResult {
        self.ws()
            .files
            .append(&a.path, &a.content)
            .map_err(err)
            .and_then(written)
    }

    #[tool(
        description = "Move or rename a file or folder. Links in other notes are updated to follow it: updated_links_in were changed; proposed_links_in wait for the person's review (notes outside the folders you may change), and the move then stays unfinished until they are accepted and fix_links runs."
    )]
    async fn rename(&self, Parameters(a): Parameters<RenameArgs>) -> ToolResult {
        self.fresh();
        let renamed = self
            .ws()
            .files
            .rename(&a.from, &a.to, a.update_links.unwrap_or(true))
            .map_err(err)?;
        ok(renamed_value(&renamed)?)
    }

    #[tool(
        description = "Move several files and folders into one folder in one call (created if missing). Links in other notes follow, as with rename (proposed_links_in wait for review). Nothing moves if a destination is taken."
    )]
    async fn move_files(&self, Parameters(a): Parameters<MoveArgs>) -> ToolResult {
        self.fresh();
        let moved = self
            .ws()
            .files
            .move_into(&a.paths, &a.folder)
            .map_err(err)?;
        ok(moved
            .iter()
            .map(renamed_value)
            .collect::<Result<Vec<_>, _>>()?)
    }

    #[tool(
        description = "Add a binary file (image, PDF…) from base64 data. Never overwrites: a taken name gets \" 1\", \" 2\"… Returns the path used. Embed images in notes with ![[name.png]]."
    )]
    async fn import_file(&self, Parameters(a): Parameters<ImportArgs>) -> ToolResult {
        let bytes = decode_import(&a.data).map_err(err)?;
        self.ws()
            .files
            .import(&a.path, &bytes)
            .map_err(err)
            .and_then(written)
    }

    #[tool(
        description = "Duplicate a file (any kind, including binary). Never overwrites: fails if `to` exists."
    )]
    async fn copy_file(&self, Parameters(a): Parameters<CopyArgs>) -> ToolResult {
        self.ws()
            .files
            .copy(&a.from, &a.to)
            .map_err(err)
            .and_then(written)
    }

    #[tool(description = "Move a file or folder to the macOS Trash (recoverable).")]
    async fn delete_file(&self, Parameters(a): Parameters<PathArg>) -> ToolResult {
        match self.ws().files.delete(&a.path).map_err(err)? {
            Some(id) => {
                ok(serde_json::json!({ "path": a.path, "review": id, "note": REVIEW_NOTE }))
            }
            None => ok(serde_json::json!({ "deleted": a.path })),
        }
    }

    #[tool(description = "Create a folder (and any missing parents).")]
    async fn create_folder(&self, Parameters(a): Parameters<PathArg>) -> ToolResult {
        self.ws()
            .files
            .mkdir(&a.path)
            .map_err(err)
            .and_then(|_| ok(serde_json::json!({ "created": a.path })))
    }

    #[tool(description = "Notes and canvases that link to or embed a file, with the linking line.")]
    async fn get_backlinks(&self, Parameters(a): Parameters<PathArg>) -> ToolResult {
        self.fresh();
        self.ws().links.backlinks(&a.path).map_err(err).and_then(ok)
    }

    #[tool(description = "All tags used in the vault with how many files carry each.")]
    async fn list_tags(&self) -> ToolResult {
        self.fresh();
        self.ws().tags().map_err(err).and_then(ok)
    }

    #[tool(
        description = "The human's bookmarked files, folders, searches (`search:…`) and structured queries (`query:…`), in their order. `exists` is false for a file bookmark whose file is gone."
    )]
    async fn list_bookmarks(&self) -> ToolResult {
        ok(self.ws().files.bookmarks())
    }

    #[tool(
        description = "Bookmark a file or folder, a full-text search as `search:<words>`, or a structured query as `query:<query>` so the human finds it in Bookmarks. Returns the new list. Applied directly, never reviewed; refused (code denied) when you are restricted to certain folders without `bookmarks:`."
    )]
    async fn add_bookmark(&self, Parameters(a): Parameters<PathArg>) -> ToolResult {
        self.ws()
            .files
            .add_bookmark(&a.path)
            .map_err(err)
            .and_then(ok)
    }

    #[tool(
        description = "Versions of a file that Mosaic kept (newest first): who changed it (app, cli, agent, external), when and how. Use restore_version to go back to one."
    )]
    async fn file_history(&self, Parameters(a): Parameters<HistoryArgs>) -> ToolResult {
        self.ws()
            .files
            .history(&a.path, a.limit.unwrap_or(20))
            .map_err(err)
            .and_then(ok)
    }

    #[tool(
        description = "Put a file back to one of its versions from file_history (also brings back a deleted file). Use it to undo your own mistake."
    )]
    async fn restore_version(&self, Parameters(a): Parameters<RestoreArgs>) -> ToolResult {
        self.ws()
            .files
            .restore(&a.path, a.id, a.expected_hash.as_deref())
            .map_err(err)
            .and_then(written)
    }

    #[tool(
        description = "Draw a canvas (.canvas, including diagrams) or an SVG file as a PNG image, to check what you wrote: layout, overlaps, labels, arrows. Fix the canvas and render again until it looks right."
    )]
    async fn render(
        &self,
        Parameters(a): Parameters<RenderArgs>,
    ) -> Result<CallToolResult, ErrorData> {
        let ws = self.ws();
        let png = crate::render_file(&ws, &a.path, a.dark.unwrap_or(false))
            .and_then(|svg| crate::png::svg_to_png(&svg, 1.5));
        Ok(match png {
            Ok(bytes) => CallToolResult::success(vec![ContentBlock::image(
                base64::engine::general_purpose::STANDARD.encode(bytes),
                "image/png",
            )]),
            // Same error shape as the other tools: {"code", "message"} for core errors.
            Err(e) => {
                CallToolResult::error(vec![ContentBlock::text(match e.downcast::<Error>() {
                    Ok(core) => err(core),
                    Err(other) => {
                        // `{:#}` keeps the cause ("…: a non-XML character found at 1:20").
                        serde_json::json!({ "code": "invalid", "message": format!("{other:#}") })
                            .to_string()
                    }
                })])
            }
        })
    }

    #[tool(
        description = "Remove a bookmark (the file itself is untouched). Returns the new list. Applied directly, never reviewed; refused (code denied) when you are restricted to certain folders without `bookmarks:`."
    )]
    async fn remove_bookmark(&self, Parameters(a): Parameters<PathArg>) -> ToolResult {
        self.ws()
            .files
            .remove_bookmark(&a.path)
            .map_err(err)
            .and_then(ok)
    }

    #[tool(
        description = "Whether the search index behind search, query, backlinks and tags is current: status (healthy, rebuilding or degraded), watching (this server has no file watcher, so always false here), diagnostic (what failed, if anything) and app_watching (the Mosaic app's watcher is keeping the index current). If search results look wrong or status is degraded, call rebuild_index."
    )]
    async fn get_index_health(&self) -> ToolResult {
        self.fresh();
        let ws = self.ws();
        let mut v = serde_json::to_value(ws.index_health()).map_err(|e| e.to_string())?;
        v["app_watching"] = ws.index().watched_within(APP_HEARTBEAT_AGE).into();
        ok(v)
    }

    #[tool(
        description = "Rebuild the search index from the vault's files, re-reading every file (a full rescan; it can take a while in a large vault). Changes no notes and no app data: the index is a cache derived from the files, so it is allowed whatever folders you may change. Returns indexed, removed and unchanged counts, and too_large: text files over 32 MB, which are listed but not read."
    )]
    async fn rebuild_index(&self) -> ToolResult {
        let ws = self.ws();
        let stats = ws.rebuild_index(|_, _| {}).map_err(err)?;
        *self.last_sync.lock().unwrap_or_else(|p| p.into_inner()) =
            Some((ws.vault.root().to_path_buf(), Instant::now()));
        ok(stats)
    }

    #[tool(
        description = "Tick or untick one Markdown checkbox task (`- [ ] …` in a note, not an app-only planner task). Pass path, task.line and task.text from a `query task:…` row; refused with conflict when that line no longer holds the task. Normal history, folder permissions and review apply."
    )]
    async fn set_task(&self, Parameters(a): Parameters<SetTaskArgs>) -> ToolResult {
        self.ws()
            .files
            .set_task(&a.path, a.line, &a.text, a.done)
            .map_err(err)
            .and_then(written)
    }

    #[tool(
        description = "Move one Markdown checkbox task between workflow states: new, blocked, in-progress, in-qa, done (`query` rows show it as task.workflow). The state is kept on the task's line as `<!-- mosaic:state=… -->`, which Mosaic shows as a board; done ticks the checkbox, any other state unticks it. Pass path, task.line, task.text and task.workflow (as expected_state) from a `query task:…` row; refused with conflict when the task or its state changed since. Normal history, folder permissions and review apply."
    )]
    async fn set_task_workflow(
        &self,
        Parameters(a): Parameters<SetTaskWorkflowArgs>,
    ) -> ToolResult {
        self.ws()
            .files
            .set_task_workflow(
                &a.path,
                a.line,
                &mosaic_core::task_board::label(&a.text),
                a.expected_state.as_str(),
                a.state.as_str(),
            )
            .map_err(err)
            .and_then(written)
    }

    #[tool(
        description = "Every alias declared in notes' frontmatter (`aliases:`), with the note it names. A [[wiki link]] to an alias opens that note."
    )]
    async fn list_aliases(&self) -> ToolResult {
        self.fresh();
        let aliases = self.ws().aliases().map_err(err)?;
        ok(aliases
            .into_iter()
            .map(|(alias, path)| serde_json::json!({ "alias": alias, "path": path }))
            .collect::<Vec<_>>())
    }

    #[tool(
        description = "Notes that mention a note's title or one of its aliases in plain text without linking to it: source, line, context (the line) and text (the words). Turn one into a link with link_mention."
    )]
    async fn list_unlinked_mentions(&self, Parameters(a): Parameters<MentionsArgs>) -> ToolResult {
        self.fresh();
        self.ws()
            .links
            .unlinked_mentions(&a.path, a.limit.unwrap_or(30))
            .map_err(err)
            .and_then(ok)
    }

    #[tool(
        description = "Turn one unlinked mention from list_unlinked_mentions into a link: the words on that line of source become [[Target]] (or [[Target|words]]). Pass source, line and text from the mention. Normal history, folder permissions and review apply."
    )]
    async fn link_mention(&self, Parameters(a): Parameters<LinkMentionArgs>) -> ToolResult {
        self.fresh();
        self.ws()
            .links
            .link_mention(&a.source, a.line, &a.text, &a.target)
            .map_err(err)
            .and_then(written)
    }

    #[tool(
        description = "Moves and renames whose links in other notes weren't all rewritten (some notes couldn't be changed, or Mosaic stopped half-way): id, from, to and started (ms since the epoch). Finish one with fix_links."
    )]
    async fn list_unfinished_renames(&self) -> ToolResult {
        self.ws()
            .files
            .unfinished_renames()
            .map_err(err)
            .and_then(ok)
    }

    #[tool(
        description = "Finish an interrupted move from list_unfinished_renames: rewrite the links that still point at the old names. Each note goes through the normal write path, so folder permissions and review apply: updated_links_in were changed, proposed_links_in wait for the person's review, failed_links_in couldn't be changed (and why). The move stays unfinished until every note is updated; run it again after the person accepts the proposals."
    )]
    async fn fix_links(&self, Parameters(a): Parameters<MoveIdArg>) -> ToolResult {
        self.fresh();
        let renamed = self.ws().files.fix_links(a.id).map_err(err)?;
        ok(renamed_value(&renamed)?)
    }

    #[tool(
        description = "Read one kept version of a file (an id from file_history or list_ai_activity), without restoring it. Returns id and content."
    )]
    async fn read_version(&self, Parameters(a): Parameters<VersionIdArg>) -> ToolResult {
        let content = self.ws().files.version_content(a.id).map_err(err)?;
        ok(serde_json::json!({ "id": a.id, "content": content }))
    }

    #[tool(
        description = "Changes made by AI agents and the command line, newest first, as the person sees them under AI activity: id, path, time, source (agent or cli), actor (the agent's name), action (created, edited, deleted, renamed, restored) and from_path for renames. Undo one with undo_change."
    )]
    async fn list_ai_activity(&self, Parameters(a): Parameters<ActivityArgs>) -> ToolResult {
        self.ws()
            .files
            .activity(a.limit.unwrap_or(50))
            .map_err(err)
            .and_then(ok)
    }

    #[tool(
        description = "Undo one change from list_ai_activity: an edit goes back to the version before it, a created file goes to the Trash, a deleted file comes back, a rename is reversed. Refused with conflict when the file changed again since. It is a change like any other: folder permissions and review apply, so in a reviewed folder (or outside the folders you may change) it becomes a proposal. Returns path, and review when proposed."
    )]
    async fn undo_change(&self, Parameters(a): Parameters<ChangeIdArg>) -> ToolResult {
        self.fresh();
        let undone = self.ws().files.undo_detailed(a.id).map_err(err)?;
        let mut v = serde_json::to_value(&undone).map_err(|e| e.to_string())?;
        if undone.review.is_some() {
            v["note"] = REVIEW_NOTE.into();
        }
        ok(v)
    }

    #[tool(
        description = "Tessera, Mosaic's workflow scheduler: whether everything is paused, the workflow-chain depth limit, each workflow (name, schedule, `on` events, paused, running, queued, trigger error) and the most recent runs (status, cause, chain, answer, error). `queued` counts run requests and the waiting runs a person started on a note, selected text or a Board task. The person's replies to a workflow's question are never included. A run is listed without its details when a note it was started on, triggered by, read or changed is hidden from you now, moved, deleted or replaced, or its text names a hidden folder. `scheduler_active` is false when the app isn't checking in (closed, on another vault, or it crashed); then a run shown as running may already have ended, and pauses and run requests only take effect once Mosaic is open on this vault."
    )]
    async fn get_tessera_status(&self, Parameters(a): Parameters<TesseraStatusArgs>) -> ToolResult {
        tessera_status(&self.ws(), a.limit.unwrap_or(20))
    }

    #[tool(
        description = "Pause every Tessera workflow: no scheduled, event or requested run starts until resumed (a run in progress finishes). Applied directly, never reviewed; refused (code denied) when you are restricted to certain folders without `agents:`, which scheduled workflows never get."
    )]
    async fn pause_agents(&self) -> ToolResult {
        self.set_all_paused(true)
    }

    #[tool(
        description = "Resume Tessera after pause_agents: workflows run again on their schedules and events, and queued runs start. Workflows paused one by one stay paused. Applied directly, never reviewed; refused (code denied) when you are restricted to certain folders without `agents:`, which scheduled workflows never get."
    )]
    async fn resume_agents(&self) -> ToolResult {
        self.set_all_paused(false)
    }

    #[tool(
        description = "Pause one Tessera workflow: none of its runs start until resumed (a run in progress finishes). Applied directly, never reviewed; refused (code denied) when you are restricted to certain folders without `agents:`, which scheduled workflows never get."
    )]
    async fn pause_agent(&self, Parameters(a): Parameters<WorkflowArg>) -> ToolResult {
        self.set_agent_paused(&a.name, true)
    }

    #[tool(
        description = "Resume one Tessera workflow paused with pause_agent or in the app. It still waits while everything is paused. Applied directly, never reviewed; refused (code denied) when you are restricted to certain folders without `agents:`, which scheduled workflows never get."
    )]
    async fn resume_agent(&self, Parameters(a): Parameters<WorkflowArg>) -> ToolResult {
        self.set_agent_paused(&a.name, false)
    }

    #[tool(
        description = "Ask Mosaic to run a Tessera workflow now. The run is queued: the app starts it within a few seconds while it is open on this vault (it waits while the workflow or everything is paused; a request not picked up within 10 minutes is skipped). Returns the request and its workflow chain: it counts as a chained run, one step deeper when you are yourself a workflow run, and is refused past the chain-depth limit the person set. Applied directly, never reviewed; refused (code denied) when you are restricted to certain folders without `agents:`, which scheduled workflows never get."
    )]
    async fn run_agent(&self, Parameters(a): Parameters<WorkflowArg>) -> ToolResult {
        use mosaic_core::tessera;
        let ws = self.ws();
        let state = tessera_state(&ws)?;
        // Only from the environment the app set: an agent can't pick its own chain.
        let parent_run = tessera::parent_run_from_env().map_err(err)?;
        let request =
            tessera::request_run(&ws, &state, &a.name, parent_run, now_ms()).map_err(err)?;
        let active = state
            .tessera()
            .map(|cfg| tessera::scheduler_active(&cfg, now_ms() / 1_000))
            .unwrap_or(false);
        let mut v = serde_json::json!({
            "request": request.id,
            "agent": request.agent,
            "chain": request.chain,
            "scheduler_active": active,
            "note": "Queued, not started: check get_tessera_status for the run.",
        });
        if !active {
            v["note"] = SCHEDULER_INACTIVE_NOTE.into();
        }
        ok(v)
    }
}

#[tool_handler(router = self.tool_router)]
impl ServerHandler for MosaicMcp {
    /// Every tool is listed even without a vault, so clients connect and the agent learns why
    /// calls fail (`no_vault`). `vault_guide` needs no vault.
    async fn call_tool(
        &self,
        request: CallToolRequestParams,
        context: RequestContext<RoleServer>,
    ) -> Result<CallToolResponse, ErrorData> {
        // Clients that skip `initialize` (the stateless lifecycle) name themselves on each request.
        if self
            .actor
            .read()
            .unwrap_or_else(|p| p.into_inner())
            .is_none()
            && let Some(info) = context.meta.client_info()
        {
            self.remember_actor(info.name);
        }
        if request.name != "vault_guide" && self.open_vault(&context.peer).await.is_none() {
            return Ok(CallToolResult::error(vec![ContentBlock::text(self.no_vault())]).into());
        }
        // The person switched vaults in the app since the agent's last call: refuse this one call,
        // so a change meant for the old vault isn't made in the new one without the agent knowing.
        if request.name != "vault_guide"
            && let Some((from, to)) = self
                .switched
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .take()
        {
            return Ok(
                CallToolResult::error(vec![ContentBlock::text(vault_changed(&from, &to))]).into(),
            );
        }
        // Each call runs on the blocking pool (tools do synchronous file and index work) and a
        // panic becomes an error result, so the client gets an answer instead of waiting forever.
        let server = self.clone();
        let tool = request.name.to_string();
        let runtime = tokio::runtime::Handle::current();
        contained(&tool, move || {
            runtime.block_on(async {
                let tcc =
                    rmcp::handler::server::tool::ToolCallContext::new(&server, request, context);
                server.tool_router.call(tcc).await
            })
        })
        .await
    }

    /// Every note as an MCP resource (`mosaic:///Folder/Note.md`), so clients can attach notes as
    /// context without a tool call. Hidden folders (Settings › AI) are left out.
    async fn list_resources(
        &self,
        request: Option<PaginatedRequestParams>,
        context: RequestContext<RoleServer>,
    ) -> Result<ListResourcesResult, ErrorData> {
        // The cursor is how many notes earlier pages listed.
        let skip = match request.and_then(|r| r.cursor) {
            Some(cursor) => cursor.parse::<usize>().map_err(|_| {
                ErrorData::invalid_params(format!("unknown cursor {cursor:?}"), None)
            })?,
            None => 0,
        };
        if self.open_vault(&context.peer).await.is_none() {
            return Ok(ListResourcesResult::with_all_items(vec![]));
        }
        let entries = self
            .ws()
            .files
            .list("", true)
            .map_err(|e| ErrorData::internal_error(e.to_string(), None))?;
        let notes: Vec<_> = entries
            .into_iter()
            .filter(|e| !e.is_dir && e.path.to_lowercase().ends_with(".md"))
            .collect();
        let more = notes.len() > skip + MAX_RESOURCES;
        let resources = notes
            .into_iter()
            .skip(skip)
            .take(MAX_RESOURCES)
            .map(|e| {
                let title = e.name.strip_suffix(".md").unwrap_or(&e.name).to_string();
                Resource::new(resource_uri(&e.path), e.path.clone())
                    .with_title(title)
                    .with_mime_type("text/markdown")
                    .with_size(e.size)
            })
            .collect();
        let mut page = ListResourcesResult::with_all_items(resources);
        page.next_cursor = more.then(|| (skip + MAX_RESOURCES).to_string());
        Ok(page)
    }

    async fn read_resource(
        &self,
        request: ReadResourceRequestParams,
        context: RequestContext<RoleServer>,
    ) -> Result<ReadResourceResponse, ErrorData> {
        if self.open_vault(&context.peer).await.is_none() {
            return Err(ErrorData::resource_not_found(self.no_vault(), None));
        }
        let path = resource_path(&request.uri).ok_or_else(|| {
            ErrorData::invalid_params(format!("not a Mosaic note URI: {}", request.uri), None)
        })?;
        let file = self
            .ws()
            .files
            .read(&path)
            .map_err(|e| ErrorData::resource_not_found(e.to_string(), None))?;
        let text = file
            .content
            .ok_or_else(|| ErrorData::invalid_params(format!("{path} isn't a text file"), None))?;
        Ok(ReadResourceResult::new(vec![
            ResourceContents::text(text, request.uri).with_mime_type("text/markdown"),
        ])
        .into())
    }

    /// Every agent in `Agents/` as a prompt: in Claude Code, `/mosaic:<name>` starts it.
    async fn list_prompts(
        &self,
        _request: Option<PaginatedRequestParams>,
        context: RequestContext<RoleServer>,
    ) -> Result<ListPromptsResult, ErrorData> {
        if self.open_vault(&context.peer).await.is_none() {
            return Ok(ListPromptsResult::with_all_items(vec![]));
        }
        let agents = self
            .ws()
            .agents()
            .map_err(|e| ErrorData::internal_error(e.to_string(), None))?;
        let prompts = agents
            .into_iter()
            .map(|a| {
                let mut arg = PromptArgument::new("request");
                arg.description = Some("Anything to add for this run (optional)".into());
                arg.required = Some(false);
                let mut p = Prompt::new(a.name, Some(a.description), Some(vec![arg]));
                p.title = Some(a.title);
                p
            })
            .collect();
        Ok(ListPromptsResult::with_all_items(prompts))
    }

    async fn get_prompt(
        &self,
        request: GetPromptRequestParams,
        context: RequestContext<RoleServer>,
    ) -> Result<GetPromptResponse, ErrorData> {
        if self.open_vault(&context.peer).await.is_none() {
            return Err(ErrorData::invalid_params(self.no_vault(), None));
        }
        let agent = self
            .ws()
            .agent(&request.name)
            .map_err(|e| ErrorData::invalid_params(e.to_string(), None))?;
        let extra = request
            .arguments
            .as_ref()
            .and_then(|a| a.get("request"))
            .and_then(|v| v.as_str())
            .map(str::to_string);
        let text = mosaic_core::agents::agent_prompt(&agent, extra.as_deref());
        Ok(
            GetPromptResult::new(vec![PromptMessage::new_text(Role::User, text)])
                .with_description(agent.description)
                .into(),
        )
    }

    /// Remembers the client's name (e.g. "claude-code") for the file history and activity log.
    async fn initialize(
        &self,
        request: InitializeRequestParams,
        context: RequestContext<RoleServer>,
    ) -> Result<InitializeResult, ErrorData> {
        self.remember_actor(request.client_info.name.clone());
        context.peer.set_peer_info(request.clone());
        self.negotiate_initialize(&request)
    }

    fn get_info(&self) -> ServerConfig {
        let root = self
            .workspace()
            .map(|ws| ws.vault.root().display().to_string());
        let which = match (self.mode, root) {
            (VaultMode::FollowApp, Some(root)) => format!(
                "the vault open in the Mosaic app (now {root}; it follows when the human switches vaults, and the first call after a switch fails once with code vault_changed so you can check it was meant for the new vault)"
            ),
            (VaultMode::FollowApp, None) => "the vault open in the Mosaic app (none is open yet: until the human opens one, tools explain what to do)".to_string(),
            (VaultMode::Pinned, Some(root)) => format!("the Mosaic vault at {root}"),
            (VaultMode::Pinned, None) => format!(
                "the Mosaic vault at {} (it can't be opened now: tools explain what to do)",
                self.pinned.as_deref().unwrap_or(std::path::Path::new("?")).display()
            ),
        };
        ServerConfig::new(ServerCapabilities::builder()
                .enable_tools()
                .enable_resources()
                .enable_resources_list_changed()
                .enable_prompts()
                .enable_prompts_list_changed()
                .build())
            .with_server_info(Implementation::new("mosaic", env!("CARGO_PKG_VERSION")))
            .with_instructions(format!(
                "{}Tools for {which}: an Obsidian-compatible folder of Markdown notes, canvases, charts and diagrams that a human reads in the Mosaic app. Call vault_guide once for the conventions. Use vault-relative paths; read (or outline) before editing, prefer patch_file, and pass expected_hash to avoid overwriting the human's edits.",
                self.mismatch_note().unwrap_or_default()
            ))
    }
}

/// Runs one tool call on the blocking pool; a panic in it is answered with `internal_failure`.
async fn contained(
    tool: &str,
    work: impl FnOnce() -> Result<CallToolResponse, ErrorData> + Send + 'static,
) -> Result<CallToolResponse, ErrorData> {
    match tokio::task::spawn_blocking(work).await {
        Ok(result) => result,
        Err(_) => Ok(internal_failure(tool).into()),
    }
}

/// The answer to a tool call that panicked: `{"code":"internal"}`. The panic hook has already
/// written the panic and where it happened to the diagnostics log.
fn internal_failure(tool: &str) -> CallToolResult {
    CallToolResult::error(vec![ContentBlock::text(
        serde_json::json!({
            "code": "internal",
            "message": format!("{tool} failed unexpectedly; details are in ~/Library/Logs/Mosaic/mosaic.log"),
        })
        .to_string(),
    )])
}

/// rmcp reports dropped or unreadable messages and transport errors only through `tracing`. This
/// prints warnings and errors to stderr, which MCP clients keep in their server logs (stdout
/// carries the protocol).
pub fn log_warnings_to_stderr() {
    let _ = tracing::subscriber::set_global_default(StderrWarnings);
}

struct StderrWarnings;

struct Message(String);

impl tracing::field::Visit for Message {
    fn record_debug(&mut self, field: &tracing::field::Field, value: &dyn std::fmt::Debug) {
        use std::fmt::Write;
        let sep = if self.0.is_empty() { "" } else { " " };
        if field.name() == "message" {
            let _ = write!(self.0, "{sep}{value:?}");
        } else {
            let _ = write!(self.0, "{sep}{}={value:?}", field.name());
        }
    }
}

impl StderrWarnings {
    fn line(event: &tracing::Event<'_>) -> String {
        let mut message = Message(String::new());
        event.record(&mut message);
        let meta = event.metadata();
        format!(
            "mosaic mcp: {} {}: {}",
            meta.level(),
            meta.target(),
            message.0
        )
    }
}

impl tracing::Subscriber for StderrWarnings {
    fn enabled(&self, metadata: &tracing::Metadata<'_>) -> bool {
        *metadata.level() <= tracing::Level::WARN
    }
    fn max_level_hint(&self) -> Option<tracing::level_filters::LevelFilter> {
        Some(tracing::level_filters::LevelFilter::WARN)
    }
    fn new_span(&self, _: &tracing::span::Attributes<'_>) -> tracing::span::Id {
        tracing::span::Id::from_u64(1)
    }
    fn record(&self, _: &tracing::span::Id, _: &tracing::span::Record<'_>) {}
    fn record_follows_from(&self, _: &tracing::span::Id, _: &tracing::span::Id) {}
    fn event(&self, event: &tracing::Event<'_>) {
        eprintln!("{}", Self::line(event));
    }
    fn enter(&self, _: &tracing::span::Id) {}
    fn exit(&self, _: &tracing::span::Id) {}
}

/// Serves even when no vault can be opened (`ws` is `None`): a client that can't complete the
/// handshake only reports "failed to connect", while tools can tell the agent what's wrong.
pub async fn serve(
    ws: Option<Workspace>,
    mode: VaultMode,
    pinned: Option<PathBuf>,
    may_change: Option<Vec<String>>,
) -> anyhow::Result<()> {
    let service = MosaicMcp::new(ws, mode, pinned, may_change)
        .serve(
            rmcp::transport::async_rw::AsyncRwTransport::new_server(
                tokio::io::stdin(),
                tokio::io::stdout(),
            )
            .with_max_line_length(MAX_MESSAGE_BYTES),
        )
        .await?;
    service.waiting().await?;
    Ok(())
}
