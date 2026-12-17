import { beforeEach, expect, test, vi } from "vitest";
import { useWorkspace } from "./workspace";
import { AUTOSAVE_MS, resetBuffersForTests } from "./buffers";
import { migrateLayout, resetLayoutForTests } from "./layout";
import { api } from "../ipc/api";
import { uniquePath } from "../paths";

const ws = () => useWorkspace.getState();

beforeEach(() => {
  resetLayoutForTests();
  resetBuffersForTests();
  useWorkspace.setState({ panes: [{ id: "p", tabs: [], active: null }], focused: "p", buffers: {}, direction: "row" });
});

test("opening without newTab replaces the active clean tab", async () => {
  await ws().open("Welcome.md");
  await ws().open("Ideas.md");
  expect(ws().panes[0].tabs).toEqual(["Ideas.md"]);
  await ws().open("Welcome.md", { newTab: true });
  expect(ws().panes[0].tabs).toEqual(["Ideas.md", "Welcome.md"]);
  expect(Object.keys(ws().buffers).sort()).toEqual(["Ideas.md", "Welcome.md"]);
});

test("a dirty tab is kept when opening another file", async () => {
  vi.useFakeTimers();
  await ws().open("Welcome.md");
  ws().edit("Welcome.md", "changed");
  await ws().open("Ideas.md");
  expect(ws().panes[0].tabs).toEqual(["Welcome.md", "Ideas.md"]);
  vi.useRealTimers();
});

test("opening a file next to the Board or Calendar never replaces them", async () => {
  await ws().open("mosaic:board");
  await ws().open("Welcome.md");
  expect(ws().panes[0].tabs).toEqual(["mosaic:board", "Welcome.md"]);
  await ws().open("mosaic:calendar", { newTab: true });
  await ws().open("Ideas.md");
  expect(ws().panes[0].tabs).toEqual(["mosaic:board", "Welcome.md", "mosaic:calendar", "Ideas.md"]);
  // A file tab is still replaced as before.
  await ws().open("Projects/Mosaic/Plan.md");
  expect(ws().panes[0].tabs).toEqual(["mosaic:board", "Welcome.md", "mosaic:calendar", "Projects/Mosaic/Plan.md"]);
});

test("pinned tabs stay in front, aren't replaced, and survive moves, renames and layout restores", async () => {
  await ws().open("Welcome.md");
  await ws().open("Ideas.md", { newTab: true });
  ws().togglePin("p", "Ideas.md");
  expect(ws().panes[0]).toMatchObject({ tabs: ["Ideas.md", "Welcome.md"], pinned: ["Ideas.md"] });
  // Opening from the pinned tab adds a tab instead of replacing it.
  ws().activate("p", "Ideas.md");
  await ws().open("Projects/Mosaic/Plan.md");
  expect(ws().panes[0].tabs).toEqual(["Ideas.md", "Projects/Mosaic/Plan.md", "Welcome.md"]);
  // Dragging an unpinned tab in front of a pin keeps the pin first.
  ws().moveTab("Welcome.md", "p", "p", 0);
  expect(ws().panes[0].tabs).toEqual(["Ideas.md", "Welcome.md", "Projects/Mosaic/Plan.md"]);
  ws().renamed("Ideas.md", "Thoughts.md");
  expect(ws().panes[0].pinned).toEqual(["Thoughts.md"]);
  const restored = migrateLayout(JSON.parse(JSON.stringify({ panes: ws().panes, focused: "p" })));
  expect(restored?.panes[0]).toMatchObject({
    tabs: ["Thoughts.md", "Welcome.md", "Projects/Mosaic/Plan.md"],
    pinned: ["Thoughts.md"],
  });
  ws().togglePin("p", "Thoughts.md");
  expect(ws().panes[0].pinned).toBeUndefined();
  ws().togglePin("p", "Welcome.md");
  ws().closeTab("p", "Welcome.md");
  expect(ws().panes[0].pinned).toBeUndefined();
});

test("rename remaps tabs and buffers, including folders", async () => {
  await ws().open("Projects/Mosaic/Plan.md");
  ws().renamed("Projects", "Work");
  expect(ws().panes[0].tabs).toEqual(["Work/Mosaic/Plan.md"]);
  expect(ws().buffers["Work/Mosaic/Plan.md"].path).toBe("Work/Mosaic/Plan.md");
});

test("autosave writes with the base hash and a stale hash raises a conflict", async () => {
  vi.useFakeTimers();
  await ws().open("Ideas.md");
  ws().edit("Ideas.md", "# Ideas v2\n");
  await vi.advanceTimersByTimeAsync(AUTOSAVE_MS + 10);
  expect(ws().buffers["Ideas.md"].dirty).toBe(false);
  expect((await api.read("Ideas.md")).content).toBe("# Ideas v2\n");

  await api.write("Ideas.md", "external change");
  ws().edit("Ideas.md", "mine");
  await vi.advanceTimersByTimeAsync(AUTOSAVE_MS + 10);
  expect(ws().buffers["Ideas.md"].conflict).not.toBeNull();
  expect((await api.read("Ideas.md")).content).toBe("external change");
  vi.useRealTimers();
});

test("split and close panes", async () => {
  await ws().open("Welcome.md");
  ws().split("row");
  expect(ws().panes).toHaveLength(2);
  expect(ws().panes[1].tabs).toEqual(["Welcome.md"]);
  ws().resize(0, -0.25);
  ws().closeTab(ws().panes[1].id, "Welcome.md");
  expect(ws().panes).toHaveLength(1);
  expect(ws().panes[0].size).toBe(1);
});

test("dropping a tab on a pane's edge splits it off", async () => {
  await ws().open("Welcome.md");
  await ws().open("Ideas.md", { newTab: true });
  ws().splitWith("Ideas.md", "p", "p", "column");
  expect(ws().direction).toBe("column");
  expect(ws().panes.map((p) => p.tabs)).toEqual([["Welcome.md"], ["Ideas.md"]]);
  expect(ws().panes[0].active).toBe("Welcome.md");
  expect(ws().focused).toBe(ws().panes[1].id);
  // A pane's only tab stays where it is too (the pane isn't emptied).
  ws().splitWith("Welcome.md", "p", ws().panes[1].id, "column");
  expect(ws().panes.map((p) => p.tabs)).toEqual([["Welcome.md"], ["Ideas.md"], ["Welcome.md"]]);
});

test("uniquePath picks the first free name", () => {
  const existing = new Set(["untitled.md", "untitled 1.md"]);
  expect(uniquePath(existing, "", "Untitled", "md")).toBe("Untitled 2.md");
  expect(uniquePath(new Set(), "a/b", "New folder", "")).toBe("a/b/New folder");
});

test("a restored tab that wasn't active loads when it's shown", async () => {
  const saved = JSON.stringify({
    panes: [{ id: "x", tabs: ["Welcome.md", "Ideas.md"], active: "Welcome.md" }],
    focused: "x",
    direction: "row",
  });
  vi.stubGlobal("localStorage", { getItem: () => saved, setItem: () => {} });
  await ws().restoreLayout("/v");
  expect(ws().buffers["Ideas.md"]).toBeUndefined();
  ws().activate(ws().panes[0].id, "Ideas.md");
  await ws().ensure("Ideas.md");
  expect(ws().buffers["Ideas.md"]?.content).toBeTypeOf("string");
  vi.unstubAllGlobals();
});

test("explicit discard removes a deleted draft from every pane without saving it", async () => {
  vi.useFakeTimers();
  const write = vi.spyOn(api, "write");
  write.mockClear();
  try {
    await ws().open("Welcome.md");
    await ws().open("Ideas.md", { newTab: true });
    ws().edit("Welcome.md", "unsaved deleted draft");
    useWorkspace.setState((s) => ({
      buffers: { ...s.buffers, "Welcome.md": { ...s.buffers["Welcome.md"], deleted: true } },
      panes: [
        { id: "p", tabs: ["Welcome.md", "Ideas.md"], active: "Welcome.md" },
        { id: "q", tabs: ["Welcome.md"], active: "Welcome.md" },
      ],
      focused: "p",
    }));
    ws().discardDeleted("Welcome.md");
    vi.advanceTimersByTime(AUTOSAVE_MS + 1);
    expect(ws().panes.flatMap((p) => p.tabs)).toEqual(["Ideas.md"]);
    expect(ws().buffers["Welcome.md"]).toBeUndefined();
    expect(ws().buffers["Ideas.md"]).toBeDefined();
    expect(write).not.toHaveBeenCalled();
    ws().discardDeleted("Ideas.md");
    expect(ws().buffers["Ideas.md"]).toBeDefined();
  } finally {
    write.mockRestore();
    vi.useRealTimers();
  }
});
