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

test("run a workflow on selected text from the toolbar and the palette", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Open folder…", exact: true }).click();
  await page.getByRole("treeitem", { name: "Ideas", exact: true }).click();
  const note = page.locator(".cm-content");
  await note.click();
  await note.press("ControlOrMeta+a");
  await page.keyboard.insertText("Translate this line\nLeave this one");
  const selectFirstLine = async () => {
    await note.press("ControlOrMeta+Home");
    await note.press("Shift+End");
  };
  await selectFirstLine();
  const toolbar = page.getByRole("toolbar", { name: "Format selected text", exact: true });
  const run = toolbar.getByRole("button", { name: "Run workflow on selected text", exact: true });
  await expect(toolbar.getByRole("button")).toHaveCount(4);
  await expect(run).toHaveCount(0);

  await page.getByRole("tab", { name: "AI", exact: true }).click();
  await page.getByRole("radio", { name: "Automations", exact: true }).click();
  await page
    .getByRole("navigation", { name: "AI views", exact: true })
    .getByRole("button", { name: "Workflows", exact: true })
    .click();
  await page.getByRole("button", { name: "Create workflow", exact: true }).click();
  const editor = page.getByRole("group", { name: "Workflow editor", exact: true });
  await editor.getByLabel("Name", { exact: true }).fill("Translate");
  await editor.getByLabel("Instructions", { exact: true }).fill("Translate the text.");
  await editor.getByRole("checkbox", { name: "Selected text", exact: true }).check();
  await editor.getByLabel("Question to ask first (optional)", { exact: true }).fill("Which language?");
  await editor.getByRole("button", { name: "Create workflow", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Translate", level: 1, exact: true })).toBeVisible();

  await page.getByRole("tab", { name: "Ideas Close tab", exact: true }).click();
  await note.click();
  await selectFirstLine();
  await expect(run).toBeVisible();

  // The note's own right-click menu stays the system's.
  await page.evaluate(() =>
    window.addEventListener("contextmenu", (event) => {
      document.body.dataset.nativeMenu = String(!event.defaultPrevented);
    }),
  );
  await note.locator(".cm-line").first().click({ button: "right" });
  await expect(page.locator("body")).toHaveAttribute("data-native-menu", "true");
  await expect(page.getByRole("menu")).toHaveCount(0);

  await selectFirstLine();
  const bounds = (await run.boundingBox())!;
  await run.click();
  const item = page.getByRole("menuitem", { name: "Translate…", exact: true });
  await expect(item).toBeVisible();
  const menu = (await page.getByRole("menu").boundingBox())!;
  expect(Math.abs(menu.x - bounds.x)).toBeLessThan(3);
  expect(menu.y).toBeGreaterThanOrEqual(bounds.y + bounds.height);
  const backInNote = async () => {
    await expect(page.getByRole("menu")).toHaveCount(0);
    await expect(note).toBeFocused();
    await expect(run).toBeVisible();
    expect(await page.evaluate(() => String(window.getSelection()))).toBe("Translate this line");
  };
  await page.keyboard.press("Escape");
  await backInNote();

  // Its button toggles the menu: a second press closes it, and typing replaces the text still selected.
  await run.click();
  await expect(item).toBeVisible();
  await run.click();
  await backInNote();
  await page.keyboard.type("Typed");
  await expect(note.locator(".cm-line")).toHaveText(["Typed", "Leave this one"]);
  await page.keyboard.press("ControlOrMeta+z");
  await expect(note.locator(".cm-line")).toHaveText(["Translate this line", "Leave this one"]);
  await selectFirstLine();

  // So does cancelling the question.
  await run.click();
  await item.click();
  await page.getByRole("dialog").getByRole("button", { name: "Cancel", exact: true }).click();
  await backInNote();

  const answer = async (reply: string) => {
    await page.getByRole("dialog", { name: "Which language?" }).getByRole("textbox").fill(reply);
    await page.getByRole("dialog").getByRole("button", { name: "OK", exact: true }).click();
  };
  // Not the note details' "Loading backlinks…", which each save shows for a moment.
  const message = page.getByRole("status").filter({ hasText: "Translate" });
  const runs = () =>
    page.evaluate(async () => {
      const { __mosaic } = window as unknown as {
        __mosaic: { mockInvoke(command: string, args: object): Promise<{ runs: Record<string, unknown>[] }> };
      };
      const { runs } = await __mosaic.mockInvoke("tessera_status", {});
      return runs.filter((r) => r.agent === "translate").map((r) => ({ id: r.id, subject: r.subject, reply: r.reply }));
    });
  // A run's record doesn't keep the selected text.
  const subject = { kind: "selection", path: "Ideas.md", title: "Ideas", task_id: null };
  await run.click();
  await item.click();
  await answer("French");
  await expect(message).toContainText("Translate is running on selected text in");
  expect(await runs()).toEqual([{ id: expect.any(Number), subject, reply: "French" }]);
  await page.evaluate(
    (id) => (window as unknown as { __mosaic: { finishMockRun(id: number): void } }).__mosaic.finishMockRun(id),
    (await runs())[0].id as number,
  );
  await expect(message).toContainText("Translate finished on selected text in");

  await page.keyboard.press("ControlOrMeta+p");
  await page.getByRole("combobox", { name: "Type a command…", exact: true }).fill("selected text");
  await page.getByRole("option", { name: "Run workflow on selected text…", exact: true }).click();
  await page.getByRole("option", { name: "Translate…", exact: true }).click();
  await answer("German");
  await expect.poll(async () => (await runs()).length).toBe(2);
  expect((await runs()).find((r) => r.reply === "German")?.subject).toEqual(subject);
});
