import { expect, test, type Page } from "@playwright/test";
import { openMockVault } from "./mock-vault";

type Mosaic = {
  __mosaic: {
    mockInvoke(command: string, args: object): Promise<{ content: string }>;
    useWorkspace: { getState(): { open(path: string, options: { newTab: boolean }): Promise<void> } };
  };
};

async function setup(page: Page) {
  await page.setViewportSize({ width: 1280, height: 860 });
  await page.goto("/");
  await openMockVault(page);
}

const openFile = (page: Page, path: string) =>
  page.evaluate(async (path) => {
    await (window as unknown as Mosaic).__mosaic.useWorkspace.getState().open(path, { newTab: true });
  }, path);

const readFile = (page: Page, path: string) =>
  page.evaluate(
    async (path) => (await (window as unknown as Mosaic).__mosaic.mockInvoke("read_file", { path })).content,
    path,
  );

const writeFile = (page: Page, path: string, content: string) =>
  page.evaluate(
    async ([path, content]) => {
      await (window as unknown as Mosaic).__mosaic.mockInvoke("write_file", { path, content, expectedHash: null });
    },
    [path, content] as const,
  );

test("text selected in a PDF becomes a highlight in its note, marked on its page and linked to it", async ({
  page,
}) => {
  await setup(page);
  await openFile(page, "Docs/sample.pdf");
  const second = page.locator('.pdf-page[data-page="2"]');
  const run = second.locator(".pdf-text-layer span", { hasText: "Second page" });
  await run.scrollIntoViewIfNeeded();
  await expect(run).toHaveCount(1);

  // Select the run's text as a drag would.
  await run.evaluate((el) => {
    const range = document.createRange();
    range.selectNodeContents(el);
    const selection = document.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
  });
  await page.getByRole("button", { name: "Highlight", exact: true }).click();

  const note = "Docs/sample highlights.md";
  await expect.poll(() => readFile(page, note).catch(() => "")).toContain("> Second page\n[[sample.pdf#page=2|p. 2]]");
  expect(await readFile(page, note)).toMatch(/^# Highlights: sample\n\nFrom \[\[sample\.pdf\]\]\n\n/);
  await expect(second.locator("mark.pdf-highlight")).toHaveText("Second page");
  const bar = page.getByRole("group", { name: "PDF highlights", exact: true });
  await expect(bar).toContainText("1 highlight");

  // The note's page link opens the PDF at page 2.
  await bar.getByRole("button", { name: "Open note", exact: true }).click();
  await expect(page.getByRole("tab", { name: /sample highlights/, selected: true })).toBeVisible();
  await page.locator(".cm-content").getByText("p. 2", { exact: true }).click();
  await expect(page.getByRole("tab", { name: /sample\.pdf/, selected: true })).toBeVisible();
  const viewer = page.getByRole("region", { name: "PDF preview: Docs/sample.pdf" });
  // Page 2 is at the top, or as near as the last page can scroll.
  await expect
    .poll(() =>
      viewer.evaluate((box) => {
        const target = box.querySelector('.pdf-page[data-page="2"]')!;
        const gap = target.getBoundingClientRect().top - box.getBoundingClientRect().top;
        return gap < 40 || box.scrollTop >= box.scrollHeight - box.clientHeight - 2;
      }),
    )
    .toBe(true);
  expect(await viewer.evaluate((box) => box.scrollTop)).toBeGreaterThan(100);
  await expect(page.locator('.pdf-page[data-page="2"] mark.pdf-highlight')).toHaveText("Second page");
});

test("a Markdown link to a PDF page opens it there, and an embed of a page starts at it", async ({ page }) => {
  await setup(page);
  await writeFile(
    page,
    "PDF links.md",
    "# PDF links\n\nSee [p. 2](Docs/sample.pdf#page=2) here.\n\n![[sample.pdf#page=2]]\n",
  );
  await openFile(page, "PDF links.md");
  const embed = page.locator(".cm-embed-pdf");
  await expect(embed.locator('.pdf-page[data-page="2"]')).toHaveCount(1);
  await expect(embed.locator('.pdf-page[data-page="1"]')).toHaveCount(0);

  await page.locator(".cm-content .cm-link", { hasText: "p. 2" }).first().click();
  await expect(page.getByRole("tab", { name: /sample\.pdf/, selected: true })).toBeVisible();
  const viewer = page.getByRole("region", { name: "PDF preview: Docs/sample.pdf" });
  await expect
    .poll(() =>
      viewer.evaluate((box) => {
        const target = box.querySelector('.pdf-page[data-page="2"]');
        if (!target) return false;
        const gap = target.getBoundingClientRect().top - box.getBoundingClientRect().top;
        return gap < 40 || box.scrollTop >= box.scrollHeight - box.clientHeight - 2;
      }),
    )
    .toBe(true);
  expect(await viewer.evaluate((box) => box.scrollTop)).toBeGreaterThan(100);
});

test("the graph can be narrowed to a folder and a tag", async ({ page }) => {
  await setup(page);
  await writeFile(page, "Projects/Roadmap.md", "# Roadmap\n\n#roadmap for [[Plan]]\n");
  await writeFile(page, "Notes/Other.md", "# Other\n\n#roadmap too, see [[Welcome]]\n");
  await page.keyboard.press("Meta+P");
  await page.keyboard.type("Open graph view");
  await page.keyboard.press("Enter");
  const graph = page.getByRole("group", { name: "Link graph of the vault" });
  await expect(graph.getByRole("button", { name: /^Welcome,/ })).toBeVisible();

  const tag = page.getByRole("combobox", { name: "Show notes with tag" });
  await tag.selectOption({ label: "#roadmap (2)" });
  await expect(graph.getByRole("button", { name: /^Roadmap,/ })).toBeVisible();
  await expect(graph.getByRole("button", { name: /^Other,/ })).toBeVisible();
  await expect(graph.getByRole("button", { name: /^Welcome,/ })).toHaveCount(0);

  const folder = page.getByRole("combobox", { name: "Show notes in folder" });
  await folder.selectOption("Projects");
  await expect(graph.getByRole("button", { name: /^Roadmap,/ })).toBeVisible();
  await expect(graph.getByRole("button", { name: /^Other,/ })).toHaveCount(0);

  await tag.selectOption("");
  await expect(graph.getByRole("button", { name: /^Plan,/ })).toBeVisible();
  await expect(graph.getByRole("button", { name: /^Roadmap,/ })).toBeVisible();
  await expect(graph.getByRole("button", { name: /^Welcome,/ })).toHaveCount(0);
});
