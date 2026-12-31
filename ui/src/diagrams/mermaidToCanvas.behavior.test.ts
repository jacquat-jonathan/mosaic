// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { renderMermaid } = vi.hoisted(() => ({ renderMermaid: vi.fn<(source: string) => Promise<string>>() }));
vi.mock("../editor/render", () => ({ renderMermaid }));

import { classText, flowchartShapes, mermaidToCanvas, parseClassDiagram } from "./mermaidToCanvas";

const svg = (body: string, viewBox = "0 0 400 300") => `<svg viewBox="${viewBox}">${body}</svg>`;

beforeEach(() => {
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    const el = this as Element;
    if (el.tagName.toLowerCase() === "svg") return new DOMRect(10, 20, 400, 300);
    const raw = el.getAttribute("data-box") ?? "20,30,100,50";
    const [x, y, width, height] = raw.split(",").map(Number);
    return new DOMRect(x, y, width, height);
  });
  Object.defineProperties(Element.prototype, {
    getCTM: { configurable: true, value: () => ({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 }) },
    getTotalLength: { configurable: true, value: () => 100 },
    getPointAtLength: {
      configurable: true,
      value(this: Element, length: number) {
        const [x1, y1, x2, y2] = (this.getAttribute("data-points") ?? "30,40,250,180").split(",").map(Number);
        const atEnd = length > 0;
        return {
          x: atEnd ? x2 : x1,
          y: atEnd ? y2 : y1,
          matrixTransform() {
            return this;
          },
        };
      },
    },
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  document.body.innerHTML = "";
});

describe("Mermaid SVG conversion", () => {
  it("converts flowchart clusters, named edges, shapes, styles and labels", async () => {
    renderMermaid.mockResolvedValue(
      // Mermaid 13's markup: names in `data-id` and `data-ast`, line ends as shapes after the line.
      svg(`
        <g class="clusters"><g class="cluster" data-id="Area" data-ast="s:Area" data-box="15,25,300,180"><text>Area</text></g></g>
        <g class="edgePaths">
          <g class="edge flowchart-link edge-thickness-thick edge-pattern-dotted" data-id="L_A_one_B_two_0" data-ast="e:A_one&gt;B_two">
            <path d="M0,0L1,1" /><circle class="marker" /><circle class="marker" />
          </g>
          <g class="edge flowchart-link" data-id="L_Area_B_two_0" data-ast="e:Area&gt;B_two">
            <path d="M0,0L1,1" data-points="30,40,250,180" />
          </g>
        </g>
        <g class="edgeLabels"><g class="edgeLabel" data-id="L_A_one_B_two_0"><text>yes</text></g></g>
        <g class="nodes">
          <g class="node default" data-id="A_one" data-ast="n:A_one" data-box="30,40,80,30"><text>Start</text></g>
          <g class="node default" data-id="B_two" data-ast="n:B_two" data-box="240,160,90,35"><text>Finish</text></g>
          <g class="node"><text>Skip</text></g>
        </g>
      `),
    );
    const doc = await mermaidToCanvas("flowchart LR\nA_one{Start} -->|yes| B_two([Finish])");
    expect(doc.nodes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: "group", label: "Area" }),
        expect.objectContaining({ type: "text", text: "Start", shape: "diamond" }),
        expect.objectContaining({ type: "text", text: "Finish", shape: "pill" }),
      ]),
    );
    expect(doc.edges).toEqual([
      expect.objectContaining({ fromEnd: "circle", toEnd: "circle", line: "dashed", thickness: 4, label: "yes" }),
      // An end that isn't a node goes to the nearest one; a line without a head stays without.
      expect.objectContaining({
        fromNode: doc.nodes.find((n) => n.text === "Start")!.id,
        toNode: doc.nodes.find((n) => n.text === "Finish")!.id,
        toEnd: "none",
      }),
    ]);
    expect(document.body.children).toHaveLength(0);
  });

  it("converts state nodes and joins the start and end marks", async () => {
    renderMermaid.mockResolvedValue(
      svg(`
        <g class="edgePaths">
          <g class="transition" data-id="edge0" data-ast="e:[*]start&gt;Working"><path d="M0,0L1,1" /><path class="marker" /></g>
          <g class="transition" data-id="edge1" data-ast="e:Working&gt;[*]end">
            <path d="M0,0L1,1" /><path class="marker" /><path class="marker" />
          </g>
        </g>
        <g class="nodes">
          <g class="node default" data-id="root_start" data-ast="n:[*]start" data-box="20,30,10,10"></g>
          <g class="node statediagram-state" data-id="Working" data-ast="n:Working" data-box="100,80,120,45"><text>Working</text></g>
          <g class="node default" data-id="root_end" data-ast="n:[*]end" data-box="300,180,10,10"></g>
        </g>
      `),
    );
    const doc = await mermaidToCanvas("stateDiagram-v2\n[*] --> Working\nWorking --> [*]");
    expect(doc.nodes.map((node) => node.shape)).toEqual(["initial", "pill", "final"]);
    expect(doc.nodes[0]).toMatchObject({ width: 30, height: 30 });
    const [start, working, end] = doc.nodes.map((node) => node.id);
    expect(doc.edges.map((edge) => [edge.fromNode, edge.toNode])).toEqual([
      [start, working],
      [working, end],
    ]);
    expect(doc.edges[0].toEnd).toBeUndefined();
    expect(doc.edges[1].fromEnd).toBe("arrow");
  });

  it("converts class diagrams with placed and fallback classes plus every relation decoration", async () => {
    renderMermaid.mockResolvedValue(
      svg(`
        <g class="node default" data-id="Order" data-ast="n:Order" data-box="40,50,120,70"><text>Order</text></g>
        <g class="node"><text>ignored</text></g>
      `),
    );
    const doc = await mermaidToCanvas(`classDiagram
class Order {
  <<entity>>
  -id: Int
  +total() Money
}
class LineItem
class Service
Order "1" *--o "many" LineItem : owns
Order ..|> Service
LineItem --> Service`);
    expect(doc.nodes).toHaveLength(3);
    expect(doc.nodes[0]).toMatchObject({ shape: "class", text: expect.stringContaining("«entity»") });
    expect(doc.nodes[1].x).not.toBe(doc.nodes[0].x);
    expect(doc.edges).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          fromEnd: "diamond",
          toEnd: "diamond-open",
          fromLabel: "1",
          toLabel: "many",
          label: "owns",
        }),
        expect.objectContaining({ line: "dashed", toEnd: "triangle" }),
        expect.objectContaining({ toEnd: "arrow" }),
      ]),
    );
  });

  it("rejects unsupported input and always removes the temporary host after renderer failures", async () => {
    await expect(mermaidToCanvas("sequenceDiagram\nA->>B: hi")).rejects.toThrow("Only flowcharts");
    expect(renderMermaid).not.toHaveBeenCalled();
    renderMermaid.mockResolvedValue("<div>not an svg</div>");
    await expect(mermaidToCanvas("flowchart LR\nA-->B")).rejects.toThrow();
    expect(document.body.children).toHaveLength(0);
  });
});

describe("class and flowchart parsing alternatives", () => {
  it("maps named Mermaid shapes and keeps the first bracket declaration", () => {
    const shapes = flowchartShapes(
      "flowchart LR\nA[one] A((two))\nB@{ shape: cloud }\nC@{ shape: sm-circ }\nD@{ shape: fr-circ }\nE@{ shape: fork }\nF@{ shape: cyl }\nG@{ shape: diam }\nH@{ shape: hex }\nI@{ shape: circle }\nJ@{ shape: unknown }",
    );
    expect(shapes.get("A")).toBe("rectangle");
    expect(Object.fromEntries(shapes)).toMatchObject({
      B: "cloud",
      C: "initial",
      D: "final",
      E: "bar",
      F: "cylinder",
      G: "diamond",
      H: "hexagon",
      I: "ellipse",
    });
    expect(shapes.has("J")).toBe(false);
  });

  it("parses comments, empty members, inline classes, generics and all UML relation ends", () => {
    const parsed = parseClassDiagram(`classDiagram-v2
%% comment
class Box~T~ {}
class Open {

  # value T
  ~ package()
}
<<service>> API
API : +call() Result
Box~T~ <|-- API
API o--* Open
Open <-- Box~T~
Open ..> API : depends`);
    expect(parsed.classes.map((item) => item.name)).toEqual(["Box~T~", "Open", "API"]);
    expect(classText(parsed.classes[0])).toContain("**Box<T>**");
    expect(classText(parsed.classes[1])).toContain("# value T");
    expect(classText(parsed.classes[2])).toContain("«service»");
    expect(parsed.relations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ fromEnd: "triangle", toEnd: "none", dashed: false }),
        expect.objectContaining({ fromEnd: "diamond-open", toEnd: "diamond" }),
        expect.objectContaining({ fromEnd: "arrow", toEnd: "none" }),
        expect.objectContaining({ toEnd: "open", dashed: true, label: "depends" }),
      ]),
    );
  });
});
