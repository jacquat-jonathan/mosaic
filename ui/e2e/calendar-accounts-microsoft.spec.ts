import { expect, type Locator, type Page } from "@playwright/test";
import { test } from "./calendar-clock";
import { openMockVault } from "./mock-vault";

// Outlook / Microsoft 365 accounts against the mock's Microsoft (ui/src/ipc/mock/calendarSync.ts):
// no browser opens and nothing reaches Microsoft. The clock is fixed on Wednesday 4 November 2026;
// the mock's server dates its events from then.

/** Obviously not a real app registration. */
const CLIENT_ID = "00000000-0000-4000-8000-0000000e2e01";
const READ_ONLY_NOTE =
  /^Outlook calendars start read-only in Mosaic\. Mosaic's Outlook support has not yet been checked/;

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
const named = (title: string) => new RegExp(`^${title}, `);

/** The registration form, reached from "Add account…". */
async function outlookForm(page: Page, section: Locator) {
  await section.getByRole("button", { name: "Add account…", exact: true }).click();
  const kinds = page.getByRole("dialog", { name: "Add a calendar account", exact: true });
  await kinds.getByRole("button", { name: /^Outlook \/ Microsoft 365/ }).click();
  const form = page.getByRole("dialog", { name: "Sign in with Microsoft", exact: true });
  await expect(form.getByLabel("Application (client) ID", { exact: true })).toBeFocused();
  return form;
}

/** An Outlook account with "Calendar" switched on as the setup does it: read-only in Mosaic. */
async function connectedOutlook(page: Page) {
  return page.evaluate(async (clientId) => {
    const { mockInvoke } = window.__mosaic;
    await mockInvoke("calendar_sync_save_microsoft_client", { clientId, tenant: "common" });
    const account = await mockInvoke<{ id: string; calendars: { id: string; name: string }[] }>(
      "calendar_sync_sign_in_microsoft",
      { name: "Outlook", timezone: "UTC" },
    );
    const calendar = account.calendars.find((item) => item.name === "Calendar")!;
    await mockInvoke("calendar_sync_set_calendar", { calendarId: calendar.id, enabled: true, readOnly: true });
    return { account: account.id, calendar: calendar.id };
  }, CLIENT_ID);
}

test("an Outlook account is added, previewed and synced read-only, and its events show in the Calendar", async ({
  page,
}) => {
  await open(page);
  const section = await openAccounts(page);
  const form = await outlookForm(page, section);
  await expect(form.getByText(/Mobile and desktop applications/)).toBeVisible();
  await expect(form.locator('input[type="password"], input[type="email"]')).toHaveCount(0);
  const signIn = form.getByRole("button", { name: "Sign in with Microsoft", exact: true });
  await expect(signIn).toBeDisabled();
  await form.getByLabel("Application (client) ID", { exact: true }).fill(CLIENT_ID);
  await expect(form.getByLabel("Work, school and personal accounts (common)", { exact: true })).toBeChecked();

  // The wait for the browser says what an organisation's admin approval page means.
  await page.evaluate(() => window.__mosaic.mockInvoke("mock_calendar_sync", { op: "hold_sign_in" }));
  await signIn.click();
  const waiting = page.getByRole("dialog", { name: "Waiting for your browser", exact: true });
  await expect(waiting.getByRole("status")).toContainText(
    "If Microsoft says “Need admin approval”, your organisation's administrator has to approve the app first; Mosaic can't get past that page. Cancel ends the wait.",
  );
  await page.evaluate(() => window.__mosaic.mockInvoke("mock_calendar_sync", { op: "finish_sign_in" }));

  // Nothing is imported yet; what is switched on starts read-only in Mosaic.
  const choose = page.getByRole("dialog", { name: "Choose calendars to sync", exact: true });
  await expect(choose.getByText(READ_ONLY_NOTE)).toBeVisible();
  const calendars = choose.getByRole("list", { name: "Calendars of the account", exact: true });
  await expect(calendars.getByText("Dentist")).toBeVisible();
  await expect(calendars.getByText(/read-only: this account can't change it/)).toBeVisible();
  await calendars.getByRole("checkbox", { name: /^Calendar/ }).check();
  await choose.getByRole("button", { name: "Sync 1 calendar", exact: true }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);

  const account = section.getByRole("article", { name: "Outlook", exact: true });
  await expect(account.getByText("Outlook / Microsoft 365 · ada@contoso.example", { exact: true })).toBeVisible();
  await expect(account.getByText("Up to date", { exact: true })).toBeVisible();
  await expect(account.getByRole("switch", { name: "Sync Calendar", exact: true })).toBeChecked();
  await expect(account.getByRole("checkbox", { name: /Read-only in Mosaic/ })).toBeChecked();
  await expect(account.getByText(READ_ONLY_NOTE)).toBeVisible();
  await expect(section.getByRole("region", { name: "Microsoft app registration", exact: true })).toContainText(
    CLIENT_ID,
  );

  // The Calendar shows what came in; read-only in Mosaic, with the reason.
  const calendar = await openCalendar(page);
  await cell(calendar, 5)
    .getByRole("button", { name: named("Dentist") })
    .click();
  const dentist = page.getByRole("complementary", { name: "Edit Dentist", exact: true });
  await expect(dentist.getByText(/its calendar is set to read-only in Mosaic/)).toBeVisible();
  await expect(dentist.getByLabel("Title", { exact: true })).toBeDisabled();
});

test("an organisation whose administrator hasn't approved the app: the sign-in says so and connects nothing", async ({
  page,
}) => {
  await open(page);
  const section = await openAccounts(page);
  const form = await outlookForm(page, section);
  await form.getByLabel("Application (client) ID", { exact: true }).fill(CLIENT_ID);
  await form.getByLabel("Work or school accounts (organizations)", { exact: true }).check();
  await page.evaluate(() => window.__mosaic.mockInvoke("mock_calendar_sync", { op: "admin_approval" }));
  await form.getByRole("button", { name: "Sign in with Microsoft", exact: true }).click();
  await expect(form.getByRole("alert")).toHaveText(
    "Your organisation's administrator has to approve this app before you can sign in (AADSTS65001). Ask them to grant admin consent for your app registration.",
  );
  await form.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(section.getByText("No calendar account is connected to this vault.")).toBeVisible();
});

test("switching an Outlook calendar on from its card leaves it read-only in Mosaic, with the note", async ({
  page,
}) => {
  await open(page);
  await page.evaluate(async (clientId) => {
    const { mockInvoke } = window.__mosaic;
    await mockInvoke("calendar_sync_save_microsoft_client", { clientId, tenant: "consumers" });
    await mockInvoke("calendar_sync_sign_in_microsoft", { name: "Outlook", timezone: "UTC" });
  }, CLIENT_ID);
  const section = await openAccounts(page);
  const account = section.getByRole("article", { name: "Outlook", exact: true });
  await account.getByRole("switch", { name: "Sync Calendar", exact: true }).click();
  const ask = page.getByRole("dialog", { name: "Sync “Calendar”?", exact: true });
  await expect(ask.getByText(READ_ONLY_NOTE)).toBeVisible();
  await ask.getByRole("button", { name: "Switch on and sync", exact: true }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(account.getByRole("checkbox", { name: /Read-only in Mosaic/ })).toBeChecked();
  await expect(account.getByText(READ_ONLY_NOTE)).toBeVisible();
});

test("a series whose times Outlook would break opens with its time fields disabled", async ({ page }) => {
  await open(page);
  const { calendar: calendarId } = await connectedOutlook(page);
  // After the first-run checks the owner makes the calendar writable; then the series is marked.
  await page.evaluate(async (id) => {
    const { mockInvoke } = window.__mosaic;
    await mockInvoke("calendar_sync_set_calendar", { calendarId: id, enabled: null, readOnly: false });
    const events = await mockInvoke<{ id: string; title: string }[]>("planner_events", {
      includeArchived: false,
      includeTrashed: false,
    });
    const dentist = events.find((event) => event.title === "Dentist")!;
    await mockInvoke("mock_calendar_sync", { op: "times_fixed", event_id: dentist.id });
  }, calendarId);
  const calendar = await openCalendar(page);
  await cell(calendar, 5)
    .getByRole("button", { name: named("Dentist") })
    .click();
  const editor = page.getByRole("complementary", { name: "Edit Dentist", exact: true });
  await expect(
    editor.getByText(/^The times and repetition of this series can't be changed here because/),
  ).toBeVisible();
  await expect(editor.getByLabel("Start time", { exact: true })).toBeDisabled();
  await expect(editor.getByLabel("Title", { exact: true })).toBeEnabled();
});

test("removing an Outlook account says that Microsoft keeps the access, and where to end it", async ({ page }) => {
  await open(page);
  await connectedOutlook(page);
  const section = await openAccounts(page);
  const account = section.getByRole("article", { name: "Outlook", exact: true });
  await account.getByRole("button", { name: "More", exact: true }).click();
  await page.getByRole("menuitem", { name: "Remove account…", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Remove Outlook?", exact: true });
  await expect(dialog.getByText(/Microsoft has no way for an app to end its own access/)).toBeVisible();
  await dialog.getByRole("button", { name: "Remove account", exact: true }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(
    section.getByText(
      "Mosaic forgot its sign-in. Microsoft has no way for an app to end its own access; to remove it, use your Microsoft account's privacy page (personal accounts) or My Apps (work or school)",
    ),
  ).toBeVisible();
  await expect(section.getByText("No calendar account is connected to this vault.")).toBeVisible();
  // With no account left, the registration can be forgotten.
  await section.getByRole("button", { name: "Forget this registration", exact: true }).click();
  await expect(section.getByRole("region", { name: "Microsoft app registration", exact: true })).toHaveCount(0);
});
