import { expect, test } from "vitest";
import { canvasFlows, flowsOf, highlight, hoverModeOf, parseFlows, type FlowEdge } from "./flowHighlight";

// Entry A and Entry B both go through backend 1, then call endpoint A or B, then backend 2.
const edge = (id: string, source: string, target: string, flows?: string[], extra = {}): FlowEdge => ({
  id,
  source,
  target,
  edge: { id, fromNode: source, toNode: target, ...(flows ? { flows } : {}), ...extra },
});
const tagged = [
  edge("a1", "entryA", "backend1", ["A"]),
  edge("b1", "entryB", "backend1", ["B"]),
  edge("a2", "backend1", "endpointA", ["A"]),
  edge("b2", "backend1", "endpointB", ["B"]),
  edge("a3", "endpointA", "backend2", ["A"]),
  edge("b3", "endpointB", "backend2", ["B"]),
];
const untagged = tagged.map((e) => edge(e.id, e.source, e.target));
const ids = (set: Set<string> | undefined) => [...(set ?? [])].sort();

test("hovering a flow's entry lights that flow end to end and nothing else", () => {
  const lit = highlight(tagged, { hovered: "entryA", flow: null, mode: "neighbours" });
  expect(ids(lit?.edges)).toEqual(["a1", "a2", "a3"]);
  expect(ids(lit?.nodes)).toEqual(["backend1", "backend2", "endpointA", "entryA"]);
});

test("a card shared by flows lights every flow through it", () => {
  expect(ids(highlight(tagged, { hovered: "backend1", flow: null, mode: "neighbours" })?.edges)).toEqual(
    tagged.map((e) => e.id).sort(),
  );
});

test("a flow picked from the toolbar stays lit without hovering", () => {
  expect(ids(highlight(tagged, { hovered: null, flow: "B", mode: "neighbours" })?.edges)).toEqual(["b1", "b2", "b3"]);
  expect(highlight(tagged, { hovered: null, flow: null, mode: "arrows" })).toBeNull();
});

test("untagged canvases show neighbours, or follow the arrows both ways", () => {
  expect(ids(highlight(untagged, { hovered: "endpointA", flow: null, mode: "neighbours" })?.edges)).toEqual([
    "a2",
    "a3",
  ]);
  // Upstream of endpoint A: backend 1 and both entries; downstream: backend 2. Not endpoint B.
  expect(ids(highlight(untagged, { hovered: "endpointA", flow: null, mode: "arrows" })?.edges)).toEqual([
    "a1",
    "a2",
    "a3",
    "b1",
  ]);
  // A connection whose only arrowhead is at its start travels the other way.
  const reversed = [edge("r", "x", "y", undefined, { fromEnd: "arrow", toEnd: "none" }), edge("s", "y", "z")];
  expect(ids(highlight(reversed, { hovered: "x", flow: null, mode: "arrows" })?.edges)).toEqual(["r"]);
  expect(highlight(untagged, { hovered: "lonely", flow: null, mode: "arrows" })).toBeNull();
});

test("flow names are read and typed leniently", () => {
  expect(flowsOf({ id: "e", fromNode: "a", toNode: "b", flows: [" A ", "A", "", 3, "B"] })).toEqual(["A", "B"]);
  expect(flowsOf({ id: "e", fromNode: "a", toNode: "b", flows: "A" })).toEqual([]);
  expect(parseFlows("A, B ,, A")).toEqual(["A", "B"]);
  expect(canvasFlows(tagged.map((e) => e.edge!))).toEqual(["A", "B"]);
  expect(hoverModeOf({ nodes: [], edges: [], hover: "arrows" })).toBe("arrows");
  expect(hoverModeOf({ nodes: [], edges: [], hover: "nope" })).toBe("neighbours");
});

test("two-headed and headless connections are followed both ways, and cycles end", () => {
  // A<->B drawn from B, then B->C: hovering A reaches C whichever way A<->B was drawn.
  const both = [edge("ab", "B", "A", undefined, { fromEnd: "arrow", toEnd: "arrow" }), edge("bc", "B", "C")];
  expect(ids(highlight(both, { hovered: "A", flow: null, mode: "arrows" })?.edges)).toEqual(["ab", "bc"]);
  const plain = [edge("ab", "B", "A", undefined, { toEnd: "none" }), edge("bc", "B", "C")];
  expect(ids(highlight(plain, { hovered: "A", flow: null, mode: "arrows" })?.edges)).toEqual(["ab", "bc"]);
  const cycle = [edge("ab", "A", "B"), edge("bc", "B", "C"), edge("ca", "C", "A"), edge("cd", "C", "D")];
  expect(ids(highlight(cycle, { hovered: "A", flow: null, mode: "arrows" })?.edges)).toEqual(["ab", "bc", "ca", "cd"]);
});

test("a card's untagged connections stay lit next to its flows", () => {
  const mixed = [...tagged, edge("note", "entryA", "comment")];
  expect(ids(highlight(mixed, { hovered: "entryA", flow: null, mode: "neighbours" })?.edges)).toEqual([
    "a1",
    "a2",
    "a3",
    "note",
  ]);
});
