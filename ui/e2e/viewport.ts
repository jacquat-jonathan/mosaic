import { expect, type Page } from "@playwright/test";
import type { Destination } from "../src/state/ui";

/** At and under these widths the app closes the sidebar and the context panel by itself (App.tsx). */
const SIDEBAR_CLOSES_AT = 800;
const CONTEXT_CLOSES_AT = 1100;
/** The sidebar is named after the destination it shows (`${tab} sidebar`, App.tsx). */
const SIDEBARS: Record<Destination, string> = {
  notes: "notes sidebar",
  find: "find sidebar",
  ai: "ai sidebar",
  board: "board sidebar",
};

/**
 * Makes the window of an open vault `width` wide and waits until the app has followed it.
 *
 * The app closes the context panel at 1100 px and the sidebar at 800 px when the browser reports the
 * new width, and a browser reports it with its next rendering update, not when `setViewportSize`
 * returns. WebKit on a busy machine can go several viewport steps without one, so a test that
 * narrows and widens again straight away may never have been narrow as far as the app knows: what
 * it measured was a layout nobody sees, and the panels it expects closed afterwards are still open.
 * Waiting here holds every test to the layout the width must produce, and fails one if the app does
 * not follow a width that is held.
 */
export async function narrowTo(page: Page, width: number, height: number) {
  await page.setViewportSize({ width, height });
  if (width <= CONTEXT_CLOSES_AT)
    await expect(page.getByRole("complementary", { name: "Workspace context", exact: true })).toBeHidden();
  // One locator per panel, by its exact name: a pattern that matched two open panels at once would
  // fail at once in strict mode instead of waiting for them to close.
  if (width <= SIDEBAR_CLOSES_AT)
    for (const name of Object.values(SIDEBARS))
      await expect(page.getByRole("complementary", { name, exact: true })).toBeHidden();
}
