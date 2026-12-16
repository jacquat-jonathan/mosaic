import { freezeCalendarTime } from "../calendar-clock";
import { expect, openVaultByButton, test } from "./fixtures";

test("create a planner task and move it through the workflow", async ({ vault: page }) => {
  await page
    .getByRole("navigation", { name: "Destinations", exact: true })
    .getByRole("button", { name: "Board", exact: true })
    .click();
  await page.getByRole("button", { name: "New task", exact: true }).click();
  const prompt = page.getByRole("dialog", { name: "New task", exact: true });
  await prompt.getByPlaceholder("What needs doing?").fill("Verify the release journey");
  await prompt.getByRole("button", { name: "OK" }).click();

  const card = page.locator("article", { hasText: "Verify the release journey" });
  await expect(card).toBeVisible();
  await card.click();
  const editor = page.getByRole("complementary", { name: "Edit Verify the release journey" });
  await editor.getByLabel("Status").selectOption("in-progress");
  await expect(page.locator('[aria-label="Unassigned: In progress"]')).toContainText("Verify the release journey");
});

test("calendar event titles stay inside short cards and fit after the grid grows", async ({ vault: page }) => {
  await page
    .getByRole("navigation", { name: "Destinations", exact: true })
    .getByRole("button", { name: "Calendar", exact: true })
    .click();
  await page.getByRole("radio", { name: "Week", exact: true }).click();

  const card = page.locator(".planner-timed-item.overlay"),
    title = card.locator(".planner-card-title");
  await expect(card).toBeVisible();
  await expect(card).toHaveText("Design sync");
  await expect(title).toHaveCSS("text-align", "left");
  await expect(card).toHaveCSS("height", "30px");
  const shortHeight = await card.evaluate((element) => element.clientHeight);
  const titleFits = () =>
    card.evaluate((element) => {
      const title = element.querySelector<HTMLElement>(".planner-card-title")!;
      const style = getComputedStyle(element);
      const available = element.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom);
      return title.scrollWidth <= title.clientWidth + 1 && title.scrollHeight <= available + 1;
    });
  await expect.poll(titleFits).toBe(true);
  const bounds = await card.evaluate((element) => {
    const cardBounds = element.getBoundingClientRect(),
      titleBounds = element.querySelector(".planner-card-title")?.getBoundingClientRect();
    return titleBounds
      ? {
          cardLeft: cardBounds.left,
          cardRight: cardBounds.right,
          titleLeft: titleBounds.left,
          titleRight: titleBounds.right,
        }
      : null;
  });
  expect(bounds).not.toBeNull();
  expect(bounds!.titleLeft).toBeGreaterThanOrEqual(bounds!.cardLeft);
  expect(bounds!.titleRight).toBeLessThanOrEqual(bounds!.cardRight);

  await page.setViewportSize({ width: 1280, height: 1440 });
  await expect.poll(() => card.evaluate((element) => element.clientHeight)).toBeGreaterThan(shortHeight);
  await expect.poll(titleFits).toBe(true);
});

test("manage an epic lifecycle", async ({ vault: page }) => {
  await page
    .getByRole("navigation", { name: "Destinations", exact: true })
    .getByRole("button", { name: "Board", exact: true })
    .click();
  await page.getByRole("button", { name: "New epic" }).click();
  const epicDialog = page.getByRole("dialog", { name: "New epic" });
  await epicDialog.getByLabel("Title").fill("Coverage epic");
  await epicDialog.getByLabel("Color").fill("#2255aa");
  await epicDialog.getByRole("button", { name: "Save epic" }).click();
  const lane = page.locator(".mds-epic-lane", { hasText: "Coverage epic" });
  await expect(lane).toBeVisible();
  await lane.getByRole("button", { name: "History" }).click();
  await expect(page.getByRole("dialog", { name: "Coverage epic history" })).toBeVisible();
  await page.getByRole("button", { name: "Close epic history" }).click();

  await lane.getByRole("button", { name: "Edit" }).click();
  const editEpic = page.getByRole("dialog", { name: "Edit epic" });
  await editEpic.getByLabel("Title").fill("Coverage epic updated");
  await editEpic.getByRole("button", { name: "Save epic" }).click();
  const updatedLane = page.locator(".mds-epic-lane", { hasText: "Coverage epic updated" });
  await updatedLane.getByRole("button", { name: "Archive" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Archive" }).click();
  await page.getByLabel("Planner lifecycle view").selectOption("archived");
  const archivedLane = page.locator(".mds-epic-lane", { hasText: "Coverage epic updated" });
  await expect(archivedLane.getByRole("heading", { name: "Coverage epic updated", exact: true })).toBeVisible();
  await archivedLane.getByRole("button", { name: "Restore" }).click();
  await page.getByLabel("Planner lifecycle view").selectOption("active");
  await expect(
    page
      .locator(".mds-epic-lane", { hasText: "Coverage epic updated" })
      .getByRole("heading", { name: "Coverage epic updated", exact: true }),
  ).toBeVisible();

  await page.getByLabel("Search planner tasks").fill("release");
  await page.getByLabel("Filter by status").selectOption("new");
  await page.getByLabel("Filter by epic").selectOption("__unassigned");
});

test("create calendar events, subscriptions and work sessions", async ({ page }) => {
  await freezeCalendarTime(page);
  await openVaultByButton(page);
  await page
    .getByRole("navigation", { name: "Destinations", exact: true })
    .getByRole("button", { name: "Board", exact: true })
    .click();
  await page.getByRole("button", { name: "New task", exact: true }).click();
  await page.getByPlaceholder("What needs doing?").fill("Calendar coverage task");
  await page.getByRole("button", { name: "OK" }).click();

  await page
    .getByRole("navigation", { name: "Destinations", exact: true })
    .getByRole("button", { name: "Calendar", exact: true })
    .click();
  await expect(page.getByText("Design sync", { exact: true })).toBeVisible();
  await page.getByText("Design sync", { exact: true }).click();
  const overlay = page.getByRole("complementary", { name: "Read-only calendar event" });
  await expect(overlay.getByText("Studio 4")).toBeVisible();
  await overlay.getByRole("button", { name: "Copy this occurrence to Mosaic" }).click();

  await page.getByText("Calendars", { exact: true }).click();
  await page.getByLabel("Local events").uncheck();
  await page.getByLabel("Local events").check();
  await page.getByRole("button", { name: "Manage subscriptions…" }).click();
  const sources = page.getByRole("dialog", { name: "Calendar subscriptions" });
  await sources.getByLabel("Name").fill("Coverage calendar");
  await sources.getByLabel("Subscription URL").fill("https://example.com/coverage.ics");
  await sources.getByLabel("Refresh").selectOption("15");
  await sources.getByRole("button", { name: "Add calendar" }).click();
  await expect(sources.getByText("Coverage calendar", { exact: true })).toBeVisible();
  await sources.getByRole("button", { name: "Refresh all" }).click();
  await sources.getByRole("button", { name: "Close calendar subscriptions" }).click();

  await page.getByRole("button", { name: "New event" }).click();
  const eventEditor = page.getByRole("complementary", { name: "New event" });
  await eventEditor.getByLabel("Title").fill("Coverage planning session");
  await eventEditor.getByLabel("Description").fill("Exercise the calendar editor controls.");
  await eventEditor.getByLabel("Repeat").selectOption("daily");
  await eventEditor.getByLabel("Every").fill("2");
  await eventEditor.getByLabel("Location").fill("Studio 5");
  await eventEditor.getByLabel("Participants").fill("qa@example.com, dev@example.com");
  await eventEditor.getByRole("button", { name: "Save" }).click();

  await page.getByRole("radio", { name: "Month", exact: true }).click();
  await expect(page.getByRole("grid")).toBeVisible();
  await page.getByRole("radio", { name: "Day", exact: true }).click();
  await expect(page.locator(".planner-calendar-content.mode-day")).toBeVisible();
  await page.getByRole("radio", { name: "Week", exact: true }).click();

  const showTasks = page.getByRole("button", { name: "Show open tasks" });
  if (await showTasks.isVisible()) await showTasks.click();
  const taskButton = page.getByRole("button", { name: /Calendar coverage task/ });
  await expect(taskButton).toBeVisible();
  await taskButton.click();
  const sessionCard = page.locator(".planner-timed-item.session", { hasText: "Calendar coverage task" }).first();
  await expect(sessionCard).toBeVisible();
  await page.getByRole("button", { name: "Hide open tasks", exact: true }).click();
  await sessionCard.click();
  const sessionEditor = page.getByRole("complementary", { name: "Edit work session for Calendar coverage task" });
  await sessionEditor.getByLabel("All day").check();
  await sessionEditor.getByRole("button", { name: "Save" }).click();
});
