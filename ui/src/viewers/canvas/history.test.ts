import { expect, test } from "vitest";
import { CanvasHistory, HISTORY_LIMIT, canvasClipboard, clipOf, clipText, copyOf } from "./history";
import type { CanvasDoc, CanvasNode } from "./jsonCanvas";

const doc = (text: string): CanvasDoc => ({
  nodes: [{ id: "a", type: "text", text, x: 0, y: 0, width: 100, height: 60 }],
  edges: [],
});

test("undo steps back through changes and redo forward again; a new change drops the redo steps", () => {
  const h = new CanvasHistory();
  h.record(doc("1"));
  h.record(doc("2"));
  expect(h.undo(doc("3"))).toEqual(doc("2"));
  expect(h.undo(doc("2"))).toEqual(doc("1"));
  expect(h.undo(doc("1"))).toBeNull();
  expect(h.redo(doc("1"))).toEqual(doc("2"));
  h.record(doc("2"));
  expect(h.redo(doc("x"))).toBeNull();
});

test("typing in one card is one step, and the history is bounded", () => {
  const h = new CanvasHistory();
  h.record(doc(""), "a");
  h.record(doc("H"), "a");
  h.record(doc("He"), "a");
  expect(h.undo(doc("Hey"))).toEqual(doc(""));
  expect(h.undo(doc(""))).toBeNull();
  for (let i = 0; i < HISTORY_LIMIT + 5; i++) h.record(doc(String(i)));
  let steps = 0;
  for (let d = doc("now"); ; steps++) {
    const back = h.undo(d);
    if (!back) break;
    d = back;
  }
  expect(steps).toBe(HISTORY_LIMIT);
  h.clear();
  expect(h.undo(doc("x"))).toBeNull();
});

test("copies get fresh ids, move by the offset and keep only connections inside the copy", () => {
  const canvas: CanvasDoc = {
    nodes: [
      { id: "a", type: "text", text: "A", x: 0, y: 0, width: 100, height: 60, color: "1" },
      { id: "b", type: "text", text: "B", x: 200, y: 0, width: 100, height: 60 },
      { id: "c", type: "text", text: "C", x: 400, y: 0, width: 100, height: 60 },
    ],
    edges: [
      { id: "ab", fromNode: "a", toNode: "b", label: "uses" },
      { id: "bc", fromNode: "b", toNode: "c" },
    ],
  };
  const clip = clipOf(canvas, new Set(["a", "b"]))!;
  let n = 0;
  const copy = copyOf(clip, { x: 40, y: 40 }, () => `n${n++}`);
  expect(copy.nodes).toEqual([
    { id: "n0", type: "text", text: "A", x: 40, y: 40, width: 100, height: 60, color: "1" },
    { id: "n1", type: "text", text: "B", x: 240, y: 40, width: 100, height: 60 },
  ]);
  expect(copy.edges).toEqual([{ id: "n2", fromNode: "n0", toNode: "n1", label: "uses" }]);
  // The copy is its own: changing it leaves the canvas alone.
  copy.nodes[0].text = "changed";
  expect(canvas.nodes[0].text).toBe("A");
  expect(clipOf(canvas, new Set())).toBeNull();
});

test("the toolbar can tell whether there is a step to undo or redo, and hears of every change", () => {
  const h = new CanvasHistory();
  let heard = 0;
  const stop = h.subscribe(() => heard++);
  expect([h.canUndo, h.canRedo]).toEqual([false, false]);
  h.record(doc("1"));
  expect([h.canUndo, h.canRedo]).toEqual([true, false]);
  h.undo(doc("2"));
  expect([h.canUndo, h.canRedo]).toEqual([false, true]);
  h.redo(doc("1"));
  h.clear();
  expect([h.canUndo, h.canRedo]).toEqual([false, false]);
  expect(heard).toBe(4);
  const version = h.version;
  stop();
  h.record(doc("3"));
  expect(heard).toBe(4);
  expect(h.version).toBeGreaterThan(version);
});

test("a copy of a locked card isn't locked", () => {
  const copy = copyOf(
    { nodes: [{ id: "a", type: "text", text: "A", x: 0, y: 0, width: 10, height: 10, locked: true }], edges: [] },
    { x: 5, y: 5 },
    () => "b",
  );
  expect(copy.nodes[0]).toEqual({ id: "b", type: "text", text: "A", x: 5, y: 5, width: 10, height: 10 });
});

test("a copy leaves the note for the AI on the card it was left on", () => {
  const copy = copyOf(
    { nodes: [{ id: "a", type: "text", text: "A", x: 0, y: 0, width: 10, height: 10, aiNote: "Split it" }], edges: [] },
    { x: 5, y: 5 },
    () => "b",
  );
  expect(copy.nodes[0]).toEqual({ id: "b", type: "text", text: "A", x: 5, y: 5, width: 10, height: 10 });
});

test("copied cards as text, and a new id for each copy", () => {
  const card = (n: Partial<CanvasNode> & { type: string }): CanvasNode => ({
    id: n.type,
    x: 0,
    y: 0,
    width: 1,
    height: 1,
    ...n,
  });
  const clip = {
    nodes: [
      card({ type: "text", text: "Hello" }),
      card({ type: "file", file: "Docs/a.pdf" }),
      card({ type: "link", url: "https://example.com" }),
      card({ type: "group", label: "Group" }),
      card({ type: "text", text: "  " }),
    ],
    edges: [],
  };
  expect(clipText(clip)).toBe("Hello\n\nDocs/a.pdf\n\nhttps://example.com\n\nGroup");
  const first = canvasClipboard.set(clip);
  expect(canvasClipboard.get()).toBe(clip);
  expect(canvasClipboard.id()).toBe(first);
  const second = canvasClipboard.set(clip);
  expect(second).not.toBe(first);
  expect(canvasClipboard.set(null)).toBeNull();
  expect(canvasClipboard.get()).toBeNull();
});

test("dropFuture forgets only the redo steps", () => {
  const h = new CanvasHistory();
  h.record(doc("1"));
  h.record(doc("2"));
  expect(h.undo(doc("3"))).toEqual(doc("2"));
  expect(h.canRedo).toBe(true);
  const version = h.version;
  h.dropFuture();
  expect(h.canRedo).toBe(false);
  expect(h.version).toBe(version + 1);
  expect(h.redo(doc("2"))).toBeNull();
  // Undo still goes back.
  expect(h.undo(doc("2"))).toEqual(doc("1"));
  h.dropFuture();
  // Nothing left to drop: no change to report.
  const after = h.version;
  h.dropFuture();
  expect(h.version).toBe(after);
});
