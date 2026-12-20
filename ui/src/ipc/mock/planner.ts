// Planner helpers the planner, to-do and event commands share: ids and activity, task rules,
// recurrence, ranges and iCal, like the core's.

import type {
  CalendarOverlayOccurrence,
  CreatePlannerEvent,
  EventOccurrence,
  IcalImportPreview,
  PlannerEvent,
  PlannerTask,
} from "../types";
import { nextOccurrence, normalizeTaskRule } from "../../views/planner/taskRepeat";
import { M } from "./state";
import { emit } from "./events";
import { err } from "./files";

export const plannerNow = () => new Date().toISOString();
/** The core's `place_before`: a position just before `beforeId`, renumbering `siblings` when no gap is left. */
export const plannerPlaceBefore = <T extends { id: string; position: number; revision: number; updated_at: string }>(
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
export const nextPlannerId = (kind: string) => `${kind}-${++M.plannerId}`;
export function plannerChanged(ids: string[]) {
  M.plannerRevision++;
  emit("planner-changed", { root: M.mockRoot, revision: M.plannerRevision, affected_ids: ids });
}
export function plannerRecord(
  entity_kind: "epic" | "task" | "event" | "board_column",
  entity_id: string,
  action: string,
  summary: string,
) {
  M.plannerActivities.push({
    id: M.plannerActivities.length + 1,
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
export function mockEnsureEditable(id: string): void {
  for (let task = M.plannerTasks.find((item) => item.id === id); task; ) {
    if (task.archived_at || task.trashed_at)
      throw err("invalid", "this task is archived or in Trash, or sits under a task that is; restore that task first");
    task = task.parent_id ? M.plannerTasks.find((item) => item.id === task!.parent_id) : undefined;
  }
}
/** Like core's hidden_from_planning: the task, a parent task or its epic is archived or trashed. */
export function mockTaskHidden(id: string): boolean {
  for (let task = M.plannerTasks.find((item) => item.id === id); task; ) {
    if (task.archived_at || task.trashed_at) return true;
    const epic = M.plannerEpics.find((item) => item.id === task!.epic_id);
    if (epic?.archived_at || epic?.trashed_at) return true;
    task = task.parent_id ? M.plannerTasks.find((item) => item.id === task!.parent_id) : undefined;
  }
  return false;
}
/** Like core's ensure_planning_destination: a task can't be put into an archived epic, or under a
 *  task that is hidden from planning. */
export function mockEnsurePlanningDestination(epicId: string | null | undefined, parentId: string | null | undefined) {
  if (epicId && M.plannerEpics.find((epic) => epic.id === epicId)?.archived_at)
    throw err("invalid", "cannot put a task in an archived epic; restore the epic first");
  if (parentId && mockTaskHidden(parentId))
    throw err(
      "invalid",
      "cannot put a task under a task that is archived or trashed, or sits under one; restore that task first",
    );
}
/** A copy of a planner task to hand out: its `blocked_by` list isn't shared with the store. */
export const plannerTaskCopy = (task: PlannerTask): PlannerTask => ({
  ...task,
  blocked_by: [...(task.blocked_by ?? [])],
});
/** Like core's `normalize_task_rule`: a repeat rule as stored, or null; refused as `invalid`. */
export function mockTaskRule(value: string | null | undefined): string | null {
  try {
    return normalizeTaskRule(value ?? "");
  } catch (e) {
    throw err("invalid", (e as Error).message);
  }
}
export const ONLY_TOP_LEVEL_REPEATS = "only a top-level task can repeat; its sub-tasks are copied with it";
/** Like core's `blocker_cleared`: done, or hidden from planning. */
const mockBlockerCleared = (id: string) =>
  M.plannerTasks.find((task) => task.id === id)?.status === "done" || mockTaskHidden(id);
/** Like core's `unblock_dependents`: moves to New each Blocked task waiting on one of `cleared` whose
 *  blockers are all cleared now. Returns their ids. */
export function mockUnblock(cleared: string[], because: string, at: string): string[] {
  const unblocked: string[] = [];
  for (const task of M.plannerTasks) {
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
          ...M.plannerTasks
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
export function mockRepeat(task: PlannerTask, at: string): string[] {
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
        ...M.plannerTasks
          .filter((item) => item.epic_id === task.epic_id && !item.parent_id && item.status === "new")
          .map((item) => item.position),
      ) + 1024,
  });
  M.plannerTasks.push(next);
  plannerRecord(
    "task",
    next.id,
    "created",
    `Created task "${next.title}" due ${due}, the next repeat of task ${task.id}`,
  );
  const created = [next.id];
  for (const child of M.plannerTasks
    .filter((item) => item.parent_id === task.id && !item.archived_at && !item.trashed_at)
    .sort((x, y) => x.position - y.position)) {
    const copy = fresh({
      parent_id: next.id,
      title: child.title,
      description: child.description,
      estimate_minutes: child.estimate_minutes,
      position: child.position,
    });
    M.plannerTasks.push(copy);
    plannerRecord("task", copy.id, "created", `Created sub-task "${copy.title}" of the next repeat of task ${task.id}`);
    created.push(copy.id);
  }
  task.repeated_as = next.id;
  return created;
}
/** Ids of the task's sub-tasks at any depth. */
export function mockDescendants(id: string): string[] {
  const out: string[] = [];
  for (let index = -1; index < out.length; index++) {
    const parent = index < 0 ? id : out[index];
    for (const task of M.plannerTasks) if (task.parent_id === parent) out.push(task.id);
  }
  return out;
}
/** Whether the task sits in core's `archived_tree` or `trashed_tree` (`HIDDEN_TASK_TREES`): it, a
 *  parent task or its epic has that flag. */
export function mockInTree(id: string, flag: "archived_at" | "trashed_at"): boolean {
  for (let task = M.plannerTasks.find((item) => item.id === id); task; ) {
    if (task[flag] || M.plannerEpics.find((epic) => epic.id === task!.epic_id)?.[flag]) return true;
    task = task.parent_id ? M.plannerTasks.find((item) => item.id === task!.parent_id) : undefined;
  }
  return false;
}
/** Like core's `normalize_range` (planner/calendar.rs): a known IANA zone; all-day dates as
 *  YYYY-MM-DD with the end after the start; otherwise RFC 3339 instants stored in UTC to the
 *  millisecond, the end after the start (or equal to it, for events). */
export function mockRange(allDay: boolean, start: string, end: string, timezone: string, allowZero: boolean) {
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
export function mockRemindAt(value: string | null): string | null {
  if (value === null) return null;
  const text = value.trim();
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/i.test(text) || Number.isNaN(Date.parse(text)))
    throw err("invalid", `"${value}" isn't a reminder time like 2026-12-10T08:00:00Z`);
  return new Date(text).toISOString().replace(/\.\d{3}Z$/, "Z");
}
export function plannerConflict(current: { revision: number }, expected: number) {
  if (current.revision !== expected)
    throw { code: "conflict", message: "Planner object changed; reload it.", current_hash: String(current.revision) };
}
export const isoDay = (value: string) => value.slice(0, 10);
export const plusDays = (value: string, days: number) => {
  const date = new Date(`${value}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
};
// Like core: a replacement is shown on its own dates, even when they are outside the original
// occurrence's day, and keeps the original occurrence key that cancelling or replacing it again uses.
export function mockEventOccurrences(event: PlannerEvent, from: string, to: string): EventOccurrence[] {
  const result = mockSeriesOccurrences(event, from, to).filter((item) => {
    const exception = M.plannerEventExceptions.get(`${event.id}:${item.occurrence_key}`);
    return !exception || (exception.action === "replaced" && !exception.replacement);
  });
  for (const [key, exception] of M.plannerEventExceptions) {
    if (!key.startsWith(`${event.id}:`) || exception.action !== "replaced" || !exception.replacement) continue;
    const occurrence_key = key.slice(event.id.length + 1),
      replacement = M.plannerEvents.find((item) => item.id === exception.replacement);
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

/** Like core's find_occurrence: the occurrence of `event` that `key` names, by its occurrence key
 *  (an ISO date) or its start (an RFC 3339 instant, looked up on its day in the event's zone). */
export function mockFindOccurrence(event: PlannerEvent, key: string): EventOccurrence | undefined {
  let day = key;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(key) || Number.isNaN(Date.parse(`${key}T00:00:00Z`))) {
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/i.test(key) || Number.isNaN(Date.parse(key)))
      throw err("invalid", "occurrence key must be an ISO date or timestamp");
    day = new Intl.DateTimeFormat("en-CA", { timeZone: event.timezone }).format(new Date(key));
  }
  return mockSeriesOccurrences(event, day, day).find((item) => item.occurrence_key === key || item.start_value === key);
}

/** Like core's retire_replacements: a series' replacements that no exception points at any more go
 *  to Trash, out of every listing. */
export function mockRetireReplacements(seriesId: string, at: string) {
  const current = new Set(
    [...M.plannerEventExceptions]
      .filter(([key, exception]) => key.startsWith(`${seriesId}:`) && exception.replacement)
      .map(([, exception]) => exception.replacement),
  );
  for (const event of M.plannerEvents)
    if (event.series_id === seriesId && !event.trashed_at && !current.has(event.id)) {
      event.archived_at ??= at;
      event.trashed_at = at;
      event.updated_at = at;
    }
}

const daysBetween = (from: string, to: string) =>
  Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400000);
const ruleParts = (rule: string) =>
  rule
    .replace(/^RRULE:/i, "")
    .split(";")
    .filter(Boolean);

/** Like core's planner/split.rs, for "This and following events": where a change to the occurrence
 *  `key` of the repeating `event` and every later one cuts the series. `whole` when nothing of the
 *  series shows before that occurrence (it is the first, or every earlier one was cancelled): the
 *  change then covers the entire series. */
export function mockCut(event: PlannerEvent, key: string) {
  const chosen = event.recurrence_rule ? mockFindOccurrence(event, key) : undefined;
  if (!chosen) throw err("invalid", "the requested occurrence does not belong to this series");
  const day = chosen.occurrence_key,
    earlier = mockSeriesOccurrences(event, isoDay(event.start_value), plusDays(day, -1)).map(
      (item) => item.occurrence_key,
    ),
    rule = ruleParts(event.recurrence_rule!),
    exceptions = [...M.plannerEventExceptions]
      .filter(([id]) => id.startsWith(`${event.id}:`))
      .map(([id, exception]) => ({ id, day: id.slice(event.id.length + 1), ...exception }));
  return {
    day,
    exceptions,
    whole: earlier.every((item) => M.plannerEventExceptions.get(`${event.id}:${item}`)?.action === "cancelled"),
    /** The series' rule ending at its last occurrence before the chosen one: UNTIL replaces any COUNT. */
    truncatedRule: () =>
      [...rule.filter((part) => !/^(COUNT|UNTIL)=/.test(part)), `UNTIL=${earlier.at(-1)!.replaceAll("-", "")}`].join(
        ";",
      ),
    /** A COUNT equal to the series' own is what is left of it; any other rule is taken as written. */
    continuedRule: (given: string | null) => {
      const count = (parts: string[]) => parts.find((part) => part.startsWith("COUNT="))?.slice(6);
      if (!given?.trim()) return null;
      const parts = ruleParts(given),
        total = count(rule);
      if (!total || count(parts) !== total || !earlier.length) return given;
      const left = Number(total) - earlier.length;
      if (left < 1) throw err("invalid", "the series has no occurrence left from that one on");
      return parts.map((part) => (part.startsWith("COUNT=") ? `COUNT=${left}` : part)).join(";");
    },
  };
}

/** Like core's carry_exceptions: gives `continued` the cancelled and edited occurrences `series`
 *  (as it was before the change) had after the cut, each at the occurrence as far from its start as
 *  it was from the chosen one. `continued` is the new series, or the series itself once rewritten
 *  whole. One with no such occurrence there, and any edit of the chosen occurrence itself, is
 *  dropped; so is every earlier one when the series was rewritten whole. */
export function mockCarryExceptions(
  series: PlannerEvent,
  cut: ReturnType<typeof mockCut>,
  continued: PlannerEvent,
  at: string,
) {
  const whole = continued.id === series.id,
    carried: [string, (typeof cut.exceptions)[number]][] = [];
  for (const exception of cut.exceptions) {
    if (exception.day < cut.day && !whole) continue;
    M.plannerEventExceptions.delete(exception.id);
    const target = plusDays(isoDay(continued.start_value), daysBetween(cut.day, exception.day));
    if (
      exception.day > cut.day &&
      mockSeriesOccurrences(series, exception.day, exception.day).length &&
      continued.recurrence_rule &&
      mockSeriesOccurrences(continued, target, target).some((item) => item.occurrence_key === target)
    )
      carried.push([target, exception]);
  }
  // Every old key is gone before a new one is written: within one series, an exception moved by
  // a day would otherwise meet its neighbour's that has not moved yet.
  for (const [target, exception] of carried) {
    M.plannerEventExceptions.set(`${continued.id}:${target}`, {
      action: exception.action,
      replacement: exception.replacement,
    });
    const replacement = M.plannerEvents.find(
      (item) => item.id === exception.replacement && item.series_id === series.id,
    );
    if (replacement && !whole)
      Object.assign(replacement, { series_id: continued.id, revision: replacement.revision + 1, updated_at: at });
  }
  mockRetireReplacements(series.id, at);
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

export function mockIcalPreview(content: string, sourceKind: string): IcalImportPreview {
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
          duplicate: M.importedIcal.has(`${sourceKind}:${key}`),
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
    planner_revision: M.plannerRevision,
    source_kind: sourceKind,
    candidates,
    duplicates: candidates.filter((item) => item.duplicate).length,
    warnings,
  };
}

export function mockOverlayRange(from: string, to: string): CalendarOverlayOccurrence[] {
  const source = M.mockCalendarSubscriptions.find((item) => item.visible);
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

/** An event input as the core stores it: fields left out are saved as null. */
export function eventFields(input: CreatePlannerEvent) {
  return {
    ...input,
    ...mockRange(input.all_day, input.start_value, input.end_value, input.timezone, true),
    meeting_url: input.meeting_url ?? null,
    epic_id: input.epic_id ?? null,
    color: input.color ?? null,
    recurrence_rule: input.recurrence_rule ?? null,
  };
}
