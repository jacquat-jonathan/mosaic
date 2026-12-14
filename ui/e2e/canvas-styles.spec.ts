import { expect, test, type Page } from "@playwright/test";
import { openMockVault } from "./mock-vault";

// The card menu shows each icon and colour, a custom colour comes from the system picker, and the
// Sticker and Shape palettes add stickers and sticky notes.
const CANVAS = `{
	"nodes":[
		{"id":"a","type":"text","text":"Server","x":0,"y":0,"width":200,"height":100}
	],
	"edges":[]
}`;

type Mosaic = {
  __mosaic: {
    mockInvoke(command: string, args: object): Promise<{ content: string } | unknown>;
    useWorkspace: { getState(): { open(path: string, options: { newTab: boolean }): Promise<void> } };
  };
};

type Node = { id: string; color?: string; icon?: string; shape?: string; text?: string };

const nodes = (page: Page) =>
  page.evaluate(async () => {
    const m = (window as unknown as Mosaic).__mosaic;
    const { content } = (await m.mockInvoke("read_file", { path: "Styles.canvas" })) as { content: string };
    return (JSON.parse(content) as { nodes: Node[] }).nodes;
  });
const card = async (page: Page, id: string) => (await nodes(page)).find((n) => n.id === id);

async function open(page: Page) {
  await page.goto("/");
  await openMockVault(page);
  await page.evaluate(async (content) => {
    const m = (window as unknown as Mosaic).__mosaic;
    await m.mockInvoke("write_file", { path: "Styles.canvas", content });
    await m.useWorkspace.getState().open("Styles.canvas", { newTab: true });
  }, CANVAS);
  await expect(page.locator('[data-id="a"]')).toBeVisible();
}

async function cardMenu(page: Page, item: string) {
  await page.locator('[data-id="a"]').click({ button: "right" });
  await page.getByRole("menuitem", { name: item, exact: true }).hover();
}

test("the Icon menu shows each icon, and the Colour menu each colour and a custom one", async ({ page }) => {
  await open(page);
  await cardMenu(page, "Icon");
  const server = page.getByRole("menuitemcheckbox", { name: "Server", exact: true });
  await expect(server.locator(".mds-context-icon svg")).toBeVisible();
  await expect(page.getByRole("menuitemcheckbox", { name: "Rocket", exact: true }).locator("svg")).toBeVisible();
  await server.click();
  await expect.poll(async () => (await card(page, "a"))?.icon).toBe("server");

  await cardMenu(page, "Colour");
  await expect(page.getByRole("menuitemcheckbox", { name: "No colour", exact: true })).toHaveAttribute(
    "aria-checked",
    "true",
  );
  // A preset is stored as its JSON Canvas number; the extra swatches as hex.
  await page.getByRole("menuitemcheckbox", { name: "Green", exact: true }).click();
  await expect.poll(async () => (await card(page, "a"))?.color).toBe("4");
  await cardMenu(page, "Colour");
  await page.getByRole("menuitemcheckbox", { name: "Pink", exact: true }).click();
  await expect.poll(async () => (await card(page, "a"))?.color).toBe("#d6409f");

  // Custom colour… opens the system picker on a hidden colour input; the colour chosen is kept.
  await cardMenu(page, "Colour");
  await page.getByRole("menuitem", { name: "Custom colour…", exact: true }).click();
  await page.locator(".canvas-color-input").evaluate((input: HTMLInputElement) => {
    input.value = "#123456";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await expect.poll(async () => (await card(page, "a"))?.color).toBe("#123456");
  await cardMenu(page, "Colour");
  await expect(page.getByRole("menuitemcheckbox", { name: "#123456", exact: true })).toHaveAttribute(
    "aria-checked",
    "true",
  );
});

test("stickers and sticky notes come from their palettes", async ({ page }) => {
  await open(page);
  const controls = page.getByRole("group", { name: "Canvas controls", exact: true });
  const sticker = controls.getByRole("button", { name: "Sticker", exact: true });
  await sticker.click();
  const stickers = page.getByRole("dialog", { name: "Stickers", exact: true });
  await stickers.getByTitle(/^Launch: click to add/).click();
  await expect(stickers).toHaveCount(0);
  await expect
    .poll(async () => (await nodes(page)).find((n) => n.shape === "sticker"))
    .toMatchObject({ text: "🚀", shape: "sticker" });
  await expect(page.locator(".canvas-shape.shape-sticker")).toContainText("🚀");

  await page.keyboard.press("Escape");
  await controls.getByRole("button", { name: "Shape", exact: true }).click();
  const shapes = page.getByRole("dialog", { name: "Shapes and icons", exact: true });
  await shapes.getByTitle(/^Sticky note: click to add/).click();
  await expect.poll(async () => (await nodes(page)).some((n) => n.shape === "sticky")).toBe(true);
  await expect(page.locator(".canvas-shape.shape-sticky")).toBeVisible();
});
