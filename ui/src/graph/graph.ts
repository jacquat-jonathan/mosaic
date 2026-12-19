// Pure helpers for the link graph view: narrowing the vault graph and laying it out.

import type { LinkGraph } from "../ipc/types";

export interface GraphFilter {
  /** Show notes with no links in or out. */
  orphans: boolean;
  /** Show notes that are linked but don't exist yet. */
  missing: boolean;
  /** Only notes in this folder or its subfolders ("" or absent: every folder). */
  folder?: string;
  /** Only notes with this tag, ignoring case ("" or absent: any tag or none). */
  tag?: string;
}

/** Whether `node` is in `folder` (or a folder inside it) and has `tag`, when they are given. */
function matches(node: LinkGraph["nodes"][number], folder?: string, tag?: string): boolean {
  if (folder && !node.path?.startsWith(`${folder}/`)) return false;
  if (tag) {
    const want = tag.toLowerCase();
    if (!node.tags?.some((t) => t.toLowerCase() === want)) return false;
  }
  return true;
}

/** The notes within `depth` links of `center`, following links both ways, and the links among them. */
export function localGraph(graph: LinkGraph, center: string, depth: number): LinkGraph {
  const neighbours = adjacency(graph);
  const seen = new Set([center]);
  let frontier = [center];
  for (let step = 0; step < depth && frontier.length; step++) {
    const next: string[] = [];
    for (const id of frontier)
      for (const other of neighbours.get(id) ?? [])
        if (!seen.has(other)) {
          seen.add(other);
          next.push(other);
        }
    frontier = next;
  }
  return {
    nodes: graph.nodes.filter((n) => seen.has(n.id)),
    edges: graph.edges.filter((e) => seen.has(e.source) && seen.has(e.target)),
  };
}

/**
 * Drops missing notes, notes outside the folder or without the tag, and then notes without links
 * among those left, as the filter asks; links are kept between the notes kept. `keep` is never dropped.
 */
export function filterGraph(graph: LinkGraph, filter: GraphFilter, keep?: string): LinkGraph {
  let nodes = graph.nodes.filter(
    (n) => n.id === keep || ((filter.missing || !n.missing) && matches(n, filter.folder, filter.tag)),
  );
  const ids = new Set(nodes.map((n) => n.id));
  const edges = graph.edges.filter((e) => ids.has(e.source) && ids.has(e.target));
  if (!filter.orphans) {
    const linked = new Set(edges.flatMap((e) => [e.source, e.target]));
    nodes = nodes.filter((n) => linked.has(n.id) || n.id === keep);
  }
  return { nodes, edges };
}

/** Every folder holding a note of the graph, and the folders above them, in path order. */
export function graphFolders(graph: LinkGraph): string[] {
  const out = new Set<string>();
  for (const n of graph.nodes) {
    const parts = n.path?.split("/").slice(0, -1) ?? [];
    for (let i = 1; i <= parts.length; i++) out.add(parts.slice(0, i).join("/"));
  }
  return [...out].sort((a, b) => a.localeCompare(b));
}

/** The tags of the graph's notes with how many notes have each (case ignored, first spelling shown),
 * most used first, then by name. */
export function graphTags(graph: LinkGraph): { tag: string; count: number }[] {
  const out = new Map<string, { tag: string; count: number }>();
  for (const n of graph.nodes)
    for (const tag of new Set(n.tags?.map((t) => t.toLowerCase()) ?? [])) {
      const entry = out.get(tag);
      if (entry) entry.count++;
      else out.set(tag, { tag: n.tags!.find((t) => t.toLowerCase() === tag)!, count: 1 });
    }
  return [...out.values()].sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag));
}

/** Each node's neighbours, ignoring the links' direction. */
export function adjacency(graph: LinkGraph): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  const add = (a: string, b: string) => {
    let set = out.get(a);
    if (!set) out.set(a, (set = new Set()));
    set.add(b);
  };
  for (const e of graph.edges) {
    add(e.source, e.target);
    add(e.target, e.source);
  }
  return out;
}

export interface Point {
  x: number;
  y: number;
}

/** Most pair comparisons one layout may make, so a big vault still lays out in well under a second
 * on the main thread. Guess, tuned by eye. */
export const LAYOUT_WORK = 40_000_000;
/** Above this many notes, repulsion only looks at nearby notes (a grid), not at every pair. */
const PAIRWISE_MAX = 1500;

/**
 * A deterministic force-directed layout: nodes start on a sunflower spiral (so the same vault always
 * draws the same way), repel each other, are pulled together along links and gently toward the
 * centre. Positions are around (0, 0). `stats.pairs` counts the pair comparisons made; it stays within
 * about `LAYOUT_WORK` whatever the size of the graph.
 *
 * It may read only the nodes' ids, in their order, and the edges' ends: the layout worker is sent
 * nothing else (layout.worker.ts), and a remembered layout is found by them (`graphKey`).
 */
export function layout(graph: LinkGraph, iterations = 300, stats?: { pairs: number }): Map<string, Point> {
  const n = graph.nodes.length;
  const index = new Map(graph.nodes.map((node, i) => [node.id, i]));
  const x = new Float64Array(n),
    y = new Float64Array(n);
  const golden = Math.PI * (3 - Math.sqrt(5));
  for (let i = 0; i < n; i++) {
    const r = 30 * Math.sqrt(i + 0.5);
    x[i] = r * Math.cos(i * golden);
    y[i] = r * Math.sin(i * golden);
  }
  const links = graph.edges
    .map((e) => [index.get(e.source), index.get(e.target)] as const)
    .filter((pair): pair is readonly [number, number] => pair[0] !== undefined && pair[1] !== undefined);
  const ideal = 60,
    repulsion = ideal * ideal,
    gravity = 0.06,
    cell = ideal * 4;
  const pairwise = n <= PAIRWISE_MAX;
  // The grid compares each note with about 150 neighbours (a guess); planning the steps from that lets
  // the layout cool down fully instead of stopping hot when the budget runs out.
  const steps =
    n < 2 ? 0 : Math.max(1, Math.min(iterations, Math.floor(LAYOUT_WORK / (pairwise ? (n * n) / 2 : n * 150))));
  const dx = new Float64Array(n),
    dy = new Float64Array(n);
  let pairs = 0;
  const repel = (i: number, j: number) => {
    pairs++;
    let ox = x[i] - x[j],
      oy = y[i] - y[j];
    let d2 = ox * ox + oy * oy;
    if (d2 < 0.01) {
      ox = ((i * 7919) % 13) - 6 || 1;
      oy = ((j * 104729) % 11) - 5 || 1;
      d2 = ox * ox + oy * oy;
    }
    // Falls off with the square of the distance, so unlinked notes stay near the rest instead of drifting off.
    const f = (repulsion * ideal) / (d2 * Math.sqrt(d2));
    dx[i] += ox * f;
    dy[i] += oy * f;
    dx[j] -= ox * f;
    dy[j] -= oy * f;
  };
  for (let step = 0; step < steps && pairs < LAYOUT_WORK; step++) {
    const heat = 1 - step / steps; // cools down so the drawing settles
    dx.fill(0);
    dy.fill(0);
    if (pairwise) {
      for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) repel(i, j);
    } else {
      const grid = new Map<string, number[]>();
      for (let i = 0; i < n; i++) {
        const key = `${Math.floor(x[i] / cell)},${Math.floor(y[i] / cell)}`;
        const list = grid.get(key);
        if (list) list.push(i);
        else grid.set(key, [i]);
      }
      for (let i = 0; i < n; i++) {
        const cx = Math.floor(x[i] / cell),
          cy = Math.floor(y[i] / cell);
        for (let gx = cx - 1; gx <= cx + 1; gx++)
          for (let gy = cy - 1; gy <= cy + 1; gy++)
            for (const j of grid.get(`${gx},${gy}`) ?? []) if (j > i) repel(i, j);
      }
    }
    for (const [a, b] of links) {
      const ox = x[b] - x[a],
        oy = y[b] - y[a];
      const d = Math.sqrt(ox * ox + oy * oy) || 1;
      const f = (d - ideal) / d / 2;
      dx[a] += ox * f;
      dy[a] += oy * f;
      dx[b] -= ox * f;
      dy[b] -= oy * f;
    }
    const limit = 2 + 30 * heat;
    for (let i = 0; i < n; i++) {
      dx[i] -= x[i] * gravity;
      dy[i] -= y[i] * gravity;
      const d = Math.sqrt(dx[i] * dx[i] + dy[i] * dy[i]);
      const scale = d > limit ? limit / d : 1;
      x[i] += dx[i] * scale;
      y[i] += dy[i] * scale;
    }
  }
  if (stats) stats.pairs = pairs;
  const out = new Map<string, Point>();
  graph.nodes.forEach((node, i) => out.set(node.id, { x: x[i], y: y[i] }));
  return out;
}
