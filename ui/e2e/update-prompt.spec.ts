import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";
import { openMockVault } from "./mock-vault";

async function launch(page: Page, settings: Record<string, unknown> = {}) {
  await page.addInitScript((stored) => {
    localStorage.setItem("mosaic:launch-prompts", "on");
    if (!localStorage.getItem("mosaic:settings")) localStorage.setItem("mosaic:settings", JSON.stringify(stored));
  }, settings);
  await page.goto("/");
}
const prompt = (page: Page) => page.getByRole("dialog", { name: "Mosaic 0.2.0 is available", exact: true });

test("a release found at launch opens the prompt, and Later leaves a badge by the version", async ({ page }) => {
  await launch(page);
  const dialog = prompt(page);
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("region", { name: "What's new", exact: true })).toContainText("Movable window");
  await expect(dialog.getByRole("button", { name: "Install now", exact: true })).toBeFocused();
  await dialog.getByRole("button", { name: "Later", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await openMockVault(page);
  const header = page.getByRole("banner", { name: "Window title", exact: true });
  await header.getByRole("button", { name: "Update available", exact: true }).click();
  await expect(page.getByRole("group", { name: "About and update preferences", exact: true })).toContainText(
    "Update available",
  );
});

test("Install now downloads in the prompt and offers a restart", async ({ page }) => {
  await launch(page);
  const dialog = prompt(page);
  await dialog.getByRole("button", { name: "Install now", exact: true }).click();
  const ready = page.getByRole("dialog", { name: "Mosaic 0.2.0 is ready to install", exact: true });
  await expect(ready.getByRole("button", { name: "Restart to install", exact: true })).toBeVisible({ timeout: 15_000 });
  await ready.getByRole("button", { name: "Later", exact: true }).click();
  await openMockVault(page);
  await expect(
    page
      .getByRole("banner", { name: "Window title", exact: true })
      .getByRole("button", { name: "Restart to update", exact: true }),
  ).toBeVisible();
});

test("a skipped version doesn't prompt again", async ({ page }) => {
  await launch(page);
  await prompt(page).getByRole("button", { name: "Skip this version", exact: true }).click();
  await expect(prompt(page)).toHaveCount(0);
  await page.reload();
  await openMockVault(page);
  // The badge appears once the launch check has found the release, so the prompt has had its chance.
  await expect(
    page.getByRole("banner", { name: "Window title", exact: true }).getByRole("button", { name: "Update available" }),
  ).toBeVisible();
  await expect(prompt(page)).toHaveCount(0);
});

test("turning off automatic checks keeps the prompt closed", async ({ page }) => {
  await launch(page, { autoCheckUpdates: false });
  await expect(page.getByRole("button", { name: "Open folder…", exact: true })).toBeEnabled();
  // A fixed wait: with automatic checks off nothing is scheduled, so nothing marks that the prompt
  // has had its chance (the test above waits for the badge instead).
  await page.waitForTimeout(1500);
  await expect(prompt(page)).toHaveCount(0);
});

test("automated runs keep launch prompts closed unless a test opts in", async ({ vault: page }) => {
  // The badge appears once the launch check has found the release, so the prompt has had its chance.
  await expect(
    page.getByRole("banner", { name: "Window title", exact: true }).getByRole("button", { name: "Update available" }),
  ).toBeVisible();
  await expect(prompt(page)).toHaveCount(0);
});
