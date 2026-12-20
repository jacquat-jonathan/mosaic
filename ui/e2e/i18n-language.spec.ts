import { expect, test } from "./fixtures";

// Changing the interface language saves what the window holds, then reloads it into the new
// language. The dev server's mock vault lives in the page, so the test reads the note as the mock
// held it while the page unloaded.
test("typing, then switching to the pseudo-locale, saves the note and reloads the window in it", async ({
  vault: page,
}) => {
  await page.evaluate(() => window.__mosaic.useWorkspace.getState().open("Welcome.md"));
  const editor = page.locator(".cm-content");
  await editor.click();
  await page.keyboard.press("ControlOrMeta+End");
  await page.keyboard.type(" Typed before the switch.");
  await page.evaluate(() =>
    window.addEventListener("pagehide", () =>
      sessionStorage.setItem("welcome-at-unload", window.__mosaic.mockFileText("Welcome.md") ?? "none"),
    ),
  );
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page
    .getByRole("navigation", { name: "Settings sections", exact: true })
    .getByRole("button", { name: "Workspace", exact: true })
    .click();
  const language = page.getByRole("combobox", { name: "Language", exact: true });
  await expect(language).toHaveValue("en");
  const reloaded = page.waitForEvent("load");
  await language.selectOption("pseudo");
  await reloaded;
  expect(await page.evaluate(() => sessionStorage.getItem("welcome-at-unload"))).toContain("Typed before the switch.");
  await expect(page.locator("html")).toHaveAttribute("lang", "en-XA");
  // The window starts again in the pseudo-locale: accented, bracketed text.
  const open = page.getByRole("button", { name: /^⟦Őƥéń ƒőĺđéŕ…·+⟧$/ });
  await expect(open).toBeVisible();
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem("mosaic:settings") ?? "{}").interfaceLanguage)).toBe(
    "pseudo",
  );
});
