import { expect, test } from "vitest";
import type { CanvasDoc, CanvasNode } from "./jsonCanvas";
import { childPlacement, siblingPlacement } from "./mindMap";

const card = (id: string, x: number, y: number, extra: Partial<CanvasNode> = {}): CanvasNode => ({
  id,
  type: "text",
  text: id,
  x,
  y,
  width: 200,
  height: 60,
  ...extra,
});

const styled = card("root", 0, 0, {
  shape: "ellipse",
  color: "3",
  task: "t1",
  locked: true,
  aiNote: "do this",
  icon: "cloud",
  label: "x",
});

test("a child goes level with its parent, to the right, when that spot is free", () => {
  const doc: CanvasDoc = { nodes: [styled], edges: [] };
  expect(childPlacement(doc, "root", "new", "e")).toEqual({
    node: { id: "new", type: "text", text: "", x: 280, y: 0, width: 200, height: 60, shape: "ellipse", color: "3" },
    edge: { id: "e", fromNode: "root", toNode: "new", fromSide: "right", toSide: "left" },
  });
});

test("further children stack under the lowest existing child", () => {
  const doc: CanvasDoc = {
    nodes: [card("root", 0, 0), card("c1", 280, 0), card("c2", 280, 84), card("left", -400, 500)],
    edges: [
      { id: "e1", fromNode: "root", toNode: "c1" },
      { id: "e2", fromNode: "root", toNode: "c2" },
      // A card on the parent's left isn't one of the children that stack to the right.
      { id: "e3", fromNode: "root", toNode: "left" },
    ],
  };
  expect(childPlacement(doc, "root", "new", "e").node).toMatchObject({ x: 280, y: 168 });
});

test("a card in the way pushes the new child further down", () => {
  const doc: CanvasDoc = {
    nodes: [card("root", 0, 0), card("c1", 280, 0), card("blocker", 300, 90), card("near", 480, 160)],
    edges: [{ id: "e1", fromNode: "root", toNode: "c1" }],
  };
  // Under c1 at 84: blocker (90–150) covers it; 168: "near" is within the 12px margin; 252 is free.
  expect(childPlacement(doc, "root", "new", "e").node).toMatchObject({ x: 280, y: 252 });
});

test("a card in the way with no children yet pushes the child down from the parent's level", () => {
  const doc: CanvasDoc = { nodes: [card("root", 0, 0), card("other", 300, 10)], edges: [] };
  expect(childPlacement(doc, "root", "new", "e").node).toMatchObject({ x: 280, y: 84 });
});

test("groups don't count as being in the way", () => {
  const doc: CanvasDoc = {
    nodes: [{ id: "g", type: "group", x: -50, y: -50, width: 1000, height: 1000 }, card("root", 0, 0)],
    edges: [],
  };
  expect(childPlacement(doc, "root", "new", "e").node).toMatchObject({ x: 280, y: 0 });
  expect(siblingPlacement(doc, "root", "new", "e").node).toMatchObject({ x: 0, y: 84 });
});

test("a sibling goes below the card, connected from the same parent on the same sides", () => {
  const doc: CanvasDoc = {
    nodes: [card("root", 0, 0), { ...styled, id: "kid", x: 280, y: 0 }, card("other", 300, 90)],
    edges: [
      { id: "e1", fromNode: "root", toNode: "kid", fromSide: "bottom", toSide: "top" },
      { id: "e2", fromNode: "other", toNode: "kid" },
    ],
  };
  expect(siblingPlacement(doc, "kid", "new", "e")).toEqual({
    // 84 is covered by "other" (90–150), so 168.
    node: { id: "new", type: "text", text: "", x: 280, y: 168, width: 200, height: 60, shape: "ellipse", color: "3" },
    edge: { id: "e", fromNode: "root", toNode: "new", fromSide: "bottom", toSide: "top" },
  });
});

test("a sibling of a card without a parent has no connection", () => {
  const doc: CanvasDoc = { nodes: [card("solo", 0, 0)], edges: [{ id: "out", fromNode: "solo", toNode: "solo2" }] };
  expect(siblingPlacement(doc, "solo", "new", "e")).toEqual({
    node: { id: "new", type: "text", text: "", x: 0, y: 84, width: 200, height: 60 },
    edge: null,
  });
});

test("a new child or sibling is connected in the style of the map around it", () => {
  const doc = {
    nodes: [
      { id: "root", type: "text", text: "Topic", x: 0, y: 0, width: 200, height: 80 },
      { id: "a", type: "text", text: "Idea", x: 300, y: 0, width: 160, height: 60 },
    ],
    edges: [{ id: "e", fromNode: "root", toNode: "a", fromSide: "right", toSide: "left", toEnd: "none", color: "4" }],
  } as CanvasDoc;
  expect(childPlacement(doc, "root", "n", "e2").edge).toMatchObject({ toEnd: "none", color: "4" });
  expect(siblingPlacement(doc, "a", "n", "e2").edge).toMatchObject({ fromNode: "root", toEnd: "none", color: "4" });
  // A card with no connection out of it takes the style of the one into it.
  expect(childPlacement(doc, "a", "n", "e2").edge).toMatchObject({ fromNode: "a", toEnd: "none" });
});
