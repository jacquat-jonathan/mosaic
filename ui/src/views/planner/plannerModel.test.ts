import { describe, expect, test } from "vitest";
import type { PlannerEpic, PlannerTask } from "../../ipc/types";
import {
  boardSlices,
  descendants,
  dropPlan,
  filterLanes,
  openBlockers,
  openSubtaskCount,
  reorderEpics,
  reorderTasks,
  statusMovePlan,
  subtaskProgress,
  swimlanes,
  taskChildren,
  taskLifecycles,
  taskPath,
  tasksWaitingOn,
} from "./plannerModel";

const epic = (id: string, position: number): PlannerEpic => ({
  id,
  title: id,
  description: "",
  color: "blue",
  position,
  revision: 1,
  created_at: "",
  updated_at: "",
  archived_at: null,
  trashed_at: null,
});
const task = (
  id: string,
  epic_id: string | null,
  parent_id: string | null,
  status: PlannerTask["status"] = "new",
): PlannerTask => ({
  id,
  epic_id,
  parent_id,
  title: id,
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

test("epic swimlanes keep nested tasks inside their parent and Unassigned last", () => {
  const tasks = [task("parent", "a", null), task("child", "a", "parent", "done"), task("loose", null, null)];
  const lanes = swimlanes([epic("b", 2), epic("a", 1)], tasks);
  expect(lanes.map((lane) => lane.title)).toEqual(["a", "b", "Unassigned"]);
  expect(lanes[0].tasks.map((item) => item.id)).toEqual(["parent"]);
  expect(lanes[2].tasks.map((item) => item.id)).toEqual(["loose"]);
  expect(descendants(tasks, "parent").map((item) => item.id)).toEqual(["child"]);
  expect(subtaskProgress(tasks, "parent")).toEqual({ done: 1, total: 1 });
});

test("epics can be reordered before another epic or at the end", () => {
  const epics = [epic("c", 30), epic("a", 10), epic("b", 20)];
  expect(reorderEpics(epics, "c", "b").map((item) => [item.id, item.position])).toEqual([
    ["a", 10],
    ["c", 15],
    ["b", 20],
  ]);
  expect(reorderEpics(epics, "a", null).map((item) => item.id)).toEqual(["b", "c", "a"]);
  expect(reorderEpics(epics, "missing", "b").map((item) => item.id)).toEqual(["a", "b", "c"]);
});

test("10k-task board grouping stays within the interactive budget", () => {
  const epics = Array.from({ length: 100 }, (_, index) => epic(`epic-${index}`, index));
  const tasks = Array.from({ length: 10_000 }, (_, index) => ({
    ...task(`task-${index}`, `epic-${index % 100}`, null, index % 5 === 4 ? "done" : "new"),
    position: index,
  }));
  const started = performance.now();
  const lanes = swimlanes(epics, tasks);
  const elapsed = performance.now() - started;
  expect(lanes.reduce((count, lane) => count + lane.tasks.length, 0)).toBe(10_000);
  expect(elapsed).toBeLessThan(1_000);
});

test("tasks inherit archive and trash lifecycle from their parent or epic", () => {
  const archivedEpic = { ...epic("archived-epic", 1), archived_at: "2026-10-13T12:00:00Z" },
    trashedEpic = { ...epic("trashed-epic", 2), trashed_at: "2026-10-13T12:00:00Z" };
  const archivedParent = { ...task("archived-parent", null, null), archived_at: "2026-10-13T12:00:00Z" };
  const tasks = [
    archivedParent,
    task("child", null, archivedParent.id),
    task("epic-child", archivedEpic.id, null),
    task("trash-child", trashedEpic.id, null),
    task("active", null, null),
  ];
  const lifecycle = taskLifecycles(tasks, [archivedEpic, trashedEpic]);
  expect(Object.fromEntries(lifecycle)).toMatchObject({
    "archived-parent": "archived",
    child: "archived",
    "epic-child": "archived",
    "trash-child": "trash",
    active: "active",
  });
});

test("task sibling reordering uses a gap or normalizes dense positions without changing hierarchy or status", () => {
  const siblings = ["a", "b", "c"].map((id, i) => ({
    ...task(id, "epic", "parent", i === 0 ? "done" : "new"),
    position: i + 1,
  }));
  const reordered = reorderTasks(siblings, "c", "b");
  expect(reordered.map((item) => item.id)).toEqual(["a", "c", "b"]);
  expect(reordered.map((item) => item.position)).toEqual([1024, 2048, 3072]);
  expect(reordered.every((item) => item.parent_id === "parent" && item.epic_id === "epic")).toBe(true);
  expect(reordered[0].status).toBe("done");
  const spaced = siblings.map((item, i) => ({ ...item, position: (i + 1) * 1024 }));
  expect(reorderTasks(spaced, "c", "b").map((item) => item.position)).toEqual([1024, 1536, 2048]);
  expect(reorderTasks(spaced, "a", null).map((item) => item.id)).toEqual(["b", "c", "a"]);
});

test("counts open subtasks at any depth and skips those under an archived or trashed subtask", () => {
  const tasks = [
    task("a", null, null),
    task("b", null, "a", "done"),
    task("c", null, "b"),
    { ...task("d", null, "a", "done"), archived_at: "2026-01-01" },
    task("e", null, "d"),
    { ...task("f", null, "a"), trashed_at: "2026-01-01", archived_at: "2026-01-01" },
  ];
  expect(openSubtaskCount(tasks, "a")).toBe(1);
  expect(openSubtaskCount(tasks, "c")).toBe(0);
});

describe("dependencies", () => {
  test("a blocker that is done, archived, deleted or not listed no longer holds a task up", () => {
    const open = task("open", null, null, "in-progress"),
      finished = task("finished", null, null, "done"),
      archived = { ...task("archived", null, null), archived_at: "2026-12-01" },
      waiting = { ...task("waiting", null, null, "blocked"), blocked_by: ["archived", "finished", "gone", "open"] };
    const tasks = [open, finished, archived, waiting];
    expect(openBlockers(waiting, tasks).map((item) => item.id)).toEqual(["open"]);
    // The Board asks for every card: it passes the tasks by id, made once.
    const byId = new Map(tasks.map((item) => [item.id, item]));
    expect(openBlockers(waiting, byId).map((item) => item.id)).toEqual(["open"]);
    expect(openBlockers(open, byId)).toEqual([]);
    expect(tasksWaitingOn("open", tasks).map((item) => item.id)).toEqual(["waiting"]);
    const child = task("child", null, "open");
    expect(taskPath(child, tasks)).toBe("open › child");
    expect(taskPath(open, tasks)).toBe("open");
  });
});

describe("filterLanes", () => {
  const tasks = [
    { ...task("parent", "a", null), title: "Plan launch", description: "" },
    { ...task("child", "a", "parent", "blocked"), title: "Book venue", description: "" },
    { ...task("grandchild", "a", "child", "done"), title: "Pay deposit", description: "Invoice #42" },
    { ...task("other", "a", null, "in-progress"), title: "Write notes", description: "" },
    { ...task("loose", null, null), title: "Loose end", description: "" },
  ];
  const lanes = swimlanes([epic("a", 1), epic("b", 2)], tasks),
    hierarchy = taskChildren(tasks),
    ids = (filtered: ReturnType<typeof filterLanes>) =>
      filtered.map((lane) => [lane.id, lane.tasks.map((item) => item.id)]);
  const none = { search: "", status: "" as const, epic: "" };

  test("without filters every lane and card stays", () => {
    expect(ids(filterLanes(lanes, hierarchy, none))).toEqual([
      ["a", ["parent", "other"]],
      ["b", []],
      [null, ["loose"]],
    ]);
  });

  test("the epic filter keeps one lane, or only Unassigned", () => {
    expect(ids(filterLanes(lanes, hierarchy, { ...none, epic: "b" }))).toEqual([["b", []]]);
    expect(ids(filterLanes(lanes, hierarchy, { ...none, epic: "__unassigned" }))).toEqual([[null, ["loose"]]]);
  });

  test("a parent stays when any descendant matches the status or the search", () => {
    expect(ids(filterLanes(lanes, hierarchy, { ...none, status: "done" }))).toEqual([
      ["a", ["parent"]],
      ["b", []],
      [null, []],
    ]);
    // The search reads titles and descriptions, ignoring case and surrounding spaces.
    expect(ids(filterLanes(lanes, hierarchy, { ...none, search: "  INVOICE " }))).toEqual([
      ["a", ["parent"]],
      ["b", []],
      [null, []],
    ]);
    expect(ids(filterLanes(lanes, hierarchy, { ...none, search: "notes", status: "in-progress" }))).toEqual([
      ["a", ["other"]],
      ["b", []],
      [null, []],
    ]);
  });

  test("status and search must both match within the same family", () => {
    // The family matches "venue" (child) and "done" (grandchild), in different tasks: it stays.
    expect(ids(filterLanes(lanes, hierarchy, { epic: "a", search: "venue", status: "done" }))).toEqual([
      ["a", ["parent"]],
    ]);
    expect(ids(filterLanes(lanes, hierarchy, { epic: "a", search: "notes", status: "done" }))).toEqual([["a", []]]);
  });
});

describe("dropPlan", () => {
  const at = (id: string, position: number, status: PlannerTask["status"] = "new", epicId: string | null = "e") => ({
    ...task(id, epicId, null, status),
    position,
  });
  const ids = (tasks: PlannerTask[]) => tasks.map((item) => [item.id, item.position]);

  test("a gap before the target gives the dropped task the middle position and moves no sibling", () => {
    const tasks = [at("a", 1024), at("b", 2048), at("c", 3072), at("x", 500, "blocked"), at("other", 1536, "new", "f")];
    const plan = dropPlan(tasks, tasks[1], tasks[3]);
    expect(plan.position).toBe(1536);
    expect(plan.shifted).toEqual([]);
  });

  test("with no gap left, the column is renumbered and the moved siblings are returned", () => {
    const tasks = [at("a", 1), at("b", 2), at("c", 3), at("x", 9, "blocked")];
    const plan = dropPlan(tasks, tasks[1], tasks[3]);
    expect(plan.position).toBe(2048);
    expect(ids(plan.shifted)).toEqual([
      ["a", 1024],
      ["b", 3072],
      ["c", 4096],
    ]);
    // Only positions change: the siblings keep their epic, parent and status.
    expect(plan.shifted.every((item) => item.epic_id === "e" && item.parent_id === null && item.status === "new")).toBe(
      true,
    );
  });

  test("dropped before the first card, the task goes one step before it", () => {
    const tasks = [at("a", 1024), at("b", 2048), at("x", 0, "in-qa")];
    expect(dropPlan(tasks, tasks[0], tasks[2])).toEqual({ position: 0, shifted: [] });
  });

  test("dropped before the last card, from earlier in the same column, the task goes between the last two", () => {
    const tasks = [at("x", 1024), at("a", 2048), at("b", 3072)];
    expect(dropPlan(tasks, tasks[2], tasks[0])).toEqual({ position: 2560, shifted: [] });
  });
});

describe("statusMovePlan", () => {
  const at = (id: string, position: number, extra: Partial<PlannerTask> = {}) => ({
    ...task(id, "e", "p"),
    position,
    ...extra,
  });

  test("a requested position wins", () => {
    expect(statusMovePlan([at("a", 5000)], at("x", 1), "e", "new", 7)).toBe(7);
    expect(statusMovePlan([at("a", 5000)], at("x", 1), "e", "new", 0)).toBe(0);
  });

  test("otherwise the task goes after the last of its siblings in the target status", () => {
    const moved = at("x", 9000, { status: "blocked" });
    const tasks = [
      at("a", 1024),
      at("b", 3072),
      moved,
      at("other-epic", 8000, { epic_id: "f" }),
      at("other-parent", 8000, { parent_id: "q" }),
      at("other-status", 8000, { status: "done" }),
    ];
    expect(statusMovePlan(tasks, moved, "e", "new")).toBe(4096);
    // The task itself is not its own sibling.
    expect(statusMovePlan(tasks, moved, "e", "blocked")).toBe(1024);
  });

  test("an empty column, or one with only negative positions, starts at 1024", () => {
    expect(statusMovePlan([], at("x", 1), null, "new")).toBe(1024);
    expect(statusMovePlan([at("a", -2048)], at("x", 1), "e", "new")).toBe(1024);
  });
});

describe("boardSlices", () => {
  const stamp = "2026-10-13T12:00:00Z";
  const epics = [
    epic("live", 1),
    { ...epic("shelved", 2), archived_at: stamp },
    { ...epic("binned", 3), archived_at: stamp, trashed_at: stamp },
  ];
  const tasks = [
    task("open", "live", null),
    { ...task("done-and-archived", "live", null, "done"), archived_at: stamp },
    task("in-shelved", "shelved", null),
    { ...task("deleted", null, null), trashed_at: stamp },
    task("in-binned", "binned", null),
  ];
  const slice = (lifecycle: "active" | "archived" | "trash") => {
    const { epics: shown, tasks: listed } = boardSlices(epics, tasks, lifecycle);
    return { epics: shown.map((item) => item.id), tasks: listed.map((item) => item.id) };
  };

  test("the active board shows active tasks and active epics", () => {
    expect(slice("active")).toEqual({ epics: ["live"], tasks: ["open"] });
  });

  test("the archive also shows an active epic that holds an archived task", () => {
    expect(slice("archived")).toEqual({ epics: ["live", "shelved"], tasks: ["done-and-archived", "in-shelved"] });
  });

  test("the trash shows trashed epics and the tasks in them or trashed themselves", () => {
    expect(slice("trash")).toEqual({ epics: ["binned"], tasks: ["deleted", "in-binned"] });
  });
});
