//! Planner and calendar tools: Board epics, tasks and to-dos, work sessions, calendar events and
//! iCalendar import/export. Thin wrappers over `mosaic_core::planner`, in a second tool router
//! merged into the server's (like `subscriptions.rs`).

use super::*;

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
struct PlannerColumnLimitArgs {
    status: PlannerTaskStatusArg,
    /// 1 to 999, or null.
    limit: Option<u32>,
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
    /// Make a top-level task repeat: FREQ=DAILY, WEEKLY, MONTHLY or YEARLY, with optional
    /// INTERVAL, BYDAY (weekly, e.g. FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR) or one BYMONTHDAY
    /// (monthly). COUNT and UNTIL are refused. Completing the task creates the next one.
    #[serde(default)]
    recurrence_rule: Option<String>,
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
    /// New repeat rule for a top-level task (same form as in create_planner_task). Use
    /// clear_recurrence to stop it repeating.
    #[serde(default)]
    recurrence_rule: Option<String>,
    #[serde(default)]
    clear_recurrence: bool,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct PlannerTaskDependencyArgs {
    /// UUID of the task that waits.
    task_id: String,
    /// UUID of the task it waits on.
    blocked_by: String,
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

#[derive(Clone, Copy, Default, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
enum OccurrenceScopeArg {
    #[default]
    Occurrence,
    Following,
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
    /// `following`: this occurrence and every later one (default `occurrence`).
    #[serde(default)]
    scope: OccurrenceScopeArg,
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
    /// `following`: this occurrence and every later one (default `occurrence`).
    #[serde(default)]
    scope: OccurrenceScopeArg,
    /// Scope `following` only: the rule from this occurrence on. Left out, the series' own
    /// continues (COUNT: what is left of it); "" makes this the last event.
    #[serde(default)]
    recurrence_rule: Option<String>,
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

impl MosaicMcp {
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
}

#[tool_router(router = planner_router, vis = "pub(super)")]
impl MosaicMcp {
    #[tool(
        description = "List planner epics with their IDs, colors, positions, revisions and lifecycle state. Use an epic ID when assigning a planner task. These are app-owned planner items, separate from Markdown checkboxes.",
        annotations(
            title = "List planner epics",
            read_only_hint = true,
            destructive_hint = false,
            idempotent_hint = true,
            open_world_hint = false
        )
    )]
    async fn list_planner_epics(&self, Parameters(a): Parameters<PlannerListArgs>) -> ToolResult {
        self.ws()
            .planner
            .epics(a.include_archived, a.include_trashed)
            .map_err(err)
            .and_then(ok)
    }

    #[tool(
        description = "List app-owned planner tasks, including IDs, hierarchy, epic, status, due date, estimate, reminder (remind_at, UTC), the tasks each one waits on (blocked_by), its repeat rule (recurrence_rule, with repeated_as once its next task exists), board position and revision. Separate from Markdown checkbox tasks. Include archived or trashed tasks only when requested.",
        annotations(
            title = "List planner tasks",
            read_only_hint = true,
            destructive_hint = false,
            idempotent_hint = true,
            open_world_hint = false
        )
    )]
    async fn list_planner_tasks(&self, Parameters(a): Parameters<PlannerListArgs>) -> ToolResult {
        self.ws()
            .planner
            .tasks(a.include_archived, a.include_trashed)
            .map_err(err)
            .and_then(ok)
    }

    #[tool(
        description = "Read one app-owned planner task by UUID. Returns its latest revision, which must be passed to every change so concurrent edits are refused instead of overwritten.",
        annotations(
            title = "Get planner task",
            read_only_hint = true,
            destructive_hint = false,
            idempotent_hint = true,
            open_world_hint = false
        )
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
        description = "Read the complete activity history of one app-owned planner task, oldest first. Each entry says when (occurred_at, UTC), who (source: app, cli, agent or external, plus actor: the agent name; both absent on old entries), what (action and a self-contained summary), exactly which fields changed (changes: field, from, to — status transitions appear as the status field), why when it was a consequence of another change (reason), and a one-line `text` rendering. The full before/after snapshots are included too.",
        annotations(
            title = "Planner task history",
            read_only_hint = true,
            destructive_hint = false,
            idempotent_hint = true,
            open_world_hint = false
        )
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
        description = "Create an app-owned planner task or subtask. Use list_planner_epics for epic IDs and list_planner_tasks for parent IDs. A top-level task can repeat (recurrence_rule). Returns the created task and revision. Applied directly, never reviewed; refused (code denied) when you are restricted to certain folders without `planner:`.",
        annotations(
            title = "Create planner task",
            read_only_hint = false,
            destructive_hint = false,
            idempotent_hint = false,
            open_world_hint = false
        )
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
                recurrence_rule: a.recurrence_rule,
            })
            .map_err(err)
            .and_then(ok)
    }

    #[tool(
        description = "Edit an app-owned planner task's title, description, due date, estimate or repeat rule. Pass the latest expected_revision from get/list; a stale revision returns conflict. This does not move, complete or archive the task. Refused (code invalid) while the task, or a task it sits under, is archived or in Trash: restore that task first. Applied directly, never reviewed; refused (code denied) when you are restricted to certain folders without `planner:`.",
        annotations(
            title = "Update planner task",
            read_only_hint = false,
            destructive_hint = true,
            idempotent_hint = false,
            open_world_hint = false
        )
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
                    recurrence_rule: a.recurrence_rule,
                    clear_recurrence: a.clear_recurrence,
                },
            )
            .map_err(err)
            .and_then(ok)
    }

    #[tool(
        description = "Move or reorder an app-owned planner task by supplying its complete destination epic, parent and non-Done status. Omit position to append in the destination. Use complete_planner_task or reopen_planner_task when crossing Done. Applied directly, never reviewed; refused (code denied) when you are restricted to certain folders without `planner:`.",
        annotations(
            title = "Move planner task",
            read_only_hint = false,
            destructive_hint = false,
            idempotent_hint = false,
            open_world_hint = false
        )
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
        description = "Complete an app-owned planner task. By default this refuses incomplete subtasks and cancels future work sessions. Set the confirmation/policy fields deliberately when another outcome is intended. Tasks in Blocked that wait only on done, archived or trashed tasks move to New. A repeating task creates its next task (with copies of its sub-tasks) once; list_planner_tasks shows it. Applied directly, never reviewed; refused (code denied) when you are restricted to certain folders without `planner:`.",
        annotations(
            title = "Complete planner task",
            read_only_hint = false,
            destructive_hint = true,
            idempotent_hint = false,
            open_world_hint = false
        )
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
        description = "Make one app-owned planner task wait on another (task_id waits on blocked_by). Refused for a task waiting on itself, on its own parent or sub-task, on or from a task in Trash, and when it would make a loop. Adding an existing pair changes nothing; task revisions don't change. Returns the waiting task with its blocked_by list. When every blocker is done, archived or trashed, a task in Blocked moves to New. Applied directly, never reviewed; refused (code denied) when you are restricted to certain folders without `planner:`.",
        annotations(
            title = "Add planner task dependency",
            read_only_hint = false,
            destructive_hint = false,
            idempotent_hint = false,
            open_world_hint = false
        )
    )]
    async fn add_planner_task_dependency(
        &self,
        Parameters(a): Parameters<PlannerTaskDependencyArgs>,
    ) -> ToolResult {
        self.ws()
            .planner
            .add_task_dependency(&a.task_id, &a.blocked_by)
            .map_err(err)
            .and_then(ok)
    }

    #[tool(
        description = "Stop one app-owned planner task waiting on another. The task keeps its status. Removing a pair that isn't there changes nothing. Applied directly, never reviewed; refused (code denied) when you are restricted to certain folders without `planner:`.",
        annotations(
            title = "Remove planner task dependency",
            read_only_hint = false,
            destructive_hint = true,
            idempotent_hint = false,
            open_world_hint = false
        )
    )]
    async fn remove_planner_task_dependency(
        &self,
        Parameters(a): Parameters<PlannerTaskDependencyArgs>,
    ) -> ToolResult {
        self.ws()
            .planner
            .remove_task_dependency(&a.task_id, &a.blocked_by)
            .map_err(err)
            .and_then(ok)
    }

    #[tool(
        description = "Reopen a completed app-owned planner task as New. Pass its latest expected_revision. Move it afterward if another active status is wanted. Applied directly, never reviewed; refused (code denied) when you are restricted to certain folders without `planner:`.",
        annotations(
            title = "Reopen planner task",
            read_only_hint = false,
            destructive_hint = false,
            idempotent_hint = false,
            open_world_hint = false
        )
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
        description = "Archive an app-owned planner task while keeping it recoverable. Pass its latest expected_revision. Applied directly, never reviewed; refused (code denied) when you are restricted to certain folders without `planner:`.",
        annotations(
            title = "Archive planner task",
            read_only_hint = false,
            destructive_hint = false,
            idempotent_hint = false,
            open_world_hint = false
        )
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
        description = "Restore an archived or trashed app-owned planner task. Pass its latest expected_revision. Applied directly, never reviewed; refused (code denied) when you are restricted to certain folders without `planner:`.",
        annotations(
            title = "Restore planner task",
            read_only_hint = false,
            destructive_hint = false,
            idempotent_hint = false,
            open_world_hint = false
        )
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
        description = "Move an archived app-owned planner task to Trash, where it remains recoverable. Archive it first and pass its latest expected_revision. Applied directly, never reviewed; refused (code denied) when you are restricted to certain folders without `planner:`.",
        annotations(
            title = "Trash planner task",
            read_only_hint = false,
            destructive_hint = true,
            idempotent_hint = false,
            open_world_hint = false
        )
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
        description = "Set when Mosaic reminds the person about an app-owned planner task: a native notification and a Notifications entry once remind_at has passed, unless the task is done, archived or trashed by then. Replaces any earlier reminder (a new time notifies again). remind_at is an RFC 3339 instant with its offset; it is stored and returned in UTC (the task's remind_at). Pass the latest expected_revision. Applied directly, never reviewed; refused (code denied) when you are restricted to certain folders without `planner:`.",
        annotations(
            title = "Set planner task reminder",
            read_only_hint = false,
            destructive_hint = false,
            idempotent_hint = false,
            open_world_hint = false
        )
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
        description = "Remove the reminder from an app-owned planner task (its remind_at becomes null). Pass the latest expected_revision. Applied directly, never reviewed; refused (code denied) when you are restricted to certain folders without `planner:`.",
        annotations(
            title = "Clear planner task reminder",
            read_only_hint = false,
            destructive_hint = true,
            idempotent_hint = false,
            open_world_hint = false
        )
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
        description = "List the person's to-do list in its order: a short list of what to do next, kept in the Mosaic app (Plan › To-do list), separate from Board tasks and Markdown checkboxes. Each to-do has id, revision, text, done, completed_at, remind_at (UTC, or null) and position; a to-do that stands for a Board task also has `task` (id, title, status, epic_id, due_date, archived, trashed) and shows the task's title as its text. Ticked-off to-dos are left out unless include_done.",
        annotations(
            title = "List planner todos",
            read_only_hint = true,
            destructive_hint = false,
            idempotent_hint = true,
            open_world_hint = false
        )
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
        description = "Add a to-do at the end of the person's to-do list: either its own text (title) or a Board task (task_id from list_planner_tasks; not archived or trashed, and not already on the list). With remind_at (an RFC 3339 instant with the person's offset), Mosaic reminds the person then: a notification and a Notifications entry, unless the to-do is ticked off by then. Returns the to-do with its id and revision. Applied directly, never reviewed; refused (code denied) when you are restricted to certain folders without `planner:`.",
        annotations(
            title = "Add planner todo",
            read_only_hint = false,
            destructive_hint = false,
            idempotent_hint = false,
            open_world_hint = false
        )
    )]
    async fn add_planner_todo(&self, Parameters(a): Parameters<AddPlannerTodoArgs>) -> ToolResult {
        let todo = self
            .ws()
            .planner
            .create_todo_with_reminder(
                CreateTodo {
                    title: a.title.unwrap_or_default(),
                    task_id: a.task_id,
                    section_id: None,
                },
                a.remind_at.as_deref(),
            )
            .map_err(err)?;
        self.one_todo(todo)
    }

    #[tool(
        description = "Change the text of a to-do that has its own text. A Board task's to-do shows the task's title: rename the task with update_planner_task instead. Pass the latest expected_revision. Applied directly, never reviewed; refused (code denied) when you are restricted to certain folders without `planner:`.",
        annotations(
            title = "Update planner todo",
            read_only_hint = false,
            destructive_hint = true,
            idempotent_hint = false,
            open_world_hint = false
        )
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
        description = "Tick off a to-do. For a Board task's to-do this only ticks the to-do: the task keeps its status (complete it with complete_planner_task). A ticked-off to-do no longer reminds the person. Pass the latest expected_revision. Applied directly, never reviewed; refused (code denied) when you are restricted to certain folders without `planner:`.",
        annotations(
            title = "Complete planner todo",
            read_only_hint = false,
            destructive_hint = false,
            idempotent_hint = false,
            open_world_hint = false
        )
    )]
    async fn complete_planner_todo(
        &self,
        Parameters(a): Parameters<PlannerTodoRevisionArgs>,
    ) -> ToolResult {
        self.tick_todo(a, true)
    }

    #[tool(
        description = "Untick a ticked-off to-do, so it is to do again. Pass the latest expected_revision. Applied directly, never reviewed; refused (code denied) when you are restricted to certain folders without `planner:`.",
        annotations(
            title = "Reopen planner todo",
            read_only_hint = false,
            destructive_hint = false,
            idempotent_hint = false,
            open_world_hint = false
        )
    )]
    async fn reopen_planner_todo(
        &self,
        Parameters(a): Parameters<PlannerTodoRevisionArgs>,
    ) -> ToolResult {
        self.tick_todo(a, false)
    }

    #[tool(
        description = "Remove a to-do from the to-do list for good. A Board task's to-do only leaves the list; the task stays on the Board. Pass the latest expected_revision. Applied directly, never reviewed; refused (code denied) when you are restricted to certain folders without `planner:`.",
        annotations(
            title = "Remove planner todo",
            read_only_hint = false,
            destructive_hint = true,
            idempotent_hint = false,
            open_world_hint = false
        )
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
        description = "Move a to-do in the list: just before before_id, or to the end when before_id is left out. Returns the whole list in its new order, done to-dos included; other to-dos' revisions may change. Pass the latest expected_revision. Applied directly, never reviewed; refused (code denied) when you are restricted to certain folders without `planner:`.",
        annotations(
            title = "Move planner todo",
            read_only_hint = false,
            destructive_hint = false,
            idempotent_hint = false,
            open_world_hint = false
        )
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
        description = "Set when Mosaic reminds the person about a to-do: a notification and a Notifications entry once remind_at has passed, unless the to-do is ticked off by then. Replaces any earlier reminder (a new time notifies again). remind_at is an RFC 3339 instant with the person's offset (5 pm on 10 December in Paris is 2026-12-10T17:00:00+01:00); it is stored and returned in UTC. Pass the latest expected_revision. Applied directly, never reviewed; refused (code denied) when you are restricted to certain folders without `planner:`.",
        annotations(
            title = "Set planner todo reminder",
            read_only_hint = false,
            destructive_hint = false,
            idempotent_hint = false,
            open_world_hint = false
        )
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
        description = "Remove the reminder from a to-do (its remind_at becomes null). Pass the latest expected_revision. Applied directly, never reviewed; refused (code denied) when you are restricted to certain folders without `planner:`.",
        annotations(
            title = "Clear planner todo reminder",
            read_only_hint = false,
            destructive_hint = true,
            idempotent_hint = false,
            open_world_hint = false
        )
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
        description = "The planner at a glance: its revision (it rises with every planner change, so a changed revision means something changed since your last read), schema version, how many epics, tasks, work sessions and calendar events it holds (archived and trashed included), whether it is empty, and each Board column's card count and WIP limit.",
        annotations(
            title = "Get planner summary",
            read_only_hint = true,
            destructive_hint = false,
            idempotent_hint = true,
            open_world_hint = false
        )
    )]
    async fn get_planner_summary(&self) -> ToolResult {
        let planner = &self.ws().planner;
        let mut summary =
            serde_json::to_value(planner.summary().map_err(err)?).map_err(|e| e.to_string())?;
        summary["columns"] = serde_json::json!(planner.board_columns().map_err(err)?);
        ok(summary)
    }

    #[tool(
        description = "Set or remove (null) a Board column's WIP limit. Never a block: moves into a full column still work. Returns every column. Refused (code denied) when you are restricted to certain folders without `planner:`.",
        annotations(
            title = "Set planner column limit",
            read_only_hint = false,
            destructive_hint = false,
            idempotent_hint = true,
            open_world_hint = false
        )
    )]
    async fn set_planner_column_limit(
        &self,
        Parameters(a): Parameters<PlannerColumnLimitArgs>,
    ) -> ToolResult {
        self.ws()
            .planner
            .set_column_limit(a.status.into(), a.limit)
            .map_err(err)
            .and_then(ok)
    }

    #[tool(
        description = "The planner's activity feed, newest first: what changed on the Board and in the calendar, when (occurred_at, UTC), by whom (source: app, cli, agent or external; actor: the agent name), what (action and a self-contained summary), which fields (changes: field, from, to), why when it was a consequence (reason), plus a one-line `text`. Filter by entity_kind (epic, task, event, work_session, todo) and entity_id for one item. Pages of `limit` entries; pass next_before_id as before_id for older ones (null: no more). Full before/after records only with include_snapshots. For one task's whole history oldest first, use planner_task_history.",
        annotations(
            title = "List planner activity",
            read_only_hint = true,
            destructive_hint = false,
            idempotent_hint = true,
            open_world_hint = false
        )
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
        description = "Create a planner epic: a colored group of Board tasks (and calendar events). Returns the epic with its id and revision; pass the id as epic_id to create_planner_task or move_planner_task. Applied directly, never reviewed; refused (code denied) when you are restricted to certain folders without `planner:`.",
        annotations(
            title = "Create planner epic",
            read_only_hint = false,
            destructive_hint = false,
            idempotent_hint = false,
            open_world_hint = false
        )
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
        description = "Change a planner epic's title, description, color or Board position. Pass only the fields to change and the latest expected_revision; a stale one returns conflict and changes nothing. Applied directly, never reviewed; refused (code denied) when you are restricted to certain folders without `planner:`.",
        annotations(
            title = "Update planner epic",
            read_only_hint = false,
            destructive_hint = true,
            idempotent_hint = false,
            open_world_hint = false
        )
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
        description = "Archive a planner epic: it leaves the Board but stays recoverable; its tasks are untouched, except that tasks in Blocked waiting only on done, archived or trashed tasks (its tasks now count as archived) move to New. Pass its latest expected_revision. Applied directly, never reviewed; refused (code denied) when you are restricted to certain folders without `planner:`.",
        annotations(
            title = "Archive planner epic",
            read_only_hint = false,
            destructive_hint = false,
            idempotent_hint = false,
            open_world_hint = false
        )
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
        description = "Restore an archived or trashed planner epic to the Board. Pass its latest expected_revision. Applied directly, never reviewed; refused (code denied) when you are restricted to certain folders without `planner:`.",
        annotations(
            title = "Restore planner epic",
            read_only_hint = false,
            destructive_hint = false,
            idempotent_hint = false,
            open_world_hint = false
        )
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
        description = "Move an archived planner epic to Trash, where it remains recoverable. Archive it first and pass its latest expected_revision. Applied directly, never reviewed; refused (code denied) when you are restricted to certain folders without `planner:`.",
        annotations(
            title = "Trash planner epic",
            read_only_hint = false,
            destructive_hint = true,
            idempotent_hint = false,
            open_world_hint = false
        )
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
        description = "Export the whole planner as the app's backup export, returned as the tool result: format json (epics, tasks, work sessions, events with their cancelled or replaced occurrences, to-dos and all activity, archived and trashed included) or csv (one row per epic, task, work session, event, event exception and to-do). Mosaic writes no file; save it with create_file if the person wants one in the vault. Large exports come in pages ending at a line break: `content` is this page, and next_cursor (null on the last page) fetches the next with the same format; the pages joined are one export. A cursor is refused with code conflict once the planner changed; start again without one.",
        annotations(
            title = "Export planner",
            read_only_hint = true,
            destructive_hint = false,
            idempotent_hint = true,
            open_world_hint = false
        )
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
        description = "List the planner calendar's events: one-off events and recurring series (one entry per series, with its recurrence_rule), with id, revision, title, start_value/end_value (timed: RFC 3339 in UTC; all-day: YYYY-MM-DD, end exclusive), timezone, epic and lifecycle state. To see what happens on given days, with each recurrence expanded, use get_planner_calendar. Include archived or trashed events only when requested.",
        annotations(
            title = "List planner events",
            read_only_hint = true,
            destructive_hint = false,
            idempotent_hint = true,
            open_world_hint = false
        )
    )]
    async fn list_planner_events(&self, Parameters(a): Parameters<PlannerListArgs>) -> ToolResult {
        self.ws()
            .planner
            .events(a.include_archived, a.include_trashed)
            .map_err(err)
            .and_then(ok)
    }

    #[tool(
        description = "The planner calendar for a range of days (from/to as YYYY-MM-DD, default today and the 6 days after; at most 371 days). Returns `events`: every occurrence in the range, recurring series expanded, cancelled occurrences left out and replaced ones shown as their replacement on its own dates (replacement: event_id differs from series_id); each has series_id, series_revision and occurrence_key (the key of the occurrence in its series: for a moved occurrence, its original slot's key, not the date it is shown on; pass it back unchanged), which is what update_planner_event, cancel_planner_event_occurrence and replace_planner_event_occurrence take. Also `work_sessions` (Board tasks scheduled in the range: session id and revision, task_id, task title and status), `due_markers` (Board tasks due in the range) and `workload` (scheduled minutes per day). Times are RFC 3339 in UTC; all-day values are dates with an exclusive end. Separate from Markdown checkbox tasks (tasks_by_day).",
        annotations(
            title = "Get planner calendar",
            read_only_hint = true,
            destructive_hint = false,
            idempotent_hint = true,
            open_world_hint = false
        )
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
        description = "Create a planner calendar event, one-off or recurring. Timed events take RFC 3339 times with an offset (2026-11-20T09:00:00+01:00); all-day events take YYYY-MM-DD with an exclusive end. timezone is an IANA name (Europe/Paris). recurrence_rule is an RRULE such as FREQ=WEEKLY;BYDAY=MO. Returns the event with its id and revision. Applied directly, never reviewed; refused (code denied) when you are restricted to certain folders without `planner:`.",
        annotations(
            title = "Create planner event",
            read_only_hint = false,
            destructive_hint = false,
            idempotent_hint = false,
            open_world_hint = false
        )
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
        description = "Change a planner calendar event or a whole recurring series. Pass only the fields to change; \"\" removes meeting_url, epic_id, color or recurrence_rule. Pass the latest expected_revision; a stale one returns conflict. To change one occurrence of a series, use replace_planner_event_occurrence. Applied directly, never reviewed; refused (code denied) when you are restricted to certain folders without `planner:`.",
        annotations(
            title = "Update planner event",
            read_only_hint = false,
            destructive_hint = true,
            idempotent_hint = false,
            open_world_hint = false
        )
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
        description = "Archive a planner calendar event or recurring series: it leaves the calendar but stays recoverable. Pass its latest expected_revision. Applied directly, never reviewed; refused (code denied) when you are restricted to certain folders without `planner:`.",
        annotations(
            title = "Archive planner event",
            read_only_hint = false,
            destructive_hint = false,
            idempotent_hint = false,
            open_world_hint = false
        )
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
        description = "Restore an archived or trashed planner calendar event to the calendar. Pass its latest expected_revision. Applied directly, never reviewed; refused (code denied) when you are restricted to certain folders without `planner:`.",
        annotations(
            title = "Restore planner event",
            read_only_hint = false,
            destructive_hint = false,
            idempotent_hint = false,
            open_world_hint = false
        )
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
        description = "Move an archived planner calendar event to Trash, where it remains recoverable. Archive it first and pass its latest expected_revision. Applied directly, never reviewed; refused (code denied) when you are restricted to certain folders without `planner:`.",
        annotations(
            title = "Trash planner event",
            read_only_hint = false,
            destructive_hint = true,
            idempotent_hint = false,
            open_world_hint = false
        )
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
        description = "Cancel one occurrence of a recurring planner event, leaving the rest of the series; with scope `following`, it and every later one (the series ends before it, or is archived when it was the first). Take series_id, series_revision (as expected_revision) and occurrence_key from get_planner_calendar. Returns the series with its new revision. Applied directly, never reviewed; refused (code denied) when you are restricted to certain folders without `planner:`.",
        annotations(
            title = "Cancel planner event occurrence",
            read_only_hint = false,
            destructive_hint = true,
            idempotent_hint = false,
            open_world_hint = false
        )
    )]
    async fn cancel_planner_event_occurrence(
        &self,
        Parameters(a): Parameters<CancelOccurrenceArgs>,
    ) -> ToolResult {
        let planner = &self.ws().planner;
        match a.scope {
            OccurrenceScopeArg::Occurrence => planner.cancel_event_occurrence(
                &a.series_id,
                a.expected_revision,
                &a.occurrence_key,
            ),
            OccurrenceScopeArg::Following => {
                planner.cancel_event_following(&a.series_id, a.expected_revision, &a.occurrence_key)
            }
        }
        .map_err(err)
        .and_then(ok)
    }

    #[tool(
        description = "Move or change one occurrence of a recurring planner event, leaving the rest of the series. Take series_id, series_revision (as expected_revision) and occurrence_key from get_planner_calendar; give the occurrence's new start_value and end_value, and any field that differs from the series. Replacing it again later replaces the replacement. Returns the replacement event. With scope `following` the change covers it and every later one: the series ends before it and they continue as a new event, which is returned (from the first occurrence the series itself changes). Applied directly, never reviewed; refused (code denied) when you are restricted to certain folders without `planner:`.",
        annotations(
            title = "Replace planner event occurrence",
            read_only_hint = false,
            destructive_hint = true,
            idempotent_hint = false,
            open_world_hint = false
        )
    )]
    async fn replace_planner_event_occurrence(
        &self,
        Parameters(a): Parameters<ReplaceOccurrenceArgs>,
    ) -> ToolResult {
        let series = self.planner_event(&a.series_id)?;
        let following = matches!(a.scope, OccurrenceScopeArg::Following);
        let input = CreateEvent {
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
            // One occurrence can't repeat: a rule given for it is refused by the planner.
            recurrence_rule: merged(
                a.recurrence_rule,
                series.recurrence_rule.filter(|_| following),
            ),
        };
        let planner = &self.ws().planner;
        if following {
            planner.replace_event_following(
                &a.series_id,
                a.expected_revision,
                &a.occurrence_key,
                input,
            )
        } else {
            planner.replace_event_occurrence(
                &a.series_id,
                a.expected_revision,
                &a.occurrence_key,
                input,
            )
        }
        .map_err(err)
        .and_then(ok)
    }

    #[tool(
        description = "List work sessions: blocks of time on the calendar for a Board task, optionally for one task. Each has id, task_id, all_day, start_value/end_value (timed: RFC 3339 in UTC; all-day: YYYY-MM-DD, end exclusive), timezone, state and revision. get_planner_calendar shows them by day with their task's title.",
        annotations(
            title = "List planner work sessions",
            read_only_hint = true,
            destructive_hint = false,
            idempotent_hint = true,
            open_world_hint = false
        )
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
        description = "Schedule a Board task on the calendar as a work session. Timed sessions take RFC 3339 times with an offset; all-day sessions take YYYY-MM-DD with an exclusive end. Returns the session with its id and revision. Applied directly, never reviewed; refused (code denied) when you are restricted to certain folders without `planner:`.",
        annotations(
            title = "Create planner work session",
            read_only_hint = false,
            destructive_hint = false,
            idempotent_hint = false,
            open_world_hint = false
        )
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
        description = "Move or resize a work session. Pass only the fields to change and its latest expected_revision; a stale one returns conflict. Cancelled sessions can't be changed. Applied directly, never reviewed; refused (code denied) when you are restricted to certain folders without `planner:`.",
        annotations(
            title = "Update planner work session",
            read_only_hint = false,
            destructive_hint = true,
            idempotent_hint = false,
            open_world_hint = false
        )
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
        description = "Cancel a work session: it leaves the calendar (list_planner_work_sessions still shows it with include_cancelled). Pass its latest expected_revision. Applied directly, never reviewed; refused (code denied) when you are restricted to certain folders without `planner:`.",
        annotations(
            title = "Cancel planner work session",
            read_only_hint = false,
            destructive_hint = true,
            idempotent_hint = false,
            open_world_hint = false
        )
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
        description = "Read an iCalendar (.ics) text and show what importing it into the planner calendar would add, without changing anything. Returns candidates (key, source_uid, title, times, timezone, recurrence_rule, recurrence_key for an override of one occurrence, and duplicate: already imported before), the number of duplicates and warnings about skipped or adjusted data. Import with import_ical and the same content.",
        annotations(
            title = "Preview iCalendar import",
            read_only_hint = true,
            destructive_hint = false,
            idempotent_hint = true,
            open_world_hint = false
        )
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
        description = "Import events from iCalendar (.ics) text into the planner calendar: all of them, or those named in `select` (keys or source_uids from preview_ical_import). Events imported before are skipped unless allow_duplicates. Returns imported_event_ids and skipped_duplicates. Applied directly, never reviewed; refused (code denied) when you are restricted to certain folders without `planner:`.",
        annotations(
            title = "Import iCalendar",
            read_only_hint = false,
            destructive_hint = false,
            idempotent_hint = false,
            open_world_hint = false
        )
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
        description = "Export the planner calendar's events (series with their cancelled and replaced occurrences) as iCalendar text, returned as the tool result. Mosaic writes no file; save it with create_file if the person wants one in the vault.",
        annotations(
            title = "Export iCalendar",
            read_only_hint = true,
            destructive_hint = false,
            idempotent_hint = true,
            open_world_hint = false
        )
    )]
    async fn export_ical(&self) -> ToolResult {
        self.ws().planner.export_ical().map_err(err)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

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
}
