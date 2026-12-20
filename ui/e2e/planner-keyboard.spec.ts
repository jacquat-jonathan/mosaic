import { expect, type Locator, type Page } from "@playwright/test";
import { test } from "./calendar-clock";
import { openMockVault } from "./mock-vault";

// The Calendar and the Board without a mouse: an event is created, moved, resized and deleted, and a
// card is reordered, moved to another status and epic, and scheduled, with keys alone. The clock is
// Wednesday 4 November 2026.

/** What the planner last told screen readers. */
const said = (page: Page) => page.locator("#mosaic-planner-announcer");

/**
 * Brings the focus to `target` as Tab does. Chromium is tabbed until it gets there. WebKit on a Mac
 * leaves out buttons and other non-text stops unless a system setting says otherwise, so there the
 * stop is checked (Tab can land on it) and then focused.
 */
async function tabTo(page: Page, target: Locator, browserName: string) {
  await expect(target).toHaveJSProperty("tabIndex", 0);
  if (browserName === "chromium")
    for (let presses = 0; presses < 150; presses++) {
      if (await target.evaluate((element) => element === document.activeElement)) break;
      await page.keyboard.press("Tab");
    }
  else await target.focus();
  await expect(target).toBeFocused();
}

async function openCalendar(page: Page, mode: "week" | "month") {
  await page.addInitScript((mode) => localStorage.setItem("mosaic:planner-calendar-mode", mode), mode);
  await page.goto("/");
  await openMockVault(page);
  await page.evaluate(() => window.__mosaic.useWorkspace.getState().open("mosaic:calendar", { newTab: true }));
  const calendar = page.getByRole("main", { name: "Calendar", exact: true });
  await calendar.waitFor();
  return calendar;
}

/** Saves the event editor's new event under `title`, from the keyboard. */
async function saveNewEvent(page: Page, title: string, browserName: string) {
  const editor = page.getByRole("complementary", { name: "New event", exact: true });
  await expect(editor).toBeVisible();
  // The title has the focus when the editor opens.
  await page.keyboard.type(title);
  await tabTo(page, editor.getByRole("button", { name: "Save", exact: true }), browserName);
  await page.keyboard.press("Enter");
  await expect(editor).toHaveCount(0);
}

test("an event is created, moved, resized and deleted in Week view with the keyboard alone", async ({
  page,
  browserName,
}) => {
  const calendar = await openCalendar(page, "week");
  const grid = calendar.getByRole("grid", { name: /^Calendar, Monday, November 2 to Friday, November 6, 2026$/ });
  await expect(grid).toBeVisible();
  const cell = (day: string, hour: number | "all-day") => grid.locator(`[data-cell="${day}|${hour}"]`);
  // The grid is one stop for Tab: today at nine.
  await expect(grid.locator('[data-cell][tabindex="0"]')).toHaveCount(1);
  await tabTo(page, cell("2026-11-04", 9), browserName);
  await expect(cell("2026-11-04", 9)).toHaveAccessibleName(/^Create event Wednesday, November 4, 2026 9(:00)?\sAM$/);

  // Thursday at ten, for two hours.
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("ArrowDown");
  await expect(cell("2026-11-05", 10)).toBeFocused();
  await page.keyboard.press("Shift+ArrowDown");
  await expect(said(page)).toHaveText(/^Selected Thursday, November 5, 10:00\sAM to 12:00\sPM\.$/);
  await page.keyboard.press("Enter");
  await saveNewEvent(page, "Design review", browserName);
  // The focus is back in the grid, on the cell the event started from.
  await expect(cell("2026-11-05", 11)).toBeFocused();
  const event = grid.getByRole("button", { name: /^Design review, / });
  await expect(event).toHaveAccessibleName(/^Design review, Thursday, November 5, 10:00\sAM to 12:00\sPM$/);

  // Tab goes from the day to its events. Alt and an arrow moves the event; the focus stays on it.
  await tabTo(page, event, browserName);
  await page.keyboard.press("Alt+ArrowDown");
  await expect(said(page)).toHaveText(/^Design review moved to Thursday, November 5, 10:15\sAM to 12:15\sPM\.$/);
  await expect(event).toBeFocused();
  await page.keyboard.press("Alt+ArrowLeft");
  await expect(said(page)).toHaveText(/^Design review moved to Wednesday, November 4, 10:15\sAM to 12:15\sPM\.$/);
  await expect(event).toBeFocused();
  // Past Friday the view follows the event into the next week.
  await page.keyboard.press("Alt+ArrowRight");
  await expect(said(page)).toHaveText(/moved to Thursday, November 5, /);
  await page.keyboard.press("Alt+ArrowRight");
  await expect(said(page)).toHaveText(/moved to Friday, November 6, /);
  await page.keyboard.press("Alt+ArrowRight");
  await expect(said(page)).toHaveText(/^Design review moved to Monday, November 9, 10:15\sAM to 12:15\sPM\.$/);
  const next = calendar.getByRole("grid", { name: /^Calendar, Monday, November 9 to Friday, November 13, 2026$/ });
  await expect(next).toBeVisible();
  const moved = next.getByRole("button", { name: /^Design review, / });
  await expect(moved).toBeFocused();

  // Shift, Alt and an arrow changes when it ends.
  await page.keyboard.press("Shift+Alt+ArrowDown");
  await expect(said(page)).toHaveText(/^Design review now ends at 12:30\sPM\.$/);
  await expect(moved).toHaveAccessibleName(/^Design review, Monday, November 9, 10:15\sAM to 12:30\sPM$/);
  await page.keyboard.press("Shift+Alt+ArrowUp");
  await page.keyboard.press("Shift+Alt+ArrowUp");
  await expect(moved).toHaveAccessibleName(/^Design review, Monday, November 9, 10:15\sAM to 12:00\sPM$/);
  await expect(moved).toBeFocused();

  // Enter opens it; closing the editor comes back to it.
  await page.keyboard.press("Enter");
  const editor = page.getByRole("complementary", { name: "Edit Design review", exact: true });
  await expect(editor).toBeVisible();
  await tabTo(page, page.getByRole("button", { name: "Close event editor", exact: true }), browserName);
  await page.keyboard.press("Enter");
  await expect(editor).toHaveCount(0);
  await expect(moved).toBeFocused();

  // Delete asks first: Escape keeps the event, Enter on Delete removes it.
  await page.keyboard.press("Delete");
  const question = page.getByRole("menu", { name: "Delete Design review?", exact: true });
  await expect(question.getByRole("menuitem", { name: "Delete", exact: true })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(question).toHaveCount(0);
  await expect(moved).toBeFocused();
  await page.keyboard.press("Backspace");
  await expect(question.getByRole("menuitem", { name: "Delete", exact: true })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(moved).toHaveCount(0);
  await expect(said(page)).toHaveText("Design review deleted.");
  // The focus waits in the cell the event was in.
  await expect(next.locator('[data-cell="2026-11-09|10"]')).toBeFocused();
});

test("Month view is walked, an event is added to a day and moved by a day and a week with the keyboard alone", async ({
  page,
  browserName,
}) => {
  const calendar = await openCalendar(page, "month");
  const grid = calendar.getByRole("grid", { name: "Calendar, November 2026", exact: true });
  const day = (name: string) => calendar.getByRole("gridcell", { name, exact: true });
  await expect(grid.locator('[role="gridcell"][tabindex="0"]')).toHaveCount(1);
  await tabTo(page, day("Wednesday, November 4, 2026"), browserName);
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ArrowLeft");
  await expect(day("Tuesday, November 10, 2026")).toBeFocused();
  await page.keyboard.press("End");
  await expect(day("Friday, November 13, 2026")).toBeFocused();
  await page.keyboard.press("Home");
  await expect(day("Monday, November 9, 2026")).toBeFocused();

  // N starts an event on the focused day.
  await page.keyboard.press("n");
  await saveNewEvent(page, "Retro", browserName);
  await expect(day("Monday, November 9, 2026")).toBeFocused();
  const event = calendar.getByRole("button", { name: /^Retro, / });
  await expect(event).toHaveAccessibleName(/^Retro, Monday, November 9, 9:00\sAM to 10:00\sAM$/);

  // From the day into its event, then a day later and a week later.
  await tabTo(page, event, browserName);
  await page.keyboard.press("Alt+ArrowRight");
  await expect(said(page)).toHaveText(/^Retro moved to Tuesday, November 10, 9:00\sAM to 10:00\sAM\.$/);
  await expect(event).toBeFocused();
  await page.keyboard.press("Alt+ArrowDown");
  await expect(said(page)).toHaveText(/^Retro moved to Tuesday, November 17, 9:00\sAM to 10:00\sAM\.$/);
  await expect(event).toBeFocused();
  await expect(day("Tuesday, November 17, 2026").getByRole("button", { name: /^Retro, / })).toBeVisible();

  // Escape goes back to the day; Page Down turns to the next month and T comes back to today.
  await page.keyboard.press("Escape");
  await expect(day("Tuesday, November 17, 2026")).toBeFocused();
  await page.keyboard.press("PageDown");
  await expect(calendar.getByRole("grid", { name: "Calendar, December 2026", exact: true })).toBeVisible();
  await expect(day("Thursday, December 17, 2026")).toBeFocused();
  await page.keyboard.press("t");
  await expect(day("Wednesday, November 4, 2026")).toBeFocused();
  // Enter opens the day, as a click does.
  await page.keyboard.press("Enter");
  await expect(calendar.getByRole("radio", { name: "Day", exact: true })).toBeChecked();
});

async function openBoard(page: Page) {
  await page.setViewportSize({ width: 1600, height: 1000 });
  await page.goto("/");
  await openMockVault(page);
  await page.evaluate(async () => {
    const { mockInvoke, useWorkspace } = window.__mosaic;
    const epic = async (title: string) =>
      (
        (await mockInvoke("planner_create_epic", { input: { title, description: "", color: "#6477d4" } })) as {
          id: string;
        }
      ).id;
    const launch = await epic("Launch"),
      docs = await epic("Docs");
    for (const [title, epic_id] of [
      ["Alpha", launch],
      ["Beta", launch],
      ["Gamma", launch],
      ["Guide", docs],
    ])
      await mockInvoke("planner_create_task", {
        input: {
          epic_id,
          parent_id: null,
          title,
          description: "",
          status: "new",
          due_date: null,
          estimate_minutes: 60,
        },
      });
    await useWorkspace.getState().open("mosaic:board", { newTab: true });
  });
  const board = page.getByRole("main", { name: "Task board", exact: true });
  await board.waitFor();
  return board;
}

test("a Board card is reordered, moved to another status and epic, and scheduled with the keyboard alone", async ({
  page,
  browserName,
}) => {
  const board = await openBoard(page);
  const card = (title: string) => board.getByRole("article", { name: title, exact: true });
  const titles = () =>
    board.getByRole("article").evaluateAll((cards) => cards.map((item) => item.getAttribute("aria-label")));
  await expect(card("Guide")).toBeVisible();
  expect(await titles()).toEqual(["Alpha", "Beta", "Gamma", "Guide"]);
  // One stop for Tab in each column that has cards.
  await expect(board.locator('article[data-task-id][tabindex="0"]')).toHaveCount(2);
  await tabTo(page, card("Alpha"), browserName);
  await page.keyboard.press("ArrowDown");
  await expect(card("Beta")).toBeFocused();

  // Down within the column.
  await page.keyboard.press("Alt+ArrowDown");
  await expect(said(page)).toHaveText("Beta moved to position 3 of 3 in New.");
  await expect.poll(titles).toEqual(["Alpha", "Gamma", "Beta", "Guide"]);
  await expect(card("Beta")).toBeFocused();
  await page.keyboard.press("Alt+ArrowDown");
  await expect(said(page)).toHaveText(/^Beta is already last in New\./);
  await page.keyboard.press("Alt+ArrowUp");
  await expect(said(page)).toHaveText("Beta moved to position 2 of 3 in New.");
  await expect.poll(titles).toEqual(["Alpha", "Beta", "Gamma", "Guide"]);
  await expect(card("Beta")).toBeFocused();
  // A move made with the keyboard doesn't open the task.
  await expect(page.getByRole("complementary", { name: "Edit Beta", exact: true })).toHaveCount(0);

  // To the next status, then to the epic below.
  await page.keyboard.press("Alt+ArrowRight");
  await expect(said(page)).toHaveText("Beta moved to Blocked, position 1 of 1.");
  await expect(card("Beta")).toBeFocused();
  await page.keyboard.press("Alt+Shift+ArrowDown");
  await expect(said(page)).toHaveText("Beta moved to Docs, Blocked, position 1 of 1.");
  await expect(card("Beta")).toBeFocused();
  await expect.poll(titles).toEqual(["Alpha", "Gamma", "Guide", "Beta"]);
  // The arrows alone move the focus: left to the column before.
  await page.keyboard.press("ArrowLeft");
  await expect(card("Guide")).toBeFocused();
  await page.keyboard.press("ArrowRight");
  await expect(card("Beta")).toBeFocused();

  // S asks for the day and time that dragging the card into the calendar would point at.
  await page.keyboard.press("s");
  const dialog = page.getByRole("dialog", { name: "Schedule “Beta”", exact: true });
  await expect(dialog.getByLabel("Day", { exact: true })).toBeFocused();
  await expect(dialog.getByLabel("Day", { exact: true })).toHaveValue("2026-11-04");
  await expect(dialog.getByLabel("Start time", { exact: true })).toHaveValue("09:00");
  // Enter in a field schedules through the form's submit button, which is hidden: nothing to see, and
  // no Tab stop.
  await expect(dialog.locator('button[type="submit"]')).toBeHidden();
  await tabTo(page, dialog.getByLabel("All day", { exact: true }), browserName);
  await page.keyboard.press("Space");
  await expect(dialog.getByLabel("Start time", { exact: true })).toHaveCount(0);
  await tabTo(page, dialog.getByRole("button", { name: "Schedule", exact: true }), browserName);
  await page.keyboard.press("Enter");
  await expect(dialog).toHaveCount(0);
  await expect(said(page)).toHaveText("Scheduled “Beta” for Wednesday, November 4, all day.");
  await expect(card("Beta")).toBeFocused();

  // The same from the card's menu, at a time of day this once.
  await page.keyboard.press("Shift+F10");
  await page.getByRole("menuitem", { name: /^Schedule…/ }).focus();
  await page.keyboard.press("Enter");
  await expect(dialog.getByLabel("Day", { exact: true })).toBeFocused();
  // Enter in the field schedules, as the button does.
  await page.keyboard.press("Enter");
  await expect(dialog).toHaveCount(0);
  await expect(said(page)).toHaveText(/^Scheduled “Beta” for Wednesday, November 4, 9:00\sAM to 10:00\sAM\.$/);

  // Both work sessions are in the calendar.
  const sessions = await page.evaluate(async () => {
    const range = (await window.__mosaic.mockInvoke("planner_calendar_range", {
      from: "2026-11-01",
      to: "2026-11-30",
    })) as {
      work_sessions: { task_title: string; session: { all_day: boolean; start_value: string } }[];
    };
    return range.work_sessions.map((item) => [
      item.task_title,
      item.session.all_day,
      item.session.start_value.slice(0, 10),
    ]);
  });
  expect(sessions.sort()).toEqual([
    ["Beta", false, "2026-11-04"],
    ["Beta", true, "2026-11-04"],
  ]);
});
