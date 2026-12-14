// Mind-map keys on a canvas: add a child card to the right of the selected one (Tab) or a sibling
// below it (Enter), connected like the cards around it, in a spot that doesn't cover another card.

import type { CanvasDoc, CanvasEdge, CanvasNode } from "./jsonCanvas";

/** Horizontal gap between a card and its child. */
const CHILD_GAP = 80;
/** Vertical gap between stacked cards. */
const STACK_GAP = 24;
/** Cards closer than this count as overlapping. */
const MARGIN = 12;

type Rect = { x: number; y: number; width: number; height: number };

const overlaps = (a: Rect, b: Rect): boolean =>
  a.x < b.x + b.width + MARGIN &&
  b.x < a.x + a.width + MARGIN &&
  a.y < b.y + b.height + MARGIN &&
  b.y < a.y + a.height + MARGIN;

/** Moves `rect` down a card's height plus the gap at a time until it covers no card (groups aside). */
function clearSpot(doc: CanvasDoc, rect: Rect): number {
  const cards = doc.nodes.filter((n) => n.type !== "group");
  let { y } = rect;
  while (cards.some((n) => overlaps({ ...rect, y }, n))) y += rect.height + STACK_GAP;
  return y;
}

/** A blank text card styled like `like` (size, shape, colour), at the given place. */
function blankLike(like: CanvasNode, id: string, x: number, y: number): CanvasNode {
  const node: CanvasNode = { id, type: "text", text: "", x, y, width: like.width, height: like.height };
  if (like.shape !== undefined) node.shape = like.shape;
  if (like.color !== undefined) node.color = like.color;
  return node;
}

/** The look of `like` (arrow ends, colour, line style) for a new connection, so a map stays uniform. */
function styleLike(edge: CanvasEdge, like: CanvasEdge | undefined): CanvasEdge {
  if (!like) return edge;
  const out: CanvasEdge = { ...edge };
  for (const key of ["fromEnd", "toEnd", "color", "line", "thickness", "route"] as const)
    if (like[key] !== undefined) Object.assign(out, { [key]: like[key] });
  return out;
}

function nodeById(doc: CanvasDoc, id: string): CanvasNode {
  const node = doc.nodes.find((n) => n.id === id);
  if (!node) throw new Error(`No card with id ${id}`);
  return node;
}

/**
 * A new child of `parentId`: a blank card like it, to its right, level with it if that spot is free,
 * else under its lowest child (or further down, past any card in the way), connected right → left.
 */
export function childPlacement(
  doc: CanvasDoc,
  parentId: string,
  newId: string,
  edgeId: string,
): { node: CanvasNode; edge: CanvasEdge } {
  const parent = nodeById(doc, parentId);
  const x = parent.x + parent.width + CHILD_GAP;
  const rect = { x, y: parent.y, width: parent.width, height: parent.height };
  const cards = doc.nodes.filter((n) => n.type !== "group");
  let y = parent.y;
  if (cards.some((n) => overlaps(rect, n))) {
    const childIds = new Set(doc.edges.filter((e) => e.fromNode === parentId).map((e) => e.toNode));
    const children = doc.nodes.filter((n) => childIds.has(n.id) && n.id !== parentId && n.x > parent.x);
    const start = children.length
      ? Math.max(...children.map((c) => c.y + c.height)) + STACK_GAP
      : parent.y + parent.height + STACK_GAP;
    y = clearSpot(doc, { ...rect, y: start });
  }
  // Styled like the parent's own connections: out of it, else into it.
  const like = doc.edges.find((e) => e.fromNode === parentId) ?? doc.edges.find((e) => e.toNode === parentId);
  return {
    node: blankLike(parent, newId, x, y),
    edge: styleLike({ id: edgeId, fromNode: parentId, toNode: newId, fromSide: "right", toSide: "left" }, like),
  };
}

/**
 * A new sibling of `id`: a blank card like it, below it (past any card in the way), connected from
 * the same parent (the card behind its first incoming connection) on the same sides. No connection
 * when the card has no parent.
 */
export function siblingPlacement(
  doc: CanvasDoc,
  id: string,
  newId: string,
  edgeId: string,
): { node: CanvasNode; edge: CanvasEdge | null } {
  const card = nodeById(doc, id);
  const y = clearSpot(doc, { x: card.x, y: card.y + card.height + STACK_GAP, width: card.width, height: card.height });
  const incoming = doc.edges.find((e) => e.toNode === id);
  let edge: CanvasEdge | null = null;
  if (incoming) {
    edge = styleLike({ id: edgeId, fromNode: incoming.fromNode, toNode: newId }, incoming);
    if (incoming.fromSide !== undefined) edge.fromSide = incoming.fromSide;
    if (incoming.toSide !== undefined) edge.toSide = incoming.toSide;
  }
  return { node: blankLike(card, newId, card.x, y), edge };
}
