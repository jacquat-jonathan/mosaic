import { useEffect, useMemo, useState } from "react";
import type { LinkGraph } from "../ipc/types";
import { layout, type Point } from "./graph";
import { WORKER_MIN_NODES, graphKey, layoutRunner, rememberLayout, rememberedLayout } from "./layoutRunner";

const NONE = new Map<string, Point>();

/**
 * Where each note of `graph` is drawn. A layout seen before comes back at once; a small graph is laid
 * out on the spot; a large one is laid out in a worker, and until its answer arrives `pending` is true
 * and `positions` are those last drawn (notes they don't have aren't drawn yet).
 */
export function useGraphLayout(graph: LinkGraph | null): { positions: Map<string, Point>; pending: boolean } {
  const key = useMemo(() => (graph ? graphKey(graph) : ""), [graph]);
  const ready = useMemo(() => {
    if (!graph) return NONE;
    const known = rememberedLayout(key);
    if (known) return known;
    if (graph.nodes.length < WORKER_MIN_NODES || !layoutRunner.available()) return rememberLayout(key, layout(graph));
    return null;
  }, [graph, key]);
  const [late, setLate] = useState<{ key: string; positions: Map<string, Point> } | null>(null);
  useEffect(() => {
    if (ready || !graph) return;
    let wanted = true;
    void layoutRunner.run(graph).then((positions) => {
      // Superseded by a newer graph: its answer, or the lack of one, no longer matters.
      if (!wanted) return;
      // The worker failed: the layout is made here, as it was before there was a worker.
      setLate({ key, positions: rememberLayout(key, positions ?? layout(graph)) });
    });
    return () => {
      wanted = false;
    };
  }, [ready, graph, key]);
  const positions = ready ?? (late?.key === key ? late.positions : null);
  return { positions: positions ?? late?.positions ?? NONE, pending: !positions };
}
