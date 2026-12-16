import { useMemo, useRef, useState } from "react";
import type { Edge, ReactFlowInstance } from "@xyflow/react";
import type { CanvasEdge } from "./jsonCanvas";
import type { DiagramEdgeData } from "./DiagramEdge";
import { findOnCanvas } from "./canvasFind";
import { liveTitles } from "./taskCards";
import type { FlowNode } from "./canvasModel";
import type { CanvasState } from "./canvasState";

/**
 * Find (⌘F): the query and the current match, the matches marked on top of `shownBase` (`shown`),
 * and opening, closing and stepping through them, each brought to the middle of the view.
 */
export function useCanvasFind(
  s: Pick<CanvasState, "nodes" | "edges" | "nodesRef" | "edgesRef" | "hostRef" | "presenting">,
  flow: Pick<ReactFlowInstance<FlowNode, Edge>, "setCenter" | "getZoom">,
  /** The cards and connections as hover and presenting show them (see usePresent). */
  shownBase: { nodes: FlowNode[]; edges: Edge[] },
) {
  // Find (⌘F): the query (null while the bar is closed) and which match is the current one.
  const [findQuery, setFindQuery] = useState<string | null>(null);
  const [findAt, setFindAt] = useState(0);
  const findHits = useMemo(() => {
    if (!findQuery) return [];
    const doc = {
      nodes: s.nodes.map((n) => ({ ...n.data.node, x: n.position.x, y: n.position.y })),
      edges: s.edges.map((e) => (e.data as DiagramEdgeData)?.edge).filter((e): e is CanvasEdge => !!e),
    };
    return findOnCanvas(doc, findQuery, liveTitles(doc.nodes));
  }, [findQuery, s.nodes, s.edges]);
  const findCurrent = findHits.length ? findHits[Math.min(findAt, findHits.length - 1)] : undefined;
  // Find's matches on top of that: marked, the current one more strongly.
  const shown = useMemo(() => {
    if (!findHits.length || s.presenting || findQuery === null) return shownBase;
    const mark = (kind: "node" | "edge", id: string, className: string | undefined) => {
      const hit = findHits.some((h) => h.kind === kind && h.id === id);
      if (!hit) return className;
      const current = findCurrent?.kind === kind && findCurrent.id === id;
      return [className, "canvas-find-match", current && "canvas-find-current"].filter(Boolean).join(" ");
    };
    return {
      nodes: shownBase.nodes.map((n) => {
        const className = mark("node", n.id, n.className);
        return className === n.className ? n : { ...n, className };
      }),
      edges: shownBase.edges.map((e) => {
        const className = mark("edge", e.id, e.className);
        return className === e.className ? e : { ...e, className };
      }),
    };
  }, [shownBase, findHits, findCurrent, s.presenting, findQuery]);

  const findInput = useRef<HTMLInputElement>(null);
  /** Opens Find (or selects its text when it is open already). */
  const openFind = () => {
    setFindQuery((q) => q ?? "");
    requestAnimationFrame(() => {
      findInput.current?.focus();
      findInput.current?.select();
    });
  };
  const closeFind = () => {
    setFindQuery(null);
    setFindAt(0);
    s.hostRef.current?.focus({ preventScroll: true });
  };
  /** Brings a match to the middle of the view, close enough to read. */
  const showHit = (hit: { kind: "node" | "edge"; id: string } | undefined) => {
    if (!hit) return;
    const centre = (id: string) => {
      const n = s.nodesRef.current.find((x) => x.id === id);
      if (!n) return null;
      const w = n.measured?.width ?? n.data.node.width;
      const h = n.measured?.height ?? n.data.node.height;
      return { x: n.position.x + w / 2, y: n.position.y + h / 2 };
    };
    let at = hit.kind === "node" ? centre(hit.id) : null;
    if (hit.kind === "edge") {
      const e = s.edgesRef.current.find((x) => x.id === hit.id);
      const a = e && centre(e.source);
      const b = e && centre(e.target);
      if (a && b) at = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
    }
    if (!at) return;
    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    void flow.setCenter(at.x, at.y, { zoom: Math.max(flow.getZoom(), 0.8), duration: reduce ? 0 : 200 });
  };
  const stepFind = (by: number) => {
    if (!findHits.length) return;
    const next = (Math.min(findAt, findHits.length - 1) + by + findHits.length) % findHits.length;
    setFindAt(next);
    showHit(findHits[next]);
  };
  /** openFind, for the window key handler (see useCanvasWindowKeys). */
  const openFindRef = useRef(() => {});
  openFindRef.current = openFind;
  return {
    shown,
    findQuery,
    setFindQuery,
    findAt,
    setFindAt,
    findHits,
    findInput,
    openFind,
    openFindRef,
    closeFind,
    showHit,
    stepFind,
  };
}
