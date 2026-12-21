import { expect, test, type Page } from "@playwright/test";
import { checkA11y } from "./a11y";
import { freezeCalendarTime } from "./calendar-clock";
import { openMockVault } from "./mock-vault";

// Accessibility scan of the app's main screens and dialogs with axe (Chrome only: the webkit project
// ignores this file). Each test loads the mock vault and scans one state, or a few quick ones.

const NOTE = `---
title: Accessibility sample
tags: [sample]
---
# Heading
Text with **bold**, a [[Ideas]] link, #tag and a footnote.[^1]

> [!info] Info
> Body

- [ ] open task
- [x] done task

| a | b |
|---|---|
| 1 | 2 |

\`\`\`js
const answer = 42;
\`\`\`

![[Docs/page.html]]

[^1]: The footnote.
`;

async function start(page: Page) {
  await page.emulateMedia({ colorScheme: "light", reducedMotion: "reduce" });
  await page.goto("/");
  await openMockVault(page);
}

type Action = "switcher" | "palette" | "settings" | "history" | "chat";

/** Opens a surface through the dev server's own modules (the mock app only). */
function ui(page: Page, action: Action, arg = "") {
  return page.evaluate(
    async ([action, arg]) => {
      const uiPath = "/src/state/ui.ts";
      const commandsPath = "/src/commands.ts";
      const { useUi } = await import(/* @vite-ignore */ uiPath);
      const state = useUi.getState();
      if (action === "switcher") state.setSwitcher(true);
      else if (action === "settings") state.openSettings(arg);
      else if (action === "history") state.openHistory(arg);
      else if (action === "chat") state.showChat();
      else (await import(/* @vite-ignore */ commandsPath)).openPalette();
    },
    [action, arg] as const,
  );
}

const write = (page: Page, path: string, content: string) =>
  page.evaluate(
    ([p, c]) => window.__mosaic.mockInvoke("write_file", { path: p, content: c, expectedHash: null, root: null }),
    [path, content],
  );

async function closeDialog(page: Page) {
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
}

test("welcome screen", async ({ page }, info) => {
  await page.emulateMedia({ colorScheme: "light", reducedMotion: "reduce" });
  await page.goto("/");
  await expect(page.getByRole("button", { name: "Open folder…", exact: true })).toBeEnabled();
  await checkA11y(page, info, "welcome");
});

/** Opens the sample note in a tab. */
async function openNote(page: Page) {
  await start(page);
  await write(page, "Sample.md", NOTE);
  await page.evaluate(() => window.__mosaic.useWorkspace.getState().open("Sample.md", { newTab: true }));
  await expect(page.locator(".cm-content")).toContainText("Heading");
}

// One test per state from here on: each scans three times (once to gate, twice for layout), and a
// group of them in one test would not fit the default timeout on CI.
test("editor: live preview", async ({ page }, info) => {
  await openNote(page);
  await checkA11y(page, info, "editor-live");
});

test("editor: a selection with its toolbar", async ({ page }, info) => {
  await openNote(page);
  await page.locator(".cm-content").getByText("bold").dblclick();
  await expect(page.getByRole("toolbar", { name: "Format text" }).first()).toBeVisible();
  await checkA11y(page, info, "editor-selection");
});

test("file tree", async ({ page }, info) => {
  await start(page);
  const projects = page.locator('.tree-row[data-path="Projects"]');
  await projects.click({ button: "right" });
  await page
    .getByRole("menu")
    .first()
    .getByRole("menuitem", { name: /^Color/ })
    .hover();
  await page.getByRole("menuitemcheckbox", { name: "Purple", exact: true }).click();
  await expect(projects).toHaveAttribute("data-folder-color", "purple");
  await checkA11y(page, info, "tree-colors");
  await projects.click({ button: "right" });
  await expect(page.getByRole("menu").first()).toBeVisible();
  await checkA11y(page, info, "tree-menu");
  await page
    .getByRole("menu")
    .first()
    .getByRole("menuitem", { name: /^Rename/ })
    .click();
  await expect(page.locator(".tree-row input, .tree-rename input, input.tree-rename").first()).toBeFocused();
  await checkA11y(page, info, "tree-rename");
});

test("find", async ({ page }, info) => {
  await start(page);
  await page.getByRole("tab", { name: "Find", exact: true }).click();
  const panel = page.getByRole("group", { name: "Note search", exact: true });
  await panel.getByRole("textbox", { name: "Search notes", exact: true }).fill("Welcome");
  await expect(panel.getByRole("listitem").first()).toBeVisible();
  await checkA11y(page, info, "search");
  await ui(page, "switcher");
  await expect(page.getByRole("dialog", { name: "Quick switcher", exact: true })).toBeVisible();
  await checkA11y(page, info, "quick-switcher");
  await closeDialog(page);
  await ui(page, "palette");
  await expect(page.getByPlaceholder("Type a command…")).toBeVisible();
  await checkA11y(page, info, "command-palette");
});

async function openCalendar(page: Page, route: string) {
  await freezeCalendarTime(page);
  await start(page);
  await page.evaluate(async (route) => {
    const mock = window.__mosaic;
    const start = new Date();
    start.setHours(9, 0, 0, 0);
    const end = new Date(start);
    end.setHours(10);
    await mock.mockInvoke("planner_create_event", {
      input: {
        title: "Calendar demo",
        description: "",
        location: "",
        meeting_url: null,
        participants: [],
        epic_id: null,
        color: "#6477d4",
        all_day: false,
        start_value: start.toISOString(),
        end_value: end.toISOString(),
        timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        recurrence_rule: null,
      },
    });
    const task = await mock.mockInvoke<{ id: string }>("planner_create_task", {
      input: {
        epic_id: null,
        parent_id: null,
        title: "Session demo",
        description: "",
        status: "new",
        due_date: null,
        estimate_minutes: 60,
      },
    });
    const later = new Date(start);
    later.setHours(13);
    const after = new Date(later);
    after.setHours(14);
    await mock.mockInvoke("planner_create_work_session", {
      input: {
        task_id: task.id,
        all_day: false,
        start_value: later.toISOString(),
        end_value: after.toISOString(),
        timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      },
    });
    await mock.useWorkspace.getState().open(`mosaic:${route}`, { newTab: true });
  }, route);
  const calendar = page.getByRole("main", { name: "Calendar", exact: true });
  await calendar.waitFor();
  return calendar;
}

/** The Week view with its event. */
async function openWeek(page: Page) {
  const calendar = await openCalendar(page, "week");
  await expect(calendar.locator(".planner-timed-item.event", { hasText: "Calendar demo" })).toBeVisible();
  return calendar;
}

test("calendar: week", async ({ page }, info) => {
  await openWeek(page);
  await checkA11y(page, info, "calendar-week");
});

test("calendar: event editor", async ({ page }, info) => {
  const calendar = await openWeek(page);
  await calendar.getByRole("button", { name: /^Calendar demo, / }).press("Enter");
  await expect(page.getByRole("complementary", { name: "Edit Calendar demo", exact: true })).toBeVisible();
  await checkA11y(page, info, "event-editor");
});

test("calendar: work session editor", async ({ page }, info) => {
  const calendar = await openWeek(page);
  await calendar.locator(".planner-timed-item.session").press("Enter");
  const session = page.getByRole("complementary", { name: "Edit work session for Session demo", exact: true });
  await expect(session).toBeVisible();
  await checkA11y(page, info, "work-session-editor");
});

test("calendar: month", async ({ page }, info) => {
  const calendar = await openWeek(page);
  await calendar.getByRole("radio", { name: "Month", exact: true }).click();
  await expect(calendar.locator(".planner-month")).toBeVisible();
  await checkA11y(page, info, "calendar-month");
});

test("calendar: subscriptions", async ({ page }, info) => {
  const calendar = await openWeek(page);
  await calendar.locator(".calendar-chooser summary").click();
  await page.getByRole("button", { name: "Manage subscriptions…", exact: true }).click();
  await expect(page.getByRole("dialog", { name: "Calendar subscriptions", exact: true })).toBeVisible();
  await checkA11y(page, info, "calendar-sources");
});

/** The Board with an epic and two tasks in progress. */
async function openBoard(page: Page) {
  await page.setViewportSize({ width: 1600, height: 1000 });
  await start(page);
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
          estimate_minutes: 30,
        },
      });
    await useWorkspace.getState().open("mosaic:board", { newTab: true });
  });
  const board = page.getByRole("main", { name: "Task board", exact: true });
  await expect(board.getByRole("article", { name: "Book the venue", exact: true })).toBeVisible();
  return board;
}

test("board", async ({ page }, info) => {
  await openBoard(page);
  await checkA11y(page, info, "board");
});

test("board: column limit", async ({ page }, info) => {
  const board = await openBoard(page);
  await board.getByRole("button", { name: "More for Launch: In progress", exact: true }).click();
  await page.getByRole("menuitem", { name: "Set limit…" }).click();
  await expect(page.getByRole("dialog", { name: "Limit for In progress" })).toBeVisible();
  await checkA11y(page, info, "column-limit");
});

test("board: schedule a task", async ({ page }, info) => {
  const board = await openBoard(page);
  await board.getByRole("article", { name: "Write the brief", exact: true }).focus();
  await page.keyboard.press("s");
  await expect(page.getByRole("dialog", { name: "Schedule “Write the brief”", exact: true })).toBeVisible();
  await checkA11y(page, info, "schedule-task");
});

test("board: task editor", async ({ page }, info) => {
  const board = await openBoard(page);
  await board.getByRole("article", { name: "Write the brief", exact: true }).click();
  await expect(page.getByRole("complementary", { name: "Edit Write the brief", exact: true })).toBeVisible();
  await checkA11y(page, info, "task-editor");
});

test("settings", async ({ page }, info) => {
  // Nine sections, each scanned twice for layout (light and dark).
  test.setTimeout(120_000);
  await start(page);
  const nav = page.getByRole("navigation", { name: "Settings sections", exact: true });
  for (const [section, label] of [
    ["appearance", "Appearance"],
    ["editor", "Editor & files"],
    ["vault", "Vault folders"],
    ["templates", "Templates"],
    ["calendar", "Calendar & note links"],
    ["workspace", "Workspace"],
    ["ai", "Connections & safety"],
    ["shortcuts", "Shortcuts"],
    ["about", "About & updates"],
  ]) {
    await ui(page, "settings", section);
    // The section itself is open, not only the Settings page: its name is current and its heading shows.
    await expect(nav.locator('[aria-current="page"]')).toHaveText(label);
    await expect(
      page.locator(".settings-body").getByRole("heading", { level: 2, name: label, exact: true }),
    ).toBeVisible();
    await checkA11y(page, info, `settings-${section}`);
  }
});

// Calendar accounts, against the mock's calendar servers (ui/src/ipc/mock/calendarSync.ts), whose
// events are dated from the fixed clock.
const APP_PASSWORD = "app-password-for-the-scan";

/** Connects an iCloud-style CalDAV account and syncs its "Personal" calendar (`calendars` more if named). */
const connectCaldav = (page: Page, calendars: string[] = [], before?: { adds: number }) =>
  page.evaluate(
    async ({ password, calendars, before }) => {
      const { mockInvoke } = window.__mosaic;
      const account = await mockInvoke<{ id: string; calendars: { id: string; name: string }[] }>(
        "calendar_sync_connect_caldav",
        { name: "iCloud", server: "https://caldav.icloud.com", username: "ada@example.com", password, timezone: "UTC" },
      );
      if (before)
        await mockInvoke("mock_calendar_sync", {
          op: "server_adds",
          calendar: "Personal",
          count: before.adds,
          title: "Standup",
        });
      for (const calendar of account.calendars.filter((item) => ["Personal", ...calendars].includes(item.name)))
        await mockInvoke("calendar_sync_set_calendar", { calendarId: calendar.id, enabled: true, readOnly: null });
      return account.id;
    },
    { password: APP_PASSWORD, calendars, before },
  );

/** Sets up Google sign-in with a client and signs a Google account in (the mock needs no browser). */
const connectGoogle = (page: Page) =>
  page.evaluate(async () => {
    const { mockInvoke } = window.__mosaic;
    await mockInvoke("calendar_sync_save_google_client", {
      file: null,
      clientId: "1234-scan.apps.googleusercontent.com",
      clientSecret: "client-secret-for-the-scan",
    });
    const account = await mockInvoke<{ calendars: { id: string }[] }>("calendar_sync_sign_in_google", {
      name: "Google",
      address: "ada@gmail.com",
      timezone: "UTC",
    });
    const first = account.calendars[0];
    if (first) await mockInvoke("calendar_sync_set_calendar", { calendarId: first.id, enabled: true, readOnly: null });
  });

/** Settings › Calendar accounts after `setup` ran against the mock. */
async function openAccounts(page: Page, setup?: () => Promise<unknown>) {
  await freezeCalendarTime(page);
  await start(page);
  await setup?.();
  await ui(page, "settings", "accounts");
  const section = page.getByRole("group", { name: "Calendar accounts", exact: true });
  await expect(section.getByRole("button", { name: "Add account…", exact: true })).toBeEnabled();
  return section;
}

test("calendar accounts: none connected", async ({ page }, info) => {
  const section = await openAccounts(page);
  await expect(section.getByText("No calendar account is connected to this vault.")).toBeVisible();
  await checkA11y(page, info, "calendar-accounts-empty");
});

test("calendar accounts: a CalDAV and a Google account", async ({ page }, info) => {
  const section = await openAccounts(page, async () => {
    await connectCaldav(page);
    await connectGoogle(page);
  });
  for (const name of ["iCloud", "Google"])
    await expect(
      section.getByRole("article", { name, exact: true }).getByText("Up to date", { exact: true }),
    ).toBeVisible();
  await checkA11y(page, info, "calendar-accounts");
});

test("calendar accounts: an account needs its password", async ({ page }, info) => {
  const section = await openAccounts(page, async () => {
    await connectCaldav(page);
    await page.evaluate(() =>
      window.__mosaic.mockInvoke("mock_calendar_sync", {
        op: "account",
        set: { status: "needs_credentials", status_detail: "the calendar server refused the sign-in" },
      }),
    );
  });
  const account = section.getByRole("article", { name: "iCloud", exact: true });
  await expect(account.getByText("Needs your password", { exact: true })).toBeVisible();
  await expect(account.getByRole("button", { name: "Reconnect", exact: true })).toBeVisible();
  await checkA11y(page, info, "calendar-accounts-password");
});

/** The add-account dialog at its first step, the choice of kind. */
async function addAccount(page: Page, setup?: () => Promise<unknown>) {
  const section = await openAccounts(page, setup);
  await section.getByRole("button", { name: "Add account…", exact: true }).click();
  const kinds = page.getByRole("dialog", { name: "Add a calendar account", exact: true });
  await expect(kinds.getByRole("button", { name: /^CalDAV/ })).toBeFocused();
  return kinds;
}

test("add account: choose the kind", async ({ page }, info) => {
  await addAccount(page);
  await checkA11y(page, info, "add-account-kind");
});

test("add account: CalDAV sign-in", async ({ page }, info) => {
  const kinds = await addAccount(page);
  await kinds.getByRole("button", { name: /^CalDAV/ }).click();
  const form = page.getByRole("dialog", { name: "Connect a CalDAV account", exact: true });
  await expect(form.getByLabel("Server address", { exact: true })).toHaveValue("https://caldav.icloud.com");
  await checkA11y(page, info, "add-account-caldav");
});

test("add account: Google client set-up", async ({ page }, info) => {
  const kinds = await addAccount(page);
  await kinds.getByRole("button", { name: /^Google/ }).click();
  const setup = page.getByRole("dialog", { name: "Set up Google sign-in", exact: true });
  await expect(setup.getByLabel("Or paste the file's contents", { exact: true })).toBeVisible();
  await checkA11y(page, info, "add-account-google-client");
});

/** The Google sign-in form, with a client saved. */
async function googleForm(page: Page) {
  const kinds = await addAccount(page, () =>
    page.evaluate(() =>
      window.__mosaic.mockInvoke("calendar_sync_save_google_client", {
        file: null,
        clientId: "1234-scan.apps.googleusercontent.com",
        clientSecret: "client-secret-for-the-scan",
      }),
    ),
  );
  await kinds.getByRole("button", { name: /^Google/ }).click();
  const signIn = page.getByRole("dialog", { name: "Sign in with Google", exact: true });
  await expect(signIn.getByLabel("Google address", { exact: true })).toBeFocused();
  return signIn;
}

test("add account: Google sign-in", async ({ page }, info) => {
  await googleForm(page);
  await checkA11y(page, info, "add-account-google");
});

test("add account: waiting for Google's page", async ({ page }, info) => {
  const signIn = await googleForm(page);
  await signIn.getByLabel("Google address", { exact: true }).fill("ada@example.com");
  await page.evaluate(() => window.__mosaic.mockInvoke("mock_calendar_sync", { op: "hold_sign_in" }));
  await signIn.getByRole("button", { name: "Sign in with Google", exact: true }).click();
  const waiting = page.getByRole("dialog", { name: "Waiting for your browser", exact: true });
  await expect(waiting.getByText(/blocked or not allowed/)).toBeVisible();
  await expect(waiting.getByRole("button", { name: "Cancel sign-in", exact: true })).toBeFocused();
  await checkA11y(page, info, "add-account-google-waiting");
});

/** The Outlook registration form, with Settings' registration filled in when `saved`. */
async function outlookForm(page: Page, saved = false) {
  const kinds = await addAccount(page, () =>
    saved
      ? page.evaluate(() =>
          window.__mosaic.mockInvoke("calendar_sync_save_microsoft_client", {
            clientId: "00000000-0000-4000-8000-0000000005ca",
            tenant: "contoso.example",
          }),
        )
      : Promise.resolve(),
  );
  await kinds.getByRole("button", { name: /^Outlook/ }).click();
  const form = page.getByRole("dialog", { name: "Sign in with Microsoft", exact: true });
  await expect(form.getByLabel("Application (client) ID", { exact: true })).toBeFocused();
  return form;
}

test("add account: Outlook registration and sign-in", async ({ page }, info) => {
  const form = await outlookForm(page, true);
  await expect(form.getByLabel("Directory (tenant) ID", { exact: true })).toHaveValue("contoso.example");
  await checkA11y(page, info, "add-account-microsoft");
});

test("add account: waiting for Microsoft's page", async ({ page }, info) => {
  const form = await outlookForm(page, true);
  await page.evaluate(() => window.__mosaic.mockInvoke("mock_calendar_sync", { op: "hold_sign_in" }));
  await form.getByRole("button", { name: "Sign in with Microsoft", exact: true }).click();
  const waiting = page.getByRole("dialog", { name: "Waiting for your browser", exact: true });
  await expect(waiting.getByText(/If Microsoft says “Need admin approval”/)).toBeVisible();
  await expect(waiting.getByRole("button", { name: "Cancel sign-in", exact: true })).toBeFocused();
  await checkA11y(page, info, "add-account-microsoft-waiting");
});

test("add account: choose the calendars to sync", async ({ page }, info) => {
  const kinds = await addAccount(page);
  await kinds.getByRole("button", { name: /^CalDAV/ }).click();
  const form = page.getByRole("dialog", { name: "Connect a CalDAV account", exact: true });
  await form.getByLabel("User name", { exact: true }).fill("ada@example.com");
  await form.getByLabel("App password", { exact: true }).fill(APP_PASSWORD);
  await form.getByRole("button", { name: "Connect", exact: true }).click();
  const choose = page.getByRole("dialog", { name: "Choose calendars to sync", exact: true });
  await expect(choose.getByText("3 events would be added to Mosaic.")).toBeVisible();
  await checkA11y(page, info, "add-account-calendars");
});

/** The deletion guard's dialog for 12 of the 30 events of "Personal". */
async function deletionGuard(page: Page) {
  const section = await openAccounts(page, async () => {
    await connectCaldav(page, [], { adds: 27 });
    await page.evaluate(async () => {
      const { mockInvoke } = window.__mosaic;
      await mockInvoke("mock_calendar_sync", { op: "server_removes", calendar: "Personal", count: 12 });
      await mockInvoke("calendar_sync_now", { accountId: null });
    });
  });
  await section
    .getByRole("article", { name: "iCloud", exact: true })
    .getByRole("button", { name: "Review…", exact: true })
    .click();
  const dialog = page.getByRole("dialog", { name: "12 events would be deleted", exact: true });
  await expect(dialog.getByRole("button", { name: "Keep the events", exact: true })).toBeFocused();
  return dialog;
}

test("calendar accounts: deletions waiting for an answer", async ({ page }, info) => {
  await deletionGuard(page);
  await checkA11y(page, info, "deletion-guard");
});

test("calendar accounts: the deletions changed while the dialog was open", async ({ page }, info) => {
  await deletionGuard(page);
  await page.evaluate(async () => {
    const { mockInvoke } = window.__mosaic;
    await mockInvoke("mock_calendar_sync", { op: "server_removes", calendar: "Personal", count: 18 });
    await mockInvoke("calendar_sync_now", { accountId: null });
  });
  const dialog = page.getByRole("dialog", { name: "30 events would be deleted", exact: true });
  await expect(dialog.getByRole("status").filter({ hasText: /changed while you were looking at them/ })).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Keep the events", exact: true })).toBeFocused();
  await checkA11y(page, info, "deletion-guard-changed");
});

test("calendar: a synced event that opens read-only", async ({ page }, info) => {
  await freezeCalendarTime(page);
  await start(page);
  await connectCaldav(page, ["Work"]);
  await page.evaluate(() => window.__mosaic.useWorkspace.getState().open("mosaic:week", { newTab: true }));
  const calendar = page.getByRole("main", { name: "Calendar", exact: true });
  await calendar.getByRole("button", { name: /^Sprint planning, / }).click();
  const editor = page.getByRole("complementary", { name: "Edit Sprint planning", exact: true });
  await expect(editor.getByText("This event can't be changed here because someone else organizes it.")).toBeVisible();
  await expect(editor.getByLabel("Title", { exact: true })).toBeDisabled();
  await checkA11y(page, info, "calendar-synced-event");
});

/** A CalDAV account with "Personal" synced, and a mock hook applied to its "Dentist" event. */
async function syncedDentist(page: Page, op: "unsendable" | "times_fixed") {
  await connectCaldav(page);
  await page.evaluate(async (op) => {
    const { mockInvoke } = window.__mosaic;
    const events = await mockInvoke<{ id: string; title: string }[]>("planner_events", {
      includeArchived: false,
      includeTrashed: false,
    });
    const dentist = events.find((event) => event.title === "Dentist");
    if (!dentist) throw new Error("no Dentist event");
    await mockInvoke("mock_calendar_sync", { op, event_id: dentist.id, sentence: "it has too many participants" });
  }, op);
}

/** Week view with the "Dentist" event of a synced calendar, after `op`. */
async function syncedWeek(page: Page, op: "unsendable" | "times_fixed") {
  await freezeCalendarTime(page);
  await start(page);
  await syncedDentist(page, op);
  await page.evaluate(() => window.__mosaic.useWorkspace.getState().open("mosaic:week", { newTab: true }));
  const calendar = page.getByRole("main", { name: "Calendar", exact: true });
  await calendar.waitFor();
  return calendar;
}

const UNSENT = /^Dentist, .*Not sent: the calendar service can't take this change$/;

// These states add one part to a screen that another state scans whole (the Week view of
// `calendar-synced-event`, the accounts of `calendar-accounts`), so each scans that part.
test("calendar: a synced event whose times are fixed", async ({ page }, info) => {
  const calendar = await syncedWeek(page, "times_fixed");
  await calendar.getByRole("button", { name: /^Dentist, / }).click();
  const editor = page.getByRole("complementary", { name: "Edit Dentist", exact: true });
  await expect(
    editor.getByText(/^The times and repetition of this series can't be changed here because/),
  ).toBeVisible();
  await expect(editor.getByLabel("Start time", { exact: true })).toBeDisabled();
  await expect(editor.getByLabel("Title", { exact: true })).toBeEnabled();
  await checkA11y(page, info, "event-editor-times-fixed", '[aria-label="Edit Dentist"]');
});

test("calendar: a synced event whose change the service can't take", async ({ page }, info) => {
  const calendar = await syncedWeek(page, "unsendable");
  const dentist = calendar.getByRole("button", { name: UNSENT });
  await expect(dentist.locator("svg.planner-unsent-mark")).toBeVisible();
  await dentist.click();
  const editor = page.getByRole("complementary", { name: "Edit Dentist", exact: true });
  await expect(
    editor.getByText(
      "The calendar service can't take this change, so none of it was sent: it has too many participants. Change the event again to retry.",
    ),
  ).toBeVisible();
  await checkA11y(page, info, "event-editor-unsendable", '[aria-label="Edit Dentist"]');
  await editor.getByRole("button", { name: "Close event editor", exact: true }).click();
  await expect(editor).toHaveCount(0);
  // In Month view, the event's chip with its mark and its name.
  await calendar.getByRole("radio", { name: "Month", exact: true }).click();
  await expect(calendar.getByRole("button", { name: UNSENT }).locator("svg.planner-unsent-mark")).toBeVisible();
  await checkA11y(page, info, "calendar-month-unsent", '.planner-month-item[aria-label*="Not sent"]');
});

test("calendar accounts: changes the service can't take", async ({ page }, info) => {
  const section = await openAccounts(page, () => syncedDentist(page, "unsendable"));
  await expect(
    section
      .getByRole("article", { name: "iCloud", exact: true })
      .getByText("1 change CalDAV can't take was not sent. Open the event to see why; changing it tries again."),
  ).toBeVisible();
  await checkA11y(page, info, "calendar-accounts-unsendable", 'article[aria-label="iCloud"]');
});

/** An Outlook account with its "Calendar" switched on, read-only in Mosaic as the setup leaves it. */
const connectOutlook = (page: Page) =>
  page.evaluate(async () => {
    const { mockInvoke } = window.__mosaic;
    await mockInvoke("calendar_sync_save_microsoft_client", {
      clientId: "00000000-0000-4000-8000-0000000005ca",
      tenant: "organizations",
    });
    const account = await mockInvoke<{ calendars: { id: string }[] }>("calendar_sync_sign_in_microsoft", {
      name: "Outlook",
      timezone: "UTC",
    });
    const first = account.calendars[0];
    if (first) await mockInvoke("calendar_sync_set_calendar", { calendarId: first.id, enabled: true, readOnly: true });
  });

// The section without Settings' tabs: the card, its read-only note and the app registration.
test("calendar accounts: an Outlook account starts read-only", async ({ page }, info) => {
  const section = await openAccounts(page, () => connectOutlook(page));
  const card = section.getByRole("article", { name: "Outlook", exact: true });
  await expect(card.getByText(/^Outlook calendars start read-only in Mosaic\./)).toBeVisible();
  await expect(section.getByRole("region", { name: "Microsoft app registration", exact: true })).toBeVisible();
  await checkA11y(page, info, "calendar-accounts-outlook", '[role="group"][aria-label="Calendar accounts"]');
});

test("calendar accounts: removing an Outlook account", async ({ page }, info) => {
  const section = await openAccounts(page, () => connectOutlook(page));
  await section
    .getByRole("article", { name: "Outlook", exact: true })
    .getByRole("button", { name: "More", exact: true })
    .click();
  await page.getByRole("menuitem", { name: "Remove account…", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Remove Outlook?", exact: true });
  await expect(dialog.getByText(/Microsoft has no way for an app to end its own access/)).toBeVisible();
  await checkA11y(page, info, "remove-account-microsoft");
});

test("dialogs", async ({ page }, info) => {
  // History lists versions by time: a fixed clock keeps the layout record's selectors the same.
  await freezeCalendarTime(page);
  await start(page);
  await ui(page, "history", "Ideas.md");
  await expect(page.getByRole("dialog", { name: "History of Ideas", exact: true })).toBeVisible();
  await checkA11y(page, info, "history");
  await closeDialog(page);
  await page.getByRole("button", { name: "Send feedback", exact: true }).click();
  await expect(page.getByRole("dialog", { name: "Send feedback", exact: true })).toBeVisible();
  await checkA11y(page, info, "feedback");
  await closeDialog(page);
  await ui(page, "switcher");
  const switcher = page.getByRole("dialog", { name: "Quick switcher", exact: true });
  await switcher.getByRole("combobox").or(switcher.getByRole("textbox")).first().fill("Brand new note");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("dialog", { name: "New note", exact: true })).toBeVisible();
  await checkA11y(page, info, "new-note");
});

test("launch prompts", async ({ page }, info) => {
  await page.addInitScript(() => {
    localStorage.setItem("mosaic:launch-prompts", "on");
  });
  await page.emulateMedia({ colorScheme: "light", reducedMotion: "reduce" });
  await page.goto("/");
  await expect(page.getByRole("dialog", { name: "Welcome to Mosaic", exact: true })).toBeVisible();
  await checkA11y(page, info, "feature-tour");
  await page.getByRole("button", { name: "Skip tour", exact: true }).click();
  const prompt = page.getByRole("dialog", { name: "Mosaic 0.2.0 is available", exact: true });
  await expect(prompt).toBeVisible();
  await checkA11y(page, info, "update-prompt");
  await prompt.getByRole("button", { name: "All release notes", exact: true }).click();
  await expect(page.getByRole("dialog", { name: "Release notes", exact: true })).toBeVisible();
  await checkA11y(page, info, "release-notes");
});

test("other views", async ({ page }, info) => {
  await start(page);
  await page.evaluate(() => window.__mosaic.useWorkspace.getState().open("mosaic:graph", { newTab: true }));
  await expect(page.locator(".view-loading")).toHaveCount(0);
  // The graph is drawn, not only its view: the vault's graph holds its notes.
  const graph = page.getByRole("group", { name: "Link graph of the vault", exact: true });
  await expect(graph.getByRole("button", { name: /, \d+ linked notes$/ }).first()).toBeVisible();
  await checkA11y(page, info, "graph");
  await page.getByRole("tab", { name: "AI", exact: true }).click();
  await page.getByRole("radio", { name: "Automations", exact: true }).click();
  await page.getByRole("button", { name: /Activity & review/ }).click();
  await expect(page.getByRole("region", { name: "Applied changes", exact: true })).toBeVisible();
  await checkA11y(page, info, "activity");
  await ui(page, "chat");
  const chat = page.getByRole("group", { name: "Chat", exact: true });
  await expect(chat.getByRole("textbox", { name: "Message to Claude", exact: true })).toBeVisible();
  await checkA11y(page, info, "chat");
  await page.evaluate(() => window.__mosaic.useWorkspace.getState().open("Diagram.canvas", { newTab: true }));
  const controls = page.getByRole("group", { name: "Canvas controls", exact: true });
  await expect(controls).toBeVisible();
  await checkA11y(page, info, "canvas");
  await controls.getByRole("button", { name: "Shape", exact: true }).click();
  await expect(page.getByRole("dialog", { name: "Shapes and icons", exact: true })).toBeVisible();
  await checkA11y(page, info, "shape-palette");
});
