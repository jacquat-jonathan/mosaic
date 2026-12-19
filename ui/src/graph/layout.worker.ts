// Lays a graph out off the main thread (see layoutRunner.ts): the same `layout()` the view runs itself
// for small graphs, so the positions are the same either way.

import type { LinkGraph } from "../ipc/types";
import { layout } from "./graph";
import type { LayoutAnswer, LayoutRequest } from "./layoutRunner";

const scope = self as unknown as {
  onmessage: ((event: MessageEvent<LayoutRequest>) => void) | null;
  postMessage(message: LayoutAnswer, transfer: Transferable[]): void;
};

scope.onmessage = ({ data }) => {
  const graph = {
    nodes: data.nodes.map((id) => ({ id })),
    edges: data.edges.map(([source, target]) => ({ source, target })),
  } as LinkGraph;
  const positions = layout(graph);
  const xy = new Float64Array(data.nodes.length * 2);
  data.nodes.forEach((id, i) => {
    const point = positions.get(id);
    xy[2 * i] = point?.x ?? 0;
    xy[2 * i + 1] = point?.y ?? 0;
  });
  scope.postMessage({ id: data.id, xy }, [xy.buffer]);
};
