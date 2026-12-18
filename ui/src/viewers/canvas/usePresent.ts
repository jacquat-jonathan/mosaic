import { useEffect, useMemo, useState } from "react";
import type { Edge, ReactFlowInstance } from "@xyflow/react";
import type { CanvasEdge } from "./jsonCanvas";
import type { DiagramEdgeData } from "./DiagramEdge";
import { canvasFlows, highlight, type HoverMode } from "./flowHighlight";
import { plainLines } from "../../diagrams/canvasToSvg";
import { PRESENT_PADDING, withField, type FlowNode } from "./canvasModel";
import type { CanvasState } from "./canvasState";

const withClass = (className: string | undefined, add: string) => (className ? `${className} ${add}` : add);

// The lit copies of cards and connections, kept while the original is unchanged: a card or
// connection that stays lit (dragging the hovered card, say) keeps its identity, so React Flow
// doesn't redraw it.
const litNodes = new WeakMap<FlowNode, FlowNode>();
const litEdges = new WeakMap<Edge, Edge>();

function litNode(n: FlowNode): FlowNode {
  let lit = litNodes.get(n);
  if (!lit) {
    lit = { ...n, className: withClass(n.className, "node-lit") };
    litNodes.set(n, lit);
  }
  return lit;
}

function litEdge(e: Edge): Edge {
  let lit = litEdges.get(e);
  if (!lit) {
    lit = {
      ...e,
      className: withClass(e.className, "edge-lit"),
      data: { ...(e.data as DiagramEdgeData), flow: "on" as const },
    };
    litEdges.set(e, lit);
  }
  return lit;
}

/**
 * The cards and connections as hover, a picked flow or presenting show them. Only what is lit is
 * replaced, by the same copy while the original is unchanged; with `dimming` the canvas dims
 * everything else (`canvas-dimming`), so hovering a card on a big canvas redraws a few cards and
 * connections, not all of them.
 */
export function shownFor(
  nodes: FlowNode[],
  edges: Edge[],
  o: { hovered: string | null; pickedFlow: string | null; presenting: boolean; hoverMode: HoverMode },
): { nodes: FlowNode[]; edges: Edge[]; dimming: boolean } {
  if (o.presenting && !o.pickedFlow) return { nodes, edges: edges.map(litEdge), dimming: false };
  const lit = highlight(
    edges.map((e) => ({ id: e.id, source: e.source, target: e.target, edge: (e.data as DiagramEdgeData)?.edge })),
    { hovered: o.presenting ? null : o.hovered, flow: o.pickedFlow, mode: o.hoverMode },
  );
  // Nothing to follow: leave the canvas as it is.
  if (!lit) return { nodes, edges, dimming: false };
  return {
    nodes: nodes.map((n) => (lit.nodes.has(n.id) ? litNode(n) : n)),
    edges: edges.map((e) => (lit.edges.has(e.id) ? litEdge(e) : e)),
    dimming: true,
  };
}

/**
 * Presenting (full window, stepping through groups and frames) and hover: which cards and
 * connections are lit (`shownBase`), the named flows, the hover mode, and the presentation's fit
 * and keys.
 */
export function usePresent(s: CanvasState, flow: ReactFlowInstance<FlowNode, Edge>) {
  // Hovering a card animates its connections in their direction of travel and dims the rest: the
  // named flows through it, or else its neighbours or whole paths, as the canvas's `hover` says.
  // A flow picked under More stays lit until it's cleared.
  const [hovered, setHovered] = useState<string | null>(null);
  const [pickedFlow, setPickedFlow] = useState<string | null>(null);

  const shownBase = useMemo(
    () => shownFor(s.nodes, s.edges, { hovered, pickedFlow, presenting: !!s.presenting, hoverMode: s.hoverMode }),
    [hovered, s.nodes, s.edges, s.presenting, s.hoverMode, pickedFlow],
  );

  const flowNames = useMemo(
    () => canvasFlows(s.edges.map((e) => (e.data as DiagramEdgeData)?.edge).filter((e): e is CanvasEdge => !!e)),
    [s.edges],
  );
  useEffect(() => {
    if (pickedFlow && !flowNames.includes(pickedFlow)) setPickedFlow(null);
  }, [pickedFlow, flowNames]);
  const changeHoverMode = (mode: HoverMode) => {
    s.setHoverMode(mode);
    s.docRef.current = withField(s.docRef.current, "hover", mode, "neighbours");
    queueMicrotask(() => s.commitRef.current());
  };

  const present = () => {
    const sized = s.nodesRef.current.map((n) => ({
      ...n.position,
      width: n.measured?.width ?? n.data.node.width,
      height: n.measured?.height ?? n.data.node.height,
      node: n.data.node,
    }));
    const frames = sized.filter((n) => n.node.type === "group" || n.node.shape === "frame");
    // Reading order: rows top to bottom (cards within 40 px count as one row), then left to right.
    frames.sort((a, b) => (Math.abs(a.y - b.y) < 40 ? a.x - b.x : a.y - b.y));
    const all = sized.length
      ? (() => {
          const x = Math.min(...sized.map((n) => n.x));
          const y = Math.min(...sized.map((n) => n.y));
          return {
            x,
            y,
            width: Math.max(...sized.map((n) => n.x + n.width)) - x,
            height: Math.max(...sized.map((n) => n.y + n.height)) - y,
            label: "",
          };
        })()
      : null;
    const steps = frames.length
      ? frames.map((f) => ({
          x: f.x,
          y: f.y,
          width: f.width,
          height: f.height,
          label: f.node.type === "group" ? (f.node.label ?? "") : (plainLines(f.node.text ?? "")[0] ?? ""),
        }))
      : all
        ? [all]
        : [];
    if (!steps.length) return;
    setHovered(null);
    s.setPresenting({ steps, index: 0 });
    void s.hostRef.current?.requestFullscreen?.().catch(() => {});
  };

  useEffect(() => {
    if (!s.presenting) return;
    const step = s.presenting.steps[s.presenting.index];
    // Room for the group's label above its box. Fit after the full-window layout has settled, and
    // again whenever the window changes size (entering full screen, resizing).
    // An animated fitBounds gets interrupted by React Flow's re-renders; the move is animated in CSS instead.
    const fit = () =>
      void flow.fitBounds({ ...step, y: step.y - 34, height: step.height + 34 }, { padding: PRESENT_PADDING });
    const t = setTimeout(fit, 60);
    window.addEventListener("resize", fit);
    return () => {
      clearTimeout(t);
      window.removeEventListener("resize", fit);
    };
  }, [s.presenting, flow]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: the key handler only needs registering when presenting starts or stops
  useEffect(() => {
    if (!s.presenting) return;
    const onKey = (e: KeyboardEvent) => {
      const go = (d: number) =>
        s.setPresenting((p) => (p ? { ...p, index: Math.min(p.steps.length - 1, Math.max(0, p.index + d)) } : p));
      if (["ArrowRight", "ArrowDown", "PageDown", " "].includes(e.key)) go(1);
      else if (["ArrowLeft", "ArrowUp", "PageUp"].includes(e.key)) go(-1);
      else if (e.key === "Home") s.setPresenting((p) => (p ? { ...p, index: 0 } : p));
      else if (e.key === "Escape") s.setPresenting(null);
      else return;
      e.preventDefault();
      e.stopPropagation();
    };
    // Leaving full screen with the system's own Esc ends the presentation too.
    const onFullscreen = () => !document.fullscreenElement && s.setPresenting(null);
    window.addEventListener("keydown", onKey, true);
    document.addEventListener("fullscreenchange", onFullscreen);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      document.removeEventListener("fullscreenchange", onFullscreen);
      if (document.fullscreenElement) void document.exitFullscreen().catch(() => {});
    };
  }, [s.presenting !== null]);
  return { hovered, setHovered, pickedFlow, setPickedFlow, shownBase, flowNames, changeHoverMode, present };
}
