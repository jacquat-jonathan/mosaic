import { expect, test, type Page } from "@playwright/test";
import { openMockVault } from "./mock-vault";

// A stroke in a drawing is saved once it ends (not serialised on every pointer move).
type Mosaic = {
  __mosaic: {
    mockInvoke(command: string, args: object): Promise<{ content: string } | unknown>;
    useWorkspace: { getState(): { open(path: string, options: { newTab: boolean }): Promise<void> } };
  };
};

const read = (page: Page) =>
  page.evaluate(async () => {
    const m = (window as unknown as Mosaic).__mosaic;
    return ((await m.mockInvoke("read_file", { path: "Draw.excalidraw" })) as { content: string }).content;
  });

test("drawing a rectangle saves it when the stroke ends", async ({ page }) => {
  await page.goto("/");
  await openMockVault(page);
  await page.waitForFunction(() => "__mosaic" in window);
  await page.evaluate(async () => {
    const m = (window as unknown as Mosaic).__mosaic;
    const content = '{"type":"excalidraw","version":2,"elements":[],"appState":{},"files":{}}';
    await m.mockInvoke("write_file", { path: "Draw.excalidraw", content });
    await m.useWorkspace.getState().open("Draw.excalidraw", { newTab: true });
  });
  const surface = page.locator(".excalidraw-host canvas.interactive");
  await expect(surface).toBeVisible();
  await page
    .locator(".excalidraw-host")
    .getByTitle(/^Rectangle/)
    .click();
  const box = (await surface.boundingBox())!;
  const [x, y] = [box.x + box.width / 3, box.y + box.height / 3];
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 120, y + 80, { steps: 12 });
  await page.mouse.up();
  await expect.poll(() => read(page)).toContain('"type": "rectangle"');
});
