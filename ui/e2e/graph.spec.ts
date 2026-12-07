import { expect, test } from "@playwright/test";
import { openMockVault } from "./mock-vault";

test("the graph view shows the vault's links and the notes around a note", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 860 });
  await page.goto("/");
  await openMockVault(page);

  // From the command palette: the whole vault.
  await page.keyboard.press("Meta+P");
  await page.keyboard.type("Open graph view");
  await page.keyboard.press("Enter");
  const graph = page.getByRole("group", { name: "Link graph of the vault" });
  await expect(graph).toBeVisible();
  const welcome = graph.getByRole("button", { name: /^Welcome,/ });
  await expect(welcome).toBeVisible();
  await expect(graph.getByRole("button", { name: /^Ideas,/ })).toBeVisible();
  if (process.env.GRAPH_SHOTS) await page.screenshot({ path: `${process.env.GRAPH_SHOTS}/vault.png` });

  // Missing notes appear on request.
  await expect(graph.getByRole("img", { name: /not created yet/ })).toHaveCount(0);
  await page.getByRole("switch", { name: "Show notes that don't exist yet" }).click();
  await expect(graph.getByRole("img", { name: /not created yet/ }).first()).toBeVisible();

  // Clicking a note opens it.
  await welcome.click();
  await expect(page.getByRole("tab", { name: /Welcome/, selected: true })).toBeVisible();

  // The note's details open its local graph.
  await page.getByRole("button", { name: "Open local graph" }).click();
  await expect(page.getByRole("tab", { name: /Graph · Welcome/, selected: true })).toBeVisible();
  const local = page.getByRole("group", { name: "Notes linked to Welcome" });
  await expect(local.getByRole("button", { name: /^Welcome,/ })).toBeVisible();
  await expect(local.getByRole("button", { name: /^Ideas,/ })).toBeVisible();
  if (process.env.GRAPH_SHOTS) await page.screenshot({ path: `${process.env.GRAPH_SHOTS}/local.png` });
});
