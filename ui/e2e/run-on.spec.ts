import { expect, test } from "@playwright/test";

test("run a workflow on a note from the tree, answer its question and follow the run", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Open folder…", exact: true }).click();
  await page.getByRole("tab", { name: "AI", exact: true }).click();
  await page.getByRole("radio", { name: "Automations", exact: true }).click();
  await page
    .getByRole("navigation", { name: "AI views", exact: true })
    .getByRole("button", { name: "Workflows", exact: true })
    .click();
  await page.getByRole("button", { name: "Create workflow", exact: true }).click();
  const editor = page.getByRole("group", { name: "Workflow editor", exact: true });
  await editor.getByLabel("Name", { exact: true }).fill("Summarize note");
  await editor.getByLabel("Instructions", { exact: true }).fill("Summarize the note.");
  await editor.getByRole("checkbox", { name: "Notes", exact: true }).check();
  await editor.getByLabel("Question to ask first (optional)", { exact: true }).fill("What should it focus on?");
  await editor.getByRole("button", { name: "Create workflow", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Summarize note", level: 1, exact: true })).toBeVisible();

  await page.getByRole("tab", { name: "Files", exact: true }).click();
  await page.getByRole("treeitem", { name: /^Welcome/ }).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Run workflow", exact: true }).hover();
  await page.getByRole("menuitem", { name: "Summarize note…", exact: true }).click();
  await page.getByRole("dialog").getByRole("textbox").fill("The decisions");
  await page.getByRole("dialog").getByRole("button", { name: "OK", exact: true }).click();

  const message = page.getByRole("status");
  await expect(message).toContainText("Summarize note is running on");
  await expect(message).toContainText("Welcome");

  await page.evaluate(async () => {
    const { __mosaic } = window as unknown as {
      __mosaic: {
        mockInvoke(command: string, args: object): Promise<{ runs: { id: number; agent: string; status: string }[] }>;
        finishMockRun(id: number): void;
      };
    };
    const { runs } = await __mosaic.mockInvoke("tessera_status", {});
    const run = runs.find((r) => r.agent === "summarize-note" && r.status === "running");
    if (!run) throw new Error("the run isn't running");
    __mosaic.finishMockRun(run.id);
  });
  await expect(message).toContainText("Summarize note finished on");
});
