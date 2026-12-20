import type { PlannerEpic, PlannerTask, PlannerTaskStatus } from "../../ipc/types";
import { msgc, t, type MessageKey } from "../../i18n";

export const PLANNER_STATUSES: { id: PlannerTaskStatus; title: MessageKey }[] = [
  { id: "new", title: msgc("task status", "New") },
  { id: "blocked", title: msgc("task status", "Blocked") },
  { id: "in-progress", title: msgc("task status", "In progress") },
  { id: "in-qa", title: msgc("task status", "In QA") },
  { id: "done", title: msgc("task status", "Done") },
];

/** A status's title in the interface's language; an unknown status shows its id. */
export function statusTitle(id: string): string {
  const status = PLANNER_STATUSES.find((item) => item.id === id);
  return status ? t(status.title) : id;
}

export interface Swimlane {
  id: string | null;
  title: string;
  color: string | null;
  epic: PlannerEpic | null;
  tasks: PlannerTask[];
}

export type PlannerLifecycle = "active" | "archived" | "trash";

export function taskLifecycles(tasks: PlannerTask[], epics: PlannerEpic[]): Map<string, PlannerLifecycle> {
  const byId = new Map(tasks.map((task) => [task.id, task])),
    epicById = new Map(epics.map((epic) => [epic.id, epic])),
    resolved = new Map<string, PlannerLifecycle>(),
    resolving = new Set<string>();
  const lifecycle = (id: string): PlannerLifecycle => {
    const known = resolved.get(id);
    if (known) return known;
    const task = byId.get(id);
    if (!task) return "active";
    if (resolving.has(id)) return "active";
    resolving.add(id);
    const taskEpic = epicById.get(task.epic_id ?? "");
    let value: PlannerLifecycle =
      task.trashed_at || taskEpic?.trashed_at
        ? "trash"
        : task.archived_at || taskEpic?.archived_at
          ? "archived"
          : "active";
    if (task.parent_id) {
      const parent = lifecycle(task.parent_id);
      if (parent === "trash" || (parent === "archived" && value === "active")) value = parent;
    }
    resolving.delete(id);
    resolved.set(id, value);
    return value;
  };
  for (const task of tasks) lifecycle(task.id);
  return resolved;
}

/**
 * What the Board shows for `lifecycle`: the tasks in it, and the epics in it or holding one of
 * those tasks.
 */
export function boardSlices(
  rawEpics: PlannerEpic[],
  rawTasks: PlannerTask[],
  lifecycle: PlannerLifecycle,
): { epics: PlannerEpic[]; tasks: PlannerTask[] } {
  const taskLifecycle = taskLifecycles(rawTasks, rawEpics),
    nextTasks = rawTasks.filter((item) => taskLifecycle.get(item.id) === lifecycle),
    nextEpics = rawEpics.filter(
      (item) =>
        (lifecycle === "active"
          ? !item.archived_at && !item.trashed_at
          : lifecycle === "archived"
            ? !!item.archived_at && !item.trashed_at
            : !!item.trashed_at) || nextTasks.some((task) => task.epic_id === item.id),
    );
  return { epics: nextEpics, tasks: nextTasks };
}

export function taskChildren(tasks: PlannerTask[]): Map<string, PlannerTask[]> {
  const children = new Map<string, PlannerTask[]>();
  for (const task of tasks) {
    if (!task.parent_id) continue;
    const siblings = children.get(task.parent_id) ?? [];
    siblings.push(task);
    children.set(task.parent_id, siblings);
  }
  for (const siblings of children.values()) siblings.sort((a, b) => a.position - b.position);
  return children;
}

export function descendantsFrom(children: Map<string, PlannerTask[]>, parentId: string): PlannerTask[] {
  const out: PlannerTask[] = [];
  const pending = [...(children.get(parentId) ?? [])].reverse();
  while (pending.length) {
    const task = pending.pop()!;
    out.push(task);
    const nested = children.get(task.id);
    if (nested) for (let index = nested.length - 1; index >= 0; index--) pending.push(nested[index]);
  }
  return out;
}

/**
 * Count the unfinished tasks under `parentId`, at any depth, as the core does before completing it:
 * an archived or trashed subtask is skipped together with everything under it.
 */
export function openSubtaskCount(tasks: PlannerTask[], parentId: string): number {
  const children = taskChildren(tasks);
  let open = 0;
  const pending = [...(children.get(parentId) ?? [])];
  while (pending.length) {
    const task = pending.pop()!;
    if (task.archived_at || task.trashed_at) continue;
    if (task.status !== "done") open++;
    pending.push(...(children.get(task.id) ?? []));
  }
  return open;
}

export function descendants(tasks: PlannerTask[], parentId: string): PlannerTask[] {
  return descendantsFrom(taskChildren(tasks), parentId);
}

export function swimlanes(epics: PlannerEpic[], tasks: PlannerTask[]): Swimlane[] {
  const roots = new Map<string | null, PlannerTask[]>();
  for (const task of tasks) {
    if (task.parent_id !== null) continue;
    const siblings = roots.get(task.epic_id) ?? [];
    siblings.push(task);
    roots.set(task.epic_id, siblings);
  }
  for (const siblings of roots.values()) siblings.sort((a, b) => a.position - b.position);
  const active: Swimlane[] = [...epics]
    .sort((a, b) => a.position - b.position)
    .map((epic) => ({
      id: epic.id,
      title: epic.title,
      color: epic.color,
      epic,
      tasks: roots.get(epic.id) ?? [],
    }));
  active.push({
    id: null,
    title: t("Unassigned"),
    color: null,
    epic: null,
    tasks: roots.get(null) ?? [],
  });
  return active;
}

/** The Board's search and filters, as `filterLanes` reads them. */
export interface LaneFilters {
  search: string;
  /** "" for every status. */
  status: PlannerTaskStatus | "";
  /** An epic id, "__unassigned", or "" for every epic. */
  epic: string;
}

/**
 * The Board's lanes and cards under its search and filters. A card stays when it, or any task under
 * it at any depth, matches, so a parent shows when only a subtask matches. This differs on purpose
 * from the timeline's `matchesFilters` (TimelineView.tsx), which looks at one task at a time.
 */
export function filterLanes(
  lanes: Swimlane[],
  hierarchy: Map<string, PlannerTask[]>,
  { search, status: statusFilter, epic: epicFilter }: LaneFilters,
): Swimlane[] {
  return lanes
    .filter((lane) => !epicFilter || (epicFilter === "__unassigned" ? lane.id === null : lane.id === epicFilter))
    .map((lane) => ({
      ...lane,
      tasks: lane.tasks.filter((task) => {
        const needle = search.trim().toLowerCase();
        if (!statusFilter && !needle) return true;
        const family = [task, ...descendantsFrom(hierarchy, task.id)];
        return (
          (!statusFilter || family.some((item) => item.status === statusFilter)) &&
          (!needle || family.some((item) => `${item.title}\n${item.description}`.toLowerCase().includes(needle)))
        );
      }),
    }));
}

/** Return active epics in their new persisted order. A null target means last, before Unassigned. */
export function reorderEpics(epics: PlannerEpic[], movedId: string, beforeId: string | null): PlannerEpic[] {
  return reorderByPosition(epics, movedId, beforeId);
}

/** Reorder tasks supplied from a single sibling group, without changing their parents or statuses. */
export function reorderTasks(tasks: PlannerTask[], movedId: string, beforeId: string | null): PlannerTask[] {
  return reorderByPosition(tasks, movedId, beforeId);
}

/**
 * Where a task dropped on `target`'s card lands: just before it, among the target's siblings (same
 * epic, parent and status). `shifted` holds the siblings whose positions change, already renumbered.
 */
export function dropPlan(
  tasks: PlannerTask[],
  target: PlannerTask,
  dragged: PlannerTask,
): { position: number; shifted: PlannerTask[] } {
  const siblings = tasks.filter(
      (item) =>
        item.id !== dragged.id &&
        item.epic_id === target.epic_id &&
        item.parent_id === target.parent_id &&
        item.status === target.status,
    ),
    // reorderTasks renumbers the column when there is no gap left before the target.
    placed = reorderTasks(
      [...siblings, { ...dragged, epic_id: target.epic_id, parent_id: target.parent_id, status: target.status }],
      dragged.id,
      target.id,
    ),
    position = placed.find((item) => item.id === dragged.id)!.position,
    shifted = placed.filter(
      (item) =>
        item.id !== dragged.id && siblings.find((sibling) => sibling.id === item.id)?.position !== item.position,
    );
  return { position, shifted };
}

/**
 * The position a task moved to `status` in `epicId` is sent with: `requestedPosition` when there is
 * one, else after the last of its siblings there (same epic, parent and status).
 */
export function statusMovePlan(
  tasks: PlannerTask[],
  task: PlannerTask,
  epicId: string | null,
  status: PlannerTaskStatus,
  requestedPosition?: number,
): number {
  return (
    requestedPosition ??
    Math.max(
      0,
      ...tasks
        .filter(
          (item) =>
            item.id !== task.id &&
            item.epic_id === epicId &&
            item.parent_id === task.parent_id &&
            item.status === status,
        )
        .map((item) => item.position),
    ) + 1024
  );
}

function reorderByPosition<T extends { id: string; position: number }>(
  items: T[],
  movedId: string,
  beforeId: string | null,
): T[] {
  const ordered = [...items].sort((a, b) => a.position - b.position),
    moved = ordered.find((epic) => epic.id === movedId);
  if (!moved || beforeId === movedId) return ordered;
  const remaining = ordered.filter((epic) => epic.id !== movedId),
    target = beforeId === null ? remaining.length : remaining.findIndex((epic) => epic.id === beforeId);
  const index = target < 0 ? remaining.length : target,
    previous = remaining[index - 1],
    next = remaining[index];
  if (!previous || !next || next.position - previous.position > 1) {
    const position = !previous
      ? (next?.position ?? 1024) - 1024
      : !next
        ? previous.position + 1024
        : Math.floor((previous.position + next.position) / 2);
    remaining.splice(index, 0, { ...moved, position });
    return remaining;
  }
  remaining.splice(index, 0, moved);
  return remaining.map((epic, normalizedIndex) => ({ ...epic, position: (normalizedIndex + 1) * 1024 }));
}

export function subtaskProgress(tasks: PlannerTask[], parentId: string): { done: number; total: number } {
  const nested = descendants(tasks, parentId);
  return { done: nested.filter((task) => task.status === "done").length, total: nested.length };
}

/**
 * The tasks `task` still waits on, in its `blocked_by` order. A blocker that is done, archived or
 * deleted no longer holds it up, and neither does one missing from `tasks` (the Board lists only
 * active tasks, so an archived or deleted blocker is not there). A caller asking for many tasks passes
 * the tasks by id, made once, instead of the list.
 */
export function openBlockers(
  task: PlannerTask,
  tasks: PlannerTask[] | ReadonlyMap<string, PlannerTask>,
): PlannerTask[] {
  if (!task.blocked_by?.length) return [];
  const byId = Array.isArray(tasks) ? new Map(tasks.map((item) => [item.id, item])) : tasks;
  return task.blocked_by
    .map((id) => byId.get(id))
    .filter((item): item is PlannerTask => !!item && item.status !== "done" && !item.archived_at && !item.trashed_at);
}

/** The tasks that wait on the task `id`. */
export function tasksWaitingOn(id: string, tasks: PlannerTask[]): PlannerTask[] {
  return tasks.filter((item) => item.blocked_by?.includes(id));
}

/** "Parent › Child" for a sub-task, the title for a top-level task. */
export function taskPath(task: PlannerTask, tasks: PlannerTask[]): string {
  const byId = new Map(tasks.map((item) => [item.id, item])),
    names = [task.title];
  for (let parent = byId.get(task.parent_id ?? ""), depth = 0; parent && depth < 20; depth++) {
    names.unshift(parent.title);
    parent = byId.get(parent.parent_id ?? "");
  }
  return names.join(" › ");
}
