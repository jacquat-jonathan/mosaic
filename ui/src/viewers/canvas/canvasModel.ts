// The canvas editor's document model: a canvas file turned into React Flow's cards and connections
// and back, the connection points, the cards the palette adds, and the editor's constants.

import { Position, type Edge, type Node } from "@xyflow/react";
import { BACKGROUND, LABELLESS, SHAPES, isShape } from "../../diagrams/shapes";
import { iconLabel, iconOf } from "../../diagrams/icons";
import type { DiagramEdgeData } from "./DiagramEdge";
import { colorOf, isLocked, type CanvasDoc, type CanvasEdge, type CanvasNode, type Side } from "./jsonCanvas";
import type { PaletteItem } from "./ShapePalette";
import { t } from "../../i18n";

export const TREE_DRAG = "application/x-mosaic-path";
const DEFAULT_EDGE_COLOR = "#8a8f9c";
// Room kept around the cards when fitting the view, per side. React Flow 13 reads a bare number as
// pixels (12 read it as a zoom ratio p, i.e. 50·p/(1+p) % per side), so these are 12's 0.2 and 0.1.
export const FIT_PADDING = "8.333%";
/** How far a duplicated or pasted card lands from the original. */
export const PASTE_OFFSET = 40;
/**
 * How long ⌘V waits for its paste event before the copied cards go in without one, in ms. In the app
 * the event comes back from the menu bar a moment after the key; an image it brings must win.
 */
export const PASTE_FALLBACK_MS = 100;
/** How long after a ⌘V a paste event still counts as that key's (see `keyPaste`), in ms. */
export const PASTE_ECHO_MS = 1000;

/** Typing in a field: the canvas leaves the keys to it. */
export const isTyping = (target: EventTarget | null) =>
  target instanceof HTMLElement &&
  (target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName));
export const PRESENT_PADDING = "4.545%";
export const SIDES: Side[] = ["top", "right", "bottom", "left"];
export const POS: Record<Side, Position> = {
  top: Position.Top,
  right: Position.Right,
  bottom: Position.Bottom,
  left: Position.Left,
};

export type CardData = {
  node: CanvasNode;
  canvasPath: string;
  onText(id: string, text: string): void;
  /** Handles at stored connection points that aren't among the card's usual ones (see `portsOf`). */
  extraHandles?: string[];
  /** Added in this session: an empty text card opens for typing. */
  fresh?: boolean;
};
export type FlowNode = Node<CardData>;

function bestSides(a: CanvasNode, b: CanvasNode): [Side, Side] {
  const dx = b.x + b.width / 2 - (a.x + a.width / 2);
  const dy = b.y + b.height / 2 - (a.y + a.height / 2);
  if (Math.abs(dx) > Math.abs(dy)) return dx > 0 ? ["right", "left"] : ["left", "right"];
  return dy > 0 ? ["bottom", "top"] : ["top", "bottom"];
}

/**
 * Connection points along each side, as fractions of its length. Lifelines and frames get many, so
 * sequence messages can leave and arrive at any height. Stored as `fromOffset` / `toOffset` when the
 * point isn't the middle of the side.
 */
export function portsOf(n: CanvasNode | undefined): number[] {
  return n?.shape === "lifeline" || n?.shape === "frame"
    ? [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9]
    : [0.25, 0.5, 0.75];
}

export const handleId = (side: Side, offset: number) => (offset === 0.5 ? side : `${side}:${offset}`);

export function parseHandle(id: string | null | undefined): { side: Side; offset: number } | null {
  if (!id) return null;
  const [side, offset] = id.split(":");
  return SIDES.includes(side as Side) ? { side: side as Side, offset: offset ? Number(offset) : 0.5 } : null;
}

/**
 * The handle for a stored side and offset, at exactly that offset: a connection an agent placed at
 * 0.08 stays there (the card gets a handle for it, see `extraHandles`) rather than snapping to 0.1.
 */
function handleFor(side: Side, offset: unknown): string {
  return handleId(side, typeof offset === "number" && offset >= 0 && offset <= 1 ? offset : 0.5);
}

/**
 * Connections draw over cards (z 0) and groups / frames (z -1), so a line crossing a card and the
 * arrowhead at a card's border stay visible. Cards are not lifted when selected (see `<ReactFlow>`),
 * so a selected card can't cover them either.
 */
const EDGE_Z = 1;

export function toFlowEdge(e: CanvasEdge, byId: Map<string, CanvasNode>): Edge {
  const from = byId.get(e.fromNode);
  const to = byId.get(e.toNode);
  const [fs, ts] = from && to ? bestSides(from, to) : (["right", "left"] as [Side, Side]);
  const sourceHandle = handleFor(e.fromSide ?? fs, e.fromOffset);
  const targetHandle = handleFor(e.toSide ?? ts, e.toOffset);
  // The handles as loaded: a save rewrites the stored side and offset only when the user reconnects.
  const data: DiagramEdgeData = {
    edge: e,
    color: colorOf(e.color) ?? DEFAULT_EDGE_COLOR,
    loaded: { sourceHandle, targetHandle },
  };
  return {
    id: e.id,
    type: "diagram",
    source: e.fromNode,
    target: e.toNode,
    // React Flow's own name for a connection, in the interface language.
    ariaLabel: t("Edge from {source} to {target}", { source: e.fromNode, target: e.toNode }),
    sourceHandle,
    targetHandle,
    label: e.label,
    zIndex: EDGE_Z,
    data,
  };
}

/** A card showing a network / cloud icon with its name. */
const iconCard = (icon: string): Partial<CanvasNode> & Pick<CanvasNode, "type"> => ({
  type: "text",
  text: iconLabel(icon),
  shape: "rectangle",
  border: "none",
  icon,
  width: 120,
  height: 110,
});

/** A sticker: an emoji (or any short text) drawn large, with no outline. */
const stickerCard = (emoji: string): Partial<CanvasNode> & Pick<CanvasNode, "type"> => {
  const sh = SHAPES.find((x) => x.name === "sticker")!;
  return { type: "text", text: emoji, shape: "sticker", width: sh.width, height: sh.height };
};

/** The card a palette item adds, or null for an item the palette can't have offered. */
export function paletteCard(item: PaletteItem): (Partial<CanvasNode> & Pick<CanvasNode, "type">) | null {
  if ("shape" in item) {
    const sh = SHAPES.find((x) => x.name === item.shape);
    return sh ? { type: "text", text: "", shape: sh.name, width: sh.width, height: sh.height } : null;
  }
  if ("icon" in item) return iconOf(item.icon) ? iconCard(item.icon) : null;
  return typeof item.sticker === "string" && item.sticker.length <= 16 ? stickerCard(item.sticker) : null;
}

/** An arrow's two Board task cards: `to`'s task would wait on `from`'s. */
export type TaskPair = { from: string; to: string; fromCard: CanvasNode; toCard: CanvasNode };

/** The Board tasks of an arrow's ends, when both are task cards of different tasks. */
export function taskPair(from: CanvasNode | undefined, to: CanvasNode | undefined): TaskPair | null {
  const task = (n: CanvasNode | undefined) => (n?.type === "text" && typeof n.task === "string" && n.task) || null;
  const a = task(from);
  const b = task(to);
  return a && b && a !== b && from && to ? { from: a, to: b, fromCard: from, toCard: to } : null;
}

/** A file card for a pasted image: 320 px wide, as tall as the image needs under the card's title. */
export async function cardSizeFor(image: Blob): Promise<{ width: number; height: number }> {
  try {
    const bitmap = await createImageBitmap(image);
    const ratio = bitmap.height / bitmap.width;
    bitmap.close();
    if (!Number.isFinite(ratio) || ratio <= 0) throw new Error("no size");
    // The image is 296 px wide inside the card's padding; the title and padding take about 50 px.
    return { width: 320, height: Math.round(Math.min(560, Math.max(120, 296 * ratio + 50))) };
  } catch {
    return { width: 260, height: 300 };
  }
}

/** Sets an optional field, removing it when the value is the default, so files stay minimal. */
export function withField<T extends object>(item: T, key: string, value: unknown, fallback?: unknown): T {
  const out = { ...item } as Record<string, unknown>;
  if (value === undefined || value === fallback) delete out[key];
  else out[key] = value;
  return out as T;
}

/** A locked card can't be dragged or deleted (React Flow's own flags); unlocked cards leave them unset. */
export const lockFlags = (n: CanvasNode): { draggable?: boolean; deletable?: boolean } =>
  isLocked(n) ? { draggable: false, deletable: false } : { draggable: undefined, deletable: undefined };

export function toFlow(
  doc: CanvasDoc,
  canvasPath: string,
  onText: CardData["onText"],
): { nodes: FlowNode[]; edges: Edge[] } {
  const byId = new Map(doc.nodes.map((n) => [n.id, n]));
  // Groups and frames first so they render beneath their contents.
  const behind = (n: CanvasNode) => n.type === "group" || (isShape(n.shape) && BACKGROUND.has(n.shape));
  const ordered = [...doc.nodes.filter(behind), ...doc.nodes.filter((n) => !behind(n))];
  const edges = doc.edges.filter((e) => byId.has(e.fromNode) && byId.has(e.toNode)).map((e) => toFlowEdge(e, byId));
  const extra = new Map<string, Set<string>>();
  for (const e of edges)
    for (const [id, handle] of [
      [e.source, e.sourceHandle],
      [e.target, e.targetHandle],
    ] as const) {
      const h = parseHandle(handle);
      if (h && !portsOf(byId.get(id)).includes(h.offset)) extra.set(id, (extra.get(id) ?? new Set()).add(handle!));
    }
  return {
    nodes: ordered.map((n) => ({
      id: n.id,
      type: n.type === "group" ? "group-card" : "card",
      position: { x: n.x, y: n.y },
      width: n.width,
      height: n.height,
      zIndex: behind(n) ? -1 : 0,
      ...lockFlags(n),
      data: { node: n, canvasPath, onText, extraHandles: extra.has(n.id) ? [...extra.get(n.id)!] : undefined },
    })),
    edges,
  };
}

/**
 * The flow for a canvas changed on disk, built into the open editor instead of starting over: cards
 * and connections keep their selection, unchanged cards keep their objects (so nothing re-renders),
 * and cards keep the size React Flow measured while their size in the file is the same.
 */
export function reconcileFlow(
  prev: { nodes: FlowNode[]; edges: Edge[] },
  next: { nodes: FlowNode[]; edges: Edge[] },
): { nodes: FlowNode[]; edges: Edge[] } {
  const oldNodes = new Map(prev.nodes.map((n) => [n.id, n]));
  const oldEdges = new Map(prev.edges.map((e) => [e.id, e]));
  const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
  const nodes = next.nodes.map((n) => {
    const o = oldNodes.get(n.id);
    if (!o) return n;
    if (
      same(o.data.node, n.data.node) &&
      same(o.data.extraHandles, n.data.extraHandles) &&
      o.data.canvasPath === n.data.canvasPath &&
      o.position.x === n.position.x &&
      o.position.y === n.position.y
    )
      return o;
    const sized = o.data.node.width === n.data.node.width && o.data.node.height === n.data.node.height;
    return {
      ...n,
      selected: o.selected,
      measured: sized ? o.measured : { width: n.data.node.width, height: n.data.node.height },
    };
  });
  const edges = next.edges.map((e) => {
    const o = oldEdges.get(e.id);
    if (!o) return e;
    return same({ ...o, selected: undefined }, { ...e, selected: undefined }) ? o : { ...e, selected: o.selected };
  });
  return { nodes, edges };
}

/** The one card being dragged by this change, to snap to the others; null for a resize or a group move. */
export function draggedMove<T extends { position?: unknown; dragging?: boolean }>(moves: T[]): T | null {
  return moves.length === 1 && moves[0].position && typeof moves[0].dragging === "boolean" ? moves[0] : null;
}

/** A stored coordinate or size is kept unless it really changed, so untouched cards save byte for byte. */
const keep = (stored: unknown, now: number) =>
  typeof stored === "number" && Math.abs(now - stored) < 0.5 ? stored : Math.round(now);

/**
 * The canvas as it should be saved: each card is its own data (with every field Mosaic doesn't know),
 * and a connection's side and offset change only when the user reconnected it.
 */
/** Cards that grow in the view when their text doesn't fit: text cards and shapes with a label. */
export function growsToFit(n: CanvasNode): boolean {
  if (n.type !== "text" || isLocked(n) || typeof n.task === "string") return false;
  return !isShape(n.shape) || !(LABELLESS.has(n.shape) || n.shape === "sticker" || n.shape === "timing");
}

/**
 * A flow node shown `height` tall. React Flow's measured size is set too: it only measures the card
 * again after the next paint, and a commit before then must not read the old height as a resize.
 */
export function withHeight(n: FlowNode, height: number): FlowNode {
  return { ...n, height, ...(n.measured ? { measured: { ...n.measured, height } } : {}) };
}

/** Flow nodes with the grown heights shown (a grown height the file has caught up with is dropped). */
export function showGrown(nodes: FlowNode[], grown: Map<string, number>): FlowNode[] {
  if (!grown.size) return nodes;
  return nodes.map((n) => {
    const g = grown.get(n.id);
    if (g === undefined) return n;
    if (g <= n.data.node.height) {
      grown.delete(n.id);
      return n;
    }
    return withHeight(n, g);
  });
}

/** `base` (grown heights put back) with only card `id`'s grown height from `next`. */
export function withGrownOf(base: CanvasDoc, next: CanvasDoc, id: string): CanvasDoc {
  const grown = next.nodes.find((n) => n.id === id);
  return grown ? { ...base, nodes: base.nodes.map((n) => (n.id === id ? { ...n, height: grown.height } : n)) } : base;
}

export function commitDoc(prev: CanvasDoc, flowNodes: FlowNode[], flowEdges: Edge[]): CanvasDoc {
  const prevNodes = new Map(prev.nodes.map((n) => [n.id, n]));
  const prevEdges = new Map(prev.edges.map((e) => [e.id, e]));
  const outNodes: CanvasNode[] = [];
  // Keep the original order for existing nodes, then append new ones.
  const flowById = new Map(flowNodes.map((n) => [n.id, n]));
  const ids = [
    ...prev.nodes.map((n) => n.id).filter((id) => flowById.has(id)),
    ...flowNodes.map((n) => n.id).filter((id) => !prevNodes.has(id)),
  ];
  for (const id of ids) {
    const f = flowById.get(id)!;
    // Only the card's own data: a field the user removed (a shape, an icon) stays removed.
    const node = f.data.node;
    const stored = prevNodes.get(id) ?? node;
    outNodes.push({
      ...node,
      x: keep(stored.x, f.position.x),
      y: keep(stored.y, f.position.y),
      width: keep(stored.width, f.measured?.width ?? f.width ?? node.width),
      height: keep(stored.height, f.measured?.height ?? f.height ?? node.height),
    });
  }
  const outEdges: CanvasEdge[] = flowEdges.map((e) => {
    const data = e.data as DiagramEdgeData | undefined;
    const orig = data?.edge ?? prevEdges.get(e.id);
    const out: CanvasEdge = { ...(orig ?? {}), id: e.id, fromNode: e.source, toNode: e.target };
    for (const [handle, loaded, sideKey, offsetKey] of [
      [e.sourceHandle, data?.loaded?.sourceHandle, "fromSide", "fromOffset"],
      [e.targetHandle, data?.loaded?.targetHandle, "toSide", "toOffset"],
    ] as const) {
      if (handle === loaded) continue;
      const h = parseHandle(handle);
      if (!h) continue;
      out[sideKey] = h.side;
      if (h.offset === 0.5) delete out[offsetKey];
      else out[offsetKey] = h.offset;
    }
    if (typeof e.label === "string" && e.label) out.label = e.label;
    else delete out.label;
    return out;
  });
  return { ...prev, nodes: outNodes, edges: outEdges };
}

/** The canvas grid (the background dots): cards snap to it when Snap to grid is on. */
export const GRID: [number, number] = [24, 24];
/** Templates made for a whiteboard, listed first in Insert template. */
export const BOARD_TEMPLATES = ["mind-map", "retrospective", "kanban"];

/** Where a card's text sits when `verticalAlign` isn't set: middle in shapes, top on cards and sticky notes. */
export const defaultVerticalAlign = (n: CanvasNode): "top" | "middle" =>
  isShape(n.shape) && n.shape !== "sticky" ? "middle" : "top";
/** Space above a card's icon: 10px, or more where the shape's outline curves in (`iconTop`). */
export function iconTopOf(shape: string | undefined, height: number): number {
  const draw = isShape(shape) ? SHAPES.find((x) => x.name === shape)?.draw : undefined;
  const top = draw && "iconTop" in draw && typeof draw.iconTop === "number" ? draw.iconTop : 0;
  return Math.max(10, Math.round(top * height));
}

/** What changes when a file card's file does: its time and size, or null when it isn't in the vault. */
export function fileStamp(entries: readonly { path: string; mtime: number; size: number }[], file: string) {
  const entry = entries.find((e) => e.path === file);
  return entry ? `${entry.mtime}:${entry.size}` : null;
}
