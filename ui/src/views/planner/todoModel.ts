import { dayStamp } from "../../daily";
import type { PlannerEpic, PlannerTask, PlannerTaskStatus, PlannerTodo, PlannerTodoSection } from "../../ipc/types";
import { type PlannerLifecycle, statusTitle as titleOfStatus } from "./plannerModel";
import { t, tc } from "../../i18n";
import { date as formatDate } from "../../i18n/format";

export const statusTitle = (task: PlannerTask) => titleOfStatus(task.status);

export interface Shown {
  title: string;
  task: PlannerTask | null;
  epic: PlannerEpic | null;
  /** The Board task's state: its status, or Archived / Deleted. */
  state: string | null;
  missing: boolean;
}

/**
 * What a to-do shows: its own text, or its Board task's live title, epic and state. The state
 * follows the task's lifecycle, so a task under an archived or deleted parent task (at any depth)
 * or epic reads as Archived or Deleted, as it does on the Board.
 */
export function describeTodo(
  todo: PlannerTodo,
  tasks: Map<string, PlannerTask>,
  epics: Map<string, PlannerEpic>,
  lifecycles: Map<string, PlannerLifecycle>,
): Shown {
  if (!todo.task_id) return { title: todo.title, task: null, epic: null, state: null, missing: false };
  const task = tasks.get(todo.task_id);
  if (!task) return { title: t("Task no longer available"), task: null, epic: null, state: null, missing: true };
  const epic = (task.epic_id && epics.get(task.epic_id)) || null;
  const lifecycle = lifecycles.get(task.id) ?? "active";
  const state =
    lifecycle === "trash"
      ? tc("task state", "Deleted")
      : lifecycle === "archived"
        ? tc("task state", "Archived")
        : statusTitle(task);
  return { title: task.title, task, epic, state, missing: false };
}

/** "Due today", "Due tomorrow", "Overdue · 9 Dec" or "Due 12 Dec". */
export function dueLabel(date: string, now: Date) {
  const today = dayStamp(now),
    tomorrow = dayStamp(new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1));
  const day = formatDate(new Date(`${date}T12:00:00`), { day: "numeric", month: "short" }, []);
  if (date < today) return { text: t("Overdue · {day}", { day }), tone: "late" };
  if (date === today) return { text: t("Due today"), tone: "soon" };
  if (date === tomorrow) return { text: t("Due tomorrow"), tone: "soon" };
  return { text: t("Due {day}", { day }), tone: undefined };
}

/** Where a drop lands relative to the row or section under the pointer. */
export type DropMark = { id: string; after: boolean } | null;

/**
 * The id to put `todoId` before so that it ends up past the last open item in `sectionId`.
 * `todos` is the stored order (ticked items included), `open` the open ones in that order.
 */
export function endOfSectionBefore(
  todos: PlannerTodo[],
  open: PlannerTodo[],
  todoId: string,
  sectionId: string | null,
): string | null {
  // Past the last open item in the destination section means right after it in the stored order:
  // a ticked item keeps its place, so it can sit anywhere, including before the last open one.
  const others = todos.filter((item) => item.id !== todoId),
    last = open.filter((item) => item.id !== todoId && (item.section_id ?? null) === sectionId).at(-1);
  return last ? (others[others.indexOf(last) + 1]?.id ?? null) : null;
}

/**
 * The id to put item `id` before to move it one place up (-1) or down (1) in `items`, or
 * undefined when it is already at that end (or isn't in `items`).
 */
export function stepBefore(items: { id: string }[], id: string, offset: -1 | 1): string | null | undefined {
  const index = items.findIndex((item) => item.id === id);
  if (index < 0 || (offset === -1 && index === 0) || (offset === 1 && index === items.length - 1)) return undefined;
  return offset === -1 ? items[index - 1].id : (items[index + 2]?.id ?? null);
}

/** The open to-dos in `sectionId`, in order. */
export const openInSection = (open: PlannerTodo[], sectionId: string | null) =>
  open.filter((item) => (item.section_id ?? null) === sectionId);

/**
 * The id to put `source` before when it is dropped on the open to-do `todo` (`mark` says whether
 * on its lower half), or undefined when the drop leaves it where it is.
 */
export function todoDropBefore(
  open: PlannerTodo[],
  source: PlannerTodo,
  todo: PlannerTodo,
  mark: DropMark,
): string | null | undefined {
  if (source.id === todo.id) return undefined;
  const targetSectionId = todo.section_id ?? null;
  const sectionOpen = openInSection(open, targetSectionId);
  const index = sectionOpen.findIndex((item) => item.id === todo.id);
  const after = mark?.id === todo.id ? mark.after : false;
  const before = after ? (sectionOpen[index + 1]?.id ?? null) : todo.id;
  if (before === source.id && (source.section_id ?? null) === targetSectionId) return undefined;
  return before;
}

/**
 * The id to put section `source` before when it is dropped on section `sectionId` (`mark` says
 * whether on its lower half), or undefined when the drop leaves it where it is.
 */
export function sectionDropBefore(
  sections: PlannerTodoSection[],
  source: PlannerTodoSection,
  sectionId: string,
  mark: DropMark,
): string | null | undefined {
  if (source.id === sectionId) return undefined;
  const index = sections.findIndex((item) => item.id === sectionId);
  const after = mark?.id === sectionId ? mark.after : false;
  const before = after ? (sections[index + 1]?.id ?? null) : sectionId;
  if (before === source.id) return undefined;
  return before;
}

/**
 * The Board task picker's group key for tasks without an epic. The Board and the timeline use
 * "__unassigned"; this one is internal to the picker, so it stays as it is.
 */
export const UNASSIGNED_EPIC = "__unassigned__";

/** One epic group in the Board task picker, with how many of the offered tasks it holds. */
export interface PickerEpicOption {
  id: string;
  title: string;
  color: string | null;
  count: number;
  position: number;
}

/**
 * The picker's epic groups for `tasks`, by epic position (then title), with Unassigned last.
 * Not `unscheduledTaskModel.openTaskGroups`: that one builds subtask trees, splits by status and
 * keys tasks without an epic "__none".
 */
export function pickerEpicOptions(tasks: PlannerTask[], epics: Map<string, PlannerEpic>): PickerEpicOption[] {
  const counts = new Map<string, number>();
  for (const task of tasks) {
    const key = task.epic_id ?? UNASSIGNED_EPIC;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const entries: PickerEpicOption[] = [];
  for (const [key, count] of counts.entries()) {
    if (key === UNASSIGNED_EPIC) {
      entries.push({ id: key, title: t("Unassigned"), color: null, count, position: Number.MAX_SAFE_INTEGER });
    } else {
      const epic = epics.get(key);
      entries.push({
        id: key,
        title: epic?.title ?? t("Unassigned"),
        color: epic?.color ?? null,
        count,
        position: epic?.position ?? Number.MAX_SAFE_INTEGER - 1,
      });
    }
  }
  return entries.sort((a, b) => a.position - b.position || a.title.localeCompare(b.title));
}

/** The tasks in the picker's chosen epic group ("all" keeps every task, as the same array). */
export const tasksInEpicFilter = (tasks: PlannerTask[], epicFilter: string) =>
  epicFilter === "all" ? tasks : tasks.filter((task) => (task.epic_id ?? UNASSIGNED_EPIC) === epicFilter);

/**
 * The tasks with the chosen status whose title, epic title or status title contains `needle`
 * (already trimmed and lower-cased; empty matches every task).
 */
export const pickerMatches = (
  tasks: PlannerTask[],
  statusFilter: PlannerTaskStatus | "all",
  needle: string,
  epics: Map<string, PlannerEpic>,
) =>
  tasks.filter((task) => {
    if (statusFilter !== "all" && task.status !== statusFilter) return false;
    if (!needle) return true;
    const epicTitle = (task.epic_id && epics.get(task.epic_id)?.title) || t("Unassigned");
    return (
      task.title.toLowerCase().includes(needle) ||
      epicTitle.toLowerCase().includes(needle) ||
      statusTitle(task).toLowerCase().includes(needle)
    );
  });

/** The `shown` tasks grouped under the epic options that hold any of them, in the options' order. */
export function pickerGroups(shown: PlannerTask[], epicOptions: PickerEpicOption[]) {
  const byEpic = new Map<string, PlannerTask[]>();
  for (const task of shown) {
    const key = task.epic_id ?? UNASSIGNED_EPIC;
    const list = byEpic.get(key);
    if (list) list.push(task);
    else byEpic.set(key, [task]);
  }
  return epicOptions
    .filter((option) => byEpic.has(option.id))
    .map((option) => ({ ...option, items: byEpic.get(option.id)! }));
}
