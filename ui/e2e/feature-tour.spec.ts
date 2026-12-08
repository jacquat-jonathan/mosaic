import { expect, test } from "@playwright/test";
import { openMockVault } from "./mock-vault";

test("a new install walks through the feature tour once, then can reopen it", async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem("mosaic:launch-prompts", "on");
  });
  await page.goto("/");
  const tour = page.getByRole("dialog", { name: "Welcome to Mosaic", exact: true });
  await expect(tour).toBeVisible();
  await expect(tour.getByText("1 of 6", { exact: true })).toBeVisible();
  const next = page.getByRole("button", { name: "Next", exact: true });
  await expect(next).toBeFocused();
  for (const title of ["Write and link", "Find anything", "Think visually", "Plan your work"]) {
    await next.click();
    await expect(page.getByRole("dialog", { name: title, exact: true })).toBeVisible();
  }
  await page.getByRole("button", { name: "Back", exact: true }).click();
  await expect(page.getByRole("dialog", { name: "Think visually", exact: true })).toBeVisible();
  await next.click();
  await next.click();
  const last = page.getByRole("dialog", { name: "Work with AI", exact: true });
  await expect(last.getByRole("button", { name: "Skip tour", exact: true })).toHaveCount(0);
  await last.getByRole("button", { name: "Get started", exact: true }).click();
  await expect(last).toHaveCount(0);
  // The update prompt waits behind the tour on a first launch.
  const update = page.getByRole("dialog", { name: "Mosaic 0.2.0 is available", exact: true });
  await expect(update).toBeVisible();
  await update.getByRole("button", { name: "Skip this version", exact: true }).click();

  await page.reload();
  await openMockVault(page);
  await expect(page.getByRole("dialog", { name: "Welcome to Mosaic", exact: true })).toHaveCount(0);
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page
    .getByRole("navigation", { name: "Settings sections", exact: true })
    .getByRole("button", { name: "About & updates", exact: true })
    .click();
  await page.getByRole("button", { name: "Show tour", exact: true }).click();
  await expect(page.getByRole("dialog", { name: "Welcome to Mosaic", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Skip tour", exact: true }).click();
  await expect(page.getByRole("dialog", { name: "Welcome to Mosaic", exact: true })).toHaveCount(0);
});

test("automated runs don't open the tour unless a test opts in", async ({ page }) => {
  await page.goto("/");
  await openMockVault(page);
  await expect(page.getByRole("dialog", { name: "Welcome to Mosaic", exact: true })).toHaveCount(0);
});
