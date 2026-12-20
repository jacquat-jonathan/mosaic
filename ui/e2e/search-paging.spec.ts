import { expect, test } from "./fixtures";

test("a search with more than 100 hits loads the rest as the list is scrolled, and hit 150 opens from the keyboard", async ({
  vault: page,
}) => {
  await page.evaluate(async () => {
    const { mockInvoke } = window.__mosaic;
    for (let n = 0; n < 160; n++)
      await mockInvoke("write_file", {
        path: `Paging/N${String(n).padStart(3, "0")}.md`,
        content: `# Note ${n}\n\nA quokkapage sighting, number ${n}.\n`,
        expectedHash: null,
        root: null,
      });
  });
  await page.getByRole("tab", { name: "Find", exact: true }).click();
  const panel = page.getByRole("group", { name: "Note search", exact: true });
  const input = panel.getByRole("textbox", { name: "Search notes", exact: true });
  await input.fill("quokkapage");
  const results = panel.getByRole("list", { name: "Search results", exact: true });
  const rows = results.getByRole("listitem");
  await expect(panel.locator(".search-summary")).toHaveText(/^100\+ results · /);
  await expect(rows).toHaveCount(100);
  await expect(panel.getByText("Showing the first 100 results.")).toBeVisible();

  // Scrolling to the end of the list brings the next page; the end is said.
  await results.hover();
  await expect(async () => {
    await page.mouse.wheel(0, 20_000);
    await expect(rows).toHaveCount(160, { timeout: 500 });
  }).toPass();
  await expect(panel.getByText("All 160 results shown.")).toBeVisible();
  await expect(panel.locator(".search-summary")).toHaveText(/^100\+ results · /);

  // From the field, ↓ enters the list, End goes to the last hit, ↑ back to the 150th; Enter opens it.
  await input.focus();
  await page.keyboard.press("ArrowDown");
  await expect(panel.getByRole("button", { name: /^N000/ })).toBeFocused();
  await page.keyboard.press("End");
  await expect(panel.getByRole("button", { name: /^N159/ })).toBeFocused();
  for (let n = 0; n < 10; n++) await page.keyboard.press("ArrowUp");
  const hit = panel.getByRole("button", { name: /^N149/ });
  await expect(hit).toBeFocused();
  await expect(rows.nth(149)).toHaveAttribute("aria-posinset", "150");
  await expect(rows.nth(149)).toHaveAttribute("aria-setsize", "160");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("tab", { name: /^N149/, selected: true })).toBeVisible();
});
