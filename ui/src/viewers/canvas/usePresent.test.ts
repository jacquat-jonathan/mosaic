import { expect, test } from "vitest";
import { toFlow } from "./canvasModel";
import type { CanvasDoc } from "./jsonCanvas";
import { shownFor } from "./usePresent";

// a → b → c, and d on its own inside a group.
const DOC: CanvasDoc = {
  nodes: [
    { id: "a", type: "text", text: "A", x: 0, y: 0, width: 100, height: 60 },
    { id: "b", type: "text", text: "B", x: 200, y: 0, width: 100, height: 60 },
    { id: "c", type: "text", text: "C", x: 400, y: 0, width: 100, height: 60 },
    { id: "d", type: "text", text: "D", x: 0, y: 300, width: 100, height: 60 },
    { id: "g", type: "group", x: -20, y: 280, width: 200, height: 120 },
  ],
  edges: [
    { id: "ab", fromNode: "a", toNode: "b" },
    { id: "bc", fromNode: "b", toNode: "c" },
  ],
};
const { nodes, edges } = toFlow(DOC, "Big.canvas", () => {});
const hover = (hovered: string | null) =>
  shownFor(nodes, edges, { hovered, pickedFlow: null, presenting: false, hoverMode: "neighbours" });

test("hovering replaces only what is lit; the canvas dims the rest", () => {
  const shown = hover("a");
  expect(shown.dimming).toBe(true);
  const byId = new Map(shown.nodes.map((n) => [n.id, n]));
  expect(byId.get("a")?.className).toBe("node-lit");
  expect(byId.get("b")?.className).toBe("node-lit");
  // Not lit: the very same objects, so React Flow doesn't redraw them.
  for (const id of ["c", "d", "g"]) expect(byId.get(id)).toBe(nodes.find((n) => n.id === id));
  const ab = shown.edges.find((e) => e.id === "ab");
  expect(ab?.className).toBe("edge-lit");
  expect(ab?.data).toMatchObject({ flow: "on" });
  expect(shown.edges.find((e) => e.id === "bc")).toBe(edges.find((e) => e.id === "bc"));
});

test("what stays lit keeps its identity from one render to the next", () => {
  const first = hover("a");
  const again = hover("a");
  expect(again.nodes).toEqual(first.nodes);
  again.nodes.forEach((n, i) => expect(n).toBe(first.nodes[i]));
  again.edges.forEach((e, i) => expect(e).toBe(first.edges[i]));
});

test("nothing hovered leaves the canvas as it is", () => {
  const shown = hover(null);
  expect(shown).toEqual({ nodes, edges, dimming: false });
  expect(shown.nodes).toBe(nodes);
  expect(shown.edges).toBe(edges);
});

test("presenting lights every connection without dimming anything", () => {
  const shown = shownFor(nodes, edges, { hovered: "a", pickedFlow: null, presenting: true, hoverMode: "neighbours" });
  expect(shown.dimming).toBe(false);
  expect(shown.nodes).toBe(nodes);
  for (const e of shown.edges) expect(e.data).toMatchObject({ flow: "on" });
});
