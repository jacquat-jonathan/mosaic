// @vitest-environment jsdom
// The window reports its open notes for agents, and shows the notes it is asked to.
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { api } from "./ipc/api";
import { emit, mockSession } from "./ipc/mock/events";
import { mockInvoke, resetMock } from "./ipc/mock";
import { M } from "./ipc/mock/state";
import { REPORT_OPEN_NOTES_MS, openNotesOf, showNote, startOpenNotesSync } from "./openNotes";
import { resetBuffersForTests } from "./state/buffers";
import { resetLayoutForTests } from "./state/layout";
import { resetVaultForTests, useVault } from "./state/vault";
import { useWorkspace } from "./state/workspace";

const ws = () => useWorkspace.getState();
const create = (path: string) => mockInvoke("create_file", { path, content: `# ${path}`, root: null });
const tabs = () => ws().panes.map((pane) => pane.tabs);

beforeEach(async () => {
  resetMock();
  resetVaultForTests();
  resetLayoutForTests();
  resetBuffersForTests();
  useVault.setState({
    vault: { root: "/mock/vault", name: "vault", session: mockSession() } as never,
    entries: [],
    hiddenEntries: [],
  });
  useWorkspace.setState({ panes: [{ id: "p", tabs: [], active: null }], focused: "p", buffers: {}, direction: "row" });
  for (const path of ["A.md", "B.md", "Notes/C.md"]) await create(path);
  await useVault.getState().refresh();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

test("the open notes are the files in the tabs, each once, and the one in front", () => {
  const panes = [
    { id: "left", tabs: ["A.md", "mosaic:board", "B.md"], active: "mosaic:board" },
    { id: "right", tabs: ["B.md", ".claude/settings.json", "Notes/C.md"], active: "Notes/C.md" },
  ];
  // A view is in front on the left: there is no active note, though notes are open.
  expect(openNotesOf(panes, "left")).toEqual({ active: null, open: ["A.md", "B.md", "Notes/C.md"] });
  expect(openNotesOf(panes, "right").active).toBe("Notes/C.md");
  expect(openNotesOf([{ id: "p", tabs: [], active: null }], "p")).toEqual({ active: null, open: [] });
  // A hidden file shown view-only isn't a note an agent could read.
  expect(openNotesOf([{ id: "p", tabs: [".gitignore"], active: ".gitignore" }], "p")).toEqual({
    active: null,
    open: [],
  });
});

test("a change of tabs is reported once it settles, and not again while nothing changes", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const report = vi.spyOn(api, "reportOpenNotes");
  const stop = await startOpenNotesSync();
  try {
    // At start: no tab is open, and the backend is told so.
    await vi.advanceTimersByTimeAsync(REPORT_OPEN_NOTES_MS);
    expect(report.mock.calls.map(([active, open]) => [active, open])).toEqual([[null, []]]);

    // Flipping through tabs reports once, with where it ended.
    await ws().open("A.md", { newTab: true });
    await vi.advanceTimersByTimeAsync(REPORT_OPEN_NOTES_MS / 2);
    await ws().open("B.md", { newTab: true });
    await ws().open("mosaic:board", { newTab: true });
    await ws().open("Notes/C.md", { newTab: true });
    expect(report).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(REPORT_OPEN_NOTES_MS);
    expect(report).toHaveBeenCalledTimes(2);
    expect(M.openNotes).toEqual({ active: "Notes/C.md", open: ["A.md", "B.md", "Notes/C.md"] });

    // The store changes without the tabs changing (a save, a buffer loading): nothing to report.
    useWorkspace.setState({ panes: ws().panes.map((pane) => ({ ...pane })) });
    useWorkspace.setState({ buffers: { ...ws().buffers } });
    await vi.advanceTimersByTimeAsync(REPORT_OPEN_NOTES_MS * 2);
    expect(report).toHaveBeenCalledTimes(2);

    // A view comes to the front: the notes stay open, none is active.
    ws().activate("p", "mosaic:board");
    await vi.advanceTimersByTimeAsync(REPORT_OPEN_NOTES_MS);
    expect(M.openNotes).toEqual({ active: null, open: ["A.md", "B.md", "Notes/C.md"] });
    expect(report).toHaveBeenCalledTimes(3);

    // A report that failed is made again at the next change, even back to what was last stored.
    report.mockRejectedValueOnce(new Error("disk full"));
    ws().activate("p", "A.md");
    await vi.advanceTimersByTimeAsync(REPORT_OPEN_NOTES_MS);
    ws().activate("p", "mosaic:board");
    await vi.advanceTimersByTimeAsync(REPORT_OPEN_NOTES_MS);
    ws().activate("p", "A.md");
    await vi.advanceTimersByTimeAsync(REPORT_OPEN_NOTES_MS);
    expect(M.openNotes?.active).toBe("A.md");
  } finally {
    stop();
  }
  // Stopped: nothing more is reported.
  const calls = report.mock.calls.length;
  ws().activate("p", "B.md");
  await vi.advanceTimersByTimeAsync(REPORT_OPEN_NOTES_MS * 2);
  expect(report).toHaveBeenCalledTimes(calls);
});

test("a note asked for opens in a tab, or its tab comes to the front", async () => {
  const stop = await startOpenNotesSync();
  try {
    await ws().open("A.md", { newTab: true });
    emit("open-note", { path: "Notes/C.md" });
    await vi.waitFor(() => expect(tabs()).toEqual([["A.md", "Notes/C.md"]]));
    expect(ws().panes[0].active).toBe("Notes/C.md");
    // The note the person was on is still there, not replaced.
    expect(ws().buffers["Notes/C.md"]?.content).toBe("# Notes/C.md");

    // Already open in another pane: that tab comes to the front, no second tab is made.
    useWorkspace.setState({
      panes: [
        { id: "p", tabs: ["A.md"], active: "A.md" },
        { id: "q", tabs: ["B.md", "Notes/C.md"], active: "B.md" },
      ],
      focused: "p",
    });
    emit("open-note", { path: "Notes/C.md" });
    await vi.waitFor(() => expect(ws().focused).toBe("q"));
    expect(tabs()).toEqual([["A.md"], ["B.md", "Notes/C.md"]]);
    expect(ws().panes[1].active).toBe("Notes/C.md");
  } finally {
    stop();
  }
});

test("a note asked for in another case is shown under the name it has on disk", async () => {
  // On a disk that ignores case the backend accepts `notes/c.md` for `Notes/C.md`.
  await showNote("notes/c.md");
  expect(tabs()).toEqual([["Notes/C.md"]]);
  expect(ws().panes[0].active).toBe("Notes/C.md");

  // Two files that differ only by case (a disk that tells them apart): the exact one, or neither.
  const entries = useVault.getState().entries;
  const upper = entries.find((entry) => entry.path === "A.md")!;
  useVault.setState({ entries: [...entries, { ...upper, path: "a.md", name: "a.md" }] });
  const open = vi.spyOn(ws(), "open").mockResolvedValue(undefined as never);
  await showNote("a.md");
  expect(open.mock.calls.map(([path]) => path)).toEqual(["a.md"]);
  await showNote("a.MD");
  expect(open).toHaveBeenCalledTimes(1);
});

test("a note that is gone, or asked of another vault, is ignored without an error", async () => {
  const open = vi.spyOn(ws(), "open");
  const stop = await startOpenNotesSync();
  try {
    emit("open-note", { path: "Deleted.md" });
    // A folder is not a note.
    emit("open-note", { path: "Notes" });
    await showNote("Deleted.md");
    expect(open).not.toHaveBeenCalled();
    expect(useVault.getState().error).toBeNull();
    // Asked of an earlier activation of the vault: not this window's to show.
    window.dispatchEvent(
      new CustomEvent("mock-open-note", {
        detail: { path: "A.md", session: { root: "/other", vault_id: "x", generation: "9" } },
      }),
    );
    await Promise.resolve();
    expect(open).not.toHaveBeenCalled();
    expect(tabs()).toEqual([[]]);
  } finally {
    stop();
  }
});
