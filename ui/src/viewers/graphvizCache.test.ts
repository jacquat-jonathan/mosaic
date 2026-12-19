// @vitest-environment jsdom
// A Graphviz graph is drawn once per source and ink colour.
import { afterEach, expect, test, vi } from "vitest";

const viz = vi.hoisted(() => ({ renders: [] as string[] }));
vi.mock("@viz-js/viz", () => ({
  instance: async () => ({
    render: (source: string, options: { graphAttributes: { color: string } }) => {
      viz.renders.push(source);
      return source.includes("broken")
        ? { status: "failure", errors: [{ message: "syntax error" }] }
        : {
            status: "success",
            output: `<svg xmlns="http://www.w3.org/2000/svg"><text fill="${options.graphAttributes.color}">${source.length}</text></svg>`,
          };
    },
  }),
}));

import { renderGraphviz } from "./visuals";

afterEach(() => {
  delete document.documentElement.dataset.theme;
  viz.renders.length = 0;
});

test("the same graph is drawn once, again when the colours change, and errors aren't kept", async () => {
  const [first, second, dark] = [0, 1, 2].map(() => document.createElement("div"));
  await renderGraphviz("digraph { a -> b }", first);
  await renderGraphviz("digraph { a -> b }", second);
  expect(viz.renders).toEqual(["digraph { a -> b }"]);
  expect(first.querySelector("svg")).toBeTruthy();
  expect(second.innerHTML).toBe(first.innerHTML);

  // Another graph, then the first again: still one drawing each.
  await renderGraphviz("digraph { c -> d -> e }", document.createElement("div"));
  await renderGraphviz("digraph { a -> b }", document.createElement("div"));
  expect(viz.renders).toHaveLength(2);

  // Dark mode draws in another ink.
  document.documentElement.dataset.theme = "dark";
  await renderGraphviz("digraph { a -> b }", dark);
  expect(viz.renders).toHaveLength(3);
  expect(dark.innerHTML).not.toBe(first.innerHTML);

  // A graph that fails is tried again the next time (it may be half typed).
  await expect(renderGraphviz("broken", document.createElement("div"))).rejects.toThrow("syntax error");
  await expect(renderGraphviz("broken", document.createElement("div"))).rejects.toThrow("syntax error");
  expect(viz.renders.filter((source) => source === "broken")).toHaveLength(2);
});
