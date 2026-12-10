import { expect, test, type Page } from "@playwright/test";
import { openMockVault } from "./mock-vault";

// A canvas as Obsidian writes it, with a connection an agent placed at an off-grid point. Dragging
// one card must rewrite only that card's line.
const CANVAS = `{
	"nodes":[
		{"id":"a","type":"text","text":"Drag me","x":0,"y":0,"width":200,"height":80},
		{"id":"b","type":"text","text":"Stay","x":500,"y":0,"width":200,"height":300,"shape":"lifeline"}
	],
	"edges":[
		{"id":"e","fromNode":"a","toNode":"b","toOffset":0.08}
	]
}`;

type Mosaic = {
  __mosaic: {
    mockInvoke(command: string, args: object): Promise<{ content: string } | unknown>;
    useWorkspace: { getState(): { open(path: string, options: { newTab: boolean }): Promise<void> } };
  };
};

const read = (page: Page) =>
  page.evaluate(async () => {
    const m = (window as unknown as Mosaic).__mosaic;
    return ((await m.mockInvoke("read_file", { path: "Saved.canvas" })) as { content: string }).content;
  });

test("dragging a card saves only that card, keeping the file's layout and other connections", async ({ page }) => {
  await page.goto("/");
  await openMockVault(page);
  await page.waitForFunction(() => "__mosaic" in window);
  await page.evaluate(async (content) => {
    const m = (window as unknown as Mosaic).__mosaic;
    await m.mockInvoke("write_file", { path: "Saved.canvas", content });
    await m.useWorkspace.getState().open("Saved.canvas", { newTab: true });
  }, CANVAS);
  const card = page.locator('[data-id="a"]');
  await expect(card).toBeVisible();
  // The connection reaches the lifeline at its stored point, not snapped to 0.1.
  await expect(page.locator('[data-id="b"] [data-handleid="left:0.08"]')).toBeAttached();
  const box = (await card.boundingBox())!;
  await page.mouse.move(box.x + 20, box.y + 10);
  await page.mouse.down();
  await page.mouse.move(box.x + 60, box.y + 130, { steps: 8 });
  await page.mouse.up();
  await expect.poll(() => read(page)).not.toBe(CANVAS);
  const saved = (await read(page)).split("\n");
  const original = CANVAS.split("\n");
  expect(saved).toHaveLength(original.length);
  const changed = saved.flatMap((line, i) => (line === original[i] ? [] : [i]));
  expect(changed).toEqual([2]);
  expect(saved[2]).toMatch(
    /^\t\t\{"id":"a","type":"text","text":"Drag me","x":-?\d+,"y":\d+,"width":200,"height":80\},$/,
  );
});
