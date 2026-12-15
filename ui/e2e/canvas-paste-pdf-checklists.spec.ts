import { expect, test, type Page } from "@playwright/test";
import { openMockVault } from "./mock-vault";

// Images pasted onto the canvas, PDF cards that show a page, checklists ticked in text cards, and
// arrows between Board task cards that make one task wait on another.
type Node = { id: string; type: string; text?: string; file?: string; page?: number; x: number; y: number };
type Edge = { id: string; fromNode: string; toNode: string };
type Mosaic = {
  __mosaic: {
    mockInvoke(command: string, args: object): Promise<unknown>;
    useWorkspace: { getState(): { open(path: string, options: { newTab: boolean }): Promise<void> } };
  };
};

const PATH = "Paste.canvas";
const saved = (page: Page) =>
  page.evaluate(async (path) => {
    const m = (window as unknown as Mosaic).__mosaic;
    const { content } = (await m.mockInvoke("read_file", { path })) as { content: string };
    return JSON.parse(content) as { nodes: Node[]; edges: Edge[] };
  }, PATH);
const invoke = (page: Page, command: string, args: object) =>
  page.evaluate(
    ([command, args]) => (window as unknown as Mosaic).__mosaic.mockInvoke(command as string, args as object),
    [command, args] as const,
  );

async function open(page: Page, nodes: object[], edges: object[] = []) {
  await page.goto("/");
  await openMockVault(page);
  await page.evaluate(
    async ([path, content]) => {
      const m = (window as unknown as Mosaic).__mosaic;
      await m.mockInvoke("write_file", { path, content });
      await m.useWorkspace.getState().open(path, { newTab: true });
    },
    [PATH, JSON.stringify({ nodes, edges })],
  );
  await expect(page.locator(".react-flow__node")).toHaveCount(nodes.length);
  return (await page.evaluate(() => navigator.userAgent.includes("Mac"))) ? "Meta" : "Control";
}
const card = (page: Page, id: string) => page.locator(`.react-flow__node[data-id="${id}"]`);

/** A 2×1 PNG. */
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAIAAAB7QOjdAAAADUlEQVR4nGP4zwAE/wEHAAH/4iOeWQAAAABJRU5ErkJggg==";

test("an image pasted onto the canvas becomes a file card where the pointer is, as one step", async ({ page }) => {
  const mod = await open(page, [{ id: "a", type: "text", text: "Hello", x: 0, y: 0, width: 160, height: 60 }]);
  const host = page.locator(".canvas-host");
  const box = (await host.boundingBox())!;
  const at = { x: box.x + box.width * 0.7, y: box.y + box.height * 0.6 };
  // The canvas has the keyboard, as when ⌘V is pressed on it.
  await page.mouse.click(at.x, at.y);
  // A paste whose clipboard holds an image file, as WebKit sends one for a screenshot.
  await host.evaluate((el, png) => {
    const bytes = Uint8Array.from(atob(png), (c) => c.charCodeAt(0));
    const data = new DataTransfer();
    data.items.add(new File([bytes], "image.png", { type: "image/png" }));
    el.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
  }, PNG);

  await expect.poll(async () => (await saved(page)).nodes.length).toBe(2);
  const added = (await saved(page)).nodes.find((n) => n.type === "file")!;
  expect(added.file).toMatch(/Pasted image \d{4}-\d\d-\d\d \d{6}\.png$/);
  // The image was saved into the vault and the card shows it.
  const file = await invoke(page, "read_raw", { path: added.file });
  expect(String(file)).toContain("data:image/png;base64,");
  const pasted = card(page, added.id);
  await expect(pasted.locator("img")).toBeVisible();
  const cardBox = (await pasted.boundingBox())!;
  expect(at.x).toBeGreaterThan(cardBox.x);
  expect(at.x).toBeLessThan(cardBox.x + cardBox.width);
  expect(at.y).toBeGreaterThan(cardBox.y);
  expect(at.y).toBeLessThan(cardBox.y + cardBox.height);

  // One ⌘Z takes the card away (the image stays in the vault).
  await page.keyboard.press(`${mod}+z`);
  await expect.poll(async () => (await saved(page)).nodes.length).toBe(1);
});

test("copied cards still paste with ⌘V when the clipboard holds no image", async ({ page }) => {
  const mod = await open(page, [{ id: "a", type: "text", text: "Copy me", x: 0, y: 0, width: 160, height: 60 }]);
  await card(page, "a").click();
  await page.keyboard.press(`${mod}+c`);
  await page.keyboard.press(`${mod}+v`);
  await expect.poll(async () => (await saved(page)).nodes.filter((n) => n.text === "Copy me").length).toBe(2);
});

/** Dispatches a paste on the canvas `delay` ms from now; its clipboard holds `types` and, with `png`, an image. */
const pasteLater = (page: Page, delay: number, types: Record<string, string> = {}, png?: string) =>
  page.locator(".canvas-host").evaluate(
    (el, [delay, types, png]) =>
      new Promise<void>((done) =>
        setTimeout(() => {
          const data = new DataTransfer();
          for (const [type, value] of Object.entries(types)) data.setData(type, value);
          if (png) {
            const bytes = Uint8Array.from(atob(png), (c) => c.charCodeAt(0));
            data.items.add(new File([bytes], "image.png", { type: "image/png" }));
          }
          el.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
          done();
        }, delay),
      ),
    [delay, types, png] as const,
  );
/**
 * Holds back the paste event the browser sends by itself for ⌘V (Chrome sends one at once, Linux
 * WebKit none), so that the test sends the key's paste event itself, when it chooses (pasteLater).
 */
const holdBackKeyPaste = (page: Page) =>
  page.evaluate(() =>
    window.addEventListener("paste", (e) => e.isTrusted && e.stopImmediatePropagation(), { capture: true }),
  );
/** The canvas's node count once it has settled: what it is half a second after reaching `count`. */
async function settlesAt(page: Page, count: number) {
  await expect.poll(async () => (await saved(page)).nodes.length).toBe(count);
  await page.waitForTimeout(500);
  expect((await saved(page)).nodes.length).toBe(count);
  await expect(page.locator(".react-flow__node")).toHaveCount(count);
}

test("one ⌘V pastes the copied cards once, also when its paste event comes late", async ({ page }) => {
  // In the app an unhandled ⌘V goes to the menu bar and comes back as a paste event: before the
  // key's own fallback has pasted the cards, or after it.
  const mod = await open(page, [{ id: "a", type: "text", text: "Copy me", x: 0, y: 0, width: 160, height: 60 }]);
  await holdBackKeyPaste(page);
  await card(page, "a").click();
  await page.keyboard.press(`${mod}+c`);
  await page.keyboard.press(`${mod}+v`);
  await pasteLater(page, 50);
  await settlesAt(page, 2);
  await page.keyboard.press(`${mod}+v`);
  await pasteLater(page, 300);
  await settlesAt(page, 3);
  // A paste with no key press (Edit › Paste) still pastes, also soon after a key's own paste event.
  await pasteLater(page, 0);
  await settlesAt(page, 4);
  expect((await saved(page)).nodes.every((n) => n.text === "Copy me")).toBe(true);
});

test("⌘C puts the cards on the system clipboard, so ⌘V pastes them rather than an older image", async ({ page }) => {
  const mod = await open(page, [{ id: "a", type: "text", text: "Copy me", x: 0, y: 0, width: 160, height: 60 }]);
  await holdBackKeyPaste(page);
  await card(page, "a").click();
  await page.keyboard.press(`${mod}+c`);
  // The copy event that follows the key: it gets the cards' text and Mosaic's mark.
  const copied = await page.locator(".canvas-host").evaluate((el) => {
    const data = new DataTransfer();
    const copy = new ClipboardEvent("copy", { clipboardData: data, bubbles: true, cancelable: true });
    el.dispatchEvent(copy);
    return {
      cancelled: copy.defaultPrevented,
      types: Object.fromEntries([...data.types].map((type) => [type, data.getData(type)])),
    };
  });
  expect(copied.cancelled).toBe(true);
  expect(copied.types["text/plain"]).toBe("Copy me");
  expect(copied.types["application/x-mosaic-canvas-cards"]).toBeTruthy();

  // The clipboard still offers an image (a screenshot from before): the mark wins.
  await page.keyboard.press(`${mod}+v`);
  await pasteLater(page, 0, copied.types, PNG);
  await settlesAt(page, 2);
  expect((await saved(page)).nodes.map((n) => [n.type, n.text])).toEqual([
    ["text", "Copy me"],
    ["text", "Copy me"],
  ]);
  // Without the mark, the image still goes in.
  await pasteLater(page, 0, {}, PNG);
  await settlesAt(page, 3);
  expect((await saved(page)).nodes.filter((n) => n.type === "file")).toHaveLength(1);
});

test("a PDF card shows its first page, turns pages when selected and remembers the page", async ({ page }) => {
  const mod = await open(page, [
    { id: "pdf", type: "file", file: "Docs/sample.pdf", x: 0, y: 0, width: 320, height: 320 },
    { id: "b", type: "text", text: "Other", x: 500, y: 0, width: 160, height: 60 },
  ]);
  const pdf = card(page, "pdf");
  await expect(pdf.locator(".canvas-pdf")).toHaveAttribute("data-page", "1");
  await expect(pdf.locator("canvas")).toBeVisible();
  // Not selected: no page controls.
  await expect(pdf.getByRole("button", { name: "Next page" })).toHaveCount(0);

  await pdf.locator(".canvas-pdf").click();
  await expect(pdf.getByText("p. 1 / 2")).toBeVisible();
  await expect(pdf.getByRole("button", { name: "Previous page" })).toBeDisabled();
  await pdf.getByRole("button", { name: "Next page" }).click();
  await expect(pdf.locator(".canvas-pdf")).toHaveAttribute("data-page", "2");
  await expect(pdf.getByText("p. 2 / 2")).toBeVisible();
  await expect.poll(async () => (await saved(page)).nodes.find((n) => n.id === "pdf")?.page).toBe(2);

  // One ⌘Z per turn; the first page is stored as no field.
  await page.keyboard.press(`${mod}+z`);
  await expect(pdf.locator(".canvas-pdf")).toHaveAttribute("data-page", "1");
  await expect.poll(async () => (await saved(page)).nodes.find((n) => n.id === "pdf")?.page).toBeUndefined();

  // Show page… asks for a page and refuses one the PDF doesn't have.
  await pdf.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Show page…", exact: true }).click();
  let dialog = page.getByRole("dialog", { name: "Show page (1–2)" });
  await dialog.getByRole("textbox").fill("5");
  await dialog.getByRole("button", { name: "OK", exact: true }).click();
  await expect(page.getByText("this PDF has pages 1 to 2")).toBeVisible();
  await pdf.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Show page…", exact: true }).click();
  dialog = page.getByRole("dialog", { name: "Show page (1–2)" });
  await dialog.getByRole("textbox").fill("2");
  await dialog.getByRole("button", { name: "OK", exact: true }).click();
  await expect(pdf.locator(".canvas-pdf")).toHaveAttribute("data-page", "2");
  await expect.poll(async () => (await saved(page)).nodes.find((n) => n.id === "pdf")?.page).toBe(2);
});

test("zoomed in, only the PDF cards in view are drawn finer", async ({ page }) => {
  // The canvas opens fitted to all three: zooming in on the middle leaves the other two off screen.
  await open(page, [
    { id: "near", type: "file", file: "Docs/sample.pdf", x: 0, y: 0, width: 320, height: 320 },
    { id: "left", type: "file", file: "Docs/sample.pdf", x: -3000, y: 0, width: 320, height: 320 },
    { id: "right", type: "file", file: "Docs/sample.pdf", x: 3000, y: 0, width: 320, height: 320 },
  ]);
  const ids = ["near", "left", "right"];
  for (const id of ids) await expect(card(page, id).locator(".canvas-pdf")).toHaveAttribute("data-page", "1");
  const widths = () =>
    Promise.all(
      ids.map((id) =>
        card(page, id)
          .locator("canvas")
          .evaluate((c: HTMLCanvasElement) => c.width),
      ),
    );
  const before = await widths();
  const zoomIn = page.locator(".react-flow__controls-zoomin");
  for (let i = 0; i < 40 && !(await zoomIn.isDisabled()); i++) await zoomIn.click();
  await expect.poll(async () => (await widths())[0]).toBeGreaterThan(before[0]);
  await page.waitForTimeout(500);
  const after = await widths();
  expect(after.slice(1)).toEqual(before.slice(1));
});

test("checkboxes in a text card tick and clear with a click, also on a locked card", async ({ page }) => {
  const text = "Today\n\n```\n- [ ] not a task\n```\n\n- [ ] Write\n  - [x] Plan\n- [ ] Ship";
  const mod = await open(page, [
    { id: "list", type: "text", text, x: 0, y: 0, width: 260, height: 260, locked: true },
    { id: "b", type: "text", text: "Other", x: 500, y: 0, width: 160, height: 60 },
  ]);
  const boxes = card(page, "list").locator("input[type=checkbox]");
  await expect(boxes).toHaveCount(3);
  await expect(boxes.nth(1)).toBeChecked();
  await boxes.nth(2).click();
  await expect
    .poll(async () => (await saved(page)).nodes.find((n) => n.id === "list")?.text)
    .toBe(text.replace("- [ ] Ship", "- [x] Ship"));
  await expect(boxes.nth(2)).toBeChecked();
  await boxes.nth(1).click();
  await expect
    .poll(async () => (await saved(page)).nodes.find((n) => n.id === "list")?.text)
    .toBe(text.replace("- [ ] Ship", "- [x] Ship").replace("- [x] Plan", "- [ ] Plan"));
  // The clicks didn't open the card for typing, and each is one ⌘Z.
  await expect(page.locator("textarea.canvas-text-edit")).toHaveCount(0);
  await page.keyboard.press(`${mod}+z`);
  await expect
    .poll(async () => (await saved(page)).nodes.find((n) => n.id === "list")?.text)
    .toBe(text.replace("- [ ] Ship", "- [x] Ship"));
});

test("an arrow between two task cards can make one task wait on the other", async ({ page }) => {
  await page.goto("/");
  await openMockVault(page);
  const make = (title: string) =>
    invoke(page, "planner_create_task", {
      input: {
        epic_id: null,
        parent_id: null,
        title,
        description: "",
        status: "new",
        due_date: null,
        estimate_minutes: null,
      },
    }) as Promise<{ id: string }>;
  const design = await make("Design");
  const build = await make("Build");
  const content = JSON.stringify({
    nodes: [
      { id: "a", type: "text", text: "Design", task: design.id, x: 0, y: 0, width: 220, height: 110 },
      { id: "b", type: "text", text: "Build", task: build.id, x: 400, y: 0, width: 220, height: 110 },
    ],
    edges: [],
  });
  await page.evaluate(
    async ([path, content]) => {
      const m = (window as unknown as Mosaic).__mosaic;
      await m.mockInvoke("write_file", { path, content });
      await m.useWorkspace.getState().open(path, { newTab: true });
    },
    [PATH, content],
  );
  await expect(card(page, "b")).toContainText("Build");
  const blockedBy = async () => {
    const tasks = (await invoke(page, "planner_tasks", { includeArchived: true, includeTrashed: true })) as {
      id: string;
      blocked_by?: string[];
    }[];
    return tasks.find((t) => t.id === build.id)?.blocked_by ?? [];
  };

  // Drag from Design's right handle to Build's left handle.
  await card(page, "a").hover();
  const from = (await card(page, "a").locator('.react-flow__handle[data-handleid="right"]').boundingBox())!;
  const to = (await card(page, "b").locator('.react-flow__handle[data-handleid="left"]').boundingBox())!;
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(to.x + to.width / 2 - 40, to.y + to.height / 2, { steps: 8 });
  await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 4 });
  await page.mouse.up();
  await expect.poll(async () => (await saved(page)).edges.length).toBe(1);

  // The arrow is drawn either way; the menu asks whether it's a dependency.
  await page.getByRole("menuitem", { name: "Make “Build” wait on “Design”" }).click();
  await expect.poll(blockedBy).toEqual([design.id]);
  await expect(page.getByText("“Build” now waits on “Design”")).toBeVisible();

  // Deleting the arrow leaves the Board alone; the arrow's menu stops the wait.
  const edge = page.locator(".react-flow__edge").first();
  await edge.click({ button: "right", force: true });
  await page.getByRole("menuitem", { name: "Stop “Build” waiting on “Design”" }).click();
  await expect.poll(blockedBy).toEqual([]);
  await edge.click({ button: "right", force: true });
  await page.getByRole("menuitem", { name: "Delete connection", exact: true }).click();
  await expect.poll(async () => (await saved(page)).edges.length).toBe(0);
});
