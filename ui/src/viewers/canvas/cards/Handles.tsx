import { Handle } from "@xyflow/react";
import { POS, SIDES, handleId, parseHandle, portsOf } from "../canvasModel";
import type { CanvasNode, Side } from "../jsonCanvas";

export function Handles({ node, extra = [] }: { node: CanvasNode; extra?: string[] }) {
  const ports = portsOf(node);
  const exact = extra.map(parseHandle).filter((h): h is { side: Side; offset: number } => !!h);
  return (
    <>
      {SIDES.flatMap((s) =>
        [...ports, ...exact.filter((h) => h.side === s).map((h) => h.offset)].map((p) => (
          <Handle
            key={handleId(s, p)}
            id={handleId(s, p)}
            type="source"
            position={POS[s]}
            className={`canvas-handle ${p === 0.5 ? "" : "minor"}`}
            style={
              s === "top" || s === "bottom"
                ? { left: `${p * 100}%` }
                : // Sequence messages leave from and arrive at the lifeline itself, not the box's edge.
                  { top: `${p * 100}%`, ...(node.shape === "lifeline" ? { left: "50%" } : {}) }
            }
          />
        )),
      )}
    </>
  );
}
