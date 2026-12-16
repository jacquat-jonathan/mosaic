// In-memory stand-in for mosaic-core, used when the UI runs outside Tauri (browser dev, Vitest).
// It mirrors the core's semantics closely enough for UI work; it is not a second implementation to keep in sync
// feature-for-feature.

import type {
  Agent,
  AgentRun,
  Backlink,
  CalendarOverlayOccurrence,
  CalendarSubscription,
  CoreError,
  CreatePlannerEpic,
  CreatePlannerEvent,
  CreatePlannerTask,
  CreatePlannerWorkSession,
  Entry,
  EventOccurrence,
  FileContent,
  IcalImportPreview,
  MovePlannerTask,
  PlannerActivityEntry,
  PlannerEpic,
  PlannerEvent,
  PlannerTask,
  PlannerTodo,
  PlannerTodoSection,
  PlannerWorkSession,
  Proposal,
  QueryResult,
  QueryRow,
  RunSubject,
  SearchHit,
  SimilarNote,
  UpdatePlannerEpic,
  UpdatePlannerEvent,
  UpdatePlannerTask,
  UpdatePlannerWorkSession,
  Version,
  GraphEdge,
  GraphNode,
} from "./types";
import { commands as bindingCommands } from "./bindings";
import type { commands, Day, DayTask, DesktopState, PendingWorkflow, TaskSpan } from "./bindings";
import { kindOf } from "./kinds";
import { linkTextFor, markdownUrlFor, parseWikiLink, resolveLink, wikiSafe } from "../links";
import { parse as parseYaml } from "yaml";
import { annotatedTask, taskLabel, type WorkflowState, WORKFLOW_STATES } from "../views/taskBoardModel";
import { defaultTemplateConfig, inFolder, templateDefault } from "../templates";
import type { TemplateConfig, TemplateRequest } from "./types";
import { dailyDate, dailyPath, fillTemplate } from "../daily";
import { openSubtaskCount } from "../views/planner/plannerModel";
import { nextOccurrence, normalizeTaskRule } from "../views/planner/taskRepeat";
import { parseTaskLine, taskStatus } from "../taskMarks";

interface MockFile {
  content: string;
  mtime: number;
  unreadable?: boolean;
}

/** Like APFS: a path is found whatever the case it's asked in, and keeps the case it was made with. */
const fold = (p: string) => p.normalize("NFC").toLowerCase();

/** Paths the app's own changes touched; the watcher reports them as one `vault-changed` (see `echo`). */
const pendingEcho = new Set<string>();
let echoTimer: ReturnType<typeof setTimeout> | null = null;
/** Off while the mock fills or swaps its own state, which no watcher would see. */
let echoing = true;
/** Like the real watcher, which reports the app's own writes too: about 100 ms after a change to the
 *  vault, one `vault-changed` names every path changed since. A vault switch drops what's pending. */
function echo(path: string) {
  if (!echoing) return;
  pendingEcho.add(path);
  if (echoTimer) return;
  const root = mockRoot;
  echoTimer = setTimeout(() => {
    echoTimer = null;
    const paths = [...pendingEcho];
    pendingEcho.clear();
    if (root === mockRoot && typeof window !== "undefined") emit("vault-changed", { paths, root_missing: false });
  }, 100);
}
function cancelEcho() {
  if (echoTimer) clearTimeout(echoTimer);
  echoTimer = null;
  pendingEcho.clear();
}

/** The vault's files by path, case-insensitive like APFS; every change is echoed like the watcher. */
class PathMap<V> extends Map<string, V> {
  private stored = new Map<string, string>();
  /** The path as it is stored, in the case it was created with. */
  storedKey(key: string) {
    return this.stored.get(fold(key));
  }
  override get(key: string) {
    const at = this.stored.get(fold(key));
    return at === undefined ? undefined : super.get(at);
  }
  override has(key: string) {
    return this.stored.has(fold(key));
  }
  override set(key: string, value: V) {
    // `stored` is unset while Map's constructor runs; nothing is added then.
    if (!this.stored) return super.set(key, value);
    const at = this.stored.get(fold(key)) ?? key;
    this.stored.set(fold(key), at);
    echo(at);
    return super.set(at, value);
  }
  override delete(key: string) {
    const at = this.stored.get(fold(key));
    if (at === undefined) return false;
    this.stored.delete(fold(key));
    echo(at);
    return super.delete(at);
  }
  override clear() {
    this.stored.clear();
    super.clear();
  }
}
/** The vault's folders, case-insensitive like `PathMap`. */
class PathSet extends Set<string> {
  private stored = new Map<string, string>();
  storedKey(key: string) {
    return this.stored.get(fold(key));
  }
  override has(key: string) {
    return this.stored.has(fold(key));
  }
  override add(key: string) {
    if (!this.stored) return super.add(key);
    if (this.stored.has(fold(key))) return this;
    this.stored.set(fold(key), key);
    echo(key);
    return super.add(key);
  }
  override delete(key: string) {
    const at = this.stored.get(fold(key));
    if (at === undefined) return false;
    this.stored.delete(fold(key));
    echo(at);
    return super.delete(at);
  }
  override clear() {
    this.stored.clear();
    super.clear();
  }
}

const files = new PathMap<MockFile>();
/** The text layer of the mock vault's PDFs, page by page, which the core extracts while indexing. */
const MOCK_PDF_PAGES: Record<string, string[]> = { "Docs/sample.pdf": ["Mosaic sample PDF\nPage one", "Second page"] };
const dirs = new PathSet();
/** A path in the case the vault stores it, if it exists. */
const storedPath = (p: string) => files.storedKey(p) ?? dirs.storedKey(p) ?? p;
let opened = false;
let mockRoot = "/mock/vault";
let mockGeneration = 0;
const mockSession = () => ({ root: mockRoot, vault_id: "mock-vault", generation: String(mockGeneration) });
const templateConfigs = new Map<string, TemplateConfig>();
let bookmarks: string[] = ["Welcome.md"];
let updateBuilt = false;
let updateRunning = false;
let updateTimers: ReturnType<typeof setTimeout>[] = [];
let agentRules: { path: string; access: string }[] = [];
let tesseraPaused = false;
let tesseraMaxDepth = 3;
let tesseraMaxMinutes = 30;
let tesseraNotice: string | null = null;
const tesseraPausedAgents: string[] = [];
const tesseraRuns: AgentRun[] = [];
/** Approved workflow definitions (path → content hash), as `workflow-approvals.json` keeps them. */
const workflowApprovals = new Map<string, string>();
/** Like a vault already used here before the upgrade: what's there at first look is approved. */
let approveExistingWorkflows = true;
/** The subjects of waiting runs, by run id: a record doesn't keep the selected text. */
const waitingSubjects = new Map<number, RunSubject>();
const proposals: (Proposal & { content: string | null })[] = [];
let plannerRevision = 0;
let plannerId = 0;
const plannerWorkSessions: PlannerWorkSession[] = [];
const plannerEvents: PlannerEvent[] = [];
const plannerEventExceptions = new Map<string, { action: "cancelled" | "replaced"; replacement: string | null }>();
const plannerEpics: PlannerEpic[] = [];
const plannerTasks: PlannerTask[] = [];
const plannerTodos: PlannerTodo[] = [];
const plannerTodoSections: PlannerTodoSection[] = [];
const importedIcal = new Set<string>();
const mockCalendarSubscriptions: CalendarSubscription[] = [
  {
    id: "mock-team",
    name: "Team calendar",
    color: "#7c6fd0",
    source_color: null,
    visible: true,
    refresh_minutes: 30,
    last_success: new Date().toISOString(),
    last_error: null,
    has_cache: true,
  },
];
const plannerActivities: PlannerActivityEntry[] = [];

const plannerNow = () => new Date().toISOString();
/** The core's `place_before`: a position just before `beforeId`, renumbering `siblings` when no gap is left. */
const plannerPlaceBefore = <T extends { id: string; position: number; revision: number; updated_at: string }>(
  siblings: T[],
  beforeId: string,
): number => {
  const ordered = [...siblings].sort((x, y) => x.position - y.position || x.id.localeCompare(y.id)),
    index = ordered.findIndex((item) => item.id === beforeId);
  if (index < 0) throw err("invalid", "The item to place this before isn't in the destination");
  const next = ordered[index].position,
    previous = ordered[index - 1]?.position;
  if (previous === undefined) return next - 1024;
  if (next - previous > 1) return previous + Math.floor((next - previous) / 2);
  const at = plannerNow();
  ordered.forEach((item, slot) => {
    const position = (slot < index ? slot + 1 : slot + 2) * 1024;
    if (item.position === position) return;
    item.position = position;
    item.revision++;
    item.updated_at = at;
  });
  return (index + 1) * 1024;
};
const nextPlannerId = (kind: string) => `${kind}-${++plannerId}`;
function plannerChanged(ids: string[]) {
  plannerRevision++;
  emit("planner-changed", { root: mockRoot, revision: plannerRevision, affected_ids: ids });
}
function plannerRecord(entity_kind: "epic" | "task" | "event", entity_id: string, action: string, summary: string) {
  plannerActivities.push({
    id: plannerActivities.length + 1,
    entity_kind,
    entity_id,
    occurred_at: plannerNow(),
    action,
    summary,
    source: "app",
    actor: null,
    reason: null,
    changes: [],
    before: null,
    after: null,
    text: `${plannerNow()} | app | ${entity_kind} ${entity_id} | ${action} | ${summary}`,
  });
}
/** Like core's ensure_editable: no changes to a task that is, or sits under one that is, archived or trashed. */
function mockEnsureEditable(id: string): void {
  for (let task = plannerTasks.find((item) => item.id === id); task; ) {
    if (task.archived_at || task.trashed_at)
      throw err("invalid", "this task is archived or in Trash, or sits under a task that is; restore that task first");
    task = task.parent_id ? plannerTasks.find((item) => item.id === task!.parent_id) : undefined;
  }
}
/** Like core's hidden_from_planning: the task, a parent task or its epic is archived or trashed. */
function mockTaskHidden(id: string): boolean {
  for (let task = plannerTasks.find((item) => item.id === id); task; ) {
    if (task.archived_at || task.trashed_at) return true;
    const epic = plannerEpics.find((item) => item.id === task!.epic_id);
    if (epic?.archived_at || epic?.trashed_at) return true;
    task = task.parent_id ? plannerTasks.find((item) => item.id === task!.parent_id) : undefined;
  }
  return false;
}
/** A copy of a planner task to hand out: its `blocked_by` list isn't shared with the store. */
const plannerTaskCopy = (task: PlannerTask): PlannerTask => ({ ...task, blocked_by: [...(task.blocked_by ?? [])] });
/** Like core's `normalize_task_rule`: a repeat rule as stored, or null; refused as `invalid`. */
function mockTaskRule(value: string | null | undefined): string | null {
  try {
    return normalizeTaskRule(value ?? "");
  } catch (e) {
    throw err("invalid", (e as Error).message);
  }
}
const ONLY_TOP_LEVEL_REPEATS = "only a top-level task can repeat; its sub-tasks are copied with it";
/** Like core's `blocker_cleared`: done, or hidden from planning. */
const mockBlockerCleared = (id: string) =>
  plannerTasks.find((task) => task.id === id)?.status === "done" || mockTaskHidden(id);
/** Like core's `unblock_dependents`: moves to New each Blocked task waiting on one of `cleared` whose
 *  blockers are all cleared now. Returns their ids. */
function mockUnblock(cleared: string[], because: string, at: string): string[] {
  const unblocked: string[] = [];
  for (const task of plannerTasks) {
    if (
      task.status !== "blocked" ||
      !task.blocked_by?.some((id) => cleared.includes(id)) ||
      mockTaskHidden(task.id) ||
      !(task.blocked_by ?? []).every(mockBlockerCleared)
    )
      continue;
    if (!task.parent_id)
      task.position =
        Math.max(
          0,
          ...plannerTasks
            .filter((item) => item.epic_id === task.epic_id && !item.parent_id && item.status === "new")
            .map((item) => item.position),
        ) + 1024;
    task.status = "new";
    task.revision++;
    task.updated_at = at;
    plannerRecord("task", task.id, "unblocked", `Moved task "${task.title}" from Blocked to New: ${because}`);
    unblocked.push(task.id);
  }
  return unblocked;
}
/** Like core's `repeat_completed`: the next task of a repeating task just completed, with copies of
 *  its direct sub-tasks. Returns the ids it created. */
function mockRepeat(task: PlannerTask, at: string): string[] {
  if (!task.recurrence_rule || task.repeated_as || task.parent_id) return [];
  const now = new Date(),
    today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
  let due: string;
  try {
    if (mockTaskHidden(task.id)) throw new Error("it is archived or in Trash, or its epic is");
    due = nextOccurrence(task.recurrence_rule, task.due_date ?? today, today);
  } catch (e) {
    plannerRecord(
      "task",
      task.id,
      "repeat-skipped",
      `Didn't create the next repeat of task "${task.title}": ${(e as Error).message}`,
    );
    return [];
  }
  const fresh = (fields: Partial<PlannerTask>): PlannerTask => ({
    id: nextPlannerId("task"),
    epic_id: task.epic_id,
    parent_id: null,
    title: task.title,
    description: task.description,
    status: "new",
    due_date: null,
    estimate_minutes: task.estimate_minutes,
    position: 1024,
    revision: 1,
    created_at: at,
    updated_at: at,
    completed_at: null,
    archived_at: null,
    trashed_at: null,
    remind_at: null,
    blocked_by: [],
    recurrence_rule: null,
    repeated_as: null,
    ...fields,
  });
  const next = fresh({
    due_date: due,
    recurrence_rule: task.recurrence_rule,
    position:
      Math.max(
        0,
        ...plannerTasks
          .filter((item) => item.epic_id === task.epic_id && !item.parent_id && item.status === "new")
          .map((item) => item.position),
      ) + 1024,
  });
  plannerTasks.push(next);
  plannerRecord(
    "task",
    next.id,
    "created",
    `Created task "${next.title}" due ${due}, the next repeat of task ${task.id}`,
  );
  const created = [next.id];
  for (const child of plannerTasks
    .filter((item) => item.parent_id === task.id && !item.archived_at && !item.trashed_at)
    .sort((x, y) => x.position - y.position)) {
    const copy = fresh({
      parent_id: next.id,
      title: child.title,
      description: child.description,
      estimate_minutes: child.estimate_minutes,
      position: child.position,
    });
    plannerTasks.push(copy);
    plannerRecord("task", copy.id, "created", `Created sub-task "${copy.title}" of the next repeat of task ${task.id}`);
    created.push(copy.id);
  }
  task.repeated_as = next.id;
  return created;
}
/** Ids of the task's sub-tasks at any depth. */
function mockDescendants(id: string): string[] {
  const out: string[] = [];
  for (let index = -1; index < out.length; index++) {
    const parent = index < 0 ? id : out[index];
    for (const task of plannerTasks) if (task.parent_id === parent) out.push(task.id);
  }
  return out;
}
/** Whether the task sits in core's `archived_tree` or `trashed_tree` (`HIDDEN_TASK_TREES`): it, a
 *  parent task or its epic has that flag. */
function mockInTree(id: string, flag: "archived_at" | "trashed_at"): boolean {
  for (let task = plannerTasks.find((item) => item.id === id); task; ) {
    if (task[flag] || plannerEpics.find((epic) => epic.id === task!.epic_id)?.[flag]) return true;
    task = task.parent_id ? plannerTasks.find((item) => item.id === task!.parent_id) : undefined;
  }
  return false;
}
/** Like core's `normalize_range` (planner/calendar.rs): a known IANA zone; all-day dates as
 *  YYYY-MM-DD with the end after the start; otherwise RFC 3339 instants stored in UTC to the
 *  millisecond, the end after the start (or equal to it, for events). */
function mockRange(allDay: boolean, start: string, end: string, timezone: string, allowZero: boolean) {
  const zone = timezone.trim();
  if (!zone) throw err("invalid", "work-session timezone cannot be empty");
  try {
    new Intl.DateTimeFormat("en", { timeZone: zone });
  } catch {
    throw err("invalid", `unknown IANA timezone "${zone}"`);
  }
  if (allDay) {
    const date = (value: string, what: string) => {
      const day = value.trim();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || new Date(`${day}T00:00:00Z`).toISOString().slice(0, 10) !== day)
        throw err("invalid", `"${value}" isn't an ISO all-day ${what} date`);
      return day;
    };
    const [from, to] = [date(start, "start"), date(end, "end")];
    if (to <= from) throw err("invalid", "work-session end must be after its start");
    return { start_value: from, end_value: to, timezone: zone };
  }
  const instant = (value: string) => {
    if (
      !/^\d{4}-\d{2}-\d{2}[Tt ]\d{2}:\d{2}:\d{2}(\.\d+)?([Zz]|[+-]\d{2}:\d{2})$/.test(value) ||
      Number.isNaN(Date.parse(value))
    )
      throw err("invalid", `"${value}" isn't an RFC 3339 instant`);
    return Date.parse(value.replace(" ", "T"));
  };
  const [from, to] = [instant(start), instant(end)];
  if (to < from || (!allowZero && to === from)) throw err("invalid", "work-session end must be after its start");
  return { start_value: new Date(from).toISOString(), end_value: new Date(to).toISOString(), timezone: zone };
}
/** Like core's normalize_remind_at: an RFC 3339 instant with its offset, stored in UTC to the second. */
function mockRemindAt(value: string | null): string | null {
  if (value === null) return null;
  const text = value.trim();
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/i.test(text) || Number.isNaN(Date.parse(text)))
    throw err("invalid", `"${value}" isn't a reminder time like 2026-12-10T08:00:00Z`);
  return new Date(text).toISOString().replace(/\.\d{3}Z$/, "Z");
}
function plannerConflict(current: { revision: number }, expected: number) {
  if (current.revision !== expected)
    throw { code: "conflict", message: "Planner object changed; reload it.", current_hash: String(current.revision) };
}
const isoDay = (value: string) => value.slice(0, 10);
const plusDays = (value: string, days: number) => {
  const date = new Date(`${value}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
};
// Like core: a replacement is shown on its own dates, even when they are outside the original
// occurrence's day, and keeps the original occurrence key that cancelling or replacing it again uses.
function mockEventOccurrences(event: PlannerEvent, from: string, to: string): EventOccurrence[] {
  const result = mockSeriesOccurrences(event, from, to).filter((item) => {
    const exception = plannerEventExceptions.get(`${event.id}:${item.occurrence_key}`);
    return !exception || (exception.action === "replaced" && !exception.replacement);
  });
  for (const [key, exception] of plannerEventExceptions) {
    if (!key.startsWith(`${event.id}:`) || exception.action !== "replaced" || !exception.replacement) continue;
    const occurrence_key = key.slice(event.id.length + 1),
      replacement = plannerEvents.find((item) => item.id === exception.replacement);
    // Only an occurrence the series still has is replaced.
    if (!replacement || !mockSeriesOccurrences(event, occurrence_key, occurrence_key).length) continue;
    result.push(
      ...mockSeriesOccurrences(replacement, from, to).map((item) => ({
        ...item,
        series_id: event.id,
        occurrence_key,
        recurring: true,
      })),
    );
  }
  return result.sort((a, b) => a.start_value.localeCompare(b.start_value));
}

// The occurrences an event's own dates and rule give in the range, before any exception.
function mockSeriesOccurrences(event: PlannerEvent, from: string, to: string): EventOccurrence[] {
  const first = isoDay(event.start_value),
    duration = event.all_day
      ? Math.max(
          1,
          Math.round(
            (Date.parse(`${event.end_value}T00:00:00Z`) - Date.parse(`${event.start_value}T00:00:00Z`)) / 86400000,
          ),
        )
      : 0;
  const rule = event.recurrence_rule;
  const offsetOf = (day: string) =>
    Math.round((Date.parse(`${day}T00:00:00Z`) - Date.parse(`${first}T00:00:00Z`)) / 86400000);
  const occurrence = (day: string, offset: number): EventOccurrence => ({
    event_id: event.id,
    series_id: event.series_id ?? event.id,
    occurrence_key: day,
    title: event.title,
    description: event.description,
    location: event.location,
    meeting_url: event.meeting_url,
    participants: [...event.participants],
    epic_id: event.epic_id,
    color: event.color,
    all_day: event.all_day,
    start_value: event.all_day ? day : new Date(Date.parse(event.start_value) + offset * 86400000).toISOString(),
    end_value: event.all_day
      ? plusDays(day, duration)
      : new Date(Date.parse(event.end_value) + offset * 86400000).toISOString(),
    timezone: event.timezone,
    recurring: !!rule,
  });
  if (!rule) return first >= from && first <= to ? [occurrence(first, 0)] : [];
  const parts = new Map(
    rule
      .replace(/^RRULE:/i, "")
      .split(";")
      .filter(Boolean)
      .map((part) => part.split("=") as [string, string]),
  );
  const frequency = parts.get("FREQ"),
    interval = Number(parts.get("INTERVAL") ?? 1),
    byday = parts.get("BYDAY")?.split(","),
    bymonthday = parts.get("BYMONTHDAY")?.split(",").map(Number),
    count = parts.has("COUNT") ? Number(parts.get("COUNT")) : null,
    until = /^(\d{4})(\d{2})(\d{2})/.exec(parts.get("UNTIL") ?? ""),
    last = until && `${until[1]}-${until[2]}-${until[3]}` < to ? `${until[1]}-${until[2]}-${until[3]}` : to;
  const ymd = (day: string) => day.split("-").map(Number);
  const [firstYear, firstMonth, firstDate] = ymd(first);
  const weekday = (day: string) => new Date(`${day}T12:00:00Z`).getUTCDay();
  const code = (day: string) => ["SU", "MO", "TU", "WE", "TH", "FR", "SA"][weekday(day)];
  // Weeks count from Monday, as core's (and RFC 5545's default WKST) do.
  const monday = (day: string) => offsetOf(day) - ((weekday(day) + 6) % 7);
  // A monthly BYDAY: every such weekday (`TU`), or the nth (`2TU`) or nth from the end (`-1FR`).
  const onMonthWeekday = (value: string, day: string) => {
    const m = /^([+-]?\d)?([A-Z]{2})$/.exec(value);
    if (!m || m[2] !== code(day)) return false;
    if (!m[1]) return true;
    const n = Number(m[1]),
      [year, month, date] = ymd(day),
      days = new Date(Date.UTC(year, month, 0)).getUTCDate();
    return n > 0 ? Math.ceil(date / 7) === n : Math.ceil((days - date + 1) / 7) === -n;
  };
  const occurs = (day: string) => {
    const [year, month, date] = ymd(day),
      months = (year - firstYear) * 12 + month - firstMonth;
    switch (frequency) {
      case "DAILY":
        return offsetOf(day) % interval === 0 && (!byday || byday.includes(code(day)));
      case "WEEKLY":
        return (
          ((monday(day) - monday(first)) / 7) % interval === 0 &&
          (byday ? byday.includes(code(day)) : weekday(day) === weekday(first))
        );
      case "MONTHLY":
        return (
          months % interval === 0 &&
          (bymonthday
            ? bymonthday.includes(date)
            : byday
              ? byday.some((d) => onMonthWeekday(d, day))
              : date === firstDate)
        );
      case "YEARLY":
        return month === firstMonth && date === firstDate && (year - firstYear) % interval === 0;
      default:
        return false;
    }
  };
  const result: EventOccurrence[] = [];
  // A COUNT is counted from the first day; otherwise the range is all that matters, however long
  // ago the series started.
  let seen = 0;
  for (let day = count === null && from > first ? from : first; day <= last; day = plusDays(day, 1)) {
    if (!occurs(day)) continue;
    if (count !== null && ++seen > count) break;
    if (day >= from) result.push(occurrence(day, offsetOf(day)));
  }
  return result;
}

function mockIcalPreview(content: string, sourceKind: string): IcalImportPreview {
  if (content.length > 10 * 1024 * 1024) throw err("invalid", "iCalendar input is larger than 10 MB");
  if (!/BEGIN:VCALENDAR/i.test(content)) throw err("invalid", "input is not an iCalendar document");
  const blocks = content.replace(/\r\n[ \t]/g, "").match(/BEGIN:VEVENT[\s\S]*?END:VEVENT/gi) ?? [];
  if (!/END:VCALENDAR/i.test(content)) throw err("invalid", "input is not a complete iCalendar document");
  const warnings: string[] = [];
  const value = (block: string, name: string) =>
    new RegExp(`^${name}(?:;[^:]*)?:(.*)$`, `mi`).exec(block)?.[1].trim() ?? null;
  const dateValue = (raw: string, allDay: boolean) => {
    if (allDay) return `${raw.slice(0, 4)}-${raw.slice(4, 6)}-${raw.slice(6, 8)}`;
    const cleaned = raw.replace(/Z$/, "");
    return new Date(
      `${cleaned.slice(0, 4)}-${cleaned.slice(4, 6)}-${cleaned.slice(6, 8)}T${cleaned.slice(9, 11)}:${cleaned.slice(11, 13)}:${cleaned.slice(13, 15)}${raw.endsWith("Z") ? "Z" : ""}`,
    ).toISOString();
  };
  const candidates = blocks.flatMap((rawBlock, index) => {
    const block = rawBlock.replace(/BEGIN:VALARM[\s\S]*?END:VALARM/gi, "");
    try {
      const uid = value(block, "UID") ?? `event-${index}`,
        recurrence_id = value(block, "RECURRENCE-ID") ?? "",
        startRaw = value(block, "DTSTART");
      if (!startRaw) throw err("invalid", `VEVENT ${uid} is missing DTSTART`);
      const all_day = startRaw.length === 8,
        endRaw =
          value(block, "DTEND") ??
          (all_day
            ? new Date(Date.parse(`${dateValue(startRaw, true)}T00:00:00Z`) + 86400000).toISOString().slice(0, 10)
            : dateValue(startRaw, false)),
        start_value = dateValue(startRaw, all_day),
        end_value = /^\d{8}(?:T|$)/.test(endRaw) ? dateValue(endRaw, all_day) : endRaw,
        key = `${uid}\0${recurrence_id}`,
        event: CreatePlannerEvent = {
          title: value(block, "SUMMARY") ?? "Untitled event",
          description: value(block, "DESCRIPTION") ?? "",
          location: value(block, "LOCATION") ?? "",
          meeting_url: value(block, "URL"),
          participants: [],
          epic_id: null,
          color: null,
          all_day,
          start_value,
          end_value,
          timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
          recurrence_rule: value(block, "RRULE"),
        };
      return [
        {
          key,
          source_uid: uid,
          recurrence_id,
          title: event.title,
          all_day,
          start_value,
          end_value,
          timezone: event.timezone,
          recurrence_rule: event.recurrence_rule ?? null,
          duplicate: importedIcal.has(`${sourceKind}:${key}`),
          event,
        },
      ];
    } catch (reason) {
      warnings.push(`Skipped event ${index + 1}: ${String(reason)}`);
      return [];
    }
  });
  if (blocks.length && !candidates.length) throw err("invalid", "iCalendar document has no readable events");
  return {
    planner_revision: plannerRevision,
    source_kind: sourceKind,
    candidates,
    duplicates: candidates.filter((item) => item.duplicate).length,
    warnings,
  };
}

function mockOverlayRange(from: string, to: string): CalendarOverlayOccurrence[] {
  const source = mockCalendarSubscriptions.find((item) => item.visible);
  if (!source) return [];
  const today = new Date().toISOString().slice(0, 10),
    day = today >= from && today <= to ? today : from,
    start = new Date(`${day}T10:30:00`).toISOString(),
    end = new Date(`${day}T11:15:00`).toISOString();
  return [
    {
      source_id: source.id,
      source_name: source.name,
      uid: "mock-overlay-event",
      title: "Design sync",
      description: "Read-only event from an external iCalendar feed.",
      location: "Studio 4",
      meeting_url: "https://example.com/meeting",
      all_day: false,
      start_value: start,
      end_value: end,
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
      occurrence_key: day,
      color: source.color,
      read_only: true,
    },
  ];
}

/** Browser testing: what an agent's change in a folder under review leaves behind. */
export function mockPropose(path: string, content: string | null, actor = "claude-code"): number {
  const now = Date.now();
  const existing = files.get(path);
  // Like the core: a later change updates the pending proposal, and `updated` always moves on.
  const pending = proposals.find((x) => x.path === path && x.status === "pending");
  if (pending) {
    Object.assign(pending, {
      action: content === null ? "deleted" : pending.base_hash === null ? "created" : "edited",
      content,
      hash: content === null ? null : hash(content),
      updated: Math.max(now, pending.updated + 1),
    });
    emit("history-changed", mockSession());
    return pending.id;
  }
  const p = {
    id: proposals.length + 1,
    path,
    action: (content === null ? "deleted" : existing ? "edited" : "created") as Proposal["action"],
    status: "pending" as const,
    source: "agent",
    actor,
    created: now,
    updated: now,
    decided: null,
    reason: null,
    base_hash: existing ? hash(existing.content) : null,
    hash: content === null ? null : hash(content),
    stale: false,
    overwrote: false,
    binary: false,
    to_path: null,
    update_links: true,
    content,
  };
  proposals.push(p);
  // Like an agent's MCP server writing the history database.
  emit("history-changed", mockSession());
  return p.id;
}
// Reachable from the browser console (a module imported by URL can be a separate copy after a hot reload).
(globalThis as { mosaicMock?: object }).mosaicMock = { propose: mockPropose };

const emit = (name: string, detail: unknown) => {
  if (name === "vault-changed") detail = { hidden_paths: [], ...(detail as object), session: mockSession() };
  else if (name === "planner-changed") detail = { ...(detail as object), session: mockSession() };
  window.dispatchEvent(new CustomEvent(`mock-${name}`, { detail }));
};

function updateStatus() {
  return {
    version: "0.1.0",
    commit: "5320ff4",
    app_path: "/Applications/Mosaic.app",
    running: updateRunning,
    ready_to_install: updateBuilt,
    last_install_error: null,
    location_problem: null,
  };
}

/** Plays a short fake build log, so the update flow can be exercised in the browser. */
function fakeUpdate() {
  updateRunning = true;
  const lines = [
    "$ git pull --ff-only",
    "Updating 5320ff4..9a1c2e7",
    "Fast-forward",
    "$ scripts/install.sh --build-only",
    "Lockfile is up to date, resolution step is skipped",
    "   Compiling mosaic-core v0.1.0",
    "   Compiling mosaic-app v0.1.0",
    "    Finished `release` profile [optimized] target(s) in 1m 42s",
    "        Built application at: target/release/bundle/macos/Mosaic.app",
    "BUILT_APP=/Users/you/Developer/mosaic/target/release/bundle/macos/Mosaic.app",
  ];
  updateTimers = lines.map((l, i) => setTimeout(() => emit("update-log", l), 250 * (i + 1)));
  updateTimers.push(
    setTimeout(
      () => {
        updateRunning = false;
        updateBuilt = true;
        emit("update-done", { ok: true, cancelled: false, error: null });
      },
      250 * (lines.length + 1),
    ),
  );
}

function cancelFakeUpdate() {
  if (!updateRunning) return;
  updateTimers.forEach(clearTimeout);
  updateRunning = false;
  emit("update-log", "Cancelling…");
  emit("update-done", { ok: false, cancelled: true, error: "Update cancelled." });
}

// File history, like the core's (crates/mosaic-core/src/history.rs), much simplified.
type MockVersion = Version & { content: string | null };
const versions: MockVersion[] = [];
let nextVersion = 1;
function track(path: string, action: Version["action"], content: string | null, extra: Partial<MockVersion> = {}) {
  versions.push({
    id: nextVersion++,
    path,
    time: Date.now(),
    source: "app",
    actor: null,
    action,
    hash: content === null ? "" : hash(content),
    size: content?.length ?? 0,
    from_path: null,
    content,
    ...extra,
  });
}
/** Like `History::keep_before`: before a file's first tracked change, or a change made outside
 *  history, its current text is kept so the change can be undone. */
function keepBefore(path: string) {
  const current = files.get(path);
  if (!current) return;
  const last = versions.filter((v) => v.path === path).pop();
  if (!last || last.hash !== hash(current.content)) track(path, "before", current.content);
}

let chatRuns = 0;
const mockDay = (d: Date) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

/** Checkbox tasks of a note, like the core's parser (crates/mosaic-core/src/parse.rs), simplified: no fences. */
function mockTasks(path: string, content: string) {
  const out: {
    path: string;
    line: number;
    mark: string;
    text: string;
    depth: number;
    parent: number | null;
    due: string | null;
  }[] = [];
  const stack: { indent: number; line: number }[] = [];
  content.split("\n").forEach((l, i) => {
    const m = parseTaskLine(l);
    if (!m) return;
    const indent = m.indent.replace(/\t/g, "    ").length;
    while (stack.length && stack[stack.length - 1].indent >= indent) stack.pop();
    const text = m.text;
    out.push({
      path,
      line: i + 1,
      mark: m.mark,
      text,
      depth: stack.length,
      parent: stack[stack.length - 1]?.line ?? null,
      due: /📅\s*(\d{4}-\d{2}-\d{2})/.exec(text)?.[1] ?? null,
    });
    stack.push({ indent, line: i + 1 });
  });
  return out;
}

const mockWorkflow = (text: string, mark: string): WorkflowState => {
  if (mark === "x" || mark === "X") return "done";
  const annotation = /<!--\s*mosaic:state=([\w-]+)\s*-->/.exec(text)?.[1];
  return WORKFLOW_STATES.some((s) => s.id === annotation && s.id !== "done") ? (annotation as WorkflowState) : "new";
};

/** Like `VaultPreferences::daily_date`: the day a note's file name stands for, if any. */
function dailyOf(p: string) {
  const format = vaultPreferences.get(mockRoot)?.daily_format;
  return dailyDate(p, typeof format === "string" ? format : undefined);
}

/** Like core's `carry_over` (days.rs): open tasks of the latest earlier daily note move to the day's
 *  note (created if missing), keeping their nesting under moved tasks, and are marked `[>]` there. */
function mockCarryOver(day: string, path: string | null, newNote: string | null) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || mockDay(new Date(`${day}T12:00`)) !== day)
    throw err("invalid", `${day} isn't a date like 2026-03-02`);
  const notes = new Map<string, string>();
  for (const p of files.keys()) {
    const date = p.endsWith(".md") ? dailyOf(p) : null;
    if (!date) continue;
    if (notes.has(date)) throw err("invalid", `Two daily notes represent ${date}: ${notes.get(date)} and ${p}.`);
    notes.set(date, p);
  }
  const prevDay = [...notes.keys()]
    .filter((d) => d < day)
    .sort()
    .pop();
  const from = prevDay ? notes.get(prevDay)! : null;
  const existing = notes.get(day);
  if (path && existing && path !== existing)
    throw err("invalid", `The daily note for ${day} already exists at ${existing}`);
  const prefs = { daily_folder: "Daily", daily_format: "YYYY-MM-DD", ...vaultPreferences.get(mockRoot) } as {
    daily_folder: string;
    daily_format: string;
  };
  const to = path
    ? norm(path)
    : (existing ?? dailyPath(prefs.daily_folder, new Date(`${day}T12:00`), prefs.daily_format));
  const nothing = { from, to, moved: 0, created: false };
  if (!from || from === to) return nothing;
  const oldText = files.get(from)!.content;
  const tasks = mockTasks(from, oldText);
  const moving = new Set(tasks.filter((t) => taskStatus(t.mark) === "open").map((t) => t.line));
  if (!moving.size) return nothing;
  const parentOf = new Map(tasks.map((t) => [t.line, t.parent]));
  const oldLines = oldText.split("\n");
  const unit = tasks.some((t) => oldLines[t.line - 1]?.startsWith("\t")) ? "\t" : "    ";
  const block = tasks
    .filter((t) => moving.has(t.line))
    .map((t) => {
      let depth = 0;
      for (let up = t.parent; up !== null; up = parentOf.get(up) ?? null) if (moving.has(up)) depth++;
      return `${unit.repeat(depth)}- [${t.mark}]${t.text ? ` ${t.text}` : ""}`;
    })
    .join("\n");
  const target = files.get(to);
  let text: string;
  if (target) {
    text = target.content;
    if (text && !text.endsWith("\n")) text += "\n";
    if (text && !text.endsWith("\n\n")) text += "\n";
  } else {
    text = newNote ?? `# ${day}\n\n`;
    if (text && !text.endsWith("\n")) text += "\n";
  }
  text += `${block}\n`;
  if (target) keepBefore(to);
  write(to, text);
  track(to, target ? "edited" : "created", text);
  for (const t of tasks)
    if (moving.has(t.line)) oldLines[t.line - 1] = oldLines[t.line - 1].replace(/^(\s*[-*+] \[)(.)\]/, "$1>]");
  keepBefore(from);
  write(from, oldLines.join("\n"));
  track(from, "edited", oldLines.join("\n"));
  return { from, to, moved: moving.size, created: !target };
}

function mockDays(from: string, to: string, today: string) {
  const days: Day[] = [];
  for (let d = new Date(`${from}T12:00`); mockDay(d) <= to; d.setDate(d.getDate() + 1)) {
    const date = mockDay(d);
    // Like core: the note in the daily folder, else the shortest path, is the day's note.
    const folder = String(vaultPreferences.get(mockRoot)?.daily_folder ?? "Daily").replace(/^\/+|\/+$/g, "");
    const rank = (p: string) => (p.slice(0, Math.max(p.lastIndexOf("/"), 0)) === folder ? 0 : 1);
    const notes = [...files.keys()]
      .filter((p) => dailyOf(p) === date)
      .sort((a, b) => rank(a) - rank(b) || a.length - b.length || (a < b ? -1 : a > b ? 1 : 0));
    days.push({ date, note: notes[0] ?? null, tasks: [] });
  }
  const overdue: DayTask[] = [];
  for (const [path, f] of [...files.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    if (!path.endsWith(".md")) continue;
    for (const t of mockTasks(path, f.content)) {
      const daily = dailyOf(path);
      const task: DayTask = { ...t, text: taskLabel(t.text), status: taskStatus(t.mark), daily: !!daily };
      const on = daily ?? t.due;
      if (!daily && t.due && task.status === "open" && t.due < today) overdue.push(task);
      days.find((x) => x.date === on)?.tasks.push(task);
    }
  }
  return { days, overdue };
}

function pendingWorkflows(): PendingWorkflow[] {
  const agents = mockAgents();
  if (approveExistingWorkflows) {
    for (const a of agents) workflowApprovals.set(a.path, hash(files.get(a.path)?.content ?? ""));
    approveExistingWorkflows = false;
  }
  return agents.flatMap((a) => {
    const f = files.get(a.path);
    if (!f || workflowApprovals.get(a.path) === hash(f.content)) return [];
    const { name, title, path, schedule, on, web, shell, may_change } = a;
    return [{ name, title, path, hash: hash(f.content), schedule, on, web, shell, may_change }];
  });
}

function mockAgents(): Agent[] {
  const folder = String(vaultPreferences.get(mockRoot)?.agents_folder ?? "Agents");
  return [...files.entries()]
    .filter(
      ([p]) =>
        p.startsWith(`${folder}/`) &&
        // As `agents::agent_file`: the person's own ready-made workflows are never agents.
        !p
          .slice(folder.length + 1)
          .toLowerCase()
          .startsWith("workflow templates/") &&
        (/^[^/]+\.md$/i.test(p.slice(folder.length + 1)) || /^[^/]+\/SKILL\.md$/i.test(p.slice(folder.length + 1))),
    )
    .map(([path, f]) => {
      const skill = /\/SKILL\.md$/i.test(path);
      const title = skill ? path.slice(folder.length + 1).split("/")[0] : path.split("/").pop()!.replace(/\.md$/i, "");
      const fm = /^---\r?\n(?:([\s\S]*?)\r?\n)??---/.exec(f.content);
      let props: Record<string, unknown> = {};
      try {
        props = parseYaml(fm?.[1] ?? "") ?? {};
      } catch {
        /* Invalid frontmatter. */
      }
      const body = f.content.slice(fm?.[0].length ?? 0).trim();
      const allowed = props["may-change"] ?? props.may_change;
      const events = props.on;
      const runOn = props["run-on"] ?? props.run_on;
      const kinds = (Array.isArray(runOn) ? runOn : runOn == null ? [] : [runOn])
        .filter((v): v is string => typeof v === "string")
        .map((v) => v.trim())
        .filter(Boolean);
      const known = ["note", "selection", "task"] as const;
      const ask = typeof props.ask === "string" ? props.ask.trim() : "";
      const on = Array.isArray(events) ? events.map(String) : typeof events === "string" ? [events] : [];
      // As `agents::parse_agent`: a new note must never steer shell commands.
      const shell = props.shell === true || ["true", "yes", "on"].includes(String(props.shell).trim().toLowerCase());
      const definitionError =
        shell && on.length
          ? "This workflow's settings have a mistake: `shell` can't be on in a workflow with `on` events, since a new note would steer its commands; run it on a schedule or start it yourself instead."
          : undefined;
      return {
        name: String(props.name ?? title)
          .toLowerCase()
          .replace(/[^\p{L}\p{N}]+/gu, "-")
          .replace(/^-|-$/g, ""),
        title,
        path,
        skill_folder: skill,
        description: String(props.description ?? body.split("\n").find((l) => l.trim()) ?? title),
        schedule: typeof props.schedule === "string" ? props.schedule : null,
        on,
        model: typeof props.model === "string" ? props.model : null,
        may_change: Array.isArray(allowed) ? allowed.map(String) : typeof allowed === "string" ? [allowed] : [],
        web: props.web === true || ["true", "yes", "on"].includes(String(props.web).toLowerCase()),
        shell,
        run_on: known.filter((k) => kinds.some((v) => v.toLowerCase() === k)),
        run_on_unknown: [...new Set(kinds.filter((v) => !known.some((k) => k === v.toLowerCase())))],
        ask: ask || null,
        instructions: body,
        ...(definitionError ? { definition_error: definitionError } : {}),
      };
    });
}

function seed() {
  const now = Date.now();
  const add = (p: string, c: string) => files.set(p, { content: c, mtime: now });
  add(
    "Welcome.md",
    [
      "---",
      "tags: [intro, mosaic]",
      "status: draft",
      "---",
      "# Welcome to Mosaic",
      "",
      "This is a **mock vault** with *live preview*, ~~old~~ ==highlighted== and `inline code`.",
      "",
      "## Links",
      "- Wikilink to [[Ideas]], with alias [[Ideas|my ideas]], heading [[Ideas#Later]]",
      "- Missing: [[Not yet written]]",
      "- External: [Tauri](https://tauri.app) and a #tag/nested",
      "- [ ] open task",
      "- [x] done task",
      "",
      "> A quote that spans",
      "> two lines.",
      "",
      "Inline math $E = mc^2$ and a block:",
      "",
      "$$",
      "\\int_0^1 x^2\\,dx = \\frac{1}{3}",
      "$$",
      "",
      "| Name | Value |",
      "|:-----|------:|",
      "| alpha | 1 |",
      "| beta | 2 |",
      "",
      "```mermaid",
      "graph LR",
      "  A[Human] --> C((Vault))",
      "  B[AI] --> C",
      "```",
      "",
      "A diagram from the vault, embedded:",
      "",
      "![[Diagram.canvas]]",
      "",
      "```ts",
      "const answer: number = 42;",
      "```",
      "",
      "---",
      "",
      "![[Ideas]]",
      "",
    ].join("\n"),
  );
  const ideas = "# Ideas\n\nBack to [[Welcome]].\n\n## Later\n\n- Graph view\n";
  const edited = ideas.replace("- Graph view", "- Graph view\n- File history (added by an agent)");
  add("Ideas.md", edited);
  // An agent's changes, to try File history and AI activity in the browser.
  track("Ideas.md", "before", ideas, { source: "agent", time: now - 3_600_000 });
  track("Ideas.md", "edited", edited, { source: "agent", actor: "claude-code", time: now - 3_500_000 });
  add("Agent notes.md", "# Agent notes\n\nWritten by an agent. The ideas list needs a review.\n");
  track("Agent notes.md", "created", "# Agent notes\n\nWritten by an agent. The ideas list needs a review.\n", {
    source: "agent",
    actor: "claude-code",
    time: now - 600_000,
  });
  add("Projects/Mosaic/Plan.md", "# Plan\n\n1. Build it\n");
  // Daily notes around today, for the calendar.
  const day = (offset: number) => {
    const d = new Date();
    d.setDate(d.getDate() + offset);
    return mockDay(d);
  };
  add(`Daily/${day(-1)}.md`, `# ${day(-1)}\n\n- [x] Standup\n- [>] Write the release notes\n- [-] Gym\n`);
  add(
    `Daily/${day(0)}.md`,
    `# ${day(0)}\n\n- [ ] Write the release notes\n    - [x] Outline\n    - [ ] Draft\n    - [ ] Proofread\n- [ ] Call Anna\n- [x] Inbox zero\n`,
  );
  add(
    "Agents/Weekly review.md",
    "---\ndescription: Sum up the week's tasks into Friday's daily note\nschedule: fri 17:00\non: created in Daily/\nmodel: sonnet\n---\nRead this week's daily notes and write a short summary.\n",
  );
  add(
    "Agents/Inbox triage.md",
    "---\ndescription: Sort meeting notes into their projects\n---\nMove each note in Inbox/ to its project folder.\n",
  );
  add(
    "Projects/Mosaic/Tasks.md",
    `# Tasks\n\n- [ ] Ship the calendar 📅 ${day(2)}\n- [ ] Overdue review 📅 ${day(-3)}\n`,
  );
  add("Projects/Data.csv", 'name,value,note\nalpha,1,"quoted, with comma"\nbeta,2,"multi\nline"\ngamma,3,\n');
  add(
    "Diagram.canvas",
    JSON.stringify(
      {
        // Every diagram shape and arrowhead, for trying the diagram tool in the browser.
        nodes: [
          { id: "s0", type: "text", x: 0, y: 0, width: 180, height: 100, text: "Rectangle", shape: "rectangle" },
          {
            id: "s1",
            type: "text",
            x: 260,
            y: 0,
            width: 180,
            height: 100,
            text: "Rounded rectangle",
            shape: "rounded",
          },
          { id: "s2", type: "text", x: 520, y: 0, width: 180, height: 70, text: "Pill", shape: "pill" },
          { id: "s3", type: "text", x: 780, y: 0, width: 180, height: 110, text: "Ellipse", shape: "ellipse" },
          {
            id: "s4",
            type: "text",
            x: 1040,
            y: 0,
            width: 180,
            height: 130,
            text: "Diamond",
            shape: "diamond",
            color: "3",
          },
          {
            id: "s5",
            type: "text",
            x: 0,
            y: 220,
            width: 200,
            height: 100,
            text: "Parallelogram",
            shape: "parallelogram",
          },
          { id: "s6", type: "text", x: 260, y: 220, width: 200, height: 100, text: "Hexagon", shape: "hexagon" },
          {
            id: "s7",
            type: "text",
            x: 520,
            y: 220,
            width: 150,
            height: 130,
            text: "Cylinder",
            shape: "cylinder",
            color: "5",
          },
          { id: "s8", type: "text", x: 780, y: 220, width: 180, height: 120, text: "Document", shape: "document" },
          {
            id: "s9",
            type: "text",
            x: 1040,
            y: 220,
            width: 200,
            height: 100,
            text: "Predefined process",
            shape: "process",
          },
          { id: "s10", type: "text", x: 0, y: 440, width: 200, height: 130, text: "Cloud", shape: "cloud" },
          {
            id: "s11",
            type: "text",
            x: 260,
            y: 440,
            width: 180,
            height: 140,
            text: "Note",
            shape: "note",
            border: "dashed",
          },
          { id: "s12", type: "text", x: 520, y: 440, width: 100, height: 140, text: "Actor", shape: "actor" },
        ],
        edges: [
          { id: "e1", fromNode: "s0", toNode: "s1", label: "arrow" },
          { id: "e2", fromNode: "s1", toNode: "s2", toEnd: "triangle", label: "inherits" },
          { id: "e3", fromNode: "s2", toNode: "s3", toEnd: "open", line: "dashed", label: "depends" },
          {
            id: "e4",
            fromNode: "s5",
            toNode: "s6",
            fromEnd: "diamond",
            toEnd: "none",
            fromLabel: "1",
            toLabel: "1..*",
          },
          { id: "e5", fromNode: "s6", toNode: "s7", fromEnd: "diamond-open", toEnd: "none", line: "dotted" },
          { id: "e6", fromNode: "s12", toNode: "s4", toEnd: "circle", color: "6" },
        ],
      },
      null,
      "\t",
    ),
  );
  add(
    "Board.canvas",
    JSON.stringify(
      {
        nodes: [
          { id: "g1", type: "group", x: -40, y: -60, width: 760, height: 360, label: "Mosaic", color: "5" },
          {
            id: "t1",
            type: "text",
            x: 0,
            y: 0,
            width: 260,
            height: 140,
            text: "# Humans\nWrite **Markdown** here and link [[Ideas]].",
            color: "4",
          },
          { id: "f1", type: "file", x: 400, y: 0, width: 280, height: 220, file: "Ideas.md" },
          { id: "l1", type: "link", x: 0, y: 380, width: 260, height: 70, url: "https://jsoncanvas.org" },
          {
            id: "t2",
            type: "text",
            x: 400,
            y: 380,
            width: 320,
            height: 280,
            text: "## Diagrams in cards\nEnergy: $E = mc^2$\n\n```mermaid\ngraph LR\n  Note --> Canvas --> Diagram\n```",
          },
        ],
        edges: [
          {
            id: "e1",
            fromNode: "t1",
            fromSide: "right",
            toNode: "f1",
            toSide: "left",
            label: "links to",
            keepMe: true,
          },
        ],
        customTopLevel: "preserved",
      },
      null,
      "\t",
    ),
  );
  add(
    "Charts/Sales.vl.json",
    JSON.stringify(
      {
        data: { url: "sales.csv" },
        mark: "line",
        encoding: { x: { field: "month", type: "ordinal", sort: null }, y: { field: "amount", type: "quantitative" } },
      },
      null,
      2,
    ),
  );
  add("Charts/sales.csv", "month,amount\nJan,12\nFeb,19\nMar,15\nApr,26\n");
  add(
    "Graph.dot",
    "digraph G {\n  rankdir=LR;\n  node [shape=box, style=rounded];\n  Human -> Vault; AI -> Vault; Vault -> Docs;\n}\n",
  );
  // Binary files are stored as data URLs in the mock.
  add(
    "Attachments/diagram.svg",
    "data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHdpZHRoPSIzMjAiIGhlaWdodD0iMTIwIj48cmVjdCB3aWR0aD0iMzIwIiBoZWlnaHQ9IjEyMCIgcng9IjE0IiBmaWxsPSIjNDA5Y2ZmIi8+PHRleHQgeD0iMTYwIiB5PSI3MCIgZm9udC1zaXplPSIyOCIgdGV4dC1hbmNob3I9Im1pZGRsZSIgZmlsbD0id2hpdGUiIGZvbnQtZmFtaWx5PSJzYW5zLXNlcmlmIj5kaWFncmFtLnN2ZzwvdGV4dD48L3N2Zz4=",
  );
  add(
    "Docs/sample.pdf",
    "data:application/pdf;base64,JVBERi0xLjQKMSAwIG9iago8PCAvVHlwZSAvQ2F0YWxvZyAvUGFnZXMgMiAwIFIgPj4KZW5kb2JqCjIgMCBvYmoKPDwgL1R5cGUgL1BhZ2VzIC9LaWRzIFszIDAgUiA1IDAgUl0gL0NvdW50IDIgPj4KZW5kb2JqCjMgMCBvYmoKPDwgL1R5cGUgL1BhZ2UgL1BhcmVudCAyIDAgUiAvTWVkaWFCb3ggWzAgMCA0MjAgMzAwXSAvQ29udGVudHMgNCAwIFIgL1Jlc291cmNlcyA8PCAvRm9udCA8PCAvRjEgNiAwIFIgPj4gPj4gPj4KZW5kb2JqCjQgMCBvYmoKPDwgL0xlbmd0aCA4OCA+PgpzdHJlYW0KQlQgL0YxIDI0IFRmIDQwIDIwMCBUZCAoTW9zYWljIHNhbXBsZSBQREYpIFRqIEVUIEJUIC9GMSAxNCBUZiA0MCAxNjAgVGQgKFBhZ2Ugb25lKSBUaiBFVAplbmRzdHJlYW0KZW5kb2JqCjUgMCBvYmoKPDwgL1R5cGUgL1BhZ2UgL1BhcmVudCAyIDAgUiAvTWVkaWFCb3ggWzAgMCA0MjAgMzAwXSAvQ29udGVudHMgNyAwIFIgL1Jlc291cmNlcyA8PCAvRm9udCA8PCAvRjEgNiAwIFIgPj4gPj4gPj4KZW5kb2JqCjYgMCBvYmoKPDwgL1R5cGUgL0ZvbnQgL1N1YnR5cGUgL1R5cGUxIC9CYXNlRm9udCAvSGVsdmV0aWNhID4+CmVuZG9iago3IDAgb2JqCjw8IC9MZW5ndGggNDIgPj4Kc3RyZWFtCkJUIC9GMSAyNCBUZiA0MCAyMDAgVGQgKFNlY29uZCBwYWdlKSBUaiBFVAplbmRzdHJlYW0KZW5kb2JqCnhyZWYKMCA4CjAwMDAwMDAwMDAgNjU1MzUgZiAKMDAwMDAwMDAwOSAwMDAwMCBuIAowMDAwMDAwMDU4IDAwMDAwIG4gCjAwMDAwMDAxMjEgMDAwMDAgbiAKMDAwMDAwMDI0NyAwMDAwMCBuIAowMDAwMDAwMzg1IDAwMDAwIG4gCjAwMDAwMDA1MTEgMDAwMDAgbiAKMDAwMDAwMDU4MSAwMDAwMCBuIAp0cmFpbGVyCjw8IC9TaXplIDggL1Jvb3QgMSAwIFIgPj4Kc3RhcnR4cmVmCjY3MwolJUVPRgo=",
  );
  add(
    "Docs/page.html",
    '<!doctype html><html><head><style>body{font-family:sans-serif;padding:20px} h1{color:#4078f2}</style></head><body><h1>HTML page</h1><p>Rendered in a <b>sandbox</b>.</p><img src="../Attachments/diagram.svg" width="200"><script>document.body.append("SCRIPT RAN")</script></body></html>',
  );
  add("Projects/notes.txt", "Plain text file.\nSecond line.");
  add("config.json", '{\n  "name": "mosaic",\n  "version": 1\n}\n');
  for (const p of files.keys()) addParents(p);
  // Shown only with "Show hidden files and folders"; .git and .mosaic never are.
  hiddenFiles.set(".claude/settings.json", '{\n  "permissions": { "allow": [] }\n}\n');
  hiddenFiles.set(".claude/commands/review.md", "# Review\n\nReview the current change.\n");
  hiddenFiles.set(".gitignore", "node_modules/\ndist/\n");
  hiddenFiles.set(".git/HEAD", "ref: refs/heads/main\n");
  hiddenFiles.set(".mosaic/vault.json", '{"id":"mock-vault"}');
}
/**
 * Hidden (dot-prefixed) files, kept apart from `files` so every other mock command treats them as
 * outside the vault, like the core does (crates/mosaic-core/src/vault.rs, `list_shown` / `read_shown`).
 */
const hiddenFiles = new Map<string, string>();
echoing = false;
seed();
echoing = true;

/** The vault the mock starts with, holding the sample notes; any other root starts empty. */
const DEFAULT_ROOT = "/mock/vault";
/** Everything one vault owns, like the core keeps per vault: its files, history and proposals,
 *  bookmarks and folder rules, planner database and workflow runs. App-wide state (updates, calendar
 *  subscriptions, chat) is shared, as in the app. Templates and preferences are already kept by root. */
function vaultState() {
  return {
    files: [...files],
    dirs: [...dirs],
    hiddenFiles: [...hiddenFiles],
    versions: [...versions],
    nextVersion,
    proposals: [...proposals],
    bookmarks: [...bookmarks],
    agentRules: [...agentRules],
    plannerRevision,
    plannerWorkSessions: [...plannerWorkSessions],
    plannerEvents: [...plannerEvents],
    plannerEventExceptions: [...plannerEventExceptions],
    plannerEpics: [...plannerEpics],
    plannerTasks: [...plannerTasks],
    plannerTodos: [...plannerTodos],
    plannerTodoSections: [...plannerTodoSections],
    plannerActivities: [...plannerActivities],
    importedIcal: [...importedIcal],
    tesseraRuns: [...tesseraRuns],
    waitingSubjects: [...waitingSubjects],
    workflowApprovals: [...workflowApprovals],
    tesseraPausedAgents: [...tesseraPausedAgents],
    tesseraPaused,
  };
}
type VaultState = ReturnType<typeof vaultState>;
/** Like the app, a vault is named after its folder; the sample vault keeps its familiar name. */
const vaultName = () => (mockRoot === DEFAULT_ROOT ? "Mock vault" : (mockRoot.split("/").pop() ?? mockRoot));
const otherVaults = new Map<string, VaultState>();
const refill = <T>(list: T[], items: T[]) => list.splice(0, list.length, ...items);
const refillMap = <K, V>(map: Map<K, V>, items: [K, V][]) => {
  map.clear();
  for (const [k, v] of items) map.set(k, v);
};
/** Puts the current vault's state aside and brings in `root`'s (empty the first time). */
function switchVault(root: string) {
  if (root === mockRoot) return;
  cancelEcho();
  otherVaults.set(mockRoot, vaultState());
  const next = otherVaults.get(root);
  otherVaults.delete(root);
  echoing = false;
  refillMap(files, next?.files ?? []);
  dirs.clear();
  for (const d of next?.dirs ?? []) dirs.add(d);
  refillMap(hiddenFiles, next?.hiddenFiles ?? []);
  echoing = true;
  refill(versions, next?.versions ?? []);
  nextVersion = next?.nextVersion ?? 1;
  refill(proposals, next?.proposals ?? []);
  bookmarks = next?.bookmarks ?? [];
  agentRules = next?.agentRules ?? [];
  plannerRevision = next?.plannerRevision ?? 0;
  refill(plannerWorkSessions, next?.plannerWorkSessions ?? []);
  refill(plannerEvents, next?.plannerEvents ?? []);
  refillMap(plannerEventExceptions, next?.plannerEventExceptions ?? []);
  refill(plannerEpics, next?.plannerEpics ?? []);
  refill(plannerTasks, next?.plannerTasks ?? []);
  refill(plannerTodos, next?.plannerTodos ?? []);
  refill(plannerTodoSections, next?.plannerTodoSections ?? []);
  refill(plannerActivities, next?.plannerActivities ?? []);
  importedIcal.clear();
  for (const i of next?.importedIcal ?? []) importedIcal.add(i);
  refill(tesseraRuns, next?.tesseraRuns ?? []);
  refillMap(waitingSubjects, next?.waitingSubjects ?? []);
  refillMap(workflowApprovals, next?.workflowApprovals ?? []);
  refill(tesseraPausedAgents, next?.tesseraPausedAgents ?? []);
  tesseraPaused = next?.tesseraPaused ?? false;
  mockRoot = root;
}

/** Adds a hidden file to the mock vault (tests). */
export function mockHiddenFile(path: string, content: string) {
  hiddenFiles.set(path, content);
}

const isHiddenName = (name: string) => name.startsWith(".");
/** Mirrors `vault::is_internal`: never shown, even with hidden files on. */
const isInternalName = (name: string) =>
  name === ".git" ||
  name === ".mosaic" ||
  name.startsWith(".mosaic-") ||
  name === ".DS_Store" ||
  (isHiddenName(name) && name.endsWith(".icloud"));
const isHiddenMockPath = (p: string) => p.split("/").some(isHiddenName);

function showHiddenOn() {
  return !!vaultPreferences.get(mockRoot)?.show_hidden_files;
}

/** `norm` that allows hidden segments except internal ones (`normalize_shown`). */
function normShown(p: unknown): string {
  const s = String(p ?? "").replace(/\\/g, "/");
  const parts = s.split("/").filter((x) => x && x !== ".");
  if (s.startsWith("/") || parts.includes("..") || parts.some(isInternalName))
    throw err("invalid_path", `${s} (hidden)`);
  return parts.join("/");
}

function hiddenEntry(path: string, isDir: boolean): Entry {
  return {
    path,
    name: path.split("/").pop() ?? path,
    is_dir: isDir,
    kind: isDir ? null : kindOf(path),
    size: isDir ? 0 : (hiddenFiles.get(path)?.length ?? 0),
    mtime: 0,
  };
}

/** `list_shown`: hidden entries too, never walking inside a hidden folder. */
function listShown(dir: string, recursive: boolean): Entry[] {
  const shown = new Map<string, boolean>();
  for (const file of hiddenFiles.keys()) {
    const parts = file.split("/");
    if (parts.some(isInternalName)) continue;
    for (let i = 1; i <= parts.length; i++) {
      const p = parts.slice(0, i).join("/");
      if (isHiddenMockPath(p)) shown.set(p, shown.get(p) || i < parts.length);
    }
  }
  const parentOf = (p: string) => p.slice(0, Math.max(0, p.lastIndexOf("/")));
  const childOf = (p: string) => parentOf(p) === dir;
  if (isHiddenMockPath(dir)) {
    if (!shown.get(dir)) throw err("not_found", `not found: ${dir}`);
    return [...shown].filter(([p]) => childOf(p)).map(([p, isDir]) => hiddenEntry(p, isDir));
  }
  const ordinary = list(dir, recursive);
  const folders = new Set([dir, ...ordinary.filter((e) => e.is_dir).map((e) => e.path)]);
  const hidden = [...shown]
    .filter(([p]) => !isHiddenMockPath(parentOf(p)) && (recursive ? folders.has(parentOf(p)) : childOf(p)))
    .map(([p, isDir]) => hiddenEntry(p, isDir));
  return [...ordinary, ...hidden];
}

/** Isolated fixture world: unlike browser startup this contains no sample notes or planner state. */
export function resetMock() {
  files.clear();
  hiddenFiles.clear();
  dirs.clear();
  templateConfigs.clear();
  vaultPreferences.clear();
  versions.length = 0;
  proposals.length = 0;
  plannerTasks.length = 0;
  plannerTodos.length = 0;
  plannerTodoSections.length = 0;
  plannerEpics.length = 0;
  plannerEvents.length = 0;
  plannerWorkSessions.length = 0;
  plannerActivities.length = 0;
  plannerEventExceptions.clear();
  importedIcal.clear();
  plannerRevision = 0;
  plannerId = 0;
  agentRules = [];
  bookmarks = [];
  nextVersion = 1;
  chatRuns = 0;
  mockCalendarSubscriptions.length = 0;
  tesseraRuns.length = 0;
  waitingSubjects.clear();
  tesseraPausedAgents.length = 0;
  tesseraPaused = false;
  tesseraMaxDepth = 3;
  tesseraMaxMinutes = 30;
  tesseraNotice = null;
  workflowApprovals.clear();
  approveExistingWorkflows = true;
  opened = false;
  mockRoot = DEFAULT_ROOT;
  otherVaults.clear();
  cancelEcho();
  for (const timer of updateTimers) clearTimeout(timer);
  updateTimers = [];
  updateBuilt = false;
  updateRunning = false;
}

/** An external replacement after indexing: keep the indexed backlink, but reads now fail. */
export function mockExternalDirectory(path: string) {
  const file = files.get(norm(path));
  if (!file) throw err("not_found", path);
  file.unreadable = true;
}

/** Source boundary used by agent fixtures; ordinary UI commands intentionally bypass agent rules. */
export async function mockAgentInvoke(cmd: string, args: Record<string, unknown>) {
  if (cmd !== "read_file" && cmd !== "write_file") throw err("invalid", "Agent fixture supports read/write only");
  const path = norm(args.path);
  const access = agentRules
    .filter((r) => path === r.path || path.startsWith(`${r.path}/`))
    .sort((a, b) => b.path.length - a.path.length)[0]?.access;
  if (access === "hidden") throw err(cmd === "read_file" ? "not_found" : "denied", "Unavailable path");
  if (access === "read-only" && cmd !== "read_file") throw err("denied", "Read-only path");
  return mockInvoke(cmd, args);
}

/** Like `settings::access_for`: folder rules ignore case and Unicode form. */
function hiddenFromAgents(path: string) {
  const key = (p: string) => p.normalize("NFC").toLowerCase().normalize("NFC");
  return agentRules.some(
    (r) => r.access === "hidden" && (!r.path || key(path) === key(r.path) || key(path).startsWith(`${key(r.path)}/`)),
  );
}

function checkRunOn(agent: Agent, subject: RunSubject) {
  if (!agent.run_on.includes(subject.kind)) throw err("invalid", `${agent.title} isn't set up to run on this`);
}

/** Like `tessera::check_subject`: throws why a workflow can't run on this, or returns it as it is now. */
function checkSubject(subject: RunSubject): RunSubject {
  if (subject.kind === "task") {
    const task = plannerTasks.find((t) => t.id === subject.id);
    if (!task || mockTaskHidden(task.id)) throw err("invalid", "This task is no longer on the Board.");
    return { kind: "task", id: task.id, title: task.title };
  }
  if (hiddenFromAgents(subject.path)) throw err("invalid", "This is hidden from AI, so workflows can't use it.");
  if (!exists(subject.path)) throw err("invalid", "This note no longer exists.");
  if (!files.has(subject.path) || kindOf(subject.path) !== "markdown")
    throw err("invalid", "Workflows can only run on notes.");
  if (subject.kind === "selection") {
    if (!subject.text.trim()) throw err("invalid", "Select some text first.");
    if ([...subject.text].length > 20_000)
      throw err("invalid", "Select at most 20,000 characters, or run the workflow on the whole note.");
  }
  return subject;
}

const nowSeconds = () => Math.floor(Date.now() / 1000);
const workflowRunning = (agent: string) => tesseraRuns.some((r) => r.agent === agent && r.status === "running");

/** Takes a run out of the waiting ones and makes it the newest, as `tessera::leave_queue` does. */
function leaveQueue(run: AgentRun, change: Partial<AgentRun>) {
  waitingSubjects.delete(run.id);
  tesseraRuns.splice(tesseraRuns.indexOf(run), 1);
  tesseraRuns.unshift(Object.assign(run, change));
}

/** Starts the workflow's oldest waiting run if it is free; one that can't start is skipped. */
function startWaiting(agent: string) {
  while (!workflowRunning(agent)) {
    const run = tesseraRuns.filter((r) => r.agent === agent && r.status === "queued").pop();
    if (!run) return;
    try {
      const workflow = mockAgents().find((a) => a.name === agent);
      if (!workflow) throw err("invalid", "This workflow was deleted.");
      const subject = waitingSubjects.get(run.id)!;
      checkRunOn(workflow, subject);
      checkSubject(subject);
      leaveQueue(run, { status: "running", started: nowSeconds(), attempts: 1 });
    } catch (e) {
      leaveQueue(run, { status: "skipped", finished: nowSeconds(), error: (e as CoreError).message });
    }
  }
}

/** Ends a run started with `tesseraRunOn`, which otherwise stays "running", and starts the next one. */
export function finishMockRun(
  id: number,
  { status, proposal_ids = [], error = null }: Partial<Pick<AgentRun, "status" | "proposal_ids" | "error">> = {},
) {
  const run = tesseraRuns.find((r) => r.id === id && r.status === "running");
  if (!run) throw err("invalid", `mock: run ${id} isn't running`);
  Object.assign(run, {
    status: status ?? (error ? "failed" : "done"),
    finished: nowSeconds(),
    answer: error ? "" : "Mock run completed.",
    error,
    proposals: proposal_ids.length,
    proposal_ids,
  });
  startWaiting(run.agent);
  emit("tessera-changed", {});
}

function addParents(p: string) {
  const parts = p.split("/");
  for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join("/"));
}

function err(code: CoreError["code"], message: string): CoreError {
  return { code, message, current_hash: null };
}

function norm(p: unknown): string {
  const s = String(p ?? "").replace(/\\/g, "/");
  if (s.startsWith("/")) throw err("invalid_path", `${s} (must be relative to the vault)`);
  const parts = s.split("/").filter((x) => x && x !== ".");
  if (parts.some((x) => x === "..")) throw err("invalid_path", `${s} (.. is not allowed)`);
  if (parts.some((x) => x.startsWith("."))) throw err("invalid_path", `${s} (hidden)`);
  return parts.join("/");
}

function hash(s: string): string {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
  return (h >>> 0).toString(16);
}

function entry(path: string): Entry {
  const isDir = dirs.has(path);
  const f = files.get(path);
  return {
    path,
    name: path.split("/").pop() ?? path,
    is_dir: isDir,
    kind: isDir ? null : kindOf(path),
    size: f?.content.length ?? 0,
    mtime: f?.mtime ?? 0,
  };
}

function list(dir: string, recursive: boolean): Entry[] {
  const prefix = dir ? `${dir}/` : "";
  const children = [...dirs, ...files.keys()].filter(
    (p) => p.startsWith(prefix) && !p.slice(prefix.length).includes("/") && p !== dir,
  );
  const sorted = [...new Set(children)]
    .map(entry)
    .sort((a, b) => Number(b.is_dir) - Number(a.is_dir) || a.name.toLowerCase().localeCompare(b.name.toLowerCase()));
  return sorted.flatMap((e) => (recursive && e.is_dir ? [e, ...list(e.path, true)] : [e]));
}

function exists(p: string) {
  return files.has(p) || dirs.has(p);
}

function write(p: string, content: string) {
  files.set(p, { content, mtime: Date.now() });
  addParents(p);
  return { path: p, hash: hash(content) };
}

const vaultPreferences = new Map<string, Record<string, unknown>>();
/** Like `AppState::get_for`: a change meant for another activation is refused. An empty generation
 *  comes only from test fixtures without a session (see `sessionGeneration`). */
function checkGeneration(generation: unknown) {
  if (typeof generation === "string" && generation !== "" && generation !== String(mockGeneration))
    throw err("stale_session", "The vault changed. Try again.");
}

/**
 * Like `get_for` for the workflow commands: once a vault is open, a generation from another activation,
 * or an empty one, is refused. Fixtures that call the mock directly without one are served.
 */
function checkWorkflowGeneration(generation: unknown) {
  if (opened && typeof generation === "string" && generation !== String(mockGeneration))
    throw err("stale_session", "The vault changed. Try again.");
}

/** Like the core: an unknown proposal is not found, a decided one can't be decided again. */
function pendingProposal(id: number) {
  const p = proposals.find((x) => x.id === id);
  if (!p) throw err("not_found", `proposal ${id}`);
  if (p.status !== "pending") throw err("invalid", `proposal ${id} is already ${p.status}`);
  return p;
}

/** Like the core: deciding on a version of the proposal the person didn't see is a conflict. */
function seenProposal(id: number, seen: number | null | undefined) {
  const p = pendingProposal(id);
  if (seen != null && seen !== p.updated) throw err("conflict", `proposal ${id} changed since it was reviewed`);
  return p;
}

/** The mock vault's files as tree entries (enough for link resolution). */
function fileEntries(): Entry[] {
  return [...files.keys()].map((path) => ({ path, is_dir: false }) as Entry);
}

/** An event input as the core stores it: fields left out are saved as null. */
function eventFields(input: CreatePlannerEvent) {
  return {
    ...input,
    ...mockRange(input.all_day, input.start_value, input.end_value, input.timezone, true),
    meeting_url: input.meeting_url ?? null,
    epic_id: input.epic_id ?? null,
    color: input.color ?? null,
    recurrence_rule: input.recurrence_rule ?? null,
  };
}

function notInMock(cmd: string): never {
  throw err("invalid", `mock: ${cmd} is only available in the app`);
}

/** The mock backend: one function per command in ./bindings.ts, so the compiler checks every
 * result against the Rust types and fails when a command is added, renamed or removed. */
const MOCK_DESKTOP_CONFIG = "~/Library/Application Support/Claude/claude_desktop_config.json";
let mockDesktopState: DesktopState = { state: "not-configured" };

export const mockCommands: typeof commands = {
  indexHealth: async (generation) => {
    checkGeneration(generation);
    return { status: "healthy", watching: true, diagnostic: null, unreadable: 0 };
  },
  rebuildIndex: async (generation) => {
    checkGeneration(generation);
    emit("index-health", {
      session: mockSession(),
      root: mockRoot,
      health: { status: "healthy", watching: true, diagnostic: null, unreadable: 0 },
    });
    return null;
  },
  openVault: async (path) => {
    const a: Record<string, unknown> = { path };
    opened = true;
    mockGeneration++;
    switchVault(String(a.path ?? DEFAULT_ROOT));
    return { root: mockRoot, name: vaultName(), session: mockSession() };
  },
  queryNotes: async (query) => {
    const a: Record<string, unknown> = { query };
    return mockQuery(String(a.query ?? ""));
  },
  setTask: async (path, line, text, done, generation) => {
    checkGeneration(generation);
    const a: Record<string, unknown> = { path, line, text, done };
    {
      const f = files.get(a.path as string);
      if (!f) throw err("not_found", String(a.path));
      const lines = f.content.split("\n");
      const i = (a.line as number) - 1;
      const m = /^(\s*(?:[-*+]|\d+[.)])\s+\[)(.)(\].*)$/.exec(lines[i] ?? "");
      if (!m || taskLabel(m[3].slice(1).trim()) !== a.text) throw err("conflict", String(a.path));
      lines[i] =
        `${m[1]}${a.done ? "x" : " "}${a.done ? m[3] : m[3].replace(/\s*<!--\s*mosaic:state=done\s*-->/g, "")}`;
      return write(storedPath(path), lines.join("\n"));
    }
  },
  setTaskWorkflow: async (path, line, text, expectedState, next, generation) => {
    checkGeneration(generation);
    const a: Record<string, unknown> = { path, line, text, expectedState, next };
    {
      const f = files.get(a.path as string);
      if (!f) throw err("not_found", String(a.path));
      if (!WORKFLOW_STATES.some((s) => s.id === a.next)) throw err("invalid", "Unknown workflow state");
      const lines = f.content.split("\n");
      const i = Number(a.line) - 1;
      const m = /^(\s*(?:[-*+]|\d+[.)])\s+\[)([ xX])(\]\s*)(.*)$/.exec(lines[i] ?? "");
      const state = m && mockWorkflow(m[4], m[2]);
      if (!m || taskLabel(m[4]) !== a.text || state !== a.expectedState) throw err("conflict", String(a.path));
      lines[i] = `${m[1]}${a.next === "done" ? "x" : " "}${m[3]}${annotatedTask(m[4], a.next as WorkflowState)}`;
      write(String(a.path), lines.join("\n"));
      track(String(a.path), "edited", lines.join("\n"));
      return { path, hash: hash(files.get(path)!.content) };
    }
  },
  days: async (from, to, today) => {
    const a: Record<string, unknown> = { from, to, today };
    return mockDays(a.from as string, a.to as string, a.today as string);
  },
  carryOver: async (day, path, newNote, generation) => {
    checkGeneration(generation);
    return mockCarryOver(day, path, newNote);
  },
  plannerSummary: async (generation) => {
    checkGeneration(generation);
    return {
      schema_version: 1,
      revision: plannerRevision,
      epics: plannerEpics.length,
      tasks: plannerTasks.length,
      work_sessions: plannerWorkSessions.length,
      events: plannerEvents.filter((event) => !event.series_id).length,
      is_empty:
        plannerEpics.length === 0 &&
        plannerTasks.length === 0 &&
        plannerWorkSessions.length === 0 &&
        plannerEvents.length === 0,
    };
  },
  plannerActivity: async (entityKind, entityId, generation) => {
    checkGeneration(generation);
    const a: Record<string, unknown> = { entityKind, entityId };
    return plannerActivities
      .filter((item) => item.entity_kind === a.entityKind && item.entity_id === a.entityId)
      .map((item) => structuredClone(item));
  },
  plannerEpics: async (includeArchived, includeTrashed, generation) => {
    checkGeneration(generation);
    const a: Record<string, unknown> = { includeArchived, includeTrashed };
    return plannerEpics
      .filter(
        (epic) => (a.includeArchived || !epic.archived_at || epic.trashed_at) && (a.includeTrashed || !epic.trashed_at),
      )
      .sort((x, y) => x.position - y.position)
      .map((epic) => ({ ...epic }));
  },
  plannerTasks: async (includeArchived, includeTrashed, generation) => {
    checkGeneration(generation);
    const a: Record<string, unknown> = { includeArchived, includeTrashed };
    return plannerTasks
      .filter(
        (task) =>
          (a.includeArchived || !mockInTree(task.id, "archived_at") || mockInTree(task.id, "trashed_at")) &&
          (a.includeTrashed || !mockInTree(task.id, "trashed_at")),
      )
      .sort((x, y) => x.position - y.position)
      .map(plannerTaskCopy);
  },
  plannerCreateEpic: async (input, generation) => {
    checkGeneration(generation);
    const a: Record<string, unknown> = { input };
    {
      const input = a.input as CreatePlannerEpic,
        title = input.title.trim();
      if (!title) throw err("invalid", "Epic title cannot be empty");
      const at = plannerNow(),
        epic: PlannerEpic = {
          id: nextPlannerId("epic"),
          title,
          description: input.description,
          color: input.color,
          position: (plannerEpics.at(-1)?.position ?? 0) + 1024,
          revision: 1,
          created_at: at,
          updated_at: at,
          archived_at: null,
          trashed_at: null,
        };
      plannerEpics.push(epic);
      plannerRecord("epic", epic.id, "created", "Created epic");
      plannerChanged([epic.id]);
      return { ...epic };
    }
  },
  plannerUpdateEpic: async (id, input, generation) => {
    checkGeneration(generation);
    const a: Record<string, unknown> = { id, input };
    {
      const epic = plannerEpics.find((item) => item.id === a.id);
      if (!epic) throw err("not_found", "Planner epic not found");
      const input = a.input as UpdatePlannerEpic;
      if (typeof input.position === "number" && Math.abs(input.position) > 2 ** 52)
        throw err("invalid", "Position is out of range");
      plannerConflict(epic, input.expected_revision);
      if (typeof input.title === "string") {
        if (!input.title.trim()) throw err("invalid", "Epic title cannot be empty");
        epic.title = input.title.trim();
      }
      if (typeof input.description === "string") epic.description = input.description;
      if (typeof input.color === "string") epic.color = input.color;
      if (input.before_id)
        epic.position = plannerPlaceBefore(
          plannerEpics.filter((item) => item.id !== epic.id),
          input.before_id,
        );
      else if (typeof input.position === "number") epic.position = input.position;
      epic.revision++;
      epic.updated_at = plannerNow();
      plannerRecord("epic", epic.id, "updated", "Updated epic");
      plannerChanged([epic.id]);
      return { ...epic };
    }
  },
  plannerArchiveEpic: async (id, expectedRevision, generation) => {
    checkGeneration(generation);
    const a: Record<string, unknown> = { id, expectedRevision };
    const cmd: string = "planner_archive_epic";
    {
      const epic = plannerEpics.find((item) => item.id === a.id);
      if (!epic) throw err("not_found", "Planner epic not found");
      plannerConflict(epic, Number(a.expectedRevision));
      const at = plannerNow();
      if (cmd === "planner_archive_epic") epic.archived_at ??= at;
      else if (cmd === "planner_restore_epic") {
        epic.archived_at = null;
        epic.trashed_at = null;
      } else {
        if (!epic.archived_at) throw err("invalid", "Archive an epic before moving it to Trash");
        epic.trashed_at = at;
      }
      epic.revision++;
      epic.updated_at = at;
      plannerRecord(
        "epic",
        epic.id,
        cmd === "planner_archive_epic" ? "archived" : cmd === "planner_restore_epic" ? "restored" : "trashed",
        cmd === "planner_archive_epic"
          ? "Archived epic"
          : cmd === "planner_restore_epic"
            ? "Restored epic"
            : "Trashed epic",
      );
      // Like core: the epic's tasks are hidden from planning now, so theirs stop blocking.
      const inEpic = plannerTasks.filter((task) => task.epic_id === epic.id).map((task) => task.id);
      const unblocked = mockUnblock(
        [...new Set([...inEpic, ...inEpic.flatMap(mockDescendants)])],
        `epic "${epic.title}" was archived`,
        at,
      );
      plannerChanged([epic.id, ...unblocked]);
      return { ...epic };
    }
  },
  plannerRestoreEpic: async (id, expectedRevision, generation) => {
    checkGeneration(generation);
    const a: Record<string, unknown> = { id, expectedRevision };
    const cmd: string = "planner_restore_epic";
    {
      const epic = plannerEpics.find((item) => item.id === a.id);
      if (!epic) throw err("not_found", "Planner epic not found");
      plannerConflict(epic, Number(a.expectedRevision));
      const at = plannerNow();
      if (cmd === "planner_archive_epic") epic.archived_at ??= at;
      else if (cmd === "planner_restore_epic") {
        epic.archived_at = null;
        epic.trashed_at = null;
      } else {
        if (!epic.archived_at) throw err("invalid", "Archive an epic before moving it to Trash");
        epic.trashed_at = at;
      }
      epic.revision++;
      epic.updated_at = at;
      plannerRecord(
        "epic",
        epic.id,
        cmd === "planner_archive_epic" ? "archived" : cmd === "planner_restore_epic" ? "restored" : "trashed",
        cmd === "planner_archive_epic"
          ? "Archived epic"
          : cmd === "planner_restore_epic"
            ? "Restored epic"
            : "Trashed epic",
      );
      plannerChanged([epic.id]);
      return { ...epic };
    }
  },
  plannerTrashEpic: async (id, expectedRevision, generation) => {
    checkGeneration(generation);
    const a: Record<string, unknown> = { id, expectedRevision };
    const cmd: string = "planner_trash_epic";
    {
      const epic = plannerEpics.find((item) => item.id === a.id);
      if (!epic) throw err("not_found", "Planner epic not found");
      plannerConflict(epic, Number(a.expectedRevision));
      const at = plannerNow();
      if (cmd === "planner_archive_epic") epic.archived_at ??= at;
      else if (cmd === "planner_restore_epic") {
        epic.archived_at = null;
        epic.trashed_at = null;
      } else {
        if (!epic.archived_at) throw err("invalid", "Archive an epic before moving it to Trash");
        epic.trashed_at = at;
      }
      epic.revision++;
      epic.updated_at = at;
      plannerRecord(
        "epic",
        epic.id,
        cmd === "planner_archive_epic" ? "archived" : cmd === "planner_restore_epic" ? "restored" : "trashed",
        cmd === "planner_archive_epic"
          ? "Archived epic"
          : cmd === "planner_restore_epic"
            ? "Restored epic"
            : "Trashed epic",
      );
      plannerChanged([epic.id]);
      return { ...epic };
    }
  },
  plannerCreateTask: async (input, generation) => {
    checkGeneration(generation);
    const a: Record<string, unknown> = { input };
    {
      const input = a.input as CreatePlannerTask,
        title = input.title.trim();
      if (!title) throw err("invalid", "Task title cannot be empty");
      if (input.epic_id && !plannerEpics.some((epic) => epic.id === input.epic_id && !epic.trashed_at))
        throw err("not_found", "Planner epic not found");
      const parent = input.parent_id ? plannerTasks.find((task) => task.id === input.parent_id) : null;
      if (input.parent_id && !parent) throw err("not_found", "Planner parent task not found");
      if (parent && parent.epic_id !== input.epic_id) throw err("invalid", "A subtask must use its parent's epic");
      const recurrence_rule = mockTaskRule(input.recurrence_rule);
      if (recurrence_rule && input.parent_id) throw err("invalid", ONLY_TOP_LEVEL_REPEATS);
      const at = plannerNow(),
        task: PlannerTask = {
          id: nextPlannerId("task"),
          epic_id: input.epic_id ?? null,
          parent_id: input.parent_id ?? null,
          title,
          description: input.description,
          status: input.status,
          due_date: input.due_date ?? null,
          estimate_minutes: input.estimate_minutes ?? null,
          position:
            Math.max(
              0,
              ...plannerTasks
                .filter(
                  (item) =>
                    item.epic_id === input.epic_id &&
                    item.parent_id === input.parent_id &&
                    // Subtasks share one list under their parent, whatever their status.
                    (input.parent_id != null || item.status === input.status),
                )
                .map((item) => item.position),
            ) + 1024,
          revision: 1,
          created_at: at,
          updated_at: at,
          completed_at: input.status === "done" ? at : null,
          archived_at: null,
          trashed_at: null,
          remind_at: null,
          blocked_by: [],
          recurrence_rule,
          repeated_as: null,
        };
      plannerTasks.push(task);
      plannerRecord("task", task.id, "created", "Created task");
      plannerChanged([task.id]);
      return plannerTaskCopy(task);
    }
  },
  plannerUpdateTask: async (id, input, generation) => {
    checkGeneration(generation);
    const a: Record<string, unknown> = { id, input };
    {
      const task = plannerTasks.find((item) => item.id === a.id);
      if (!task) throw err("not_found", "Planner task not found");
      const input = a.input as UpdatePlannerTask;
      plannerConflict(task, input.expected_revision);
      mockEnsureEditable(task.id);
      if (typeof input.title === "string" && !input.title.trim()) throw err("invalid", "Task title cannot be empty");
      const rule =
        typeof input.recurrence_rule === "string"
          ? mockTaskRule(input.recurrence_rule)
          : input.clear_recurrence
            ? null
            : task.recurrence_rule;
      if (rule && task.parent_id) throw err("invalid", ONLY_TOP_LEVEL_REPEATS);
      if (typeof input.title === "string") {
        task.title = input.title.trim();
      }
      if (typeof input.description === "string") task.description = input.description;
      if (input.clear_due_date) task.due_date = null;
      else if (typeof input.due_date === "string") task.due_date = input.due_date;
      if (input.clear_estimate) task.estimate_minutes = null;
      else if (typeof input.estimate_minutes === "number") task.estimate_minutes = input.estimate_minutes;
      task.recurrence_rule = rule;
      task.revision++;
      task.updated_at = plannerNow();
      plannerRecord("task", task.id, "updated", "Updated task");
      plannerChanged([task.id]);
      return plannerTaskCopy(task);
    }
  },
  plannerMoveTask: async (id, input, generation) => {
    checkGeneration(generation);
    const a: Record<string, unknown> = { id, input };
    {
      const task = plannerTasks.find((item) => item.id === a.id);
      if (!task) throw err("not_found", "Planner task not found");
      const input = a.input as MovePlannerTask;
      if (Math.abs(input.position) > 2 ** 52) throw err("invalid", "Position is out of range");
      plannerConflict(task, input.expected_revision);
      mockEnsureEditable(task.id);
      if ((task.status === "done") !== (input.status === "done"))
        throw err("invalid", "Use the complete or reopen operation when crossing the Done boundary");
      if (input.parent_id && task.recurrence_rule)
        throw err("invalid", "a repeating task can't become a sub-task; turn off repeating first");
      const descendants = new Set<string>();
      let changed = true;
      while (changed) {
        changed = false;
        for (const item of plannerTasks)
          if (
            item.parent_id &&
            (item.parent_id === task.id || descendants.has(item.parent_id)) &&
            !descendants.has(item.id)
          ) {
            descendants.add(item.id);
            changed = true;
          }
      }
      if (input.parent_id === task.id || descendants.has(input.parent_id ?? ""))
        throw err("invalid", "Moving this task there would create a hierarchy cycle");
      const parent = input.parent_id ? plannerTasks.find((item) => item.id === input.parent_id) : null;
      if (input.parent_id && !parent) throw err("not_found", "Planner parent task not found");
      if (parent && parent.epic_id !== input.epic_id) throw err("invalid", "A subtask must use its parent's epic");
      const at = plannerNow();
      // Subtasks only change, and get a new revision, when they follow their parent to another epic.
      if (input.epic_id === task.epic_id) descendants.clear();
      const position = input.before_id
        ? plannerPlaceBefore(
            plannerTasks.filter(
              (item) =>
                item.id !== task.id &&
                item.epic_id === input.epic_id &&
                item.parent_id === input.parent_id &&
                // Subtasks share one list under their parent, whatever their status.
                (input.parent_id !== null || item.status === input.status),
            ),
            input.before_id,
          )
        : input.position;
      Object.assign(task, {
        epic_id: input.epic_id,
        parent_id: input.parent_id,
        status: input.status,
        position,
        completed_at: input.status === "done" ? (task.completed_at ?? at) : null,
        updated_at: at,
        revision: task.revision + 1,
      });
      for (const id of descendants) {
        const child = plannerTasks.find((item) => item.id === id)!;
        child.epic_id = input.epic_id ?? null;
        child.revision++;
        child.updated_at = at;
      }
      plannerRecord("task", task.id, "moved", "Moved task");
      plannerChanged([task.id, ...descendants]);
      return plannerTaskCopy(task);
    }
  },
  plannerCompleteTask: async (id, expectedRevision, allowIncompleteSubtasks, futureSessions, generation) => {
    checkGeneration(generation);
    const a: Record<string, unknown> = { id, expectedRevision, allowIncompleteSubtasks, futureSessions };
    {
      const task = plannerTasks.find((item) => item.id === a.id);
      if (!task) throw err("not_found", "Planner task not found");
      plannerConflict(task, Number(a.expectedRevision));
      mockEnsureEditable(task.id);
      if (task.status === "done") throw err("invalid", "task is already done");
      if (!a.allowIncompleteSubtasks) {
        // Like core: open subtasks at any depth, except under an archived or trashed one.
        const incomplete = openSubtaskCount(plannerTasks, task.id);
        if (incomplete)
          throw err("invalid", `task has ${incomplete} incomplete subtasks; confirm before completing it`);
      }
      const at = plannerNow();
      task.status = "done";
      task.completed_at ??= at;
      task.updated_at = at;
      task.revision++;
      if (a.futureSessions === "cancel")
        for (const session of plannerWorkSessions)
          if (session.task_id === task.id && session.state === "planned" && session.start_value > at) {
            session.state = "cancelled";
            session.revision++;
            session.updated_at = at;
          }
      const repeated = mockRepeat(task, at);
      plannerRecord("task", task.id, "completed", "Completed task");
      const unblocked = mockUnblock([task.id], `"${task.title}" is done`, at);
      plannerChanged([task.id, ...repeated, ...unblocked]);
      return plannerTaskCopy(task);
    }
  },
  plannerAddTaskDependency: async (taskId, blockedBy, generation) => {
    checkGeneration(generation);
    if (taskId === blockedBy) throw err("invalid", "a task can't wait on itself");
    const task = plannerTasks.find((item) => item.id === taskId),
      blocker = plannerTasks.find((item) => item.id === blockedBy);
    if (!task) throw err("not_found", `planner task/${taskId}`);
    if (!blocker) throw err("not_found", `planner task/${blockedBy}`);
    if (task.blocked_by?.includes(blockedBy)) return plannerTaskCopy(task);
    if (mockInTree(taskId, "trashed_at") || mockInTree(blockedBy, "trashed_at"))
      throw err("invalid", "a task in Trash can't wait on or block another task; restore it first");
    if (mockDescendants(taskId).includes(blockedBy) || mockDescendants(blockedBy).includes(taskId))
      throw err("invalid", `"${task.title}" can't wait on "${blocker.title}": one is a sub-task of the other`);
    // Like core: refused when the blocker already waits on the task, directly or through others.
    const waits = new Set<string>();
    for (const pending = [blockedBy]; pending.length; ) {
      const next = pending.pop();
      for (const id of plannerTasks.find((item) => item.id === next)?.blocked_by ?? [])
        if (!waits.has(id)) {
          waits.add(id);
          pending.push(id);
        }
    }
    if (waits.has(taskId))
      throw err(
        "invalid",
        `"${task.title}" can't wait on "${blocker.title}", because "${blocker.title}" already waits on "${task.title}"`,
      );
    task.blocked_by = [...(task.blocked_by ?? []), blockedBy].sort();
    plannerRecord("task", task.id, "dependency-added", `Task "${task.title}" now waits on task "${blocker.title}"`);
    plannerChanged([taskId, blockedBy]);
    return plannerTaskCopy(task);
  },
  plannerRemoveTaskDependency: async (taskId, blockedBy, generation) => {
    checkGeneration(generation);
    const task = plannerTasks.find((item) => item.id === taskId);
    if (!task) throw err("not_found", `planner task/${taskId}`);
    if (!task.blocked_by?.includes(blockedBy)) return plannerTaskCopy(task);
    const blocker = plannerTasks.find((item) => item.id === blockedBy);
    task.blocked_by = (task.blocked_by ?? []).filter((id) => id !== blockedBy);
    plannerRecord(
      "task",
      task.id,
      "dependency-removed",
      `Task "${task.title}" no longer waits on task "${blocker?.title ?? blockedBy}"`,
    );
    plannerChanged([taskId, blockedBy]);
    return plannerTaskCopy(task);
  },
  plannerReopenTask: async (id, expectedRevision, generation) => {
    checkGeneration(generation);
    const a: Record<string, unknown> = { id, expectedRevision };
    const cmd: string = "planner_reopen_task";
    {
      const task = plannerTasks.find((item) => item.id === a.id);
      if (!task) throw err("not_found", "Planner task not found");
      plannerConflict(task, Number(a.expectedRevision));
      mockEnsureEditable(task.id);
      const at = plannerNow();
      if (cmd === "planner_reopen_task") {
        if (task.status !== "done") throw err("invalid", "Only a done task can be reopened");
        task.status = "new";
        task.completed_at = null;
      } else if (cmd === "planner_archive_task") task.archived_at ??= at;
      else if (cmd === "planner_restore_task") {
        task.archived_at = null;
        task.trashed_at = null;
      } else {
        if (!task.archived_at) throw err("invalid", "Archive a task before moving it to Trash");
        task.trashed_at = at;
      }
      task.updated_at = at;
      task.revision++;
      plannerRecord(
        "task",
        task.id,
        cmd === "planner_reopen_task"
          ? "reopened"
          : cmd === "planner_archive_task"
            ? "archived"
            : cmd === "planner_restore_task"
              ? "restored"
              : "trashed",
        cmd === "planner_reopen_task"
          ? "Reopened task"
          : cmd === "planner_archive_task"
            ? "Archived task"
            : cmd === "planner_restore_task"
              ? "Restored task"
              : "Trashed task",
      );
      plannerChanged([task.id]);
      return plannerTaskCopy(task);
    }
  },
  plannerArchiveTask: async (id, expectedRevision, generation) => {
    checkGeneration(generation);
    const a: Record<string, unknown> = { id, expectedRevision };
    const cmd: string = "planner_archive_task";
    {
      const task = plannerTasks.find((item) => item.id === a.id);
      if (!task) throw err("not_found", "Planner task not found");
      plannerConflict(task, Number(a.expectedRevision));
      const at = plannerNow();
      if (cmd === "planner_reopen_task") {
        task.status = "new";
        task.completed_at = null;
      } else if (cmd === "planner_archive_task") task.archived_at ??= at;
      else if (cmd === "planner_restore_task") {
        task.archived_at = null;
        task.trashed_at = null;
      } else {
        if (!task.archived_at) throw err("invalid", "Archive a task before moving it to Trash");
        task.trashed_at = at;
      }
      task.updated_at = at;
      task.revision++;
      plannerRecord(
        "task",
        task.id,
        cmd === "planner_reopen_task"
          ? "reopened"
          : cmd === "planner_archive_task"
            ? "archived"
            : cmd === "planner_restore_task"
              ? "restored"
              : "trashed",
        cmd === "planner_reopen_task"
          ? "Reopened task"
          : cmd === "planner_archive_task"
            ? "Archived task"
            : cmd === "planner_restore_task"
              ? "Restored task"
              : "Trashed task",
      );
      const unblocked = mockUnblock([task.id, ...mockDescendants(task.id)], `"${task.title}" was archived`, at);
      plannerChanged([task.id, ...unblocked]);
      return plannerTaskCopy(task);
    }
  },
  plannerSetTaskReminder: async (id, expectedRevision, remindAt, generation) => {
    checkGeneration(generation);
    const remind_at = mockRemindAt(remindAt);
    const task = plannerTasks.find((item) => item.id === id);
    if (!task) throw err("not_found", "Planner task not found");
    plannerConflict(task, expectedRevision);
    mockEnsureEditable(task.id);
    task.remind_at = remind_at;
    task.revision++;
    task.updated_at = plannerNow();
    plannerRecord(
      "task",
      task.id,
      "updated",
      remind_at
        ? `Set a reminder on task "${task.title}" for ${remind_at}`
        : `Removed the reminder from task "${task.title}"`,
    );
    plannerChanged([task.id]);
    return plannerTaskCopy(task);
  },
  plannerSetTodoReminder: async (id, expectedRevision, remindAt, generation) => {
    checkGeneration(generation);
    const remind_at = mockRemindAt(remindAt);
    const todo = plannerTodos.find((item) => item.id === id);
    if (!todo) throw err("not_found", "Planner to-do not found");
    plannerConflict(todo, expectedRevision);
    todo.remind_at = remind_at;
    todo.revision++;
    todo.updated_at = plannerNow();
    plannerChanged([todo.id]);
    return { ...todo };
  },
  plannerTodos: async (generation) => {
    checkGeneration(generation);
    return [...plannerTodos]
      .sort((x, y) => x.position - y.position || x.created_at.localeCompare(y.created_at))
      .map((todo) => ({ ...todo }));
  },
  plannerCreateTodo: async (input, generation) => {
    checkGeneration(generation);
    const title = input.title?.trim() ?? "",
      taskId = input.task_id ?? null;
    if (taskId && title) throw err("invalid", "A to-do has either its own text or a task, not both");
    if (!taskId && !title) throw err("invalid", "To-do title cannot be empty");
    if (taskId) {
      if (!plannerTasks.some((task) => task.id === taskId)) throw err("not_found", "Planner task not found");
      if (mockTaskHidden(taskId))
        throw err("invalid", "Cannot add an archived or deleted task to the to-do list; restore it first");
      if (plannerTodos.some((todo) => todo.task_id === taskId))
        throw err("invalid", "This task is already in the to-do list");
    }
    const sectionId = input.section_id ?? null;
    if (sectionId && !plannerTodoSections.some((section) => section.id === sectionId))
      throw err("not_found", `planner todo_section/${sectionId}`);
    const at = plannerNow(),
      todo: PlannerTodo = {
        id: nextPlannerId("todo"),
        title,
        task_id: taskId,
        position: Math.max(0, ...plannerTodos.map((item) => item.position)) + 1024,
        revision: 1,
        created_at: at,
        updated_at: at,
        completed_at: null,
        remind_at: null,
        section_id: sectionId,
      };
    plannerTodos.push(todo);
    plannerChanged([todo.id]);
    return { ...todo };
  },
  plannerUpdateTodo: async (id, input, generation) => {
    checkGeneration(generation);
    const todo = plannerTodos.find((item) => item.id === id);
    if (!todo) throw err("not_found", "Planner to-do not found");
    plannerConflict(todo, input.expected_revision);
    if (typeof input.title === "string") {
      if (todo.task_id) throw err("invalid", "A task's to-do shows the task's title; rename the task instead");
      if (!input.title.trim()) throw err("invalid", "To-do title cannot be empty");
      todo.title = input.title.trim();
    }
    const at = plannerNow();
    if (input.done === true) todo.completed_at ??= at;
    if (input.done === false) todo.completed_at = null;
    todo.revision++;
    todo.updated_at = at;
    plannerChanged([todo.id]);
    return { ...todo };
  },
  plannerMoveTodo: async (id, expectedRevision, beforeId, sectionId, generation) => {
    checkGeneration(generation);
    const todo = plannerTodos.find((item) => item.id === id);
    if (!todo) throw err("not_found", "Planner to-do not found");
    plannerConflict(todo, expectedRevision);
    if (sectionId && !plannerTodoSections.some((section) => section.id === sectionId))
      throw err("not_found", `planner todo_section/${sectionId}`);
    const sectionChanged = todo.section_id !== sectionId;
    const list = (await mockCommands.plannerTodos(generation)).filter((item) => item.id !== id),
      index =
        beforeId === null
          ? list.length
          : beforeId === id
            ? plannerTodos.findIndex((item) => item.id === id)
            : list.findIndex((item) => item.id === beforeId);
    if (index < 0) throw err("not_found", "Planner to-do not found");
    todo.section_id = sectionId;
    list.splice(Math.min(index, list.length), 0, todo);
    const at = plannerNow();
    list.forEach((item, pos) => {
      const stored = plannerTodos.find((entry) => entry.id === item.id)!;
      const nextPos = (pos + 1) * 1024;
      if (stored.position !== nextPos || (stored.id === id && sectionChanged)) {
        stored.position = nextPos;
        stored.revision++;
        stored.updated_at = at;
      }
    });
    plannerChanged([id]);
    return mockCommands.plannerTodos(generation);
  },
  plannerTodoSections: async (generation) => {
    checkGeneration(generation);
    return [...plannerTodoSections]
      .sort((x, y) => x.position - y.position || x.created_at.localeCompare(y.created_at))
      .map((section) => ({ ...section }));
  },
  plannerCreateTodoSection: async (title, generation) => {
    checkGeneration(generation);
    const trimmed = title.trim();
    if (!trimmed) throw err("invalid", "To-do section title cannot be empty");
    const at = plannerNow(),
      section: PlannerTodoSection = {
        id: nextPlannerId("todo_section"),
        title: trimmed,
        position: Math.max(0, ...plannerTodoSections.map((item) => item.position)) + 1024,
        revision: 1,
        created_at: at,
        updated_at: at,
      };
    plannerTodoSections.push(section);
    plannerChanged([section.id]);
    return { ...section };
  },
  plannerUpdateTodoSection: async (id, expectedRevision, title, generation) => {
    checkGeneration(generation);
    const section = plannerTodoSections.find((item) => item.id === id);
    if (!section) throw err("not_found", `planner todo_section/${id}`);
    plannerConflict(section, expectedRevision);
    const trimmed = title.trim();
    if (!trimmed) throw err("invalid", "To-do section title cannot be empty");
    section.title = trimmed;
    section.revision++;
    section.updated_at = plannerNow();
    plannerChanged([id]);
    return { ...section };
  },
  plannerMoveTodoSection: async (id, expectedRevision, beforeId, generation) => {
    checkGeneration(generation);
    const section = plannerTodoSections.find((item) => item.id === id);
    if (!section) throw err("not_found", `planner todo_section/${id}`);
    plannerConflict(section, expectedRevision);
    if (beforeId === id) return mockCommands.plannerTodoSections(generation);
    const list = (await mockCommands.plannerTodoSections(generation)).filter((item) => item.id !== id),
      index = beforeId === null ? list.length : list.findIndex((item) => item.id === beforeId);
    if (index < 0) throw err("not_found", `planner todo_section/${beforeId}`);
    list.splice(index, 0, section);
    const at = plannerNow();
    list.forEach((item, pos) => {
      const stored = plannerTodoSections.find((entry) => entry.id === item.id)!;
      const nextPos = (pos + 1) * 1024;
      if (stored.position !== nextPos) {
        stored.position = nextPos;
        stored.revision++;
        stored.updated_at = at;
      }
    });
    plannerChanged([id]);
    return mockCommands.plannerTodoSections(generation);
  },
  plannerDeleteTodoSection: async (id, expectedRevision, generation) => {
    checkGeneration(generation);
    const index = plannerTodoSections.findIndex((item) => item.id === id);
    if (index < 0) throw err("not_found", `planner todo_section/${id}`);
    plannerConflict(plannerTodoSections[index], expectedRevision);
    const at = plannerNow();
    for (const todo of plannerTodos) {
      if (todo.section_id === id) {
        todo.section_id = null;
        todo.revision++;
        todo.updated_at = at;
      }
    }
    plannerTodoSections.splice(index, 1);
    plannerChanged([id]);
    return null;
  },
  plannerDeleteTodo: async (id, expectedRevision, generation) => {
    checkGeneration(generation);
    const index = plannerTodos.findIndex((item) => item.id === id);
    if (index < 0) throw err("not_found", "Planner to-do not found");
    plannerConflict(plannerTodos[index], expectedRevision);
    plannerTodos.splice(index, 1);
    plannerChanged([id]);
    return null;
  },
  plannerClearCompletedTodos: async (generation) => {
    checkGeneration(generation);
    const before = plannerTodos.length;
    for (let index = plannerTodos.length - 1; index >= 0; index--)
      if (plannerTodos[index].completed_at) plannerTodos.splice(index, 1);
    if (before !== plannerTodos.length) plannerChanged([]);
    return before - plannerTodos.length;
  },
  plannerRestoreTask: async (id, expectedRevision, generation) => {
    checkGeneration(generation);
    const a: Record<string, unknown> = { id, expectedRevision };
    const cmd: string = "planner_restore_task";
    {
      const task = plannerTasks.find((item) => item.id === a.id);
      if (!task) throw err("not_found", "Planner task not found");
      plannerConflict(task, Number(a.expectedRevision));
      const at = plannerNow();
      if (cmd === "planner_reopen_task") {
        task.status = "new";
        task.completed_at = null;
      } else if (cmd === "planner_archive_task") task.archived_at ??= at;
      else if (cmd === "planner_restore_task") {
        task.archived_at = null;
        task.trashed_at = null;
      } else {
        if (!task.archived_at) throw err("invalid", "Archive a task before moving it to Trash");
        task.trashed_at = at;
      }
      task.updated_at = at;
      task.revision++;
      plannerRecord(
        "task",
        task.id,
        cmd === "planner_reopen_task"
          ? "reopened"
          : cmd === "planner_archive_task"
            ? "archived"
            : cmd === "planner_restore_task"
              ? "restored"
              : "trashed",
        cmd === "planner_reopen_task"
          ? "Reopened task"
          : cmd === "planner_archive_task"
            ? "Archived task"
            : cmd === "planner_restore_task"
              ? "Restored task"
              : "Trashed task",
      );
      plannerChanged([task.id]);
      return plannerTaskCopy(task);
    }
  },
  plannerTrashTask: async (id, expectedRevision, generation) => {
    checkGeneration(generation);
    const a: Record<string, unknown> = { id, expectedRevision };
    const cmd: string = "planner_trash_task";
    {
      const task = plannerTasks.find((item) => item.id === a.id);
      if (!task) throw err("not_found", "Planner task not found");
      plannerConflict(task, Number(a.expectedRevision));
      const at = plannerNow();
      if (cmd === "planner_reopen_task") {
        task.status = "new";
        task.completed_at = null;
      } else if (cmd === "planner_archive_task") task.archived_at ??= at;
      else if (cmd === "planner_restore_task") {
        task.archived_at = null;
        task.trashed_at = null;
      } else {
        if (!task.archived_at) throw err("invalid", "Archive a task before moving it to Trash");
        task.trashed_at = at;
      }
      task.updated_at = at;
      task.revision++;
      plannerRecord(
        "task",
        task.id,
        cmd === "planner_reopen_task"
          ? "reopened"
          : cmd === "planner_archive_task"
            ? "archived"
            : cmd === "planner_restore_task"
              ? "restored"
              : "trashed",
        cmd === "planner_reopen_task"
          ? "Reopened task"
          : cmd === "planner_archive_task"
            ? "Archived task"
            : cmd === "planner_restore_task"
              ? "Restored task"
              : "Trashed task",
      );
      const unblocked = mockUnblock([task.id, ...mockDescendants(task.id)], `"${task.title}" was moved to Trash`, at);
      plannerChanged([task.id, ...unblocked]);
      return plannerTaskCopy(task);
    }
  },
  plannerTaskSpans: async (generation) => {
    checkGeneration(generation);
    // Like core's task_spans: each planned session on the days of its own timezone (an all-day end and a
    // timed end at local midnight are exclusive), trashed tasks left out.
    const zoneDay = (instant: number, zone: string) =>
      new Intl.DateTimeFormat("en-CA", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" }).format(
        new Date(instant),
      );
    const spans = new Map<string, TaskSpan>();
    for (const session of plannerWorkSessions) {
      if (session.state !== "planned") continue;
      if (plannerTasks.find((task) => task.id === session.task_id)?.trashed_at !== null) continue;
      let first: string, last: string;
      if (session.all_day) {
        first = session.start_value;
        last = plusDays(session.end_value, -1);
        if (last < first) last = first;
      } else {
        const from = Date.parse(session.start_value),
          to = Date.parse(session.end_value);
        first = zoneDay(from, session.timezone);
        last = zoneDay(to > from ? to - 1 : to, session.timezone);
      }
      const span = spans.get(session.task_id);
      if (!span)
        spans.set(session.task_id, { task_id: session.task_id, first_day: first, last_day: last, sessions: 1 });
      else {
        if (first < span.first_day) span.first_day = first;
        if (last > span.last_day) span.last_day = last;
        span.sessions += 1;
      }
    }
    return [...spans.values()].sort((a, b) => (a.task_id < b.task_id ? -1 : a.task_id > b.task_id ? 1 : 0));
  },
  plannerWorkSessions: async (taskId, includeCancelled, generation) => {
    checkGeneration(generation);
    const a: Record<string, unknown> = { taskId, includeCancelled };
    return plannerWorkSessions
      .filter(
        (session) =>
          (!a.taskId || session.task_id === a.taskId) && (a.includeCancelled || session.state !== "cancelled"),
      )
      .map((session) => ({ ...session }));
  },
  plannerCreateWorkSession: async (input, generation) => {
    checkGeneration(generation);
    const a: Record<string, unknown> = { input };
    {
      const input = a.input as CreatePlannerWorkSession,
        task = plannerTasks.find((item) => item.id === input.task_id);
      const range = mockRange(input.all_day, input.start_value, input.end_value, input.timezone, false);
      if (!task) throw err("not_found", "Planner task not found");
      if (task.status === "done" || task.archived_at || task.trashed_at)
        throw err("invalid", "work sessions can only be added to active incomplete tasks");
      if (mockTaskHidden(task.id))
        throw err(
          "invalid",
          "work sessions can't be added to a task whose parent task or epic is archived or trashed; restore it first",
        );
      const at = plannerNow(),
        session: PlannerWorkSession = {
          id: nextPlannerId("session"),
          task_id: input.task_id,
          all_day: input.all_day,
          ...range,
          state: "planned",
          revision: 1,
          created_at: at,
          updated_at: at,
        };
      plannerWorkSessions.push(session);
      plannerChanged([session.id, session.task_id]);
      return { ...session };
    }
  },
  plannerUpdateWorkSession: async (id, input, generation) => {
    checkGeneration(generation);
    const a: Record<string, unknown> = { id, input };
    {
      const session = plannerWorkSessions.find((item) => item.id === a.id);
      if (!session) throw err("not_found", "Planner work session not found");
      const input = a.input as UpdatePlannerWorkSession;
      plannerConflict(session, input.expected_revision);
      const range = mockRange(input.all_day, input.start_value, input.end_value, input.timezone, false);
      if (session.state === "cancelled") throw err("invalid", "A cancelled work session cannot be moved or resized");
      if (mockTaskHidden(session.task_id))
        throw err(
          "invalid",
          "a work session can't be moved or resized while its task, a parent task or its epic is archived or trashed; restore it first",
        );
      Object.assign(session, {
        all_day: input.all_day,
        ...range,
        revision: session.revision + 1,
        updated_at: plannerNow(),
      });
      plannerChanged([session.id, session.task_id]);
      return { ...session };
    }
  },
  plannerCancelWorkSession: async (id, expectedRevision, generation) => {
    checkGeneration(generation);
    const a: Record<string, unknown> = { id, expectedRevision };
    {
      const session = plannerWorkSessions.find((item) => item.id === a.id);
      if (!session) throw err("not_found", "Planner work session not found");
      plannerConflict(session, Number(a.expectedRevision));
      session.state = "cancelled";
      session.revision++;
      session.updated_at = plannerNow();
      plannerChanged([session.id, session.task_id]);
      return { ...session };
    }
  },
  plannerCalendarRange: async (from, to, generation) => {
    checkGeneration(generation);
    const a: Record<string, unknown> = { from, to };
    {
      const from = String(a.from),
        to = String(a.to),
        roots = plannerEvents.filter((event) => !event.series_id && !event.archived_at && !event.trashed_at),
        events = roots.flatMap((event) => mockEventOccurrences(event, from, to));
      const sessions = plannerWorkSessions
        .filter(
          (session) =>
            session.state === "planned" && isoDay(session.start_value) <= to && isoDay(session.end_value) >= from,
        )
        .flatMap((session) => {
          const task = plannerTasks.find((item) => item.id === session.task_id);
          if (!task || task.archived_at || task.trashed_at) return [];
          return [
            {
              session: { ...session },
              task_title: task.title,
              task_status: task.status,
              epic_id: task.epic_id,
              color: plannerEpics.find((epic) => epic.id === task.epic_id)?.color ?? null,
            },
          ];
        });
      const due_markers = plannerTasks
        .filter(
          (task) =>
            task.due_date && task.due_date >= from && task.due_date <= to && !task.archived_at && !task.trashed_at,
        )
        .map((task) => ({
          task_id: task.id,
          title: task.title,
          date: task.due_date!,
          status: task.status,
          epic_id: task.epic_id,
          color: plannerEpics.find((epic) => epic.id === task.epic_id)?.color ?? null,
        }));
      const unscheduled_tasks = plannerTasks
        .filter((task) => task.status !== "done" && !task.archived_at && !task.trashed_at)
        .map(plannerTaskCopy);
      const workload = [];
      for (let day = from; day <= to; day = plusDays(day, 1)) {
        let minutes = 0;
        for (const item of sessions)
          if (isoDay(item.session.start_value) === day)
            minutes += item.session.all_day
              ? (plannerTasks.find((task) => task.id === item.session.task_id)?.estimate_minutes ?? 60)
              : Math.max(0, (Date.parse(item.session.end_value) - Date.parse(item.session.start_value)) / 60000);
        workload.push({ date: day, minutes });
      }
      return { from, to, events, work_sessions: sessions, due_markers, unscheduled_tasks, workload };
    }
  },
  plannerEvents: async (includeArchived, includeTrashed, generation) => {
    checkGeneration(generation);
    const a: Record<string, unknown> = { includeArchived, includeTrashed };
    return plannerEvents
      .filter(
        (event) =>
          !event.series_id &&
          (a.includeArchived || !event.archived_at || event.trashed_at) &&
          (a.includeTrashed || !event.trashed_at),
      )
      .map((event) => structuredClone(event));
  },
  plannerCreateEvent: async (input, generation) => {
    checkGeneration(generation);
    const a: Record<string, unknown> = { input };
    {
      const input = a.input as CreatePlannerEvent,
        title = input.title.trim();
      if (!title) throw err("invalid", "Event title cannot be empty");
      const at = plannerNow(),
        event: PlannerEvent = {
          ...eventFields(structuredClone(input)),
          id: nextPlannerId("event"),
          series_id: null,
          title,
          revision: 1,
          created_at: at,
          updated_at: at,
          archived_at: null,
          trashed_at: null,
        };
      plannerEvents.push(event);
      plannerRecord("event", event.id, "created", "Created event");
      plannerChanged([event.id]);
      return structuredClone(event);
    }
  },
  plannerUpdateEvent: async (id, input, generation) => {
    checkGeneration(generation);
    const a: Record<string, unknown> = { id, input };
    {
      const event = plannerEvents.find((item) => item.id === a.id);
      if (!event) throw err("not_found", "Planner event not found");
      const input = a.input as UpdatePlannerEvent;
      plannerConflict(event, input.expected_revision);
      if (!input.title.trim()) throw err("invalid", "Event title cannot be empty");
      const range = mockRange(input.all_day, input.start_value, input.end_value, input.timezone, true);
      Object.assign(event, structuredClone(input), range, {
        title: input.title.trim(),
        revision: event.revision + 1,
        updated_at: plannerNow(),
      });
      plannerRecord("event", event.id, "updated", "Updated event");
      plannerChanged([event.id]);
      return structuredClone(event);
    }
  },
  plannerArchiveEvent: async (id, expectedRevision, generation) => {
    checkGeneration(generation);
    const a: Record<string, unknown> = { id, expectedRevision };
    const cmd: string = "planner_archive_event";
    {
      const event = plannerEvents.find((item) => item.id === a.id);
      if (!event) throw err("not_found", "Planner event not found");
      plannerConflict(event, Number(a.expectedRevision));
      const at = plannerNow();
      if (cmd === "planner_archive_event") event.archived_at ??= at;
      else if (cmd === "planner_restore_event") {
        event.archived_at = null;
        event.trashed_at = null;
      } else {
        if (!event.archived_at) throw err("invalid", "Archive an event before moving it to Trash");
        event.trashed_at = at;
      }
      event.revision++;
      event.updated_at = at;
      plannerRecord(
        "event",
        event.id,
        cmd === "planner_archive_event" ? "archived" : cmd === "planner_restore_event" ? "restored" : "trashed",
        cmd === "planner_archive_event"
          ? "Archived event"
          : cmd === "planner_restore_event"
            ? "Restored event"
            : "Trashed event",
      );
      plannerChanged([event.id]);
      return structuredClone(event);
    }
  },
  plannerRestoreEvent: async (id, expectedRevision, generation) => {
    checkGeneration(generation);
    const a: Record<string, unknown> = { id, expectedRevision };
    const cmd: string = "planner_restore_event";
    {
      const event = plannerEvents.find((item) => item.id === a.id);
      if (!event) throw err("not_found", "Planner event not found");
      plannerConflict(event, Number(a.expectedRevision));
      const at = plannerNow();
      if (cmd === "planner_archive_event") event.archived_at ??= at;
      else if (cmd === "planner_restore_event") {
        event.archived_at = null;
        event.trashed_at = null;
      } else {
        if (!event.archived_at) throw err("invalid", "Archive an event before moving it to Trash");
        event.trashed_at = at;
      }
      event.revision++;
      event.updated_at = at;
      plannerRecord(
        "event",
        event.id,
        cmd === "planner_archive_event" ? "archived" : cmd === "planner_restore_event" ? "restored" : "trashed",
        cmd === "planner_archive_event"
          ? "Archived event"
          : cmd === "planner_restore_event"
            ? "Restored event"
            : "Trashed event",
      );
      plannerChanged([event.id]);
      return structuredClone(event);
    }
  },
  plannerTrashEvent: async (id, expectedRevision, generation) => {
    checkGeneration(generation);
    const a: Record<string, unknown> = { id, expectedRevision };
    const cmd: string = "planner_trash_event";
    {
      const event = plannerEvents.find((item) => item.id === a.id);
      if (!event) throw err("not_found", "Planner event not found");
      plannerConflict(event, Number(a.expectedRevision));
      const at = plannerNow();
      if (cmd === "planner_archive_event") event.archived_at ??= at;
      else if (cmd === "planner_restore_event") {
        event.archived_at = null;
        event.trashed_at = null;
      } else {
        if (!event.archived_at) throw err("invalid", "Archive an event before moving it to Trash");
        event.trashed_at = at;
      }
      event.revision++;
      event.updated_at = at;
      plannerRecord(
        "event",
        event.id,
        cmd === "planner_archive_event" ? "archived" : cmd === "planner_restore_event" ? "restored" : "trashed",
        cmd === "planner_archive_event"
          ? "Archived event"
          : cmd === "planner_restore_event"
            ? "Restored event"
            : "Trashed event",
      );
      plannerChanged([event.id]);
      return structuredClone(event);
    }
  },
  plannerCancelEventOccurrence: async (seriesId, expectedRevision, occurrenceKey, generation) => {
    checkGeneration(generation);
    const a: Record<string, unknown> = { seriesId, expectedRevision, occurrenceKey };
    {
      const event = plannerEvents.find((item) => item.id === a.seriesId);
      if (!event) throw err("not_found", "Planner event not found");
      plannerConflict(event, Number(a.expectedRevision));
      plannerEventExceptions.set(`${event.id}:${a.occurrenceKey}`, { action: "cancelled", replacement: null });
      event.revision++;
      event.updated_at = plannerNow();
      plannerChanged([event.id]);
      return structuredClone(event);
    }
  },
  plannerReplaceEventOccurrence: async (seriesId, expectedRevision, occurrenceKey, input, generation) => {
    checkGeneration(generation);
    const a: Record<string, unknown> = { seriesId, expectedRevision, occurrenceKey, input };
    {
      const event = plannerEvents.find((item) => item.id === a.seriesId);
      if (!event) throw err("not_found", "Planner event not found");
      plannerConflict(event, Number(a.expectedRevision));
      const input = a.input as CreatePlannerEvent,
        at = plannerNow(),
        replacement: PlannerEvent = {
          ...eventFields(structuredClone(input)),
          id: nextPlannerId("event"),
          series_id: event.id,
          recurrence_rule: null,
          revision: 1,
          created_at: at,
          updated_at: at,
          archived_at: null,
          trashed_at: null,
        };
      plannerEvents.push(replacement);
      plannerEventExceptions.set(`${event.id}:${a.occurrenceKey}`, { action: "replaced", replacement: replacement.id });
      event.revision++;
      event.updated_at = at;
      plannerChanged([event.id, replacement.id]);
      return structuredClone(replacement);
    }
  },
  plannerIcalPreview: async (sourceKind, content, fallbackTimezone, generation) => {
    checkGeneration(generation);
    const a: Record<string, unknown> = { sourceKind, content, fallbackTimezone };
    return mockIcalPreview(String(a.content), String(a.sourceKind));
  },
  plannerIcalImport: async (preview, selectedKeys, allowDuplicates, generation) => {
    checkGeneration(generation);
    const a: Record<string, unknown> = { preview, selectedKeys, allowDuplicates };
    {
      const preview = a.preview as IcalImportPreview,
        selected = new Set(a.selectedKeys as string[]),
        known = new Set(preview.candidates.map((item) => item.key));
      for (const key of selected)
        if (!known.has(key)) throw err("invalid", "iCalendar selection contains an unknown event");
      const imported_event_ids: string[] = [],
        skipped_duplicates: string[] = [];
      for (const candidate of preview.candidates.filter((item) => selected.has(item.key))) {
        const fingerprint = `${preview.source_kind}:${candidate.key}`;
        if (importedIcal.has(fingerprint) && !a.allowDuplicates) {
          skipped_duplicates.push(candidate.key);
          continue;
        }
        const at = plannerNow(),
          event: PlannerEvent = {
            ...eventFields(structuredClone(candidate.event)),
            id: nextPlannerId("event"),
            series_id: null,
            revision: 1,
            created_at: at,
            updated_at: at,
            archived_at: null,
            trashed_at: null,
          };
        plannerEvents.push(event);
        importedIcal.add(fingerprint);
        imported_event_ids.push(event.id);
      }
      if (imported_event_ids.length) plannerChanged(imported_event_ids);
      return { planner_revision: plannerRevision, imported_event_ids, skipped_duplicates };
    }
  },
  plannerIcalExport: async (generation) => {
    checkGeneration(generation);
    return `BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Mosaic//Planner//EN\r\n${plannerEvents
      .filter((item) => !item.series_id && !item.archived_at && !item.trashed_at)
      .map(
        (item) =>
          `BEGIN:VEVENT\r\nUID:mosaic-${item.id}@local\r\nSUMMARY:${item.title}\r\nDTSTART${item.all_day ? ";VALUE=DATE" : ""}:${item.all_day ? item.start_value.replaceAll("-", "") : item.start_value.replaceAll(/[-:]/g, "").replace(".000", "")}\r\nDTEND${item.all_day ? ";VALUE=DATE" : ""}:${item.all_day ? item.end_value.replaceAll("-", "") : item.end_value.replaceAll(/[-:]/g, "").replace(".000", "")}\r\nEND:VEVENT\r\n`,
      )
      .join("")}END:VCALENDAR\r\n`;
  },
  plannerIcalExportFile: async (path, generation) => {
    checkGeneration(generation);
    const a: Record<string, unknown> = { path };
    return String(a.path);
  },
  plannerExport: async (format, generation) => {
    checkGeneration(generation);
    const a: Record<string, unknown> = { format };
    if (a.format === "json")
      return `${JSON.stringify(
        {
          format_version: 2,
          exported_at: plannerNow(),
          summary: await mockInvoke("planner_summary", {}),
          epics: plannerEpics,
          tasks: plannerTasks,
          work_sessions: plannerWorkSessions,
          events: plannerEvents,
          event_exceptions: [...plannerEventExceptions].map(([key, exception]) => ({
            series_id: key.slice(0, key.indexOf(":")),
            occurrence_key: key.slice(key.indexOf(":") + 1),
            action: exception.action,
            replacement_event_id: exception.replacement,
          })),
          todos: plannerTodos,
          todo_sections: plannerTodoSections,
          activity: plannerActivities,
        },
        null,
        2,
      )}\n`;
    if (a.format === "csv")
      return (
        "entity_type,id,parent_id,epic_id,status,title,start,end,due_date,estimate_minutes,archived_at,trashed_at,remind_at\r\n" +
        plannerTasks
          .map(
            (item) =>
              `"task","${item.id}","${item.parent_id ?? ""}","${item.epic_id ?? ""}","${item.status}","${(/^[=+\-@\t\r]/.test(item.title) ? `'${item.title}` : item.title).replaceAll('"', '""')}","","","${item.due_date ?? ""}","${item.estimate_minutes ?? ""}","${item.archived_at ?? ""}","${item.trashed_at ?? ""}","${item.remind_at ?? ""}"`,
          )
          .join("\r\n") +
        "\r\n"
      );
    throw err("invalid", "planner export must be JSON or CSV");
  },
  plannerExportFile: async (format, path, generation) => {
    checkGeneration(generation);
    const a: Record<string, unknown> = { format, path };
    return String(a.path);
  },
  plannerRestoreBackup: async (path, generation) => {
    checkGeneration(generation);
    const a: Record<string, unknown> = { path };
    return `${String(a.path)}/.mosaic/planner.sqlite3`;
  },
  calendarSubscriptions: async () => {
    return structuredClone(mockCalendarSubscriptions);
  },
  addCalendarSubscription: async (name, url, color, refreshMinutes) => {
    const a: Record<string, unknown> = { name, url, color, refreshMinutes };
    {
      const name = String(a.name).trim(),
        url = String(a.url);
      if (!name || !/^https?:\/\/|^webcal:\/\//i.test(url))
        throw err("invalid", "subscription name and HTTPS or webcal URL are required");
      const item: CalendarSubscription = {
        id: nextPlannerId("subscription"),
        name,
        color: String(a.color),
        source_color: null,
        visible: true,
        refresh_minutes: Number(a.refreshMinutes),
        last_success: new Date().toISOString(),
        last_error: null,
        has_cache: true,
      };
      mockCalendarSubscriptions.push(item);
      return structuredClone(item);
    }
  },
  updateCalendarSubscription: async (id, name, color, visible, refreshMinutes, url) => {
    const a: Record<string, unknown> = { id, name, color, visible, refreshMinutes, url };
    {
      const item = mockCalendarSubscriptions.find((value) => value.id === a.id);
      if (!item) throw err("not_found", "Calendar subscription not found");
      if (
        !String(name).trim() ||
        Number(refreshMinutes) < 5 ||
        (url?.trim() && !/^(https|webcal):\/\//i.test(url.trim()))
      )
        throw err("invalid", "Invalid calendar subscription settings");
      Object.assign(item, {
        name: String(a.name),
        color: String(a.color),
        visible: Boolean(a.visible),
        refresh_minutes: Number(a.refreshMinutes),
      });
      if (url?.trim()) Object.assign(item, { has_cache: false, last_success: null, last_error: null });
      return structuredClone(item);
    }
  },
  removeCalendarSubscription: async (id) => {
    const a: Record<string, unknown> = { id };
    {
      const index = mockCalendarSubscriptions.findIndex((value) => value.id === a.id);
      if (index < 0) throw err("not_found", "Calendar subscription not found");
      mockCalendarSubscriptions.splice(index, 1);
      return null;
    }
  },
  refreshCalendarSubscriptions: async (_force) => {
    for (const item of mockCalendarSubscriptions) {
      item.last_success = new Date().toISOString();
      item.last_error = null;
    }
    return structuredClone(mockCalendarSubscriptions);
  },
  calendarOverlayRange: async (from, to, timezone) => {
    const a: Record<string, unknown> = { from, to, timezone };
    return {
      subscriptions: structuredClone(mockCalendarSubscriptions),
      occurrences: mockOverlayRange(String(a.from), String(a.to)),
    };
  },
  agents: async () => {
    return mockAgents();
  },
  mirrorAgents: async (generation) => {
    checkGeneration(generation);
    return { written: [], removed: [], skipped: [] };
  },
  chatCheck: async () => {
    return { path: "/mock/claude", version: "mock" };
  },
  chatSend: async (message, session, context, active, agent, selectionPath, selectionText, model) => {
    const a: Record<string, unknown> = {
      message,
      session,
      context,
      active,
      agent,
      selectionPath,
      selectionText,
      model,
    };
    {
      // A canned answer, streamed, for trying the chat panel in the browser.
      const run = ++chatRuns;
      const target = (a.context as string[])[0] ?? "Ideas.md";
      const steps: unknown[] = [
        { kind: "started", session_id: "mock-session", mosaic: true },
        { kind: "tool", id: "t1", summary: `Read ${target.replace(/\.md$/, "")}`, path: target, writes: false },
        { kind: "tool_done", id: "t1", error: null, review: null },
        {
          kind: "text",
          text: a.agent
            ? `Running the **${a.agent}** agent.`
            : `You asked: *${String(a.message).slice(0, 80)}*.${a.selectionText ? " I also received the selected text." : ""}${a.model ? ` Model: ${a.model}.` : ""}`,
        },
        { kind: "tool", id: "t2", summary: "Edited Ideas", path: "Ideas.md", writes: true },
        { kind: "tool_done", id: "t2", error: null, review: null },
        { kind: "text", text: "Done: I added a line to [[Ideas]].\n\n- one\n- two" },
        { kind: "done", session_id: "mock-session", cost_usd: 0.0123, error: null },
      ];
      steps.forEach((event, i) => setTimeout(() => emit("chat-event", { run, event }), 250 * (i + 1)));
      return run;
    }
  },
  chatStop: async (_run) => {
    return null;
  },
  tesseraStatus: async (generation) => {
    checkWorkflowGeneration(generation);
    return {
      paused: tesseraPaused,
      max_chain_depth: tesseraMaxDepth,
      max_run_minutes: tesseraMaxMinutes,
      notice: tesseraNotice,
      agents: mockAgents().map((a) => ({
        name: a.name,
        title: a.title,
        schedule: a.schedule,
        on: a.on,
        model: a.model,
        paused: tesseraPausedAgents.includes(a.name),
        running: workflowRunning(a.name),
        queued: tesseraRuns.filter((r) => r.agent === a.name && r.status === "queued").length,
        error: a.definition_error ?? null,
      })),
      // A copy, as over IPC: a run that changes later mustn't change in a status already read. Like
      // `tessera_status`, without transcripts but with each run's failed tool calls.
      runs: structuredClone(tesseraRuns).map((run) => ({
        ...run,
        warnings: (run.transcript?.events ?? []).filter((e) => e.kind === "tool_done" && e.error).length,
        transcript: { events: [], truncated: false },
      })),
    };
  },
  tesseraRun: async (name, reply, generation) => {
    checkWorkflowGeneration(generation);
    const a: Record<string, unknown> = { name };
    {
      const agent = mockAgents().find((agent) => agent.name === a.name);
      if (!agent) throw err("not_found", "Agent not found");
      if (workflowRunning(agent.name)) throw err("invalid", `${agent.title} is already running`);
      const id = ++chatRuns;
      tesseraRuns.unshift({
        id,
        agent: agent.name,
        title: agent.title,
        started: Math.floor(Date.now() / 1000),
        finished: Math.floor(Date.now() / 1000),
        late: false,
        status: "done",
        answer: "Mock run completed. No files were changed.",
        transcript: {
          truncated: false,
          events: [
            { kind: "text", text: "I'll read [[Ideas]] first." },
            { kind: "tool", id: "workflow-read", summary: "Read Ideas", path: "Ideas.md", writes: false },
            { kind: "tool_done", id: "workflow-read", error: null, review: null },
            { kind: "text", text: "**Mock run completed.** No files were changed." },
          ],
        },
        error: null,
        proposals: 0,
        changes: [],
        changed_paths: [],
        proposal_ids: [],
        reply: reply ?? null,
      });
      emit("tessera-changed", {});
      return id;
    }
  },
  tesseraRunOn: async (name, chosen, reply, generation) => {
    checkWorkflowGeneration(generation);
    const agent = mockAgents().find((agent) => agent.name === name);
    if (!agent) throw err("not_found", "Agent not found");
    checkRunOn(agent, chosen);
    const subject = checkSubject(chosen);
    const same = (other: RunSubject) =>
      subject.kind === "task" && other.kind === "task"
        ? subject.id === other.id
        : JSON.stringify(subject) === JSON.stringify(other);
    const waiting = tesseraRuns.filter((r) => r.status === "queued");
    if (waiting.some((r) => r.agent === name && r.reply === reply && same(waitingSubjects.get(r.id)!)))
      throw err("invalid", "This is already waiting.");
    const id = ++chatRuns;
    const title = subject.kind === "task" ? subject.title! : subject.path.split("/").pop()!.replace(/\.md$/, "");
    const on = { note: "On", selection: "On selected text in", task: "On task" }[subject.kind];
    waitingSubjects.set(id, subject);
    tesseraRuns.unshift({
      id,
      agent: agent.name,
      title: agent.title,
      started: nowSeconds(),
      finished: null,
      late: false,
      status: "queued",
      trigger: `${on} ${title}`,
      chain_id: `run-${id}`,
      chain_depth: 0,
      model: agent.model,
      attempts: 0,
      answer: "",
      error: null,
      proposals: 0,
      changes: [],
      changed_paths: [],
      proposal_ids: [],
      subject: {
        kind: subject.kind,
        path: subject.kind === "task" ? null : subject.path,
        task_id: subject.kind === "task" ? subject.id : null,
        title,
      },
      reply,
    });
    startWaiting(agent.name);
    emit("tessera-changed", {});
    return { id, waiting: tesseraRuns.some((r) => r.id === id && r.status === "queued") };
  },
  tesseraCancelWaiting: async (id, generation) => {
    checkWorkflowGeneration(generation);
    const run = tesseraRuns.find((r) => r.id === id && r.status === "queued");
    if (!run) throw err("invalid", "This run has already started.");
    leaveQueue(run, { status: "cancelled", finished: nowSeconds() });
    emit("tessera-changed", {});
    return null;
  },
  tesseraTestEvent: async (name, path, generation) => {
    checkWorkflowGeneration(generation);
    const a: Record<string, unknown> = { name, path };
    {
      const agent = mockAgents().find((agent) => agent.name === a.name);
      if (!agent) throw err("not_found", "Agent not found");
      const id = ++chatRuns;
      tesseraRuns.unshift({
        id,
        agent: agent.name,
        title: agent.title,
        started: Math.floor(Date.now() / 1000),
        finished: Math.floor(Date.now() / 1000),
        late: false,
        status: "done",
        trigger: `Test · ${a.path}`,
        trigger_path: String(a.path),
        chain_id: `test-${id}`,
        chain_depth: 0,
        model: agent.model,
        attempts: 1,
        answer: "Mock event run completed.",
        error: null,
        proposals: 0,
        changes: [],
        changed_paths: [],
        proposal_ids: [],
      });
      emit("tessera-changed", {});
      return id;
    }
  },
  tesseraPauseAll: async (paused, generation) => {
    checkWorkflowGeneration(generation);
    const a: Record<string, unknown> = { paused };
    tesseraPaused = Boolean(a.paused);
    return null;
  },
  tesseraPauseAgent: async (name, paused, generation) => {
    checkWorkflowGeneration(generation);
    const a: Record<string, unknown> = { name, paused };
    {
      const name = String(a.name);
      const i = tesseraPausedAgents.indexOf(name);
      if (i >= 0) tesseraPausedAgents.splice(i, 1);
      if (a.paused) tesseraPausedAgents.push(name);
      return null;
    }
  },
  tesseraPendingApprovals: async (generation) => {
    checkWorkflowGeneration(generation);
    return pendingWorkflows();
  },
  tesseraApprove: async (items, generation) => {
    checkGeneration(generation);
    pendingWorkflows();
    const agents = mockAgents();
    const approve: [string, string][] = [];
    for (const item of items) {
      const agent = agents.find((a) => a.path === item.path);
      if (!agent) continue;
      if (hash(files.get(agent.path)?.content ?? "") !== item.hash)
        throw {
          code: "invalid",
          message: `${agent.title} changed since it was shown. Check it again before allowing it.`,
        };
      approve.push([item.path, item.hash]);
    }
    for (const [path, h] of approve) workflowApprovals.set(path, h);
    if (approve.length) emit("tessera-changed", {});
    return null;
  },
  tesseraSetMaxRunMinutes: async (minutes, generation) => {
    checkWorkflowGeneration(generation);
    if (!Number.isInteger(minutes) || minutes < 1 || minutes > 1440)
      throw err("invalid", "the workflow time limit must be between 1 and 1440 minutes");
    tesseraMaxMinutes = minutes;
    return null;
  },
  // Like `tessera_stop`: a run in progress ends as stopped.
  tesseraTranscript: async (id, generation) => {
    checkWorkflowGeneration(generation);
    const run = tesseraRuns.find((r) => r.id === id);
    if (!run) throw err("invalid", "This run is unavailable.");
    return structuredClone(run.transcript ?? { events: [], truncated: false });
  },
  tesseraDismissNotice: async (generation) => {
    checkWorkflowGeneration(generation);
    tesseraNotice = null;
    emit("tessera-changed", {});
    return null;
  },
  tesseraStop: async (id, generation) => {
    checkWorkflowGeneration(generation);
    const run = tesseraRuns.find((r) => r.id === id && r.status === "running");
    if (!run) throw err("invalid", "This run isn't in progress any more.");
    Object.assign(run, { status: "stopped", finished: nowSeconds(), error: "Stopped." });
    startWaiting(run.agent);
    emit("tessera-changed", {});
    return null;
  },
  tesseraSetMaxChainDepth: async (depth, generation) => {
    checkWorkflowGeneration(generation);
    const a: Record<string, unknown> = { depth };
    tesseraMaxDepth = Number(a.depth);
    return null;
  },
  proposals: async (includeDecided) => {
    const a: Record<string, unknown> = { includeDecided };
    {
      const list = proposals
        .filter((p) => a.includeDecided || p.status === "pending")
        .map(({ content: _c, ...p }) => ({
          ...p,
          overwrote: false,
          stale:
            p.status === "pending" && (files.has(p.path) ? hash(files.get(p.path)!.content) : null) !== p.base_hash,
        }));
      return list;
    }
  },
  proposalContent: async (id) => {
    const a: Record<string, unknown> = { id };
    return proposals.find((p) => p.id === a.id)?.content ?? null;
  },
  proposalBase: async (_id) => {
    return null;
  },
  acceptProposal: async (id, force, content, seen, generation) => {
    checkGeneration(generation);
    const p = seenProposal(id, seen);
    const current = files.has(p.path) ? hash(files.get(p.path)!.content) : null;
    if (current !== p.base_hash && !force) throw err("conflict", `file changed since it was read: ${p.path}`);
    const accepted = typeof content === "string" ? content : p.content;
    if (accepted === null) files.delete(p.path);
    else write(p.path, accepted);
    track(p.path, p.action, accepted, { source: "agent", actor: p.actor });
    Object.assign(p, { status: "accepted", reason: null, decided: Date.now() });
    return p.path;
  },
  rejectProposal: async (id, reason, seen, generation) => {
    checkGeneration(generation);
    const p = seenProposal(id, seen);
    Object.assign(p, { status: "rejected", reason: reason ?? null, decided: Date.now() });
    return null;
  },
  createVault: async (parent, name) => {
    const a: Record<string, unknown> = { parent, name };
    opened = true;
    return { root: `${String(a.parent)}/${String(a.name)}`, name: String(a.name) };
  },
  recentVaults: async () => {
    return [
      { root: "/mock/vault", name: "Mock vault", exists: true },
      { root: "/mock/Work notes", name: "Work notes", exists: true },
      { root: "/Volumes/USB/Old vault", name: "Old vault", exists: false },
    ];
  },
  forgetVault: async (_path) => {
    return null;
  },
  getBookmarks: async () => {
    return bookmarks;
  },
  setBookmarks: async (paths, generation) => {
    checkGeneration(generation);
    const a: Record<string, unknown> = { paths };
    bookmarks = [...(a.paths as string[])];
    return null;
  },
  toggleBookmarks: async (paths, generation) => {
    checkGeneration(generation);
    // Like core's `toggle_bookmarks`: one update of the stored list, entries kept as
    // `add_bookmark` keeps them, and only what is added must exist.
    const key = (p: string) =>
      p.startsWith("search:")
        ? `search:${p.slice(7).trim()}`
        : p.startsWith("query:")
          ? `query:${p.slice(6).trim()}`
          : storedPath(norm(p));
    const keys = paths.map(key);
    const all = keys.every((k) => bookmarks.includes(k));
    if (!all)
      for (const [i, k] of keys.entries()) {
        if (bookmarks.includes(k)) continue;
        if (!k || k === "search:" || k === "query:") throw err("invalid_path", `cannot bookmark "${paths[i]}"`);
        if (!k.startsWith("search:") && !k.startsWith("query:") && !exists(k))
          throw err("not_found", `not found: ${k}`);
      }
    bookmarks = all
      ? bookmarks.filter((b) => !keys.includes(b))
      : [...bookmarks, ...keys.filter((k) => !bookmarks.includes(k))];
    return [...bookmarks];
  },
  copyPath: async (from, to, generation) => {
    checkGeneration(generation);
    const a: Record<string, unknown> = { from, to };
    {
      const from = files.get(norm(a.from));
      if (!from) throw err("not_found", `not found: ${norm(a.from)}`);
      const to = norm(a.to);
      if (exists(to)) throw err("already_exists", `already exists: ${to}`);
      return write(to, from.content);
    }
  },
  currentVault: async () => {
    return opened ? { root: mockRoot, name: vaultName(), session: mockSession() } : null;
  },
  lastVault: async () => {
    return null;
  },
  listDir: async (dir, recursive, includeHidden) => {
    const a: Record<string, unknown> = { dir, recursive, includeHidden };
    if (a.includeHidden && showHiddenOn()) return listShown(normShown(a.dir), Boolean(a.recursive));
    return list(norm(a.dir), Boolean(a.recursive));
  },
  readHiddenFile: async (path) => {
    if (!showHiddenOn()) throw err("denied", "Turn on Show hidden files and folders in Settings to view hidden files");
    const p = normShown(path);
    if (!isHiddenMockPath(p)) throw err("invalid_path", `${p} is not a hidden path`);
    const content = hiddenFiles.get(p);
    if (content === undefined) throw err("not_found", `not found: ${p}`);
    const kind = kindOf(p);
    const out: FileContent = {
      path: p,
      kind: kind === "other" ? "text" : kind,
      size: content.length,
      mtime: 0,
      hash: hash(content),
      content: ["image", "pdf"].includes(kind) ? null : content,
    };
    return out;
  },
  readFile: async (path) => {
    const a: Record<string, unknown> = { path };
    {
      const p = norm(a.path);
      const f = files.get(p);
      if (!f) throw err("not_found", `not found: ${p}`);
      if (f.unreadable) throw err("io", "Indexed file became a directory");
      const kind = kindOf(p);
      const text = !["image", "pdf", "other"].includes(kind);
      const out: FileContent = {
        path: p,
        kind,
        size: f.content.length,
        mtime: f.mtime,
        hash: hash(f.content),
        content: text ? f.content : null,
      };
      return out;
    }
  },
  createFile: async (path, content, generation) => {
    const a: Record<string, unknown> = { path, content };
    checkGeneration(generation);
    {
      const p = norm(a.path);
      if (exists(p)) throw err("already_exists", `already exists: ${p}`);
      return write(p, String(a.content ?? ""));
    }
  },
  templateConfig: async () => {
    return templateConfigs.get(mockRoot) ?? defaultTemplateConfig();
  },
  vaultPreferences: async () => {
    {
      const { DEFAULT_VAULT_PREFS } = await import("../state/vaultPreferences");
      return { ...DEFAULT_VAULT_PREFS, ...vaultPreferences.get(mockRoot) };
    }
  },
  setVaultPreferences: async (patch, generation) => {
    const a: Record<string, unknown> = { patch };
    checkGeneration(generation);
    vaultPreferences.set(mockRoot, { ...vaultPreferences.get(mockRoot), ...(a.patch as object) });
    emit("settings-changed", {});
    return null;
  },
  setTemplateConfig: async (config, generation) => {
    checkGeneration(generation);
    const a: Record<string, unknown> = { config };
    {
      const c = a.config as TemplateConfig;
      if (c.version !== 1 || !c.folder || c.folder.includes(".."))
        throw err("invalid", "Choose a valid Templates folder");
      if (new Set(c.rules.map((r) => r.folder.toLowerCase())).size !== c.rules.length)
        throw err("invalid", "Each folder needs one template rule");
      if (
        c.rules.some(
          (r) => r.template && (!inFolder(r.template, c.folder) || !r.template.toLowerCase().endsWith(".md")),
        )
      )
        throw err("invalid", "Defaults must reference Markdown files inside the Templates folder");
      templateConfigs.set(mockRoot, structuredClone(c));
      emit("settings-changed", {});
      return null;
    }
  },
  listTemplates: async (path) => {
    const a: Record<string, unknown> = { path };
    {
      const c = templateConfigs.get(mockRoot) ?? defaultTemplateConfig();
      return {
        templates: [...files.keys()]
          .filter((p) => p.endsWith(".md") && inFolder(p, c.folder))
          .sort()
          .map((path) => ({ path, name: path.split("/").pop() ?? path })),
        default: a.path ? templateDefault(c, String(a.path)) : { template: null, rule_folder: null },
      };
    }
  },
  renderTemplate: async (request) => {
    const a: Record<string, unknown> = { request };
    {
      const r = a.request as TemplateRequest,
        c = templateConfigs.get(mockRoot) ?? defaultTemplateConfig();
      const path = norm(r.path);
      if (!path.toLowerCase().endsWith(".md")) throw err("invalid_path", "A note needs a .md extension");
      if (r.blank && r.template) throw err("invalid", "Choose a template or Blank");
      const resolved = r.blank
        ? { template: null, rule_folder: null }
        : r.template
          ? { template: r.template, rule_folder: null }
          : templateDefault(c, path);
      let source = "",
        sourceHash: string | null = null;
      if (resolved.template) {
        if (!inFolder(resolved.template, c.folder))
          throw err("invalid", "Choose a template inside the Templates folder");
        const f = files.get(resolved.template);
        if (!f) throw err("not_found", `Template missing: ${resolved.template}`);
        source = f.content;
        sourceHash = hash(source);
        if (r.expected_template_hash && sourceHash !== r.expected_template_hash)
          throw err("conflict", "Template changed; refresh the preview");
      }
      const d = new Date(r.timestamp ?? Date.now()),
        title = path.split("/").pop()!.slice(0, -3);
      const context = {
        title,
        date: mockDay(d),
        time: `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`,
        weekday: d.toLocaleDateString("en-US", { weekday: "long" }),
        timestamp: r.timestamp ?? d.toISOString(),
      };
      const content = fillTemplate(
        source.replace(/\{\{\s*title\s*\}\}/g, () => title),
        d,
      );
      return {
        path,
        content,
        template: resolved.template,
        template_hash: sourceHash,
        rule_folder: resolved.rule_folder,
        context,
      };
    }
  },
  createNote: async (request, generation) => {
    checkGeneration(generation);
    const a: Record<string, unknown> = { request };
    {
      const p = (await mockInvoke("render_template", a)) as import("./types").TemplatePreview;
      if (exists(p.path)) throw err("already_exists", `already exists: ${p.path}`);
      const out = write(p.path, p.content);
      track(p.path, "created", p.content);
      return { ...out, template: p.template, rule_folder: p.rule_folder };
    }
  },
  templateStarters: async () => {
    return Object.entries({
      Meeting: ["Participants", "Purpose", "Agenda", "Notes", "Decisions", "Actions"],
      Retro: ["Context", "What went well", "What to improve", "Themes", "Agreed actions"],
      Project: ["Purpose", "Outcomes", "Scope", "Stakeholders", "Milestones", "Decisions", "Risks", "Next actions"],
      Analysis: ["Question", "Context", "Evidence", "Assumptions", "Options", "Recommendation", "Open questions"],
      Brainstorm: ["Prompt", "Constraints", "Ideas", "Themes", "Promising directions", "Next experiments"],
    }).map(([name, sections]) => [
      `${name}.md`,
      `# {{title}}\n\nDate: {{date}}\n\n${sections.map((s) => `## ${s}\n`).join("\n")}\n`,
    ]);
  },
  writeFile: async (path, content, expectedHash, generation) => {
    const a: Record<string, unknown> = { path, content, expectedHash };
    checkGeneration(generation);
    {
      const p = norm(a.path);
      const cur = files.get(p);
      // Like the core: a hash says which version the edit is based on, so a missing file is gone.
      if (a.expectedHash && !cur) throw err("not_found", `not found: ${p}`);
      if (a.expectedHash && cur && hash(cur.content) !== a.expectedHash) {
        throw { code: "conflict", message: `file changed: ${p}`, current_hash: hash(cur.content) };
      }
      keepBefore(p);
      const out = write(p, String(a.content ?? ""));
      track(p, cur ? "edited" : "created", String(a.content ?? ""));
      return out;
    }
  },
  appendFile: async (path, content, generation) => {
    checkGeneration(generation);
    const p = norm(path);
    const existed = files.has(p);
    const cur = files.get(p)?.content ?? "";
    const next = `${cur && !cur.endsWith("\n") ? `${cur}\n` : cur}${content}`;
    const out = write(p, next);
    track(p, existed ? "edited" : "created", next);
    return out;
  },
  makeDir: async (path, generation) => {
    checkGeneration(generation);
    const a: Record<string, unknown> = { path };
    {
      const p = norm(a.path);
      dirs.add(p);
      addParents(p);
      return null;
    }
  },
  renamePath: async (from, to, generation) => {
    checkGeneration(generation);
    const a: Record<string, unknown> = { from, to };
    {
      const from = storedPath(norm(a.from));
      const to = norm(a.to);
      if (!exists(from)) throw err("not_found", `not found: ${from}`);
      if (exists(to) && from.toLowerCase() !== to.toLowerCase()) throw err("already_exists", `already exists: ${to}`);
      if (to.startsWith(`${from}/`)) throw err("invalid_path", `cannot move ${from} into itself`);
      const move = (p: string) => (p === from ? to : `${to}${p.slice(from.length)}`);
      const under = (p: string) => p === from || p.startsWith(`${from}/`);
      const c = templateConfigs.get(mockRoot);
      if (c) {
        if (under(c.folder)) c.folder = move(c.folder);
        for (const r of c.rules) {
          if (under(r.folder)) r.folder = move(r.folder);
          if (r.template && under(r.template)) r.template = move(r.template);
        }
      }
      const preferences = vaultPreferences.get(mockRoot);
      if (preferences) {
        for (const key of [
          "agents_folder",
          "daily_folder",
          "daily_template",
          "new_note_folder",
          "attachment_folder",
          "startup_note",
        ]) {
          const value = preferences[key];
          if (typeof value === "string" && under(value)) preferences[key] = move(value);
        }
        const colors = preferences.folder_colors as Record<string, string> | undefined;
        if (colors)
          preferences.folder_colors = Object.fromEntries(
            Object.entries(colors).map(([path, color]) => [under(path) ? move(path) : path, color]),
          );
      }
      const before = fileEntries();
      for (const [p, f] of [...files])
        if (under(p)) {
          files.delete(p);
          files.set(move(p), f);
        }
      for (const d of [...dirs])
        if (under(d)) {
          dirs.delete(d);
          dirs.add(move(d));
        }
      addParents(to);
      track(to, "renamed", null, { from_path: from });
      // Like the core: wiki links that pointed at a moved file follow it (shortest text that resolves),
      // and a link the move would turn to another note of the same name keeps its note.
      const after = fileEntries();
      const back = (p: string) => (p === to ? from : p.startsWith(`${to}/`) ? `${from}${p.slice(to.length)}` : p);
      const updated: string[] = [];
      const failed: { path: string; error: string }[] = [];
      for (const [path, f] of files) {
        if (!path.toLowerCase().endsWith(".md")) continue;
        const text = f.content.replace(/(!?\[\[)([^\]\n]+)(\]\])/g, (whole, open, inner, close) => {
          const target = parseWikiLink(inner).target;
          const old = resolveLink(target, before, back(path));
          const meant = old && under(old) ? move(old) : old;
          if (!meant || resolveLink(target, after, path) === meant) return whole;
          return `${open}${linkTextFor(meant, after, path)}${inner.slice(inner.indexOf(target) + target.length)}${close}`;
        });
        if (text !== f.content) {
          if (f.unreadable) {
            failed.push({ path, error: "io: indexed file became a directory" });
            continue;
          }
          write(path, text);
          track(path, "edited", text);
          updated.push(path);
        }
      }
      return {
        path: to,
        updated_links_in: updated,
        ...(failed.length ? { failed_links_in: failed } : {}),
        review: null,
      };
    }
  },
  deletePath: async (path, generation) => {
    checkGeneration(generation);
    const a: Record<string, unknown> = { path };
    {
      const p = storedPath(norm(a.path));
      if (!exists(p)) throw err("not_found", `not found: ${p}`);
      const under = (x: string) => x === p || x.startsWith(`${p}/`);
      for (const k of [...files.keys()])
        if (under(k)) {
          track(k, "deleted", files.get(k)!.content);
          files.delete(k);
        }
      for (const d of [...dirs]) if (under(d)) dirs.delete(d);
      return null;
    }
  },
  fileHistory: async (path) => {
    const a: Record<string, unknown> = { path };
    return versions
      .filter((v) => v.path === norm(a.path))
      .reverse()
      .map(({ content: _c, ...v }) => v);
  },
  unlinkedMentions: async (path) => {
    const a: Record<string, unknown> = { path };
    {
      // Simplified: whole-word, case-insensitive title matches outside [[links]].
      const target = norm(a.path);
      const title = target.split("/").pop()!.replace(/\.md$/, "");
      const word = new RegExp(
        `(^|[^\\p{L}\\p{N}])(${title.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")})(?=$|[^\\p{L}\\p{N}])`,
        "iu",
      );
      const out: { source: string; line: number; context: string; text: string }[] = [];
      for (const [p, f] of files) {
        if (p === target || !p.endsWith(".md") || f.content.includes(`[[${title}`)) continue;
        f.content.split("\n").forEach((l, i) => {
          const m = word.exec(l.replace(/\[\[[^\]]*\]\]/g, (x) => " ".repeat(x.length)));
          if (m) out.push({ source: p, line: i + 1, context: l.trim(), text: m[2] });
        });
      }
      return out;
    }
  },
  printWindow: async () => notInMock("print_window"),
  // The browser has no native menu bar.
  syncMenu: async () => {},
  // The browser has no app to quit (api.ts answers quit requests only inside Tauri).
  holdQuit: async () => {},
  finishQuit: async () => {},
  // No global shortcuts or second window in the browser: `?window=capture` shows the form instead.
  setCaptureShortcut: async () => null,
  showCapture: async () => {},
  hideCapture: async () => {},
  linkMention: async (source, line, text, target, generation) => {
    checkGeneration(generation);
    const a: Record<string, unknown> = { source, line, text, target };
    {
      const p = norm(a.source);
      const f = files.get(p)!;
      const lines = f.content.split("\n");
      const text = String(a.text);
      const target = norm(a.target);
      const title = target.split("/").pop()!.replace(/\.md$/, "");
      // A wiki link only when the name can sit inside [[…]] and parse back, otherwise a Markdown
      // link to the percent-encoded relative path. This mirrors the editor branch's core
      // `link_mention`, which isn't in this core yet (here the core always writes [[…]]). Known
      // gaps: only the file name is checked, and the core's shortest-unique-path text isn't used.
      const link = !wikiSafe(title)
        ? `[${text}](${markdownUrlFor(target, p)})`
        : text === title
          ? `[[${title}]]`
          : `[[${title}|${text}]]`;
      lines[Number(a.line) - 1] = lines[Number(a.line) - 1].replace(text, link);
      return write(p, lines.join("\n"));
    }
  },
  getAgentRules: async () => {
    return agentRules;
  },
  setAgentRules: async (rules, generation) => {
    checkGeneration(generation);
    const a: Record<string, unknown> = { rules };
    agentRules = a.rules as typeof agentRules;
    return null;
  },
  versionContent: async (id) => {
    const a: Record<string, unknown> = { id };
    return versions.find((v) => v.id === a.id)?.content ?? "";
  },
  restoreVersion: async (path, id, expectedHash, generation) => {
    checkGeneration(generation);
    const a: Record<string, unknown> = { path, id, expectedHash };
    {
      const p = norm(a.path);
      const content = versions.find((v) => v.id === a.id)?.content ?? "";
      const out = write(p, content);
      track(p, "restored", content);
      return out;
    }
  },
  aiActivity: async (_limit) => {
    return versions
      .filter((v) => (v.source === "agent" || v.source === "cli") && v.action !== "before")
      .reverse()
      .map(({ content: _c, ...v }) => v);
  },
  undoChange: async (id, generation) => {
    checkGeneration(generation);
    const a: Record<string, unknown> = { id };
    {
      const v = versions.find((x) => x.id === a.id);
      if (!v) throw err("not_found", "change not found");
      const cur = files.get(v.path);
      if (v.action === "created") files.delete(v.path);
      else if (v.action === "deleted") write(v.path, v.content ?? "");
      else {
        if (cur && hash(cur.content) !== v.hash)
          throw { code: "conflict", message: `${v.path} changed since`, current_hash: hash(cur.content) };
        const prev = versions.filter((x) => x.path === v.path && x.id < v.id && x.content !== null).pop();
        if (!prev) throw err("invalid", "no earlier version");
        write(v.path, prev.content ?? "");
        track(v.path, "restored", prev.content);
      }
      return v.path;
    }
  },
  absolutePath: async (path) => {
    const a: Record<string, unknown> = { path };
    return `/mock/vault/${norm(a.path)}`;
    // The mock's renames always finish.
  },
  openInDefaultApp: async () => notInMock("open_in_default_app"),
  revealInFinder: async () => notInMock("reveal_in_finder"),
  // Nothing to drag out to outside the app.
  dragOutAttach: async () => null,
  dragOutDetach: async () => true,
  dragOutEnd: async () => {},
  unfinishedRenames: async () => {
    return [];
  },
  fixLinks: async (id, generation) => {
    checkGeneration(generation);
    const a: Record<string, unknown> = { id };
    throw err("invalid", `there is no unfinished move ${a.id}`);
  },
  assetPath: async () => notInMock("asset_path"),
  htmlPreviewDocument: async () => notInMock("html_preview_document"),
  search: async (query, limit) => {
    const a: Record<string, unknown> = { query, limit };
    {
      const terms = String(a.query ?? "")
        .toLowerCase()
        .split(/\s+/)
        .filter(Boolean);
      if (!terms.length) return [];
      const hits: SearchHit[] = [];
      const entries = fileEntries();
      for (const [path, f] of files) {
        // Like the core: a PDF's text layer (pages separated by a form feed), never a binary's bytes.
        const pages = MOCK_PDF_PAGES[path];
        const text = pages ? pages.join("\f") : f.content.startsWith("data:") ? "" : f.content;
        const hay = `${path}\n${text}`.toLowerCase();
        if (!terms.every((t) => hay.includes(t))) continue;
        const i = text.toLowerCase().indexOf(terms[0]);
        const snippet =
          i < 0
            ? ""
            : `…${text.slice(Math.max(0, i - 40), i)}${text.slice(i, i + terms[0].length)}${text.slice(i + terms[0].length, i + 60)}…`;
        let page: number | null = null,
          pdf: string | null = null;
        if (i >= 0 && pages) page = text.slice(0, i).split("\f").length;
        else if (i >= 0 && kindOf(path) === "markdown") {
          // A match inside a quote followed by a link to a PDF page (a highlight): that PDF and page.
          const lines = text.split("\n");
          let at = text.slice(0, i).split("\n").length - 1;
          if (lines[at]?.trimStart().startsWith(">")) {
            while (at < lines.length && lines[at].trimStart().startsWith(">")) at += 1;
            const link = /\[\[([^\]]+)\]\]/.exec(lines[at] ?? "");
            const parsed = link ? parseWikiLink(link[1]) : null;
            const target = parsed && /\.pdf$/i.test(parsed.target) ? resolveLink(parsed.target, entries, path) : null;
            const n = /^page=(\d+)$/.exec(parsed?.heading ?? "");
            if (target && n) {
              pdf = target;
              page = Number(n[1]);
            }
          }
        }
        hits.push({
          path,
          title: path.split("/").pop()!.replace(/\.md$/, ""),
          snippet: snippet.replace(/[\n\f]/g, " "),
          score: 1,
          page,
          pdf,
        });
      }
      return hits;
    }
  },
  similarNotes: async (path, limit) => {
    const a: Record<string, unknown> = { path, limit };
    {
      // Simplified core ranking (crates/mosaic-core/src/index/similar.rs): wiki links either way, shared
      // tags, co-citation, shared targets, the same folder and rare shared words.
      const target = norm(a.path);
      if (!files.has(target)) throw err("not_found", `${target} not found`);
      const entries = fileEntries();
      const notes = [...files.keys()].filter((p) => kindOf(p) === "markdown");
      const outOf = new Map<string, Set<string>>();
      for (const p of notes) {
        const out = new Set<string>();
        for (const m of files.get(p)!.content.matchAll(/!?\[\[([^\]]+)\]\]/g)) {
          const to = resolveLink(parseWikiLink(m[1]).target, entries, p);
          if (to && to !== p) out.add(to);
        }
        outOf.set(p, out);
      }
      const title = (p: string) => p.split("/").pop()!.replace(/\.md$/, "");
      const tagsOf = (p: string) =>
        new Set(uniqueTags(mockPropsAndTags(files.get(p)!.content).tags).map((t) => t.toLowerCase()));
      const strip = (t: string) => t.replace(/!?\[\[[^\]]*\]\]|(^|\s)#[\w/-]+/g, " ");
      const wordsOf = (p: string) =>
        new Set(
          strip(files.get(p)!.content)
            .toLowerCase()
            .split(/[^\p{L}\p{N}]+/u)
            .filter((w) => w.length >= 3 && !/^\d+$/.test(w)),
        );
      const df = new Map<string, number>();
      for (const p of notes) for (const w of wordsOf(p)) df.set(w, (df.get(w) ?? 0) + 1);
      const mine = wordsOf(target),
        myTags = tagsOf(target),
        myOut = outOf.get(target) ?? new Set<string>();
      const folder = (p: string) => p.split("/").slice(0, -1).join("/");
      const out: SimilarNote[] = [];
      for (const p of notes) {
        if (p === target) continue;
        let score = 0;
        const reasons: string[] = [];
        const theirOut = outOf.get(p) ?? new Set<string>();
        const linksOut = myOut.has(p),
          linksIn = theirOut.has(target);
        if (linksOut || linksIn) {
          score += 2;
          reasons.push(
            linksOut && linksIn ? "linked both ways" : linksOut ? "linked from this note" : "links to this note",
          );
        }
        const tags = [...tagsOf(p)].filter((t) => myTags.has(t));
        if (tags.length) {
          score += 1.5 * tags.length;
          reasons.push(`tags: ${tags.map((t) => `#${t}`).join(", ")}`);
        }
        const citers = notes.filter(
          (s) => s !== p && s !== target && outOf.get(s)!.has(target) && outOf.get(s)!.has(p),
        );
        if (citers.length) {
          score += citers.length;
          reasons.push(`both linked from ${citers.map(title).join(", ")}`);
        }
        const shared = [...theirOut].filter((t) => myOut.has(t) && t !== p);
        if (shared.length) {
          score += shared.length;
          reasons.push(`both link to ${shared.map(title).join(", ")}`);
        }
        const words = [...wordsOf(p)].filter((w) => mine.has(w) && (df.get(w) ?? 0) <= Math.max(2, notes.length / 2));
        if (words.length) {
          score += Math.min(3, words.length * 0.5);
          reasons.push(`shared words: ${words.slice(0, 5).join(", ")}`);
        }
        if (folder(p) && folder(p) === folder(target)) {
          score += 0.5;
          reasons.push("same folder");
        }
        if (score <= 0) continue;
        const excerpt =
          files
            .get(p)!
            .content.replace(/^---\n[\s\S]*?\n---\n/, "")
            .split("\n")
            // A line of only tags says little; a heading is text.
            .filter((l) => !/^\s*(#[\p{L}\p{N}][^\s]*\s*)+$/u.test(l))
            .map((l) => l.trim().replace(/^[#>*+-]+\s*/, ""))
            .find((l) => l && l !== title(p) && l !== "---") ?? "";
        out.push({
          path: p,
          title: title(p),
          score,
          excerpt: excerpt.slice(0, 160),
          linked: linksIn || linksOut,
          reasons,
        });
      }
      out.sort((x, y) => (y.score ?? 0) - (x.score ?? 0) || x.path.localeCompare(y.path));
      return out.slice(0, Math.min(100, Math.max(1, Number(a.limit ?? 10))));
    }
  },
  backlinks: async (path) => {
    const a: Record<string, unknown> = { path };
    {
      const target = norm(a.path).split("/").pop()!.replace(/\.md$/, "").toLowerCase();
      const out: Backlink[] = [];
      for (const [path, f] of files) {
        f.content.split("\n").forEach((l, i) => {
          for (const m of l.matchAll(/(!?)\[\[([^\]|#^]+)/g)) {
            if (m[2].split("/").pop()!.toLowerCase() === target)
              out.push({ source: path, line: i + 1, context: l.trim(), embed: m[1] === "!" });
          }
        });
      }
      return out;
    }
  },
  linkGraph: async () => {
    // Wiki links only, like the mock's backlinks; the core also follows Markdown links and canvas cards.
    const isNote = (p: string) => ["markdown", "canvas", "excalidraw"].includes(kindOf(p));
    const entries = fileEntries();
    const paths = [...files.keys()].filter(isNote).sort();
    const notes = new Set(paths);
    const nodes: GraphNode[] = paths.map((path) => ({
      id: path,
      path,
      title: path
        .split("/")
        .pop()!
        .replace(/\.(md|canvas|excalidraw)$/, ""),
      missing: false,
      // Each tag once whatever its case, as first written, like the core.
      tags: kindOf(path) === "markdown" ? uniqueTags(mockPropsAndTags(files.get(path)!.content).tags) : [],
    }));
    const edges = new Map<string, GraphEdge>();
    const missing = new Map<string, string>();
    for (const source of paths)
      for (const m of files.get(source)!.content.matchAll(/!?\[\[([^\]]+)\]\]/g)) {
        const written = parseWikiLink(m[1]).target;
        if (!written) continue;
        const to = resolveLink(written, entries, source);
        let target: string;
        if (to) {
          if (!notes.has(to) || to === source) continue;
          target = to;
        } else {
          if (!["markdown", "other"].includes(kindOf(written))) continue;
          const key = written.toLowerCase().replace(/\.md$/, "");
          target = `missing:${key}`;
          if (!missing.has(target)) missing.set(target, written.split("/").pop()!.replace(/\.md$/i, ""));
        }
        edges.set(`${source}\n${target}`, { source, target });
      }
    for (const [id, title] of [...missing].sort()) nodes.push({ id, path: null, title, missing: true, tags: [] });
    return {
      nodes,
      edges: [...edges.values()].sort((a, b) => a.source.localeCompare(b.source) || a.target.localeCompare(b.target)),
    };
  },
  tags: async () => {
    {
      const counts = new Map<string, number>();
      for (const f of files.values())
        for (const m of f.content.matchAll(/(?:^|\s)#([\w/-]+)/g)) counts.set(m[1], (counts.get(m[1]) ?? 0) + 1);
      return [...counts].map(([tag, count]) => ({ tag, count }));
    }
  },
  aliases: async () => {
    return [];
  },
  outline: async () => notInMock("outline"),
  cliInfo: async () => {
    const cmd: string = "cli_info";
    return {
      path: "/Applications/Mosaic.app/Contents/MacOS/mosaic",
      link: "~/.local/bin/mosaic",
      installed: cmd === "install_cli",
    };
  },
  installCli: async () => {
    const cmd: string = "install_cli";
    return {
      path: "/Applications/Mosaic.app/Contents/MacOS/mosaic",
      link: "~/.local/bin/mosaic",
      installed: cmd === "install_cli",
    };
  },
  aiSetupStatus: async () => ({
    desktop: { path: MOCK_DESKTOP_CONFIG, state: mockDesktopState },
    claude_code: [],
  }),
  writeClaudeDesktopConfig: async () => {
    mockDesktopState = { state: "configured" };
    return { path: MOCK_DESKTOP_CONFIG, state: mockDesktopState };
  },
  removeClaudeDesktopEntry: async () => {
    if (mockDesktopState.state === "configured" || mockDesktopState.state === "different")
      mockDesktopState = { state: "not-configured" };
    return { path: MOCK_DESKTOP_CONFIG, state: mockDesktopState };
  },
  testMcpConnection: async () => ({
    ok: true,
    server_version: "0.0.0-mock",
    tools: 45,
    no_vault: null,
    error: null,
    stderr: "",
  }),
  updateStatus: async () => {
    return updateStatus();
  },
  checkUpdates: async () => {
    await new Promise((r) => setTimeout(r, 600));
    return {
      latest_version: "0.2.0",
      releases: [
        {
          version: "0.2.0",
          date: "2026-10-01",
          notes: [
            "**Movable window:** drag the sidebar header, tab bar or welcome screen. Updates show the current `version` and *release notes*.",
            "A running update can be cancelled; the installed app stays as it was.",
            "**HTML reports can be trusted per vault:** optionally allow scripts by default for every HTML file in a vault while keeping network access blocked, and override that choice for one page until Mosaic quits. Mermaid blocks embedded in HTML now render as diagrams even when page scripts stay blocked.",
            `Long update references wrap too: https://example.com/releases/${"release-notes-".repeat(30)}`,
          ],
        },
      ],
      update_available: true,
    };
  },
  startUpdate: async () => {
    if (updateRunning) throw err("invalid", "An update is already running.");
    fakeUpdate();
    return null;
  },
  cancelUpdate: async () => {
    cancelFakeUpdate();
    return null;
  },
  finishUpdate: async () => {
    window.location.reload();
    return null;
  },
  dismissInstallError: async () => null,
};

/** How a binding in ./bindings.ts calls its command: the Tauri name and, for each argument the
 *  command takes, which parameter of the binding carries it. Read from the binding's own source,
 *  so it can't drift from the generated file (minified sources keep the payload keys). */
export function bindingCall(binding: (...args: never[]) => unknown): { cmd: string; params: string[] } {
  const source = binding.toString().replace(/\s+/g, " ");
  const arrow = source.indexOf("=>");
  const head = source.slice(0, arrow).trim();
  const names = (head.startsWith("(") ? head.slice(1, head.lastIndexOf(")")) : head)
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean);
  const body = source.slice(arrow + 2);
  // The whole body is one call: `invoke("name", { … })`, `(0, m.invoke)("name", { … })` or minified.
  const call =
    /^\s*(?:\(\s*0\s*,\s*[\w$.]+\s*\)|[\w$.]+)\s*\(\s*(["'])([a-z][a-z0-9_]*)\1\s*(?:,\s*\{([^}]*)\})?\s*\)\s*;?\s*$/.exec(
      body,
    );
  if (!call || names.some((n) => !/^[\w$]+$/.test(n)))
    throw new Error(`mock: can't read the command a binding calls: ${source.slice(0, 120)}`);
  const params = names.map(() => "");
  for (const field of (call[3] ?? "").split(",")) {
    const [rawKey, rawValue] = field.split(":").map((x) => x.trim());
    if (!rawKey) continue;
    const key = rawKey.replace(/^(["'])(.*)\1$/, "$2");
    const at = names.indexOf(rawValue ?? key);
    if (at < 0) throw new Error(`mock: ${call[2]} passes ${key} from no parameter`);
    params[at] = key;
  }
  if (params.some((p) => !p)) throw new Error(`mock: ${call[2]} has a parameter it doesn't pass`);
  return { cmd: call[2], params };
}

let commandTable: Map<string, [keyof typeof commands, string[]]> | null = null;
/** Each command's binding name and argument order, by its Tauri name, from ./bindings.ts. */
export function mockCommandTable(): Map<string, [keyof typeof commands, string[]]> {
  if (!commandTable) {
    const table = new Map<string, [keyof typeof commands, string[]]>();
    for (const [name, binding] of Object.entries(bindingCommands)) {
      const { cmd, params } = bindingCall(binding as (...args: never[]) => unknown);
      table.set(cmd, [name as keyof typeof commands, params]);
    }
    commandTable = table;
  }
  return commandTable;
}

/** Calls a mock command by its Tauri name with named arguments (dev handle, raw-bytes import). */
export async function mockInvoke(cmd: string, a: Record<string, unknown>): Promise<unknown> {
  const typed = mockCommandTable().get(cmd);
  if (typed) {
    const [name, params] = typed;
    return (mockCommands[name] as (...args: unknown[]) => Promise<unknown>)(...params.map((p) => a[p]));
  }
  switch (cmd) {
    case "import_file": {
      checkGeneration(a.generation);
      // Binary files are kept as data: URLs, like the mock's sample images.
      const p = norm(a.path);
      const bytes = new Uint8Array(a.bytes as ArrayLike<number>);
      const kind = kindOf(p);
      const content = ["image", "pdf", "other"].includes(kind)
        ? `data:${kind === "pdf" ? "application/pdf" : `image/${p.split(".").pop()}`};base64,${btoa(Array.from(bytes, (b) => String.fromCharCode(b)).join(""))}`
        : new TextDecoder().decode(bytes);
      const dot = p.lastIndexOf(".") > p.lastIndexOf("/") + 1 ? p.lastIndexOf(".") : p.length;
      let target = p;
      for (let n = 1; exists(target); n++) target = `${p.slice(0, dot)} ${n}${p.slice(dot)}`;
      return write(target, content);
    }
    case "read_raw": {
      const f = files.get(norm(a.path));
      if (!f) throw err("not_found", `not found: ${a.path}`);
      return f.content;
    }
    default:
      throw err("invalid", `mock: unknown command ${cmd}`);
  }
}

/** `tags` without repeats, ignoring case; the first spelling stays. */
function uniqueTags(tags: string[]): string[] {
  const seen = new Set<string>();
  return tags.filter((t) => !seen.has(t.toLowerCase()) && !!seen.add(t.toLowerCase()));
}

/** A note's frontmatter properties and its tags (frontmatter `tags:` first, then inline `#tags`). */
function mockPropsAndTags(content: string): { props: Record<string, unknown>; tags: string[] } {
  const fm = /^---\r?\n(?:([\s\S]*?)\r?\n)??---/.exec(content);
  let props: Record<string, unknown> = {};
  try {
    props = (fm && (parseYaml(fm[1] ?? "") as Record<string, unknown>)) || {};
  } catch {
    /* keep empty */
  }
  const tags = [
    ...(Array.isArray(props.tags) ? props.tags.map(String) : []),
    ...[...content.matchAll(/(?:^|\s)#([\w/-]+)/g)].map((m) => m[1]),
  ];
  return { props, tags };
}

/** A small subset of the core's query language (tag:, folder:, field=value and friends, sort:, limit:, show:). */
function mockQuery(q: string): QueryResult {
  const tokens = q.match(/(?:[^\s"]+|"[^"]*")+/g) ?? [];
  let rows: QueryRow[] = [...files].map(([path, f]) => {
    const { props, tags } = mockPropsAndTags(f.content);
    return { path, title: path.split("/").pop()!.replace(/\.md$/, ""), modified: f.mtime, tags, props };
  });
  const columns: string[] = [];
  const sort: [string, boolean][] = [];
  let limit = 100;
  const taskToken = tokens.find((t) => t.startsWith("task:"));
  if (taskToken) {
    const wanted = taskToken.slice(5).split("|");
    rows = rows.flatMap((r) =>
      mockTasks(r.path, files.get(r.path)!.content)
        .filter((t) => wanted.includes("all") || wanted.includes(taskStatus(t.mark)))
        .map((t) => ({
          ...r,
          task: { ...t, status: taskStatus(t.mark), text: taskLabel(t.text), workflow: mockWorkflow(t.text, t.mark) },
        })),
    );
  }
  const value = (r: QueryRow, f: string) =>
    f === "title"
      ? r.title
      : f === "path"
        ? r.path
        : r.task && f in r.task
          ? r.task[f as keyof typeof r.task]
          : (r.props as Record<string, unknown>)[f];
  for (const tok of tokens) {
    const t = tok.replace(/"/g, "");
    let m: RegExpExecArray | null;
    if (t.startsWith("task:")) continue;
    if ((m = /^(-?)tag:(.+)$/.exec(t))) {
      const want = m[2].split("|");
      rows = rows.filter(
        (r) => r.tags.some((x) => want.some((w) => x === w || x.startsWith(`${w}/`))) !== (m![1] === "-"),
      );
    } else if ((m = /^folder:(.+)$/.exec(t))) rows = rows.filter((r) => r.path.startsWith(`${m![1]}/`));
    else if ((m = /^sort:(-?)(.+)$/.exec(t))) sort.push([m[2], m[1] === "-"]);
    else if ((m = /^limit:(\d+)$/.exec(t))) limit = Number(m[1]);
    else if ((m = /^show:(.+)$/.exec(t))) columns.push(...m[1].split(","));
    else if ((m = /^([\w.-]+)(!=|=|>|<|~)(.+)$/.exec(t))) {
      const [, f, op, v] = m;
      if (!columns.includes(f)) columns.push(f);
      rows = rows.filter((r) => {
        const x = String(value(r, f) ?? "").toLowerCase();
        const relative = /^today([+-]\d+)?$/i.exec(v);
        const date = new Date();
        if (relative) date.setDate(date.getDate() + Number(relative[1] ?? 0));
        const y = relative ? mockDay(date) : v.toLowerCase();
        return op === "="
          ? x === y
          : op === "!="
            ? x !== y
            : op === ">"
              ? x > y
              : op === "<"
                ? x < y && x !== ""
                : x.includes(y);
      });
    } else
      rows = rows.filter((r) => (r.task?.text ?? files.get(r.path)!.content).toLowerCase().includes(t.toLowerCase()));
  }
  for (const [f, desc] of sort.reverse())
    rows.sort((a, b) => String(value(a, f) ?? "").localeCompare(String(value(b, f) ?? "")) * (desc ? -1 : 1));
  return { columns, rows: rows.slice(0, limit), total: rows.length };
}
