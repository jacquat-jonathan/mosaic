import { expect, test, type Page } from "@playwright/test";
import { openMockVault } from "./mock-vault";

async function editorNote(page: Page) {
  await page.goto("/");
  await openMockVault(page);
  await page.evaluate(async () => {
    const m = window.__mosaic;
    await m.mockInvoke("write_file", {
      path: "Editor UI.md",
      content: "# Editor UI\n\n| Name | Qty |\n| --- | --- |\n| Apple | 3 |\n\nAfter table.\n",
      expectedHash: null,
    });
    await m.useWorkspace.getState().open("Editor UI.md", { newTab: true });
  });
  // The table toolbar floats under a table while one of its cells is being edited.
  await page.locator(".cm-table-wrap td").first().click();
  await expect(page.getByRole("group", { name: "Table editing", exact: true })).toBeVisible();
}
test("note table and search controls keep note fonts and keyboard behavior", async ({ page }) => {
  await editorNote(page);
  const toolbar = page.getByRole("group", { name: "Table editing", exact: true });
  await expect(toolbar).toHaveCSS("font-size", "14px");
  await expect(page.locator(".cm-table-wrap td").first()).toHaveCSS("font-size", "14.5px");
  await toolbar.getByRole("button", { name: "Markdown", exact: true }).click();
  await page.getByRole("button", { name: "Back to table", exact: true }).click();
  await page.locator(".cm-table-wrap td").first().click();
  await expect(toolbar).toBeVisible();
  await page.locator(".cm-content .cm-line").last().click();
  await expect(toolbar).toBeHidden();
  await page.keyboard.press("ControlOrMeta+f");
  const search = page.locator(".cm-search");
  await expect(search).toHaveCSS("font-size", "14px");
  await search.getByRole("textbox", { name: "Find", exact: true }).fill("After");
  await page.keyboard.press("Escape");
  await expect(page.locator(".cm-content")).toBeFocused();
});
test("note editor controls follow themes and fit compact scaled panes", async ({ page }, info) => {
  await editorNote(page);
  await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const open = () =>
    page.evaluate(async () => {
      const path = "/src/state/workspace.ts";
      const { useWorkspace } = await import(path);
      await useWorkspace.getState().open("Editor UI.md", { newTab: true });
    });
  for (const theme of ["Light", "Dark", "System"]) {
    await page.getByRole("radio", { name: theme, exact: true }).check();
    await open();
    // The table toolbar shows while a cell is being edited.
    await page.locator(".cm-table-wrap td").first().click();
    const toolbar = page.getByRole("group", { name: "Table editing", exact: true });
    await expect(toolbar).toHaveCSS("color", theme === "Light" ? "rgb(29, 31, 38)" : "rgb(228, 229, 234)");
    if (theme !== "System") await page.screenshot({ path: info.outputPath(`editor-${theme.toLowerCase()}.png`) });
    await page.getByRole("tab", { name: "Settings Close tab", exact: true }).click();
  }
  await page.getByLabel("Interface density", { exact: true }).selectOption("compact");
  await page.getByRole("slider", { name: "Interface scale", exact: true }).press("End");
  await open();
  await page.setViewportSize({ width: 320, height: 900 });
  await page.locator(".cm-table-wrap td").first().click();
  const toolbar = page.getByRole("group", { name: "Table editing", exact: true });
  await expect.poll(() => toolbar.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  await page.locator(".cm-content").focus();
  await page.keyboard.press("ControlOrMeta+f");
  const search = page.locator(".cm-search");
  await expect.poll(() => search.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  await page.screenshot({ path: info.outputPath("editor-narrow.png") });
});
test("note completion remains keyboard operated and fits scaled narrow windows", async ({ page }, info) => {
  await editorNote(page);
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByRole("slider", { name: "Interface scale", exact: true }).press("End");
  await page.evaluate(async () => {
    const path = "/src/state/workspace.ts";
    const { useWorkspace } = await import(path);
    await useWorkspace.getState().open("Editor UI.md", { newTab: true });
  });
  await page.setViewportSize({ width: 320, height: 900 });
  await page.locator(".cm-content .cm-line").last().click();
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  await page.keyboard.type("/table");
  const list = page.getByRole("listbox");
  await expect(list).toBeVisible();
  await expect(list).toHaveCSS("font-size", "14px");
  // CodeMirror guards keyboard acceptance for 75 ms after opening a completion.
  // Advance that guard explicitly instead of relying on screenshot/runner speed.
  await page.clock.install();
  await page.clock.runFor(100);
  await expect.poll(() => list.evaluate((el) => el.getBoundingClientRect().right)).toBeLessThanOrEqual(320);
  await page.screenshot({ path: info.outputPath("editor-completion-narrow.png") });
  await page.keyboard.press("Enter");
  await expect(page.locator(".cm-table-wrap")).toHaveCount(2);
});
test("long file tabs keep their close action visible in scaled narrow panes", async ({ page }) => {
  await editorNote(page);
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByRole("slider", { name: "Interface scale", exact: true }).press("End");
  await page.evaluate(async () => {
    const m = window.__mosaic;
    const path = "A very long file name that must keep its close button visible.md";
    await m.mockInvoke("write_file", { path, content: "# Long file", expectedHash: null });
    await m.useWorkspace.getState().open(path, { newTab: true });
  });
  await page.setViewportSize({ width: 320, height: 900 });
  const close = page.locator(".tab.active .tab-close");
  await expect(close).toBeInViewport();
  await close.click();
  await expect(page.getByRole("tab", { name: /A very long file name/ })).toHaveCount(0);
});
