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

// The host refuses a note window the main window's commands, and any change to a file other than
// its note (src-tauri/src/surface.rs; the mock follows the same tables and keeps what it refused).
// Nothing the window offers may need one of those: every test here ends with none refused.
const refused = (page: Page) => page.evaluate(() => window.__mosaic.refusedRequests().map((r) => r.command));
const requested = (page: Page) => page.evaluate(() => window.__mosaic.requestedCommands());
// Every refusal of every page of the test, heard as the mock announces it (`mock-refused`): kept
// here, so a window that closed or reloaded since, or forgot its requests, still counts.
let refusals: { page: string; command: string }[] = [];
test.beforeEach(async ({ context }) => {
  refusals = [];
  await context.exposeBinding("__refusedInTest", ({ page }, command: string) => {
    refusals.push({ page: page.url(), command });
  });
  await context.addInitScript(() => {
    window.addEventListener("mock-refused", (event) => {
      const { command } = (event as CustomEvent<{ command: string }>).detail;
      void (window as unknown as { __refusedInTest(command: string): Promise<void> }).__refusedInTest(command);
    });
  });
});
test.afterEach(async ({ context }) => {
  for (const page of context.pages()) {
    if (page.isClosed() || !page.url().includes("window=note")) continue;
    // The handle is installed a moment after the page's first render.
    await page.waitForFunction(() => "__mosaic" in window);
    expect(await refused(page), page.url()).toEqual([]);
    await expect(page.getByText(/not allowed:/)).toHaveCount(0);
  }
  expect(refusals).toEqual([]);
});

/** A 1×1 PNG. */
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

test("what a note window offers is never refused: paste, drop, embeds, tasks, new notes, history", async ({ page }) => {
  await page.goto("/?window=note&path=Welcome.md");
  await page.waitForFunction(() => "__mosaic" in window);
  const editor = page.locator(".cm-content");
  await expect(editor).toContainText("Welcome to Mosaic");
  const toMain = await recordToMain(page);
  // Its own note, written as another program would: a task, a link to a note that isn't there, an
  // embedded note, a query that lists another note's tasks, a note for the AI.
  await page.evaluate(async () => {
    const m = window.__mosaic;
    await m.mockInvoke("write_file", {
      path: "Welcome.md",
      content:
        "# Welcome\n\nFirst paragraph.\n\n- [ ] a task of this note\n\n[[A note to come]]\n\n![[Ideas]]\n\n" +
        "```query\ntask:open\n```\n\n<!-- ai: make this shorter -->\nLast paragraph.\n",
      expectedHash: null,
    });
    m.external(["Welcome.md"]);
    // From here on, what is requested is the window's own doing (refusals are still heard).
    m.forgetRequests();
  });
  await expect(editor).toContainText("First paragraph.");
  const unsaved = page.getByRole("img", { name: "Unsaved changes" });
  // An edit reaches the store, and then the file, a moment after it is made: each step waits for
  // what it must have saved, then for nothing to be left unsaved and nothing to have been refused.
  const settled = async () => {
    await expect(unsaved).toHaveCount(0);
    expect(await refused(page)).toEqual([]);
    await expect(page.getByText(/not allowed:/)).toHaveCount(0);
  };

  // What the note draws from other files has arrived: the embedded note's text, the query's rows.
  const embed = editor.locator(".cm-embed-note");
  await expect(embed.locator(".cm-embed-note-body")).toContainText("Ideas");
  const listed = editor.getByRole("checkbox", { name: "Not done: Ship the calendar", exact: false });
  await expect(listed).toBeVisible();

  // A task of the note itself is an edit of the note.
  await editor.locator("input.cm-task").click();
  await expect.poll(() => saved(page, "Welcome.md")).toContain("- [x] a task of this note");
  await settled();

  // A task listed by a query is ticked where it is listed: in another note, through the one
  // command that ticks a task (never a write of that note's file).
  await listed.click();
  // Done, so the query for open tasks lists it no more.
  await expect(listed).toHaveCount(0);
  await expect.poll(() => saved(page, "Projects/Mosaic/Tasks.md")).toContain("- [x] Ship the calendar");
  await settled();

  // An embedded note is shown, not edited in place: its text is the other note's, read; a click
  // on its name opens that note in the main window.
  await expect(embed.locator("[contenteditable=true], input, textarea")).toHaveCount(0);
  await embed.locator(".cm-embed-note-title").click({ modifiers: ["ControlOrMeta"] });
  await expect
    .poll(toMain)
    .toContainEqual({ name: "open-in-main", detail: expect.objectContaining({ path: "Ideas.md" }) });
  await settled();

  // An image pasted into the note is saved beside it and embedded.
  await editor.locator(".cm-line", { hasText: "Last paragraph." }).click();
  await page.keyboard.press("End");
  await editor.evaluate((el, png) => {
    const bytes = Uint8Array.from(atob(png), (c) => c.charCodeAt(0));
    const data = new DataTransfer();
    data.items.add(new File([bytes], "shot.png", { type: "image/png" }));
    el.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
  }, PNG);
  await expect(editor.locator("img[alt^='Pasted image']")).toBeVisible();
  await expect.poll(() => saved(page, "Welcome.md")).toMatch(/!\[\[Pasted image [^\]]+\.png\]\]/);
  await settled();

  // A file dropped from Finder is copied into the vault and embedded. No test can drag from
  // Finder, and a `DataTransfer` made by a script gives its file, in WebKit, a file-system entry
  // with no file behind it: the drop carries a plain object that holds the file, as Finder's would.
  await editor.evaluate((el, png) => {
    const file = new File([Uint8Array.from(atob(png), (c) => c.charCodeAt(0))], "dropped.png", { type: "image/png" });
    const transfer = {
      types: ["Files"],
      files: [file],
      items: [{ kind: "file", type: file.type, getAsFile: () => file }],
    };
    const at = [...el.querySelectorAll(".cm-line")].pop()!.getBoundingClientRect();
    for (const type of ["dragenter", "dragover", "drop"]) {
      const event = new DragEvent(type, { bubbles: true, cancelable: true, clientX: at.left + 4, clientY: at.top + 4 });
      Object.defineProperty(event, "dataTransfer", { value: transfer });
      el.dispatchEvent(event);
    }
  }, PNG);
  await expect(editor.locator("img[alt='dropped.png'], img[alt='dropped']")).toBeVisible();
  await expect.poll(() => saved(page, "Welcome.md")).toContain("![[dropped.png]]");
  await settled();

  // A link to a note that doesn't exist yet asks for its name here; the new note is made, and
  // opens in the main window.
  await editor.locator(".cm-wikilink", { hasText: "A note to come" }).click({ modifiers: ["ControlOrMeta"] });
  const naming = page.getByRole("dialog", { name: "New note" });
  await expect(naming.getByRole("textbox", { name: "Name" })).toHaveValue("A note to come");
  await naming.getByRole("button", { name: "Create", exact: true }).click();
  await expect(naming).toHaveCount(0);
  await expect.poll(toMain).toContainEqual({
    name: "open-in-main",
    detail: expect.objectContaining({ path: "A note to come.md" }),
  });
  await expect(title(page)).toHaveText("Welcome");
  await settled();

  // The notes for the AI are listed and removed here; asking the AI is the main window's, with its chats.
  await page.getByRole("button", { name: "Notes for the AI: 1" }).click();
  await expect(page.getByRole("menuitem", { name: "Remove all notes for AI" })).toBeVisible();
  await expect(page.getByRole("menuitem", { name: /Ask AI/ })).toHaveCount(0);
  await page.keyboard.press("Escape");

  // The selection's tools: a new note from the selection is made beside this one.
  await editor.locator(".cm-line", { hasText: "First paragraph." }).click({ clickCount: 3 });
  const tools = page.getByRole("toolbar", { name: "Format selected text" });
  // The toolbar is up, with its other tools, before the absence of one means anything.
  await expect(tools.getByRole("button", { name: "Move to new note" })).toBeVisible();
  await expect(tools.getByRole("button", { name: /Run workflow/ })).toHaveCount(0);
  await tools.getByRole("button", { name: "Move to new note" }).click();
  await page.getByRole("dialog").getByRole("textbox").fill("Moved out");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("status").filter({ hasText: "Moved to" })).toHaveText("Moved to “Moved out”");
  await expect.poll(() => saved(page, "Moved out.md")).toContain("First paragraph.");
  await expect.poll(() => saved(page, "Welcome.md")).toContain("[[Moved out]]");
  await settled();

  // Its history: an earlier version is restored over the note.
  const palette = async (command: string) => {
    await editor.click();
    await page.keyboard.press("Meta+p");
    await page.getByRole("combobox", { name: "Type a command…" }).fill(command);
    // The command itself, not whichever the list ranks first while it is still filtering.
    await page.getByRole("listbox").getByRole("option", { name: command, exact: true }).click();
  };
  await palette("Show file history");
  const history = page.getByRole("dialog", { name: /^History of Welcome/ });
  const versions = history.getByRole("listbox", { name: "File versions" }).getByRole("option");
  await expect(versions.nth(1)).toBeVisible();
  await versions.last().click();
  await history.getByRole("button", { name: "Restore this version", exact: true }).click();
  await expect(history.getByRole("status").filter({ hasText: "restored" })).toHaveText(
    "Version restored. The previous file remains available in history.",
  );
  await history.getByRole("button", { name: "Close", exact: true }).click();
  await settled();

  // Bookmarked, exported, moved: the window follows its file and saves it where it went.
  await palette("Bookmark current file / remove bookmark");
  await palette("Export current note as HTML");
  await expect.poll(toMain).toContainEqual({
    name: "open-in-main",
    detail: expect.objectContaining({ path: "Welcome.html" }),
  });
  await palette("Move current file…");
  await page.getByRole("combobox", { name: /^Move/ }).fill("Projects");
  await page
    .getByRole("option", { name: /^Projects/ })
    .first()
    .click();
  await expect
    .poll(() => page.evaluate(() => window.__mosaic.useWorkspace.getState().panes[0].tabs))
    .toEqual(["Projects/Welcome.md"]);
  await editor.locator(".cm-line").first().click();
  await page.keyboard.press("End");
  await page.keyboard.type(" moved");
  await expect.poll(() => saved(page, "Projects/Welcome.md")).toContain(" moved");
  await settled();

  // All of it went through commands a note window may call; these are the ones that change something
  // (the setup's own write was forgotten, so `write_file` is the window's autosave).
  expect(await requested(page)).toEqual(
    expect.arrayContaining([
      "write_file",
      "set_task",
      "import_file",
      "create_note",
      "create_file",
      "restore_version",
      "toggle_bookmarks",
      "rename_path",
      "show_note",
    ]),
  );
  expect(await refused(page)).toEqual([]);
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
  // The caret goes to the note's first line: a click in the middle of the editor lands wherever
  // the note's embeds have pushed the text by then, and on the line of a link it shows the
  // link's source instead of the link that is followed below.
  await note.locator(".cm-content .cm-line").first().click();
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
