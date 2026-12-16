import { describe, expect, it } from "vitest";
import type { PlannerEpic, PlannerTask, PlannerTaskSpan } from "../../ipc/types";
import {
  addDay,
  daysBetween,
  lateBlockers,
  labelWidth,
  lateText,
  taskRange,
  timelineBounds,
  timelineSections,
  timelineTicks,
} from "./timelineModel";

const task = (id: string, patch: Partial<PlannerTask> = {}): PlannerTask => ({
  id,
  epic_id: null,
  parent_id: null,
  title: id,
  description: "",
  status: "new",
  due_date: null,
  estimate_minutes: null,
  position: 1024,
  revision: 1,
  created_at: "2026-12-01T12:00:00Z",
  updated_at: "2026-12-01T12:00:00Z",
  completed_at: null,
  archived_at: null,
  trashed_at: null,
  remind_at: null,
  blocked_by: [],
  ...patch,
});
const epic = (id: string, title: string, position: number): PlannerEpic => ({
  id,
  title,
  description: "",
  color: "#5b8def",
  position,
  revision: 1,
  created_at: "2026-12-01T12:00:00Z",
  updated_at: "2026-12-01T12:00:00Z",
  archived_at: null,
  trashed_at: null,
});
const span = (task_id: string, first_day: string, last_day: string): PlannerTaskSpan => ({
  task_id,
  first_day,
  last_day,
  sessions: 1,
});
const TODAY = "2026-12-15";

describe("taskRange", () => {
  it("starts on the first planned session, else the created day, and ends on the due date", () => {
    expect(taskRange(task("a", { due_date: "2026-12-20" }), span("a", "2026-12-10", "2026-12-12"))).toEqual({
      start: "2026-12-10",
      end: "2026-12-20",
      startFrom: "session",
      endFrom: "due",
      startsAfterDue: false,
    });
    expect(taskRange(task("a", { due_date: "2026-12-20" }), undefined)).toMatchObject({
      start: "2026-12-01",
      startFrom: "created",
      end: "2026-12-20",
    });
  });

  it("ends on the last planned session without a due date, and has no dates with neither", () => {
    expect(taskRange(task("a"), span("a", "2026-12-10", "2026-12-12"))).toMatchObject({
      start: "2026-12-10",
      end: "2026-12-12",
      endFrom: "session",
    });
    expect(taskRange(task("a"), undefined)).toBeNull();
  });

  it("draws a task whose work starts after its due date (or created after it) on its due date", () => {
    expect(taskRange(task("a", { due_date: "2026-12-05" }), span("a", "2026-12-08", "2026-12-09"))).toMatchObject({
      start: "2026-12-05",
      end: "2026-12-05",
      startsAfterDue: true,
    });
    expect(taskRange(task("a", { due_date: "2026-11-20" }), undefined)).toMatchObject({
      start: "2026-11-20",
      end: "2026-11-20",
      startsAfterDue: false,
    });
  });
});

describe("lateBlockers", () => {
  it("flags a blocker due after the task, or already overdue, and ignores done ones", () => {
    const later = task("later", { due_date: "2026-12-30" });
    const overdue = task("overdue", { due_date: "2026-12-10" });
    const fine = task("fine", { due_date: "2026-12-16" });
    const done = task("done", { due_date: "2026-12-01", status: "done" });
    const waiting = task("waiting", { due_date: "2026-12-20", blocked_by: ["later", "overdue", "fine", "done"] });
    const all = [later, overdue, fine, done, waiting];
    expect(lateBlockers(waiting, all, TODAY).map((item) => [item.task.id, item.reason])).toEqual([
      ["later", "due-after"],
      ["overdue", "overdue"],
    ]);
    expect(lateText(lateBlockers(waiting, all, TODAY))).toBe(
      "Late: waits on “later”, due 2026-12-30; “overdue”, which is overdue",
    );
    // A task with no due date of its own is late only through an overdue blocker.
    expect(lateBlockers(task("w", { blocked_by: ["later", "overdue"] }), all, TODAY).map((i) => i.task.id)).toEqual([
      "overdue",
    ]);
    // A done task is never late.
    expect(lateBlockers({ ...waiting, status: "done" }, all, TODAY)).toEqual([]);
  });
});

describe("timelineSections", () => {
  const epics = [epic("e2", "Second", 2048), epic("e1", "First", 1024)];
  const tasks = [
    task("root", { epic_id: "e1", due_date: "2026-12-20", position: 1 }),
    task("child", { epic_id: "e1", parent_id: "root", due_date: "2026-12-18" }),
    task("other", { epic_id: "e2", due_date: "2026-12-22", status: "in-progress" }),
    task("loose", { due_date: "2026-12-24" }),
    task("nodate", { epic_id: "e2" }),
  ];

  it("groups by epic in Board order with sub-tasks after their parent, and lists tasks with no dates apart", () => {
    const { sections, undated } = timelineSections(epics, tasks, [], "epic", TODAY, () => true);
    expect(sections.map((s) => [s.title, s.rows.map((r) => `${r.task.id}:${r.depth}`)])).toEqual([
      ["First", ["root:0", "child:1"]],
      ["Second", ["other:0"]],
      ["Unassigned", ["loose:0"]],
    ]);
    expect(undated.map((t) => t.id)).toEqual(["nodate"]);
  });

  it("groups by status and applies the Board's filters (with the lane's epic)", () => {
    const { sections } = timelineSections(epics, tasks, [], "status", TODAY, () => true);
    expect(sections.map((s) => [s.title, s.rows.map((r) => r.task.id)])).toEqual([
      ["New", ["root", "child", "loose"]],
      ["In progress", ["other"]],
    ]);
    const filtered = timelineSections(epics, tasks, [], "epic", TODAY, (_task, epicId) => epicId === "e2");
    expect(filtered.sections.map((s) => s.title)).toEqual(["Second"]);
    expect(filtered.undated.map((t) => t.id)).toEqual(["nodate"]);
  });
});

describe("axis", () => {
  it("covers every bar and today with room around, aligned to the zoom", () => {
    const { sections } = timelineSections(
      [],
      [task("a", { due_date: "2027-01-10" })],
      [span("a", "2026-12-20", "2026-12-21")],
      "epic",
      TODAY,
      () => true,
    );
    const rows = sections.flatMap((s) => s.rows);
    expect(timelineBounds(rows, TODAY, "day")).toEqual({ from: "2026-12-12", to: "2027-01-13" });
    // 2026-12-08 is a Tuesday: the week axis starts on Monday the 7th.
    expect(timelineBounds(rows, TODAY, "week")).toEqual({ from: "2026-12-07", to: "2027-01-17" });
    expect(timelineBounds(rows, TODAY, "month").from).toBe("2026-11-01");
  });

  it("stretches to fill the width on screen", () => {
    expect(timelineBounds([], TODAY, "week", 60)).toEqual({ from: "2026-12-07", to: "2027-02-04" });
    expect(timelineBounds([], TODAY, "week", 3)).toEqual({ from: "2026-12-07", to: "2026-12-22" });
    expect(labelWidth("Design")).toBeGreaterThan(36);
  });

  it("labels days, Mondays or months", () => {
    expect(timelineTicks("2026-12-30", "2027-01-02", "day").map((t) => t.label)).toEqual(["30", "31", "Jan 1", "2"]);
    expect(timelineTicks("2026-12-07", "2026-12-21", "week").map((t) => [t.offset, t.label])).toEqual([
      [0, "Dec 7"],
      [7, "Dec 14"],
      [14, "Dec 21"],
    ]);
    expect(timelineTicks("2026-11-01", "2027-02-01", "month").map((t) => t.label)).toEqual([
      "Nov 2026",
      "Dec",
      "Jan 2027",
      "Feb",
    ]);
  });

  it("counts days across a daylight-saving change", () => {
    expect(daysBetween("2026-03-28", "2026-04-02")).toBe(5);
    expect(addDay("2026-10-24", 3)).toBe("2026-10-27");
  });
});
