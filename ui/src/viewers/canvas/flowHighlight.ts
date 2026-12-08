import { edgeEnds } from "./DiagramEdge";
import type { CanvasDoc, CanvasEdge } from "./jsonCanvas";

/**
 * What hovering a card lights up when its connections carry no flow names: its direct
 * connections ("neighbours", the default), or every path through it, following the arrows both
 * ways ("arrows"). Stored as the canvas's top-level `hover` field.
 */
export type HoverMode = "neighbours" | "arrows";

export const hoverModeOf = (doc: CanvasDoc): HoverMode => (doc.hover === "arrows" ? "arrows" : "neighbours");

/** A connection's flow names (the `flows` field), trimmed, without blanks or repeats. */
export function flowsOf(edge: CanvasEdge | undefined): string[] {
  const value = edge?.flows;
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter((f): f is string => typeof f === "string").map((f) => f.trim()))].filter(Boolean);
}

/** Every flow name on a canvas, sorted. */
export const canvasFlows = (edges: CanvasEdge[]): string[] =>
  [...new Set(edges.flatMap(flowsOf))].sort((a, b) => a.localeCompare(b));

/** Parses "A, B" as typed in the Flows prompt. */
export const parseFlows = (text: string): string[] => [
  ...new Set(
    text
      .split(",")
      .map((f) => f.trim())
      .filter(Boolean),
  ),
];

export interface FlowEdge {
  id: string;
  source: string;
  target: string;
  edge?: CanvasEdge;
}

/**
 * The ways a connection can be travelled. An arrowhead at one end only points the way; with
 * arrowheads at both ends, or at neither, it goes both ways.
 */
function directions(e: FlowEdge): [string, string][] {
  const ends = e.edge ? edgeEnds(e.edge) : { from: "none", to: "arrow" };
  const atStart = ends.from !== "none";
  const atEnd = ends.to !== "none";
  if (atStart === atEnd)
    return [
      [e.source, e.target],
      [e.target, e.source],
    ];
  return atEnd ? [[e.source, e.target]] : [[e.target, e.source]];
}

/** Connections and cards to light up, or null to leave the canvas as it is. */
export function highlight(
  edges: FlowEdge[],
  { hovered, flow, mode }: { hovered: string | null; flow: string | null; mode: HoverMode },
): { edges: Set<string>; nodes: Set<string> } | null {
  let lit: FlowEdge[];
  if (flow) lit = edges.filter((e) => flowsOf(e.edge).includes(flow));
  else if (!hovered) return null;
  else {
    const touching = edges.filter((e) => e.source === hovered || e.target === hovered);
    const names = new Set(touching.flatMap((e) => flowsOf(e.edge)));
    if (names.size) lit = edges.filter((e) => touching.includes(e) || flowsOf(e.edge).some((name) => names.has(name)));
    else if (mode === "arrows") lit = alongArrows(edges, hovered);
    else lit = touching;
  }
  if (!lit.length) return null;
  const nodes = new Set(hovered ? [hovered] : []);
  for (const e of lit) nodes.add(e.source).add(e.target);
  return { edges: new Set(lit.map((e) => e.id)), nodes };
}

/** Everything downstream of `start` along the arrows, and everything upstream of it against them. */
function alongArrows(edges: FlowEdge[], start: string): FlowEdge[] {
  const found = new Set<FlowEdge>();
  for (const forward of [true, false]) {
    const seen = new Set([start]);
    const queue = [start];
    while (queue.length) {
      const at = queue.shift()!;
      for (const e of edges) {
        for (const [from, to] of directions(e)) {
          const [here, next] = forward ? [from, to] : [to, from];
          if (here !== at) continue;
          found.add(e);
          if (!seen.has(next)) {
            seen.add(next);
            queue.push(next);
          }
        }
      }
    }
  }
  return edges.filter((e) => found.has(e));
}
