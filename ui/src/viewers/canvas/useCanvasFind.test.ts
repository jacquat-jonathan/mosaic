// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { toFlow } from "./canvasModel";
import type { CanvasDoc } from "./jsonCanvas";
import { useCanvasFind } from "./useCanvasFind";

// Two cards say "alpha", one doesn't; the connection between the first two is labelled "alpha" too.
const DOC: CanvasDoc = {
  nodes: [
    { id: "a", type: "text", text: "Alpha one", x: 0, y: 0, width: 200, height: 100 },
    { id: "b", type: "text", text: "Beta", x: 300, y: 0, width: 200, height: 100 },
    { id: "c", type: "text", text: "alpha two", x: 0, y: 300, width: 200, height: 100 },
  ],
  edges: [{ id: "e", fromNode: "a", toNode: "b", label: "alpha link" }],
};

let host: HTMLDivElement;

beforeEach(() => {
  host = document.createElement("div");
  host.tabIndex = -1;
  document.body.append(host);
  // No motion, so each match is brought to the middle at once.
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: true, media: query }));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

function renderFind() {
  const { nodes, edges } = toFlow(DOC, "Board.canvas", () => {});
  const s = {
    nodes,
    edges,
    nodesRef: { current: nodes },
    edgesRef: { current: edges },
    hostRef: { current: host },
    presenting: null,
  };
  const flow = { setCenter: vi.fn(async () => true), getZoom: () => 1 };
  const shownBase = { nodes, edges };
  const hook = renderHook(() => useCanvasFind(s, flow, shownBase));
  return { ...hook, flow, shownBase };
}

test("finds the matching cards in reading order, then the connections, and marks them", () => {
  const { result, shownBase } = renderFind();
  expect(result.current.shown).toBe(shownBase);
  act(() => result.current.setFindQuery("ALPHA"));
  expect(result.current.findHits).toEqual([
    { kind: "node", id: "a" },
    { kind: "node", id: "c" },
    { kind: "edge", id: "e" },
  ]);
  const className = (id: string) =>
    [...result.current.shown.nodes, ...result.current.shown.edges].find((x) => x.id === id)?.className;
  expect(className("a")).toBe("canvas-find-match canvas-find-current");
  expect(className("c")).toBe("canvas-find-match");
  expect(className("e")).toBe("canvas-find-match");
  expect(className("b")).toBeUndefined();
});

test("stepping goes round the matches and brings each to the middle of the view", () => {
  const { result, flow } = renderFind();
  act(() => result.current.setFindQuery("alpha"));
  const step = (by: number) => act(() => result.current.stepFind(by));

  step(1);
  expect(result.current.findAt).toBe(1);
  // The middle of card c.
  expect(flow.setCenter).toHaveBeenLastCalledWith(100, 350, { zoom: 1, duration: 0 });

  step(1);
  expect(result.current.findAt).toBe(2);
  // A connection: halfway between the middles of its cards.
  expect(flow.setCenter).toHaveBeenLastCalledWith(250, 50, { zoom: 1, duration: 0 });

  step(1);
  expect(result.current.findAt).toBe(0);
  expect(flow.setCenter).toHaveBeenLastCalledWith(100, 50, { zoom: 1, duration: 0 });

  step(-1);
  expect(result.current.findAt).toBe(2);
  expect(flow.setCenter).toHaveBeenCalledTimes(4);
});

test("stepping without matches does nothing", () => {
  const { result, flow } = renderFind();
  act(() => result.current.setFindQuery("gamma"));
  expect(result.current.findHits).toEqual([]);
  act(() => result.current.stepFind(1));
  expect(result.current.findAt).toBe(0);
  expect(flow.setCenter).not.toHaveBeenCalled();
});

test("closing Find clears it and gives the keyboard back to the canvas", () => {
  const { result, shownBase } = renderFind();
  act(() => result.current.setFindQuery("alpha"));
  act(() => result.current.stepFind(1));
  act(() => result.current.closeFind());
  expect(result.current.findQuery).toBeNull();
  expect(result.current.findAt).toBe(0);
  expect(result.current.shown).toBe(shownBase);
  expect(document.activeElement).toBe(host);
});
