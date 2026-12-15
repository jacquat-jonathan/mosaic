import { expect, test } from "vitest";
import { canvasToSvg, plainLines } from "./canvasToSvg";
import { ENDS, SHAPES, isEnd, isShape } from "./shapes";
import type { CanvasDoc, CanvasEdge, CanvasNode } from "../viewers/canvas/jsonCanvas";
import renderCases from "../../../crates/mosaic-core/src/canvas_render_cases.json";

test("labels lose Markdown but keep their words", () => {
  expect(plainLines("# Title\n**bold** and [[Note|alias]]\n- item <b>x</b>")).toEqual([
    "Title",
    "bold and alias",
    "• item x",
  ]);
  expect(plainLines("`~/Library/Caches/mosaic/<hash>/` and ~~old~~")).toEqual([
    "~/Library/Caches/mosaic/<hash>/ and old",
  ]);
});

test("draws shapes, groups, connections with arrowheads and escaped labels", () => {
  const svg = canvasToSvg({
    nodes: [
      { id: "g", type: "group", x: -20, y: -20, width: 500, height: 200, label: "Team" },
      { id: "a", type: "text", x: 0, y: 0, width: 160, height: 80, text: "A < B & <script>", shape: "diamond" },
      { id: "b", type: "text", x: 300, y: 0, width: 160, height: 80, text: "B", shape: "cylinder" },
    ],
    edges: [{ id: "e", fromNode: "a", toNode: "b", toEnd: "triangle", label: "uses", line: "dashed" }],
  });
  expect(svg.startsWith("<svg")).toBe(true);
  expect(svg).toContain("A &lt; B &amp;");
  expect(svg).not.toContain("<script>");
  expect(svg).toContain('marker-end="url(#m-triangle-');
  expect(svg).toContain("stroke-dasharray");
  expect(svg).toContain(">Team<");
  expect(svg).toContain(">uses<");
  // viewBox covers everything plus padding.
  expect(svg).toMatch(/viewBox="-60 -60 580 280"/);
});

test("an empty canvas still makes a valid picture", () => {
  expect(canvasToSvg({ nodes: [], edges: [] })).toContain("Empty diagram");
});

test("renders every shape, card kind, route, side, label and arrow end in both themes", () => {
  const shapes: CanvasNode[] = SHAPES.map((shape, index) => ({
    id: `shape-${shape.name}`,
    type: "text",
    x: (index % 8) * 190,
    y: Math.floor(index / 8) * 150,
    width: shape.name === "actor" ? 80 : 160,
    height: shape.name === "lifeline" ? 130 : 100,
    text:
      shape.name === "class"
        ? "**Person**\n---\n- name: String\n---\n+ greet(): void"
        : shape.name === "timing"
          ? "clock: 0 1 0\ndata: idle,active,idle"
          : `# ${shape.name}\n\nA very long line that wraps into more than one line inside this shape`,
    shape: shape.name,
    color: index % 2 ? "1" : "#c04080",
    border: index % 3 === 0 ? "none" : index % 3 === 1 ? "dashed" : "dotted",
    icon: index === 0 ? "star" : undefined,
  }));
  const cards: CanvasNode[] = [
    { id: "file", type: "file", file: "Folder/Note.md", x: 0, y: 900, width: 180, height: 100 },
    { id: "empty-file", type: "file", x: 200, y: 900, width: 180, height: 100 },
    { id: "link", type: "link", url: "https://example.test/?a=1&b=2", x: 400, y: 900, width: 180, height: 100 },
    { id: "empty-link", type: "link", x: 600, y: 900, width: 180, height: 100 },
    {
      id: "card",
      type: "text",
      text: "# Heading\n\n- list\n\n```js\ncode\n```",
      icon: "heart",
      color: "2",
      x: 800,
      y: 900,
      width: 180,
      height: 100,
    },
    { id: "group-label", type: "group", label: "Group & label", x: -20, y: 880, width: 1200, height: 160 },
    { id: "group-empty", type: "group", x: 1200, y: 880, width: 200, height: 160 },
  ];
  const connectable = shapes.filter((node) => node.shape !== "frame").slice(0, ENDS.length + 4);
  const edges: CanvasEdge[] = ENDS.map((end, index) => ({
    id: `edge-${end.name}`,
    fromNode: connectable[index % connectable.length].id,
    toNode: connectable[(index + 1) % connectable.length].id,
    fromSide: (["top", "bottom", "left", "right"] as const)[index % 4],
    toSide: (["bottom", "top", "right", "left"] as const)[index % 4],
    fromOffset: 0.25,
    toOffset: 0.75,
    fromEnd: index % 2 ? end.name : "none",
    toEnd: end.name,
    route: index % 3 === 0 ? "straight" : index % 3 === 1 ? "orthogonal" : undefined,
    line: index % 2 ? "dotted" : "dashed",
    thickness: index + 1,
    color: index % 2 ? "3" : "#336699",
    label: `middle-${index}`,
    fromLabel: `from-${index}`,
    toLabel: `to-${index}`,
  }));
  edges.push(
    { id: "vertical-up", fromNode: connectable.at(-1)!.id, toNode: connectable[0].id },
    { id: "missing", fromNode: "missing", toNode: connectable[0].id, toEnd: "not-an-end" },
  );
  const doc = { nodes: [...cards, ...shapes], edges };
  const light = canvasToSvg(doc);
  const dark = canvasToSvg(doc, true);
  expect(light).toContain("Group &amp; label");
  expect(light).toContain("marker-start");
  expect(light).toContain("marker-end");
  expect(light).toContain("stroke-dasharray");
  expect(light).toContain("Folder/Note.md");
  expect(light).toContain("https://example.test/?a=1&amp;b=2");
  expect(light).not.toContain("not-an-end");
  expect(dark).toContain("#1e1f24");
  const highContrast = canvasToSvg(doc, true, true);
  expect(highContrast).toContain('fill="#000000"');
  expect(highContrast).not.toContain("#1e1f24");
  expect(highContrast).not.toContain("#8a8f9c");
  expect(canvasToSvg(doc, false, true)).toContain('fill="#ffffff"');
});

test("plain text conversion covers aliases, bare links, HTML, blank lines and hard wrapping", () => {
  expect(plainLines("[[Bare]] ![[Target|Alias]] [web](https://x)\n\n<div>HTML</div>\n___")).toEqual([
    "Bare Alias web",
    "",
    "HTML",
    "",
  ]);
  const svg = canvasToSvg({
    nodes: [
      {
        id: "n",
        type: "text",
        x: 0,
        y: 0,
        width: 50,
        height: 42,
        text: "one two three four five six seven eight nine",
      },
    ],
    edges: [],
  });
  expect(svg.match(/<text /g)?.length).toBe(1);
});

test("shape, end and icon names that are inherited object keys are ignored, not drawn", () => {
  for (const name of ["constructor", "toString", "__proto__"]) {
    expect(isShape(name), name).toBe(false);
    expect(isEnd(name), name).toBe(false);
  }
  const nodes: CanvasNode[] = [
    { id: "a", type: "text", x: 0, y: 0, width: 100, height: 60, text: "A", shape: "constructor", icon: "constructor" },
    { id: "b", type: "text", x: 200, y: 0, width: 100, height: 60, text: "B", shape: "toString" },
  ];
  const edges: CanvasEdge[] = [{ id: "e", fromNode: "a", toNode: "b", toEnd: "constructor", fromEnd: "valueOf" }];
  const svg = canvasToSvg({ nodes, edges }, false);
  expect(svg).not.toContain("function");
  expect(svg).not.toContain("[native code]");
});

test("control characters in card text are left out, so the exported SVG stays well-formed XML", () => {
  const svg = canvasToSvg({
    nodes: [{ id: "a", type: "text", x: 0, y: 0, width: 200, height: 80, text: "\u001b[31mFAIL\u001b[0m\fnext\bback" }],
    edges: [],
  });
  // Control characters XML can't hold (everything below U+0020 but tab, line feed and carriage return).
  const xmlInvalid = (c: string) => c < " " && !"\t\n\r".includes(c);
  expect([...svg].some(xmlInvalid)).toBe(false);
  expect(svg).toContain("FAIL");
});

test("text size and alignment come only from the known values", () => {
  const card = (extra: Partial<CanvasNode>): CanvasNode => ({
    id: "a",
    type: "text",
    x: 0,
    y: 0,
    width: 200,
    height: 100,
    text: "Hello",
    ...extra,
  });
  const big = canvasToSvg({ nodes: [card({ textSize: "x-large", textAlign: "right" })], edges: [] });
  expect(big).toContain('font-size="24"');
  expect(big).toContain('text-anchor="end"');
  // Right-aligned text ends the card's left/right padding (16 px) before its edge.
  expect(big).toContain('x="184.0"');
  // A shape is centred unless it says otherwise.
  const shape = canvasToSvg({ nodes: [card({ shape: "rounded", textAlign: "left", textSize: "small" })], edges: [] });
  expect(shape).toContain('font-size="12"');
  expect(shape).not.toContain('text-anchor="middle"');
  // Anything else draws as the default, and never reaches the markup.
  const bogus = canvasToSvg({
    nodes: [card({ textSize: '"><script>', textAlign: '" onload="x' })],
    edges: [],
  });
  expect(bogus).toContain('font-size="14"');
  expect(bogus).not.toContain("script");
  expect(bogus).not.toContain("onload");
});

test("cards are drawn in file order, groups and frames beneath them", () => {
  const svg = canvasToSvg({
    nodes: [
      { id: "b", type: "text", x: 0, y: 0, width: 100, height: 60, text: "Second" },
      { id: "a", type: "text", x: 20, y: 20, width: 100, height: 60, text: "First" },
      { id: "g", type: "group", x: -20, y: -20, width: 300, height: 200, label: "Team" },
    ],
    edges: [],
  });
  expect(svg.indexOf("Team")).toBeLessThan(svg.indexOf("Second"));
  expect(svg.indexOf("Second")).toBeLessThan(svg.indexOf("First"));
});

/** The value of `attr` in the first element that starts with `tag` (e.g. `<text `), like render.rs's test. */
function attrOf(svg: string, tag: string, attr: string): string | undefined {
  const start = svg.indexOf(tag);
  if (start < 0) return undefined;
  const el = svg.slice(start, svg.indexOf(">", start));
  return new RegExp(` ${attr}="([^"]*)"`).exec(el)?.[1];
}

// Shared with crates/mosaic-core/src/render.rs: the exporter places icons and text like the renderer.
test("icons and text sit where the shared cases say", () => {
  const close = (a: number | undefined, b: number) => a !== undefined && Math.abs(a - b) < 1e-9;
  const num = (v: string | undefined) => (v === undefined ? undefined : Number(v));
  for (const c of renderCases.cases) {
    const svg = canvasToSvg(c.canvas as CanvasDoc);
    // The icon is the nested <svg x=…>; the outer one starts `<svg xmlns`.
    const icon = { x: num(attrOf(svg, "<svg x=", "x")), y: num(attrOf(svg, "<svg x=", "y")) };
    if (c.icon === null) expect(icon.x, c.name).toBeUndefined();
    else
      expect(close(icon.x, c.icon.x) && close(icon.y, c.icon.y), `${c.name}: icon at ${JSON.stringify(icon)}`).toBe(
        true,
      );
    const first = {
      x: num(attrOf(svg, "<text ", "x")),
      y: num(attrOf(svg, "<text ", "y")),
      anchor: attrOf(svg, "<text ", "text-anchor") ?? "start",
    };
    expect(
      close(first.x, c.firstLine.x) && close(first.y, c.firstLine.y) && first.anchor === c.firstLine.anchor,
      `${c.name}: first line at ${JSON.stringify(first)}, expected ${JSON.stringify(c.firstLine)}`,
    ).toBe(true);
    if ("texts" in c)
      expect(
        [...svg.matchAll(/<text [^>]*>([^<]*)<\/text>/g)].map((m) => m[1]),
        c.name,
      ).toEqual(c.texts);
  }
});

test("a card can place its text in the middle or at the bottom", () => {
  const at = (extra: Partial<CanvasNode>, height = 100, text = "One\nTwo") => {
    const svg = canvasToSvg({
      nodes: [{ id: "a", type: "text", x: 0, y: 0, width: 200, height, text, ...extra }],
      edges: [],
    });
    return { y: Number(attrOf(svg, "<text ", "y")), lines: svg.match(/<text /g)?.length };
  };
  // Two 19 px lines in a 100 px card with 12 px above and below.
  expect(at({}).y).toBe(25.7);
  expect(at({ verticalAlign: "top" }).y).toBe(25.7);
  expect(at({ verticalAlign: "middle" }).y).toBe(44.7);
  expect(at({ verticalAlign: "bottom" }).y).toBe(63.7);
  // Anything else draws at the default; text that doesn't fit never starts above the padding.
  expect(at({ verticalAlign: "centre" }).y).toBe(25.7);
  expect(at({ verticalAlign: "bottom" }, 60, "1\n2\n3\n4")).toEqual({ y: 25.7, lines: 2 });
});

test("a shape's icon starts below where its outline curves in", () => {
  const svg = (extra: Partial<CanvasNode>) =>
    canvasToSvg({
      nodes: [{ id: "a", type: "text", x: 10, y: 20, width: 150, height: 200, text: "DB", icon: "database", ...extra }],
      edges: [],
    });
  const iconAt = (s: string) => [attrOf(s, "<svg x=", "x"), attrOf(s, "<svg x=", "y")];
  // A cylinder keeps 22 % of its height free above the icon: 0.22 × 200 = 44 > 10.
  const cylinder = svg({ shape: "cylinder" });
  expect(iconAt(cylinder)).toEqual(["68", "64"]);
  // The text starts under it: area from 20 + 44 + 38 = 102, 118 high; one line in its middle.
  expect([attrOf(cylinder, "<text ", "x"), attrOf(cylinder, "<text ", "y")]).toEqual(["85.0", "165.2"]);
  // Plain cards and shapes without an iconTop keep the icon 10 px down.
  expect(iconAt(svg({}))).toEqual(["68", "30"]);
  expect(iconAt(svg({ shape: "rounded" }))).toEqual(["68", "30"]);
});
