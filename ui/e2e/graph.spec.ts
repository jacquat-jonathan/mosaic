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

test("a large graph is laid out in a worker, then drawn", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 860 });
  await page.goto("/");
  await openMockVault(page);
  await page.evaluate(async () => {
    const { mockInvoke } = window.__mosaic;
    for (let i = 0; i < 500; i++) {
      const content = `[[N${(i + 1) % 500}]] and [[N${(i * 7) % 500}]]`;
      await mockInvoke("create_file", { path: `Big/N${i}.md`, content, root: null });
    }
  });

  const worker = page.waitForEvent("worker");
  await page.keyboard.press("Meta+P");
  await page.keyboard.type("Open graph view");
  await page.keyboard.press("Enter");
  expect((await worker).url()).toContain("layout.worker");

  const graph = page.getByRole("group", { name: "Link graph of the vault" });
  await expect(graph.getByRole("button", { name: /^N0,/ })).toBeVisible();
  await expect(graph.getByRole("button", { name: /^N499,/ })).toBeVisible();
  await expect(page.getByText(/^Laying out/)).toHaveCount(0);
  // The view was fitted once the positions came: the notes are spread over the canvas, not piled up.
  const box = async (name: RegExp) => (await graph.getByRole("button", { name }).boundingBox())!;
  const [a, b] = [await box(/^N0,/), await box(/^N250,/)];
  expect(Math.abs(a.x - b.x) + Math.abs(a.y - b.y)).toBeGreaterThan(20);
  const canvas = (await graph.boundingBox())!;
  for (const node of [a, b]) {
    expect(node.x).toBeGreaterThanOrEqual(canvas.x - 1);
    expect(node.x).toBeLessThanOrEqual(canvas.x + canvas.width);
    expect(node.y).toBeGreaterThanOrEqual(canvas.y - 1);
    expect(node.y).toBeLessThanOrEqual(canvas.y + canvas.height);
  }
});
