// A canvas connection with diagram styles: solid / dashed / dotted lines, UML arrowheads at either
// end, a middle label and labels near each end (multiplicities like "1..*").

import { useCallback, useDeferredValue, useMemo, useState, type CSSProperties } from "react";
import {
  BaseEdge,
  EdgeLabelRenderer,
  getBezierPath,
  Position,
  useNodesStore,
  useViewportStore,
  type EdgeProps,
  type Edge,
  type Node,
  type NodesStore,
} from "@xyflow/react";
import { midpoint, roundedPath, routeAround, type Box } from "../../diagrams/route";
import { dashArray, isEnd, markerId, type EndName } from "../../diagrams/shapes";
import { rgbOf, type CanvasEdge } from "./jsonCanvas";

export type DiagramEdgeData = {
  edge: CanvasEdge;
  color: string;
  /** Lit by hover, a picked flow or presenting: drawn flowing. The rest dim (see `canvas-dimming`). */
  flow?: "on";
  /** The handles the connection was loaded with (see `commitDoc` in CanvasEditor). */
  loaded?: { sourceHandle: string; targetHandle: string };
};
export type DiagramFlowEdge = Edge<DiagramEdgeData, "diagram">;

/** The arrowheads an edge shows: JSON Canvas defaults to an arrow at the end and none at the start. */
export function edgeEnds(e: CanvasEdge): { from: EndName; to: EndName } {
  return { from: isEnd(e.fromEnd) ? e.fromEnd : "none", to: isEnd(e.toEnd) ? e.toEnd : "arrow" };
}

/**
 * Where an end label sits: a little away from the card, the start label on one side of the line and
 * the end label on the other, so they don't collide on short connections.
 */
function endLabelAt(x: number, y: number, side: Position, which: "from" | "to"): { x: number; y: number } {
  const out = 20;
  const beside = which === "from" ? -12 : 12;
  switch (side) {
    case Position.Left:
      return { x: x - out, y: y + beside };
    case Position.Right:
      return { x: x + out, y: y + beside };
    case Position.Top:
      return { x: x + beside * 1.6, y: y - out };
    default:
      return { x: x + beside * 1.6, y: y + out };
  }
}

const outward: Record<Position, { x: number; y: number }> = {
  [Position.Left]: { x: -1, y: 0 },
  [Position.Right]: { x: 1, y: 0 },
  [Position.Top]: { x: 0, y: -1 },
  [Position.Bottom]: { x: 0, y: 1 },
};

/**
 * The cards an "Around cards" connection steps around, as a string: every card except groups and
 * frames, which connections may cross. Only geometry goes in, so hovering, selecting or editing a
 * card's text gives the same key and the route is not searched again.
 */
export function obstacleKey(nodes: Node[]): string {
  // Every routed connection asks on every change to the cards: work it out once per change.
  if (nodes === keyFor) return lastKey;
  keyFor = nodes;
  lastKey = nodes
    .filter((n) => n.zIndex !== -1)
    .map((n) => {
      const width = n.measured?.width ?? n.width ?? 0;
      const height = n.measured?.height ?? n.height ?? 0;
      return `${n.position.x},${n.position.y},${width},${height}`;
    })
    .join(";");
  return lastKey;
}
let keyFor: Node[] | null = null;
let lastKey = "";

function obstaclesOf(key: string): Box[] {
  if (!key) return [];
  return key.split(";").map((card) => {
    const [x, y, width, height] = card.split(",").map(Number);
    return { x, y, width, height };
  });
}

/** Zoomed out this far, labels hide until the connection or one of its cards is hovered. */
const CROWDED_ZOOM = 0.6;

export function DiagramEdge(props: EdgeProps<DiagramFlowEdge>) {
  const { id, sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition, data, label, selected } = props;
  const [hovered, setHovered] = useState(false);
  const roomy = useViewportStore((s) => s.transform[2] >= CROWDED_ZOOM);
  const route = data?.edge.route;
  const orthogonal = route === "orthogonal";
  // Only routed connections follow the cards' geometry, and only as a string, so re-renders for
  // zoom, hover or selection don't search the route again.
  const cards = useNodesStore(useCallback((s: NodesStore) => (orthogonal ? obstacleKey(s.nodes) : ""), [orthogonal]));
  // While a card is dragged, keep drawing with the previous obstacles and catch up when React is idle.
  const deferredCards = useDeferredValue(cards);
  const routed = useMemo(
    () =>
      orthogonal
        ? routeAround(
            { x: sourceX, y: sourceY },
            outward[sourcePosition],
            { x: targetX, y: targetY },
            outward[targetPosition],
            obstaclesOf(deferredCards),
          )
        : null,
    [orthogonal, sourceX, sourceY, sourcePosition, targetX, targetY, targetPosition, deferredCards],
  );
  let path: string;
  let labelX: number;
  let labelY: number;
  if (route === "straight") {
    path = `M${sourceX},${sourceY} L${targetX},${targetY}`;
    [labelX, labelY] = [(sourceX + targetX) / 2, (sourceY + targetY) / 2];
  } else if (routed) {
    path = roundedPath(routed);
    ({ x: labelX, y: labelY } = midpoint(routed));
  } else {
    [path, labelX, labelY] = getBezierPath({ sourceX, sourceY, sourcePosition, targetX, targetY, targetPosition });
  }
  if (!data) return null;
  const { edge, color, flow } = data;
  const showLabels = roomy || hovered || selected || flow === "on";
  const ends = edgeEnds(edge);
  const base = typeof edge.thickness === "number" && edge.thickness > 0 ? edge.thickness : 2;
  const width = selected ? base + 1 : base;
  const from = endLabelAt(sourceX, sourceY, sourcePosition, "from");
  const to = endLabelAt(targetX, targetY, targetPosition, "to");
  const cls = flow === "on" ? "edge-flow" : undefined;
  // A label colour tints each label's chip and outlines it (see `.edge-label-colored`).
  const labelRgb = rgbOf(edge.labelColor);
  const labelClass = labelRgb ? `${cls ?? ""} edge-label-colored` : (cls ?? "");
  const labelStyle = (x: number, y: number): CSSProperties => ({
    transform: `translate(-50%, -50%) translate(${x}px, ${y}px)`,
    ...(labelRgb ? ({ "--edge-label-color": labelRgb } as CSSProperties) : {}),
  });
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: a11y baseline
    <g className={cls} onMouseEnter={() => setHovered(true)} onMouseLeave={() => setHovered(false)}>
      <BaseEdge
        id={id}
        path={path}
        markerStart={ends.from === "none" ? undefined : `url(#${markerId(ends.from, color)})`}
        markerEnd={ends.to === "none" ? undefined : `url(#${markerId(ends.to, color)})`}
        style={{
          stroke: color,
          strokeWidth: width,
          strokeDasharray: dashArray(edge.line as string | undefined, width),
        }}
        interactionWidth={18}
      />
      <EdgeLabelRenderer>
        {showLabels && typeof label === "string" && label && (
          <div className={`edge-label nodrag nopan ${labelClass}`} data-user-content style={labelStyle(labelX, labelY)}>
            {label}
          </div>
        )}
        {showLabels && typeof edge.fromLabel === "string" && edge.fromLabel && (
          <div className={`edge-end-label ${labelClass}`} data-user-content style={labelStyle(from.x, from.y)}>
            {edge.fromLabel}
          </div>
        )}
        {showLabels && typeof edge.toLabel === "string" && edge.toLabel && (
          <div className={`edge-end-label ${labelClass}`} data-user-content style={labelStyle(to.x, to.y)}>
            {edge.toLabel}
          </div>
        )}
      </EdgeLabelRenderer>
    </g>
  );
}
