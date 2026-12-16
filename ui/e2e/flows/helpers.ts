import { expect, type Locator, type Page } from "@playwright/test";

export async function readMockFile(page: Page, path: string) {
  return page.evaluate((file) => {
    const m = window.__mosaic;
    return m.mockInvoke<{ content: string }>("read_file", { path: file }).then((value) => value.content);
  }, path);
}

export async function openMockPath(page: Page, path: string) {
  await page.evaluate(async (file) => {
    const workspace = window.__mosaic.useWorkspace;
    await workspace.getState().open(file, { newTab: false });
  }, path);
  await expect.poll(() => page.evaluate(() => window.__mosaic.useWorkspace.getState().activePath())).toBe(path);
}

export async function createEditingConflict(page: Page) {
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
    const m = window.__mosaic;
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

/** Drags a block handle onto `target` with gradual pointer moves (WebKit starts a drag only then). */
export async function dragHandle(page: Page, handle: Locator, target: Locator, place: "top" | "bottom") {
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

/** Creates `file` in the open vault and opens it in the editor. */
export async function blockNote(page: Page, file: string, content: string) {
  await page.evaluate(
    async ([path, text]) => {
      const m = window.__mosaic;
      await m.mockInvoke("create_file", { path, content: text, root: null });
    },
    [file, content],
  );
  await openMockPath(page, file);
  return page.locator(".md-editor .cm-content");
}
