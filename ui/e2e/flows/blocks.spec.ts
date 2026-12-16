import { expect, test } from "./fixtures";
import { blockNote, dragHandle, readMockFile } from "./helpers";

test("every block has a + and a drag handle; dragging moves it and keeps the note's shape", async ({ vault: page }) => {
  const editor = await blockNote(page, "Blocks.md", "# Blocks\n\nFirst para.\n\nSecond para.\n\nThird para.\n");
  const handle = page.getByRole("button", { name: "Move block", exact: true });
  // Nothing shows until a block is hovered.
  await page.mouse.move(1, 1);
  await expect(handle).toBeHidden();
  await editor.getByText("First para.").hover();
  await expect(handle).toBeVisible();
  await expect(page.getByRole("button", { name: "Add a block below", exact: true })).toBeVisible();
  await dragHandle(page, handle, editor.getByText("Third para."), "bottom");
  await expect
    .poll(() => readMockFile(page, "Blocks.md"))
    .toBe("# Blocks\n\nSecond para.\n\nThird para.\n\nFirst para.\n");
  // One undo step puts it back.
  await editor.click();
  await page.keyboard.press("ControlOrMeta+z");
  await expect
    .poll(() => readMockFile(page, "Blocks.md"))
    .toBe("# Blocks\n\nFirst para.\n\nSecond para.\n\nThird para.\n");
});

test("a heading drags with its section, numbered sections are renumbered", async ({ vault: page }) => {
  const editor = await blockNote(page, "Sections.md", "## 1. Alpha\n\nAlpha text.\n\n## 2. Beta\n\nBeta text.\n");
  await editor.getByText("2. Beta").hover();
  const handle = page.getByRole("button", { name: "Move section", exact: true });
  await expect(handle).toBeVisible();
  await dragHandle(page, handle, editor.getByText("1. Alpha"), "top");
  await expect
    .poll(() => readMockFile(page, "Sections.md"))
    .toBe("## 1. Beta\n\nBeta text.\n\n## 2. Alpha\n\nAlpha text.\n");
});

test("list items move with their children; the focused handle moves a block with the arrow keys", async ({
  vault: page,
}) => {
  const editor = await blockNote(page, "List.md", "# List\n\n- one\n  - child\n- two\n- three\n");
  await editor.locator(".cm-line", { hasText: "one" }).hover();
  const handle = page.getByRole("button", { name: "Move block", exact: true });
  await handle.focus();
  await handle.press("ArrowDown");
  await expect.poll(() => readMockFile(page, "List.md")).toBe("# List\n\n- two\n- one\n  - child\n- three\n");
  await handle.press("ArrowDown");
  await expect.poll(() => readMockFile(page, "List.md")).toBe("# List\n\n- two\n- three\n- one\n  - child\n");
  // Back to the top of its list, and down again: the handle still moves the item, not the list.
  await handle.press("ArrowUp");
  await handle.press("ArrowUp");
  await expect.poll(() => readMockFile(page, "List.md")).toBe("# List\n\n- one\n  - child\n- two\n- three\n");
  await handle.press("ArrowDown");
  await expect.poll(() => readMockFile(page, "List.md")).toBe("# List\n\n- two\n- one\n  - child\n- three\n");
});

test("+ opens the slash menu on a new paragraph; Escape takes it away again", async ({ vault: page }) => {
  const editor = await blockNote(page, "Plus.md", "# Plus\n\nFirst.\n\nLast.\n");
  await editor.getByText("First.").hover();
  await page.getByRole("button", { name: "Add a block below", exact: true }).click();
  const menu = page.locator(".cm-slash-menu");
  await expect(menu).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(menu).toBeHidden();
  await expect.poll(() => readMockFile(page, "Plus.md")).toBe("# Plus\n\nFirst.\n\nLast.\n");
  await editor.getByText("First.").hover();
  await page.getByRole("button", { name: "Add a block below", exact: true }).click();
  await expect(menu).toBeVisible();
  await page.keyboard.type("quote");
  await expect(menu.locator("li[aria-selected]")).toContainText("Quote");
  await page.keyboard.press("Enter");
  await page.keyboard.type("Quoted");
  await expect.poll(() => readMockFile(page, "Plus.md")).toBe("# Plus\n\nFirst.\n\n> Quoted\n\nLast.\n");
});

test("a table is a block too: its handle shows beside it", async ({ vault: page }) => {
  await blockNote(page, "Table block.md", "# T\n\n| a | b |\n| --- | --- |\n| 1 | 2 |\n\nAfter.\n");
  await page.locator(".cm-table-wrap td").first().hover();
  await expect(page.getByRole("button", { name: "Move block", exact: true })).toBeVisible();
});

test("the slash menu inserts a panel, which renders with its colour and icon", async ({ vault: page }) => {
  const editor = await blockNote(page, "Panel.md", "# Panel\n\nFirst.\n");
  await editor.getByText("First.").click();
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  await page.keyboard.press("Enter");
  await page.keyboard.type("/warn");
  const menu = page.locator(".cm-slash-menu");
  // Wait for the menu to finish filtering on the last letter.
  await expect(menu.locator("li")).toHaveCount(1);
  // A fixed wait: CodeMirror ignores Enter for a moment after the menu opens (its autocompletion
  // interactionDelay) and lets it through as a newline; nothing on the page marks when that ends.
  await page.waitForTimeout(150);
  await expect(menu.locator("li[aria-selected]")).toContainText("Warning panel");
  await expect(menu.locator("li[aria-selected] .cm-slash-hint")).toHaveText("> [!warning]");
  await page.keyboard.press("Enter");
  await page.keyboard.type("Mind the gap");
  await expect.poll(() => readMockFile(page, "Panel.md")).toBe("# Panel\n\nFirst.\n\n> [!warning]\n> Mind the gap\n");
  const panel = editor.locator(".cm-callout-warning");
  await expect(panel).toHaveCount(2);
  await expect(editor.locator(".cm-callout-icon")).toHaveAttribute("aria-label", "Warning");
  await expect(editor.locator(".cm-callout-default-title")).toHaveText("Warning");
  await expect(editor).not.toContainText("[!warning]");
});

test("the slash menu opens in the middle of a line and inserts today's date there", async ({ vault: page }) => {
  const editor = await blockNote(page, "Dated.md", "# Dated\n\nMeeting on\n");
  await editor.getByText("Meeting on").click();
  await page.keyboard.press("End");
  await page.keyboard.type(" /date");
  const menu = page.locator(".cm-slash-menu");
  await expect(menu.locator("li").first()).toContainText("Date");
  // A fixed wait: CodeMirror ignores Enter for a moment after the menu opens (its autocompletion
  // interactionDelay) and lets it through as a newline; nothing on the page marks when that ends.
  await page.waitForTimeout(150);
  await expect(menu.locator("li[aria-selected]")).toContainText("Date");
  await expect(menu.locator("li[aria-selected] .cm-slash-hint")).toHaveText(/^\d{2}\.\d{2}\.\d{4}$/);
  await page.keyboard.press("Enter");
  await page.keyboard.type(" with Bob");
  await expect
    .poll(() => readMockFile(page, "Dated.md"))
    .toMatch(/^# Dated\n\nMeeting on \d{2}\.\d{2}\.\d{4} with Bob\n$/);
  // A space right after a slash in a sentence closes the menu, so Enter starts a new line as usual.
  await page.keyboard.type(" and / or");
  await expect(menu).toBeHidden();
  await page.keyboard.press("Enter");
  await expect.poll(() => readMockFile(page, "Dated.md")).toMatch(/with Bob and \/ or\n\n?$/);
});

test("moving and typing in a list never shifts its lines; Home and Backspace work after hidden bullets", async ({
  vault: page,
}) => {
  const editor = await blockNote(
    page,
    "Steady.md",
    "# Steady\n\n- first item\n- second item\n  - nested\n- third\n\nAfter.\n",
  );
  const lines = () =>
    editor
      .locator(".cm-line")
      .evaluateAll((els) => els.slice(2, 6).map((l) => [l.textContent, Math.round(l.getBoundingClientRect().left)]));
  const before = await lines();
  expect(before.map(([text]) => text)).toEqual(["• first item", "• second item", "  ◦ nested", "• third"]);
  await editor.getByText("After.").click();
  for (const key of ["ArrowUp", "ArrowUp", "ArrowLeft", "ArrowLeft", "ArrowUp", "ArrowRight", "ArrowUp"]) {
    await page.keyboard.press(key);
    expect(await lines()).toEqual(before);
  }
  await page.keyboard.press("End");
  await page.keyboard.type(` it's "quoted" *x* _y_ \`z\``);
  await expect.poll(async () => (await lines())[1][0]).toBe('• second item it\'s "quoted" x y z');
  // Home goes to the start of the item's text, not in front of its hidden "- ".
  await page.keyboard.press("Home");
  await page.keyboard.type("A ");
  await expect.poll(() => readMockFile(page, "Steady.md")).toContain('\n- A second item it\'s "quoted" *x* _y_ `z`\n');
  // Backspace at the start of the text removes the bullet: the text joins the item above as its next line.
  await page.keyboard.press("Home");
  await page.keyboard.press("Backspace");
  await expect.poll(() => readMockFile(page, "Steady.md")).toContain("\n- first item\n  A second item");
});

test("the fixed toolbar sets text styles, marks and lists, and stays put while the note scrolls", async ({
  vault: page,
}) => {
  const filler = Array.from({ length: 80 }, (_, i) => `Line ${i + 1}.`).join("\n\n");
  const editor = await blockNote(page, "Toolbar.md", `Make this a heading\n\nSome words here\n\n${filler}\n`);
  const toolbar = page.getByRole("toolbar", { name: "Format text" });
  const style = toolbar.getByRole("combobox", { name: "Text style" });
  await editor.getByText("Make this a heading").click();
  await expect(style).toHaveValue("0");
  await style.selectOption("2");
  await expect.poll(() => readMockFile(page, "Toolbar.md")).toMatch(/^## Make this a heading\n/);
  await expect(style).toHaveValue("2");
  await style.selectOption("0");
  await expect.poll(() => readMockFile(page, "Toolbar.md")).toMatch(/^Make this a heading\n/);

  await editor.getByText("Some words here").click();
  await page.keyboard.press("Home");
  await page.keyboard.press("Shift+End");
  await toolbar.getByRole("button", { name: "Strikethrough" }).click();
  await expect.poll(() => readMockFile(page, "Toolbar.md")).toContain("\n~~Some words here~~\n");
  await toolbar.getByRole("button", { name: "Bullet list" }).click();
  await expect.poll(() => readMockFile(page, "Toolbar.md")).toContain("\n- ~~Some words here~~\n");
  await expect(toolbar.getByRole("button", { name: "Bullet list" })).toHaveAttribute("aria-pressed", "true");
  await toolbar.getByRole("button", { name: "Checklist" }).click();
  await expect.poll(() => readMockFile(page, "Toolbar.md")).toContain("\n- [ ] ~~Some words here~~\n");

  // Scroll the note well down: the toolbar stays where it is.
  const top = await toolbar.boundingBox();
  await editor.getByText("Some words here").hover();
  for (let i = 0; i < 10; i++) await page.mouse.wheel(0, 400);
  await expect.poll(() => page.locator(".md-editor .cm-scroller").evaluate((el) => el.scrollTop)).toBeGreaterThan(1000);
  await expect(toolbar).toBeInViewport();
  expect(await toolbar.boundingBox()).toEqual(top);
});
