import type { PlannerTaskStatus } from "../../ipc/types";
import type { Swimlane } from "./plannerModel";

/** The highest limit core takes (`MAX_COLUMN_LIMIT` in crates/mosaic-core/src/planner/board.rs). */
export const MAX_COLUMN_LIMIT = 999;

export type ColumnLimits = Partial<Record<PlannerTaskStatus, number>>;
export type LimitState = "under" | "full" | "over";

/**
 * Each status's cards on the active Board: every card in every lane, whatever the search, filters or
 * saved view show, because a limit is about the work, not what is in sight. Cards are top-level
 * tasks (a subtask is drawn inside its task's card), as `swimlanes` lays them out. Counted from the
 * data, never from what is drawn.
 */
export function boardColumnCounts(lanes: readonly Swimlane[]): Record<PlannerTaskStatus, number> {
  const counts: Record<PlannerTaskStatus, number> = { new: 0, blocked: 0, "in-progress": 0, "in-qa": 0, done: 0 };
  for (const lane of lanes) for (const task of lane.tasks) counts[task.status]++;
  return counts;
}

export function limitState(count: number, limit: number): LimitState {
  return count > limit ? "over" : count === limit ? "full" : "under";
}

/** "In progress, 6 tasks, limit 5, over limit": a limited column's name, as it is read out. */
export function limitedColumnName(title: string, count: number, limit: number): string {
  const state = limitState(count, limit);
  return `${title}, ${count} task${count === 1 ? "" : "s"}, limit ${limit}${
    state === "over" ? ", over limit" : state === "full" ? ", full" : ""
  }`;
}

/**
 * What a keyboard move into `status` adds to its announcement: that the column is now over its
 * limit, or nothing. `count` is the column's cards before the move.
 */
export function overLimitNote(title: string, count: number, limit: number | undefined): string {
  return limit !== undefined && count + 1 > limit ? `${title} is now over its limit of ${limit}.` : "";
}

/** The limit typed in the dialog: a whole number from 1 to the maximum, or why it isn't one. */
export function parseColumnLimit(text: string): { limit: number } | { error: string } {
  const value = text.trim();
  if (!/^\d+$/.test(value) || Number(value) < 1 || Number(value) > MAX_COLUMN_LIMIT)
    return { error: `Enter a whole number from 1 to ${MAX_COLUMN_LIMIT}.` };
  return { limit: Number(value) };
}
