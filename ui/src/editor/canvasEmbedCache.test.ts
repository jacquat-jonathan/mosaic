// @vitest-environment jsdom
// An embedded canvas is drawn once per canvas text and theme.
import { expect, test, vi } from "vitest";

const drawn = vi.hoisted(() => ({ count: 0 }));
vi.mock("../diagrams/canvasToSvg", async (original) => {
  const real = await original<typeof import("../diagrams/canvasToSvg")>();
  return {
    ...real,
    canvasToSvg: (...args: Parameters<typeof real.canvasToSvg>) => {
      drawn.count++;
      return real.canvasToSvg(...args);
    },
  };
});

import type { EditorContext } from "./context";
import { CanvasEmbedWidget } from "./widgets";

const canvas = (text: string) =>
  JSON.stringify({ nodes: [{ id: "a", type: "text", text, x: 0, y: 0, width: 120, height: 60 }], edges: [] });

test("scrolling an embedded canvas back into view doesn't draw it again", async () => {
  let text = canvas("First");
  const context = { readText: vi.fn(async () => text), openLink: vi.fn() } as unknown as EditorContext;
  const show = async (dark = false) => {
    const el = new CanvasEmbedWidget("Plan.canvas", "Plan", context, dark).toDOM();
    await vi.waitFor(() => expect(el.querySelector("svg")).toBeTruthy(), { timeout: 10_000 });
    return el.innerHTML;
  };
  const first = await show();
  expect(first).toContain("First");
  expect(drawn.count).toBe(1);
  // The editor rebuilt the widget: the file is read again (it may have changed), the drawing is reused.
  expect(await show()).toBe(first);
  expect(drawn.count).toBe(1);
  expect(context.readText).toHaveBeenCalledTimes(2);

  // The canvas changed: it is drawn again, and the old drawing is still there for another note.
  text = canvas("Second");
  expect(await show()).toContain("Second");
  expect(drawn.count).toBe(2);
  text = canvas("First");
  expect(await show()).toBe(first);
  expect(drawn.count).toBe(2);

  // Dark mode is another drawing.
  await show(true);
  expect(drawn.count).toBe(3);
});
