import { expect, test } from "vitest";
import checks from "../../../../crates/mosaic-core/src/canvas_checks.json";
import colors from "../../../../fixtures/colors.json";
import {
  COLOR_SWATCHES,
  CanvasParseError,
  DEFAULT_CANVAS_FORMAT,
  colorOf,
  rgbOf,
  tintOf,
  detectCanvasFormat,
  parseCanvas,
  serializeCanvas,
} from "./jsonCanvas";

test("round-trips unknown fields with tab indentation", () => {
  const src = serializeCanvas({
    nodes: [{ id: "a", type: "text", x: 0, y: 0, width: 10, height: 10, text: "hi", custom: 1 }],
    edges: [{ id: "e", fromNode: "a", toNode: "a", extra: true }],
    topLevel: "kept",
  });
  expect(src).toContain('\n\t"nodes"');
  expect(serializeCanvas(parseCanvas(src))).toBe(src);
});

test("empty file is an empty canvas; bad JSON is reported, not replaced", () => {
  expect(parseCanvas("")).toEqual({ nodes: [], edges: [] });
  expect(() => parseCanvas("{nope")).toThrow(CanvasParseError);
  expect(() => parseCanvas('{"nodes":[{"id":1}]}')).toThrow(CanvasParseError);
});

test("unknown card types open and survive a round trip", () => {
  const src = serializeCanvas({
    nodes: [{ id: "a", type: "shape", x: 0, y: 0, width: 10, height: 10, shape: "cloud" }],
    edges: [],
  });
  expect(parseCanvas(src).nodes[0].type).toBe("shape");
  expect(serializeCanvas(parseCanvas(src))).toBe(src);
});

test("colours follow the fixture shared with the Rust renderer", () => {
  for (const c of colors.cases) {
    expect(colorOf(c.value) ?? null, c.value).toBe(c.color);
    expect(rgbOf(c.value) ?? null, c.value).toBe(c.rgb);
    expect(tintOf(c.value, "14") ?? null, c.value).toBe(c.rgb && `${c.rgb}14`);
  }
});

test("the editor offers the six presets by key, then the extra swatches as hex", () => {
  expect(COLOR_SWATCHES.slice(0, 6).map((s) => s.value)).toEqual(["1", "2", "3", "4", "5", "6"]);
  for (const s of COLOR_SWATCHES.slice(6)) expect(s.value).toMatch(/^#[0-9a-f]{6}$/);
  for (const s of COLOR_SWATCHES) expect(colorOf(s.value)).toBe(s.hex);
});

test("node geometry is always a finite number", () => {
  const doc = parseCanvas(
    JSON.stringify({
      nodes: [
        { id: "a", type: "text", x: '0" onload="alert(1)', y: "12", width: null, height: "Infinity" },
        { id: "b", type: "text", x: 5, y: 6 },
      ],
    }),
  );
  expect(doc.nodes[0]).toMatchObject({ x: 0, y: 12, width: 0, height: 0 });
  expect(doc.nodes[1]).toEqual({ id: "b", type: "text", x: 5, y: 6 });
});

test("cards and connections that would throw while drawing are refused, so the canvas opens in Source", () => {
  const node = { id: "a", type: "text", x: 0, y: 0, width: 10, height: 10 };
  for (const bad of [
    { nodes: [{ ...node, text: 5 }] },
    { nodes: [{ ...node, type: "file", file: ["x"] }] },
    { nodes: [{ ...node, type: "link", url: {} }] },
    { nodes: [{ ...node, type: "group", label: 1 }] },
    { nodes: [node], edges: [null] },
    { nodes: [node], edges: ["a"] },
    { nodes: [node], edges: [{ id: "e", fromNode: "a" }] },
    { nodes: [node], edges: [{ id: "e", fromNode: "a", toNode: "a", label: 2 }] },
  ])
    expect(() => parseCanvas(JSON.stringify(bad)), JSON.stringify(bad)).toThrow(CanvasParseError);
  expect(parseCanvas(JSON.stringify({ nodes: [{ ...node, text: "ok" }], edges: [] })).nodes).toHaveLength(1);
});

test("the file's own layout is detected and written back", () => {
  const doc = { nodes: [{ id: "a", type: "text", x: 0, y: 0, width: 1, height: 1 }], edges: [], extra: { k: 1 } };
  for (const text of [
    serializeCanvas(doc),
    `${JSON.stringify(doc, null, 2)}\n`,
    JSON.stringify(doc),
    JSON.stringify(doc, null, "\t").replace(/\n/g, "\r\n"),
    '{\n\t"nodes":[\n\t\t{"id":"a","type":"text","x":0,"y":0,"width":1,"height":1}\n\t],\n\t"edges":[],\n\t"extra":{"k":1}\n}\n',
  ])
    expect(serializeCanvas(parseCanvas(text), detectCanvasFormat(text))).toBe(text);
  expect(detectCanvasFormat("")).toEqual(DEFAULT_CANVAS_FORMAT);
});

// Shared with crates/mosaic-core/src/validate.rs: what an agent can't write, the editor doesn't draw.
test("refuses what the write validator refuses and it can't draw, with the same message", () => {
  for (const c of checks.cases) {
    let problem: string | null = null;
    try {
      parseCanvas(JSON.stringify(c.canvas));
    } catch (e) {
      expect(e).toBeInstanceOf(CanvasParseError);
      problem = (e as Error).message;
    }
    // Values the editor still draws with a fallback open as usual.
    expect(problem, JSON.stringify(c.canvas)).toBe("editor" in c ? null : c.problem);
  }
});
