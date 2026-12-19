import { expect, test } from "@playwright/test";

test("custom CSS applies as it is typed, loads nothing remote, and turns off from the switch and the menu", async ({
  page,
}) => {
  const remote: string[] = [];
  page.on("request", (request) => {
    if (request.url().includes("example.invalid")) remote.push(request.url());
  });
  await page.goto("/");
  await page.getByRole("button", { name: "Open folder…", exact: true }).click();
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const appearance = page.getByRole("group", { name: "Appearance preferences", exact: true });
  const heading = appearance.getByRole("group", { name: "Appearance preview" }).getByRole("heading", { level: 1 });
  await expect(heading).toHaveCSS("letter-spacing", "normal");

  const stylesheet = appearance.getByRole("textbox", { name: "Stylesheet", exact: true });
  await stylesheet.fill(
    [
      "@import url(https://example.invalid/remote.css);",
      '.appearance-preview h1 { letter-spacing: 7px; background: url("https://example.invalid/x.png"); }',
      "@font-face { font-family: Remote; src: url(https://example.invalid/f.woff2); }",
    ].join("\n"),
  );
  await expect(heading).toHaveCSS("letter-spacing", "7px");
  await expect(heading).toHaveCSS("background-image", "none");
  await expect(appearance.getByRole("status").filter({ hasText: "would load a file were removed" })).toBeVisible();

  const toggle = appearance.getByRole("switch", { name: "Use custom CSS", exact: true });
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-checked", "false");
  await expect(heading).toHaveCSS("letter-spacing", "normal");
  await expect(stylesheet).toHaveValue(/letter-spacing: 7px/);

  // Kept across a reload, and View › Turn Off Custom CSS turns it off again.
  await toggle.click();
  await expect(heading).toHaveCSS("letter-spacing", "7px");
  await page.reload();
  await page.getByRole("button", { name: "Open folder…", exact: true }).click();
  await page.waitForFunction(() => document.adoptedStyleSheets.length > 0);
  await page.evaluate(() =>
    window.dispatchEvent(new CustomEvent("mock-menu-command", { detail: "turn-off-custom-css" })),
  );
  await page.waitForFunction(() => document.adoptedStyleSheets.length === 0);
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await expect(appearance.getByRole("switch", { name: "Use custom CSS", exact: true })).toHaveAttribute(
    "aria-checked",
    "false",
  );
  expect(remote).toEqual([]);
});
