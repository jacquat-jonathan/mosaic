import { expect, test, type Page } from "@playwright/test";
import { openMockVault } from "./mock-vault";

// Canvases written outside Mosaic (by hand, git, another tool) with values the viewer can't draw.
// Each must open in Source with an explanation, or draw without the bad value, never blank the window.
const node = { id: "a", type: "text", x: 0, y: 0, width: 160, height: 90 };
const BROKEN = {
  "Number text.canvas": { nodes: [{ ...node, text: 5 }], edges: [] },
  "Null edge.canvas": { nodes: [{ ...node, text: "Card" }], edges: [null] },
};

async function open(page: Page, path: string, content: unknown) {
  await page.evaluate(
    async ([path, content]) => {
      const m = (
        window as unknown as {
          __mosaic: {
            mockInvoke(command: string, args: object): Promise<unknown>;
            useWorkspace: { getState(): { open(path: string, options: { newTab: boolean }): Promise<void> } };
          };
        }
      ).__mosaic;
      await m.mockInvoke("write_file", { path, content: JSON.stringify(content) });
      await m.useWorkspace.getState().open(path, { newTab: true });
    },
    [path, content] as const,
  );
}

test.beforeEach(async ({ page }) => {
  await page.goto("/");
  await openMockVault(page);
  await page.waitForFunction(() => "__mosaic" in window);
});

for (const [path, content] of Object.entries(BROKEN)) {
  test(`${path} opens in Source instead of blanking the window`, async ({ page }) => {
    await open(page, path, content);
    await expect(page.getByText("Can't display this canvas")).toBeVisible();
    await expect(page.getByRole("radio", { name: "Source" })).toBeChecked();
    // The rest of the window is still there.
    await expect(page.getByRole("tab", { name: new RegExp(`^${path.replace(".canvas", "")}`) })).toBeVisible();
  });
}

test("a card whose icon or shape is an object key like constructor draws as a plain card", async ({ page }) => {
  await open(page, "Constructor.canvas", {
    nodes: [{ ...node, text: "Still here", icon: "constructor", shape: "constructor" }],
    edges: [],
  });
  await expect(page.locator(".canvas-text", { hasText: "Still here" })).toBeVisible();
  await expect(page.locator(".card-icon")).toHaveCount(0);
});
