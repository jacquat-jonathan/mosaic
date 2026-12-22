import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";
import { openMockVault } from "./mock-vault";
import { narrowTo } from "./viewport";

const QUERY = "folder:Projects show:folder sort:title";

async function openView(page: Page, kind: string, id?: string) {
  await page.evaluate(
    async ({ kind, id }) => {
      const { useWorkspace } = window.__mosaic;
      await useWorkspace.getState().open(`mosaic:${kind}${id ? `/${encodeURIComponent(id)}` : ""}`, { newTab: true });
    },
    { kind, id },
  );
}

test("a query tab lists notes, with nothing to tick, and opens them", async ({ vault: page }) => {
  await openView(page, "query", QUERY);
  const view = page.getByRole("main", { name: "Query", exact: true });
  await expect(view.locator(".query-expression")).toHaveText(QUERY);
  await expect(view.getByRole("listitem").first()).toBeVisible();
  await expect(view.getByRole("checkbox")).toHaveCount(0);
  await view.getByRole("button", { name: "Tasks", exact: true }).click();
  await expect(page.locator(".cm-content")).toContainText("Ship the calendar");
});

test("a query tab follows themes and fits narrow scaled panes", async ({ page }, testInfo) => {
  await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto("/");
  await openMockVault(page);
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await openView(page, "query", QUERY);
  const view = page.getByRole("main", { name: "Query", exact: true });
  for (const theme of ["Light", "Dark", "System"] as const) {
    await page.getByRole("tab", { name: "Settings Close tab", exact: true }).click();
    await page
      .getByRole("radiogroup", { name: "Theme", exact: true })
      .getByRole("radio", { name: theme, exact: true })
      .check();
    await page.getByRole("tab", { name: "Query Close tab", exact: true }).click();
    await expect(view).toHaveCSS("font-size", "14px");
    await expect(view.getByRole("heading")).toHaveCSS("font-size", "17px");
    await expect(view).toHaveCSS("background-color", theme === "Light" ? "rgb(255, 255, 255)" : "rgb(30, 31, 36)");
    if (theme !== "System") await page.screenshot({ path: testInfo.outputPath(`query-${theme.toLowerCase()}.png`) });
  }
  await page.getByRole("tab", { name: "Settings Close tab", exact: true }).click();
  await page.getByLabel("Interface density", { exact: true }).selectOption("compact");
  await page.getByRole("slider", { name: "Interface scale", exact: true }).press("End");
  await page.getByRole("tab", { name: "Query Close tab", exact: true }).click();
  await narrowTo(page, 320, 900);
  await expect.poll(() => view.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  await page.screenshot({ path: testInfo.outputPath("query-narrow.png") });
});
