import { afterEach, beforeEach, expect, test, vi } from "vitest";

const planner = vi.hoisted(() => ({
  tasks: vi.fn(),
  epics: vi.fn(),
  vault: { current: 1 },
}));

vi.mock("../../ipc/api", () => ({
  api: { plannerTasks: planner.tasks, plannerEpics: planner.epics },
  onPlannerChanged: vi.fn(() => Promise.resolve(() => {})),
}));
vi.mock("../../state/vaultSession", () => ({
  vaultOperation: () => {
    const at = planner.vault.current;
    return () => planner.vault.current === at;
  },
}));

import { liveTitles, taskView, useBoardTasks, watchBoardTasks, withLiveTitles } from "./taskCards";

const task = (id: string, title: string, extra: object = {}) => ({
  id,
  title,
  epic_id: null,
  parent_id: null,
  status: "new",
  archived_at: null,
  trashed_at: null,
  ...extra,
});

let stops: (() => void)[] = [];
beforeEach(() => {
  planner.vault.current = 1;
  planner.epics.mockResolvedValue([]);
});
afterEach(() => {
  for (const stop of stops) stop();
  stops = [];
  vi.clearAllMocks();
});

test("task cards show the Board's tasks, archived and deleted ones too", async () => {
  planner.tasks.mockResolvedValue([
    task("t1", "Ship it", { status: "in-progress" }),
    task("t2", "Old", { archived_at: "2026-01-01T00:00:00Z" }),
    task("t3", "Gone", { trashed_at: "2026-01-01T00:00:00Z" }),
    task("s1", "Sub", { parent_id: "t1", status: "done" }),
  ]);
  stops.push(watchBoardTasks("/vault"));
  expect(taskView(useBoardTasks.getState(), "t1").kind).toBe("loading");
  await vi.waitFor(() => expect(useBoardTasks.getState().status).toBe("ready"));
  expect(planner.tasks).toHaveBeenCalledWith(true, true);
  const state = useBoardTasks.getState();
  const t1 = taskView(state, "t1");
  expect(t1).toMatchObject({ kind: "task", lifecycle: "active", subtasks: { done: 1, total: 1 } });
  expect(taskView(state, "t2")).toMatchObject({ kind: "task", lifecycle: "archived" });
  expect(taskView(state, "t3")).toMatchObject({ kind: "task", lifecycle: "trash" });
  expect(taskView(state, "nope").kind).toBe("missing");
});

test("a Board that can't be read leaves cards with their stored title, not 'not found'", async () => {
  planner.tasks.mockRejectedValue(new Error("no planner"));
  stops.push(watchBoardTasks("/vault"));
  await vi.waitFor(() => expect(useBoardTasks.getState().status).toBe("unavailable"));
  expect(taskView(useBoardTasks.getState(), "t1").kind).toBe("unavailable");
  expect(liveTitles([{ id: "c", task: "t1", text: "Old" }]).size).toBe(0);
});

test("a load that finishes after the vault changed is dropped, and the last card out stops watching", async () => {
  let finish: (tasks: unknown[]) => void = () => {};
  planner.tasks.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
  const stopA = watchBoardTasks("/a");
  planner.vault.current = 2;
  planner.tasks.mockResolvedValue([task("b1", "In B")]);
  stops.push(watchBoardTasks("/b"));
  await vi.waitFor(() => expect(useBoardTasks.getState().status).toBe("ready"));
  finish([task("a1", "In A")]);
  await Promise.resolve();
  expect(useBoardTasks.getState().root).toBe("/b");
  expect([...useBoardTasks.getState().tasks.keys()]).toEqual(["b1"]);
  // The old vault's card going away doesn't stop the new vault's.
  stopA();
  expect(useBoardTasks.getState().status).toBe("ready");
  for (const stop of stops) stop();
  stops = [];
  expect(useBoardTasks.getState().status).toBe("idle");
});

test("live titles replace only the stored titles that changed", async () => {
  planner.tasks.mockResolvedValue([task("t1", "New title"), task("t2", "Same")]);
  stops.push(watchBoardTasks("/vault"));
  await vi.waitFor(() => expect(useBoardTasks.getState().status).toBe("ready"));
  const doc = {
    nodes: [
      { id: "c1", task: "t1", text: "Old title" },
      { id: "c2", task: "t2", text: "Same" },
      { id: "c3", text: "Plain" },
    ],
  };
  expect(liveTitles(doc.nodes)).toEqual(new Map([["c1", "New title"]]));
  expect(withLiveTitles(doc).nodes.map((n) => n.text)).toEqual(["New title", "Same", "Plain"]);
});
