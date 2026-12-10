import { expect, test, type Page } from "@playwright/test";
import { openMockVault } from "./mock-vault";

// Resizing a card keeps its other edge in place, and a timing diagram is laid out at its new size.
const CANVAS = JSON.stringify({
  nodes: [
    { id: "a", type: "text", text: "Guide", x: 0, y: 0, width: 200, height: 80 },
    { id: "b", type: "text", text: "Resize me", x: 300, y: 200, width: 200, height: 80 },
    {
      id: "t",
      type: "text",
      shape: "timing",
      text: "Door\nDoor: Closed@0 Open@5 Closed@12\ntime: 0..20 s",
      x: 0,
      y: 400,
      width: 300,
      height: 150,
    },
  ],
  edges: [],
});

type Mosaic = {
  __mosaic: {
    mockInvoke(command: string, args: object): Promise<{ content: string } | unknown>;
    useWorkspace: { getState(): { open(path: string, options: { newTab: boolean }): Promise<void> } };
  };
};

const card = (page: Page, id: string) =>
  page.evaluate(async (id) => {
    const m = (window as unknown as Mosaic).__mosaic;
    const { content } = (await m.mockInvoke("read_file", { path: "Resize.canvas" })) as { content: string };
    return (JSON.parse(content).nodes as { id: string; x: number; width: number; height: number }[]).find(
      (n) => n.id === id,
    )!;
  }, id);

/** Drags a resize handle of a selected card by `dx` screen pixels. */
async function resize(page: Page, id: string, side: "left" | "corner", dx: number) {
  await page.locator(`[data-id="${id}"]`).click();
  const handle = page.locator(
    `[data-id="${id}"] .react-flow__resize-control${side === "left" ? ".line.left" : ".handle.bottom.right"}`,
  );
  const box = (await handle.boundingBox())!;
  // A line is grabbed away from its middle, where a connection point sits on the edge.
  const [x, y] = [box.x + box.width / 2, box.y + box.height * (side === "left" ? 0.12 : 0.5)];
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + dx, y, { steps: 10 });
  await page.mouse.up();
}

test("resizing from the left edge keeps the right edge, and a timing card re-lays out", async ({ page }) => {
  await page.goto("/");
  await openMockVault(page);
  await page.waitForFunction(() => "__mosaic" in window);
  await page.evaluate(async (content) => {
    const m = (window as unknown as Mosaic).__mosaic;
    await m.mockInvoke("write_file", { path: "Resize.canvas", content });
    await m.useWorkspace.getState().open("Resize.canvas", { newTab: true });
  }, CANVAS);
  await expect(page.locator('[data-id="b"]')).toBeVisible();

  // Pull b's left edge to just right of a's right edge (x = 200), where dragging would snap it.
  const zoom = await page.evaluate(() => {
    const t = (document.querySelector(".react-flow__viewport") as HTMLElement).style.transform;
    return Number(/scale\(([\d.]+)\)/.exec(t)?.[1] ?? 1);
  });
  await resize(page, "b", "left", -97 * zoom);
  await expect.poll(async () => (await card(page, "b")).x).toBeLessThan(250);
  const b = await card(page, "b");
  expect(b.x + b.width).toBe(500);

  // The timing card draws at its new width right away.
  await resize(page, "t", "corner", 100 * zoom);
  await expect.poll(async () => (await card(page, "t")).width).toBeGreaterThan(350);
  const width = (await card(page, "t")).width;
  await expect(page.locator('[data-id="t"] .timing-svg')).toHaveAttribute(
    "viewBox",
    `0 0 ${width} ${(await card(page, "t")).height}`,
  );
});
