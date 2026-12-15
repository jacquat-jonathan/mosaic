import { expect, test, type Page } from "@playwright/test";

async function openWorkflows(page: Page) {
  await page.goto("/");
  await page.getByRole("button", { name: "Open folder…", exact: true }).click();
  await page.getByRole("tab", { name: "AI", exact: true }).click();
  await page.getByRole("radio", { name: "Automations", exact: true }).click();
  await page
    .getByRole("navigation", { name: "AI views", exact: true })
    .getByRole("button", { name: "Workflows", exact: true })
    .click();
}
async function pick(page: Page, title: string) {
  await page.getByRole("button", { name: "Start from a ready-made workflow…", exact: true }).click();
  const picker = page.getByRole("dialog", { name: "Start from a ready-made workflow" });
  await expect(picker.getByRole("option")).toHaveCount(11);
  await picker.getByRole("option", { name: new RegExp(`^${title}`) }).click();
}
async function mock<T>(page: Page, command: string, args: object = {}) {
  return page.evaluate(
    async ({ command, args }) =>
      (
        window as unknown as { __mosaic: { mockInvoke(command: string, args: object): Promise<unknown> } }
      ).__mosaic.mockInvoke(command, args),
    { command, args },
  ) as Promise<T>;
}

test("a ready-made workflow opens the form filled in, and saves into the list with its schedule", async ({ page }) => {
  await openWorkflows(page);
  await pick(page, "Weekly review");
  const editor = page.getByRole("group", { name: "Workflow editor", exact: true });
  await expect(editor.getByText(/Starts from the ready-made workflow/)).toContainText("Weekly review");
  await expect(editor.getByLabel("Name", { exact: true })).toHaveValue("Weekly review");
  await expect(editor.getByLabel("Instructions", { exact: true })).toHaveValue(/Reviews\/<YYYY>-W<ww>\.md/);
  await expect(editor.getByRole("switch", { name: "Run on a schedule", exact: true })).toHaveAttribute(
    "aria-checked",
    "true",
  );
  await expect(editor.getByLabel("Schedule", { exact: true })).toHaveValue("fri");
  await expect(editor.getByLabel("Local time", { exact: true })).toHaveValue("16:00");
  await expect(editor.getByLabel("Review behavior", { exact: true })).toHaveValue("folders");
  await expect(editor.getByRole("group", { name: "May change without review", exact: true })).toContainText("Reviews");
  // The mock vault has a "Weekly review" already: the name must be changed, like any other field.
  await editor.getByRole("button", { name: "Create workflow", exact: true }).click();
  await expect(editor.getByRole("alert")).toContainText("already has the name weekly-review");
  await editor.getByLabel("Name", { exact: true }).fill("Team weekly review");
  await editor.getByRole("button", { name: "Create workflow", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Team weekly review", level: 1, exact: true })).toBeVisible();
  const source = await mock<{ content: string }>(page, "read_file", { path: "Agents/Team weekly review.md" });
  expect(source.content).toContain("schedule: fri 16:00");
  expect(source.content).toContain("- Reviews");
  expect(source.content).not.toContain("shell");
  await page
    .getByRole("navigation", { name: "AI views", exact: true })
    .getByRole("button", { name: "Workflows", exact: true })
    .click();
  const card = page
    .getByRole("group", { name: "Workflow catalog", exact: true })
    .getByRole("article")
    .filter({ hasText: "Team weekly review" });
  await expect(card).toContainText("fri 16:00");
});

test("the dev-server workflow says it needs shell commands and keeps them off unless switched on", async ({ page }) => {
  await openWorkflows(page);
  await pick(page, "Start a dev server");
  const editor = page.getByRole("group", { name: "Workflow editor", exact: true });
  const needsShell = editor.getByText(/This workflow needs Shell commands/);
  await expect(needsShell).toBeVisible();
  await expect(needsShell).toContainText("Mosaic never stops the server");
  const shell = editor.getByRole("switch", { name: "Shell commands", exact: true });
  await expect(shell).toHaveAttribute("aria-checked", "false");
  await expect(editor.getByLabel("Question to ask first (optional)", { exact: true })).toHaveValue(
    "Which project folder (full path) and start command?",
  );
  await editor.getByRole("button", { name: "Create workflow", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Start a dev server", level: 1, exact: true })).toBeVisible();
  let source = await mock<{ content: string }>(page, "read_file", { path: "Agents/Start a dev server.md" });
  expect(source.content).not.toContain("shell:");

  // Turned on by the person before saving, it is saved on.
  await page
    .getByRole("navigation", { name: "AI views", exact: true })
    .getByRole("button", { name: "Workflows", exact: true })
    .click();
  await pick(page, "Start a dev server");
  await editor.getByLabel("Name", { exact: true }).fill("Start the site");
  await editor.getByRole("switch", { name: "Shell commands", exact: true }).click();
  await expect(editor.getByText(/This workflow needs Shell commands/)).toHaveCount(0);
  await editor.getByRole("button", { name: "Create workflow", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Start the site", level: 1, exact: true })).toBeVisible();
  source = await mock<{ content: string }>(page, "read_file", { path: "Agents/Start the site.md" });
  expect(source.content).toContain("shell: on");
});
