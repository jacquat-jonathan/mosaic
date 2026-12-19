// Graph layouts are remembered, and large ones are worked out off the main thread.
//
// `layout()` (graph.ts) is deterministic: the same notes and links in the same order always give the
// same positions, in the worker as on the main thread. So a layout is remembered under a key made from
// the graph alone, and reopening the graph, or switching a filter back, lays nothing out again.

import type { LinkGraph } from "../ipc/types";
import type { Point } from "./graph";

/** How many layouts are remembered: the whole vault, a few filters, a few local graphs. */
export const REMEMBERED_LAYOUTS = 6;
/** From this many notes on, the layout runs in a worker: smaller graphs lay out in a few milliseconds. */
export const WORKER_MIN_NODES = 400;

/** A key for the layout of `graph`: its notes in order and its links. Two hashes, so a clash between
 *  two graphs of the same size is not a practical concern. */
export function graphKey(graph: LinkGraph): string {
  let a = 0x811c9dc5,
    b = 0x9e3779b9;
  const mix = (text: string) => {
    for (let i = 0; i < text.length; i++) {
      const code = text.charCodeAt(i);
      a = Math.imul(a ^ code, 0x01000193);
      b = Math.imul(b + code, 0x85ebca6b) ^ (b >>> 13);
    }
    // A separator no path contains, so ["ab", "c"] and ["a", "bc"] differ.
    a = Math.imul(a ^ 0, 0x01000193);
    b = Math.imul(b + 0x1f, 0x85ebca6b) ^ (b >>> 13);
  };
  for (const node of graph.nodes) mix(node.id);
  for (const edge of graph.edges) {
    mix(edge.source);
    mix(edge.target);
  }
  return `${graph.nodes.length}:${graph.edges.length}:${(a >>> 0).toString(36)}:${(b >>> 0).toString(36)}`;
}

const remembered = new Map<string, Map<string, Point>>();

/** The remembered layout for `key`, which becomes the most recently used. */
export function rememberedLayout(key: string): Map<string, Point> | undefined {
  const hit = remembered.get(key);
  if (hit) {
    remembered.delete(key);
    remembered.set(key, hit);
  }
  return hit;
}

/** Remembers `positions` for `key`, forgetting the layout used longest ago when there are too many. */
export function rememberLayout(key: string, positions: Map<string, Point>): Map<string, Point> {
  remembered.delete(key);
  remembered.set(key, positions);
  while (remembered.size > REMEMBERED_LAYOUTS) remembered.delete(remembered.keys().next().value!);
  return positions;
}

/** Tests only. */
export function forgetLayoutsForTests() {
  remembered.clear();
}

/** What the worker is sent: the notes' ids in order, and the links between them. */
export interface LayoutRequest {
  id: number;
  nodes: string[];
  edges: [string, string][];
}
/** What it answers: x and y of each note, in the order the notes were sent. */
export interface LayoutAnswer {
  id: number;
  xy: Float64Array;
}
/** The part of `Worker` the runner uses, so tests can stand in for it. */
export interface LayoutWorker {
  postMessage(message: LayoutRequest): void;
  terminate(): void;
  onmessage: ((event: { data: LayoutAnswer }) => void) | null;
  onerror: ((event: unknown) => void) | null;
}

/**
 * Runs layouts in a worker made by `start`, one at a time. `run` resolves with the positions, or with
 * `null` when the caller has to lay the graph out itself (no worker here, or it failed) or was
 * superseded: a request made while another is running stops that one's worker instead of waiting for
 * it, since nobody is looking at the graph it was for any more.
 */
export function createLayoutRunner(start: (() => LayoutWorker) | null) {
  let worker: LayoutWorker | null = null;
  let broken = false;
  let running: { id: number; give: (positions: Map<string, Point> | null) => void } | null = null;
  let sequence = 0;
  const stop = () => {
    worker?.terminate();
    worker = null;
  };
  const settle = (id: number, positions: Map<string, Point> | null) => {
    if (running?.id !== id) return;
    const { give } = running;
    running = null;
    give(positions);
  };
  return {
    /** Whether `run` can use a worker at all. */
    available: () => !!start && !broken,
    run(graph: LinkGraph): Promise<Map<string, Point> | null> {
      if (!start || broken) return Promise.resolve(null);
      if (running) {
        const { id } = running;
        stop();
        settle(id, null);
      }
      return new Promise((give) => {
        const id = ++sequence;
        running = { id, give };
        const fail = () => {
          broken = true;
          stop();
          settle(id, null);
        };
        try {
          worker ??= start();
          worker.onmessage = ({ data }) => {
            if (data.id !== id) return;
            const positions = new Map<string, Point>();
            graph.nodes.forEach((node, i) => positions.set(node.id, { x: data.xy[2 * i], y: data.xy[2 * i + 1] }));
            settle(id, positions);
          };
          worker.onerror = fail;
          worker.postMessage({
            id,
            nodes: graph.nodes.map((node) => node.id),
            edges: graph.edges.map((edge): [string, string] => [edge.source, edge.target]),
          });
        } catch {
          fail();
        }
      });
    },
  };
}

/** The app's runner: a module worker where the webview has workers, none in unit tests. */
export const layoutRunner = createLayoutRunner(
  typeof Worker === "undefined"
    ? null
    : () => new Worker(new URL("./layout.worker.ts", import.meta.url), { type: "module" }) as unknown as LayoutWorker,
);
