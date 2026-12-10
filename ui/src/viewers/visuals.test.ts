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

test("chart data URLs with % or encoded punctuation load the named vault file", async () => {
  const { api } = await import("../ipc/api");
  const read = vi.spyOn(api, "read").mockImplementation(async (path) => ({
    path,
    kind: "csv",
    size: 1,
    mtime: 1,
    hash: "h",
    review: null,
    content: "x\n1\n",
  }));
  const el = document.createElement("div");
  await renderChart('{"data":{"url":"data/50%.csv"},"mark":"bar"}', el, "Reports/chart.md");
  await renderChart('{"data":{"url":"Q%26A%2C%20sales.csv"},"mark":"bar"}', el, "Reports/chart.md");
  expect(read.mock.calls.map(([p]) => p)).toEqual(["Reports/data/50%.csv", "Reports/Q&A, sales.csv"]);
  read.mockRestore();
});
