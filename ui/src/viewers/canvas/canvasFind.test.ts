import { expect, test } from "vitest";
import { findOnCanvas } from "./canvasFind";
import type { CanvasDoc } from "./jsonCanvas";

const box = { width: 100, height: 50 };

const doc: CanvasDoc = {
  nodes: [
    { id: "late", type: "text", text: "Summer plans", x: 0, y: 300, ...box },
    { id: "right", type: "text", text: "Été à la plage", x: 400, y: 0, ...box },
    { id: "left", type: "text", text: "summer reading", x: 0, y: 0, ...box },
    { id: "g", type: "group", label: "Summer group", x: -50, y: 200, width: 600, height: 400 },
    { id: "f", type: "file", file: "Notes/Summer.md", x: 200, y: 100, ...box },
    { id: "l", type: "link", url: "https://example.com/summer", x: 300, y: 100, ...box },
    { id: "task", type: "text", task: "t1", text: "Old title", x: 0, y: 700, ...box },
    { id: "other", type: "text", text: "Winter", x: 0, y: 800, ...box },
  ],
  edges: [
    { id: "e-low", fromNode: "late", toNode: "task", label: "summer flow" },
    { id: "e-high", fromNode: "left", toNode: "right", label: "Summer link" },
    { id: "e-none", fromNode: "left", toNode: "late" },
    { id: "e-dangling", fromNode: "left", toNode: "gone", label: "summer" },
  ],
};

const ids = (hits: { kind: string; id: string }[]) => hits.map((h) => `${h.kind}:${h.id}`);

test("finds cards in reading order, then connections by their midpoint", () => {
  expect(ids(findOnCanvas(doc, "  SUMMER "))).toEqual([
    "node:left",
    "node:f",
    "node:l",
    "node:g",
    "node:late",
    "edge:e-high",
    "edge:e-low",
  ]);
});

test("ignores case and accents", () => {
  expect(ids(findOnCanvas(doc, "ete a LA"))).toEqual(["node:right"]);
  expect(ids(findOnCanvas(doc, "été"))).toEqual(["node:right"]);
});

test("task cards match their live title, falling back to their text", () => {
  expect(ids(findOnCanvas(doc, "old title"))).toEqual(["node:task"]);
  const titles = new Map([["task", "Ship the release"]]);
  expect(ids(findOnCanvas(doc, "ship", titles))).toEqual(["node:task"]);
  expect(findOnCanvas(doc, "old title", titles)).toEqual([]);
});

test("an empty query finds nothing", () => {
  expect(findOnCanvas(doc, "")).toEqual([]);
  expect(findOnCanvas(doc, "   ")).toEqual([]);
  expect(findOnCanvas(doc, "nowhere")).toEqual([]);
});
