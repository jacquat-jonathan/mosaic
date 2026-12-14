import { expect, test, type Page } from "@playwright/test";
import { openMockVault } from "./mock-vault";

// Styling several selected cards at once, the recent colours at the top of the Colour menu, and a
// connection's label colour.
const CANVAS = JSON.stringify({
  nodes: [
    { id: "a", type: "text", text: "Alpha", x: 0, y: 0, width: 200, height: 80 },
    { id: "b", type: "text", text: "Beta", x: 400, y: 0, width: 200, height: 80 },
    { id: "c", type: "text", text: "Gamma", x: 0, y: 300, width: 200, height: 80 },
    { id: "d", type: "text", text: "Delta", x: 400, y: 300, width: 200, height: 80 },
  ],
  edges: [
    { id: "e", fromNode: "a", fromSide: "right", toNode: "b", toSide: "left", label: "uses" },
    { id: "f", fromNode: "c", fromSide: "right", toNode: "d", toSide: "left" },
  ],
});

type Mosaic = {
  __mosaic: {
    mockInvoke(command: string, args: object): Promise<{ content: string } | unknown>;
    useWorkspace: { getState(): { open(path: string, options: { newTab: boolean }): Promise<void> } };
  };
};
type Item = {
  id: string;
  color?: string;
  icon?: string;
  labelColor?: string;
  line?: string;
  fromSide?: string;
  toSide?: string;
};

const saved = (page: Page) =>
  page.evaluate(async () => {
    const m = (window as unknown as Mosaic).__mosaic;
    const { content } = (await m.mockInvoke("read_file", { path: "Multi.canvas" })) as { content: string };
    return JSON.parse(content) as { nodes: Item[]; edges: Item[] };
  });
const field = (page: Page, key: keyof Item) => async () =>
  Object.fromEntries((await saved(page)).nodes.map((n) => [n.id, n[key] ?? null]));

test("a menu on one of several selected cards styles them all, and remembers recent colours", async ({ page }) => {
  await page.goto("/");
  await openMockVault(page);
  await page.waitForFunction(() => "__mosaic" in window);
  await page.evaluate(async (content) => {
    const m = (window as unknown as Mosaic).__mosaic;
    await m.mockInvoke("write_file", { path: "Multi.canvas", content });
    await m.useWorkspace.getState().open("Multi.canvas", { newTab: true });
  }, CANVAS);
  await expect(page.locator(".react-flow__node")).toHaveCount(4);

  // React Flow adds to the selection with ⌘ when the browser says it runs on a Mac (WebKit does here).
  const multiSelect = (await page.evaluate(() => navigator.userAgent.includes("Mac"))) ? "Meta" : "Control";
  await page.locator('[data-id="a"]').click();
  await page.locator('[data-id="b"]').click({ modifiers: [multiSelect] });
  await expect(page.locator(".react-flow__node.selected")).toHaveCount(2);

  const menu = async (item: string) => {
    await page.locator('[data-id="a"]').click({ button: "right" });
    await page.getByRole("menuitem", { name: item, exact: true }).hover();
  };
  await menu("Colour");
  await expect(page.getByRole("menuitem", { name: /^2 cards/ })).toBeVisible();
  // No recent colours yet.
  await expect(page.getByRole("menuitem", { name: "Recent", exact: true })).toHaveCount(0);
  await page.getByRole("menuitemcheckbox", { name: "Teal", exact: true }).click();
  await expect.poll(field(page, "color")).toEqual({ a: "#12a594", b: "#12a594", c: null, d: null });

  await menu("Icon");
  await page.getByRole("menuitemcheckbox", { name: "Server", exact: true }).click();
  await expect.poll(field(page, "icon")).toEqual({ a: "server", b: "server", c: null, d: null });

  // The colour just used comes first, under "Recent", and applies like the swatch.
  await page.locator('[data-id="c"]').click();
  await page.locator('[data-id="c"]').click({ button: "right" });
  await page.getByRole("menuitem", { name: "Colour", exact: true }).hover();
  await expect(page.getByRole("menuitem", { name: "Recent", exact: true })).toBeVisible();
  await page.getByRole("menuitem", { name: "Teal", exact: true }).click();
  await expect.poll(field(page, "color")).toEqual({ a: "#12a594", b: "#12a594", c: "#12a594", d: null });

  // A connection with a label offers a label colour, which tints its label.
  // The label covers the middle of the line and the cards its ends: right-click the line just
  // before it reaches Beta's left side (at the side's middle).
  const nearEnd = async (card: string) => {
    const box = await page.locator(`[data-id="${card}"]`).boundingBox();
    if (!box) throw new Error(`${card} isn't on screen`);
    return { x: box.x - 40, y: box.y + box.height / 2 };
  };
  const onE = await nearEnd("b");
  await page.mouse.click(onE.x, onE.y, { button: "right" });
  await page.getByRole("menuitem", { name: "Label colour", exact: true }).hover();
  await page.getByRole("menuitemcheckbox", { name: "Green", exact: true }).click();
  await expect.poll(async () => (await saved(page)).edges[0].labelColor).toBe("4");
  await expect(page.locator(".edge-label.edge-label-colored")).toHaveText("uses");

  // A menu on one of two selected connections changes both, and keeps the sides they attach to.
  const onF = await nearEnd("d");
  await page.mouse.click(onE.x, onE.y);
  await page.keyboard.down(multiSelect);
  await page.mouse.click(onF.x, onF.y);
  await page.keyboard.up(multiSelect);
  await expect(page.locator(".react-flow__edge.selected")).toHaveCount(2);
  await page.mouse.click(onF.x, onF.y, { button: "right" });
  await expect(page.getByRole("menuitem", { name: "2 connections", exact: true })).toBeVisible();
  await page.getByRole("menuitem", { name: "Line", exact: true }).hover();
  await page.getByRole("menuitemcheckbox", { name: "Dashed", exact: true }).click();
  await expect
    .poll(async () => (await saved(page)).edges.map((x) => [x.id, x.line, x.fromSide, x.toSide]))
    .toEqual([
      ["e", "dashed", "right", "left"],
      ["f", "dashed", "right", "left"],
    ]);
  await page.mouse.click(onF.x, onF.y, { button: "right" });
  await page.getByRole("menuitem", { name: "Colour", exact: true }).hover();
  await page.getByRole("menuitemcheckbox", { name: "Purple", exact: true }).click();
  await expect.poll(async () => (await saved(page)).edges.map((x) => x.color)).toEqual(["6", "6"]);
  // The label colour went only to the connection with a label.
  expect((await saved(page)).edges.map((x) => x.labelColor ?? null)).toEqual(["4", null]);
});
