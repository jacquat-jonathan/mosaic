import { expect, test } from "./fixtures";
import { createEditingConflict, readMockFile } from "./helpers";

test("open a note", async ({ vault: page }) => {
  await page.getByRole("treeitem", { name: "Ideas", exact: true }).click();
  await expect(page.locator(".cm-content")).toContainText("Ideas");
});

test("create, edit, autosave, find and reopen a note", async ({ vault: page }) => {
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

test("rename a note and its links follow", async ({ vault: page }) => {
  await page.evaluate(async () => {
    const m = window.__mosaic;
    await m.mockInvoke("create_file", { path: "E2E/Target.md", content: "# Target", root: null });
    await m.mockInvoke("create_file", { path: "E2E/Source.md", content: "See [[Target]].", root: null });
    window.__mosaic.external(["E2E/Target.md", "E2E/Source.md"]);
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
    window.__mosaic.mockInvoke<{ content: string }>("read_file", { path: "E2E/Source.md" }).then((f) => f.content),
  );
  expect(source).toBe("See [[Renamed]].");
});

test("an outside change to a note being edited asks which version to keep", async ({ vault: page }) => {
  const editor = await createEditingConflict(page);
  await page.getByRole("button", { name: "Keep mine" }).click();
  await expect(editor).toContainText("my unsaved words");
});

test("compare a conflicting edit and load the disk version", async ({ vault: page }) => {
  const editor = await createEditingConflict(page);
  await page.getByRole("button", { name: "Compare" }).click();
  const comparison = page.getByRole("dialog", { name: "Disk version → your version", exact: true });
  await expect(comparison).toContainText("Changed by an agent.");
  await expect(comparison).toContainText("my unsaved words");
  await comparison.getByRole("button", { name: "Load disk version" }).click();
  await expect(editor).toContainText("Changed by an agent.");
  await expect(editor).not.toContainText("my unsaved words");
});
