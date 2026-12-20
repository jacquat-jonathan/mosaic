import { expect, type Locator, type Page } from "@playwright/test";
import { test } from "./calendar-clock";
import { openMockVault } from "./mock-vault";

// The clock is fixed on Wednesday 4 November 2026: the month grid shows every Monday of November.
const MONDAYS = [2, 9, 16, 23, 30];

async function openMonth(page: Page) {
  await page.addInitScript(() => localStorage.setItem("mosaic:planner-calendar-mode", "month"));
  await page.goto("/");
  await openMockVault(page);
  await page.evaluate(() => window.__mosaic.useWorkspace.getState().open("mosaic:calendar", { newTab: true }));
  const calendar = page.getByRole("main", { name: "Calendar", exact: true });
  await calendar.waitFor();
  return calendar;
}

/** The month cell of a day of November 2026, named in full as the calendar names it. */
const cell = (calendar: Locator, day: number) =>
  calendar.getByRole("gridcell", {
    name: new Date(2026, 10, day, 12).toLocaleDateString(undefined, {
      weekday: "long",
      day: "numeric",
      month: "long",
      year: "numeric",
    }),
    exact: true,
  });
/** An event's button, named with its title and then its time. */
const named = (title: string) => new RegExp(`^${title}, `);

/** Opens the event shown on a day and returns its editor. */
async function openEvent(page: Page, calendar: Locator, day: number, title: string) {
  await cell(calendar, day)
    .getByRole("button", { name: named(title) })
    .click();
  await expect(page.getByRole("complementary", { name: `Edit ${title}`, exact: true })).toBeVisible();
  // The editor is named after its title field: find it whatever is typed there.
  return page.getByRole("complementary", { name: /^Edit / });
}

test("this and following events are edited and deleted as a new series", async ({ page }) => {
  const calendar = await openMonth(page);

  // A weekly event on Mondays at 09:00, from 2 November.
  await calendar.getByRole("button", { name: "New event", exact: true }).click();
  const created = page.getByRole("complementary", { name: "New event", exact: true });
  await created.getByLabel("Title", { exact: true }).fill("Weekly sync");
  await created.getByLabel("Start day", { exact: true }).fill("02/11/2026");
  await created.getByLabel("End day", { exact: true }).fill("02/11/2026");
  await created.getByLabel("Start time", { exact: true }).fill("09:00");
  await created.getByLabel("End time", { exact: true }).fill("09:30");
  await created.getByRole("combobox", { name: "Repeat", exact: true }).selectOption("weekly");
  await created.getByRole("button", { name: "Save", exact: true }).click();
  await expect(created).toHaveCount(0);
  for (const day of MONDAYS)
    await expect(cell(calendar, day).getByRole("button", { name: named("Weekly sync") })).toBeVisible();

  // The third occurrence and every later one move to the afternoon. The choice sits between
  // "This occurrence" and "Entire series" and is reached from the keyboard.
  let editor = await openEvent(page, calendar, 16, "Weekly sync");
  const scope = editor.getByRole("group", { name: "Edit", exact: true });
  await expect(scope.getByRole("radio")).toHaveCount(3);
  await expect(scope.locator("label")).toHaveText(["This occurrence", "This and following events", "Entire series"]);
  await scope.getByRole("radio", { name: "This occurrence", exact: true }).focus();
  await page.keyboard.press("ArrowDown");
  await expect(scope.getByRole("radio", { name: "This and following events", exact: true })).toBeChecked();
  await expect(editor.getByLabel("Start day", { exact: true })).toHaveValue("16/11/2026");
  await editor.getByLabel("Title", { exact: true }).fill("Afternoon sync");
  await editor.getByLabel("Start time", { exact: true }).fill("14:00");
  await editor.getByLabel("End time", { exact: true }).fill("14:30");
  await editor.getByRole("button", { name: "Save", exact: true }).click();
  await expect(editor).toHaveCount(0);

  // Both series are drawn at once: the first two keep the old time, the others have the new one.
  for (const day of MONDAYS) {
    const [title, time] = day < 16 ? ["Weekly sync", "09:00"] : ["Afternoon sync", "14:00"];
    await expect(cell(calendar, day).getByRole("button")).toHaveText([title]);
    editor = await openEvent(page, calendar, day, title);
    await expect(editor.getByLabel("Start time", { exact: true })).toHaveValue(time);
    await page.getByRole("button", { name: "Close event editor", exact: true }).click();
    await expect(editor).toHaveCount(0);
  }
  // The earlier events ended as their own series: its repeat now stops on 9 November.
  editor = await openEvent(page, calendar, 9, "Weekly sync");
  await editor.getByRole("radio", { name: "Entire series", exact: true }).check();
  await expect(editor.getByLabel("Repeat until", { exact: true })).toHaveValue("2026-11-09");
  await page.getByRole("button", { name: "Close event editor", exact: true }).click();
  await page.getByRole("button", { name: "Discard changes", exact: true }).click();
  await expect(editor).toHaveCount(0);

  // Deleting a later one and those after it only ends the new series.
  editor = await openEvent(page, calendar, 30, "Afternoon sync");
  await editor.getByRole("radio", { name: "This and following events", exact: true }).check();
  await editor.getByRole("button", { name: "Delete this and following", exact: true }).click();
  await expect(editor).toHaveCount(0);
  await expect(cell(calendar, 30).getByRole("button")).toHaveCount(0);
  for (const day of [16, 23])
    await expect(cell(calendar, day).getByRole("button", { name: named("Afternoon sync") })).toBeVisible();
  for (const day of [2, 9])
    await expect(cell(calendar, day).getByRole("button", { name: named("Weekly sync") })).toBeVisible();
  await calendar.getByRole("button", { name: "Next period", exact: true }).click();
  await expect(calendar.getByRole("gridcell").first()).toBeVisible();
  await expect(calendar.getByRole("button", { name: /^(Weekly|Afternoon) sync, / })).toHaveCount(0);
});
