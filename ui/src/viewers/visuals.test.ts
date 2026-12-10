// @vitest-environment jsdom

import { expect, test, vi } from "vitest";
import { renderChart } from "./visuals";

const { embed } = vi.hoisted(() => ({ embed: vi.fn().mockResolvedValue(undefined) }));

vi.mock("vega-embed", () => ({ default: embed }));

test("renders Vega-Lite with the CSP-safe expression interpreter", async () => {
  const el = document.createElement("div");

  await renderChart('{"data":{"values":[{"x":1}]},"mark":"bar"}', el, "Reports/chart.md");

  expect(embed).toHaveBeenCalledWith(
    expect.any(HTMLElement),
    expect.any(Object),
    expect.objectContaining({ ast: true }),
  );
});

test("a spec can't change Mosaic's chart options or empty elements outside the chart", async () => {
  const el = document.createElement("div");
  const spec = {
    usermeta: { embedOptions: { actions: true, ast: false }, note: "kept" },
    params: [{ name: "p", value: 1, bind: { input: "range", element: "#root" } }],
    layer: [{ params: [{ name: "q", bind: { input: "checkbox", element: "body" } }], mark: "point" }],
    mark: "bar",
  };
  await renderChart(JSON.stringify(spec), el, "chart.vl.json");
  const [, given, options] = embed.mock.calls.at(-1)!;
  expect(given.usermeta).toEqual({ note: "kept" });
  expect(given.params[0].bind).toEqual({ input: "range" });
  expect(given.layer[0].params[0].bind).toEqual({ input: "checkbox" });
  expect(options).toMatchObject({ actions: false, ast: true });
});

test("drawing a chart again, or after its element left the page, finalizes the old view", async () => {
  const finalized: string[] = [];
  const view = (name: string) => ({ finalize: () => finalized.push(name) });
  const el = document.createElement("div");
  const gone = document.createElement("div");
  document.body.append(el, gone);
  embed.mockResolvedValueOnce(view("gone"));
  await renderChart('{"mark":"bar"}', gone, "a.md");
  embed.mockResolvedValueOnce(view("first"));
  await renderChart('{"mark":"bar"}', el, "a.md");
  gone.remove();
  embed.mockResolvedValueOnce(view("second"));
  await renderChart('{"mark":"bar"}', el, "a.md");
  expect(finalized.sort()).toEqual(["first", "gone"]);
});
