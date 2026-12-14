// Arranging cards as one change to the canvas: moving cards (a group takes the cards inside it along),
// and the layer order (the order of `nodes` in the file, which is also the drawing order).

import { isLocked, type CanvasDoc, type CanvasNode } from "./jsonCanvas";

const inside = (m: CanvasNode, g: CanvasNode) =>
  m.x >= g.x && m.y >= g.y && m.x + m.width <= g.x + g.width && m.y + m.height <= g.y + g.height;

/**
 * `doc` with the cards in `moves` at their new positions. A group that moves takes along the cards
 * inside it that aren't moving themselves and aren't locked, like dragging it does.
 */
export function moveCards(doc: CanvasDoc, moves: ReadonlyMap<string, { x: number; y: number }>): CanvasDoc {
  if (!moves.size) return doc;
  const along = new Map<string, { x: number; y: number }>();
  for (const g of doc.nodes) {
    const to = moves.get(g.id);
    if (!to || g.type !== "group") continue;
    for (const m of doc.nodes)
      if (m.id !== g.id && !moves.has(m.id) && !along.has(m.id) && !isLocked(m) && inside(m, g))
        along.set(m.id, { x: m.x + to.x - g.x, y: m.y + to.y - g.y });
  }
  return {
    ...doc,
    nodes: doc.nodes.map((n) => {
      const to = moves.get(n.id) ?? along.get(n.id);
      return to ? { ...n, x: to.x, y: to.y } : n;
    }),
  };
}

/**
 * `doc` with the cards `ids` moved to the end of the file ("front": drawn last, on top) or to its
 * start ("back"), keeping their order among themselves. Groups and frames are still drawn beneath
 * every other card: this changes the order among them.
 */
export function reorderNodes(doc: CanvasDoc, ids: Iterable<string>, where: "front" | "back"): CanvasDoc {
  const set = new Set(ids);
  const moving = doc.nodes.filter((n) => set.has(n.id));
  const rest = doc.nodes.filter((n) => !set.has(n.id));
  return { ...doc, nodes: where === "front" ? [...rest, ...moving] : [...moving, ...rest] };
}
