import { expect, test } from "./fixtures";

// 15 × 14 cards, each connected to the next one on its row: big enough that only what is in view is
// drawn (DRAW_IN_VIEW_FROM in CanvasEditor).
const COLS = 15;
const ROWS = 14;
const CANVAS = {
  nodes: Array.from({ length: COLS * ROWS }, (_, i) => ({
    id: `n${i}`,
    type: "text",
    x: (i % COLS) * 300,
    y: Math.floor(i / COLS) * 200,
    width: 220,
    height: 100,
    text: `Card ${i}`,
  })),
  edges: Array.from({ length: COLS * ROWS }, (_, i) => i)
    .filter((i) => i % COLS !== COLS - 1)
    .map((i) => ({ id: `e${i}`, fromNode: `n${i}`, fromSide: "right", toNode: `n${i + 1}`, toSide: "left" })),
};

test("a big canvas draws only the cards in view, and connections still reach cards out of view", async ({
  vault: page,
}) => {
  await page.waitForFunction(() => "__mosaic" in window);
  await page.evaluate(async (canvas) => {
    const m = window.__mosaic;
    await m.mockInvoke("write_file", { path: "Big.canvas", content: JSON.stringify(canvas) });
    await m.useWorkspace.getState().open("Big.canvas", { newTab: true });
  }, CANVAS);
  const cards = page.locator(".react-flow__node");
  // Opened fitted: every card is in view, and drawn.
  await expect(cards).toHaveCount(COLS * ROWS);
  const zoomIn = page.locator(".react-flow__controls-zoomin");
  for (let i = 0; i < 8; i++) await zoomIn.click();
  await expect.poll(() => cards.count()).toBeLessThan((COLS * ROWS) / 2);
  // Each card still drawn keeps its connections, including those to a card now out of view.
  const drawn = await cards.evaluateAll((els) => els.map((el) => el.getAttribute("data-id")!));
  const edgeOut = CANVAS.edges.find((e) => drawn.includes(e.fromNode) !== drawn.includes(e.toNode));
  expect(edgeOut).toBeDefined();
  await expect(page.locator(`.react-flow__edge[data-id="${edgeOut!.id}"] path.react-flow__edge-path`)).toHaveAttribute(
    "d",
    /\d/,
  );
});
