import { expect, test, type Page } from "@playwright/test";
import { openMockVault } from "./mock-vault";

// Align, distribute, layer order, text size and locking cards, each one step for ⌘Z.
const CANVAS = JSON.stringify({
  nodes: [
    { id: "g", type: "group", x: 0, y: 0, width: 400, height: 300, label: "Team" },
    { id: "in", type: "text", text: "Inside", x: 40, y: 60, width: 120, height: 60 },
    { id: "a", type: "text", text: "Alpha", x: 500, y: 0, width: 120, height: 60 },
    { id: "b", type: "text", text: "Beta", x: 540, y: 150, width: 120, height: 60 },
    // Bottom middle: clear of the zoom buttons (bottom left) and the minimap (bottom right).
    { id: "c", type: "text", text: "Gamma", x: 350, y: 400, width: 120, height: 60 },
  ],
  edges: [],
});

type Mosaic = {
  __mosaic: {
    mockInvoke(command: string, args: object): Promise<{ content: string } | unknown>;
    useWorkspace: { getState(): { open(path: string, options: { newTab: boolean }): Promise<void> } };
  };
};
type Card = { id: string; x: number; y: number; locked?: boolean; textSize?: string };

const saved = (page: Page) =>
  page.evaluate(async () => {
    const m = (window as unknown as Mosaic).__mosaic;
    const { content } = (await m.mockInvoke("read_file", { path: "Arrange.canvas" })) as { content: string };
    return (JSON.parse(content) as { nodes: Card[] }).nodes;
  });
const at = (page: Page, ids: string[]) => async () => {
  const nodes = await saved(page);
  return ids.map((id) => {
    const n = nodes.find((x) => x.id === id);
    return n ? [n.x, n.y] : null;
  });
};

async function open(page: Page) {
  await page.goto("/");
  await openMockVault(page);
  await page.waitForFunction(() => "__mosaic" in window);
  await page.evaluate(async (content) => {
    const m = (window as unknown as Mosaic).__mosaic;
    await m.mockInvoke("write_file", { path: "Arrange.canvas", content });
    await m.useWorkspace.getState().open("Arrange.canvas", { newTab: true });
  }, CANVAS);
  await expect(page.locator(".react-flow__node")).toHaveCount(5);
  // React Flow adds to the selection with ⌘ when the browser says it runs on a Mac (WebKit does here).
  return (await page.evaluate(() => navigator.userAgent.includes("Mac"))) ? "Meta" : "Control";
}

const card = (page: Page, id: string) => page.locator(`.react-flow__node[data-id="${id}"]`);
async function menu(page: Page, id: string, path: string[], role: "menuitem" | "menuitemcheckbox" = "menuitem") {
  await card(page, id).click({ button: "right" });
  for (const item of path.slice(0, -1)) await page.getByRole("menuitem", { name: item, exact: true }).hover();
  await page.getByRole(role, { name: path[path.length - 1], exact: true }).click();
}

test("align, distribute, layer order and text size, each undone with one ⌘Z", async ({ page }) => {
  const multi = await open(page);
  const selectABC = async () => {
    // Clear what is selected first: a ⌘-click on a card that is still selected would deselect it.
    await page.locator(".react-flow__pane").click({ position: { x: 5, y: 5 } });
    await expect(page.locator(".react-flow__node.selected")).toHaveCount(0);
    await card(page, "a").click();
    await card(page, "b").click({ modifiers: [multi] });
    await card(page, "c").click({ modifiers: [multi] });
    await expect(page.locator(".react-flow__node.selected")).toHaveCount(3);
  };

  await selectABC();
  await menu(page, "a", ["Align", "Left edges"]);
  await expect.poll(at(page, ["a", "b", "c"])).toEqual([
    [350, 0],
    [350, 150],
    [350, 400],
  ]);
  await page.keyboard.press("ControlOrMeta+z");
  await expect.poll(at(page, ["a", "b", "c"])).toEqual([
    [500, 0],
    [540, 150],
    [350, 400],
  ]);

  // Span 0–460, three cards of 60: gaps of 140, so Beta goes to 200.
  await selectABC();
  await menu(page, "b", ["Distribute", "Vertically"]);
  await expect.poll(at(page, ["a", "b", "c"])).toEqual([
    [500, 0],
    [540, 200],
    [350, 400],
  ]);
  await page.keyboard.press("ControlOrMeta+z");
  await expect.poll(at(page, ["b"])).toEqual([[540, 150]]);

  // Bring to front moves the card to the end of the file; Send to back to the start.
  await page.locator(".react-flow__pane").click({ position: { x: 5, y: 5 } });
  await card(page, "a").click();
  await expect(page.locator(".react-flow__node.selected")).toHaveCount(1);
  await menu(page, "a", ["Bring to front"]);
  await expect.poll(async () => (await saved(page)).map((n) => n.id)).toEqual(["g", "in", "b", "c", "a"]);
  await menu(page, "c", ["Send to back"]);
  await expect.poll(async () => (await saved(page)).map((n) => n.id)).toEqual(["c", "g", "in", "b", "a"]);
  await page.keyboard.press("ControlOrMeta+z");
  await expect.poll(async () => (await saved(page)).map((n) => n.id)).toEqual(["g", "in", "b", "c", "a"]);

  // Text size: stored by name, drawn at its size.
  await menu(page, "a", ["Text", "Large"], "menuitemcheckbox");
  await expect.poll(async () => (await saved(page)).find((n) => n.id === "a")?.textSize).toBe("large");
  await expect(card(page, "a").locator(".canvas-text")).toHaveCSS("font-size", "18px");
  await page.keyboard.press("ControlOrMeta+z");
  await expect.poll(async () => (await saved(page)).find((n) => n.id === "a")?.textSize).toBeUndefined();
});

test("a locked card stays put: no drag, no delete, not moved by its group or Layout", async ({ page }) => {
  const multi = await open(page);
  await menu(page, "in", ["Lock"]);
  await expect.poll(async () => (await saved(page)).find((n) => n.id === "in")?.locked).toBe(true);
  await expect(card(page, "in").locator(".canvas-lock")).toBeVisible();

  // Dragging it does nothing.
  const box = (await card(page, "in").boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 + 120, box.y + box.height / 2 + 80, { steps: 8 });
  await page.mouse.up();
  await expect.poll(at(page, ["in"])).toEqual([[40, 60]]);

  // Dragging its group leaves it where it is. Dragging the locked card panned the view, so the
  // group's bottom may now sit under the canvas controls: take hold of it near its top instead.
  const group = (await card(page, "g").boundingBox())!;
  await page.mouse.move(group.x + group.width - 30, group.y + 30);
  await page.mouse.down();
  await page.mouse.move(group.x + group.width + 30, group.y + 30, { steps: 8 });
  await page.mouse.up();
  await expect.poll(async () => (await at(page, ["g"])())[0]?.[0]).toBeGreaterThan(0);
  await expect.poll(at(page, ["in"])).toEqual([[40, 60]]);

  // Delete with a locked and an unlocked card selected removes only the unlocked one.
  await card(page, "in").click();
  await card(page, "a").click({ modifiers: [multi] });
  await page.keyboard.press("Backspace");
  await expect(page.locator(".react-flow__node")).toHaveCount(4);
  await expect.poll(async () => (await saved(page)).map((n) => n.id).sort()).toEqual(["b", "c", "g", "in"]);

  // Layout arranges the others and leaves it.
  await page.locator(".react-flow__pane").click({ position: { x: 5, y: 5 } });
  await page.getByRole("button", { name: /Layout/ }).click();
  await page.getByRole("menuitem", { name: "Top to bottom", exact: true }).click();
  await expect.poll(at(page, ["in"])).toEqual([[40, 60]]);

  // With the locked card and one other selected, Layout has nothing to arrange: nothing else moves.
  // (Wait for the Layout above to be saved first: it moved b.)
  await expect.poll(at(page, ["b"])).not.toEqual([[540, 150]]);
  const before = await at(page, ["b", "c"])();
  await page.locator(".react-flow__pane").click({ position: { x: 5, y: 5 } });
  await card(page, "in").click();
  await card(page, "b").click({ modifiers: [multi] });
  await expect(page.locator(".react-flow__node.selected")).toHaveCount(2);
  await page.getByRole("button", { name: /Layout/ }).click();
  await page.getByRole("menuitem", { name: "Left to right", exact: true }).click();
  await page.keyboard.press("Escape");
  await page.waitForTimeout(300);
  expect(await at(page, ["b", "c"])()).toEqual(before);

  // Unlocking takes the field away.
  await page.locator(".react-flow__pane").click({ position: { x: 5, y: 5 } });
  await menu(page, "in", ["Unlock"]);
  await expect.poll(async () => (await saved(page)).find((n) => n.id === "in")?.locked).toBeUndefined();
  await expect(card(page, "in").locator(".canvas-lock")).toHaveCount(0);
  await page.keyboard.press("ControlOrMeta+z");
  await expect.poll(async () => (await saved(page)).find((n) => n.id === "in")?.locked).toBe(true);
});
