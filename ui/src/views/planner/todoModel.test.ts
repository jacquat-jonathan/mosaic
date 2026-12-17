import { describe, expect, test } from "vitest";
import type { PlannerEpic, PlannerTask, PlannerTodo, PlannerTodoSection } from "../../ipc/types";
import type { PlannerLifecycle } from "./plannerModel";
import {
  describeTodo,
  dueLabel,
  endOfSectionBefore,
  openInSection,
  pickerEpicOptions,
  pickerGroups,
  pickerMatches,
  sectionDropBefore,
  statusTitle,
  stepBefore,
  tasksInEpicFilter,
  todoDropBefore,
  UNASSIGNED_EPIC,
} from "./todoModel";

const todo = (
  id: string,
  { section = null, done = false, task = null }: { section?: string | null; done?: boolean; task?: string | null } = {},
): PlannerTodo => ({
  id,
  title: id,
  task_id: task,
  position: 0,
  revision: 1,
  created_at: "",
  updated_at: "",
  completed_at: done ? "2026-12-01T00:00:00Z" : null,
  remind_at: null,
  section_id: section,
});
const section = (id: string): PlannerTodoSection => ({
  id,
  title: id,
  position: 0,
  revision: 1,
  created_at: "",
  updated_at: "",
});
const task = (id: string, epic_id: string | null, status: PlannerTask["status"] = "new"): PlannerTask => ({
  id,
  epic_id,
  parent_id: null,
  title: `Task ${id}`,
  description: "",
  status,
  due_date: null,
  estimate_minutes: null,
  position: 1,
  revision: 1,
  created_at: "",
  updated_at: "",
  completed_at: null,
  archived_at: null,
  trashed_at: null,
  remind_at: null,
  blocked_by: [],
  recurrence_rule: null,
  repeated_as: null,
});
const epic = (id: string, position = 1): PlannerEpic => ({
  id,
  title: `Epic ${id}`,
  description: "",
  color: "blue",
  position,
  revision: 1,
  created_at: "",
  updated_at: "",
  archived_at: null,
  trashed_at: null,
});
const ids = (items: { id: string }[]) => items.map((item) => item.id);

describe("statusTitle", () => {
  test("names a known status and falls back to the raw one", () => {
    expect(statusTitle(task("a", null, "in-progress"))).toBe("In progress");
    expect(statusTitle(task("a", null, "done"))).toBe("Done");
    expect(statusTitle({ ...task("a", null), status: "odd" as PlannerTask["status"] })).toBe("odd");
  });
});

describe("describeTodo", () => {
  const tasks = new Map([
    ["t", task("t", "e", "blocked")],
    ["u", task("u", "missing-epic")],
  ]);
  const epics = new Map([["e", epic("e")]]);
  const none = new Map<string, PlannerLifecycle>();

  test("shows a free to-do's own text", () => {
    expect(describeTodo(todo("Buy milk"), tasks, epics, none)).toEqual({
      title: "Buy milk",
      task: null,
      epic: null,
      state: null,
      missing: false,
    });
  });

  test("shows a task's live title, epic and status, and a missing task as such", () => {
    const shown = describeTodo(todo("x", { task: "t" }), tasks, epics, none);
    expect(shown).toMatchObject({ title: "Task t", epic: epics.get("e"), state: "Blocked", missing: false });
    expect(shown.task).toBe(tasks.get("t"));
    expect(describeTodo(todo("x", { task: "u" }), tasks, epics, none).epic).toBeNull();
    expect(describeTodo(todo("x", { task: "gone" }), tasks, epics, none)).toEqual({
      title: "Task no longer available",
      task: null,
      epic: null,
      state: null,
      missing: true,
    });
  });

  test("reads Archived or Deleted from the task's lifecycle", () => {
    const archived = new Map<string, PlannerLifecycle>([["t", "archived"]]);
    const trashed = new Map<string, PlannerLifecycle>([["t", "trash"]]);
    expect(describeTodo(todo("x", { task: "t" }), tasks, epics, archived).state).toBe("Archived");
    expect(describeTodo(todo("x", { task: "t" }), tasks, epics, trashed).state).toBe("Deleted");
  });
});

describe("dueLabel", () => {
  const now = new Date(2026, 11, 10, 23, 30);
  const day = (date: string) => new Date(`${date}T12:00:00`).toLocaleDateString([], { day: "numeric", month: "short" });

  test("says overdue, today, tomorrow or the day", () => {
    expect(dueLabel("2026-12-09", now)).toEqual({ text: `Overdue · ${day("2026-12-09")}`, tone: "late" });
    expect(dueLabel("2026-12-10", now)).toEqual({ text: "Due today", tone: "soon" });
    expect(dueLabel("2026-12-11", now)).toEqual({ text: "Due tomorrow", tone: "soon" });
    expect(dueLabel("2026-12-12", now)).toEqual({ text: `Due ${day("2026-12-12")}`, tone: undefined });
  });

  test("finds tomorrow across a month and a year", () => {
    expect(dueLabel("2027-01-01", new Date(2026, 11, 31, 9))).toEqual({ text: "Due tomorrow", tone: "soon" });
    expect(dueLabel("2026-12-01", new Date(2026, 10, 30, 9))).toEqual({ text: "Due tomorrow", tone: "soon" });
  });
});

describe("endOfSectionBefore", () => {
  test("puts a to-do right after the last open one in its section, past ticked ones after it", () => {
    const todos = [todo("a", { done: true }), todo("b"), todo("c"), todo("d", { done: true }), todo("e")];
    const open = todos.filter((item) => !item.completed_at);
    // After "e", the last open one: the end of the list.
    expect(endOfSectionBefore(todos, open, "b", null)).toBeNull();
    // Moving "e" itself: after "c", so before the ticked "d".
    expect(endOfSectionBefore(todos, open, "e", null)).toBe("d");
  });

  test("ends another section with or without open items, ignoring the moving one", () => {
    const todos = [todo("a"), todo("x", { section: "s" }), todo("b"), todo("y", { section: "s", done: true })];
    const open = todos.filter((item) => !item.completed_at);
    expect(endOfSectionBefore(todos, open, "a", "s")).toBe("b");
    // An empty section, or one whose only open item is the moving one: the end.
    expect(endOfSectionBefore(todos, open, "a", "empty")).toBeNull();
    expect(endOfSectionBefore(todos, open, "x", "s")).toBeNull();
    expect(endOfSectionBefore([], [], "a", null)).toBeNull();
  });
});

describe("stepBefore", () => {
  const items = [{ id: "a" }, { id: "b" }, { id: "c" }];

  test("moves up before the one above, or down before the one after the next", () => {
    expect(stepBefore(items, "b", -1)).toBe("a");
    expect(stepBefore(items, "c", -1)).toBe("b");
    expect(stepBefore(items, "a", 1)).toBe("c");
    // Down to the last place: the end.
    expect(stepBefore(items, "b", 1)).toBeNull();
  });

  test("doesn't move past either end, an unknown item or in an empty list", () => {
    expect(stepBefore(items, "a", -1)).toBeUndefined();
    expect(stepBefore(items, "c", 1)).toBeUndefined();
    expect(stepBefore(items, "z", 1)).toBeUndefined();
    expect(stepBefore([], "a", -1)).toBeUndefined();
    expect(stepBefore([{ id: "a" }], "a", 1)).toBeUndefined();
  });
});

describe("openInSection", () => {
  test("keeps the open to-dos of one section, or of no section, in order", () => {
    const open = [todo("a"), todo("x", { section: "s" }), todo("b"), todo("y", { section: "s" })];
    expect(ids(openInSection(open, null))).toEqual(["a", "b"]);
    expect(ids(openInSection(open, "s"))).toEqual(["x", "y"]);
    expect(openInSection(open, "empty")).toEqual([]);
  });
});

describe("todoDropBefore", () => {
  const open = [todo("a"), todo("b"), todo("c"), todo("x", { section: "s" }), todo("y", { section: "s" })];
  const at = (id: string) => open.find((item) => item.id === id)!;

  test("drops before a row, or after it on its lower half", () => {
    expect(todoDropBefore(open, at("c"), at("a"), null)).toBe("a");
    expect(todoDropBefore(open, at("c"), at("a"), { id: "a", after: false })).toBe("a");
    expect(todoDropBefore(open, at("a"), at("b"), { id: "b", after: true })).toBe("c");
    // After the last row in its section: the end of that section.
    expect(todoDropBefore(open, at("a"), at("c"), { id: "c", after: true })).toBeNull();
    // A mark for another row counts as before.
    expect(todoDropBefore(open, at("c"), at("a"), { id: "b", after: true })).toBe("a");
  });

  test("ignores a drop onto itself or onto the place it already holds", () => {
    expect(todoDropBefore(open, at("b"), at("b"), { id: "b", after: true })).toBeUndefined();
    expect(todoDropBefore(open, at("b"), at("a"), { id: "a", after: true })).toBeUndefined();
    // Before the next row is sent as is.
    expect(todoDropBefore(open, at("b"), at("c"), null)).toBe("c");
  });

  test("moves into another section before or after a row there", () => {
    expect(todoDropBefore(open, at("a"), at("x"), null)).toBe("x");
    expect(todoDropBefore(open, at("a"), at("x"), { id: "x", after: true })).toBe("y");
    expect(todoDropBefore(open, at("a"), at("y"), { id: "y", after: true })).toBeNull();
    expect(todoDropBefore(open, at("x"), at("c"), { id: "c", after: true })).toBeNull();
  });
});

describe("sectionDropBefore", () => {
  const sections = [section("one"), section("two"), section("three")];
  const at = (id: string) => sections.find((item) => item.id === id)!;

  test("drops before a section, or after it on its lower half", () => {
    expect(sectionDropBefore(sections, at("three"), "one", null)).toBe("one");
    expect(sectionDropBefore(sections, at("one"), "two", { id: "two", after: true })).toBe("three");
    expect(sectionDropBefore(sections, at("one"), "three", { id: "three", after: true })).toBeNull();
    expect(sectionDropBefore(sections, at("three"), "one", { id: "two", after: true })).toBe("one");
  });

  test("ignores a drop onto itself or onto the place it already holds", () => {
    expect(sectionDropBefore(sections, at("two"), "two", { id: "two", after: true })).toBeUndefined();
    expect(sectionDropBefore(sections, at("two"), "one", { id: "one", after: true })).toBeUndefined();
    expect(sectionDropBefore(sections, at("one"), "two", null)).toBe("two");
  });
});

describe("Board task picker", () => {
  const epics = new Map([
    ["late", epic("late", 20)],
    ["early", epic("early", 10)],
    ["twin-b", { ...epic("twin-b", 15), title: "Bravo" }],
    ["twin-a", { ...epic("twin-a", 15), title: "Alpha" }],
  ]);
  const tasks = [
    task("1", "late", "new"),
    task("2", null, "blocked"),
    task("3", "early", "in-progress"),
    task("4", "late", "blocked"),
    task("5", "twin-b"),
    task("6", "twin-a"),
    task("7", "gone"),
  ];

  test("lists epic groups by position, then title, with an unknown epic and Unassigned last", () => {
    expect(pickerEpicOptions(tasks, epics)).toEqual([
      { id: "early", title: "Epic early", color: "blue", count: 1, position: 10 },
      { id: "twin-a", title: "Alpha", color: "blue", count: 1, position: 15 },
      { id: "twin-b", title: "Bravo", color: "blue", count: 1, position: 15 },
      { id: "late", title: "Epic late", color: "blue", count: 2, position: 20 },
      { id: "gone", title: "Unassigned", color: null, count: 1, position: Number.MAX_SAFE_INTEGER - 1 },
      { id: UNASSIGNED_EPIC, title: "Unassigned", color: null, count: 1, position: Number.MAX_SAFE_INTEGER },
    ]);
    expect(UNASSIGNED_EPIC).toBe("__unassigned__");
    expect(pickerEpicOptions([], epics)).toEqual([]);
  });

  test("filters by epic group, keeping the same array for all", () => {
    expect(tasksInEpicFilter(tasks, "all")).toBe(tasks);
    expect(ids(tasksInEpicFilter(tasks, "late"))).toEqual(["1", "4"]);
    expect(ids(tasksInEpicFilter(tasks, UNASSIGNED_EPIC))).toEqual(["2"]);
    expect(tasksInEpicFilter(tasks, "none-such")).toEqual([]);
  });

  test("matches the status, then the task, epic or status title", () => {
    expect(ids(pickerMatches(tasks, "all", "", epics))).toEqual(ids(tasks));
    expect(ids(pickerMatches(tasks, "blocked", "", epics))).toEqual(["2", "4"]);
    expect(ids(pickerMatches(tasks, "all", "task 3", epics))).toEqual(["3"]);
    expect(ids(pickerMatches(tasks, "all", "epic late", epics))).toEqual(["1", "4"]);
    expect(ids(pickerMatches(tasks, "all", "unassigned", epics))).toEqual(["2", "7"]);
    expect(ids(pickerMatches(tasks, "all", "in progress", epics))).toEqual(["3"]);
    expect(ids(pickerMatches(tasks, "new", "epic late", epics))).toEqual(["1"]);
    expect(pickerMatches(tasks, "done", "", epics)).toEqual([]);
  });

  test("groups the shown tasks under the options that hold them, in the options' order", () => {
    const options = pickerEpicOptions(tasks, epics);
    const groups = pickerGroups(pickerMatches(tasks, "blocked", "", epics), options);
    expect(groups.map((group) => [group.id, ids(group.items), group.count])).toEqual([
      ["late", ["4"], 2],
      [UNASSIGNED_EPIC, ["2"], 1],
    ]);
    expect(pickerGroups([], options)).toEqual([]);
  });
});
