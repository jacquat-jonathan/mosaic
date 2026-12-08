import { expect, test } from "@playwright/test";

test("release notes for past versions open from About & updates and from the update prompt", async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem("mosaic:launch-prompts", "on");
    localStorage.setItem("mosaic:settings", JSON.stringify({}));
  });
  await page.goto("/");
  const prompt = page.getByRole("dialog", { name: "Mosaic 0.2.0 is available", exact: true });
  await prompt.getByRole("button", { name: "All release notes", exact: true }).click();
  const history = page.getByRole("dialog", { name: "Release notes", exact: true });
  const list = history.getByRole("region", { name: "Release notes by version", exact: true });
  await expect(list.getByRole("heading", { name: /^0\.2\.0/ }).first()).toContainText("Available");
  await expect(list.getByRole("heading", { name: /^0\.1\.0/ })).toBeVisible();
  await history.getByRole("searchbox", { name: "Search release notes", exact: true }).fill("show hidden files");
  await expect(list).toContainText("Show hidden files and folders");
  await expect(list.getByRole("heading", { name: /^0\.2\.0/ })).toHaveCount(0);
  await history.getByRole("button", { name: "Done", exact: true }).click();
  await expect(history).toHaveCount(0);
  await expect(prompt).toBeVisible();
  await prompt.getByRole("button", { name: "Later", exact: true }).click();

  await page.getByRole("button", { name: "Open folder…", exact: true }).click();
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page
    .getByRole("navigation", { name: "Settings sections", exact: true })
    .getByRole("button", { name: "About & updates", exact: true })
    .click();
  const about = page.getByRole("group", { name: "About and update preferences", exact: true });
  const card = about.getByRole("region", { name: "Download and install", exact: true });
  await expect(card).toContainText("Mosaic 0.2.0 is available");
  await expect(card.getByRole("button", { name: "Download update", exact: true })).toBeInViewport();
  await about.getByRole("button", { name: "View release notes", exact: true }).click();
  await expect(history.getByRole("combobox", { name: "Version", exact: true })).toBeVisible();
});
