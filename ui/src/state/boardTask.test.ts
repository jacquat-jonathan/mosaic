// @vitest-environment jsdom
import { beforeEach, expect, test, vi } from "vitest";
import { openBoardTask, takeBoardTask } from "./boardTask";
import { registerDraft } from "./drafts";
import { useVault } from "./vault";
import { useWorkspace } from "./workspace";
import type { Pane } from "./layout";

const board = "mosaic:board";
const run = "mosaic:run/1";
const pane = (id: string, ...tabs: string[]): Pane => ({ id, tabs, active: tabs.at(-1) ?? null });
const ws = () => useWorkspace.getState();
const shown = () => ws().panes.map((p) => p.active);
const settle = () => new Promise((resolve) => setTimeout(resolve));
async function request(id: string) {
  openBoardTask(id);
  await settle();
}

beforeEach(() => {
  takeBoardTask();
  useVault.setState({ vault: { root: "/a", name: "A" } });
  useWorkspace.setState({ panes: [pane("p", run)], focused: "p", buffers: {}, direction: "row" });
});

test("opens the Board in a new tab and hands over the task once", async () => {
  await request("t1");
  expect(ws().panes[0]).toMatchObject({ tabs: [run, board], active: board });
  expect(takeBoardTask()).toBe("t1");
  expect(takeBoardTask()).toBeNull();
});

test("goes to the Board already on screen in another pane instead of opening a second one", async () => {
  useWorkspace.setState({ panes: [pane("p", run), pane("q", board)] });
  await request("t1");
  expect(shown()).toEqual([run, board]);
  expect(ws().focused).toBe("q");
  expect(takeBoardTask()).toBe("t1");
});

test("goes to a pinned Board behind another tab, which stays pinned", async () => {
  useWorkspace.setState({ panes: [{ id: "p", tabs: [board, run], active: run, pinned: [board] }] });
  await request("t1");
  expect(ws().panes).toEqual([{ id: "p", tabs: [board, run], active: board, pinned: [board] }]);
  expect(takeBoardTask()).toBe("t1");
});

test("the latest of two requests wins", async () => {
  openBoardTask("t1");
  await request("t2");
  expect(takeBoardTask()).toBe("t2");
  expect(takeBoardTask()).toBeNull();
});

test("forgets the task when the person stays with a draft instead", async () => {
  const unregister = registerDraft(run, vi.fn().mockResolvedValue(false));
  await request("t1");
  unregister();
  expect(shown()).toEqual([run]);
  await ws().open(board, { newTab: true });
  expect(takeBoardTask()).toBeNull();
});

test("forgets the task when the person leaves the Board before it took it", async () => {
  await request("t1");
  ws().activate("p", run);
  ws().activate("p", board);
  expect(takeBoardTask()).toBeNull();
});

test.each(["/b", "/a"])("forgets the task once %s is opened", async (root) => {
  await request("t1");
  useVault.setState({ vault: { root, name: "Opened since" } });
  expect(takeBoardTask()).toBeNull();
});

test("doesn't hand over a task requested while the vault was changing", async () => {
  openBoardTask("t1");
  useVault.setState({ vault: { root: "/b", name: "B" } });
  await settle();
  expect(takeBoardTask()).toBeNull();
});
