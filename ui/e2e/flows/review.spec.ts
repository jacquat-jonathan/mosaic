import { expect, test } from "./fixtures";
import { readMockFile } from "./helpers";

test("accept an agent's proposal from review", async ({ vault: page }) => {
  await page.evaluate(() =>
    (globalThis as unknown as { mosaicMock: { propose: (p: string, c: string) => number } }).mosaicMock.propose(
      "Welcome.md",
      "# Welcome\n\nRewritten by an agent.\n",
    ),
  );
  await page.getByRole("tab", { name: "AI" }).click();
  await page.getByRole("radio", { name: "Automations", exact: true }).click();
  await page.getByRole("button", { name: /Activity & review · 1/ }).click();
  await page.getByRole("region", { name: "Waiting for your review" }).getByRole("button", { name: "Review" }).click();
  await page.getByRole("button", { name: "Accept", exact: true }).click();
  await page.getByRole("tab", { name: "Files", exact: true }).click();
  await page.getByRole("treeitem", { name: /^Welcome/ }).click();
  await expect(page.locator(".cm-content")).toContainText("Rewritten by an agent.");
});

test("reject an agent's proposal with feedback", async ({ vault: page }) => {
  await page.evaluate(() =>
    (globalThis as unknown as { mosaicMock: { propose: (p: string, c: string) => number } }).mosaicMock.propose(
      "Welcome.md",
      "# Welcome\n\nA proposal that should be rejected.\n",
    ),
  );
  await page.getByRole("tab", { name: "AI" }).click();
  await page.getByRole("radio", { name: "Automations", exact: true }).click();
  await page.getByRole("button", { name: /Activity & review · 1/ }).click();
  await page.getByRole("region", { name: "Waiting for your review" }).getByRole("button", { name: "Review" }).click();
  await page.getByRole("button", { name: "Reject…" }).click();
  await page.getByPlaceholder("e.g. keep the old wording").fill("Keep the original welcome copy.");
  await page.getByRole("button", { name: "Reject", exact: true }).click();
  await expect(page.getByRole("region", { name: "Waiting for your review" })).toBeHidden();
  expect(await readMockFile(page, "Welcome.md")).not.toContain("should be rejected");
});
