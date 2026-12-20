import { expect, type Locator, type Page } from "@playwright/test";
import { test } from "./calendar-clock";
import { openMockVault } from "./mock-vault";

// Calendar accounts against the mock's calendar servers (ui/src/ipc/mock/calendarSync.ts). The
// clock is fixed on Wednesday 4 November 2026; the mock's server dates its events from then.
const PASSWORD = "app-password-for-the-test";

async function open(page: Page) {
  await page.addInitScript(() => localStorage.setItem("mosaic:planner-calendar-mode", "month"));
  await page.goto("/");
  await openMockVault(page);
}

/** Settings › Calendar accounts, opened as a person does. */
async function openAccounts(page: Page) {
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page
    .getByRole("navigation", { name: "Settings sections", exact: true })
    .getByRole("button", { name: "Calendar accounts", exact: true })
    .click();
  const section = page.getByRole("group", { name: "Calendar accounts", exact: true });
  await expect(section.getByRole("button", { name: "Add account…", exact: true })).toBeEnabled();
  return section;
}

async function openCalendar(page: Page) {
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

/** An account with its "Personal" calendar synced, set up through the mock's commands. */
async function connectedAccount(page: Page) {
  return page.evaluate(async (password) => {
    const { mockInvoke } = window.__mosaic;
    const account = await mockInvoke<{ id: string; calendars: { id: string; name: string }[] }>(
      "calendar_sync_connect_caldav",
      { name: "iCloud", server: "https://caldav.icloud.com", username: "ada@example.com", password, timezone: "UTC" },
    );
    const personal = account.calendars.find((calendar) => calendar.name === "Personal")!;
    await mockInvoke("calendar_sync_set_calendar", { calendarId: personal.id, enabled: true, readOnly: null });
    return { account: account.id, personal: personal.id };
  }, PASSWORD);
}

/** What every field of the page holds now: a typed value is not in the markup `page.content()` returns. */
const fieldValues = (page: Page) =>
  page.evaluate(() =>
    [...document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>("input, textarea")]
      .map((field) => field.value)
      .join("\n"),
  );

const trashed = (page: Page) =>
  page.evaluate(async () => {
    const events = await window.__mosaic.mockInvoke<{ title: string; trashed_at: string | null }[]>("planner_events", {
      includeArchived: true,
      includeTrashed: true,
    });
    return events.filter((event) => event.trashed_at).map((event) => event.title);
  });

test("an account is added, previewed, synced, and its events show in the Calendar", async ({ page }) => {
  await open(page);
  const section = await openAccounts(page);
  await expect(section.getByText("No calendar account is connected to this vault.")).toBeVisible();

  // The kind of account: the first choice has the focus, and Enter takes it.
  await section.getByRole("button", { name: "Add account…", exact: true }).click();
  const kinds = page.getByRole("dialog", { name: "Add a calendar account", exact: true });
  await expect(kinds.getByRole("button", { name: /^CalDAV/ })).toBeFocused();
  await expect(kinds.getByRole("button", { name: /^Google/ })).toBeVisible();
  await page.keyboard.press("Enter");

  const form = page.getByRole("dialog", { name: "Connect a CalDAV account", exact: true });
  await expect(form.getByLabel("Service", { exact: true })).toHaveValue("icloud");
  await expect(form.getByLabel("Server address", { exact: true })).toHaveValue("https://caldav.icloud.com");
  await expect(form.getByText(/An app-specific password/)).toBeVisible();
  const connect = form.getByRole("button", { name: "Connect", exact: true });
  await expect(connect).toBeDisabled();
  await form.getByLabel("User name", { exact: true }).fill("ada@example.com");
  const password = form.getByLabel("App password", { exact: true });
  await expect(password).toHaveAttribute("type", "password");

  // A password that was typed and left behind is not there on the way back in: by Back, and
  // by giving the dialog up and opening it again.
  await password.fill(PASSWORD);
  expect(await fieldValues(page)).toContain(PASSWORD);
  await form.getByRole("button", { name: "Back", exact: true }).click();
  expect(await fieldValues(page)).not.toContain(PASSWORD);
  await kinds.getByRole("button", { name: /^CalDAV/ }).click();
  await expect(password).toHaveValue("");
  await password.fill(PASSWORD);
  await form.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  expect(await fieldValues(page)).not.toContain(PASSWORD);
  await section.getByRole("button", { name: "Add account…", exact: true }).click();
  await kinds.getByRole("button", { name: /^CalDAV/ }).click();
  await expect(password).toHaveValue("");
  await form.getByLabel("User name", { exact: true }).fill("ada@example.com");

  // A refused password is said in a sentence, and the field is empty again.
  await password.fill("wrong");
  await connect.click();
  await expect(form.getByRole("alert")).toHaveText("The calendar server refused the sign-in.");
  await expect(password).toHaveValue("");

  // The form is sent from the keyboard.
  await password.fill(PASSWORD);
  await password.press("Enter");

  // Nothing is imported yet: this is what a first sync would bring in.
  const choose = page.getByRole("dialog", { name: "Choose calendars to sync", exact: true });
  await expect(choose.getByText(/Nothing has been imported yet/)).toBeVisible();
  const calendars = choose.getByRole("list", { name: "Calendars of the account", exact: true });
  await expect(calendars.getByText("3 events would be added to Mosaic.")).toBeVisible();
  await expect(calendars.getByText("Lunch with Sam")).toBeVisible();
  await expect(calendars.getByText("Sprint planning")).toBeVisible();
  await expect(calendars.getByText(/read-only: this account can't change it/)).toBeVisible();
  expect(await page.evaluate(() => window.__mosaic.mockInvoke<unknown[]>("calendar_sync_event_infos", {}))).toEqual([]);
  await expect(choose.getByRole("button", { name: /^Sync/ })).toBeDisabled();
  await calendars.getByRole("checkbox", { name: /^Personal/ }).check();
  await calendars.getByRole("checkbox", { name: /^Work/ }).check();
  await choose.getByRole("button", { name: "Sync 2 calendars", exact: true }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);

  // The account's and each calendar's state, in words.
  const account = section.getByRole("article", { name: "ada@example.com", exact: true });
  await expect(account.getByText("Up to date", { exact: true })).toBeVisible();
  await expect(account.getByText(/^Last synced /)).toBeVisible();
  await expect(account.getByText(/^3 events · synced /)).toBeVisible();
  await expect(account.getByText(/^2 events · synced /)).toBeVisible();
  await expect(account.getByText("Not synced.", { exact: true })).toBeVisible();
  await expect(account.getByRole("switch", { name: "Sync Personal", exact: true })).toBeChecked();
  await expect(account.getByRole("switch", { name: "Sync Holidays", exact: true })).not.toBeChecked();
  await expect(account.getByRole("button", { name: "Sync now", exact: true })).toBeEnabled();

  // The password went to the backend once: it is not in the page or in what the browser stores.
  expect(await page.content()).not.toContain(PASSWORD);
  expect(await fieldValues(page)).not.toContain(PASSWORD);
  expect(
    await page.evaluate(() => JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage })),
  ).not.toContain(PASSWORD);

  // The styles came with the section: the account is a bordered card, and the section adds no page scroll.
  await expect(account).toHaveCSS("border-top-style", "solid");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

  // The Calendar shows what came in.
  const calendar = await openCalendar(page);
  await expect(cell(calendar, 5).getByRole("button", { name: named("Dentist") })).toBeVisible();
  await expect(cell(calendar, 9).getByRole("button", { name: named("Trip to Lisbon") })).toBeVisible();

  // An event someone else organizes opens read-only, with the reason and nothing to save.
  await cell(calendar, 5)
    .getByRole("button", { name: named("Sprint planning") })
    .click();
  const readOnly = page.getByRole("complementary", { name: "Edit Sprint planning", exact: true });
  await expect(readOnly.getByText("This event can't be changed here because someone else organizes it.")).toBeVisible();
  await expect(readOnly.getByLabel("Title", { exact: true })).toBeDisabled();
  await expect(readOnly.getByRole("combobox", { name: "Calendar", exact: true })).toBeDisabled();
  await expect(readOnly.getByRole("combobox", { name: "Calendar", exact: true }).locator("option:checked")).toHaveText(
    "Work (ada@example.com)",
  );
  await expect(readOnly.getByRole("button", { name: "Save", exact: true })).toHaveCount(0);
  await expect(readOnly.getByRole("button", { name: "Archive", exact: true })).toHaveCount(0);
  await readOnly.getByRole("button", { name: "Close", exact: true }).click();
  await expect(readOnly).toHaveCount(0);

  // A new event goes into a synced calendar when one is chosen for it.
  await calendar.getByRole("button", { name: "New event", exact: true }).click();
  const created = page.getByRole("complementary", { name: "New event", exact: true });
  await created.getByLabel("Title", { exact: true }).fill("Walk");
  await created.getByLabel("Start day", { exact: true }).fill("06/11/2026");
  await created.getByLabel("End day", { exact: true }).fill("06/11/2026");
  const picker = created.getByRole("combobox", { name: "Calendar", exact: true });
  await expect(picker.locator("option")).toHaveText([
    "Mosaic only (not synced)",
    "Personal (ada@example.com)",
    "Work (ada@example.com)",
  ]);
  await picker.selectOption({ label: "Personal (ada@example.com)" });
  await expect(
    created.getByText("Saved here first, then sent to the calendar account at the next sync."),
  ).toBeVisible();
  await created.getByRole("button", { name: "Save", exact: true }).click();
  await expect(created).toHaveCount(0);
  await cell(calendar, 6)
    .getByRole("button", { name: named("Walk") })
    .click();
  const walk = page.getByRole("complementary", { name: "Edit Walk", exact: true });
  await expect(walk.getByText("Synced. A change made in Mosaic is waiting to be sent.")).toBeVisible();
  await expect(walk.getByRole("combobox", { name: "Calendar", exact: true })).toBeDisabled();
  await walk.getByRole("button", { name: "Close event editor", exact: true }).click();

  // "Sync now" sends it.
  await openAccounts(page);
  await account.getByRole("button", { name: "Sync now", exact: true }).click();
  await expect(account.getByText(/^4 events · synced /)).toBeVisible();
  await section.getByRole("button", { name: "Show recent activity", exact: true }).click();
  await expect(section.getByRole("list", { name: "Recent sync activity", exact: true })).toContainText(
    "Added to the account: Walk",
  );
});

test("a sync that would delete a calendar's events stops, and keeping them is the default", async ({ page }) => {
  await open(page);
  await connectedAccount(page);
  // The server loses every event of the calendar; the next pass holds the deletions back.
  await page.evaluate(async () => {
    const { mockInvoke } = window.__mosaic;
    await mockInvoke("mock_calendar_sync", { op: "server_removes", calendar: "Personal", count: 3 });
    await mockInvoke("calendar_sync_now", { accountId: null });
  });
  expect(await trashed(page)).toEqual([]);

  // The Calendar says that something waits, and leads to the place where it is decided.
  const calendar = await openCalendar(page);
  await expect(cell(calendar, 5).getByRole("button", { name: named("Dentist") })).toBeVisible();
  const waiting = calendar.getByText(
    "Sync of “Personal” stopped before deleting 3 events. Nothing is deleted until you decide.",
  );
  await expect(waiting).toBeVisible();
  await calendar.getByRole("button", { name: "Open Calendar accounts", exact: true }).click();

  const section = page.getByRole("group", { name: "Calendar accounts", exact: true });
  const account = section.getByRole("article", { name: "iCloud", exact: true });
  await expect(account.getByText("Waiting for you", { exact: true })).toBeVisible();
  await expect(account.getByText("Up to date", { exact: true })).toHaveCount(0);
  await expect(account.getByText("Waiting for you: deletions are held back.")).toBeVisible();
  await expect(
    account.getByText(
      "The calendar account no longer has 3 of the 3 events in “Personal”. Syncing would move them to Mosaic's Trash. Nothing was deleted.",
    ),
  ).toBeVisible();

  // How many, from which calendar, in which direction; the default action keeps the events.
  const review = account.getByRole("button", { name: "Review…", exact: true });
  await review.click();
  const dialog = page.getByRole("dialog", { name: "3 events would be deleted", exact: true });
  await expect(dialog).toContainText(
    "The calendar account no longer has 3 of the 3 events in “Personal”. Syncing would move them to Mosaic's Trash.",
  );
  await expect(
    dialog.getByRole("list", { name: "Events that would be deleted", exact: true }).getByRole("listitem"),
  ).toHaveText(["Dentist", "Lunch with Sam", "Trip to Lisbon"]);
  const keep = dialog.getByRole("button", { name: "Keep the events", exact: true });
  await expect(keep).toBeFocused();

  await expect(dialog.getByRole("button", { name: "Move 3 events to Trash", exact: true })).toBeVisible();
  await page.keyboard.press("Enter");
  await expect(dialog).toHaveCount(0);
  await expect(review).toBeFocused();
  expect(await trashed(page)).toEqual([]);

  // Escape keeps them too, and another pass still deletes nothing.
  await review.click();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await account.getByRole("button", { name: "Sync now", exact: true }).click();
  await expect(review).toBeVisible();
  expect(await trashed(page)).toEqual([]);

  // Only the explicit choice deletes.
  await review.click();
  await dialog.getByRole("button", { name: "Move 3 events to Trash", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(review).toHaveCount(0);
  // "Review…" went with the deletions: focus is on the account's card.
  await expect(account.getByRole("heading", { name: "iCloud", exact: true })).toBeFocused();
  await expect(account.getByText(/^0 events · synced /)).toBeVisible();
  expect((await trashed(page)).sort()).toEqual(["Dentist", "Lunch with Sam", "Trip to Lisbon"]);
});

test("every event a held deletion would remove is in sight while it can be confirmed", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 640 });
  await open(page);
  await connectedAccount(page);
  // A calendar of 33 events that the server empties: 20 titles and "and 13 more".
  await page.evaluate(async () => {
    const { mockInvoke } = window.__mosaic;
    await mockInvoke("mock_calendar_sync", { op: "server_adds", calendar: "Personal", count: 30, title: "Class" });
    await mockInvoke("calendar_sync_now", { accountId: null });
    await mockInvoke("mock_calendar_sync", { op: "server_removes", calendar: "Personal", count: 33 });
    await mockInvoke("calendar_sync_now", { accountId: null });
  });
  const section = await openAccounts(page);
  await section.getByRole("button", { name: "Review…", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "33 events would be deleted", exact: true });
  const confirm = dialog.getByRole("button", { name: "Move 33 events to Trash", exact: true });
  await expect(confirm).toBeVisible();
  const list = dialog.getByRole("list", { name: "Events that would be deleted", exact: true });
  await expect(list.getByRole("listitem")).toHaveCount(21);
  await expect(list.getByRole("listitem").last()).toHaveText("and 13 more");
  // Nothing of the list is folded away or in a scrolling box of its own: it is part of the
  // dialog's body, and the body scrolls to each item.
  expect(await list.evaluate((node) => !node.closest("details") && node.parentElement?.className)).toBe(
    "mds-dialog-body",
  );
  expect(await list.evaluate((node) => getComputedStyle(node).overflowY)).toBe("visible");
  for (const item of await list.getByRole("listitem").all()) {
    await item.scrollIntoViewIfNeeded();
    await expect(item).toBeInViewport();
  }
  await expect(confirm).toBeVisible();
});
