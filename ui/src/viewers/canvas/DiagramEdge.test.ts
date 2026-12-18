import type { Node } from "@xyflow/react";
import { expect, test } from "vitest";
import { obstacleKey } from "./DiagramEdge";

const card = (id: string, x: number, extra: Partial<Node> = {}): Node => ({
  id,
  position: { x, y: 0 },
  data: {},
  measured: { width: 100, height: 60 },
  ...extra,
});

test("routed connections only follow card geometry, not hover, selection or text", () => {
  const nodes = [card("a", 0), card("b", 300), card("g", -50, { zIndex: -1 })];
  const key = obstacleKey(nodes);
  expect(key).toBe("0,0,100,60;300,0,100,60");
  // What hover and selection change in the editor: a new array of new objects with other data.
  const hovered = nodes.map((n) => ({ ...n, selected: true, className: "flow-dim", data: { text: "edited" } }));
  expect(obstacleKey(hovered)).toBe(key);
  expect(obstacleKey([card("a", 10), nodes[1]])).not.toBe(key);
});

test("the key is worked out once per change to the cards, then shared by every routed connection", () => {
  const nodes = [card("a", 0), card("b", 300)];
  const key = obstacleKey(nodes);
  // Same array: the same answer, even though a card object changed in place (React Flow never does).
  nodes[0].position.x = 50;
  expect(obstacleKey(nodes)).toBe(key);
  // A new array (any change to the cards): worked out again.
  expect(obstacleKey([...nodes])).toBe("50,0,100,60;300,0,100,60");
});
