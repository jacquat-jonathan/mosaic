import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";

const read = (page: Page, path: string) =>
  page.evaluate(
    async (p) => (await window.__mosaic.mockInvoke<{ content: string }>("read_file", { path: p })).content,
    path,
  );
const create = (page: Page, path: string, content: string) =>
  page.evaluate(
    ([p, c]) => window.__mosaic.mockInvoke("create_file", { path: p, content: c, root: null }),
    [path, content],
  );

/** Moves `Doomed.md` to the Trash from the tree with the keyboard, confirming. */
async function trash(page: Page) {
  await page.getByRole("treeitem", { name: /^Doomed/ }).click();
  await page.getByRole("tree", { name: "Files" }).focus();
  await page.keyboard.press("Meta+Backspace");
  await page.getByRole("dialog").getByRole("button", { name: "Move to Trash", exact: true }).click();
  await expect(page.getByRole("status").filter({ hasText: "Moved" })).toHaveText("Moved “Doomed” to the Trash.");
  await expect(page.getByRole("treeitem", { name: /^Doomed/ })).toHaveCount(0);
}

test("a note moved to the Trash from the tree comes back with Undo, unless its name is taken again", async ({
  vault: page,
}) => {
  await create(page, "Doomed.md", "# Doomed\n\nKeep every byte.\r\n");
  await expect(page.getByRole("treeitem", { name: /^Doomed/ })).toBeVisible();
  await trash(page);
  // Its tab closed with it.
  await expect(page.getByRole("tab", { name: /^Doomed/ })).toHaveCount(0);

  await page.getByRole("button", { name: "Undo", exact: true }).click();
  await expect(page.getByRole("status").filter({ hasText: "Brought back" })).toHaveText(
    "Brought back “Doomed”. The Trash keeps a copy.",
  );
  await expect(page.getByRole("treeitem", { name: /^Doomed/ })).toBeVisible();
  expect(await read(page, "Doomed.md")).toBe("# Doomed\n\nKeep every byte.\r\n");
  // The tab the deletion closed is open again.
  await expect(page.getByRole("tab", { name: /^Doomed/ })).toHaveCount(1);

  // Deleted again, and a new note takes the name: ⌘Z in the tree refuses, changing nothing.
  await trash(page);
  await create(page, "Doomed.md", "A new note.\n");
  await expect(page.getByRole("treeitem", { name: /^Doomed/ })).toBeVisible();
  await page.getByRole("tree", { name: "Files" }).focus();
  await page.keyboard.press("Meta+z");
  await expect(page.getByRole("status").filter({ hasText: "Couldn't undo" })).toHaveText(
    "Couldn't undo: “Doomed.md” exists again. Rename or move it, then try again.",
  );
  expect(await read(page, "Doomed.md")).toBe("A new note.\n");
});

test("Redo after Undo leaves a note that was edited since it came back, and says so", async ({ vault: page }) => {
  await create(page, "Doomed.md", "# Doomed\n");
  await expect(page.getByRole("treeitem", { name: /^Doomed/ })).toBeVisible();
  await trash(page);
  await page.getByRole("button", { name: "Undo", exact: true }).click();
  await expect(page.getByRole("status").filter({ hasText: "Brought back" })).toBeVisible();
  // Edited after it came back: moving it to the Trash again would take the edit with it.
  await page.evaluate(() =>
    window.__mosaic.mockInvoke("write_file", {
      path: "Doomed.md",
      content: "# Doomed\n\nNew thoughts.\n",
      expectedHash: null,
    }),
  );
  await page.getByRole("button", { name: "Redo", exact: true }).click();
  await expect(page.getByRole("status").filter({ hasText: "stayed" })).toHaveText(
    "Nothing was moved to the Trash. “Doomed” stayed: it changed since it was brought back.",
  );
  await expect(page.getByRole("treeitem", { name: /^Doomed/ })).toBeVisible();
  await expect(page.getByRole("tab", { name: /^Doomed/ })).toHaveCount(1);
  expect(await read(page, "Doomed.md")).toBe("# Doomed\n\nNew thoughts.\n");
});
