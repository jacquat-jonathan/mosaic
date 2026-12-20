import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";
import "./mosaic-window";

// A note in a window of its own. In the browser a note window is a popup of the same page
// (`?window=note&path=…`, see src/ipc/mock/noteWindows.ts). Each page has its own in-memory vault,
// so what one window saves doesn't reach another here; the app's windows share the vault's folder.

const tab = (page: Page, name: string) => page.getByRole("tab", { name: `${name} Close tab`, exact: true });
const title = (page: Page) => page.getByRole("banner", { name: "Window title" });
const saved = (page: Page, path: string) =>
  page.evaluate(
    async (file) => (await window.__mosaic.mockInvoke<{ content: string }>("read_file", { path: file })).content,
    path,
  );

/** What a note page opened on its own (no main window behind it) sends to the main window. */
async function recordToMain(page: Page) {
  await page.evaluate(() => {
    const sent: unknown[] = [];
    Object.assign(window, { __toMain: sent });
    window.addEventListener("mock-to-main", (event) => sent.push((event as CustomEvent).detail));
  });
  return () => page.evaluate(() => (window as unknown as { __toMain: { name: string; detail: unknown }[] }).__toMain);
}

test("the note window's page shows one file, saves it, and sends everything else to the main window", async ({
  page,
}) => {
  await page.goto("/?window=note&path=Welcome.md");
  await expect(title(page)).toHaveText("Welcome");
  await expect(page).toHaveTitle("Welcome");
  const editor = page.locator(".cm-content");
  await expect(editor).toContainText("Welcome to Mosaic");
  // One file: no tabs, no file tree, no sidebars, no rail.
  await expect(page.getByRole("tablist")).toHaveCount(0);
  await expect(page.getByRole("tree")).toHaveCount(0);
  await expect(page.getByRole("complementary")).toHaveCount(0);
  await expect(page.getByRole("navigation")).toHaveCount(0);

  await page.waitForFunction(() => "__mosaic" in window);
  const toMain = await recordToMain(page);

  // Typing marks the note unsaved in the title bar; the autosave clears it.
  await editor.locator(".cm-line").last().click();
  await page.keyboard.press("End");
  await page.keyboard.type(" typed in its own window");
  await expect(page.getByRole("img", { name: "Unsaved changes" })).toBeVisible();
  await expect(page.getByRole("img", { name: "Unsaved changes" })).toHaveCount(0);
  expect(await saved(page, "Welcome.md")).toContain("typed in its own window");

  // The palette lists what one note can do, not what needs tabs or sidebars.
  await page.keyboard.press("Meta+p");
  const palette = page.getByRole("listbox");
  await expect(palette.getByRole("option", { name: /Show file history/ })).toBeVisible();
  await expect(palette.getByRole("option", { name: /Split right/ })).toHaveCount(0);
  await expect(palette.getByRole("option", { name: /Toggle left sidebar/ })).toHaveCount(0);
  await expect(palette.getByRole("option", { name: /new window/ })).toHaveCount(0);
  await page.keyboard.press("Escape");

  // A command that needs the workspace, and a link, go to the main window; the note stays.
  await page.keyboard.press("Meta+o");
  await editor
    .locator(".cm-wikilink", { hasText: "Ideas" })
    .first()
    .click({ modifiers: ["ControlOrMeta"] });
  await expect.poll(toMain).toEqual([
    { name: "menu-command", detail: "switcher" },
    { name: "open-in-main", detail: expect.objectContaining({ path: "Ideas.md" }) },
  ]);
  await expect(title(page)).toHaveText("Welcome");
  await expect(page.getByRole("dialog")).toHaveCount(0);
});

test("a note window gets the Conflict bar instead of overwriting a change made elsewhere", async ({ page }) => {
  await page.goto("/?window=note&path=Ideas.md");
  const editor = page.locator(".cm-content");
  await expect(title(page)).toHaveText("Ideas");
  await page.waitForFunction(() => "__mosaic" in window);
  await editor.locator(".cm-line").last().click();
  await page.keyboard.press("End");
  await page.clock.install();
  // Paused a little ahead of the page's own clock (see conflict-notices.spec.ts).
  await page.clock.pauseAt((await page.evaluate(() => Date.now())) + 100);
  await page.keyboard.type(" my unsaved words");
  await page.clock.runFor(50);
  // The same file saved from somewhere else: another window, an agent, another program.
  await page.evaluate(async () => {
    const m = window.__mosaic;
    await m.mockInvoke("write_file", {
      path: "Ideas.md",
      content: "# Ideas\n\nSaved from another window.\n",
      expectedHash: null,
    });
    m.external(["Ideas.md"]);
  });
  await expect(page.getByText("This file changed on disk while you were editing it.", { exact: true })).toBeVisible();
  // Past the autosave: nothing is written over the other version.
  await page.clock.runFor(5000);
  await page.clock.resume();
  expect(await saved(page, "Ideas.md")).toBe("# Ideas\n\nSaved from another window.\n");
  await expect(page.getByRole("img", { name: "Unsaved changes" })).toBeVisible();
  // The person decides, as in a tab.
  await page.getByRole("button", { name: "Keep mine", exact: true }).click();
  await expect.poll(() => saved(page, "Ideas.md")).toContain("my unsaved words");
  await expect(page.getByRole("img", { name: "Unsaved changes" })).toHaveCount(0);
});

test("Open in New Window moves a tab to its own window, and one window per file", async ({ vault: page }) => {
  await page.getByRole("treeitem", { name: /^Welcome/ }).click();
  await page.getByRole("treeitem", { name: /^Ideas/ }).click({ modifiers: ["Alt"] });
  await expect(tab(page, "Welcome")).toBeVisible();
  await expect(tab(page, "Ideas")).toBeVisible();

  // From the tab's menu: the tab leaves the main window and its note opens in a window.
  await tab(page, "Welcome").click({ button: "right" });
  const opening = page.waitForEvent("popup");
  await page.getByRole("menuitem", { name: /Open in New Window/ }).click();
  const note = await opening;
  await expect(tab(page, "Welcome")).toHaveCount(0);
  await expect(tab(page, "Ideas")).toBeVisible();
  await expect(title(note)).toHaveText("Welcome");
  await expect(note.locator(".cm-content")).toContainText("Welcome to Mosaic");
  await expect(note.getByRole("tablist")).toHaveCount(0);

  // Opening the note again from the tree brings its window forward: no tab, no second window.
  await page.getByRole("treeitem", { name: /^Welcome/ }).click();
  await expect(tab(page, "Ideas")).toBeVisible();
  await expect(tab(page, "Welcome")).toHaveCount(0);
  expect(page.context().pages()).toHaveLength(2);

  // A command that needs the workspace, chosen in the note window, runs in the main window.
  await note.locator(".cm-content").click();
  await note.keyboard.press("Meta+o");
  await expect(page.getByPlaceholder(/Find or create/)).toBeVisible();
  await page.keyboard.press("Escape");
  // So does a link followed there.
  await note
    .locator(".cm-wikilink", { hasText: "Ideas" })
    .first()
    .click({ modifiers: ["ControlOrMeta"] });
  await expect(tab(page, "Ideas")).toHaveAttribute("aria-selected", "true");
  await expect(title(note)).toHaveText("Welcome");

  // ⌘W closes the window; its note then opens in a tab again.
  const closed = note.waitForEvent("close");
  await note.locator(".cm-content").click();
  // The window goes while the key is still down.
  await note.keyboard.press("Meta+w").catch(() => {});
  await closed;
  await expect(async () => {
    await page.getByRole("treeitem", { name: /^Welcome/ }).click();
    await expect(tab(page, "Welcome")).toBeVisible({ timeout: 500 });
  }).toPass();
});

test("the file tree and the command palette open a note in its own window too", async ({ vault: page }) => {
  await page.getByRole("treeitem", { name: /^Ideas/ }).click({ button: "right" });
  const fromTree = page.waitForEvent("popup");
  await page.getByRole("menuitem", { name: "Open in New Window" }).click();
  await expect(title(await fromTree)).toHaveText("Ideas");

  await page.getByRole("treeitem", { name: /^Welcome/ }).click();
  await expect(tab(page, "Welcome")).toBeVisible();
  await page.keyboard.press("Meta+p");
  await page.keyboard.type("new window");
  const fromPalette = page.waitForEvent("popup");
  await page.keyboard.press("Enter");
  await expect(title(await fromPalette)).toHaveText("Welcome");
  await expect(tab(page, "Welcome")).toHaveCount(0);
  // Rebindable like the other shortcuts.
  await page.keyboard.press("Meta+,");
  await page
    .getByRole("navigation", { name: "Settings sections", exact: true })
    .getByRole("button", { name: "Shortcuts", exact: true })
    .click();
  await expect(
    page
      .getByRole("group", { name: "Shortcut preferences", exact: true })
      .getByRole("button", { name: "Change shortcut for Open current file in a new window", exact: true }),
  ).toHaveText(/⇧⌘O/);
});

test("a note deleted from its own window can be brought back from the main window", async ({ vault: page }) => {
  await page.getByRole("treeitem", { name: /^Ideas/ }).click({ button: "right" });
  const opening = page.waitForEvent("popup");
  await page.getByRole("menuitem", { name: "Open in New Window" }).click();
  const note = await opening;
  await expect(title(note)).toHaveText("Ideas");
  await expect(note.locator(".cm-content")).toContainText("Ideas");

  // Deleted in its window, from the keyboard: the window closes with its file.
  const closed = note.waitForEvent("close");
  await note.locator(".cm-content").click();
  await note.keyboard.press("Meta+p");
  await note.keyboard.type("Move current file to the Trash");
  await note.keyboard.press("Enter");
  const confirm = note.getByRole("dialog").getByRole("button", { name: "Move to Trash", exact: true });
  await expect(confirm).toBeVisible();
  // The window goes while the key is still down.
  await confirm.press("Enter").catch(() => {});
  await closed;

  // The main window says what happened and offers the Undo the closed window could not.
  await expect(page.getByRole("treeitem", { name: /^Ideas/ })).toHaveCount(0);
  await expect(page.getByRole("status").filter({ hasText: "Moved" })).toHaveText("Moved “Ideas” to the Trash.");
  const undo = page.getByRole("button", { name: "Undo", exact: true });
  await undo.focus();
  await undo.press("Enter");
  await expect(page.getByRole("treeitem", { name: /^Ideas/ })).toBeVisible();
  await expect(tab(page, "Ideas")).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("status").filter({ hasText: "Brought back" })).toHaveText(/^Brought back “Ideas”\./);
});

test("a note window that keeps unsaved changes keeps the vault from being left", async ({ vault: page }) => {
  await page.getByRole("treeitem", { name: /^Ideas/ }).click({ button: "right" });
  const opening = page.waitForEvent("popup");
  await page.getByRole("menuitem", { name: "Open in New Window" }).click();
  const note = await opening;
  await expect(title(note)).toHaveText("Ideas");
  const editor = note.locator(".cm-content");
  await expect(editor).toContainText("Ideas");
  await note.waitForFunction(() => "__mosaic" in window);

  // Unsaved words that can't be saved: the file changed elsewhere while they were typed.
  await editor.locator(".cm-line").last().click();
  await note.keyboard.press("End");
  await note.clock.install();
  await note.clock.pauseAt((await note.evaluate(() => Date.now())) + 100);
  await note.keyboard.type(" words only this window has");
  await note.clock.runFor(50);
  await note.evaluate(async () => {
    const m = window.__mosaic;
    await m.mockInvoke("write_file", {
      path: "Ideas.md",
      content: "# Ideas\n\nChanged elsewhere.\n",
      expectedHash: null,
    });
    m.external(["Ideas.md"]);
  });
  await expect(note.getByText("This file changed on disk while you were editing it.", { exact: true })).toBeVisible();
  await note.clock.resume();

  // Switching vaults in the main window asks the note window, which asks its person.
  const header = page.getByRole("group", { name: "Vault navigation", exact: true });
  const switchVaults = async () => {
    await header.getByRole("button", { name: "Mock vault", exact: true }).click();
    await page.getByRole("menuitemcheckbox", { name: /^Work notes/ }).click();
  };
  await switchVaults();
  const question = note.getByRole("alertdialog").or(note.getByRole("dialog"));
  await expect(question).toContainText("couldn't be saved");
  await expect(question).toContainText("If you close this window now, they will be lost.");
  // Kept: the window stays with its words, and the main window stays in the vault.
  await question.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(question).toHaveCount(0);
  await expect(header.getByRole("button", { name: "Mock vault", exact: true })).toBeVisible();
  await expect(page.getByRole("treeitem", { name: /^Welcome/ })).toBeVisible();
  await expect(editor).toContainText("words only this window has");
  expect(note.isClosed()).toBe(false);

  // Asked again and given up: the window closes and the vault is left.
  const closed = note.waitForEvent("close");
  await switchVaults();
  await question.getByRole("button", { name: "Close anyway", exact: true }).click();
  await closed;
  await expect(header.getByRole("button", { name: "Work notes", exact: true })).toBeVisible();
});
