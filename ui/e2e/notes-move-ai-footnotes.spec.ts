import { expect, test, type Page } from "@playwright/test";
import { openMockVault } from "./mock-vault";

type Mosaic = {
  __mosaic: {
    mockInvoke(command: string, args: object): Promise<{ content: string }>;
    useWorkspace: { getState(): { open(path: string, options: { newTab: boolean }): Promise<void> } };
  };
};

const readFile = (page: Page, path: string) =>
  page.evaluate(
    async (path) => (await (window as unknown as Mosaic).__mosaic.mockInvoke("read_file", { path })).content,
    path,
  );

/** Opens the mock vault and a new note holding `content`; returns its editor. */
async function note(page: Page, path: string, content: string) {
  await page.setViewportSize({ width: 1280, height: 860 });
  await page.goto("/");
  await openMockVault(page);
  await page.evaluate(
    async ([path, content]) => {
      const mosaic = (window as unknown as Mosaic).__mosaic;
      await mosaic.mockInvoke("write_file", { path, content, expectedHash: null });
      await mosaic.useWorkspace.getState().open(path, { newTab: true });
    },
    [path, content] as const,
  );
  const editor = page.locator(".cm-content");
  await expect(editor).toContainText(content.split("\n")[0].replace(/^#+ /, ""));
  return editor;
}

test("a selection moves to a new note and leaves a link to it", async ({ page }) => {
  const editor = await note(page, "Move.md", "Intro\n\n## Launch plan\nShip on Friday.\n\nEnd\n");
  // Select the heading and the line under it: from the end of the line under it, up to the heading's
  // `##` (Home stops after the hidden marker, so the selection is extended once more to the line start).
  await editor.getByText("Ship on Friday.").click();
  await page.keyboard.press("End");
  await page.keyboard.press("Shift+ArrowUp");
  await page.keyboard.press("Shift+Home");
  await page.keyboard.press("Shift+Home");
  await page.getByRole("button", { name: "Move to new note", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Move to new note" });
  await expect(dialog.getByRole("textbox")).toHaveValue("Launch plan");
  await dialog.getByRole("button", { name: "OK", exact: true }).click();

  await expect(page.getByRole("status").filter({ hasText: "Moved to" })).toHaveText(/Moved to “Launch plan”/);
  await expect.poll(() => readFile(page, "Launch plan.md").catch(() => "")).toBe("## Launch plan\nShip on Friday.\n");
  await expect.poll(() => readFile(page, "Move.md")).toBe("Intro\n\n[[Launch plan]]\n\nEnd\n");
  await expect(editor.locator(".cm-wikilink", { hasText: "Launch plan" })).toBeVisible();
  // Nothing else opened: the note being edited is still the one shown.
  await expect(page.getByRole("tab", { name: /^Move/, selected: true })).toBeVisible();
});

test("a note for the AI shows as a bar and is counted in the note's toolbar", async ({ page }) => {
  const editor = await note(page, "Review.md", "Intro\n\nThis paragraph is far too long.\n\nEnd\n");
  await editor.getByText("far too long").click();
  await page.keyboard.press("Meta+p");
  await page.keyboard.type("Add note for the AI");
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog", { name: "Note for the AI" });
  await dialog.getByRole("textbox").fill("Make this shorter");
  await dialog.getByRole("button", { name: "OK", exact: true }).click();

  await expect
    .poll(() => readFile(page, "Review.md"))
    .toBe("Intro\n\n<!-- ai: Make this shorter -->\nThis paragraph is far too long.\n\nEnd\n");
  const bar = page.getByRole("note", { name: "Note for the AI: Make this shorter" });
  await expect(bar).toContainText("Note for the AI:Make this shorter");
  await expect(editor).not.toContainText("<!--");
  const count = page.getByRole("button", { name: "Notes for the AI: 1", exact: true });
  await expect(count).toHaveText("AI notes · 1");
  await count.click();
  await expect(page.getByRole("menuitem", { name: /Make this shorter/ })).toBeVisible();
  await page.getByRole("menuitem", { name: "Remove all notes for AI" }).click();
  await expect(bar).toHaveCount(0);
  await expect(count).toHaveCount(0);
});

test("Backspace below a note for the AI selects it first, and only the second deletes it", async ({ page }) => {
  const content = "Intro\n<!-- ai: Keep me -->\nThe paragraph.\n";
  const editor = await note(page, "Backspace.md", content);
  const bar = page.getByRole("note", { name: "Note for the AI: Keep me" });
  await editor.getByText("The paragraph.").click();
  await page.keyboard.press("Home");
  await page.keyboard.press("Backspace");
  await expect(bar).toHaveClass(/cm-ai-note-selected/);
  await expect.poll(() => readFile(page, "Backspace.md")).toBe(content);
  await page.keyboard.press("Backspace");
  await expect(bar).toHaveCount(0);
  await expect.poll(() => readFile(page, "Backspace.md")).toBe("Intro\nThe paragraph.\n");
  await page.keyboard.press("ControlOrMeta+z");
  await expect.poll(() => readFile(page, "Backspace.md")).toBe(content);
  await expect(bar).toBeVisible();
  // Delete at the end of the line above: the same two steps.
  await editor.getByText("Intro").click();
  await page.keyboard.press("End");
  await page.keyboard.press("Delete");
  await expect(bar).toHaveClass(/cm-ai-note-selected/);
  await page.keyboard.press("Delete");
  await expect(bar).toHaveCount(0);
  await expect.poll(() => readFile(page, "Backspace.md")).toBe("Intro\nThe paragraph.\n");
});

test("the slash menu's Footnote adds a reference and its definition, shown as a superscript", async ({ page }) => {
  const editor = await note(page, "Footnotes.md", "A claim\n");
  await editor.getByText("A claim").click();
  await page.keyboard.press("End");
  await page.keyboard.type(" /footnote");
  const menu = page.locator(".cm-slash-menu");
  await expect(menu.locator("li")).toHaveCount(1);
  await page.waitForTimeout(150);
  await expect(menu.locator("li[aria-selected]")).toContainText("Footnote");
  await page.keyboard.press("Enter");
  await page.keyboard.type("The source");
  await expect.poll(() => readFile(page, "Footnotes.md")).toBe("A claim [^1]\n\n[^1]: The source");
  const ref = editor.locator(".cm-line").first().locator(".cm-footnote-ref");
  await expect(ref).toHaveText("1");
  await expect(ref).toHaveAttribute("title", "The source");
  await expect(ref).toHaveCSS("vertical-align", "super");
  await expect(editor.locator(".cm-footnote-def")).toBeVisible();
});
