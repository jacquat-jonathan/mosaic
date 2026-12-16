import { expect, openVaultByButton, test } from "./fixtures";
import { openMockPath } from "./helpers";

test("exercise the bundled file viewers and settings surfaces", async ({ page }) => {
  test.setTimeout(60_000);
  await openVaultByButton(page);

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
    const preview = page.getByRole("region", { name: `${marker} preview`, exact: true });
    await expect(preview.locator(".rendered-host svg").first()).toBeVisible();
    await expect(preview).not.toHaveAttribute("aria-busy", "true");
    await page.getByRole("radio", { name: "Source", exact: true }).click();
  }

  await openMockPath(page, "Attachments/diagram.svg");
  await expect(page.locator(".image-viewer img")).toBeVisible();
  await openMockPath(page, "Docs/sample.pdf");
  await expect(page.getByText("2 pages")).toBeVisible();
  // Let the first page finish drawing, text layer included, before moving on.
  await expect(page.locator(".pdf-page .pdf-text-layer span").first()).toBeVisible();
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

test("manage workflows and inspect every AI workspace", async ({ vault: page }) => {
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

test("Ledger activity keeps reviews first and exposes history and undo beside each file", async ({ vault: page }) => {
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

test("chat with the assistant and manage the saved conversation", async ({ vault: page }) => {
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

test("release notes wrap inside a narrow settings pane", async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 700 });
  await openVaultByButton(page);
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

test("Focused separates chat history from automation navigation and compacts run metadata", async ({ vault: page }) => {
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
