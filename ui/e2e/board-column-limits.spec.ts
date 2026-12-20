import { expect, test, type Page } from "@playwright/test";
import { openMockVault } from "./mock-vault";

// A work-in-progress limit on a Board column: set from the column's menu, shown in every epic's header
// as the column's cards on the whole Board against it, over the limit in words as well as colour, and
// removed again. Moving cards into a full column is never blocked.

async function openBoard(page: Page) {
  await page.setViewportSize({ width: 1600, height: 1000 });
  await page.goto("/");
  await openMockVault(page);
  await page.evaluate(async () => {
    const { mockInvoke, useWorkspace } = window.__mosaic;
    const epic = (await mockInvoke("planner_create_epic", {
      input: { title: "Launch", description: "", color: "#6477d4" },
    })) as { id: string };
    for (const [title, epic_id] of [
      ["Write the brief", epic.id],
      ["Book the venue", null],
    ])
      await mockInvoke("planner_create_task", {
        input: {
          epic_id,
          parent_id: null,
          title,
          description: "",
          status: "in-progress",
          due_date: null,
          estimate_minutes: null,
        },
      });
    await useWorkspace.getState().open("mosaic:board", { newTab: true });
  });
  const board = page.getByRole("main", { name: "Task board", exact: true });
  await board.waitFor();
  return board;
}

test("a limit of 1 on a column with two cards shows it over its limit in every epic, and is removed", async ({
  page,
}) => {
  const board = await openBoard(page);
  await expect(board.getByRole("article", { name: "Book the venue", exact: true })).toBeVisible();

  await board.getByRole("button", { name: "More for Launch: In progress", exact: true }).click();
  await page.getByRole("menuitem", { name: "Set limit…" }).click();
  const dialog = page.getByRole("dialog", { name: "Limit for In progress" });
  const field = dialog.getByRole("spinbutton", { name: "Limit" });
  await expect(field).toBeFocused();
  // Enter saves through the form's submit button, which is hidden: nothing to see, and no Tab stop.
  await expect(dialog.locator('button[type="submit"]')).toBeHidden();
  // Not a whole number: said at the field, nothing saved.
  await field.fill("0");
  await page.keyboard.press("Enter");
  await expect(dialog.getByText("Enter a whole number from 1 to 999.")).toBeVisible();
  await field.fill("1");
  await page.keyboard.press("Enter");
  await expect(dialog).toHaveCount(0);

  // Both epics' In progress columns say so: two cards on the Board, one in each epic.
  for (const lane of ["Launch", "Unassigned"]) {
    const column = board.getByRole("region", {
      name: `${lane}: In progress, 2 tasks, limit 1, over limit`,
      exact: true,
    });
    await expect(column).toBeVisible();
    await expect(column.locator(".board-column-limit")).toHaveText(/2 \/ 1\s*Over limit/);
    await expect(column.locator('.board-column-limit[data-state="over"] svg')).toBeVisible();
  }
  // The search hides a card, not the work: the count stays.
  await board.getByRole("searchbox", { name: "Search planner tasks" }).fill("venue");
  await expect(board.getByRole("article", { name: "Write the brief", exact: true })).toHaveCount(0);
  await expect(
    board.getByRole("region", { name: "Unassigned: In progress, 2 tasks, limit 1, over limit", exact: true }),
  ).toBeVisible();
  await board.getByRole("searchbox", { name: "Search planner tasks" }).fill("");

  await board.getByRole("button", { name: "More for Unassigned: In progress", exact: true }).click();
  await page.getByRole("menuitem", { name: "Set limit…" }).click();
  await expect(dialog.getByRole("spinbutton", { name: "Limit" })).toHaveValue("1");
  await dialog.getByRole("button", { name: "Remove limit" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(board.getByRole("region", { name: "Launch: In progress", exact: true })).toBeVisible();
  await expect(board.locator(".board-column-limit")).toHaveCount(0);
});
