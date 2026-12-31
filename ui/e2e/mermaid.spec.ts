import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";

// Real Mermaid drawings: unit tests work on copied markup, which an upgrade of Mermaid can outdate.

const PATH = "Projects/Drawings.md";

async function openNote(page: Page, block: string) {
  await page.waitForFunction(() => "__mosaic" in window);
  await page.evaluate(
    async ({ path, content }) => {
      const m = window.__mosaic;
      await m.mockInvoke("write_file", { path, content, expectedHash: null });
      await m.useWorkspace.getState().open(path, { newTab: true });
    },
    { path: PATH, content: `# Drawings\n\n\`\`\`mermaid\n${block}\n\`\`\`\n` },
  );
}

test("a flowchart draws its labels and maths inside its boxes, and hovering a node lights its connections", async ({
  vault: page,
}) => {
  await openNote(page, 'flowchart LR\n  A[A well-known long label] -->|yes| B["$$x^2$$"]\n  C[Alone] --> D[Other]');
  const svg = page.locator("svg.mermaid-flowchart");
  await expect(svg).toBeVisible();
  const node = (name: string) => svg.locator(`g.node[data-ast="n:${name}"]`);
  await expect(node("A")).toContainText("well-known");
  // Maths is typeset, not shown as its source.
  await expect(node("B")).not.toContainText("$$");
  const overflow = await node("A").evaluate((g) => {
    const text = g.querySelector("text, foreignObject")!.getBoundingClientRect();
    const shape = g.querySelector("rect, path, polygon")!.getBoundingClientRect();
    return text.width - shape.width;
  });
  expect(overflow).toBeLessThanOrEqual(0);

  await node("A").hover();
  await expect(svg).toHaveClass(/flow-hover/);
  await expect(svg.locator('g.edge[data-ast="e:A>B"]')).toHaveClass(/flow-on/);
  await expect(svg.locator('g.edge[data-ast="e:C>D"]')).not.toHaveClass(/flow-on/);
  await expect(node("B")).toHaveClass(/flow-near/);
  await expect(node("C")).not.toHaveClass(/flow-near/);
});

for (const [kind, source, texts] of [
  ["flowchart", "flowchart LR\n  A{Start} -.->|yes| B([Finish])", ["Finish", "Start"]],
  ["state diagram", "stateDiagram-v2\n  Idle --> Working : go", ["Idle", "Working"]],
] as const) {
  test(`a ${kind} opens as a canvas with its boxes and connection`, async ({ vault: page }) => {
    await openNote(page, source);
    await page.getByRole("button", { name: "Open as diagram", exact: true }).click();
    const canvas = () =>
      page.evaluate(async () => {
        const m = window.__mosaic;
        const path = m.useWorkspace.getState().activePath() ?? "";
        if (!path.endsWith(".canvas")) return null;
        const file = await m.mockInvoke<{ content: string }>("read_file", { path });
        const doc = JSON.parse(file.content);
        return {
          texts: doc.nodes.map((n: { text: string }) => n.text).sort(),
          labels: doc.edges.map((e: { label?: string }) => e.label),
        };
      });
    await expect.poll(canvas).toEqual({ texts: [...texts], labels: [kind === "flowchart" ? "yes" : "go"] });
  });
}
