import { expect, test, type Page } from "@playwright/test";
import { openMockVault } from "./mock-vault";

// A Board with hundreds of cards in one column: cards far off screen skip layout and painting
// (`content-visibility`), yet the keyboard reaches them and moves them, and a card scrolled to in the
// middle of the column is dragged to another column.

const CARDS = 600;

async function openLargeBoard(page: Page) {
  await page.setViewportSize({ width: 1600, height: 1000 });
  await page.goto("/");
  await openMockVault(page);
  await page.evaluate(async (count) => {
    const { mockInvoke, useWorkspace } = window.__mosaic;
    const epic = (await mockInvoke("planner_create_epic", {
      input: { title: "Big", description: "", color: "#6477d4" },
    })) as { id: string };
    for (let index = 1; index <= count; index++)
      await mockInvoke("planner_create_task", {
        input: {
          epic_id: epic.id,
          parent_id: null,
          title: `Card ${index}`,
          description: index % 5 ? "" : "With a description",
          status: "new",
          due_date: index % 3 ? null : "2027-01-15",
          estimate_minutes: null,
        },
      });
    await useWorkspace.getState().open("mosaic:board", { newTab: true });
  }, CARDS);
  const board = page.getByRole("main", { name: "Task board", exact: true });
  await board.waitFor();
  await expect(board.getByRole("article", { name: `Card ${CARDS}`, exact: true })).toHaveCount(1);
  return board;
}

/** Whether the browser skips laying out what is inside the card, as it does far off screen. */
const skipped = (page: Page, name: string) =>
  page
    .locator(`article[aria-label="${name}"] .mds-board-card-title`)
    .evaluate((title) => !title.checkVisibility({ contentVisibilityAuto: true }));

test("the keyboard reaches a card far down a long column and moves it", async ({ page }) => {
  test.setTimeout(120_000);
  const board = await openLargeBoard(page);
  const card = (index: number) => board.getByRole("article", { name: `Card ${index}`, exact: true });
  await expect.poll(() => skipped(page, `Card ${CARDS}`)).toBe(true);
  expect(await skipped(page, "Card 1")).toBe(false);

  await card(1).focus();
  await page.keyboard.press("End");
  await expect(card(CARDS)).toBeFocused();
  await expect(card(CARDS)).toBeInViewport({ ratio: 1 });
  await expect(card(CARDS)).toHaveAttribute("aria-posinset", `${CARDS}`);
  await expect(card(CARDS)).toHaveAttribute("aria-setsize", `${CARDS}`);
  expect(await skipped(page, `Card ${CARDS}`)).toBe(false);

  await page.keyboard.press("Alt+ArrowUp");
  await expect(page.locator("#mosaic-planner-announcer")).toHaveText(
    `Card ${CARDS} moved to position ${CARDS - 1} of ${CARDS} in New.`,
  );
  await expect(card(CARDS)).toHaveAttribute("aria-posinset", `${CARDS - 1}`);
  await expect(card(CARDS)).toBeFocused();

  // Back to the top: the first card is drawn again and takes the focus.
  await page.keyboard.press("Home");
  await expect(card(1)).toBeFocused();
  await expect(card(1)).toBeInViewport();
});

test("a card scrolled to in the middle of a long column is dragged to another column", async ({ page }) => {
  test.setTimeout(120_000);
  const board = await openLargeBoard(page);
  const middle = board.getByRole("article", { name: "Card 300", exact: true });
  await middle.scrollIntoViewIfNeeded();
  await expect(middle).toBeInViewport();
  const inProgress = board.getByRole("region", { name: "Big: In progress", exact: true });
  await middle.dragTo(inProgress);
  await expect(inProgress.getByRole("article", { name: "Card 300", exact: true })).toBeVisible();
  const column = board.getByRole("region", { name: "Big: New", exact: true });
  await expect(column.getByRole("article")).toHaveCount(CARDS - 1);
  await expect(column.getByRole("article", { name: "Card 301", exact: true })).toHaveAttribute("aria-posinset", "300");
});
