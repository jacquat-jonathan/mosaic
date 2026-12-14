import { expect, test, type Page } from "@playwright/test";
import { openMockVault } from "./mock-vault";

// Undo, redo, duplicate and paste in a canvas, and Delete only while the canvas has the keyboard.
const CANVAS = JSON.stringify({
  nodes: [
    { id: "a", type: "text", text: "Alpha", x: 0, y: 0, width: 200, height: 80 },
    { id: "b", type: "text", text: "Beta", x: 400, y: 0, width: 200, height: 80 },
  ],
  edges: [{ id: "e", fromNode: "a", toNode: "b" }],
});

type Mosaic = {
  __mosaic: {
    mockInvoke(command: string, args: object): Promise<{ content: string } | unknown>;
    useWorkspace: { getState(): { open(path: string, options: { newTab: boolean }): Promise<void> } };
  };
};

const saved = (page: Page) =>
  page.evaluate(async () => {
    const m = (window as unknown as Mosaic).__mosaic;
    const { content } = (await m.mockInvoke("read_file", { path: "Undo.canvas" })) as { content: string };
    const doc = JSON.parse(content) as { nodes: { text: string }[]; edges: unknown[] };
    return { cards: doc.nodes.map((n) => n.text).sort(), edges: doc.edges.length };
  });

test("delete, undo, redo, duplicate and paste cards; Backspace elsewhere leaves the canvas alone", async ({ page }) => {
  await page.goto("/");
  await openMockVault(page);
  await page.waitForFunction(() => "__mosaic" in window);
  await page.evaluate(async (content) => {
    const m = (window as unknown as Mosaic).__mosaic;
    await m.mockInvoke("write_file", { path: "Undo.canvas", content });
    await m.useWorkspace.getState().open("Undo.canvas", { newTab: true });
  }, CANVAS);
  const cards = page.locator(".react-flow__node");
  await expect(cards).toHaveCount(2);

  // Backspace while the keyboard is elsewhere in the window does nothing to the selected card.
  await page.locator('[data-id="a"]').click();
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await page.keyboard.press("Backspace");
  await expect(cards).toHaveCount(2);
  // Nor does it take the window back in its history, as WebKit on macOS does by default.
  expect(
    await page.evaluate(() => {
      const event = new KeyboardEvent("keydown", { key: "Backspace", bubbles: true, cancelable: true });
      document.body.dispatchEvent(event);
      return event.defaultPrevented;
    }),
  ).toBe(true);

  // Delete a card (its connection goes with it), then undo and redo.
  await page.locator('[data-id="a"]').click();
  await page.keyboard.press("Backspace");
  await expect(cards).toHaveCount(1);
  await expect.poll(() => saved(page)).toEqual({ cards: ["Beta"], edges: 0 });
  await page.keyboard.press("ControlOrMeta+z");
  await expect(cards).toHaveCount(2);
  await expect(page.locator(".react-flow__edge")).toHaveCount(1);
  await expect.poll(() => saved(page)).toEqual({ cards: ["Alpha", "Beta"], edges: 1 });
  await page.keyboard.press("ControlOrMeta+Shift+z");
  await expect(cards).toHaveCount(1);
  await page.keyboard.press("ControlOrMeta+z");
  await expect(cards).toHaveCount(2);

  // React Flow adds to the selection with ⌘ when the browser says it runs on a Mac (WebKit does here).
  const multiSelect = (await page.evaluate(() => navigator.userAgent.includes("Mac"))) ? "Meta" : "Control";
  // Duplicate both cards: the connection between them is copied too.
  await page.locator('[data-id="a"]').click();
  await page.locator('[data-id="b"]').click({ modifiers: [multiSelect] });
  await expect(page.locator(".react-flow__node.selected")).toHaveCount(2);
  await page.keyboard.press("ControlOrMeta+d");
  await expect(cards).toHaveCount(4);
  await expect.poll(() => saved(page)).toEqual({ cards: ["Alpha", "Alpha", "Beta", "Beta"], edges: 2 });

  // Copy one card and paste it twice; undo takes the last paste back.
  // Its duplicate overlaps it lower right: click the original's top left corner.
  await page.locator('[data-id="b"]').click({ position: { x: 10, y: 10 } });
  await page.keyboard.press("ControlOrMeta+c");
  await page.keyboard.press("ControlOrMeta+v");
  await page.keyboard.press("ControlOrMeta+v");
  await expect(cards).toHaveCount(6);
  await page.keyboard.press("ControlOrMeta+z");
  await expect(cards).toHaveCount(5);
  await expect.poll(() => saved(page)).toEqual({ cards: ["Alpha", "Alpha", "Beta", "Beta", "Beta"], edges: 2 });
});

test("the Undo and Redo buttons, and ⌘Z after clicking a toolbar button", async ({ page }) => {
  await page.goto("/");
  await openMockVault(page);
  await page.waitForFunction(() => "__mosaic" in window);
  await page.evaluate(async (content) => {
    const m = (window as unknown as Mosaic).__mosaic;
    await m.mockInvoke("write_file", { path: "Undo.canvas", content });
    await m.useWorkspace.getState().open("Undo.canvas", { newTab: true });
  }, CANVAS);
  const cards = page.locator(".react-flow__node");
  await expect(cards).toHaveCount(2);
  const undo = page.getByRole("button", { name: "Undo", exact: true });
  const redo = page.getByRole("button", { name: "Redo", exact: true });
  await expect(undo).toBeDisabled();
  await expect(redo).toBeDisabled();

  await page.locator('[data-id="a"]').click();
  await page.keyboard.press("Backspace");
  await expect(cards).toHaveCount(1);
  await expect(undo).toBeEnabled();
  await undo.click();
  await expect(cards).toHaveCount(2);
  await expect.poll(() => saved(page)).toEqual({ cards: ["Alpha", "Beta"], edges: 1 });
  await expect(undo).toBeDisabled();
  await redo.click();
  await expect(cards).toHaveCount(1);
  await expect(redo).toBeDisabled();

  // Two steps back to undo (Alpha's and Beta's deletes). With the keyboard on a toolbar button, ⌘Z
  // and ⇧⌘Z still reach the canvas, one step at a time.
  await page.locator('[data-id="b"]').click();
  await page.keyboard.press("Backspace");
  await expect(cards).toHaveCount(0);
  const fit = page.getByRole("button", { name: "Fit to view", exact: true });
  await fit.focus();
  await page.keyboard.press("ControlOrMeta+z");
  await expect(cards).toHaveCount(1);
  await expect(fit).toBeFocused();
  await page.keyboard.press("ControlOrMeta+z");
  await expect(cards).toHaveCount(2);
  await page.keyboard.press("ControlOrMeta+Shift+z");
  await expect(cards).toHaveCount(1);
  await expect.poll(() => saved(page)).toEqual({ cards: ["Beta"], edges: 0 });

  // With nothing holding the keyboard (a menu or dialog closed, or the focused card went), ⌘Z
  // still undoes in the canvas used last.
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await page.keyboard.press("ControlOrMeta+z");
  await expect(cards).toHaveCount(2);
  await expect.poll(() => saved(page)).toEqual({ cards: ["Alpha", "Beta"], edges: 1 });
});
