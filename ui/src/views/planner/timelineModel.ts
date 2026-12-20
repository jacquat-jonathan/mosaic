// The Board's timeline: where each task's bar starts and ends, which tasks are late because of what
// they wait on, and the date axis. Days are local ISO dates ("2026-12-15").
//
// Tasks have no start date of their own, so a bar starts on the first day of the task's planned work
// sessions, or else on the day the task was created; it ends on the due date, or, with no due date,
// on the last day of its planned work sessions. A task with neither a due date nor a planned session
// has no dates to draw and is listed apart (its created date alone says nothing about when it's due).

import type { PlannerEpic, PlannerTask, PlannerTaskSpan, PlannerTaskStatus } from "../../ipc/types";
import { isoDay } from "./calendarModel";
import { openBlockers, PLANNER_STATUSES, swimlanes, taskChildren } from "./plannerModel";
import { t, tc } from "../../i18n";
import { date as formatDate, monthName } from "../../i18n/format";

export type TimelineZoom = "day" | "week" | "month";
export type TimelineGroup = "epic" | "status";

/** Width of one day on the axis, by zoom. */
export const DAY_WIDTH: Record<TimelineZoom, number> = { day: 44, week: 14, month: 4 };

export interface TaskRange {
  start: string;
  end: string;
  /** Where the start came from: the first planned work session, or the created date. */
  startFrom: "session" | "created";
  /** Where the end came from: the due date, or the last planned work session. */
  endFrom: "due" | "session";
  /** Work is planned to start after the due date: the bar is drawn on the due date alone. */
  startsAfterDue: boolean;
}

/** A blocker that makes a task late: due after the task itself, or already overdue. */
export interface LateBlocker {
  task: PlannerTask;
  reason: "due-after" | "overdue";
}

export interface TimelineRow {
  task: PlannerTask;
  range: TaskRange;
  /** Sub-task depth under the epic (0 for a top-level task); always 0 when grouped by status. */
  depth: number;
  overdue: boolean;
  late: LateBlocker[];
}

export interface TimelineSection {
  id: string;
  title: string;
  color: string | null;
  rows: TimelineRow[];
}

const noon = (day: string) => new Date(`${day}T12:00:00`);
export const addDay = (day: string, days: number) => {
  const date = noon(day);
  date.setDate(date.getDate() + days);
  return isoDay(date);
};
/** Whole days from `from` to `to` (negative when `to` is earlier). */
export const daysBetween = (from: string, to: string) =>
  Math.round((noon(to).getTime() - noon(from).getTime()) / 86_400_000);
/** The local day of an RFC 3339 instant. */
const dayOf = (instant: string) => isoDay(new Date(instant));

/** The bar for `task`, or null when it has no dates (no due date and no planned work session). */
export function taskRange(task: PlannerTask, span: PlannerTaskSpan | undefined): TaskRange | null {
  const due = task.due_date;
  if (!due && !span) return null;
  const startFrom = span ? "session" : "created";
  let start = span ? span.first_day : dayOf(task.created_at);
  const end = due ?? span!.last_day;
  const startsAfterDue = !!span && !!due && start > due;
  // A task created after its due date (or planned after it) still shows on its due date.
  if (start > end) start = end;
  return { start, end, startFrom, endFrom: due ? "due" : "session", startsAfterDue };
}

/** Whether `task` is past its due date and not done. */
export const isOverdue = (task: PlannerTask, today: string) =>
  task.status !== "done" && !!task.due_date && task.due_date < today;

/**
 * The open blockers that make `task` late: one due after `task`'s own due date, or one already overdue.
 * A done task is never late; done, archived and deleted blockers don't count (see openBlockers).
 */
export function lateBlockers(task: PlannerTask, tasks: PlannerTask[], today: string): LateBlocker[] {
  if (task.status === "done") return [];
  return openBlockers(task, tasks).flatMap((blocker): LateBlocker[] => {
    if (isOverdue(blocker, today)) return [{ task: blocker, reason: "overdue" }];
    if (blocker.due_date && task.due_date && blocker.due_date > task.due_date)
      return [{ task: blocker, reason: "due-after" }];
    return [];
  });
}

/** "Late: waits on “Design”, which is overdue" — or "" when not late. */
export function lateText(late: LateBlocker[]): string {
  if (!late.length) return "";
  return t("Late: waits on {tasks}", {
    tasks: late
      .map(({ task, reason }) =>
        reason === "overdue"
          ? tc("late blocker", "“{title}”, which is overdue", { title: task.title })
          : tc("late blocker", "“{title}”, due {date}", { title: task.title, date: task.due_date }),
      )
      .join("; "),
  });
}

/** Tasks in Board order: each top-level task followed by its sub-tasks, with their depth. */
function boardOrder(roots: PlannerTask[], children: Map<string, PlannerTask[]>) {
  const out: { task: PlannerTask; depth: number }[] = [];
  const visit = (task: PlannerTask, depth: number) => {
    out.push({ task, depth });
    for (const child of children.get(task.id) ?? []) visit(child, depth + 1);
  };
  for (const root of roots) visit(root, 0);
  return out;
}

/**
 * The timeline's sections and the tasks with no dates. `all` is every task the Board loaded (for the
 * hierarchy and the blockers); `shown(task)` says whether a task passes the Board's filters.
 */
export function timelineSections(
  epics: PlannerEpic[],
  all: PlannerTask[],
  spans: PlannerTaskSpan[],
  group: TimelineGroup,
  today: string,
  shown: (task: PlannerTask, epicId: string | null) => boolean,
): { sections: TimelineSection[]; undated: PlannerTask[] } {
  const spanOf = new Map(spans.map((span) => [span.task_id, span]));
  const children = taskChildren(all);
  const lanes = swimlanes(epics, all).map((lane) => ({
    lane,
    tasks: boardOrder(lane.tasks, children).filter(({ task }) => shown(task, lane.id)),
  }));
  const undated: PlannerTask[] = [];
  const row = (task: PlannerTask, depth: number): TimelineRow | null => {
    const range = taskRange(task, spanOf.get(task.id));
    if (!range) {
      undated.push(task);
      return null;
    }
    return { task, range, depth, overdue: isOverdue(task, today), late: lateBlockers(task, all, today) };
  };
  let sections: TimelineSection[];
  if (group === "epic") {
    sections = lanes.map(({ lane, tasks }) => ({
      id: lane.id ?? "__unassigned",
      title: lane.title,
      color: lane.color,
      rows: tasks.flatMap(({ task, depth }) => row(task, depth) ?? []),
    }));
  } else {
    const byStatus = new Map<PlannerTaskStatus, TimelineRow[]>();
    for (const { task } of lanes.flatMap((item) => item.tasks)) {
      const made = row(task, 0);
      if (made) byStatus.set(task.status, [...(byStatus.get(task.status) ?? []), made]);
    }
    sections = PLANNER_STATUSES.map((status) => ({
      id: status.id,
      title: t(status.title),
      color: null,
      rows: byStatus.get(status.id) ?? [],
    }));
  }
  return { sections: sections.filter((section) => section.rows.length), undated };
}

/**
 * The days the axis covers: every bar and today, with a little room on each side, and at least
 * `minDays` (enough to fill the width on screen, and to show the last label drawn after its bar).
 */
export function timelineBounds(rows: TimelineRow[], today: string, zoom: TimelineZoom, minDays = 0) {
  let from = today,
    to = today;
  for (const { range } of rows) {
    if (range.start < from) from = range.start;
    if (range.end > to) to = range.end;
  }
  const pad = zoom === "day" ? 3 : zoom === "week" ? 7 : 30;
  from = addDay(from, -pad);
  to = addDay(to, pad);
  // Start on a Monday (week) or the 1st (month), so the ticks line up with the grid.
  if (zoom === "week") from = addDay(from, -((noon(from).getDay() + 6) % 7));
  if (zoom === "month") from = `${from.slice(0, 7)}-01`;
  if (daysBetween(from, to) + 1 < minDays) to = addDay(from, minDays - 1);
  return { from, to };
}

/** About how wide a bar's title is drawn (the timeline's 12px text), to tell whether it fits in its bar. */
export const labelWidth = (title: string) => Math.ceil(title.length * 6.8) + 12;

export interface TimelineTick {
  day: string;
  /** Days from the axis start. */
  offset: number;
  label: string;
}

/** "Jan 5". */
const dayLabel = (date: Date) => formatDate(date, { month: "short", day: "numeric" }, "en-US");

/** Axis labels: every day (day zoom), every Monday (week) or every 1st of the month (month). */
export function timelineTicks(from: string, to: string, zoom: TimelineZoom): TimelineTick[] {
  const ticks: TimelineTick[] = [];
  const total = daysBetween(from, to);
  for (let offset = 0; offset <= total; offset++) {
    const day = addDay(from, offset),
      date = noon(day);
    // The month is named on the 1st (a longer label on the first day would run into the next one).
    if (zoom === "day")
      ticks.push({ day, offset, label: date.getDate() === 1 ? dayLabel(date) : String(date.getDate()) });
    else if (zoom === "week" && date.getDay() === 1) ticks.push({ day, offset, label: dayLabel(date) });
    else if (zoom === "month" && date.getDate() === 1)
      ticks.push({
        day,
        offset,
        label:
          date.getMonth() === 0 || !ticks.length
            ? formatDate(date, { month: "short", year: "numeric" }, "en-US")
            : monthName(date.getMonth(), "short", "en-US"),
      });
  }
  return ticks;
}

/** "Dec 3" or "Dec 3, 2027" for a day outside the current year. */
export function shortDay(day: string, today: string): string {
  const date = noon(day);
  return day.slice(0, 4) === today.slice(0, 4)
    ? dayLabel(date)
    : formatDate(date, { month: "short", day: "numeric", year: "numeric" }, "en-US");
}
