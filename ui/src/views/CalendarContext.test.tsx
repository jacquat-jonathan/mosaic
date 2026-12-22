// @vitest-environment jsdom
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { api } from "../ipc/api";
import { resetMock } from "../ipc/mock";
import type { PlannerTask } from "../ipc/types";
import * as boardTask from "../state/boardTask";
import { usePlanning } from "../state/planning";
import { useVault } from "../state/vault";
import { CalendarContext } from "./CalendarContext";

const task = (id: string, due_date: string | null, over: Partial<PlannerTask> = {}) =>
  ({ id, title: id, status: "new", due_date, epic_id: null, parent_id: null, ...over }) as PlannerTask;
const details = () => screen.getByRole("group", { name: "Calendar details" });
const names = () =>
  within(details())
    .queryAllByRole("listitem")
    .map((item) => item.querySelector("[data-user-content]")!.textContent);

beforeEach(async () => {
  resetMock();
  const vault = await api.openVault("/mock/vault");
  useVault.setState({ vault: { ...vault, session: vault.session ?? null } as never });
  // The day before today's date below, so a task due then is overdue.
  usePlanning.setState({ selectedDay: "2099-10-29" });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

test("the panel lists open Board tasks due that day and overdue ones, and opens them on the Board", async () => {
  vi.spyOn(api, "plannerEpics").mockResolvedValue([{ id: "old", archived_at: "x", trashed_at: null }] as never);
  vi.spyOn(api, "plannerTasks").mockResolvedValue([
    task("Due", "2099-10-29"),
    task("Late", "2020-01-02"),
    task("Later", "2099-11-01"),
    task("Undated", null),
    task("Finished", "2020-01-01", { status: "done" }),
    task("Trashed", "2020-01-01", { trashed_at: "x" }),
    task("In an archived epic", "2020-01-01", { epic_id: "old" }),
  ]);
  const open = vi.spyOn(boardTask, "openBoardTask").mockImplementation(() => {});
  render(<CalendarContext />);
  await screen.findByRole("button", { name: /^Late/ });
  expect(names()).toEqual(["Due", "Late"]);
  await userEvent.click(screen.getByRole("button", { name: /^Late/ }));
  expect(open).toHaveBeenCalledWith("Late");
});

test("a task due on a past day is listed once", async () => {
  usePlanning.setState({ selectedDay: "2020-01-02" });
  vi.spyOn(api, "plannerTasks").mockResolvedValue([task("Late", "2020-01-02")]);
  render(<CalendarContext />);
  await screen.findByText("No overdue tasks.");
  expect(names()).toEqual(["Late"]);
});

test("checkboxes in notes never show as tasks", async () => {
  vi.spyOn(api, "plannerTasks").mockResolvedValue([]);
  await api.create("2099-10-29.md", "- [ ] In the day's note\n");
  await api.create("Dated.md", "- [ ] Old 📅 2020-01-01\n");
  render(<CalendarContext />);
  expect(await screen.findByText("No tasks due this day.")).toBeTruthy();
  expect(screen.getByText("No overdue tasks.")).toBeTruthy();
  expect(names()).toEqual([]);
});

test("a failed load differs from an empty day, and focus returns after retry", async () => {
  vi.spyOn(api, "plannerTasks").mockRejectedValueOnce(new Error("offline")).mockResolvedValue([]);
  render(<CalendarContext />);
  expect(await screen.findByText("offline")).toBeTruthy();
  expect(screen.queryByText("No overdue tasks.")).toBeNull();
  await userEvent.click(screen.getByRole("button", { name: "Retry calendar details" }));
  await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("heading", { name: "Tasks due this day" })));
});
