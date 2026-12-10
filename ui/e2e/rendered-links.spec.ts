import { expect, test, type Page } from "@playwright/test";
import { openMockVault } from "./mock-vault";

// Links in rendered content must open in the browser (http/https/mailto) or as a note, and never
// load in place of the app.
const LINKS = "Visit [docs](https://example.com/docs) or [the note](Ideas.md).";

async function write(page: Page, path: string, content: string) {
  await page.evaluate(
    async ([path, content]) => {
      const m = (
        window as unknown as {
          __mosaic: { mockInvoke(command: string, args: object): Promise<unknown>; external(paths: string[]): void };
        }
      ).__mosaic;
      await m.mockInvoke("write_file", { path, content });
      // Tell the vault, as the file watcher would, so the file list (and canvas file cards) see it.
      m.external([path]);
    },
    [path, content] as const,
  );
}

async function open(page: Page, path: string) {
  await page.evaluate(async (path) => {
    const m = (
      window as unknown as {
        __mosaic: { useWorkspace: { getState(): { open(path: string, o: { newTab: boolean }): Promise<void> } } };
      }
    ).__mosaic;
    await m.useWorkspace.getState().open(path, { newTab: true });
  }, path);
}

const activeTab = (page: Page) =>
  page.evaluate(() => {
    const m = (
      window as unknown as {
        __mosaic: { useWorkspace: { getState(): { panes: { active: string | null }[]; focused: string } } };
      }
    ).__mosaic;
    return m.useWorkspace.getState().panes.map((p) => p.active);
  });

test.beforeEach(async ({ page }) => {
  // In the browser build openExternal falls back to window.open: record it instead.
  await page.addInitScript(() => {
    (window as unknown as { opened: string[] }).opened = [];
    window.open = ((url: string) => {
      (window as unknown as { opened: string[] }).opened.push(String(url));
      return null;
    }) as typeof window.open;
  });
  await page.goto("/");
  await openMockVault(page);
  await page.waitForFunction(() => "__mosaic" in window);
});

const opened = (page: Page) => page.evaluate(() => (window as unknown as { opened: string[] }).opened);

test("links in canvas text cards and file previews open outside the window or as notes", async ({ page }) => {
  const start = page.url();
  await write(page, "Linked.md", LINKS);
  await write(
    page,
    "Links.canvas",
    JSON.stringify({
      nodes: [
        { id: "t", type: "text", x: 0, y: 0, width: 300, height: 120, text: LINKS },
        { id: "f", type: "file", x: 400, y: 0, width: 300, height: 200, file: "Linked.md" },
      ],
      edges: [],
    }),
  );
  await open(page, "Links.canvas");
  const text = page.locator('[data-id="t"]');
  await text.getByRole("link", { name: "docs" }).click();
  await expect.poll(() => opened(page)).toEqual(["https://example.com/docs"]);
  expect(page.url()).toBe(start);
  await text.getByRole("link", { name: "the note" }).click();
  await expect.poll(() => activeTab(page)).toContain("Ideas.md");

  await open(page, "Links.canvas");
  const file = page.locator('[data-id="f"]');
  await file.getByRole("link", { name: "docs" }).click();
  await expect.poll(() => opened(page)).toEqual(["https://example.com/docs", "https://example.com/docs"]);
  expect(page.url()).toBe(start);
  await expect(page.locator('[data-id="f"]')).toBeVisible();
});

test("a link in a Graphviz graph opens in the browser and the graph stays", async ({ page }) => {
  const start = page.url();
  await write(page, "graph.dot", 'digraph { a [URL="https://example.com/a"]; a -> b }');
  await open(page, "graph.dot");
  const node = page.locator(".rendered-host svg a").first();
  await expect(node).toBeAttached();
  await node.locator("text").click();
  await expect.poll(() => opened(page)).toEqual(["https://example.com/a"]);
  expect(page.url()).toBe(start);
  await expect(page.locator(".rendered-host svg")).toBeVisible();
});
