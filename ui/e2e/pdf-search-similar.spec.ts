import { expect, test, type Page } from "@playwright/test";
import { openMockVault } from "./mock-vault";

type Mosaic = {
  __mosaic: {
    mockInvoke(command: string, args: object): Promise<unknown>;
    useVault: { getState(): { refresh(): Promise<void> } };
    useWorkspace: { getState(): { open(path: string, options: { newTab: boolean }): Promise<void> } };
  };
};

async function setup(page: Page) {
  await page.setViewportSize({ width: 1280, height: 860 });
  await page.goto("/");
  await openMockVault(page);
}

const writeFiles = (page: Page, files: [string, string][]) =>
  page.evaluate(async (files) => {
    const mock = (window as unknown as Mosaic).__mosaic;
    for (const [path, content] of files) await mock.mockInvoke("create_file", { path, content, root: null });
    await mock.useVault.getState().refresh();
  }, files);

/** Page `n` of the open PDF is at the top of its viewer (or as near as the last page can scroll). */
const showsPage = (page: Page, n: number) =>
  page.getByRole("region", { name: "PDF preview: Docs/sample.pdf" }).evaluate((box, n) => {
    const target = box.querySelector(`.pdf-page[data-page="${n}"]`);
    if (!target) return false;
    const gap = target.getBoundingClientRect().top - box.getBoundingClientRect().top;
    return box.scrollTop > 100 && (gap < 40 || box.scrollTop >= box.scrollHeight - box.clientHeight - 2);
  }, n);

test("search finds a PDF's text and opens it at the page; a highlight's quote offers its page", async ({ page }) => {
  await setup(page);
  await page.getByRole("tab", { name: "Find", exact: true }).click();
  const panel = page.getByRole("group", { name: "Note search", exact: true });
  const input = panel.getByRole("textbox", { name: "Search notes", exact: true });
  await input.fill("second page");
  const pdf = panel.getByRole("button", { name: /^sample\.pdf\s*p\. 2/ });
  await expect(pdf).toBeVisible();
  await expect(pdf).toContainText("Second page");
  await pdf.click();
  await expect(page.getByRole("tab", { name: /sample\.pdf/, selected: true })).toBeVisible();
  await expect.poll(() => showsPage(page, 2)).toBe(true);

  await writeFiles(page, [
    ["Docs/sample highlights.md", "# Highlights: sample\n\n> Second page\n[[sample.pdf#page=2|p. 2]]\n"],
  ]);
  // The Find sidebar is still open (clicking its tab again would close it): search again.
  await input.fill("");
  await input.fill("second page");
  const quote = panel.getByRole("listitem").filter({ hasText: "sample highlights" });
  // The note opens as a note; its button opens the quoted page.
  await quote.getByRole("button", { name: "Open sample.pdf at p. 2", exact: true }).click();
  await expect(page.getByRole("tab", { name: /sample\.pdf/, selected: true })).toBeVisible();
  await expect.poll(() => showsPage(page, 2)).toBe(true);
});

test("Find similar notes opens the note's similar notes with why each ranks", async ({ page }) => {
  await setup(page);
  await writeFiles(page, [
    ["Biology/Cells.md", "# Cells\n\n#biology\nCells hold mitochondria. See [[Proteins]].\n"],
    ["Biology/Proteins.md", "# Proteins\n\nRibosomes make proteins.\n"],
    ["Notes/Organelles.md", "# Organelles\n\n#biology\nMitochondria and other organelles.\n"],
  ]);
  await page.evaluate(async () => {
    await (window as unknown as Mosaic).__mosaic.useWorkspace.getState().open("Biology/Cells.md", { newTab: true });
  });
  await expect(page.getByRole("tab", { name: /Cells/, selected: true })).toBeVisible();
  await page.keyboard.press("Meta+P");
  await page.keyboard.type("Find similar notes");
  await page.keyboard.press("Enter");
  const details = page.getByRole("group", { name: "Note details", exact: true });
  const section = details.getByRole("region", { name: "Similar notes", exact: true });
  await expect(section.getByRole("button", { name: /Similar notes/ })).toHaveAttribute("aria-expanded", "true");
  await expect(section.getByRole("button", { name: /Similar notes/ })).toBeFocused();
  const organelles = section.locator(".similar-note").filter({ hasText: "Organelles" });
  await expect(organelles).toContainText("tags: #biology");
  await expect(organelles).toContainText("shared words: mitochondria");
  await expect(organelles).toContainText("Mitochondria and other organelles.");
  await expect(section.getByRole("button", { name: "Proteins linked", exact: true })).toBeVisible();
  await organelles.getByRole("button", { name: "Organelles", exact: true }).click();
  await expect(page.getByRole("tab", { name: /Organelles/, selected: true })).toBeVisible();
});
