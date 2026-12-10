import { expect, test } from "@playwright/test";
import { openMockVault } from "./mock-vault";

type Copied = Record<string, string>;

test.beforeEach(async ({ page }) => {
  // Records what the page writes to the clipboard: reading it back needs permissions not every
  // browser grants a test.
  await page.addInitScript(() => {
    const copied: Copied[] = [];
    (window as unknown as { __copied: Copied[] }).__copied = copied;
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        async write(items: ClipboardItem[]) {
          for (const item of items) {
            const out: Copied = {};
            for (const type of item.types) out[type] = await (await item.getType(type)).text();
            copied.push(out);
          }
        },
        async writeText(text: string) {
          copied.push({ "text/plain": text });
        },
      },
    });
  });
  await page.goto("/");
  await openMockVault(page);
});

test("Copy for Confluence from the note's ⋯ menu copies HTML and says where to paste it", async ({ page }) => {
  await page.getByRole("treeitem", { name: /^Welcome/ }).click();
  await expect(page.getByRole("tab", { name: /^Welcome/ })).toHaveAttribute("aria-selected", "true");
  await page.getByRole("button", { name: "More workspace actions" }).first().click();
  await page.getByRole("menuitem", { name: "Copy current note for Confluence", exact: true }).click();

  await expect(page.getByRole("status").filter({ hasText: "Copied for Confluence" })).toHaveText(
    "Copied for Confluence — paste into a Confluence page, then upload Diagram.canvas to it.",
  );
  const copied = await page.evaluate(() => (window as unknown as { __copied: Copied[] }).__copied);
  expect(copied).toHaveLength(1);
  expect(copied[0]["text/html"]).toContain("<h1>Welcome to Mosaic</h1>");
  expect(copied[0]["text/html"]).toContain("<li>☐ open task</li>");
  expect(copied[0]["text/html"]).toContain('<pre><code class="language-ts">const answer: number = 42;</code></pre>');
  expect(copied[0]["text/plain"]).toMatch(/^# Welcome to Mosaic\n/);
});

test("the file tree's Export submenu writes the Confluence storage format beside the note", async ({ page }) => {
  await page.getByRole("treeitem", { name: /^Welcome/ }).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Export", exact: true }).hover();
  await expect(page.getByRole("menuitem", { name: "Copy for Confluence", exact: true })).toBeVisible();
  await page.getByRole("menuitem", { name: "As Confluence storage format", exact: true }).click();

  await expect(page.getByRole("status").filter({ hasText: "Confluence storage format" })).toHaveText(
    "Exported Welcome.confluence.xml in Confluence storage format. Upload Diagram.canvas to the page as an attachment.",
  );
  await expect(page.getByRole("tab", { name: /^Welcome\.confluence\.xml/ })).toHaveAttribute("aria-selected", "true");
  const xml = await page.evaluate(async () => {
    const { mockInvoke } = (
      window as unknown as { __mosaic: { mockInvoke(command: string, args: object): Promise<{ content: string }> } }
    ).__mosaic;
    return (await mockInvoke("read_file", { path: "Welcome.confluence.xml" })).content;
  });
  expect(xml).toContain('<ac:structured-macro ac:name="details">');
  expect(xml).toContain("<ac:task-status>incomplete</ac:task-status><ac:task-body>open task</ac:task-body>");
  expect(xml).toContain('<ac:parameter ac:name="title">Mermaid diagram (source)</ac:parameter>');
  expect(xml).toContain('<ri:page ri:content-title="Ideas"/>');
});
