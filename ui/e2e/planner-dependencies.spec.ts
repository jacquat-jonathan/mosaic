import { expect, type Page } from "@playwright/test";
import { test } from "./calendar-clock";
import { openMockVault } from "./mock-vault";

// A task that waits on another, a task that repeats, and a Board card dragged into the calendar.
// The clock is Wednesday 4 November 2026.
type Mosaic = {
  mockInvoke(command: string, args: object): Promise<unknown>;
  useWorkspace: {
    getState(): {
      focused: string;
      open(path: string, options: object): Promise<void>;
      split(direction: string): void;
      closeTab(pane: string, path: string): void;
    };
  };
};

async function board(page: Page, withCalendar = false) {
  await page.goto("/");
  await openMockVault(page);
  await page.evaluate(async (withCalendar) => {
    const { mockInvoke, useWorkspace } = (window as unknown as { __mosaic: Mosaic }).__mosaic;
    const epic = (await mockInvoke("planner_create_epic", {
      input: { title: "Home", description: "", color: "#6477d4" },
    })) as { id: string };
    const task = (title: string, status: string, due_date: string | null = null) =>
      mockInvoke("planner_create_task", {
        input: { epic_id: epic.id, parent_id: null, title, description: "", status, due_date, estimate_minutes: 60 },
      });
    await task("Buy paint", "new");
    await task("Paint the hall", "blocked");
    await task("Water plants", "new", "2026-11-04");
    await useWorkspace.getState().open("mosaic:board", { newTab: true });
    if (withCalendar) {
      useWorkspace.getState().split("row");
      const right = useWorkspace.getState().focused;
      await useWorkspace.getState().open("mosaic:calendar", { pane: right });
      useWorkspace.getState().closeTab(right, "mosaic:board");
    }
  }, withCalendar);
  return page.getByRole("main", { name: "Task board", exact: true });
}

const tasks = (page: Page) =>
  page.evaluate(
    () =>
      (window as unknown as { __mosaic: Mosaic }).__mosaic.mockInvoke("planner_tasks", {
        includeArchived: false,
        includeTrashed: false,
      }) as Promise<{ title: string; status: string; due_date: string | null; recurrence_rule: string | null }[]>,
  );

test("a task waits on another from the editor and moves to New when that one is done", async ({ page }) => {
  await page.setViewportSize({ width: 1800, height: 1100 });
  const view = await board(page);
  const blocked = view.getByRole("region", { name: "Home: Blocked", exact: true });
  const fresh = view.getByRole("region", { name: "Home: New", exact: true });
  await blocked.getByRole("article", { name: "Paint the hall", exact: true }).click();
  const editor = page.getByRole("complementary", { name: "Edit Paint the hall", exact: true });
  const blockedBy = editor.getByRole("region", { name: "Blocked by", exact: true });
  await expect(blockedBy).toContainText("Not waiting on another task.");
  await blockedBy.getByRole("button", { name: "Add…", exact: true }).click();
  await page.getByRole("option", { name: /Buy paint/ }).click();
  await expect(blockedBy.getByRole("button", { name: "Buy paint, New", exact: true })).toBeVisible();
  await expect(blocked.getByRole("article", { name: "Paint the hall", exact: true })).toContainText("Waiting on 1");

  // Waiting the other way round would be a loop.
  await page.getByRole("button", { name: "Close task editor", exact: true }).click();
  await fresh.getByRole("article", { name: "Buy paint", exact: true }).click();
  const paint = page.getByRole("complementary", { name: "Edit Buy paint", exact: true });
  await expect(paint.getByRole("region", { name: "Blocks", exact: true })).toContainText("Paint the hall");
  await paint.getByRole("region", { name: "Blocked by", exact: true }).getByRole("button", { name: "Add…" }).click();
  await expect(page.getByRole("option", { name: /Paint the hall/ })).toHaveCount(1);
  await page.getByRole("option", { name: /Paint the hall/ }).click();
  await expect(page.getByText(/because "Paint the hall" already waits on "Buy paint"/).first()).toBeVisible();

  // Done: the task that waited on it moves from Blocked to New.
  await paint.getByLabel("Status", { exact: true }).selectOption("done");
  await expect(fresh.getByRole("article", { name: "Paint the hall", exact: true })).toBeVisible();
  await expect(blocked.getByRole("article")).toHaveCount(0);
  await expect
    .poll(async () => (await tasks(page)).find((task) => task.title === "Paint the hall")?.status)
    .toBe("new");
});

test("completing a repeating task creates the next one", async ({ page }) => {
  await page.setViewportSize({ width: 1800, height: 1100 });
  const view = await board(page);
  const fresh = view.getByRole("region", { name: "Home: New", exact: true });
  await fresh.getByRole("article", { name: "Water plants", exact: true }).click();
  const editor = page.getByRole("complementary", { name: "Edit Water plants", exact: true });
  const repeat = editor.getByLabel("Repeat", { exact: true });
  await repeat.selectOption({ label: "Weekly on Wednesday" });
  await expect(editor.getByText("Completing it creates the next task.", { exact: true })).toBeVisible();
  await expect(fresh.getByRole("article", { name: "Water plants", exact: true })).toContainText(
    "Repeats weekly on Wednesday",
  );
  await editor.getByLabel("Status", { exact: true }).selectOption("done");
  await expect(view.getByRole("region", { name: "Home: Done", exact: true })).toContainText("Water plants");
  await expect(fresh.getByRole("article", { name: "Water plants", exact: true })).toBeVisible();
  await expect
    .poll(async () =>
      (await tasks(page))
        .filter((task) => task.title === "Water plants")
        .map((task) => [task.status, task.due_date, task.recurrence_rule]),
    )
    .toEqual(
      expect.arrayContaining([
        ["done", "2026-11-04", "FREQ=WEEKLY;BYDAY=WE"],
        ["new", "2026-11-11", "FREQ=WEEKLY;BYDAY=WE"],
      ]),
    );
});

test("a Board card dropped on a day of the calendar beside it gets a work session there", async ({ page }) => {
  await page.setViewportSize({ width: 2200, height: 1100 });
  await page.addInitScript(() => localStorage.setItem("mosaic:planner-calendar-mode", "month"));
  const view = await board(page, true);
  const calendar = page.getByRole("main", { name: "Calendar", exact: true });
  const friday = await page.evaluate(() => new Date(2026, 10, 6).toLocaleDateString());
  const day = calendar.getByRole("gridcell", { name: friday, exact: true });
  await expect(day).toBeVisible();
  await view.getByRole("article", { name: "Buy paint", exact: true }).dragTo(day);
  await expect(day).toContainText("Buy paint");
  // A Board card is copied into the calendar: it stays on the Board.
  await expect(view.getByRole("article", { name: "Buy paint", exact: true })).toBeVisible();
});
