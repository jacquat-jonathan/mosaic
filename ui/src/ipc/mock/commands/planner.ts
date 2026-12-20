// The mock's planner commands: summary, activity, epics, tasks and work sessions.

import type {
  CreatePlannerEpic,
  CreatePlannerTask,
  CreatePlannerWorkSession,
  MovePlannerTask,
  PlannerEpic,
  PlannerTask,
  PlannerTaskStatus,
  PlannerWorkSession,
  UpdatePlannerEpic,
  UpdatePlannerTask,
  UpdatePlannerWorkSession,
} from "../../types";
import type { BoardColumn, commands, TaskSpan } from "../../bindings";
import { openSubtaskCount } from "../../../views/planner/plannerModel";
import { M } from "../state";
import { err, checkGeneration } from "../files";
import {
  plannerNow,
  plannerPlaceBefore,
  nextPlannerId,
  plannerChanged,
  plannerRecord,
  mockEnsureEditable,
  mockEnsurePlanningDestination,
  mockTaskHidden,
  plannerTaskCopy,
  mockTaskRule,
  ONLY_TOP_LEVEL_REPEATS,
  mockUnblock,
  mockRepeat,
  mockDescendants,
  mockInTree,
  mockRange,
  mockRemindAt,
  plannerConflict,
  plusDays,
} from "../planner";

/** Compares the way SQLite's default (binary) collation orders text, which core's lists use. */
const byText = (x: string, y: string) => (x < y ? -1 : x > y ? 1 : 0);

/** Like core: an epic's colour is trimmed and must be 1–64 bytes. */
function mockEpicColor(value: string) {
  const color = value.trim();
  const bytes = new TextEncoder().encode(color).length;
  if (bytes === 0 || bytes > 64) throw err("invalid", "Epic color must be 1–64 characters");
  return color;
}

/** The highest Board column limit core takes (`MAX_COLUMN_LIMIT`). */
const MAX_COLUMN_LIMIT = 999;
const COLUMN_TITLES = { new: "New", blocked: "Blocked", "in-progress": "In progress", "in-qa": "In QA", done: "Done" };

/** Like core's `board_columns`: each column's cards on the active Board (top-level tasks outside the
 *  archive and Trash, in an epic that is neither) and its limit. */
function mockBoardColumns(): BoardColumn[] {
  const epics = new Map(M.plannerEpics.map((epic) => [epic.id, epic]));
  return (Object.keys(COLUMN_TITLES) as PlannerTaskStatus[]).map((status) => ({
    status,
    tasks: M.plannerTasks.filter((task) => {
      const epic = task.epic_id ? epics.get(task.epic_id) : undefined;
      return (
        task.status === status &&
        !task.parent_id &&
        !task.archived_at &&
        !task.trashed_at &&
        !epic?.archived_at &&
        !epic?.trashed_at
      );
    }).length,
    limit: M.plannerColumnLimits.get(status) ?? null,
  }));
}

export const plannerCommands = {
  plannerBoardColumns: async (generation) => {
    checkGeneration(generation);
    return mockBoardColumns();
  },
  plannerSetColumnLimit: async (status, limit, generation) => {
    checkGeneration(generation);
    if (limit !== null && !(Number.isInteger(limit) && limit >= 1 && limit <= MAX_COLUMN_LIMIT))
      throw err("invalid", `a column limit is a whole number from 1 to ${MAX_COLUMN_LIMIT}, or none to remove it`);
    if ((M.plannerColumnLimits.get(status) ?? null) === limit) return mockBoardColumns();
    if (limit === null) M.plannerColumnLimits.delete(status);
    else M.plannerColumnLimits.set(status, limit);
    const title = COLUMN_TITLES[status];
    plannerRecord(
      "board_column",
      status,
      "updated",
      limit === null ? `Removed the ${title} column's limit` : `Set the ${title} column's limit to ${limit}`,
    );
    plannerChanged([]);
    return mockBoardColumns();
  },
  plannerSummary: async (generation) => {
    checkGeneration(generation);
    return {
      schema_version: 1,
      revision: M.plannerRevision,
      epics: M.plannerEpics.length,
      tasks: M.plannerTasks.length,
      work_sessions: M.plannerWorkSessions.length,
      events: M.plannerEvents.filter((event) => !event.series_id).length,
      is_empty:
        M.plannerEpics.length === 0 &&
        M.plannerTasks.length === 0 &&
        M.plannerWorkSessions.length === 0 &&
        M.plannerEvents.length === 0,
    };
  },
  plannerActivity: async (entityKind, entityId, generation) => {
    checkGeneration(generation);
    const a: Record<string, unknown> = { entityKind, entityId };
    return M.plannerActivities
      .filter((item) => item.entity_kind === a.entityKind && item.entity_id === a.entityId)
      .map((item) => structuredClone(item));
  },
  plannerEpics: async (includeArchived, includeTrashed, generation) => {
    checkGeneration(generation);
    const a: Record<string, unknown> = { includeArchived, includeTrashed };
    return M.plannerEpics
      .filter(
        (epic) => (a.includeArchived || !epic.archived_at || epic.trashed_at) && (a.includeTrashed || !epic.trashed_at),
      )
      .sort((x, y) => x.position - y.position)
      .map((epic) => ({ ...epic }));
  },
  plannerTasks: async (includeArchived, includeTrashed, generation) => {
    checkGeneration(generation);
    const a: Record<string, unknown> = { includeArchived, includeTrashed };
    return M.plannerTasks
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
      const color = mockEpicColor(input.color);
      const at = plannerNow(),
        epic: PlannerEpic = {
          id: nextPlannerId("epic"),
          title,
          description: input.description,
          color,
          // Like core: after the highest position, which isn't the last epic once they're reordered.
          position: Math.max(0, ...M.plannerEpics.map((item) => item.position)) + 1024,
          revision: 1,
          created_at: at,
          updated_at: at,
          archived_at: null,
          trashed_at: null,
        };
      M.plannerEpics.push(epic);
      plannerRecord("epic", epic.id, "created", "Created epic");
      plannerChanged([epic.id]);
      return { ...epic };
    }
  },
  plannerUpdateEpic: async (id, input, generation) => {
    checkGeneration(generation);
    const a: Record<string, unknown> = { id, input };
    {
      const epic = M.plannerEpics.find((item) => item.id === a.id);
      if (!epic) throw err("not_found", "Planner epic not found");
      const input = a.input as UpdatePlannerEpic;
      if (typeof input.position === "number" && Math.abs(input.position) > 2 ** 52)
        throw err("invalid", "Position is out of range");
      plannerConflict(epic, input.expected_revision);
      if (typeof input.title === "string" && !input.title.trim()) throw err("invalid", "Epic title cannot be empty");
      const color = typeof input.color === "string" ? mockEpicColor(input.color) : epic.color;
      if (typeof input.title === "string") epic.title = input.title.trim();
      if (typeof input.description === "string") epic.description = input.description;
      epic.color = color;
      if (input.before_id)
        epic.position = plannerPlaceBefore(
          M.plannerEpics.filter((item) => item.id !== epic.id),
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
      const epic = M.plannerEpics.find((item) => item.id === a.id);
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
      const inEpic = M.plannerTasks.filter((task) => task.epic_id === epic.id).map((task) => task.id);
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
      const epic = M.plannerEpics.find((item) => item.id === a.id);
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
      const epic = M.plannerEpics.find((item) => item.id === a.id);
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
      if (input.epic_id && !M.plannerEpics.some((epic) => epic.id === input.epic_id && !epic.trashed_at))
        throw err("not_found", "Planner epic not found");
      const parent = input.parent_id ? M.plannerTasks.find((task) => task.id === input.parent_id) : null;
      if (input.parent_id && !parent) throw err("not_found", "Planner parent task not found");
      if (parent && parent.epic_id !== input.epic_id) throw err("invalid", "A subtask must use its parent's epic");
      const recurrence_rule = mockTaskRule(input.recurrence_rule);
      if (recurrence_rule && input.parent_id) throw err("invalid", ONLY_TOP_LEVEL_REPEATS);
      mockEnsurePlanningDestination(input.epic_id, input.parent_id);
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
              ...M.plannerTasks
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
      M.plannerTasks.push(task);
      plannerRecord("task", task.id, "created", "Created task");
      plannerChanged([task.id]);
      return plannerTaskCopy(task);
    }
  },
  plannerUpdateTask: async (id, input, generation) => {
    checkGeneration(generation);
    const a: Record<string, unknown> = { id, input };
    {
      const task = M.plannerTasks.find((item) => item.id === a.id);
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
      const task = M.plannerTasks.find((item) => item.id === a.id);
      if (!task) throw err("not_found", "Planner task not found");
      const input = a.input as MovePlannerTask;
      if (Math.abs(input.position) > 2 ** 52) throw err("invalid", "Position is out of range");
      plannerConflict(task, input.expected_revision);
      mockEnsureEditable(task.id);
      if ((task.status === "done") !== (input.status === "done"))
        throw err("invalid", "Use the complete or reopen operation when crossing the Done boundary");
      if (input.epic_id && !M.plannerEpics.some((epic) => epic.id === input.epic_id && !epic.trashed_at))
        throw err("not_found", "Planner epic not found");
      if (input.parent_id && task.recurrence_rule)
        throw err("invalid", "a repeating task can't become a sub-task; turn off repeating first");
      const descendants = new Set<string>();
      let changed = true;
      while (changed) {
        changed = false;
        for (const item of M.plannerTasks)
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
      const parent = input.parent_id ? M.plannerTasks.find((item) => item.id === input.parent_id) : null;
      if (input.parent_id && !parent) throw err("not_found", "Planner parent task not found");
      if (parent && parent.epic_id !== input.epic_id) throw err("invalid", "A subtask must use its parent's epic");
      // Like core: reordering or changing status where the task already is stays allowed.
      if ((input.epic_id ?? null) !== task.epic_id || (input.parent_id ?? null) !== task.parent_id)
        mockEnsurePlanningDestination(input.epic_id, input.parent_id);
      const at = plannerNow();
      // Subtasks only change, and get a new revision, when they follow their parent to another epic.
      if (input.epic_id === task.epic_id) descendants.clear();
      const position = input.before_id
        ? plannerPlaceBefore(
            M.plannerTasks.filter(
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
        const child = M.plannerTasks.find((item) => item.id === id)!;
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
      const task = M.plannerTasks.find((item) => item.id === a.id);
      if (!task) throw err("not_found", "Planner task not found");
      plannerConflict(task, Number(a.expectedRevision));
      mockEnsureEditable(task.id);
      if (task.status === "done") throw err("invalid", "task is already done");
      if (!a.allowIncompleteSubtasks) {
        // Like core: open subtasks at any depth, except under an archived or trashed one.
        const incomplete = openSubtaskCount(M.plannerTasks, task.id);
        if (incomplete)
          throw err("invalid", `task has ${incomplete} incomplete subtasks; confirm before completing it`);
      }
      const at = plannerNow();
      task.status = "done";
      task.completed_at ??= at;
      task.updated_at = at;
      task.revision++;
      if (a.futureSessions === "cancel")
        for (const session of M.plannerWorkSessions)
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
    const task = M.plannerTasks.find((item) => item.id === taskId),
      blocker = M.plannerTasks.find((item) => item.id === blockedBy);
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
      for (const id of M.plannerTasks.find((item) => item.id === next)?.blocked_by ?? [])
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
    const task = M.plannerTasks.find((item) => item.id === taskId);
    if (!task) throw err("not_found", `planner task/${taskId}`);
    if (!task.blocked_by?.includes(blockedBy)) return plannerTaskCopy(task);
    const blocker = M.plannerTasks.find((item) => item.id === blockedBy);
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
      const task = M.plannerTasks.find((item) => item.id === a.id);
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
      const task = M.plannerTasks.find((item) => item.id === a.id);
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
    const task = M.plannerTasks.find((item) => item.id === id);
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
  plannerRestoreTask: async (id, expectedRevision, generation) => {
    checkGeneration(generation);
    const a: Record<string, unknown> = { id, expectedRevision };
    const cmd: string = "planner_restore_task";
    {
      const task = M.plannerTasks.find((item) => item.id === a.id);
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
      const task = M.plannerTasks.find((item) => item.id === a.id);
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
    for (const session of M.plannerWorkSessions) {
      if (session.state !== "planned") continue;
      if (M.plannerTasks.find((task) => task.id === session.task_id)?.trashed_at !== null) continue;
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
    return M.plannerWorkSessions
      .filter(
        (session) =>
          (!a.taskId || session.task_id === a.taskId) && (a.includeCancelled || session.state !== "cancelled"),
      )
      .sort(
        (x, y) => Number(y.all_day) - Number(x.all_day) || byText(x.start_value, y.start_value) || byText(x.id, y.id),
      )
      .map((session) => ({ ...session }));
  },
  plannerCreateWorkSession: async (input, generation) => {
    checkGeneration(generation);
    const a: Record<string, unknown> = { input };
    {
      const input = a.input as CreatePlannerWorkSession,
        task = M.plannerTasks.find((item) => item.id === input.task_id);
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
      M.plannerWorkSessions.push(session);
      plannerChanged([session.id, session.task_id]);
      return { ...session };
    }
  },
  plannerUpdateWorkSession: async (id, input, generation) => {
    checkGeneration(generation);
    const a: Record<string, unknown> = { id, input };
    {
      const session = M.plannerWorkSessions.find((item) => item.id === a.id);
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
      const session = M.plannerWorkSessions.find((item) => item.id === a.id);
      if (!session) throw err("not_found", "Planner work session not found");
      plannerConflict(session, Number(a.expectedRevision));
      session.state = "cancelled";
      session.revision++;
      session.updated_at = plannerNow();
      plannerChanged([session.id, session.task_id]);
      return { ...session };
    }
  },
} satisfies Partial<typeof commands>;
