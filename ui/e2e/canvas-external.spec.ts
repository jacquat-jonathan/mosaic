import { expect, test, type Locator, type Page } from "@playwright/test";
import { openMockVault } from "./mock-vault";

// An agent writes to a canvas that is open: the editor takes the change in place instead of starting
// over, so what the user is typing, the view and the keyboard focus all stay.
const CANVAS = JSON.stringify({
  nodes: [
    { id: "a", type: "text", text: "Mine", x: 0, y: 0, width: 220, height: 100 },
    { id: "b", type: "text", text: "Theirs", x: 400, y: 0, width: 220, height: 100 },
    { id: "blank", type: "text", text: "", x: 0, y: 300, width: 220, height: 100 },
  ],
  edges: [],
});

type Mosaic = {
  __mosaic: {
    mockInvoke(command: string, args: object): Promise<{ content: string } | unknown>;
    useWorkspace: {
      getState(): {
        open(path: string, options: { newTab: boolean }): Promise<void>;
        externalChange(path: string): Promise<void>;
        buffers: Record<string, { content: string | null; dirty: boolean; conflict: unknown }>;
      };
    };
  };
};

const read = (page: Page) =>
  page.evaluate(async () => {
    const m = (window as unknown as Mosaic).__mosaic;
    return ((await m.mockInvoke("read_file", { path: "Live.canvas" })) as { content: string }).content;
  });

/** Another app changes card b on disk and Mosaic notices. */
const agentWrites = (page: Page, text: string) =>
  page.evaluate(async (text) => {
    const m = (window as unknown as Mosaic).__mosaic;
    const now = ((await m.mockInvoke("read_file", { path: "Live.canvas" })) as { content: string }).content;
    const doc = JSON.parse(now);
    doc.nodes.find((n: { id: string }) => n.id === "b").text = text;
    await m.mockInvoke("write_file", { path: "Live.canvas", content: JSON.stringify(doc) });
    await m.useWorkspace.getState().externalChange("Live.canvas");
  }, text);

/** Puts the caret at the end of a text box. Not with End: on macOS End scrolls instead of moving it. */
const caretAtEnd = (box: Locator) =>
  box.evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(el.value.length, el.value.length));

test("a change on disk keeps the view, the typing and the focus in an open canvas", async ({ page }) => {
  await page.goto("/");
  await openMockVault(page);
  await page.waitForFunction(() => "__mosaic" in window);
  await page.evaluate(async (content) => {
    const m = (window as unknown as Mosaic).__mosaic;
    await m.mockInvoke("write_file", { path: "Live.canvas", content });
    await m.useWorkspace.getState().open("Live.canvas", { newTab: true });
  }, CANVAS);
  await expect(page.locator('[data-id="a"]')).toBeVisible();
  // An empty card in the file doesn't open for typing (and take the keyboard) on its own.
  await expect(page.locator(".canvas-text-edit")).toHaveCount(0);

  // Zoom out a little, then let the agent change another card: the view stays where it is.
  await page.locator(".react-flow__controls-zoomout").click();
  const viewport = page.locator(".react-flow__viewport");
  await expect.poll(() => viewport.getAttribute("style")).toContain("scale(");
  const view = await viewport.getAttribute("style");
  await agentWrites(page, "Changed by the agent");
  await expect(page.locator('[data-id="b"]')).toContainText("Changed by the agent");
  expect(await viewport.getAttribute("style")).toBe(view);
  await expect(page.locator(".canvas-text-edit")).toHaveCount(0);

  // Typing in card a goes to the file as it is typed, and survives another change on disk.
  await page.locator('[data-id="a"] .canvas-text').dblclick();
  const box = page.locator('[data-id="a"] textarea');
  await expect(box).toBeFocused();
  await caretAtEnd(box);
  await box.pressSequentially(" and more");
  await expect.poll(() => read(page)).toContain("Mine and more");
  await agentWrites(page, "Changed again");
  await expect(page.locator('[data-id="b"]')).toContainText("Changed again");
  await expect(box).toBeFocused();
  await expect(box).toHaveValue("Mine and more");
  await box.pressSequentially("!");
  await expect.poll(() => read(page)).toContain("Mine and more!");
  expect(await read(page)).toContain("Changed again");

  // A card open for typing but not typed in yet takes a change on disk, so the next keystroke
  // doesn't write the old text back over it.
  await box.press("Escape");
  await page.locator('[data-id="b"] .canvas-text').dblclick();
  const other = page.locator('[data-id="b"] textarea');
  await expect(other).toHaveValue("Changed again");
  await agentWrites(page, "Third change");
  await expect(other).toHaveValue("Third change");
  await caretAtEnd(other);
  await other.pressSequentially("!");
  await expect.poll(() => read(page)).toContain("Third change!");
});
