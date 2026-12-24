import { expect, test, type Page } from "@playwright/test";
import { openMockVault } from "./mock-vault";
import { narrowTo } from "./viewport";

async function queryNote(page: Page) {
  await page.goto("/");
  await openMockVault(page);
  await page.evaluate(async () => {
    const m = window.__mosaic;
    await m.mockInvoke("write_file", {
      path: "Query UI.md",
      content: "# Query UI\n\n```query\nfolder:Projects\n```\n\nEnd.\n",
      expectedHash: null,
    });
    await m.useWorkspace.getState().open("Query UI.md", { newTab: true });
  });
  await expect(page.locator(".editor-query .query-note-link").first()).toBeVisible();
}
test("embedded query keyboard sorting updates its source", async ({ page }) => {
  await queryNote(page);
  const query = page.locator(".editor-query");
  const sort = query.getByRole("button", { name: "Sort by Note, ascending", exact: true });
  await sort.focus();
  await sort.press("Enter");
  await expect(query.getByRole("button", { name: "Sort by Note, descending", exact: true })).toBeFocused();
  await expect
    .poll(() => page.evaluate(() => window.__mosaic.useWorkspace.getState().buffers["Query UI.md"].content))
    .toContain("folder:Projects sort:title");
});
test("a task: query says that checkboxes are not tasks", async ({ page }) => {
  await queryNote(page);
  await page.evaluate(async () => {
    await window.__mosaic.mockInvoke("create_file", {
      path: "Old query.md",
      content: "```query\ntask:open\n```\n\nEnd.\n",
    });
    await window.__mosaic.useWorkspace.getState().open("Old query.md", { newTab: true });
  });
  const query = page.locator(".editor-query");
  await expect(query.getByRole("alert")).toContainText("checkboxes in notes are not tasks");
  await expect(query.getByRole("checkbox")).toHaveCount(0);
});
test("embedded queries follow app themes and keep narrow results local", async ({ page }, info) => {
  await queryNote(page);
  await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const open = () => page.evaluate(() => window.__mosaic.useWorkspace.getState().open("Query UI.md", { newTab: true }));
  for (const theme of ["Light", "Dark", "System"]) {
    await page.getByRole("radio", { name: theme, exact: true }).check();
    await open();
    const query = page.locator(".editor-query");
    await expect(query).toHaveCSS("font-size", "14px");
    await expect(query).toHaveCSS("background-color", theme === "Light" ? "rgb(255, 255, 255)" : "rgb(30, 31, 36)");
    if (theme !== "System") await page.screenshot({ path: info.outputPath(`query-${theme.toLowerCase()}.png`) });
    await page.getByRole("tab", { name: "Settings Close tab", exact: true }).click();
  }
  await page.getByLabel("Interface density", { exact: true }).selectOption("compact");
  await page.getByRole("slider", { name: "Interface scale", exact: true }).press("End");
  await open();
  await narrowTo(page, 320, 900);
  const query = page.locator(".editor-query");
  await expect.poll(() => query.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  await expect(page.locator(".cm-content")).toHaveCSS("font-size", "16px");
  await page.screenshot({ path: info.outputPath("query-narrow.png") });
});
