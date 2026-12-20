import { expect, test, type Page } from "@playwright/test";
import { checkA11y } from "./a11y";
import { freezeCalendarTime } from "./calendar-clock";
import { openMockVault } from "./mock-vault";

// Accessibility scan of the app's main screens and dialogs with axe (Chrome only: the webkit project
// ignores this file). Each test loads the mock vault once and walks through a group of states.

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

test("editor", async ({ page }, info) => {
  // Two states, each scanned three times, in the slowest view to load.
  test.setTimeout(90_000);
  await start(page);
  await write(page, "Sample.md", NOTE);
  await page.evaluate(() => window.__mosaic.useWorkspace.getState().open("Sample.md", { newTab: true }));
  await expect(page.locator(".cm-content")).toContainText("Heading");
  await checkA11y(page, info, "editor-live");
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

test("calendar", async ({ page }, info) => {
  // Five states, each scanned once to gate and twice for layout: more than the default 30 s on CI.
  test.setTimeout(90_000);
  const calendar = await openCalendar(page, "week");
  await expect(calendar.locator(".planner-timed-item.event", { hasText: "Calendar demo" })).toBeVisible();
  await checkA11y(page, info, "calendar-week");
  await calendar.getByRole("button", { name: /^Calendar demo, / }).press("Enter");
  await expect(page.getByRole("complementary", { name: "Edit Calendar demo", exact: true })).toBeVisible();
  await checkA11y(page, info, "event-editor");
  await page.getByRole("button", { name: "Close event editor", exact: true }).click();
  await expect(page.getByRole("complementary", { name: "Edit Calendar demo", exact: true })).toHaveCount(0);
  await calendar.locator(".planner-timed-item.session").press("Enter");
  const session = page.getByRole("complementary", { name: "Edit work session for Session demo", exact: true });
  await expect(session).toBeVisible();
  await checkA11y(page, info, "work-session-editor");
  await session.getByRole("button", { name: "Close work session editor", exact: true }).click();
  await expect(session).toHaveCount(0);
  await calendar.getByRole("radio", { name: "Month", exact: true }).click();
  await expect(calendar.locator(".planner-month")).toBeVisible();
  await checkA11y(page, info, "calendar-month");
  await calendar.locator(".calendar-chooser summary").click();
  await page.getByRole("button", { name: "Manage subscriptions…", exact: true }).click();
  await expect(page.getByRole("dialog", { name: "Calendar subscriptions", exact: true })).toBeVisible();
  await checkA11y(page, info, "calendar-sources");
});

test("board", async ({ page }, info) => {
  // Four states, each scanned three times, as in the calendar.
  test.setTimeout(90_000);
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
  await checkA11y(page, info, "board");
  await board.getByRole("button", { name: "More for Launch: In progress", exact: true }).click();
  await page.getByRole("menuitem", { name: "Set limit…" }).click();
  await expect(page.getByRole("dialog", { name: "Limit for In progress" })).toBeVisible();
  await checkA11y(page, info, "column-limit");
  await closeDialog(page);
  const card = board.getByRole("article", { name: "Write the brief", exact: true });
  await card.focus();
  await page.keyboard.press("s");
  await expect(page.getByRole("dialog", { name: "Schedule “Write the brief”", exact: true })).toBeVisible();
  await checkA11y(page, info, "schedule-task");
  await closeDialog(page);
  await card.click();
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
