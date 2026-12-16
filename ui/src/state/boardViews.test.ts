// @vitest-environment jsdom
import { beforeEach, expect, test, vi } from "vitest";
import { activeView, describeView, loadViews, NO_FILTERS, showBoard, useBoardViews } from "./boardViews";
import { useUi } from "./ui";

const store = () => useBoardViews.getState();

beforeEach(() => {
  localStorage.clear();
  useBoardViews.setState({ root: "", views: [], filters: NO_FILTERS, epicNames: {} });
});

test("views are kept per vault, and a name that's already used updates that view", () => {
  store().use("/a");
  expect(store().save("Nothing to keep")).toMatchObject({ name: "Nothing to keep", search: "" });
  store().setFilters({ search: "  login ", status: "blocked" });
  const blocked = store().save("  Blocked logins  ")!;
  expect(blocked).toMatchObject({ name: "Blocked logins", search: "login", status: "blocked", epic: "" });
  store().setFilters({ status: "in-progress" });
  const updated = store().save("blocked LOGINS")!;
  expect(updated.id).toBe(blocked.id);
  expect(store().views.map((view) => view.name)).toEqual(["Nothing to keep", "blocked LOGINS"]);
  expect(loadViews("/a")).toEqual(store().views);

  store().use("/b");
  expect(store().views).toEqual([]);
  expect(store().filters).toEqual(NO_FILTERS);
  store().use("/a");
  expect(store().views).toHaveLength(2);
  store().use("/a");
  store().setFilters({ search: "kept" });
  store().use("/a");
  expect(store().filters.search).toBe("kept");
});

test("views are renamed, reordered, removed and applied", () => {
  store().use("/a");
  store().setFilters({ status: "done" });
  const done = store().save("Done")!;
  store().setFilters({ status: "new", epic: "__unassigned" });
  const fresh = store().save("New")!;
  expect(store().rename(done.id, "  ")).toBe(false);
  expect(store().rename(done.id, " new ")).toBe(false);
  expect(store().rename(done.id, "Finished")).toBe(true);
  expect(store().rename(done.id, "FINISHED")).toBe(true);
  expect(store().rename(done.id, "Finished")).toBe(true);
  store().move(fresh.id, -1);
  store().move(fresh.id, -1);
  expect(store().views.map((view) => view.name)).toEqual(["New", "Finished"]);
  store().apply(done.id);
  expect(store().filters).toEqual({ search: "", status: "done", epic: "", layout: "board" });
  expect(activeView(store().views, store().filters)?.id).toBe(done.id);
  store().apply(null);
  expect(store().filters).toEqual(NO_FILTERS);
  expect(activeView(store().views, store().filters)).toBeNull();
  store().remove(done.id);
  store().remove(fresh.id);
  expect(localStorage.getItem("mosaic:board-views:/a")).toBeNull();
});

test("stored views that don't make sense are dropped or repaired", () => {
  localStorage.setItem(
    "mosaic:board-views:/a",
    JSON.stringify([
      { id: "1", name: "Good", search: "x", status: "blocked", epic: "e1", epicTitle: "Billing" },
      { id: "1", name: "Duplicate id" },
      { id: "2", name: "   " },
      { id: "3", name: "Odd status", status: "someday", search: 4 },
      null,
    ]),
  );
  expect(loadViews("/a")).toEqual([
    { id: "1", name: "Good", search: "x", status: "blocked", epic: "e1", layout: "board", epicTitle: "Billing" },
    { id: "3", name: "Odd status", search: "", status: "", epic: "", layout: "board" },
  ]);
  localStorage.setItem("mosaic:board-views:/b", "not json");
  expect(loadViews("/b")).toEqual([]);
});

test("a view names its epic from the Board's last load and describes itself in words", () => {
  store().use("/a");
  store().setEpicNames({ e1: "Billing" });
  store().setEpicNames({ e2: "Archived epic" });
  expect(store().epicNames).toEqual({ e1: "Billing", e2: "Archived epic" });
  store().setFilters({ search: "invoice", status: "in-qa", epic: "e1" });
  const view = store().save("QA")!;
  expect(view.epicTitle).toBe("Billing");
  expect(describeView(view)).toBe("In QA · “invoice” · Epic: Billing");
  expect(describeView({ ...NO_FILTERS, epic: "__unassigned" })).toBe("Unassigned");
  expect(describeView({ ...NO_FILTERS, epic: "gone" })).toBe("Epic: another epic");
});

test("showBoard opens the Board with its sidebar, applying a view when asked", () => {
  const openView = vi.fn();
  useUi.setState({ openView, destination: "notes", leftSidebar: false });
  store().use("/a");
  store().setFilters({ status: "done" });
  const view = store().save("Done")!;
  store().apply(null);
  showBoard(view.id);
  expect(store().filters.status).toBe("done");
  expect(useUi.getState()).toMatchObject({ destination: "board", leftSidebar: true });
  expect(openView).toHaveBeenCalledWith("board");
  showBoard();
  expect(store().filters.status).toBe("done");
  showBoard(null);
  expect(store().filters).toEqual(NO_FILTERS);
});

test("the timeline layout is kept in a saved view, and clearing the filters keeps the layout", () => {
  store().use("/a");
  store().setFilters({ layout: "timeline" });
  const timeline = store().save("Timeline")!;
  expect(timeline).toMatchObject({ layout: "timeline", search: "", status: "", epic: "" });
  expect(describeView(timeline)).toBe("Timeline");
  expect(loadViews("/a")[0].layout).toBe("timeline");
  store().setFilters({ search: "login" });
  store().apply(null);
  expect(store().filters).toEqual({ ...NO_FILTERS, layout: "timeline" });
  store().setFilters({ layout: "board" });
  store().apply(timeline.id);
  expect(store().filters.layout).toBe("timeline");
  expect(activeView(store().views, store().filters)?.id).toBe(timeline.id);
  // Views saved before the timeline existed show the Board's columns.
  localStorage.setItem("mosaic:board-views:/old", JSON.stringify([{ id: "v", name: "Old", search: "x" }]));
  expect(loadViews("/old")[0].layout).toBe("board");
});
