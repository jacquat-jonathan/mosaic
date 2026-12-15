import { expect, test, type Page } from "@playwright/test";

const nav = (page: Page) => page.getByRole("navigation", { name: "AI views", exact: true });
async function openWorkflows(page: Page) {
  await page.goto("/");
  await page.getByRole("button", { name: "Open folder…", exact: true }).click();
  await page.getByRole("tab", { name: "AI", exact: true }).click();
  await page.getByRole("radio", { name: "Automations", exact: true }).click();
  await nav(page).getByRole("button", { name: "Workflows", exact: true }).click();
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

test("a run that ends while you are elsewhere is an unread result in All runs until read", async ({ page }) => {
  await openWorkflows(page);
  await expect(nav(page).getByRole("button", { name: "All runs", exact: true })).toBeVisible();
  // A scheduled run ends in the background: nothing about it is on screen.
  await mock(page, "tessera_run", { name: "weekly-review", reply: null });
  const runs = nav(page).getByRole("button", { name: "All runs · 1 new", exact: true });
  await expect(runs).toBeVisible();
  await runs.click();
  const results = page.getByRole("region", { name: "Latest results" });
  await expect(results.getByText("1 unread")).toBeVisible();
  const result = results.getByRole("article").first();
  await expect(result).toHaveAttribute("aria-label", /^Weekly review, .*, unread$/);
  await expect(result).toContainText("Mock run completed. No files were changed.");
  await result.getByRole("button", { name: "Mark as read", exact: true }).click();
  await expect(result).toHaveAttribute("aria-label", /^Weekly review, [^,]+, [^,]+$/);
  await expect(nav(page).getByRole("button", { name: "All runs", exact: true })).toBeVisible();
  // The ledger of every run is still below.
  await expect(page.getByRole("heading", { name: "Every run", exact: true })).toBeVisible();

  // Opening a run's log reads it too.
  await mock(page, "tessera_run", { name: "inbox-triage", reply: null });
  await expect(nav(page).getByRole("button", { name: "All runs · 1 new", exact: true })).toBeVisible();
  await results.getByRole("article").first().getByRole("button", { name: "Open run log", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Run log", exact: true })).toBeVisible();
  await expect(nav(page).getByRole("button", { name: "All runs", exact: true })).toBeVisible();
});

test("a workflow saved as a ready-made workflow is offered under Yours, with shell commands off, and can be removed", async ({
  page,
}) => {
  await openWorkflows(page);
  await mock(page, "write_file", {
    path: "Agents/Deploy notes.md",
    content:
      '---\ndescription: "Builds the notes site"\nschedule: daily 07:00\nshell: on\n---\nBuild the notes site.\n',
    expectedHash: null,
    generation: "",
  });
  const card = page
    .getByRole("group", { name: "Workflow catalog", exact: true })
    .getByRole("article", { name: "Deploy notes", exact: true });
  await expect(card).toBeVisible();
  await card.getByRole("button", { name: "More actions for Deploy notes", exact: true }).click();
  await page.getByRole("menuitem", { name: /^Save as ready-made workflow…/ }).click();
  const prompt = page.getByRole("dialog", { name: "Save as ready-made workflow" });
  await prompt.getByRole("textbox").fill("Site deploy");
  await prompt.getByRole("button", { name: "OK", exact: true }).click();
  await expect(
    page.getByText(/Saved “Site deploy” to your ready-made workflows, with shell commands off/),
  ).toBeVisible();
  const stored = await mock<{ content: string }>(page, "read_file", {
    path: "Agents/Workflow templates/Site deploy.md",
  });
  expect(stored.content).not.toMatch(/^shell:/m);
  expect(stored.content).toMatch(/^needs-shell: true$/m);
  // Never a workflow of its own: not listed, so never run, scheduled or published.
  await expect(
    page.getByRole("group", { name: "Workflow catalog", exact: true }).getByRole("article", { name: "Site deploy" }),
  ).toHaveCount(0);

  await page.getByRole("button", { name: "Start from a ready-made workflow…", exact: true }).click();
  const picker = page.getByRole("dialog", { name: "Start from a ready-made workflow" });
  const yours = picker.getByRole("group", { name: "Yours", exact: true });
  await expect(yours.getByRole("option")).toHaveCount(1);
  await expect(picker.getByRole("group", { name: "Ready-made", exact: true }).getByRole("option")).toHaveCount(11);
  await yours.getByRole("option", { name: /^Site deploy/ }).click();
  const editor = page.getByRole("group", { name: "Workflow editor", exact: true });
  await expect(editor.getByText(/Starts from the ready-made workflow/)).toContainText("Site deploy");
  await expect(editor.getByLabel("Instructions", { exact: true })).toHaveValue("Build the notes site.");
  await expect(editor.getByText(/The workflow this was saved from ran shell commands/)).toBeVisible();
  await expect(editor.getByRole("switch", { name: "Shell commands", exact: true })).toHaveAttribute(
    "aria-checked",
    "false",
  );

  await nav(page).getByRole("button", { name: "Workflows", exact: true }).click();
  await page.getByRole("button", { name: "Start from a ready-made workflow…", exact: true }).click();
  await picker.getByRole("button", { name: "Remove “Site deploy” from your ready-made workflows" }).click();
  await page
    .getByRole("dialog", { name: /Remove “Site deploy”/ })
    .getByRole("button", { name: "Remove", exact: true })
    .click();
  await expect(picker.getByRole("group", { name: "Yours" })).toHaveCount(0);
  await expect(picker.getByRole("option")).toHaveCount(11);
});

test("daily-note settings offer the planning template, made once and kept", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Open folder…", exact: true }).click();
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page
    .getByRole("navigation", { name: "Settings sections", exact: true })
    .getByRole("button", { name: "Vault folders", exact: true })
    .click();
  await page.getByRole("switch", { name: "Enable daily notes", exact: true }).click();
  const use = page.getByRole("button", { name: "Planning template", exact: true });
  await expect(use).toHaveText("Use the planning template");
  await use.click();
  await expect(
    page.getByText("Created Templates/Daily planning.md and made it the daily note template."),
  ).toBeVisible();
  await expect(use).toHaveText("Planning template in use");
  await expect(use).toBeDisabled();
  const note = await mock<{ content: string }>(page, "read_file", { path: "Templates/Daily planning.md" });
  expect(note.content).toContain("## Today");
  expect(note.content).toContain("## End of day");
});
