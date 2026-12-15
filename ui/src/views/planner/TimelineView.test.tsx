// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../../ipc/api";
import type { PlannerEpic, PlannerTask } from "../../ipc/types";
import { NO_FILTERS } from "../../state/boardViews";
import { isoDay } from "./calendarModel";
import { matchesFilters, TimelineView } from "./TimelineView";
import { addDay } from "./timelineModel";

const today = isoDay(new Date());
const task = (id: string, patch: Partial<PlannerTask> = {}): PlannerTask => ({
  id,
  epic_id: "e1",
  parent_id: null,
  title: `Task ${id}`,
  description: "",
  status: "new",
  due_date: null,
  estimate_minutes: null,
  position: 1024,
  revision: 1,
  created_at: `${addDay(today, -10)}T12:00:00Z`,
  updated_at: `${addDay(today, -10)}T12:00:00Z`,
  completed_at: null,
  archived_at: null,
  trashed_at: null,
  remind_at: null,
  blocked_by: [],
  ...patch,
});
const epics: PlannerEpic[] = [
  {
    id: "e1",
    title: "Launch",
    description: "",
    color: "#5b8def",
    position: 1024,
    revision: 1,
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
    archived_at: null,
    trashed_at: null,
  },
];
const tasks = [
  task("design", { title: "Design", due_date: addDay(today, -2) }),
  task("build", { title: "Build", due_date: addDay(today, 5), blocked_by: ["design"] }),
  task("ship", { title: "Ship", due_date: addDay(today, 8), blocked_by: ["build"] }),
  task("idea", { title: "Someday idea" }),
];

beforeEach(() => {
  localStorage.clear();
  vi.spyOn(api, "plannerTaskSpans").mockResolvedValue([
    { task_id: "build", first_day: addDay(today, 1), last_day: addDay(today, 3), sessions: 2 },
  ]);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const view = (onOpen = vi.fn(), filters = NO_FILTERS) =>
  render(
    <TimelineView root="/vault" epics={epics} tasks={tasks} filters={filters} selectedId={null} onOpen={onOpen} />,
  );

describe("TimelineView", () => {
  it("draws a bar per dated task, flags the one late because of its blocker, and lists undated tasks apart", async () => {
    const onOpen = vi.fn();
    const { container } = view(onOpen);
    const build = await screen.findByRole("button", {
      name: /^Build, .* to .*Late: waits on “Design”, which is overdue/,
    });
    expect(build.className).toContain("late");
    expect(screen.getByRole("button", { name: /^Design, .*overdue/ }).className).toContain("overdue");
    expect(screen.getByRole("button", { name: /^Ship, / }).className).not.toContain("late");
    expect(screen.getByRole("group", { name: "Launch" })).toBeTruthy();
    // The arrows run from each blocker to the task that waits on it; the late one is marked.
    await waitFor(() => expect(container.querySelectorAll("[data-arrow]")).toHaveLength(2));
    expect(container.querySelector('[data-arrow="design>build"]')!.getAttribute("class")).toContain("late");
    expect(screen.getByRole("heading", { name: "No dates (1)" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Someday idea/ }));
    fireEvent.click(build);
    expect(onOpen.mock.calls).toEqual([["idea"], ["build"]]);
  });

  it("moves between bars with the arrow keys, Home and End", async () => {
    view();
    const design = await screen.findByRole("button", { name: /^Design, / });
    design.focus();
    fireEvent.keyDown(design, { key: "ArrowDown" });
    expect(document.activeElement).toBe(screen.getByRole("button", { name: /^Build, / }));
    fireEvent.keyDown(document.activeElement!, { key: "End" });
    expect(document.activeElement).toBe(screen.getByRole("button", { name: /Someday idea/ }));
    fireEvent.keyDown(document.activeElement!, { key: "Home" });
    expect(document.activeElement).toBe(design);
    fireEvent.keyDown(design, { key: "ArrowUp" });
    expect(document.activeElement).toBe(design);
  });

  it("remembers the zoom and grouping per vault, and groups by status", async () => {
    const { unmount } = view();
    await screen.findByRole("button", { name: /^Build, / });
    fireEvent.click(screen.getByRole("radio", { name: "Month" }));
    fireEvent.change(screen.getByLabelText("Group timeline by"), { target: { value: "status" } });
    expect(screen.getByRole("group", { name: "New" })).toBeTruthy();
    unmount();
    view();
    expect((screen.getByRole("radio", { name: "Month" }) as HTMLInputElement).checked).toBe(true);
    expect((screen.getByLabelText("Group timeline by") as HTMLSelectElement).value).toBe("status");
  });

  it("follows the Board's filters, and says so when nothing dated matches", async () => {
    view(vi.fn(), { ...NO_FILTERS, search: "someday" });
    expect(await screen.findByText("No tasks with a due date or planned work sessions match.")).toBeTruthy();
    expect(screen.getByRole("button", { name: /Someday idea/ })).toBeTruthy();
    expect(matchesFilters(tasks[0], "e1", { ...NO_FILTERS, epic: "__unassigned" })).toBe(false);
    expect(matchesFilters(tasks[0], null, { ...NO_FILTERS, epic: "__unassigned" })).toBe(true);
    expect(matchesFilters(tasks[0], "e1", { ...NO_FILTERS, status: "done" })).toBe(false);
  });

  it("says when the planned sessions can't be read, and still draws due dates", async () => {
    vi.mocked(api.plannerTaskSpans).mockRejectedValue({ code: "io", message: "disk gone" });
    view();
    expect(await screen.findByText(/Couldn't read the planned work sessions/)).toBeTruthy();
    expect(screen.getByRole("button", { name: /^Build, / })).toBeTruthy();
  });
});
