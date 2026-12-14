import { expect, test } from "vitest";
import { moveCards, reorderNodes } from "./arrange";
import type { CanvasDoc } from "./jsonCanvas";

const card = (id: string, x: number, y: number, extra: object = {}) => ({
  id,
  type: "text",
  text: id,
  x,
  y,
  width: 50,
  height: 50,
  ...extra,
});

test("a group that moves takes the unlocked cards inside it along", () => {
  const doc: CanvasDoc = {
    nodes: [
      { id: "g", type: "group", x: 0, y: 0, width: 300, height: 300 },
      card("in", 10, 10),
      card("pinned", 100, 100, { locked: true }),
      card("out", 400, 0),
      card("self", 200, 200),
    ],
    edges: [],
  };
  const moved = moveCards(
    doc,
    new Map([
      ["g", { x: 50, y: 0 }],
      ["self", { x: 0, y: 0 }],
    ]),
  );
  const at = Object.fromEntries(moved.nodes.map((n) => [n.id, [n.x, n.y]]));
  expect(at).toEqual({ g: [50, 0], in: [60, 10], pinned: [100, 100], out: [400, 0], self: [0, 0] });
  expect(moveCards(doc, new Map())).toBe(doc);
});

test("bring to front and send to back reorder the file, keeping the moved cards' own order", () => {
  const doc: CanvasDoc = { nodes: ["a", "b", "c", "d"].map((id) => card(id, 0, 0)), edges: [] };
  expect(reorderNodes(doc, ["c", "a"], "front").nodes.map((n) => n.id)).toEqual(["b", "d", "a", "c"]);
  expect(reorderNodes(doc, ["d", "b"], "back").nodes.map((n) => n.id)).toEqual(["b", "d", "a", "c"]);
});
