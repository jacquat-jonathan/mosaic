import { test as base, expect, type Page } from "@playwright/test";
import { openMockVault } from "./mock-vault";

/** Opens the mock vault through the welcome screen's "Open folder…" button, as a person would. */
export async function openVaultByButton(page: Page) {
  await page.goto("/");
  await page.getByRole("button", { name: "Open folder…" }).click();
  await expect(page.getByRole("treeitem", { name: /^Welcome/ })).toBeVisible();
  // The dev-only handle for driving the mock (see main.tsx) is installed after the first render.
  await page.waitForFunction(() => "__mosaic" in window);
}

type Fixtures = {
  /** How `vault` opens the mock vault: through the store (default) or the welcome screen button. */
  openVaultBy: "store" | "button";
  /** The page with the mock vault open. A test that must set up the page before it loads (viewport,
   * colour scheme, clock, init scripts) takes `page` and calls openMockVault itself instead. */
  vault: Page;
};

export const test = base.extend<Fixtures>({
  openVaultBy: ["store", { option: true }],
  vault: async ({ page, openVaultBy }, use) => {
    if (openVaultBy === "button") await openVaultByButton(page);
    else {
      await page.goto("/");
      await openMockVault(page);
    }
    await use(page);
  },
});

export { expect };
