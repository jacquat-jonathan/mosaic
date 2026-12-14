// @vitest-environment jsdom
import { expect, test } from "vitest";
import { commitDoc, draggedMove, fileStamp, reconcileFlow, toFlow } from "./CanvasEditor";
import { detectCanvasFormat, parseCanvas, serializeCanvas } from "./jsonCanvas";

// Opens a canvas, lets `change` act on the flow as the editor would, and saves it like the editor does.
function save(text: string, change: (flow: ReturnType<typeof toFlow>) => void = () => {}) {
  const doc = parseCanvas(text);
  const flow = toFlow(doc, "Board.canvas", () => {});
  change(flow);
  return serializeCanvas(commitDoc(doc, flow.nodes, flow.edges), detectCanvasFormat(text));
}
const move = (id: string, x: number, y: number) => (flow: ReturnType<typeof toFlow>) => {
  const n = flow.nodes.find((n) => n.id === id)!;
  n.position = { x, y };
};

// As Obsidian writes it: one card or connection per line, tabs, no trailing newline.
const OBSIDIAN = `{
	"nodes":[
		{"id":"a","type":"text","text":"Start","x":-120.5,"y":40.25,"width":250,"height":60},
		{"id":"b","type":"file","file":"Notes/Plan.md","x":300,"y":40,"width":400,"height":400,"color":"4"},
		{"id":"g","type":"group","x":-200,"y":-100,"width":1000,"height":700,"label":"Area"}
	],
	"edges":[
		{"id":"e","fromNode":"a","fromSide":"right","toNode":"b","toSide":"left"}
	]
}`;

test("moving one card in an Obsidian canvas changes only that card's line", () => {
  const out = save(OBSIDIAN, move("b", 340, 60));
  expect(out).toBe(OBSIDIAN.replace('"x":300,"y":40,', '"x":340,"y":60,'));
});

test("an untouched Obsidian canvas saves byte for byte, fractional positions included", () => {
  expect(save(OBSIDIAN)).toBe(OBSIDIAN);
});

// As an agent or another tool writes it: tab-indented fields and a trailing newline.
const EXPANDED = `${JSON.stringify(
  {
    nodes: [
      { id: "l1", type: "text", text: "Client", x: 0, y: 0, width: 160, height: 500, shape: "lifeline" },
      { id: "l2", type: "text", text: "Server", x: 400, y: 0, width: 160, height: 500, shape: "lifeline" },
      { id: "n", type: "text", text: "Note", x: 0, y: 600, width: 200, height: 80 },
    ],
    edges: [
      { id: "m1", fromNode: "l1", toNode: "l2", fromOffset: 0.08, toOffset: 0.08, label: "GET" },
      { id: "m2", fromNode: "l2", toNode: "l1", fromOffset: 0.14, toOffset: 0.14 },
      { id: "m3", fromNode: "l1", toNode: "l2", fromSide: "right", toSide: "left", fromOffset: 0.2, toOffset: 0.2 },
    ],
  },
  null,
  "\t",
)}\n`;

test("moving one card in a tab-indented canvas changes only its position and keeps the newline", () => {
  const out = save(EXPANDED, move("n", 20, 620));
  expect(out).toBe(EXPANDED.replace('"x": 0,\n\t\t\t"y": 600,', '"x": 20,\n\t\t\t"y": 620,'));
  expect(out.endsWith("}\n")).toBe(true);
});

test("connections keep their exact offsets and gain no sides when another card moves", () => {
  const out = save(EXPANDED, move("n", 20, 620));
  expect(JSON.parse(out).edges).toEqual(JSON.parse(EXPANDED).edges);
});

test("each card gets a handle at the exact offset of its connections", () => {
  const flow = toFlow(parseCanvas(EXPANDED), "Board.canvas", () => {});
  const m1 = flow.edges.find((e) => e.id === "m1")!;
  expect(m1.sourceHandle).toBe("right:0.08");
  expect(m1.targetHandle).toBe("left:0.08");
  const l1 = flow.nodes.find((n) => n.id === "l1")!;
  // 0.2 is one of a lifeline's own points (0.1 … 0.9), so it needs no extra handle.
  expect(l1.data.extraHandles?.sort()).toEqual(["right:0.08", "right:0.14"]);
  expect(flow.nodes.find((n) => n.id === "l2")!.data.extraHandles?.sort()).toEqual(["left:0.08", "left:0.14"]);
  expect(flow.nodes.find((n) => n.id === "n")!.data.extraHandles).toBeUndefined();
});

test("a reconnected connection saves its new side and offset", () => {
  const out = save(EXPANDED, (flow) => {
    const m2 = flow.edges.find((e) => e.id === "m2")!;
    m2.sourceHandle = "bottom";
    m2.targetHandle = "top:0.25";
  });
  expect(JSON.parse(out).edges[1]).toEqual({
    id: "m2",
    fromNode: "l2",
    toNode: "l1",
    fromSide: "bottom",
    toSide: "top",
    toOffset: 0.25,
  });
});

test("removing a card's shape, icon or border removes the field from the file", () => {
  const text = serializeCanvas({
    nodes: [
      {
        id: "s",
        type: "text",
        text: "Router",
        x: 0,
        y: 0,
        width: 120,
        height: 110,
        shape: "diamond",
        icon: "server",
        border: "dashed",
        custom: "kept",
      },
    ],
    edges: [],
  });
  const out = save(text, (flow) => {
    const { shape: _s, icon: _i, border: _b, ...rest } = flow.nodes[0].data.node;
    flow.nodes[0].data = { ...flow.nodes[0].data, node: rest };
  });
  const node = JSON.parse(out).nodes[0];
  expect(node).not.toHaveProperty("shape");
  expect(node).not.toHaveProperty("icon");
  expect(node).not.toHaveProperty("border");
  expect(node.custom).toBe("kept");
});

test("a canvas changed on disk is taken into the open flow, keeping selection and untouched cards", () => {
  const before = parseCanvas(OBSIDIAN);
  const open = toFlow(before, "Board.canvas", () => {});
  // What the open editor has: card a selected and measured, the connection selected.
  open.nodes = open.nodes.map((n) =>
    n.id === "a" ? { ...n, selected: true, measured: { width: 250, height: 60 } } : n,
  );
  open.edges = open.edges.map((e) => ({ ...e, selected: true }));
  const untouched = open.nodes.find((n) => n.id === "g")!;
  // An agent rewrites card b's text and adds a card.
  const after = parseCanvas(
    OBSIDIAN.replace('"file":"Notes/Plan.md"', '"file":"Notes/Other.md"').replace(
      '"height":60}',
      '"height":60},\n\t\t{"id":"c","type":"text","text":"New","x":0,"y":300,"width":100,"height":60}',
    ),
  );
  const next = reconcileFlow(
    open,
    toFlow(after, "Board.canvas", () => {}),
  );
  expect(next.nodes.map((n) => n.id)).toEqual(["g", "a", "c", "b"]);
  expect(next.nodes.find((n) => n.id === "g")).toBe(untouched);
  expect(next.nodes.find((n) => n.id === "a")?.selected).toBe(true);
  expect(next.nodes.find((n) => n.id === "b")?.data.node.file).toBe("Notes/Other.md");
  expect(next.edges[0].selected).toBe(true);
  // A card whose size changed on disk takes the new size, not the one measured before.
  const resized = parseCanvas(OBSIDIAN.replace('"width":250,"height":60', '"width":300,"height":90'));
  const grown = reconcileFlow(
    open,
    toFlow(resized, "Board.canvas", () => {}),
  ).nodes.find((n) => n.id === "a");
  expect(grown?.measured).toEqual({ width: 300, height: 90 });
  expect(grown?.selected).toBe(true);
  // A card removed on disk leaves the flow.
  const removed = parseCanvas(OBSIDIAN.replace(/\n\t\t\{"id":"g"[^\n]*/, "").replace('"color":"4"},', '"color":"4"}'));
  expect(
    reconcileFlow(
      open,
      toFlow(removed, "Board.canvas", () => {}),
    ).nodes.map((n) => n.id),
  ).toEqual(["a", "b"]);
});

test("only a dragged card snaps to the others, not one resized from its left or top edge", () => {
  const drag = { id: "a", type: "position" as const, position: { x: 3, y: 4 }, dragging: true };
  expect(draggedMove([drag])).toBe(drag);
  expect(draggedMove([{ ...drag, dragging: false }])).not.toBeNull();
  // What React Flow's resizer sends with the new size: a position without `dragging`.
  expect(draggedMove([{ id: "a", type: "position" as const, position: { x: 3, y: 4 } }])).toBeNull();
  expect(draggedMove([drag, { ...drag, id: "b" }])).toBeNull();
});

test("a file card reads its file again only when that file changes", () => {
  const entry = (path: string, mtime: number, size = 10) => ({ path, mtime, size });
  const before = fileStamp([entry("Notes/Plan.md", 1), entry("Board.canvas", 1)], "Notes/Plan.md");
  // The canvas's own autosave (or any other file) changes nothing for the card.
  expect(fileStamp([entry("Notes/Plan.md", 1), entry("Board.canvas", 2, 99)], "Notes/Plan.md")).toBe(before);
  expect(fileStamp([entry("Notes/Plan.md", 2)], "Notes/Plan.md")).not.toBe(before);
  expect(fileStamp([entry("Notes/Plan.md", 1, 11)], "Notes/Plan.md")).not.toBe(before);
  expect(fileStamp([], "Notes/Plan.md")).toBeNull();
});

test("a locked card can't be dragged or deleted, and the flags never reach the file", () => {
  const text = JSON.stringify({
    nodes: [
      { id: "a", type: "text", text: "A", x: 0, y: 0, width: 100, height: 60, locked: true },
      { id: "b", type: "text", text: "B", x: 200, y: 0, width: 100, height: 60, locked: "yes" },
    ],
    edges: [],
  });
  const flow = toFlow(parseCanvas(text), "Board.canvas", () => {});
  const [a, b] = flow.nodes;
  expect([a.draggable, a.deletable]).toEqual([false, false]);
  // Only `true` locks.
  expect([b.draggable, b.deletable]).toEqual([undefined, undefined]);
  const saved = save(text);
  expect(saved).not.toContain("draggable");
  expect(saved).not.toContain("deletable");
  expect(JSON.parse(saved).nodes[0].locked).toBe(true);
});

test("a card locked or unlocked on disk is taken into the open flow with its new flags", () => {
  const doc = parseCanvas(
    JSON.stringify({ nodes: [{ id: "a", type: "text", text: "A", x: 0, y: 0, width: 100, height: 60 }], edges: [] }),
  );
  const before = toFlow(doc, "Board.canvas", () => {});
  before.nodes[0].selected = true;
  const locked = toFlow({ ...doc, nodes: [{ ...doc.nodes[0], locked: true }] }, "Board.canvas", () => {});
  const next = reconcileFlow(before, locked);
  expect([next.nodes[0].draggable, next.nodes[0].deletable, next.nodes[0].selected]).toEqual([false, false, true]);
  const unlocked = reconcileFlow(
    next,
    toFlow(doc, "Board.canvas", () => {}),
  );
  expect(unlocked.nodes[0].draggable).toBeUndefined();
});
