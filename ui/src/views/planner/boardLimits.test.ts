import { describe, expect, it } from "vitest";
import type { PlannerTask } from "../../ipc/types";
import {
  boardColumnCounts,
  limitedColumnName,
  limitState,
  MAX_COLUMN_LIMIT,
  overLimitNote,
  parseColumnLimit,
} from "./boardLimits";
import { swimlanes } from "./plannerModel";

const task = (id: string, status: PlannerTask["status"], epic_id: string | null, parent_id: string | null = null) =>
  ({ id, status, epic_id, parent_id, position: 1 }) as PlannerTask;

describe("a Board column's limit", () => {
  it("counts cards in every lane, and a subtask as part of its card", () => {
    const lanes = swimlanes(
      [],
      [task("a", "in-progress", null), task("b", "in-progress", null), task("c", "in-progress", null, "a")],
    );
    expect(boardColumnCounts(lanes)).toEqual({ new: 0, blocked: 0, "in-progress": 2, "in-qa": 0, done: 0 });
  });

  it("is under, full or over, and says so in the column's name", () => {
    expect([limitState(4, 5), limitState(5, 5), limitState(6, 5)]).toEqual(["under", "full", "over"]);
    expect(limitedColumnName("In progress", 6, 5)).toBe("In progress, 6 tasks, limit 5, over limit");
    expect(limitedColumnName("In QA", 1, 1)).toBe("In QA, 1 task, limit 1, full");
    expect(limitedColumnName("New", 0, 2)).toBe("New, 0 tasks, limit 2");
  });

  it("adds to a move's announcement only when the column ends up over its limit", () => {
    expect(overLimitNote("In progress", 5, 5)).toBe("In progress is now over its limit of 5.");
    expect(overLimitNote("In progress", 4, 5)).toBe("");
    expect(overLimitNote("In progress", 9, undefined)).toBe("");
  });

  it("takes whole numbers from 1 to the maximum", () => {
    expect(parseColumnLimit(" 7 ")).toEqual({ limit: 7 });
    expect(parseColumnLimit(String(MAX_COLUMN_LIMIT))).toEqual({ limit: MAX_COLUMN_LIMIT });
    for (const wrong of ["", "0", "-1", "2.5", "1e2", "abc", String(MAX_COLUMN_LIMIT + 1)])
      expect(parseColumnLimit(wrong)).toEqual({ error: `Enter a whole number from 1 to ${MAX_COLUMN_LIMIT}.` });
  });
});
