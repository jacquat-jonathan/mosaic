import { expect, test, type Page } from "@playwright/test";

const rgb = (hex: string) => `rgb(${[1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16)).join(", ")})`;
async function openAppearance(page: Page) {
  await page.goto("/");
  await page.getByRole("button", { name: "Open folder…", exact: true }).click();
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  return page.getByRole("group", { name: "Appearance preferences", exact: true });
}

test("a custom theme can be created, edited, given a suggested dark mode, kept and deleted", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "light" });
  const appearance = await openAppearance(page);
  const palettes = appearance.getByRole("radiogroup", { name: "Color theme", exact: true });
  await palettes.getByRole("radio", { name: "Ocean", exact: true }).check();
  await appearance.getByRole("button", { name: "New custom theme", exact: true }).click();
  await expect(palettes.getByRole("radio", { name: "My Ocean", exact: true })).toBeChecked();

  const editor = appearance.getByRole("region", { name: "Edit “My Ocean”", exact: true });
  await editor.getByLabel("Theme name", { exact: true }).fill("Harbor");
  await expect(palettes.getByRole("radio", { name: "Harbor", exact: true })).toBeChecked();
  const harbor = appearance.getByRole("region", { name: "Edit “Harbor”", exact: true });

  await harbor.getByLabel("Light Page hex value", { exact: true }).fill("#fdf8ee");
  await expect(appearance).toHaveCSS("background-color", rgb("#fdf8ee"));
  await harbor.getByLabel("Light Secondary text hex value", { exact: true }).fill("#dddddd");
  await expect(harbor.getByRole("status").filter({ hasText: "hard to read" })).toBeVisible();
  await harbor.getByLabel("Light Secondary text hex value", { exact: true }).fill("#555555");
  await expect(harbor.getByRole("status").filter({ hasText: "readable in both modes" })).toBeVisible();

  await harbor.getByRole("button", { name: "Suggest dark from light", exact: true }).click();
  const darkPage = await harbor.getByLabel("Dark Page hex value", { exact: true }).inputValue();
  await page.emulateMedia({ colorScheme: "dark" });
  await expect(appearance).toHaveCSS("background-color", rgb(darkPage));

  await openAppearance(page);
  await expect(palettes.getByRole("radio", { name: "Harbor", exact: true })).toBeChecked();
  await expect(harbor.getByLabel("Light Page hex value", { exact: true })).toHaveValue("#fdf8ee");

  await harbor.getByRole("button", { name: "Delete…", exact: true }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Delete theme", exact: true }).click();
  await expect(palettes.getByRole("radio", { name: "Harbor", exact: true })).toHaveCount(0);
  await expect(palettes.getByRole("radio", { name: "Classic", exact: true })).toBeChecked();
});
