// @vitest-environment jsdom
import { expect, test, vi } from "vitest";

const render = vi.hoisted(() => vi.fn());
const initialize = vi.hoisted(() => vi.fn());
const registerPlugins = vi.hoisted(() => vi.fn());
vi.mock("mermaid", () => ({ default: { initialize, render, registerPlugins } }));
vi.mock("@mermaid-js/plugin-math", () => ({ math: "math" }));

import { cacheGet, cacheSet, RENDER_CACHE_SIZE, renderMath, renderMermaid } from "./render";

test("Mermaid output is sanitised before it is cached and shown", async () => {
  render.mockResolvedValue({
    svg: '<svg xmlns="http://www.w3.org/2000/svg"><foreignObject><div><input name="x"/><a href="javascript:alert(1)">L</a></div></foreignObject></svg>',
  });
  const svg = await renderMermaid("graph TD; A-->B");
  expect(svg).toContain("L");
  expect(svg).not.toMatch(/<input|javascript:/i);
  // A second render of the same source comes from the cache.
  expect(await renderMermaid("graph TD; A-->B")).toBe(svg);
  expect(render).toHaveBeenCalledTimes(1);
  expect(registerPlugins).toHaveBeenCalledWith(["math"]);
  // Label colours derived in CSS need Safari 16.4; the app supports macOS 12.
  expect(initialize).toHaveBeenCalledWith(
    expect.objectContaining({ securityLevel: "strict", output: { cssVariables: false } }),
  );
});

test("render caches keep only the most recently used drawings", async () => {
  const cache = new Map<string, number>();
  for (let i = 0; i < RENDER_CACHE_SIZE; i++) cacheSet(cache, `k${i}`, i);
  expect(cacheGet(cache, "k0")).toBe(0);
  cacheSet(cache, "new", -1);
  expect(cache.size).toBe(RENDER_CACHE_SIZE);
  expect(cache.has("k0")).toBe(true);
  expect(cache.has("k1")).toBe(false);

  render.mockImplementation(async (_id: string, src: string) => ({ svg: `<svg><text>${src}</text></svg>` }));
  for (let i = 0; i < RENDER_CACHE_SIZE + 10; i++) await renderMermaid(`graph TD; N${i}`);
  render.mockClear();
  await renderMermaid("graph TD; N0");
  expect(render).toHaveBeenCalledTimes(1);
});

test("formulas render through the sanitiser and keep their layout", () => {
  const html = renderMath("\\frac{a}{b}", true);
  expect(html).toContain("katex-display");
  expect(html).toContain("application/x-tex");
});
