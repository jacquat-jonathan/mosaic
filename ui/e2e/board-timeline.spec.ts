import { expect, type Page } from "@playwright/test";
import { test } from "./calendar-clock";
import { openMockVault } from "./mock-vault";

// The Board as a timeline: bars from start to due date, a task late because what it waits on is late,
// tasks with no dates listed apart, zoom, keyboard, and a bar opening its task. The clock is Wednesday
// 4 November 2026.
type Mosaic = {
  mockInvoke(command: string, args: object): Promise<unknown>;
  useWorkspace: { getState(): { open(path: string, options: object): Promise<void> } };
};

async function timeline(page: Page) {
  await page.setViewportSize({ width: 1600, height: 1000 });
  await page.goto("/");
  await openMockVault(page);
  await page.evaluate(async () => {
    const { mockInvoke, useWorkspace } = (window as unknown as { __mosaic: Mosaic }).__mosaic;
    const epic = (await mockInvoke("planner_create_epic", {
      input: { title: "Launch", description: "", color: "#6477d4" },
    })) as { id: string };
    const task = async (title: string, due_date: string | null) =>
      (
        (await mockInvoke("planner_create_task", {
          input: {
            epic_id: epic.id,
            parent_id: null,
            title,
            description: "",
            status: "new",
            due_date,
            estimate_minutes: 60,
          },
        })) as { id: string }
      ).id;
    const design = await task("Design", "2026-11-02");
    const build = await task("Build", "2026-11-10");
    const ship = await task("Ship", "2026-11-12");
    await task("Write docs", null);
    await mockInvoke("planner_add_task_dependency", { taskId: build, blockedBy: design });
    await mockInvoke("planner_add_task_dependency", { taskId: ship, blockedBy: build });
    await mockInvoke("planner_create_work_session", {
      input: { task_id: build, all_day: true, start_value: "2026-11-05", end_value: "2026-11-07", timezone: "UTC" },
    });
    await useWorkspace.getState().open("mosaic:board", { newTab: true });
  });
  const board = page.getByRole("main", { name: "Task board", exact: true });
  await board.getByRole("radio", { name: "Timeline", exact: true }).check();
  return board.getByRole("region", { name: "Timeline", exact: true });
}

test("the Board's timeline shows bars, a late task, dependencies and the tasks with no dates", async ({ page }) => {
  const view = await timeline(page);
  const build = view.getByRole("button", { name: /^Build, Nov 5 to Nov 10, due Nov 10/ });
  await expect(build).toBeVisible();
  // Build waits on Design, which is overdue: Build is late.
  await expect(build).toHaveAccessibleName(/Late: waits on “Design”, which is overdue/);
  await expect(build).toHaveClass(/late/);
  await expect(view.getByRole("button", { name: /^Design, .*overdue/ })).toHaveClass(/overdue/);
  await expect(view.getByRole("button", { name: /^Ship, / })).not.toHaveClass(/late/);
  await expect(view.locator("[data-arrow]")).toHaveCount(2);
  // Design's one-day bar is too short for its title, which is drawn after the bar, inside the button.
  const design = view.getByRole("button", { name: /^Design, / });
  await expect(design).toHaveClass(/outside/);
  const [bar, title] = await Promise.all([
    design.boundingBox(),
    design.locator(".board-timeline-bar-text").boundingBox(),
  ]);
  expect(title!.x).toBeGreaterThanOrEqual(bar!.x + bar!.width);
  await expect(build).not.toHaveClass(/outside/);
  // The axis fills the width on screen (to within a day and a scrollbar's width), without scrolling sideways.
  const scroll = view.locator(".board-timeline-scroll");
  const [canvasWidth, visible, scrollWidth] = await scroll.evaluate((el) => [
    el.querySelector(".board-timeline-canvas")!.clientWidth,
    el.clientWidth,
    el.scrollWidth,
  ]);
  expect(canvasWidth).toBeGreaterThanOrEqual(visible - 40);
  expect(scrollWidth).toBeLessThanOrEqual(visible);
  await expect(view.getByRole("heading", { name: "No dates (1)" })).toBeVisible();
  await expect(view.getByRole("button", { name: /Write docs/ })).toBeVisible();

  // Wider days zoomed in, narrower zoomed out.
  const width = async () => (await build.boundingBox())!.width;
  const week = await width();
  await view.getByRole("radio", { name: "Day", exact: true }).check();
  expect(await width()).toBeGreaterThan(week);
  await view.getByRole("radio", { name: "Month", exact: true }).check();
  expect(await width()).toBeLessThan(week);

  // The keyboard moves between bars and opens one.
  await design.focus();
  await page.keyboard.press("ArrowDown");
  await expect(build).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("complementary", { name: "Edit Build", exact: true })).toBeVisible();

  // Grouped by status.
  await view.getByLabel("Group timeline by").selectOption("status");
  await expect(view.getByRole("group", { name: "New", exact: true })).toBeVisible();
});

test("the Board's filters apply to the timeline, and a click on a task with no dates opens it", async ({ page }) => {
  const view = await timeline(page);
  await page.getByRole("searchbox", { name: "Search planner tasks" }).fill("docs");
  await expect(view.getByText("No tasks with a due date or planned work sessions match.")).toBeVisible();
  await view.getByRole("button", { name: /Write docs/ }).click();
  await expect(page.getByRole("complementary", { name: "Edit Write docs", exact: true })).toBeVisible();
});

test("the timeline reads in dark mode", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "dark" });
  const view = await timeline(page);
  const build = view.getByRole("button", { name: /^Build, / });
  await expect(build).toBeVisible();
  const [text, background] = await build.evaluate((el) => {
    const style = getComputedStyle(el);
    return [style.color, style.backgroundColor];
  });
  // Light text on a dark bar.
  const lightness = (rgb: string) => {
    const [r, g, b] = rgb.match(/[\d.]+/g)!.map(Number);
    return (r + g + b) / 3;
  };
  expect(lightness(text)).toBeGreaterThan(lightness(background) + 80);
});
