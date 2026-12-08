import { expect, test } from "vitest";
import type { LinkGraph } from "../ipc/types";
import { adjacency, filterGraph, LAYOUT_WORK, layout, localGraph } from "./graph";

const note = (id: string) => ({ id, path: id, title: id.replace(/\.md$/, ""), missing: false });
const graph: LinkGraph = {
  nodes: [
    note("A.md"),
    note("B.md"),
    note("C.md"),
    note("D.md"),
    note("Lonely.md"),
    { id: "missing:ghost", path: null, title: "Ghost", missing: true },
  ],
  edges: [
    { source: "A.md", target: "B.md" },
    { source: "C.md", target: "B.md" },
    { source: "C.md", target: "D.md" },
    { source: "A.md", target: "missing:ghost" },
  ],
};
const ids = (g: LinkGraph) => g.nodes.map((n) => n.id);

test("the local graph follows links both ways up to the depth", () => {
  expect(ids(localGraph(graph, "B.md", 1))).toEqual(["A.md", "B.md", "C.md"]);
  expect(ids(localGraph(graph, "B.md", 2))).toEqual(["A.md", "B.md", "C.md", "D.md", "missing:ghost"]);
  expect(localGraph(graph, "B.md", 1).edges).toEqual([
    { source: "A.md", target: "B.md" },
    { source: "C.md", target: "B.md" },
  ]);
  expect(ids(localGraph(graph, "Lonely.md", 3))).toEqual(["Lonely.md"]);
});

test("filters drop missing notes and notes without links, but never the kept note", () => {
  expect(ids(filterGraph(graph, { orphans: true, missing: true }))).toEqual(ids(graph));
  expect(ids(filterGraph(graph, { orphans: true, missing: false }))).toEqual([
    "A.md",
    "B.md",
    "C.md",
    "D.md",
    "Lonely.md",
  ]);
  const linked = filterGraph(graph, { orphans: false, missing: false });
  expect(ids(linked)).toEqual(["A.md", "B.md", "C.md", "D.md"]);
  expect(linked.edges).toHaveLength(3);
  expect(ids(filterGraph(graph, { orphans: false, missing: false }, "Lonely.md"))).toContain("Lonely.md");
});

test("adjacency ignores direction", () => {
  const n = adjacency(graph);
  expect([...n.get("B.md")!].sort()).toEqual(["A.md", "C.md"]);
  expect(n.has("Lonely.md")).toBe(false);
});

test("the layout is deterministic, finite and pulls linked notes closer than unlinked ones", () => {
  const first = layout(graph);
  expect(layout(graph)).toEqual(first);
  for (const p of first.values()) expect(Number.isFinite(p.x) && Number.isFinite(p.y)).toBe(true);
  const dist = (a: string, b: string) =>
    Math.hypot(first.get(a)!.x - first.get(b)!.x, first.get(a)!.y - first.get(b)!.y);
  expect(dist("A.md", "B.md")).toBeLessThan(dist("A.md", "Lonely.md"));
  expect(layout({ nodes: [note("Solo.md")], edges: [] }).get("Solo.md")).toBeTruthy();
  expect(layout({ nodes: [], edges: [] }).size).toBe(0);
});

test("large vaults stay within the layout's work budget", () => {
  for (const size of [1500, 6000]) {
    const nodes = Array.from({ length: size }, (_, i) => note(`N${i}.md`));
    const edges = nodes.slice(1).map((n, i) => ({ source: nodes[Math.floor(i / 3)].id, target: n.id }));
    const stats = { pairs: 0 };
    const positions = layout({ nodes, edges }, 300, stats);
    expect(positions.size).toBe(size);
    expect(stats.pairs).toBeGreaterThan(0);
    // One step of the grid may finish past the budget, never by more than a step's worth.
    expect(stats.pairs).toBeLessThan(LAYOUT_WORK * 1.2);
    for (const p of positions.values()) expect(Number.isFinite(p.x) && Number.isFinite(p.y)).toBe(true);
  }
}, 30_000);
