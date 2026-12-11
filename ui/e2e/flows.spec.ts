import { expect, type Locator, test, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { freezeCalendarTime } from "./calendar-clock";

test.afterEach(async ({ page }) => {
  if (process.env.VITE_COVERAGE !== "true") return;
  const coverage = await page.evaluate(
    () => (window as unknown as { __coverage__?: Record<string, unknown> }).__coverage__ ?? null,
  );
  if (!coverage) throw new Error("E2E coverage was requested, but the app was not instrumented");
  const directory = path.resolve(import.meta.dirname, "../.nyc_output");
  await mkdir(directory, { recursive: true });
  await writeFile(path.join(directory, `e2e-${randomUUID()}.json`), JSON.stringify(coverage));
});

/** Opens the mock vault from the welcome screen and waits for its file tree. */
async function openVault(page: Page) {
  await page.goto("/");
  await page.getByRole("button", { name: "Open folder…" }).click();
  await expect(page.getByRole("treeitem", { name: /^Welcome/ })).toBeVisible();
  // The dev-only handle for driving the mock (see main.tsx) is installed after the first render.
  await page.waitForFunction(() => "__mosaic" in window);
}

async function readMockFile(page: Page, path: string) {
  return page.evaluate((file) => {
    const m = (
      window as unknown as {
        __mosaic: { mockInvoke: (command: string, args: object) => Promise<{ content: string }> };
      }
    ).__mosaic;
    return m.mockInvoke("read_file", { path: file }).then((value) => value.content);
  }, path);
}

async function openMockPath(page: Page, path: string) {
  await page.evaluate(async (file) => {
    const workspace = (
      window as unknown as {
        __mosaic: {
          useWorkspace: {
            getState(): { open(path: string, options: { newTab: boolean }): Promise<void> };
          };
        };
      }
    ).__mosaic.useWorkspace;
    await workspace.getState().open(file, { newTab: false });
  }, path);
  await expect
    .poll(() =>
      page.evaluate(() =>
        (
          window as unknown as {
            __mosaic: { useWorkspace: { getState(): { activePath(): string | null } } };
          }
        ).__mosaic.useWorkspace
          .getState()
          .activePath(),
      ),
    )
    .toBe(path);
}

async function createEditingConflict(page: Page) {
  await page.getByRole("treeitem", { name: "Ideas", exact: true }).click();
  const editor = page.locator(".cm-content");
  await editor.locator(".cm-line").last().click();
  await page.keyboard.press("End");
  // Hold the page's timers so the 400 ms autosave can't run: the words stay unsaved. 50 ms lets
  // the editor report the edit to the workspace.
  await page.clock.install();
  // Pause at a time read from the page's own (fake) clock, a little ahead: the test process's
  // Date.now() can already be behind it, and pausing in the past throws.
  await page.clock.pauseAt((await page.evaluate(() => Date.now())) + 100);
  await page.keyboard.type(" my unsaved words");
  await page.clock.runFor(50);
  await page.evaluate(async () => {
    const m = (
      window as unknown as {
        __mosaic: { mockInvoke: (c: string, a: object) => Promise<unknown>; external: (p: string[]) => void };
      }
    ).__mosaic;
    await m.mockInvoke("write_file", {
      path: "Ideas.md",
      content: "# Ideas\n\nChanged by an agent.\n",
      expectedHash: null,
      root: null,
    });
    m.external(["Ideas.md"]);
  });
  await expect(page.getByText("This file changed on disk while you were editing it.")).toBeVisible();
  return editor;
}

test("open a note", async ({ page }) => {
  await openVault(page);
  await page.getByRole("treeitem", { name: "Ideas", exact: true }).click();
  await expect(page.locator(".cm-content")).toContainText("Ideas");
});

test("create, edit, autosave, find and reopen a note", async ({ page }) => {
  await openVault(page);
  await page.getByRole("button", { name: "New note", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "New note" });
  await dialog.getByLabel("Name").fill("E2E journey");
  await dialog.getByRole("combobox").nth(1).selectOption("blank");
  await expect(dialog.getByRole("button", { name: "Create" })).toBeEnabled();
  await dialog.getByRole("button", { name: "Create" }).click();

  const editor = page.locator(".cm-content");
  await expect(editor).toBeFocused();
  await page.keyboard.type("A uniquely searchable E2E sentence.");
  await expect
    .poll(() => readMockFile(page, "E2E journey.md"), { timeout: 5_000 })
    .toContain("uniquely searchable E2E sentence");

  await page.getByRole("tab", { name: "Find" }).click();
  await page.getByRole("textbox", { name: "Search notes" }).fill("uniquely searchable");
  const result = page
    .getByRole("list", { name: "Search results", exact: true })
    .getByRole("button")
    .filter({ hasText: "E2E journey" });
  await expect(result).toBeVisible();
  await result.click();
  await expect(editor).toContainText("uniquely searchable E2E sentence");
});

test("rename a note and its links follow", async ({ page }) => {
  await openVault(page);
  await page.evaluate(async () => {
    const m = (window as unknown as { __mosaic: { mockInvoke: (c: string, a: object) => Promise<unknown> } }).__mosaic;
    await m.mockInvoke("create_file", { path: "E2E/Target.md", content: "# Target", root: null });
    await m.mockInvoke("create_file", { path: "E2E/Source.md", content: "See [[Target]].", root: null });
    (window as unknown as { __mosaic: { external: (p: string[]) => void } }).__mosaic.external([
      "E2E/Target.md",
      "E2E/Source.md",
    ]);
  });
  await page.getByRole("treeitem", { name: "E2E" }).click();
  const target = page.getByRole("treeitem", { name: "Target", exact: true });
  await target.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Rename" }).click();
  const input = page.getByRole("textbox", { name: "New name" });
  await input.fill("Renamed");
  await input.press("Enter");
  await expect(page.getByRole("treeitem", { name: "Renamed", exact: true })).toBeVisible();
  const source = await page.evaluate(() =>
    (window as unknown as { __mosaic: { mockInvoke: (c: string, a: object) => Promise<{ content: string }> } }).__mosaic
      .mockInvoke("read_file", { path: "E2E/Source.md" })
      .then((f) => f.content),
  );
  expect(source).toBe("See [[Renamed]].");
});

test("an outside change to a note being edited asks which version to keep", async ({ page }) => {
  await openVault(page);
  const editor = await createEditingConflict(page);
  await page.getByRole("button", { name: "Keep mine" }).click();
  await expect(editor).toContainText("my unsaved words");
});

test("compare a conflicting edit and load the disk version", async ({ page }) => {
  await openVault(page);
  const editor = await createEditingConflict(page);
  await page.getByRole("button", { name: "Compare" }).click();
  const comparison = page.getByRole("dialog", { name: "Disk version → your version", exact: true });
  await expect(comparison).toContainText("Changed by an agent.");
  await expect(comparison).toContainText("my unsaved words");
  await comparison.getByRole("button", { name: "Load disk version" }).click();
  await expect(editor).toContainText("Changed by an agent.");
  await expect(editor).not.toContainText("my unsaved words");
});

test("accept an agent's proposal from review", async ({ page }) => {
  await openVault(page);
  await page.evaluate(() =>
    (globalThis as unknown as { mosaicMock: { propose: (p: string, c: string) => number } }).mosaicMock.propose(
      "Welcome.md",
      "# Welcome\n\nRewritten by an agent.\n",
    ),
  );
  await page.getByRole("tab", { name: "AI" }).click();
  await page.getByRole("radio", { name: "Automations", exact: true }).click();
  await page.getByRole("button", { name: /Activity & review · 1/ }).click();
  await page.getByRole("region", { name: "Waiting for your review" }).getByRole("button", { name: "Review" }).click();
  await page.getByRole("button", { name: "Accept", exact: true }).click();
  await page.getByRole("tab", { name: "Files", exact: true }).click();
  await page.getByRole("treeitem", { name: /^Welcome/ }).click();
  await expect(page.locator(".cm-content")).toContainText("Rewritten by an agent.");
});

test("reject an agent's proposal with feedback", async ({ page }) => {
  await openVault(page);
  await page.evaluate(() =>
    (globalThis as unknown as { mosaicMock: { propose: (p: string, c: string) => number } }).mosaicMock.propose(
      "Welcome.md",
      "# Welcome\n\nA proposal that should be rejected.\n",
    ),
  );
  await page.getByRole("tab", { name: "AI" }).click();
  await page.getByRole("radio", { name: "Automations", exact: true }).click();
  await page.getByRole("button", { name: /Activity & review · 1/ }).click();
  await page.getByRole("region", { name: "Waiting for your review" }).getByRole("button", { name: "Review" }).click();
  await page.getByRole("button", { name: "Reject…" }).click();
  await page.getByPlaceholder("e.g. keep the old wording").fill("Keep the original welcome copy.");
  await page.getByRole("button", { name: "Reject", exact: true }).click();
  await expect(page.getByRole("region", { name: "Waiting for your review" })).toBeHidden();
  expect(await readMockFile(page, "Welcome.md")).not.toContain("should be rejected");
});

test("create a planner task and move it through the workflow", async ({ page }) => {
  await openVault(page);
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

test("calendar event titles stay inside short cards and fit after the grid grows", async ({ page }) => {
  await openVault(page);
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

test("exercise the bundled file viewers and settings surfaces", async ({ page }) => {
  test.setTimeout(60_000);
  await openVault(page);

  await openMockPath(page, "Diagram.canvas");
  await expect(page.getByText("Rectangle", { exact: true }).first()).toBeVisible();
  await page.getByRole("button", { name: "Shape" }).click();
  await page.getByTitle(/^Rectangle: click to add/).click();
  await page.getByRole("button", { name: "Group" }).click();
  await page.getByRole("button", { name: "Layout" }).click();
  await page.getByRole("menuitem", { name: "Left to right" }).click();
  await page.getByTitle("Fit to view").click();

  await openMockPath(page, "Board.canvas");
  await expect(page.getByText("Humans", { exact: true }).first()).toBeVisible();
  await page.getByRole("button", { name: "More", exact: true }).click();
  await expect(page.getByRole("menu")).toBeVisible();
  await page.keyboard.press("Escape");

  await openMockPath(page, "Projects/Data.csv");
  await expect(page.getByText("alpha", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Row" }).click();
  await page.getByRole("button", { name: "Column" }).click();
  await page.getByRole("radio", { name: "Source" }).click();
  await page.getByRole("radio", { name: "Table" }).click();

  await openMockPath(page, "Docs/page.html");
  await expect(page.locator('iframe[title="Docs/page.html"]')).toBeVisible();
  await page.getByRole("button", { name: "Zoom in" }).click();
  await page.getByRole("button", { name: "Reset zoom" }).click();
  await page.getByRole("button", { name: /Scripts blocked|Scripts allowed/ }).click();
  await page.getByRole("radio", { name: "Source" }).click();
  await page.getByRole("radio", { name: "Preview" }).click();

  for (const [path, marker] of [
    ["Charts/Sales.vl.json", "Chart"],
    ["Graph.dot", "Graph"],
  ] as const) {
    await openMockPath(page, path);
    await page.getByRole("radio", { name: marker, exact: true }).click();
    await page.waitForTimeout(250);
    await page.getByRole("radio", { name: "Source", exact: true }).click();
  }

  await openMockPath(page, "Attachments/diagram.svg");
  await expect(page.locator(".image-viewer img")).toBeVisible();
  await openMockPath(page, "Docs/sample.pdf");
  await expect(page.getByText("2 pages")).toBeVisible();
  await openMockPath(page, "Projects/notes.txt");
  await expect(page.locator(".cm-content")).toContainText("Plain text file");
  await openMockPath(page, "config.json");
  await expect(page.locator(".cm-content")).toContainText('"mosaic"');

  await page.getByRole("button", { name: "Settings" }).click();
  for (const section of [
    "Appearance",
    "Editor & files",
    "Vault folders",
    "Templates",
    "Calendar & note links",
    "Workspace",
    "Shortcuts",
    "About & updates",
    "Connections & safety",
  ]) {
    await page.getByRole("navigation", { name: "Settings sections" }).getByRole("button", { name: section }).click();
    await expect(page.getByRole("heading", { name: section }).last()).toBeVisible();
  }
});

test("manage workflows and inspect every AI workspace", async ({ page }) => {
  await openVault(page);
  await page.getByRole("tab", { name: "AI" }).click();

  await page.getByRole("radio", { name: "Automations", exact: true }).click();
  await page.locator(".ai-manage summary").click();
  await page.getByRole("button", { name: "Agent library", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Agents", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Workflows", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Workflows", exact: true })).toBeVisible();

  await page.getByRole("button", { name: "Pause automations" }).click();
  await expect(page.getByRole("button", { name: "Resume automations" })).toBeVisible();
  await page.getByRole("button", { name: "Resume automations" }).click();

  const firstWorkflow = page.locator(".mds-workflow-card").first();
  await firstWorkflow.getByRole("button", { name: "Run now" }).click();
  const workspacePane = page.getByRole("region", { name: "Workspace pane" });
  await expect(workspacePane.getByRole("heading", { name: "Run log" })).toBeVisible();
  await expect(workspacePane.locator(".run-transcript strong")).toHaveText("Mock run completed.");
  await expect(workspacePane.locator(".mds-tool summary").filter({ hasText: "Read Ideas" })).toBeVisible();
  await workspacePane.getByRole("button", { name: "Open activity and reviews" }).click();
  await expect(page.getByRole("heading", { name: "Activity & review" })).toBeVisible();

  await page.getByRole("button", { name: "Workflows", exact: true }).click();
  await page.getByRole("button", { name: "Create workflow" }).click();
  await expect(page.getByRole("heading", { name: "Create workflow" })).toBeVisible();
  await page.getByLabel("Name").fill("Coverage sweep");
  await page.getByLabel("Instructions").fill("Review the vault and summarize anything that needs attention.");
  await page.getByRole("switch", { name: "Run on a schedule", exact: true }).click();
  await page.getByRole("combobox", { name: /^Schedule/ }).selectOption("every");
  await page.getByRole("spinbutton", { name: "Hours" }).fill("6");
  await page.getByRole("combobox", { name: /^Model/ }).selectOption("sonnet");
  await page.getByRole("switch", { name: "Can use the web (search and fetch pages)", exact: true }).click();
  await page.getByRole("button", { name: "Create workflow" }).click();
  await expect(workspacePane.getByRole("heading", { name: "Coverage sweep" })).toBeVisible();

  await page.getByRole("button", { name: "All runs", exact: true }).click();
  await expect(workspacePane.getByRole("heading", { name: "Runs", exact: true })).toBeVisible();
  const ledger = workspacePane.getByRole("table", { name: "Workflow runs" });
  await expect(ledger.getByRole("columnheader")).toHaveText(["Workflow", "Status", "Started", "Duration"]);
  await expect(ledger.locator("tbody tr").first()).toContainText("Completed");
  const runTitle = await ledger.locator("tbody tr").first().getByRole("button").innerText();
  await page.setViewportSize({ width: 480, height: 900 });
  await expect(ledger.locator("time.mds-run-mobile").first()).toBeVisible();
  expect(await ledger.evaluate((el) => el.scrollWidth <= el.parentElement!.clientWidth + 1)).toBe(true);
  await ledger.getByRole("button", { name: runTitle, exact: true }).first().click();
  await expect(workspacePane.getByRole("heading", { name: "Run log" })).toBeVisible();
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.getByRole("button", { name: "Show sidebar", exact: true }).click();
  if (!(await page.locator(".ai-manage").evaluate((el) => (el as HTMLDetailsElement).open))) {
    await page.locator(".ai-manage summary").click();
  }
  await expect(page.getByRole("button", { name: "Connections", exact: true })).toHaveCount(0);
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page
    .getByRole("navigation", { name: "Settings sections" })
    .getByRole("button", { name: "Connections & safety", exact: true })
    .click();
  await expect(workspacePane.getByRole("heading", { name: "Connections & safety", exact: true })).toBeVisible();
});

test("Ledger activity keeps reviews first and exposes history and undo beside each file", async ({ page }) => {
  await openVault(page);
  await page.evaluate(() =>
    (globalThis as unknown as { mosaicMock: { propose(p: string, c: string): number } }).mosaicMock.propose(
      "Welcome.md",
      "# Welcome\n\nProposed edit.\n",
    ),
  );
  await page.getByRole("tab", { name: "AI", exact: true }).click();
  await page.getByRole("radio", { name: "Automations", exact: true }).click();
  await page.getByRole("button", { name: /Activity & review · 1/ }).click();
  const review = page.getByRole("region", { name: "Waiting for your review" });
  const applied = page.getByRole("region", { name: "Applied changes" });
  await expect(review).toContainText("Welcome");
  expect((await review.boundingBox())!.y).toBeLessThan((await applied.boundingBox())!.y);
  const change = applied
    .getByRole("listitem")
    .filter({ has: page.getByRole("button", { name: "Agent notes", exact: true }) });
  await expect(change).toContainText("claude-code");
  await expect(change).toContainText("Created");
  await change.getByRole("button", { name: "File history" }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await page.getByRole("dialog").getByRole("button", { name: "Close" }).first().click();
  await page.setViewportSize({ width: 700, height: 900 });
  expect(await applied.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  await change.getByRole("button", { name: "Undo", exact: true }).click();
  await expect(applied.getByRole("button", { name: "Undone", exact: true })).toBeDisabled();
  await review.getByRole("button", { name: "Review", exact: true }).click();
  await expect(page.getByRole("dialog", { name: /Review the change to Welcome/ })).toBeVisible();
});

test("chat with the assistant and manage the saved conversation", async ({ page }) => {
  await openVault(page);
  await page.getByRole("treeitem", { name: "Ideas", exact: true }).click();
  await page.getByRole("tab", { name: "AI" }).click();
  await page.getByRole("button", { name: "+ New chat" }).click();
  await expect(page.getByRole("heading", { name: "New chat" })).toBeVisible();

  await page.getByLabel("Chat model").selectOption("haiku");
  await page.getByLabel("Message to Claude").fill("Summarize this note and suggest one improvement.");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect(page.getByText("Done: I added a line to")).toBeVisible({ timeout: 5_000 });
  await expect(page.getByTitle("What this chat has cost so far")).toBeVisible();
  await page.locator(".chat .mds-tool summary").filter({ hasText: "Read Ideas" }).click();
  await page.getByRole("button", { name: "Open Ideas.md", exact: true }).click();
  await expect(page.locator(".cm-content")).toContainText("Ideas");

  await expect(page.getByRole("tab", { name: "AI", exact: true })).toHaveAttribute("aria-selected", "true");
  await page.getByRole("button", { name: "+ New chat", exact: true }).click();
  await page.getByRole("button", { name: "Rename" }).click();
  await page.getByRole("dialog").getByRole("textbox").fill("Coverage conversation");
  await page.getByRole("button", { name: "OK" }).click();
  await expect(page.getByRole("heading", { name: "Coverage conversation" })).toBeVisible();
  await page.getByRole("button", { name: "All chats", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Chats", exact: true })).toBeVisible();
});

test("manage an epic lifecycle", async ({ page }) => {
  await openVault(page);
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
  await openVault(page);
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

test("release notes wrap inside a narrow settings pane", async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 700 });
  await openVault(page);
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page
    .getByRole("navigation", { name: "Settings sections" })
    .getByRole("button", { name: "About & updates" })
    .click();
  await page.getByRole("button", { name: "Check for updates", exact: true }).click();
  const note = page.locator(".about-release li").first();
  await expect(note).toContainText("release notes");
  await expect(note).toHaveCSS("white-space", "normal");
  const bounds = await note.evaluate((el) => ({
    width: el.clientWidth,
    scroll: el.scrollWidth,
    height: el.clientHeight,
    line: Number.parseFloat(getComputedStyle(el).lineHeight),
    pane: el.closest(".settings-scroll")!.getBoundingClientRect().right,
    right: el.getBoundingClientRect().right,
  }));
  expect(bounds.scroll).toBeLessThanOrEqual(bounds.width + 1);
  expect(bounds.height).toBeGreaterThan(bounds.line * 1.5);
  expect(bounds.right).toBeLessThanOrEqual(bounds.pane);
  for (const note of await page.locator(".about-release li").all()) {
    const overflow = await note.evaluate((el) => el.scrollWidth - el.clientWidth);
    expect(overflow).toBeLessThanOrEqual(1);
  }
});

test("edit a table with visible row, column and alignment controls", async ({ page }) => {
  await openVault(page);
  await page.evaluate(async () => {
    const m = (window as unknown as { __mosaic: { mockInvoke(c: string, a: object): Promise<unknown> } }).__mosaic;
    await m.mockInvoke("create_file", {
      path: "Table editing.md",
      content: "# Table editing\n\n| Name | Qty |\n| --- | --- |\n| Apple | 3 |\n\nAfter table.\n",
      root: null,
    });
  });
  await openMockPath(page, "Table editing.md");
  const table = page.locator(".cm-table-wrap");
  // No toolbar until a cell is being edited, so a table reads like the note around it.
  await expect(table.getByRole("group", { name: "Table editing" })).toBeHidden();
  await table.locator("td").first().click();
  await expect(table.getByRole("group", { name: "Table editing" })).toBeVisible();
  await table.getByRole("button", { name: "Header row options" }).click();
  await page.keyboard.press("Escape");
  await expect(table).toBeVisible();
  const cell = table.locator("td").first();
  await cell.fill("Pear");
  await cell.evaluate((el) => {
    const range = document.createRange();
    range.selectNodeContents(el);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
  });
  await table.getByRole("button", { name: "Bold", exact: true }).click();
  await expect(table.locator("td strong,td b")).toHaveText("Pear");
  await table.getByRole("button", { name: "Row 1 options", exact: true }).click();
  await page.getByRole("menuitem", { name: "Insert row below", exact: true }).click();
  await expect(table.locator("tbody tr")).toHaveCount(2);
  await expect(table.locator("tbody tr").last().locator("td").first()).toBeFocused();
  await expect(table.locator("td strong,td b")).toHaveText("Pear");
  await table.getByRole("button", { name: "Column 1 options", exact: true }).click();
  await page.getByRole("menuitem", { name: "Insert column right", exact: true }).click();
  await expect(table.locator("th")).toHaveCount(3);
  await table.getByRole("combobox", { name: "Column alignment" }).selectOption("right");
  await expect(table.locator("tbody tr").last().locator("td").nth(1)).toHaveCSS("text-align", "right");
  await table.locator("tbody tr").last().locator("td").nth(1).fill("pasted");
  await table.getByRole("button", { name: "Column 2 options", exact: true }).click();
  await page.getByRole("menuitem", { name: "Delete column", exact: true }).click();
  await expect(table.locator("th")).toHaveCount(2);
  await page.locator(".cm-line").last().click();
  await expect.poll(() => readMockFile(page, "Table editing.md")).toContain("**Pear**");
  // The deleted column is saved after the bold text was: wait for it rather than reading once.
  await expect.poll(() => readMockFile(page, "Table editing.md")).not.toContain("pasted");
});

test("Focused separates chat history from automation navigation and compacts run metadata", async ({ page }) => {
  await openVault(page);
  await page.getByRole("tab", { name: "AI", exact: true }).click();
  const sidebar = page.getByRole("navigation", { name: "AI views" });
  await expect(sidebar.getByRole("button", { name: "+ New chat" })).toBeVisible();
  await sidebar.getByRole("radio", { name: "Automations", exact: true }).click();
  await expect(sidebar.getByRole("button", { name: "+ New chat" })).toHaveCount(0);
  await sidebar.getByRole("button", { name: "Workflows", exact: true }).click();
  await page.locator(".mds-workflow-card").first().getByRole("button", { name: "Run now" }).click();
  await expect(page.locator(".mds-run-panel > header .mds-status")).toHaveText("Completed");
  await expect(page.locator(".mds-run-meta")).toContainText("Default model");
  const details = page.locator(".run-details").first();
  await expect(details.locator("dl")).not.toBeVisible();
  await details.locator("summary").click();
  await expect(details.locator("dl")).toContainText("Trigger");
  await expect(page.locator(".right-wrap")).toHaveCount(0);
  await sidebar.getByRole("radio", { name: "Chats", exact: true }).click();
  await expect(sidebar.getByRole("button", { name: "+ New chat" })).toBeVisible();
  await expect(sidebar.getByRole("button", { name: "All runs" })).toHaveCount(0);
});

test("tables keep rich cells, save while typing, reorder with handles, and offer explicit source mode", async ({
  page,
}) => {
  await openVault(page);
  await page.evaluate(async () => {
    const m = (window as unknown as { __mosaic: { mockInvoke(c: string, a: object): Promise<unknown> } }).__mosaic;
    await m.mockInvoke("create_file", {
      path: "Visual table.md",
      content: "# Visual table\n\n| Name | Qty |\n| --- | ---: |\n| **Apple** | 3 |\n| Banana | 7 |\n\nAfter table.\n",
      root: null,
    });
  });
  await openMockPath(page, "Visual table.md");
  const table = page.locator(".cm-table-wrap");
  const first = table.locator("td").first();
  await first.click();
  await expect(first.locator("strong")).toHaveText("Apple");
  await first.evaluate((el) => {
    const range = document.createRange();
    range.selectNodeContents(el);
    range.collapse(false);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
  });
  await first.pressSequentially(" pear tree");
  await expect(first).toContainText("Apple pear tree");
  await expect.poll(() => readMockFile(page, "Visual table.md")).toContain("pear tree");
  await expect(first).toBeFocused();
  await table.getByRole("button", { name: "Row 1 options", exact: true }).press("Alt+ArrowDown");
  await expect(table.locator("tbody tr").first().locator("td").first()).toHaveText("Banana");
  await table.getByRole("button", { name: "Column 1 options", exact: true }).press("Alt+ArrowRight");
  await expect(table.locator("th").first()).toHaveText("Qty");
  await table.getByRole("button", { name: "Insert row 2", exact: true }).click();
  await expect(table.locator("tbody tr")).toHaveCount(3);
  await page.keyboard.press("ControlOrMeta+z");
  await expect(table.locator("tbody tr")).toHaveCount(2);
  await page.keyboard.press("ControlOrMeta+Shift+z");
  await expect(table.locator("tbody tr")).toHaveCount(3);
  await table.getByRole("button", { name: "Markdown", exact: true }).click();
  await expect(page.locator(".cm-table-wrap")).toHaveCount(0);
  await expect(page.locator(".cm-content")).toContainText("| Qty");
  await page.getByRole("button", { name: "Back to table", exact: true }).click();
  await expect(table).toBeVisible();
  await expect(table.locator("td strong,td b")).toContainText("Apple");
});

test("columns move onto adjacent handles; resizing stays within the page and is saved in the note", async ({
  page,
}) => {
  await openVault(page);
  await page.evaluate(async () => {
    const m = (window as unknown as { __mosaic: { mockInvoke(c: string, a: object): Promise<unknown> } }).__mosaic;
    await m.mockInvoke("create_file", {
      path: "Wide table.md",
      content: "# Wide table\n\n| Name | Qty | Owner |\n| --- | --- | --- |\n| Apple | 3 | Sam |\n\nAfter.\n",
      root: null,
    });
  });
  await openMockPath(page, "Wide table.md");
  const table = page.locator(".cm-table-wrap");
  await table
    .getByRole("button", { name: "Column 1 options", exact: true })
    .dragTo(table.getByRole("button", { name: "Column 2 options", exact: true }));
  await expect(table.locator("th")).toHaveText(["Qty", "Name", "Owner"]);
  await expect(table.locator("td")).toHaveText(["3", "Apple", "Sam"]);
  // The table spans the editor: as wide as its scroller, never wider.
  const scroll = table.locator(".cm-table-scroll");
  const fits = () => scroll.evaluate((el) => el.scrollWidth - el.clientWidth);
  await expect.poll(fits).toBeLessThanOrEqual(1);
  const resize = table.getByRole("separator", { name: "Resize column 2", exact: true });
  const before = Number(await resize.getAttribute("aria-valuenow"));
  await resize.focus();
  for (let i = 0; i < 30; i++) await resize.press("Shift+ArrowRight");
  // Column 2 grew at column 3's expense; the table didn't.
  expect(Number(await resize.getAttribute("aria-valuenow"))).toBeGreaterThan(before + 10);
  await expect.poll(fits).toBeLessThanOrEqual(1);
  await expect(table.getByRole("button", { name: "Column 3 options", exact: true })).toBeInViewport();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  // Widths travel with the note, as a comment directly above the table, hidden in the editor.
  await expect
    .poll(() => readMockFile(page, "Wide table.md"))
    .toMatch(/\n<!-- widths \d+ \d+ \d+ -->\n\| Qty\s*\| Name\s*\| Owner\s*\|/);
  await expect(page.locator(".cm-content")).not.toContainText("widths");
  // A narrower window reflows the table instead of overflowing.
  await page.setViewportSize({ width: 700, height: 800 });
  await expect.poll(fits).toBeLessThanOrEqual(1);
  // A cell's context menu stays short; structural commands live one level down.
  await table.locator("td").last().click({ button: "right" });
  const menu = page.getByRole("menu");
  await expect(menu.getByRole("menuitem")).toHaveCount(5);
  expect((await menu.boundingBox())!.height).toBeLessThan(230);
  await menu.getByRole("menuitem", { name: /^Column/ }).hover();
  await page.getByRole("menuitem", { name: "Move column left", exact: true }).click();
  await expect(table.locator("th")).toHaveText(["Qty", "Owner", "Name"]);
});

test("table drag handles move rows and columns, rectangle selection clears cells, and paste stays plain", async ({
  page,
}) => {
  await openVault(page);
  await page.evaluate(async () => {
    const m = (window as unknown as { __mosaic: { mockInvoke(c: string, a: object): Promise<unknown> } }).__mosaic;
    await m.mockInvoke("create_file", {
      path: "Table moves.md",
      content: "# Table moves\n\n| Name | Qty |\n| --- | --- |\n| Apple | 3 |\n| Banana | 7 |\n\nAfter.\n",
      root: null,
    });
  });
  await openMockPath(page, "Table moves.md");
  const table = page.locator(".cm-table-wrap");
  const last = table.locator("tbody tr").last().locator("td").first();
  const rowBounds = await last.boundingBox();
  await table
    .getByRole("button", { name: "Row 1 options", exact: true })
    .dragTo(last, { targetPosition: { x: 12, y: rowBounds!.height - 3 } });
  await expect(table.locator("td").first()).toHaveText("Banana");
  const header = table.locator("th").last();
  const headerBounds = await header.boundingBox();
  await table
    .getByRole("button", { name: "Column 1 options", exact: true })
    .dragTo(header, { targetPosition: { x: headerBounds!.width * 0.75, y: 10 } });
  await expect(table.locator("th").first()).toHaveText("Qty");
  await table.locator("td").first().click();
  await table
    .locator("td")
    .last()
    .click({ modifiers: ["Shift"] });
  await expect(table.locator(".table-selected")).toHaveCount(4);
  await table.getByRole("button", { name: "Bold", exact: true }).click();
  await expect(table.locator("td b,td strong")).toHaveCount(4);
  await page.keyboard.press("Backspace");
  await expect(table.locator("td")).toHaveText(["", "", "", ""]);
  await table.locator("td").first().click();
  await table
    .locator("td")
    .first()
    .evaluate((el) => {
      const clipboard = new DataTransfer();
      clipboard.setData("text/plain", "x|y\tnew\nnext\tlast");
      clipboard.setData("text/html", '<img src="x" onerror="alert(1)">');
      el.dispatchEvent(new ClipboardEvent("paste", { clipboardData: clipboard, bubbles: true, cancelable: true }));
    });
  await expect(table.locator("td")).toHaveText(["x|y", "new", "next", "last"]);
  await expect(table.locator("img")).toHaveCount(0);
  await expect.poll(() => readMockFile(page, "Table moves.md")).toContain("x\\|y");
});

test("a cell's chevron menu and shortcuts add, clear and delete, and the floating toolbar manages the table", async ({
  page,
}) => {
  await openVault(page);
  await page.evaluate(async () => {
    const m = (window as unknown as { __mosaic: { mockInvoke(c: string, a: object): Promise<unknown> } }).__mosaic;
    await m.mockInvoke("create_file", {
      path: "Cell menu.md",
      content: "# Cell menu\n\n| Name | Qty |\n| --- | --- |\n| Apple | 3 |\n\nAfter table.\n",
      root: null,
    });
  });
  await openMockPath(page, "Cell menu.md");
  const table = page.locator(".cm-table-wrap");
  const before = await page.locator(".cm-content").boundingBox();
  await table.locator("td").first().click();
  // Focusing a table shows its toolbar without moving the note.
  expect((await page.locator(".cm-content").boundingBox())!.y).toBe(before!.y);
  const chevron = table.getByRole("button", { name: "Cell options", exact: true });
  await chevron.click();
  // The item's name includes its shortcut hint (⌃⌥→).
  await page.getByRole("menuitem", { name: /^Add column right/ }).click();
  await expect(table.locator("th")).toHaveCount(3);
  await expect(table.locator("td").nth(1)).toBeFocused();
  await page.keyboard.press("Control+Alt+ArrowDown");
  await expect(table.locator("tbody tr")).toHaveCount(2);
  await table.locator("td").nth(1).click();
  await table.getByRole("button", { name: "Cell options", exact: true }).click();
  await page.getByRole("menuitem", { name: "Delete column", exact: true }).click();
  await expect(table.locator("th")).toHaveCount(2);
  await table.locator("td").first().click();
  await table.getByRole("button", { name: "Cell options", exact: true }).click();
  await page.getByRole("menuitem", { name: "Clear cell", exact: true }).click();
  await expect(table.locator("td").first()).toHaveText("");
  // Distribute writes equal widths into the note.
  await table.getByRole("button", { name: "Distribute columns", exact: true }).click();
  await expect.poll(() => readMockFile(page, "Cell menu.md")).toContain("<!-- widths 50 50 -->\n| Name");
  await table.getByRole("button", { name: "More table options", exact: true }).click();
  await page.getByRole("menuitem", { name: "Delete table", exact: true }).click();
  await expect(page.locator(".cm-table-wrap")).toHaveCount(0);
  await expect.poll(() => readMockFile(page, "Cell menu.md")).toBe("# Cell menu\n\nAfter table.\n");
});

test("arrowing into a table with saved widths enters its header and keeps the widths comment", async ({ page }) => {
  await openVault(page);
  await page.evaluate(async () => {
    const m = (window as unknown as { __mosaic: { mockInvoke(c: string, a: object): Promise<unknown> } }).__mosaic;
    await m.mockInvoke("create_file", {
      path: "Widths keys.md",
      content: "# Widths keys\n\nIntro\n\n<!-- widths 40 60 -->\n| A | B |\n| --- | --- |\n| 1 | 2 |\n\nAfter\n",
      root: null,
    });
  });
  await openMockPath(page, "Widths keys.md");
  const table = page.locator(".cm-table-wrap");
  await page.locator(".cm-line", { hasText: "Intro" }).click();
  await page.keyboard.press("End");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ArrowDown");
  await expect(table.locator("th").first()).toBeFocused();
  await page.keyboard.type("X");
  await expect.poll(() => readMockFile(page, "Widths keys.md")).toContain("<!-- widths 40 60 -->\n| XA");
});

test("a table changed outside the editor while a cell is focused keeps that cell focused and says so", async ({
  page,
}) => {
  await openVault(page);
  const content = "# Outside\n\n| A | B |\n| --- | --- |\n| 1 | 2 |\n\nAfter\n";
  await page.evaluate(async (text) => {
    const m = (window as unknown as { __mosaic: { mockInvoke(c: string, a: object): Promise<unknown> } }).__mosaic;
    await m.mockInvoke("create_file", { path: "Outside.md", content: text, root: null });
  }, content);
  await openMockPath(page, "Outside.md");
  const table = page.locator(".cm-table-wrap");
  await table.locator("td").first().click();
  // An agent edits another cell of the same table.
  await page.evaluate(
    async (text) => {
      const m = (
        window as unknown as {
          __mosaic: { mockInvoke(c: string, a: object): Promise<unknown>; external(p: string[]): void };
        }
      ).__mosaic;
      await m.mockInvoke("write_file", { path: "Outside.md", content: text, expectedHash: null });
      m.external(["Outside.md"]);
    },
    content.replace("| 1 | 2 |", "| 1 | 22 |"),
  );
  await expect(table.locator("td").nth(1)).toHaveText("22");
  await expect(table.locator("td").first()).toBeFocused();
  await expect(table.getByRole("status")).toHaveText("This table was changed outside the editor.");
  expect(await readMockFile(page, "Outside.md")).toBe(content.replace("| 1 | 2 |", "| 1 | 22 |"));
});

/** Drags a block handle onto `target` with gradual pointer moves (WebKit starts a drag only then). */
async function dragHandle(page: Page, handle: Locator, target: Locator, place: "top" | "bottom") {
  const from = (await handle.boundingBox())!;
  const to = (await target.boundingBox())!;
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await page.mouse.down();
  for (let i = 1; i <= 5; i++) await page.mouse.move(from.x + from.width / 2 + i * 2, from.y + from.height / 2 + i * 2);
  const y = place === "top" ? to.y + 2 : to.y + to.height - 2;
  await page.mouse.move(to.x + 4, (from.y + y) / 2, { steps: 4 });
  await page.mouse.move(to.x + 4, y, { steps: 4 });
  await page.mouse.up();
}

async function blockNote(page: Page, file: string, content: string) {
  await openVault(page);
  await page.evaluate(
    async ([path, text]) => {
      const m = (window as unknown as { __mosaic: { mockInvoke(c: string, a: object): Promise<unknown> } }).__mosaic;
      await m.mockInvoke("create_file", { path, content: text, root: null });
    },
    [file, content],
  );
  await openMockPath(page, file);
  return page.locator(".md-editor .cm-content");
}

test("every block has a + and a drag handle; dragging moves it and keeps the note's shape", async ({ page }) => {
  const editor = await blockNote(page, "Blocks.md", "# Blocks\n\nFirst para.\n\nSecond para.\n\nThird para.\n");
  const handle = page.getByRole("button", { name: "Move block", exact: true });
  // Nothing shows until a block is hovered.
  await page.mouse.move(1, 1);
  await expect(handle).toBeHidden();
  await editor.getByText("First para.").hover();
  await expect(handle).toBeVisible();
  await expect(page.getByRole("button", { name: "Add a block below", exact: true })).toBeVisible();
  await dragHandle(page, handle, editor.getByText("Third para."), "bottom");
  await expect
    .poll(() => readMockFile(page, "Blocks.md"))
    .toBe("# Blocks\n\nSecond para.\n\nThird para.\n\nFirst para.\n");
  // One undo step puts it back.
  await editor.click();
  await page.keyboard.press("ControlOrMeta+z");
  await expect
    .poll(() => readMockFile(page, "Blocks.md"))
    .toBe("# Blocks\n\nFirst para.\n\nSecond para.\n\nThird para.\n");
});

test("a heading drags with its section, numbered sections are renumbered", async ({ page }) => {
  const editor = await blockNote(page, "Sections.md", "## 1. Alpha\n\nAlpha text.\n\n## 2. Beta\n\nBeta text.\n");
  await editor.getByText("2. Beta").hover();
  const handle = page.getByRole("button", { name: "Move section", exact: true });
  await expect(handle).toBeVisible();
  await dragHandle(page, handle, editor.getByText("1. Alpha"), "top");
  await expect
    .poll(() => readMockFile(page, "Sections.md"))
    .toBe("## 1. Beta\n\nBeta text.\n\n## 2. Alpha\n\nAlpha text.\n");
});

test("list items move with their children; the focused handle moves a block with the arrow keys", async ({ page }) => {
  const editor = await blockNote(page, "List.md", "# List\n\n- one\n  - child\n- two\n- three\n");
  await editor.locator(".cm-line", { hasText: "one" }).hover();
  const handle = page.getByRole("button", { name: "Move block", exact: true });
  await handle.focus();
  await handle.press("ArrowDown");
  await expect.poll(() => readMockFile(page, "List.md")).toBe("# List\n\n- two\n- one\n  - child\n- three\n");
  await handle.press("ArrowDown");
  await expect.poll(() => readMockFile(page, "List.md")).toBe("# List\n\n- two\n- three\n- one\n  - child\n");
  // Back to the top of its list, and down again: the handle still moves the item, not the list.
  await handle.press("ArrowUp");
  await handle.press("ArrowUp");
  await expect.poll(() => readMockFile(page, "List.md")).toBe("# List\n\n- one\n  - child\n- two\n- three\n");
  await handle.press("ArrowDown");
  await expect.poll(() => readMockFile(page, "List.md")).toBe("# List\n\n- two\n- one\n  - child\n- three\n");
});

test("+ opens the slash menu on a new paragraph; Escape takes it away again", async ({ page }) => {
  const editor = await blockNote(page, "Plus.md", "# Plus\n\nFirst.\n\nLast.\n");
  await editor.getByText("First.").hover();
  await page.getByRole("button", { name: "Add a block below", exact: true }).click();
  const menu = page.locator(".cm-slash-menu");
  await expect(menu).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(menu).toBeHidden();
  await expect.poll(() => readMockFile(page, "Plus.md")).toBe("# Plus\n\nFirst.\n\nLast.\n");
  await editor.getByText("First.").hover();
  await page.getByRole("button", { name: "Add a block below", exact: true }).click();
  await expect(menu).toBeVisible();
  await page.keyboard.type("quote");
  await expect(menu.locator("li[aria-selected]")).toContainText("Quote");
  await page.keyboard.press("Enter");
  await page.keyboard.type("Quoted");
  await expect.poll(() => readMockFile(page, "Plus.md")).toBe("# Plus\n\nFirst.\n\n> Quoted\n\nLast.\n");
});

test("a table is a block too: its handle shows beside it", async ({ page }) => {
  await blockNote(page, "Table block.md", "# T\n\n| a | b |\n| --- | --- |\n| 1 | 2 |\n\nAfter.\n");
  await page.locator(".cm-table-wrap td").first().hover();
  await expect(page.getByRole("button", { name: "Move block", exact: true })).toBeVisible();
});

test("the slash menu inserts a panel, which renders with its colour and icon", async ({ page }) => {
  const editor = await blockNote(page, "Panel.md", "# Panel\n\nFirst.\n");
  await editor.getByText("First.").click();
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  await page.keyboard.press("Enter");
  await page.keyboard.type("/warn");
  const menu = page.locator(".cm-slash-menu");
  // Wait for the menu to finish filtering on the last letter, and for CodeMirror's short guard against
  // accepting an option the moment it appears.
  await expect(menu.locator("li")).toHaveCount(1);
  await page.waitForTimeout(150);
  await expect(menu.locator("li[aria-selected]")).toContainText("Warning panel");
  await expect(menu.locator("li[aria-selected] .cm-slash-hint")).toHaveText("> [!warning]");
  await page.keyboard.press("Enter");
  await page.keyboard.type("Mind the gap");
  await expect.poll(() => readMockFile(page, "Panel.md")).toBe("# Panel\n\nFirst.\n\n> [!warning]\n> Mind the gap\n");
  const panel = editor.locator(".cm-callout-warning");
  await expect(panel).toHaveCount(2);
  await expect(editor.locator(".cm-callout-icon")).toHaveAttribute("aria-label", "Warning");
  await expect(editor.locator(".cm-callout-default-title")).toHaveText("Warning");
  await expect(editor).not.toContainText("[!warning]");
});

test("the slash menu opens in the middle of a line and inserts today's date there", async ({ page }) => {
  const editor = await blockNote(page, "Dated.md", "# Dated\n\nMeeting on\n");
  await editor.getByText("Meeting on").click();
  await page.keyboard.press("End");
  await page.keyboard.type(" /date");
  const menu = page.locator(".cm-slash-menu");
  await expect(menu.locator("li").first()).toContainText("Date");
  await page.waitForTimeout(150);
  await expect(menu.locator("li[aria-selected]")).toContainText("Date");
  await expect(menu.locator("li[aria-selected] .cm-slash-hint")).toHaveText(/^\d{2}\.\d{2}\.\d{4}$/);
  await page.keyboard.press("Enter");
  await page.keyboard.type(" with Bob");
  await expect
    .poll(() => readMockFile(page, "Dated.md"))
    .toMatch(/^# Dated\n\nMeeting on \d{2}\.\d{2}\.\d{4} with Bob\n$/);
  // A space right after a slash in a sentence closes the menu, so Enter starts a new line as usual.
  await page.keyboard.type(" and / or");
  await expect(menu).toBeHidden();
  await page.keyboard.press("Enter");
  await expect.poll(() => readMockFile(page, "Dated.md")).toMatch(/with Bob and \/ or\n\n?$/);
});

test("moving and typing in a list never shifts its lines; Home and Backspace work after hidden bullets", async ({
  page,
}) => {
  const editor = await blockNote(
    page,
    "Steady.md",
    "# Steady\n\n- first item\n- second item\n  - nested\n- third\n\nAfter.\n",
  );
  const lines = () =>
    editor
      .locator(".cm-line")
      .evaluateAll((els) => els.slice(2, 6).map((l) => [l.textContent, Math.round(l.getBoundingClientRect().left)]));
  const before = await lines();
  expect(before.map(([text]) => text)).toEqual(["• first item", "• second item", "  ◦ nested", "• third"]);
  await editor.getByText("After.").click();
  for (const key of ["ArrowUp", "ArrowUp", "ArrowLeft", "ArrowLeft", "ArrowUp", "ArrowRight", "ArrowUp"]) {
    await page.keyboard.press(key);
    expect(await lines()).toEqual(before);
  }
  await page.keyboard.press("End");
  await page.keyboard.type(` it's "quoted" *x* _y_ \`z\``);
  await expect.poll(async () => (await lines())[1][0]).toBe('• second item it\'s "quoted" x y z');
  // Home goes to the start of the item's text, not in front of its hidden "- ".
  await page.keyboard.press("Home");
  await page.keyboard.type("A ");
  await expect.poll(() => readMockFile(page, "Steady.md")).toContain('\n- A second item it\'s "quoted" *x* _y_ `z`\n');
  // Backspace at the start of the text removes the bullet: the text joins the item above as its next line.
  await page.keyboard.press("Home");
  await page.keyboard.press("Backspace");
  await expect.poll(() => readMockFile(page, "Steady.md")).toContain("\n- first item\n  A second item");
});

test("the fixed toolbar sets text styles, marks and lists, and stays put while the note scrolls", async ({ page }) => {
  const filler = Array.from({ length: 80 }, (_, i) => `Line ${i + 1}.`).join("\n\n");
  const editor = await blockNote(page, "Toolbar.md", `Make this a heading\n\nSome words here\n\n${filler}\n`);
  const toolbar = page.getByRole("toolbar", { name: "Format text" });
  const style = toolbar.getByRole("combobox", { name: "Text style" });
  await editor.getByText("Make this a heading").click();
  await expect(style).toHaveValue("0");
  await style.selectOption("2");
  await expect.poll(() => readMockFile(page, "Toolbar.md")).toMatch(/^## Make this a heading\n/);
  await expect(style).toHaveValue("2");
  await style.selectOption("0");
  await expect.poll(() => readMockFile(page, "Toolbar.md")).toMatch(/^Make this a heading\n/);

  await editor.getByText("Some words here").click();
  await page.keyboard.press("Home");
  await page.keyboard.press("Shift+End");
  await toolbar.getByRole("button", { name: "Strikethrough" }).click();
  await expect.poll(() => readMockFile(page, "Toolbar.md")).toContain("\n~~Some words here~~\n");
  await toolbar.getByRole("button", { name: "Bullet list" }).click();
  await expect.poll(() => readMockFile(page, "Toolbar.md")).toContain("\n- ~~Some words here~~\n");
  await expect(toolbar.getByRole("button", { name: "Bullet list" })).toHaveAttribute("aria-pressed", "true");
  await toolbar.getByRole("button", { name: "Checklist" }).click();
  await expect.poll(() => readMockFile(page, "Toolbar.md")).toContain("\n- [ ] ~~Some words here~~\n");

  // Scroll the note well down: the toolbar stays where it is.
  const top = await toolbar.boundingBox();
  await editor.getByText("Some words here").hover();
  for (let i = 0; i < 10; i++) await page.mouse.wheel(0, 400);
  await expect.poll(() => page.locator(".md-editor .cm-scroller").evaluate((el) => el.scrollTop)).toBeGreaterThan(1000);
  await expect(toolbar).toBeInViewport();
  expect(await toolbar.boundingBox()).toEqual(top);
});

test("the table toolbar works where clicked buttons don't take focus (macOS WebKit)", async ({ page }) => {
  // As in Safari and the macOS app: pressing a button or select doesn't focus it; focus just leaves.
  await page.addInitScript(() =>
    window.addEventListener("mousedown", (event) => {
      const target = (event.target as HTMLElement).closest?.("button, select");
      if (!target || event.defaultPrevented) return;
      event.preventDefault();
      (document.activeElement as HTMLElement | null)?.blur?.();
    }),
  );
  await openVault(page);
  await page.evaluate(async () => {
    const m = (window as unknown as { __mosaic: { mockInvoke(c: string, a: object): Promise<unknown> } }).__mosaic;
    await m.mockInvoke("create_file", {
      path: "Mac table.md",
      content: "# Mac table\n\n| a | b |\n| --- | --- |\n| 1 | 2 |\n\nAfter.\n",
      root: null,
    });
  });
  await openMockPath(page, "Mac table.md");
  await page.locator(".cm-table-wrap td").first().click();
  const toolbar = page.getByRole("group", { name: "Table editing", exact: true });
  await toolbar.getByRole("button", { name: "Distribute columns", exact: true }).click();
  await expect.poll(() => readMockFile(page, "Mac table.md")).toContain("<!-- widths 50 50 -->");
  await toolbar.getByRole("button", { name: "Markdown", exact: true }).click();
  await expect(page.getByRole("button", { name: "Back to table", exact: true })).toBeVisible();
});
