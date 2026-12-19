import { afterEach, expect, test, vi } from "vitest";
import type { LinkGraph } from "../ipc/types";
import { layout } from "./graph";
import type { LayoutAnswer, LayoutRequest } from "./layoutRunner";

afterEach(() => {
  vi.unstubAllGlobals();
});

test("the worker answers a request with the positions the view would compute itself", async () => {
  const names = ["Home", "Ideas", "Plans", "Alone"];
  const graph: LinkGraph = {
    nodes: names.map((id) => ({ id, path: `${id}.md`, title: id, missing: false })),
    edges: [
      { source: "Home", target: "Ideas" },
      { source: "Ideas", target: "Plans" },
    ],
  };
  // The worker's own global scope: it sets `onmessage` there and answers through `postMessage`.
  const sent: { message: LayoutAnswer; transfer: Transferable[] }[] = [];
  const scope = {
    onmessage: null as ((event: { data: LayoutRequest }) => void) | null,
    postMessage: (message: LayoutAnswer, transfer: Transferable[]) => void sent.push({ message, transfer }),
  };
  vi.stubGlobal("self", scope);

  await import("./layout.worker");
  scope.onmessage?.({
    data: { id: 7, nodes: names, edges: graph.edges.map((edge) => [edge.source, edge.target]) },
  });

  expect(sent).toHaveLength(1);
  const { message, transfer } = sent[0];
  // The answer names its request, so a late one can be told from the one wanted.
  expect(message.id).toBe(7);
  // The positions are handed over, not copied.
  expect(transfer).toEqual([message.xy.buffer]);
  const expected = layout(graph);
  expect(message.xy).toHaveLength(names.length * 2);
  names.forEach((id, i) => {
    expect({ x: message.xy[2 * i], y: message.xy[2 * i + 1] }).toEqual(expected.get(id));
  });
  // A note with no links still gets a place of its own.
  expect(new Set(names.map((_, i) => `${message.xy[2 * i]},${message.xy[2 * i + 1]}`)).size).toBe(names.length);
});
