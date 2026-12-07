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

test("the theme builder guides a theme from one color to saved, and imports shared theme code", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "light" });
  const appearance = await openAppearance(page);
  await appearance.getByRole("button", { name: "Open theme builder", exact: true }).click();
  const builder = page.getByRole("region", { name: "Theme builder", exact: true });
  await expect(builder.getByRole("heading", { name: "How do you want to start?" })).toBeFocused();
  await builder.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(page.getByRole("button", { name: "Open theme builder", exact: true })).toBeFocused();
  await page.getByRole("button", { name: "Open theme builder", exact: true }).click();
  await expect(builder.getByRole("list", { name: "Steps" }).locator('[aria-current="step"]')).toContainText("Start");
  await builder.getByLabel("Theme name", { exact: true }).fill("Lagoon");
  await builder.getByLabel("Starting color hex value", { exact: true }).fill("#0f8b8d");
  await builder.getByRole("button", { name: "Next: Light mode", exact: true }).click();
  await expect(builder.getByRole("figure", { name: "Light mode preview" })).toBeVisible();
  await builder.getByRole("button", { name: "Next: Dark mode", exact: true }).click();
  const darkPage = await builder.getByLabel("Dark Page hex value", { exact: true }).inputValue();
  await builder.getByRole("button", { name: "Next: Review", exact: true }).click();
  await expect(builder.getByRole("heading", { name: "Review “Lagoon”" })).toBeFocused();
  await expect(builder.getByRole("status").filter({ hasText: "readable in both modes" })).toBeVisible();
  await builder.getByRole("button", { name: "Save and use theme", exact: true }).click();
  await expect(page.getByRole("button", { name: "Open theme builder", exact: true })).toBeFocused();

  const palettes = page.getByRole("radiogroup", { name: "Color theme", exact: true });
  await expect(palettes.getByRole("radio", { name: "Lagoon", exact: true })).toBeChecked();
  await page.emulateMedia({ colorScheme: "dark" });
  await expect(page.getByRole("group", { name: "Appearance preferences", exact: true })).toHaveCSS(
    "background-color",
    rgb(darkPage),
  );

  await page.getByRole("button", { name: "Open theme builder", exact: true }).click();
  await builder.getByRole("radio", { name: /Import a theme/ }).check();
  await builder.getByLabel("Theme code", { exact: true }).fill("not a theme");
  await builder.getByRole("button", { name: "Next: Light mode", exact: true }).click();
  await expect(builder.getByText("That isn't a Mosaic theme.")).toBeVisible();
  const shared = {
    mosaicTheme: 1,
    name: "Shared",
    light: {
      bg: "#ffffff",
      side: "#f4f4f4",
      text: "#111111",
      muted: "#555555",
      faint: "#888888",
      border: "#dddddd",
      accent: "#a01060",
    },
    dark: {
      bg: "#101010",
      side: "#0a0a0a",
      text: "#eeeeee",
      muted: "#aaaaaa",
      faint: "#777777",
      border: "#333333",
      accent: "#ff8fc0",
    },
  };
  await builder.getByLabel("Theme code", { exact: true }).fill(JSON.stringify(shared));
  await builder.getByRole("button", { name: "Next: Light mode", exact: true }).click();
  await expect(builder.getByLabel("Light Accent hex value", { exact: true })).toHaveValue("#a01060");
  // Edits made after an import survive going back to Start and on again.
  await builder.getByLabel("Light Page hex value", { exact: true }).fill("#fffdf5");
  await builder.getByRole("button", { name: "Back", exact: true }).click();
  await builder.getByRole("button", { name: "Next: Light mode", exact: true }).click();
  await expect(builder.getByLabel("Light Page hex value", { exact: true })).toHaveValue("#fffdf5");
  // Switching to another start and back to the same code imports it again.
  await builder.getByRole("button", { name: "Back", exact: true }).click();
  await builder.getByRole("radio", { name: /From one color/ }).check();
  await builder.getByRole("radio", { name: /Import a theme/ }).check();
  await builder.getByRole("button", { name: "Next: Light mode", exact: true }).click();
  await expect(builder.getByLabel("Light Page hex value", { exact: true })).toHaveValue("#ffffff");
  await builder.getByRole("button", { name: "Next: Dark mode", exact: true }).click();
  await expect(builder.getByLabel("Dark Accent hex value", { exact: true })).toHaveValue("#ff8fc0");
  await builder.getByRole("button", { name: "Next: Review", exact: true }).click();
  await builder.getByRole("button", { name: "Save and use theme", exact: true }).click();
  await expect(palettes.getByRole("radio", { name: "Shared", exact: true })).toBeChecked();
});

test("closing the builder after saving the last allowed theme focuses the chosen palette", async ({ page }) => {
  const theme = {
    name: "Filler",
    light: {
      bg: "#ffffff",
      side: "#f4f4f4",
      text: "#111111",
      muted: "#555555",
      faint: "#888888",
      border: "#dddddd",
      accent: "#2563eb",
    },
    dark: {
      bg: "#101010",
      side: "#0a0a0a",
      text: "#eeeeee",
      muted: "#aaaaaa",
      faint: "#777777",
      border: "#333333",
      accent: "#8eb3ff",
    },
  };
  await page.addInitScript((filler) => {
    if (sessionStorage.getItem("seeded")) return;
    sessionStorage.setItem("seeded", "1");
    const customThemes = Array.from({ length: 49 }, (_, i) => ({
      ...filler,
      id: `custom-filler-${i}`,
      name: `Filler ${i}`,
    }));
    localStorage.setItem("mosaic:settings", JSON.stringify({ customThemes }));
  }, theme);
  const appearance = await openAppearance(page);
  await appearance.getByRole("button", { name: "Open theme builder", exact: true }).click();
  const builder = page.getByRole("region", { name: "Theme builder", exact: true });
  await builder.getByLabel("Theme name", { exact: true }).fill("Last one");
  for (const next of ["Next: Light mode", "Next: Dark mode", "Next: Review"])
    await builder.getByRole("button", { name: next, exact: true }).click();
  await builder.getByRole("button", { name: "Save and use theme", exact: true }).click();
  await expect(page.getByRole("button", { name: "Open theme builder", exact: true })).toBeDisabled();
  await expect(page.getByRole("radio", { name: "Last one", exact: true })).toBeFocused();
});
