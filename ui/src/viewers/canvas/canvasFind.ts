// Find on a canvas: the cards and connections whose text contains the query, in reading order.

import { readingOrder } from "./cardTasks";
import type { CanvasDoc, CanvasNode } from "./jsonCanvas";

export type FindHit = { kind: "node" | "edge"; id: string };

/** Lower-case, without accents, so "Éte" finds "ete". */
const fold = (s: string): string => s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();

/** What a card shows that can be searched: its text (a task card's live title), label, file or URL. */
function nodeText(n: CanvasNode, titles?: ReadonlyMap<string, string>): string | undefined {
  if (n.type === "text") return n.task ? (titles?.get(n.id) ?? n.text) : n.text;
  if (n.type === "group") return n.label;
  if (n.type === "file") return n.file;
  if (n.type === "link") return n.url;
  return undefined;
}

/**
 * The cards, then the connections, whose text contains `query` (ignoring case and accents). Cards
 * come in reading order, connections in the reading order of their middle point. `titles` holds
 * the live titles of task cards, by card id.
 */
export function findOnCanvas(doc: CanvasDoc, query: string, titles?: ReadonlyMap<string, string>): FindHit[] {
  const q = fold(query.trim());
  if (!q) return [];
  const matches = (s: unknown) => typeof s === "string" && fold(s).includes(q);

  const nodes = readingOrder(doc.nodes.filter((n) => matches(nodeText(n, titles))));

  const byId = new Map(doc.nodes.map((n) => [n.id, n]));
  const centre = (n: CanvasNode) => ({ x: n.x + n.width / 2, y: n.y + n.height / 2 });
  const edges = readingOrder(
    doc.edges.flatMap((e) => {
      const from = byId.get(e.fromNode);
      const to = byId.get(e.toNode);
      if (!from || !to || !matches(e.label)) return [];
      const a = centre(from);
      const b = centre(to);
      return [{ id: e.id, x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }];
    }),
  );

  return [
    ...nodes.map((n): FindHit => ({ kind: "node", id: n.id })),
    ...edges.map((e): FindHit => ({ kind: "edge", id: e.id })),
  ];
}
