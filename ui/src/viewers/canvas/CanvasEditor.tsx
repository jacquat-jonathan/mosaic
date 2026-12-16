import { createPortal, flushSync } from "react-dom";
import {
  createContext,
  memo,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type DragEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type CSSProperties,
  type RefObject,
} from "react";
import {
  ReactFlow,
  ReactFlowProvider,
  Background,
  Controls,
  MiniMap,
  Handle,
  Position,
  NodeResizer,
  ConnectionMode,
  ViewportPortal,
  useReactFlow,
  useViewportStore,
  NodeChangeset,
  EdgeChangeset,
  type Node,
  type Edge,
  type Connection,
  type NodeProps,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import {
  Ellipsis,
  ExternalLink,
  FileText,
  KanbanSquare,
  Lock,
  Maximize,
  Network,
  Pipette,
  Plus,
  Redo2,
  Shapes,
  Smile,
  SquareDashed,
  Undo2,
  X,
  Bot,
  ChevronDown,
  ChevronUp,
} from "lucide-react";
import { useWorkspace, type Buffer } from "../../state/workspace";
import { jumpToPdfSubpath } from "../pdfJump";
import { parentOf, useVault } from "../../state/vault";
import { droppedItems, importDropped, isFinderDrag } from "../../actions";
import { vaultPrefs } from "../../state/vaultPreferences";
import { rememberColor, useSettings } from "../../state/settings";
import { useUi, type MenuItem } from "../../state/ui";
import { api, fileUrl, openExternal } from "../../ipc/api";
import { kindOf } from "../../ipc/kinds";
import { resolveLink } from "../../links";
import { offerIfAmbiguous } from "../../linkChoices";
import { handleRenderedLinkClick, renderMarkdown } from "../../markdown";
import { renderBlocksIn } from "../../editor/blocks";
import { CodeEditor } from "../CodeEditor";
import { DocumentToolbar } from "../Toolbar";
import { Button, IconButton, Notice, SegmentedControl } from "../../design-system/components";
import { DesignSystemScope } from "../../views/DesignSystemScope";
import "./canvasControls.css";
import {
  CanvasParseError,
  COLOR_SWATCHES,
  KNOWN_NODE_TYPES,
  colorOf,
  rgbOf,
  tintOf,
  isLocked,
  pageOf,
  textAlignOf,
  verticalAlignOf,
  aiNoteOf,
  textSizeOf,
  TEXT_SIZES,
  newId,
  parseCanvas,
  serializeCanvas,
  detectCanvasFormat,
  type CanvasDoc,
  type CanvasFormat,
  type CanvasEdge,
  type CanvasNode,
  type Side,
} from "./jsonCanvas";
import { useDark } from "../../theme";
import {
  BACKGROUND,
  BORDERS,
  ENDS,
  EdgeMarkers,
  LABELLESS,
  LINES,
  SHAPES,
  SHAPE_GROUPS,
  ShapeOutline,
  borderOf,
  cssShape,
  isShape,
  paperFill,
  type EndName,
  type ShapeName,
} from "../../diagrams/shapes";
import { TaskCard } from "./TaskCard";
import { liveTitles, loadBoardTasks, useBoardTasks, withLiveTitles } from "./taskCards";
import { openBoardTask } from "../../state/boardTask";
import { vaultOperation } from "../../state/vaultSession";
import { PLANNER_STATUSES } from "../../views/planner/plannerModel";
import type { PlannerEpic, PlannerTask } from "../../ipc/types";
import { DiagramEdge, edgeEnds, type DiagramEdgeData } from "./DiagramEdge";
import { canvasFlows, flowsOf, highlight, hoverModeOf, parseFlows, type HoverMode } from "./flowHighlight";
import { findOnCanvas } from "./canvasFind";
import { cardTaskFields, readingOrder } from "./cardTasks";
import { useChat } from "../../state/chat";
import { childPlacement, siblingPlacement } from "./mindMap";
import { align, alignBoxes, distributeBoxes, matchSize, type AlignEdge, type Axis } from "./align";
import { moveCards, reorderNodes } from "./arrange";
import { clickableTasks, toggleTaskAt, useFollowText } from "./cardText";
import { CANVAS_CLIP_TYPE, CanvasHistory, canvasClipboard, clipOf, clipText, copyOf, type CanvasClip } from "./history";
import { autoLayout } from "./layout";
import { SHAPE_DRAG, ShapePalette, type PaletteItem, type PaletteKind } from "./ShapePalette";
import { ICONS, ICON_NAMES, iconLabel, iconOf } from "../../diagrams/icons";
import { canvasToMermaid } from "../../diagrams/canvasToMermaid";
import { exportCanvas } from "../../diagrams/export";
import { treeDragActive, treeDragData } from "../../dragOut";
import { plainLines } from "../../diagrams/canvasToSvg";
import { timingSvg } from "../../diagrams/timing";
import { DIAGRAM_TEMPLATES } from "../../diagrams/templates";
import { errorMessage } from "../../ipc/types";
import type { pdfjs } from "../pdfEngine";
import { openPdf, PdfStale, renderPdfPage } from "../pdfRender";
import { cardDrawZoom } from "../pdfScale";
import { attachmentDir, importPastedImages, pastedImages } from "../paste";
import { takeEpicCanvasRequest, useEpicCanvasRequests } from "../../state/epicCanvas";
import { mergeEpic } from "./epicMerge";

const TREE_DRAG = "application/x-mosaic-path";
const DEFAULT_EDGE_COLOR = "#8a8f9c";
// Room kept around the cards when fitting the view, per side. React Flow 13 reads a bare number as
// pixels (12 read it as a zoom ratio p, i.e. 50·p/(1+p) % per side), so these are 12's 0.2 and 0.1.
const FIT_PADDING = "8.333%";
/** How far a duplicated or pasted card lands from the original. */
const PASTE_OFFSET = 40;
/**
 * How long ⌘V waits for its paste event before the copied cards go in without one, in ms. In the app
 * the event comes back from the menu bar a moment after the key; an image it brings must win.
 */
const PASTE_FALLBACK_MS = 100;
/** How long after a ⌘V a paste event still counts as that key's (see `keyPaste`), in ms. */
const PASTE_ECHO_MS = 1000;

/** Typing in a field: the canvas leaves the keys to it. */
/** The canvas the person used last (clicked or focused), for ⌘Z when nothing has the keyboard. */
let lastCanvas: object | null = null;
const isTyping = (target: EventTarget | null) =>
  target instanceof HTMLElement &&
  (target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName));
const PRESENT_PADDING = "4.545%";
const SIDES: Side[] = ["top", "right", "bottom", "left"];
const POS: Record<Side, Position> = {
  top: Position.Top,
  right: Position.Right,
  bottom: Position.Bottom,
  left: Position.Left,
};

type CardData = {
  node: CanvasNode;
  canvasPath: string;
  onText(id: string, text: string): void;
  /** Handles at stored connection points that aren't among the card's usual ones (see `portsOf`). */
  extraHandles?: string[];
  /** Added in this session: an empty text card opens for typing. */
  fresh?: boolean;
};
type FlowNode = Node<CardData>;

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
function portsOf(n: CanvasNode | undefined): number[] {
  return n?.shape === "lifeline" || n?.shape === "frame"
    ? [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9]
    : [0.25, 0.5, 0.75];
}

const handleId = (side: Side, offset: number) => (offset === 0.5 ? side : `${side}:${offset}`);

function parseHandle(id: string | null | undefined): { side: Side; offset: number } | null {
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

function toFlowEdge(e: CanvasEdge, byId: Map<string, CanvasNode>): Edge {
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
    sourceHandle,
    targetHandle,
    label: e.label,
    zIndex: EDGE_Z,
    data,
  };
}

const EDGE_TYPES = { diagram: DiagramEdge };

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
function paletteCard(item: PaletteItem): (Partial<CanvasNode> & Pick<CanvasNode, "type">) | null {
  if ("shape" in item) {
    const sh = SHAPES.find((x) => x.name === item.shape);
    return sh ? { type: "text", text: "", shape: sh.name, width: sh.width, height: sh.height } : null;
  }
  if ("icon" in item) return iconOf(item.icon) ? iconCard(item.icon) : null;
  return typeof item.sticker === "string" && item.sticker.length <= 16 ? stickerCard(item.sticker) : null;
}

/** An arrow's two Board task cards: `to`'s task would wait on `from`'s. */
type TaskPair = { from: string; to: string; fromCard: CanvasNode; toCard: CanvasNode };

/** The Board tasks of an arrow's ends, when both are task cards of different tasks. */
function taskPair(from: CanvasNode | undefined, to: CanvasNode | undefined): TaskPair | null {
  const task = (n: CanvasNode | undefined) => (n?.type === "text" && typeof n.task === "string" && n.task) || null;
  const a = task(from);
  const b = task(to);
  return a && b && a !== b && from && to ? { from: a, to: b, fromCard: from, toCard: to } : null;
}

/** A file card for a pasted image: 320 px wide, as tall as the image needs under the card's title. */
async function cardSizeFor(image: Blob): Promise<{ width: number; height: number }> {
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

/** A small round swatch of a colour, shown before its name in the Colour menu. */
const swatch = (color: string) => <span className="canvas-color-swatch" style={{ background: color }} />;

/** Sets an optional field, removing it when the value is the default, so files stay minimal. */
function withField<T extends object>(item: T, key: string, value: unknown, fallback?: unknown): T {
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
function withHeight(n: FlowNode, height: number): FlowNode {
  return { ...n, height, ...(n.measured ? { measured: { ...n.measured, height } } : {}) };
}

/** Flow nodes with the grown heights shown (a grown height the file has caught up with is dropped). */
function showGrown(nodes: FlowNode[], grown: Map<string, number>): FlowNode[] {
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

/**
 * What a card tells the editor: its text is taller than the card (it needs to be `needed` px tall),
 * a checkbox in its text was ticked (`setText`), or its PDF page was turned; each change is one step.
 */
const CardActions = createContext<{
  onOverflow(id: string, needed: number): void;
  setText(id: string, text: string): void;
  setPage(id: string, page: number): void;
} | null>(null);

/** `base` (grown heights put back) with only card `id`'s grown height from `next`. */
function withGrownOf(base: CanvasDoc, next: CanvasDoc, id: string): CanvasDoc {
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

export function CanvasEditor({ buffer }: { buffer: Buffer }) {
  const [mode, setMode] = useState<"canvas" | "source">("canvas");
  const [toolsHost, setToolsHost] = useState<HTMLElement | null>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: re-parse on external reloads and view switches; canvas edits already live in flow state
  const parsed = useMemo(() => {
    try {
      const text = buffer.content ?? "";
      return { doc: parseCanvas(text), format: detectCanvasFormat(text), error: null };
    } catch (e) {
      return { doc: null, format: undefined, error: e instanceof CanvasParseError ? e.message : String(e) };
    }
  }, [buffer.version, buffer.path, mode]);

  useEffect(() => {
    if (parsed.error && mode === "canvas") setMode("source");
  }, [parsed.error, mode]);
  const showSource = mode === "source" || !parsed.doc;
  return (
    <div className="viewer">
      <DocumentToolbar label="Canvas controls">
        <SegmentedControl<"canvas" | "source">
          label="Canvas view"
          value={showSource ? "source" : "canvas"}
          onChange={setMode}
          options={[
            { value: "canvas", label: "Canvas" },
            { value: "source", label: "Source" },
          ]}
        />
        {parsed.error && (
          <Notice tone="error">
            Can't display this canvas: {parsed.error}. The file is left untouched — fix it in Source.
          </Notice>
        )}
        <span className="spacer" />
        <span className="document-toolbar-tools" ref={setToolsHost} />
      </DocumentToolbar>
      {showSource ? (
        <CodeEditor buffer={buffer} />
      ) : (
        <ReactFlowProvider>
          <CanvasFlow path={buffer.path} doc={parsed.doc!} format={parsed.format} toolsHost={toolsHost} />
        </ReactFlowProvider>
      )}
    </div>
  );
}

function CanvasFlow({
  path,
  doc: initial,
  format,
  toolsHost,
}: {
  path: string;
  doc: CanvasDoc;
  /** How the file was written; saves keep it (see detectCanvasFormat). */
  format?: CanvasFormat;
  toolsHost: HTMLElement | null;
}) {
  const flow = useReactFlow<FlowNode, Edge>();
  const docRef = useRef<CanvasDoc>(initial);
  const history = useRef(new CanvasHistory()).current;
  useSyncExternalStore(history.subscribe, () => history.version);
  const canUndo = history.canUndo,
    canRedo = history.canRedo;
  /** Board tasks this editor made from cards (Make Board tasks), by id. */
  const madeTasks = useRef(new Set<string>());
  /** Tasks made here that an undo took off the canvas while they stay on the Board: the notice's. */
  const [strayTasks, setStrayTasks] = useState<string[]>([]);
  const [trashingStray, setTrashingStray] = useState(false);
  /** The card the next commit's change was typed in (typing in one card is one undo step). */
  const typingRef = useRef<string | null>(null);
  /**
   * Cards grown in the view so all their text shows (see `onOverflow`), by id: the height shown.
   * Like live task titles, a grown height is saved only with a change the person makes, so opening,
   * copying or undoing never writes the file for this alone.
   */
  const grownRef = useRef(new Map<string, number>());
  /** The card whose text was just typed: its growth joins that typing step (one ⌘Z for both). */
  const lastTypedRef = useRef<string | null>(null);

  /** Cards the person resized in this session: they keep that size, even if their text overflows. */
  const userSizedRef = useRef(new Set<string>());
  /** How many times each card grew for its current text (a cap, so growing can't loop). */
  const growCountRef = useRef(new Map<string, number>());
  const onText = useCallback((id: string, text: string) => {
    typingRef.current = id;
    lastTypedRef.current = id;
    userSizedRef.current.delete(id);
    growCountRef.current.delete(id);
    setNodes((ns) => ns.map((n) => (n.id === id ? { ...n, data: { ...n.data, node: { ...n.data.node, text } } } : n)));
    queueMicrotask(() => commitRef.current());
  }, []);
  const [nodes, setNodes] = useState<FlowNode[]>(() => toFlow(initial, path, onText).nodes);
  const [edges, setEdges] = useState<Edge[]>(() => toFlow(initial, path, onText).edges);
  const nodesRef = useRef(nodes);
  const edgesRef = useRef(edges);
  nodesRef.current = nodes;
  edgesRef.current = edges;
  // The file changed on disk (another app, an agent, Reload): take it into the open canvas, keeping
  // the view, the selection and any card being edited, instead of starting the editor over.
  const loaded = useRef(initial);
  useLayoutEffect(() => {
    if (loaded.current === initial) return;
    loaded.current = initial;
    docRef.current = initial;
    history.clear();
    // Tasks the reloaded canvas shows again are no longer off it.
    const shown = new Set(initial.nodes.map((n) => n.task));
    setStrayTasks((stray) => (stray.some((id) => shown.has(id)) ? stray.filter((id) => !shown.has(id)) : stray));
    // Changed on disk: growth from now on is only shown, never written for this alone.
    lastTypedRef.current = null;
    const next = reconcileFlow({ nodes: nodesRef.current, edges: edgesRef.current }, toFlow(initial, path, onText));
    next.nodes = showGrown(next.nodes, grownRef.current);
    nodesRef.current = next.nodes;
    edgesRef.current = next.edges;
    setNodes(next.nodes);
    setEdges(next.edges);
    setHoverMode(hoverModeOf(initial));
  }, [initial, path, onText, history]);
  const dark = useDark();

  // Presenting: full window, stepping through groups and frames; connections keep flowing.
  const [presenting, setPresenting] = useState<{
    steps: { x: number; y: number; width: number; height: number; label: string }[];
    index: number;
  } | null>(null);
  const hostRef = useRef<HTMLDivElement>(null);

  // Hovering a card animates its connections in their direction of travel and dims the rest: the
  // named flows through it, or else its neighbours or whole paths, as the canvas's `hover` says.
  // A flow picked under More stays lit until it's cleared.
  const [hovered, setHovered] = useState<string | null>(null);
  const [hoverMode, setHoverMode] = useState<HoverMode>(() => hoverModeOf(initial));
  const [pickedFlow, setPickedFlow] = useState<string | null>(null);
  // Find (⌘F): the query (null while the bar is closed) and which match is the current one.
  const [findQuery, setFindQuery] = useState<string | null>(null);
  const [findAt, setFindAt] = useState(0);
  const findHits = useMemo(() => {
    if (!findQuery) return [];
    const doc = {
      nodes: nodes.map((n) => ({ ...n.data.node, x: n.position.x, y: n.position.y })),
      edges: edges.map((e) => (e.data as DiagramEdgeData)?.edge).filter((e): e is CanvasEdge => !!e),
    };
    return findOnCanvas(doc, findQuery, liveTitles(doc.nodes));
  }, [findQuery, nodes, edges]);
  const aiNoteCount = useMemo(() => nodes.filter((n) => aiNoteOf(n.data.node) !== undefined).length, [nodes]);
  const findCurrent = findHits.length ? findHits[Math.min(findAt, findHits.length - 1)] : undefined;
  const shownBase = useMemo(() => {
    if (presenting && !pickedFlow)
      return {
        nodes,
        edges: edges.map((e) => ({ ...e, data: { ...(e.data as DiagramEdgeData), flow: "on" as const } })),
      };
    const lit = highlight(
      edges.map((e) => ({ id: e.id, source: e.source, target: e.target, edge: (e.data as DiagramEdgeData)?.edge })),
      { hovered: presenting ? null : hovered, flow: pickedFlow, mode: hoverMode },
    );
    // Nothing to follow: leave the canvas as it is.
    if (!lit) return { nodes, edges };
    return {
      nodes: nodes.map((n) => (lit.nodes.has(n.id) || n.type === "group-card" ? n : { ...n, className: "node-dim" })),
      edges: edges.map((e) => ({
        ...e,
        data: { ...(e.data as DiagramEdgeData), flow: lit.edges.has(e.id) ? ("on" as const) : ("dim" as const) },
      })),
    };
  }, [hovered, nodes, edges, presenting, hoverMode, pickedFlow]);
  // Find's matches on top of that: marked, the current one more strongly.
  const shown = useMemo(() => {
    if (!findHits.length || presenting || findQuery === null) return shownBase;
    const mark = (kind: "node" | "edge", id: string, className: string | undefined) => {
      const hit = findHits.some((h) => h.kind === kind && h.id === id);
      if (!hit) return className;
      const current = findCurrent?.kind === kind && findCurrent.id === id;
      return [className, "canvas-find-match", current && "canvas-find-current"].filter(Boolean).join(" ");
    };
    return {
      nodes: shownBase.nodes.map((n) => {
        const className = mark("node", n.id, n.className);
        return className === n.className ? n : { ...n, className };
      }),
      edges: shownBase.edges.map((e) => {
        const className = mark("edge", e.id, e.className);
        return className === e.className ? e : { ...e, className };
      }),
    };
  }, [shownBase, findHits, findCurrent, presenting, findQuery]);
  const flowNames = useMemo(
    () => canvasFlows(edges.map((e) => (e.data as DiagramEdgeData)?.edge).filter((e): e is CanvasEdge => !!e)),
    [edges],
  );
  useEffect(() => {
    if (pickedFlow && !flowNames.includes(pickedFlow)) setPickedFlow(null);
  }, [pickedFlow, flowNames]);
  const changeHoverMode = (mode: HoverMode) => {
    setHoverMode(mode);
    docRef.current = withField(docRef.current, "hover", mode, "neighbours");
    queueMicrotask(() => commitRef.current());
  };

  const present = () => {
    const sized = nodesRef.current.map((n) => ({
      ...n.position,
      width: n.measured?.width ?? n.data.node.width,
      height: n.measured?.height ?? n.data.node.height,
      node: n.data.node,
    }));
    const frames = sized.filter((n) => n.node.type === "group" || n.node.shape === "frame");
    // Reading order: rows top to bottom (cards within 40 px count as one row), then left to right.
    frames.sort((a, b) => (Math.abs(a.y - b.y) < 40 ? a.x - b.x : a.y - b.y));
    const all = sized.length
      ? (() => {
          const x = Math.min(...sized.map((n) => n.x));
          const y = Math.min(...sized.map((n) => n.y));
          return {
            x,
            y,
            width: Math.max(...sized.map((n) => n.x + n.width)) - x,
            height: Math.max(...sized.map((n) => n.y + n.height)) - y,
            label: "",
          };
        })()
      : null;
    const steps = frames.length
      ? frames.map((f) => ({
          x: f.x,
          y: f.y,
          width: f.width,
          height: f.height,
          label: f.node.type === "group" ? (f.node.label ?? "") : (plainLines(f.node.text ?? "")[0] ?? ""),
        }))
      : all
        ? [all]
        : [];
    if (!steps.length) return;
    setHovered(null);
    setPresenting({ steps, index: 0 });
    void hostRef.current?.requestFullscreen?.().catch(() => {});
  };

  useEffect(() => {
    if (!presenting) return;
    const step = presenting.steps[presenting.index];
    // Room for the group's label above its box. Fit after the full-window layout has settled, and
    // again whenever the window changes size (entering full screen, resizing).
    // An animated fitBounds gets interrupted by React Flow's re-renders; the move is animated in CSS instead.
    const fit = () =>
      void flow.fitBounds({ ...step, y: step.y - 34, height: step.height + 34 }, { padding: PRESENT_PADDING });
    const t = setTimeout(fit, 60);
    window.addEventListener("resize", fit);
    return () => {
      clearTimeout(t);
      window.removeEventListener("resize", fit);
    };
  }, [presenting, flow]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: the key handler only needs registering when presenting starts or stops
  useEffect(() => {
    if (!presenting) return;
    const onKey = (e: KeyboardEvent) => {
      const go = (d: number) =>
        setPresenting((p) => (p ? { ...p, index: Math.min(p.steps.length - 1, Math.max(0, p.index + d)) } : p));
      if (["ArrowRight", "ArrowDown", "PageDown", " "].includes(e.key)) go(1);
      else if (["ArrowLeft", "ArrowUp", "PageUp"].includes(e.key)) go(-1);
      else if (e.key === "Home") setPresenting((p) => (p ? { ...p, index: 0 } : p));
      else if (e.key === "Escape") setPresenting(null);
      else return;
      e.preventDefault();
      e.stopPropagation();
    };
    // Leaving full screen with the system's own Esc ends the presentation too.
    const onFullscreen = () => !document.fullscreenElement && setPresenting(null);
    window.addEventListener("keydown", onKey, true);
    document.addEventListener("fullscreenchange", onFullscreen);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      document.removeEventListener("fullscreenchange", onFullscreen);
      if (document.fullscreenElement) void document.exitFullscreen().catch(() => {});
    };
  }, [presenting !== null]);
  const markers = useMemo(() => {
    const seen = new Map<string, { end: EndName; color: string }>();
    for (const e of edges) {
      const d = e.data as DiagramEdgeData | undefined;
      if (!d) continue;
      const ends = edgeEnds(d.edge);
      for (const end of [ends.from, ends.to]) if (end !== "none") seen.set(`${end}${d.color}`, { end, color: d.color });
    }
    return [...seen.values()];
  }, [edges]);

  /**
   * Writes the current flow back to JSON Canvas, keeping unknown fields of existing items. `fold`
   * names a card whose grown height is written even when nothing else changed (its text was just
   * edited, and the growth joins that step).
   */
  const commit = useCallback(
    (opts?: { fold?: string }) => {
      const prev = docRef.current;
      let next = commitDoc(prev, nodesRef.current, edgesRef.current);
      // Grown heights don't count as a change: compare with the stored heights put back.
      const grown = grownRef.current;
      let base = next;
      if (grown.size) {
        const stored = new Map(prev.nodes.map((n) => [n.id, n]));
        base = {
          ...next,
          nodes: next.nodes.map((n) => {
            const g = grown.get(n.id);
            const was = stored.get(n.id);
            if (g === undefined || !was) return n;
            // Resized by the person since it grew: that height is theirs.
            if (n.height !== g) {
              grown.delete(n.id);
              return n;
            }
            return { ...n, height: was.height };
          }),
        };
      }
      const changed = serializeCanvas(base, format) !== serializeCanvas(prev, format);
      const fold = opts?.fold !== undefined && grown.has(opts.fold);
      if (!changed && !fold) {
        typingRef.current = null;
        return;
      }
      if (!changed) next = base.nodes === next.nodes ? next : withGrownOf(base, next, opts!.fold!);
      // Task cards take their Board task's current title into the file, but only with a change the
      // person made: opening, copying or undoing never writes the file for this alone.
      const titles = changed ? liveTitles(next.nodes) : new Map<string, string>();
      if (titles.size) {
        next = { ...next, nodes: next.nodes.map((n) => (titles.has(n.id) ? { ...n, text: titles.get(n.id) } : n)) };
        nodesRef.current = nodesRef.current.map((f) =>
          titles.has(f.id) ? { ...f, data: { ...f.data, node: { ...f.data.node, text: titles.get(f.id) } } } : f,
        );
        setNodes(nodesRef.current);
      }
      // What was written isn't grown any more: it is the stored height now.
      for (const n of next.nodes) if (grown.get(n.id) === n.height) grown.delete(n.id);
      history.record(prev, typingRef.current);
      if (typingRef.current === null || typingRef.current !== lastTypedRef.current) lastTypedRef.current = null;
      typingRef.current = null;
      docRef.current = next;
      useWorkspace.getState().edit(path, serializeCanvas(next, format));
    },
    [path, format, history],
  );
  const commitRef = useRef(commit);
  commitRef.current = commit;

  const presentingRef = useRef(false);
  presentingRef.current = !!presenting;
  const showMinimap = useSettings((s) => s.canvasMinimap);
  const snapToGrid = useSettings((s) => s.canvasSnapToGrid);
  const snapRef = useRef(snapToGrid);
  snapRef.current = snapToGrid;

  /**
   * Adds a template's cards (new ids), selected, as one step: to the right of what the canvas
   * already holds (so nothing is covered), or in the middle of the view on an empty canvas.
   */
  const insertTemplate = (content: string) => {
    let doc: CanvasDoc;
    try {
      doc = parseCanvas(content);
    } catch {
      return;
    }
    if (!doc.nodes.length) return;
    const bounds = (nodes: CanvasNode[]) => ({
      left: Math.min(...nodes.map((n) => n.x)),
      top: Math.min(...nodes.map((n) => n.y)),
      right: Math.max(...nodes.map((n) => n.x + n.width)),
      bottom: Math.max(...nodes.map((n) => n.y + n.height)),
    });
    const t = bounds(doc.nodes);
    let offset: { x: number; y: number };
    const existing = docRef.current.nodes;
    if (existing.length) {
      const e = bounds(existing);
      offset = { x: e.right + 120 - t.left, y: e.top - t.top };
    } else {
      const box = hostRef.current?.getBoundingClientRect();
      const centre = box
        ? flow.screenToFlowPosition({ x: box.left + box.width / 2, y: box.top + box.height / 2 })
        : { x: 0, y: 0 };
      offset = { x: centre.x - (t.left + t.right) / 2, y: centre.y - (t.top + t.bottom) / 2 };
    }
    // On the grid, so a snapped canvas stays snapped.
    offset = { x: Math.round(offset.x / GRID[0]) * GRID[0], y: Math.round(offset.y / GRID[1]) * GRID[1] };
    addCopy({ nodes: doc.nodes, edges: doc.edges }, offset);
    // Show what was added (it may be off screen): the copies are the selection now.
    requestAnimationFrame(() => {
      const added = nodesRef.current.filter((n) => n.selected).map((n) => ({ id: n.id }));
      if (added.length) void flow.fitView({ nodes: added, padding: FIT_PADDING, duration: 0 });
    });
  };
  /**
   * A card's text needs the card to be `needed` px tall: grow it in the view (never below its size in the file). The
   * file keeps its size until the person's next change, or right away when the text was just typed
   * (then the growth is part of that typing step). Reporting the same need twice changes nothing.
   */
  const onOverflow = useCallback((id: string, needed: number) => {
    if (presentingRef.current || userSizedRef.current.has(id)) return;
    const count = growCountRef.current.get(id) ?? 0;
    if (count >= 8) return;
    const f = nodesRef.current.find((n) => n.id === id);
    if (!f || !growsToFit(f.data.node)) return;
    const height = f.height ?? f.measured?.height ?? f.data.node.height;
    // Never smaller than the file says; a card that grew may shrink back (its text was edited, or
    // the font arrived after the first measure).
    const grown = Math.max(f.data.node.height, Math.ceil(needed / 4) * 4);
    if (grown === height || (grown < height && !grownRef.current.has(id))) return;
    if (grown === f.data.node.height) {
      grownRef.current.delete(id);
      nodesRef.current = nodesRef.current.map((n) => (n.id === id ? withHeight(n, grown) : n));
      setNodes(nodesRef.current);
      return;
    }
    growCountRef.current.set(id, count + 1);
    grownRef.current.set(id, grown);
    nodesRef.current = nodesRef.current.map((n) => (n.id === id ? withHeight(n, grown) : n));
    setNodes(nodesRef.current);
    if (lastTypedRef.current === id) {
      typingRef.current = id;
      commitRef.current({ fold: id });
    }
  }, []);

  /** Shows and saves `doc` (an undo or redo step, or pasted cards); `select` picks the cards selected after. */
  const showDoc = (doc: CanvasDoc, select?: ReadonlySet<string>) => {
    docRef.current = doc;
    // A new step (undo, redo, a menu action): later growth doesn't join the typing before it.
    lastTypedRef.current = null;
    let next = reconcileFlow({ nodes: nodesRef.current, edges: edgesRef.current }, toFlow(doc, path, onText));
    next = { ...next, nodes: showGrown(next.nodes, grownRef.current) };
    if (select)
      next = {
        nodes: next.nodes.map((n) => (!!n.selected === select.has(n.id) ? n : { ...n, selected: select.has(n.id) })),
        edges: next.edges.map((e) => (e.selected ? { ...e, selected: false } : e)),
      };
    nodesRef.current = next.nodes;
    edgesRef.current = next.edges;
    setNodes(next.nodes);
    setEdges(next.edges);
    setHoverMode(hoverModeOf(doc));
    useWorkspace.getState().edit(path, serializeCanvas(doc, format));
  };

  /**
   * One change to the whole canvas (arrange, lock, layer order, text style): saved, shown, and one
   * step for ⌘Z. The selection stays as it is unless `select` says otherwise.
   */
  const editDoc = (change: (doc: CanvasDoc) => CanvasDoc, select?: ReadonlySet<string>) => {
    commitRef.current();
    const before = docRef.current;
    const changed = change(before);
    if (serializeCanvas(changed, format) === serializeCanvas(before, format)) return;
    // A change the person made, so task cards take their Board task's current title with it (one ⌘Z
    // takes both back). Undo and redo go through showDoc alone and never write titles.
    const next = withLiveTitles(changed);
    history.record(before);
    showDoc(next, select);
  };
  const editDocRef = useRef(editDoc);
  editDocRef.current = editDoc;
  // "Open as canvas" on an epic (state/epicCanvas.ts): the epic's missing task cards and arrows, added
  // as one ⌘Z step, also when this canvas was already open.
  const epicRequest = useEpicCanvasRequests((state) => state.requests[path]);
  useEffect(() => {
    if (!epicRequest) return;
    const request = takeEpicCanvasRequest(path);
    if (!request) return;
    let cards = 0,
      arrows = 0;
    // Nothing is selected after: a canvas full of selected cards looks busy.
    editDocRef.current((doc) => {
      const merge = mergeEpic(doc, request.tasks);
      cards = merge.cards.length;
      arrows = merge.arrows.length;
      return merge.doc;
    }, new Set());
    const count = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;
    useUi.getState().showMessage({
      text:
        cards || arrows
          ? `Added ${[cards ? count(cards, "task card") : "", arrows ? count(arrows, "arrow") : ""].filter(Boolean).join(" and ")} from “${request.epicTitle}”.`
          : request.tasks.length
            ? `Every task of “${request.epicTitle}” is on this canvas already.`
            : `“${request.epicTitle}” has no tasks yet.`,
      tone: "info",
    });
    if (cards)
      requestAnimationFrame(
        () =>
          void flow.fitView({
            padding: FIT_PADDING,
            duration: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? 0 : 200,
          }),
      );
  }, [epicRequest, path, flow]);
  /** Sets one card's field (removed when it equals `fallback`) as one step, for the cards themselves. */
  const setCardField = useCallback(
    (id: string, key: string, value: unknown, fallback?: unknown) =>
      editDocRef.current((doc) => ({
        ...doc,
        nodes: doc.nodes.map((n) => (n.id === id ? withField(n, key, value, fallback) : n)),
      })),
    [],
  );
  const cardActions = useMemo(
    () => ({
      onOverflow,
      setText: (id: string, text: string) => setCardField(id, "text", text),
      setPage: (id: string, page: number) => setCardField(id, "page", page, 1),
    }),
    [onOverflow, setCardField],
  );
  /** Sizes cards to their text, up or down, as one step; they then keep that size like a resize. */
  const fitToText = (ids: string[]) => {
    const heights = new Map<string, number>();
    for (const id of ids) {
      const h = heightForText(hostRef.current, id);
      if (h !== null) heights.set(id, Math.max(40, h));
    }
    if (!heights.size) return;
    for (const id of heights.keys()) {
      userSizedRef.current.add(id);
      grownRef.current.delete(id);
    }
    editDoc((doc) => ({
      ...doc,
      nodes: doc.nodes.map((n) => (heights.has(n.id) ? { ...n, height: heights.get(n.id)! } : n)),
    }));
  };
  /**
   * Makes a Board task of each of the cards `ids` that holds text (its first line is the title, the
   * rest the description), in reading order, in the epic picked; each card then follows its task.
   */
  const makeBoardTasks = async (ids: string[]) => {
    const current = vaultOperation();
    const wanted = new Set(ids);
    const cards = docRef.current.nodes.filter((n) => wanted.has(n.id) && growsToFit(n) && cardTaskFields(n.text ?? ""));
    if (!cards.length) return;
    let epics: PlannerEpic[];
    try {
      epics = await api.plannerEpics(false, false);
    } catch (e) {
      if (current())
        useUi.getState().showMessage({ text: `Couldn't read the Board: ${errorMessage(e)}`, tone: "error" });
      return;
    }
    if (!current() || !open.current) return;
    const create = async (epicId: string | null) => {
      const made = new Map<string, { task: string; text: string | undefined; title: string }>();
      let failure: unknown = null;
      // One at a time, in reading order, so the Board lists them as they read on the canvas.
      for (const card of readingOrder(cards)) {
        const fields = cardTaskFields(card.text ?? "");
        if (!fields) continue;
        try {
          const task = await api.createPlannerTask({
            epic_id: epicId,
            parent_id: null,
            title: fields.title,
            description: fields.description,
            status: "new",
            due_date: null,
            estimate_minutes: null,
          });
          made.set(card.id, { task: task.id, text: card.text, title: task.title });
          madeTasks.current.add(task.id);
        } catch (e) {
          failure = e;
          break;
        }
        if (!current()) return;
      }
      if (!current()) return;
      const root = useVault.getState().vault?.root;
      if (root && made.size) void loadBoardTasks(root);
      const tasks = made.size === 1 ? "1 task" : `${made.size} tasks`;
      if (!open.current) {
        if (made.size) useUi.getState().showMessage({ text: `Created ${tasks} on the Board`, tone: "info" });
        return;
      }
      // Each card that still holds the text it was made from becomes a task card: one ⌘Z step.
      if (made.size)
        editDoc((doc) => ({
          ...doc,
          nodes: doc.nodes.map((n) => {
            const m = made.get(n.id);
            if (!m || n.text !== m.text) return n;
            const {
              shape: _shape,
              icon: _icon,
              textSize: _size,
              textAlign: _align,
              verticalAlign: _valign,
              aiNote: _note,
              ...rest
            } = n;
            grownRef.current.delete(n.id);
            return {
              ...rest,
              text: m.title,
              task: m.task,
              width: Math.max(200, n.width),
              height: Math.max(110, n.height),
            };
          }),
        }));
      useUi.getState().showMessage(
        failure
          ? {
              text: `Created ${tasks}, then couldn't create the next one: ${errorMessage(failure)}`,
              tone: "error",
            }
          : { text: `Created ${tasks} on the Board`, tone: "info" },
      );
    };
    if (!epics.length) {
      void create(null);
      return;
    }
    useUi.getState().openPicker({
      title: cards.length === 1 ? "Make a Board task" : `Make ${cards.length} Board tasks`,
      placeholder: "Search epics…",
      items: [{ id: "", label: "No epic" }, ...epics.map((e) => ({ id: e.id, label: e.title }))],
      hint: "Each card's first line becomes the task's title and the rest its description; the card then follows the task.",
      onPick: (item) => void create(item.id || null),
    });
  };
  /** Asks which page of its PDF a file card shows (1 to the PDF's page count), as one step. */
  const askPage = async (id: string, file: string, current: number) => {
    const ui = useUi.getState();
    const pdf = openPdf(file, fileStamp(useVault.getState().entries, file) ?? "");
    let count: number;
    try {
      count = (await pdf.promise).numPages;
    } catch (e) {
      if (!(e instanceof PdfStale))
        ui.showMessage({ text: `Couldn't open this PDF: ${errorMessage(e)}`, tone: "error" });
      return;
    } finally {
      pdf.release();
    }
    if (!open.current) return;
    const text = await ui.askText({ title: `Show page (1–${count})`, value: String(Math.min(current, count)) });
    if (text === null || !open.current) return;
    const page = /^\s*\d+\s*$/.test(text) ? Number(text) : Number.NaN;
    if (!(page >= 1 && page <= count)) {
      ui.showMessage({ text: `There is no page “${text.trim()}”: this PDF has pages 1 to ${count}.`, tone: "error" });
      return;
    }
    setCardField(id, "page", page, 1);
  };
  /** Asks for the card's note for the AI (blank removes it), as one step. */
  const editAiNote = async (id: string, current: string | undefined) => {
    const text = await useUi.getState().askText({
      title: "Note for the AI",
      value: current ?? "",
      placeholder: "What should the AI change here? E.g. split this service in two",
    });
    if (text === null || !open.current) return;
    setCardsField([id], "aiNote", text.trim() || undefined);
  };
  /** The cards with a note for the AI, in reading order. */
  const aiNoteCards = () => readingOrder(docRef.current.nodes.filter((n) => aiNoteOf(n) !== undefined));
  /** Selects a card and brings it to the middle of the view. */
  const showCard = (id: string) => {
    showDoc(docRef.current, new Set([id]));
    requestAnimationFrame(() => showHit({ kind: "node", id }));
  };
  /** Opens a new chat about this canvas, with a message (not sent) asking to apply its notes. */
  const askAiToApplyNotes = () => {
    commitRef.current();
    const ui = useUi.getState();
    const id = useChat.getState().create([path]);
    useChat.getState().update(id, {
      draft:
        "Apply the notes for the AI on this canvas: each card's `aiNote` says what to change. " +
        "Remove each note from its card once you've acted on it, and tell me about any you couldn't apply.",
    });
    useUi.setState({ destination: "ai", leftSidebar: true, aiSection: "chats" });
    ui.openView("chat", id);
  };
  const aiNotesMenu = (): MenuItem[] => {
    const cards = aiNoteCards();
    const name = (n: CanvasNode) =>
      (n.type === "text" ? n.text : n.type === "group" ? n.label : n.type === "file" ? n.file : n.url)
        ?.replace(/[#*_`>[\]]/g, "")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 48) || "Untitled card";
    return [
      ...cards.map((n) => ({ label: name(n), detail: aiNoteOf(n), action: () => showCard(n.id) })),
      { label: "", separator: true },
      { label: "Ask AI to apply them…", icon: <Bot size={14} />, action: askAiToApplyNotes },
      {
        label: "Remove all notes for AI",
        danger: true,
        action: () =>
          setCardsField(
            cards.map((n) => n.id),
            "aiNote",
            undefined,
          ),
      },
    ];
  };
  /** Sets `key` to `value` on the cards `ids` (removed when it equals `fallback`), as one step. */
  const setCardsField = (ids: Iterable<string>, key: string, value: unknown, fallback?: unknown) => {
    const set = new Set(ids);
    editDoc((doc) => ({
      ...doc,
      nodes: doc.nodes.map((n) => (set.has(n.id) ? withField(n, key, value, fallback) : n)),
    }));
  };

  // The task picker answers after a load: add only if this editor is still open.
  const open = useRef(true);
  useEffect(() => {
    open.current = true;
    return () => {
      open.current = false;
    };
  }, []);
  /** Picks a Board task and adds it as a live card in the middle of the view. */
  const addTaskCard = async () => {
    const current = vaultOperation();
    let tasks: PlannerTask[];
    let epics: Map<string, PlannerEpic>;
    try {
      const [t, e] = await Promise.all([api.plannerTasks(false, false), api.plannerEpics(false, false)]);
      tasks = t;
      epics = new Map(e.map((x) => [x.id, x]));
    } catch (e) {
      if (current())
        useUi.getState().showMessage({ text: `Couldn't read the Board: ${errorMessage(e)}`, tone: "error" });
      return;
    }
    if (!current() || !open.current) return;
    if (!tasks.length) {
      useUi.getState().showMessage({ text: "There are no tasks on the Board yet.", tone: "info" });
      return;
    }
    const status = (t: PlannerTask) => PLANNER_STATUSES.find((s) => s.id === t.status)?.title ?? t.status;
    const byId = new Map(tasks.map((t) => [t.id, t]));
    useUi.getState().openPicker({
      title: "Add a Board task",
      placeholder: "Search tasks…",
      items: tasks.map((t) => ({
        id: t.id,
        // A sub-task says whose it is.
        label: t.parent_id && byId.has(t.parent_id) ? `${byId.get(t.parent_id)!.title} › ${t.title}` : t.title,
        detail: [t.epic_id ? epics.get(t.epic_id)?.title : null, status(t), t.due_date ? `due ${t.due_date}` : null]
          .filter(Boolean)
          .join(" · "),
      })),
      hint: "The card follows the task: its title, status and due date update when the Board changes.",
      onPick: (item) => {
        if (!current() || !open.current) return;
        addNode({ type: "text", text: byId.get(item.id)?.title ?? item.label, task: item.id, width: 260, height: 110 });
      },
    });
  };

  /**
   * Align and Distribute for `cards` (locked cards left out by the caller): disabled with too few.
   * With `refId` (the card right-clicked), also Match size: the others take that card's size.
   */
  const arrangeItems = (cards: CanvasNode[], refId?: string): MenuItem[] => {
    const ids = new Set(cards.map((c) => c.id));
    // Positions from the saved canvas (after the commit in editDoc), so a card just moved counts.
    const boxes = (doc: CanvasDoc) =>
      doc.nodes.filter((n) => ids.has(n.id)).map(({ id, x, y, width, height }) => ({ id, x, y, width, height }));
    const align = (edge: AlignEdge) => () => editDoc((doc) => moveCards(doc, alignBoxes(boxes(doc), edge)));
    const spread = (axis: Axis) => () => editDoc((doc) => moveCards(doc, distributeBoxes(boxes(doc), axis)));
    return [
      {
        label: "Align",
        disabled: cards.length < 2,
        children: [
          { label: "Left edges", action: align("left") },
          { label: "Centres", action: align("center") },
          { label: "Right edges", action: align("right") },
          { label: "", separator: true },
          { label: "Top edges", action: align("top") },
          { label: "Middles", action: align("middle") },
          { label: "Bottom edges", action: align("bottom") },
        ],
      },
      {
        label: "Distribute",
        disabled: cards.length < 3,
        children: [
          { label: "Horizontally", action: spread("horizontal") },
          { label: "Vertically", action: spread("vertical") },
        ],
      },
      ...(refId && ids.has(refId)
        ? [
            {
              label: "Match size",
              disabled: cards.length < 2,
              children: (
                [
                  ["Width of this card", "width"],
                  ["Height of this card", "height"],
                  ["Size of this card", "both"],
                ] as const
              ).map(([label, what]) => ({ label, action: () => matchSizes(boxes, refId, what) })),
            },
          ]
        : []),
    ];
  };
  /** Gives the cards in `boxes` the width and/or height of `refId`, as one step. */
  const matchSizes = (
    boxes: (doc: CanvasDoc) => { id: string; x: number; y: number; width: number; height: number }[],
    refId: string,
    what: "width" | "height" | "both",
  ) =>
    editDoc((doc) => {
      const sizes = new Map(matchSize(boxes(doc), refId, what).map((s) => [s.id, s]));
      if (!sizes.size) return doc;
      for (const id of sizes.keys()) {
        // A size the person chose: the card no longer grows to fit its text.
        userSizedRef.current.add(id);
        grownRef.current.delete(id);
      }
      return {
        ...doc,
        nodes: doc.nodes.map((n) => {
          const s = sizes.get(n.id);
          return s ? { ...n, width: s.width, height: s.height } : n;
        }),
      };
    });

  /** Adds a copy of `clip` (with new ids, moved by `offset`) and selects it. */
  const addCopy = (clip: CanvasClip, offset: { x: number; y: number }) => {
    commitRef.current();
    const before = docRef.current;
    const copy = copyOf(clip, offset);
    history.record(before);
    showDoc(
      withLiveTitles({ ...before, nodes: [...before.nodes, ...copy.nodes], edges: [...before.edges, ...copy.edges] }),
      new Set(copy.nodes.map((n) => n.id)),
    );
  };
  const selectedIds = () => new Set(nodesRef.current.filter((n) => n.selected).map((n) => n.id));
  const duplicate = (ids: ReadonlySet<string>) => {
    commitRef.current();
    const clip = clipOf(docRef.current, ids);
    if (clip) addCopy(clip, { x: PASTE_OFFSET, y: PASTE_OFFSET });
  };
  const pasteCount = useRef(0);
  /** The pointer's last place over the canvas (screen coordinates), for pasted images and menus. */
  const lastPointer = useRef<{ x: number; y: number } | null>(null);
  /** The middle of the canvas on screen. */
  const viewCentre = () => {
    const box = hostRef.current?.getBoundingClientRect();
    return box
      ? { x: box.left + box.width / 2, y: box.top + box.height / 2 }
      : { x: window.innerWidth / 2, y: window.innerHeight / 2 };
  };
  /** Copied cards waiting to go in with ⌘V, unless the paste brings an image (see onCanvasKey). */
  const cardPaste = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(cardPaste.current), []);
  /**
   * The last ⌘V on this canvas (`performance.now()`), whether its paste is done (by its paste event,
   * or by the fallback when none came in time) and whether its paste event has come. In the app an
   * unhandled ⌘V goes to the menu bar and its paste event comes back later, after the fallback may
   * have pasted. A key press has one paste event: a further one (Edit › Paste) is a paste of its own.
   */
  const keyPaste = useRef<{ at: number; done: boolean; heard: boolean } | null>(null);
  /** Keeps the selected cards as the copied ones; null when none are selected. */
  const copyCards = (): CanvasClip | null => {
    commitRef.current();
    const clip = clipOf(docRef.current, selectedIds());
    if (!clip) return null;
    canvasClipboard.set(clip);
    pasteCount.current = 0;
    return clip;
  };
  /**
   * A copy (⌘C or Edit › Copy) on this canvas: the selected cards are copied, and the system
   * clipboard gets their text and a mark saying it holds them, replacing what was there (an older
   * screenshot would otherwise win the next ⌘V).
   */
  const onCopy = (e: ClipboardEvent) => {
    const clip = copyCards();
    if (!clip || !e.clipboardData) return;
    e.preventDefault();
    e.clipboardData.setData("text/plain", clipText(clip));
    e.clipboardData.setData(CANVAS_CLIP_TYPE, canvasClipboard.id() ?? "");
  };
  /** Adds a copy of the copied cards, a little further each time; false when none were copied. */
  const pasteCards = () => {
    const clip = canvasClipboard.get();
    if (!clip) return false;
    pasteCount.current += 1;
    addCopy(clip, { x: PASTE_OFFSET * pasteCount.current, y: PASTE_OFFSET * pasteCount.current });
    return true;
  };
  /**
   * A paste on this canvas. A clipboard a canvas copy wrote (see onCopy) brings the copied cards.
   * Images on the clipboard (a screenshot, an image copied elsewhere) are saved where dropped files
   * go, then become one file card each where the pointer is (else the middle of the view), fanned
   * out, as one step. Without either, the copied cards go in. A ⌘V pastes once: a second paste event
   * for the same key press (see keyPaste) adds nothing more, unless it brings an image.
   */
  const onPaste = (e: ClipboardEvent) => {
    const data = e.clipboardData;
    const copied = !!data && [...data.types].includes(CANVAS_CLIP_TYPE);
    const images = copied ? [] : pastedImages(data);
    const waiting = cardPaste.current !== undefined;
    window.clearTimeout(cardPaste.current);
    cardPaste.current = undefined;
    const key = keyPaste.current;
    const fromKey = !!key && !key.heard && performance.now() - key.at < PASTE_ECHO_MS;
    if (fromKey) key.heard = true;
    if (fromKey && key.done && !images.length) {
      // This key press has pasted already (its fallback, or an earlier paste event).
      e.preventDefault();
      return;
    }
    if (fromKey) key.done = true;
    if (copied && pasteCards()) e.preventDefault();
    else if (images.length) {
      e.preventDefault();
      void pasteImages(images, flow.screenToFlowPosition(lastPointer.current ?? viewCentre()));
    } else if (pasteCards() || waiting) e.preventDefault();
  };
  const pasteImages = async (images: File[], at: { x: number; y: number }) => {
    const current = vaultOperation();
    let paths: string[];
    let sizes: { width: number; height: number }[];
    try {
      [paths, sizes] = await Promise.all([
        importPastedImages(images, attachmentDir(path)),
        Promise.all(images.map(cardSizeFor)),
      ]);
    } catch (e) {
      if (current())
        useUi.getState().showMessage({ text: `Couldn't save the pasted image: ${errorMessage(e)}`, tone: "error" });
      return;
    }
    if (!current()) return;
    // The cards find their files in the vault's list.
    await useVault.getState().refresh();
    if (!current() || !open.current) return;
    const cards: CanvasNode[] = paths.map((file, i) => ({
      id: newId(),
      type: "file",
      file,
      x: Math.round(at.x - sizes[i].width / 2 + i * PASTE_OFFSET),
      y: Math.round(at.y - sizes[i].height / 2 + i * PASTE_OFFSET),
      ...sizes[i],
    }));
    editDoc((doc) => ({ ...doc, nodes: [...doc.nodes, ...cards] }), new Set(cards.map((c) => c.id)));
  };

  /**
   * After an undo or redo from `before` to `after`: an undo that takes the cards of tasks made here
   * off the canvas says those tasks are still on the Board (undo changes only the canvas), and the
   * notice forgets each task a card shows again.
   */
  const noticeStrayTasks = (before: CanvasDoc, after: CanvasDoc, undone: boolean) => {
    const shown = (doc: CanvasDoc) => new Set(doc.nodes.flatMap((n) => (typeof n.task === "string" ? [n.task] : [])));
    const now = shown(after);
    const was = shown(before);
    const gone = undone ? [...madeTasks.current].filter((id) => was.has(id) && !now.has(id)) : [];
    setStrayTasks((stray) => {
      const next = [...new Set([...stray, ...gone])].filter((id) => !now.has(id));
      return next.length === stray.length && next.every((id, i) => id === stray[i]) ? stray : next;
    });
  };
  const undoStep = () => {
    commitRef.current();
    const before = docRef.current;
    const doc = history.undo(before);
    if (!doc) return;
    showDoc(doc);
    noticeStrayTasks(before, doc, true);
  };
  const redoStep = () => {
    commitRef.current();
    const before = docRef.current;
    const doc = history.redo(before);
    if (!doc) return;
    showDoc(doc);
    noticeStrayTasks(before, doc, false);
  };
  /**
   * Moves the tasks of the notice to the Board's trash (archiving them first, as the Board does),
   * where they can be restored. Redo would bring back cards of tasks in the trash: it is forgotten,
   * as after any other change.
   */
  const trashStrayTasks = async () => {
    // Not a task a card shows again (the file changed on disk meanwhile, say).
    const shown = new Set(docRef.current.nodes.map((n) => n.task));
    const ids = strayTasks.filter((id) => !shown.has(id));
    const current = vaultOperation();
    const moved: string[] = [];
    let failure: unknown = null;
    setTrashingStray(true);
    try {
      const tasks = new Map((await api.plannerTasks(true, true)).map((t) => [t.id, t]));
      for (const id of ids) {
        let task = tasks.get(id);
        if (task && !task.trashed_at) {
          if (!task.archived_at) task = await api.archivePlannerTask(task.id, task.revision);
          await api.trashPlannerTask(task.id, task.revision);
        }
        moved.push(id);
      }
    } catch (e) {
      failure = e;
    } finally {
      if (open.current) setTrashingStray(false);
    }
    if (!current()) return;
    const root = useVault.getState().vault?.root;
    if (root) void loadBoardTasks(root);
    for (const id of moved) madeTasks.current.delete(id);
    if (moved.length) history.dropFuture();
    if (open.current) setStrayTasks((stray) => stray.filter((id) => !moved.includes(id) && !shown.has(id)));
    const tasks = moved.length === 1 ? "1 task" : `${moved.length} tasks`;
    useUi
      .getState()
      .showMessage(
        failure
          ? { text: `Couldn't move the tasks to the Board's trash: ${errorMessage(failure)}`, tone: "error" }
          : { text: `Moved ${tasks} to the Board's trash: restore them from Deleted on the Board`, tone: "info" },
      );
  };
  /** ⌘Z / Ctrl+Z, ⇧⌘Z / Ctrl+Shift+Z and ⌘Y / Ctrl+Y; true when the key was one of them. */
  const undoKey = (
    e: Pick<KeyboardEvent, "metaKey" | "ctrlKey" | "altKey" | "shiftKey" | "key" | "preventDefault">,
  ) => {
    if (!(e.metaKey || e.ctrlKey) || e.altKey) return false;
    const key = e.key.toLowerCase();
    if (key !== "z" && key !== "y") return false;
    // Handled here: the menu bar's Edit › Undo mustn't also act on the page.
    e.preventDefault();
    if (key === "z" && !e.shiftKey) undoStep();
    else redoStep();
    return true;
  };
  // Undo and redo also work when nothing has the keyboard (after a menu or dialog closes, or a focused
  // card was deleted), for the canvas used last, as long as it is on screen.
  const undoKeyRef = useRef(undoKey);
  undoKeyRef.current = undoKey;
  const openFindRef = useRef(() => {});
  const self = useRef({}).current;
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (lastCanvas !== self || e.defaultPrevented || presentingRef.current) return;
      const active = document.activeElement;
      if (active && active !== document.body) return;
      if (!hostRef.current?.getClientRects().length) return;
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "f") {
        e.preventDefault();
        openFindRef.current();
        return;
      }
      undoKeyRef.current(e);
    };
    window.addEventListener("keydown", key);
    return () => {
      window.removeEventListener("keydown", key);
      if (lastCanvas === self) lastCanvas = null;
    };
  }, [self]);
  // Paste (⌘V or Edit › Paste) and copy on this canvas: while it has the focus, or nothing has and it
  // was used last. WebKit sends the paste to the page's body when the focus isn't in a text field, and
  // enables Paste only if a `beforepaste` is cancelled, so both are heard on the document.
  const onPasteRef = useRef(onPaste);
  onPasteRef.current = onPaste;
  const onCopyRef = useRef(onCopy);
  onCopyRef.current = onCopy;
  useEffect(() => {
    const ours = (e: Event) => {
      if (e.defaultPrevented || presentingRef.current) return false;
      const host = hostRef.current;
      const active = document.activeElement;
      if (!host?.getClientRects().length || isTyping(e.target) || isTyping(active)) return false;
      if (active && host.contains(active)) return true;
      return lastCanvas === self && (!active || active === document.body);
    };
    const before = (e: Event) => {
      if (ours(e)) e.preventDefault();
    };
    const paste = (e: Event) => {
      if (ours(e)) onPasteRef.current(e as ClipboardEvent);
    };
    // Copy likewise: WebKit enables Copy without a text selection only if `beforecopy` is cancelled.
    // Text chosen outside the canvas is copied as text.
    const copiesCards = (e: Event) => {
      if (!ours(e)) return false;
      const chosen = document.getSelection();
      return !chosen || chosen.isCollapsed || !!hostRef.current?.contains(chosen.anchorNode);
    };
    const beforeCopy = (e: Event) => {
      if (copiesCards(e) && nodesRef.current.some((n) => n.selected)) e.preventDefault();
    };
    const copy = (e: Event) => {
      if (copiesCards(e)) onCopyRef.current(e as ClipboardEvent);
    };
    document.addEventListener("beforepaste", before);
    document.addEventListener("paste", paste);
    document.addEventListener("beforecopy", beforeCopy);
    document.addEventListener("copy", copy);
    return () => {
      document.removeEventListener("beforepaste", before);
      document.removeEventListener("paste", paste);
      document.removeEventListener("beforecopy", beforeCopy);
      document.removeEventListener("copy", copy);
    };
  }, [self]);
  // Keys work only while the canvas has the focus (a card, a connection, the canvas itself or its
  // toolbar, whose events reach the canvas through the portal), never while typing in a card or
  // anywhere else in the window.
  const findInput = useRef<HTMLInputElement>(null);
  /** Opens Find (or selects its text when it is open already). */
  const openFind = () => {
    setFindQuery((q) => q ?? "");
    requestAnimationFrame(() => {
      findInput.current?.focus();
      findInput.current?.select();
    });
  };
  const closeFind = () => {
    setFindQuery(null);
    setFindAt(0);
    hostRef.current?.focus({ preventScroll: true });
  };
  /** Brings a match to the middle of the view, close enough to read. */
  const showHit = (hit: { kind: "node" | "edge"; id: string } | undefined) => {
    if (!hit) return;
    const centre = (id: string) => {
      const n = nodesRef.current.find((x) => x.id === id);
      if (!n) return null;
      const w = n.measured?.width ?? n.data.node.width;
      const h = n.measured?.height ?? n.data.node.height;
      return { x: n.position.x + w / 2, y: n.position.y + h / 2 };
    };
    let at = hit.kind === "node" ? centre(hit.id) : null;
    if (hit.kind === "edge") {
      const e = edgesRef.current.find((x) => x.id === hit.id);
      const a = e && centre(e.source);
      const b = e && centre(e.target);
      if (a && b) at = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
    }
    if (!at) return;
    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    void flow.setCenter(at.x, at.y, { zoom: Math.max(flow.getZoom(), 0.8), duration: reduce ? 0 : 200 });
  };
  const stepFind = (by: number) => {
    if (!findHits.length) return;
    const next = (Math.min(findAt, findHits.length - 1) + by + findHits.length) % findHits.length;
    setFindAt(next);
    showHit(findHits[next]);
  };

  /**
   * Mind-map keys: Tab adds a child to the right of the selected card, Enter a sibling below it,
   * connected like the cards around it, then opens it for typing. One step for ⌘Z.
   */
  const addMindMapCard = (id: string, kind: "child" | "sibling") => {
    const nid = newId();
    const eid = newId();
    let added: CanvasNode | undefined;
    editDoc(
      (doc) => {
        if (!doc.nodes.some((n) => n.id === id)) return doc;
        const placed = kind === "child" ? childPlacement(doc, id, nid, eid) : siblingPlacement(doc, id, nid, eid);
        added = placed.node;
        return {
          ...doc,
          nodes: [...doc.nodes, placed.node],
          edges: placed.edge ? [...doc.edges, placed.edge] : doc.edges,
        };
      },
      new Set([nid]),
    );
    if (!added) return;
    // Open for typing, like a card added with the toolbar.
    nodesRef.current = nodesRef.current.map((n) => (n.id === nid ? { ...n, data: { ...n.data, fresh: true } } : n));
    setNodes(nodesRef.current);
    // Keep it in view.
    const box = hostRef.current?.getBoundingClientRect();
    const corner = flow.flowToScreenPosition({ x: added.x + added.width, y: added.y + added.height });
    const origin = flow.flowToScreenPosition({ x: added.x, y: added.y });
    if (box && (origin.x < box.left || origin.y < box.top || corner.x > box.right || corner.y > box.bottom))
      void flow.setCenter(added.x + added.width / 2, added.y + added.height / 2, { zoom: flow.getZoom(), duration: 0 });
  };
  /** Tab and Enter count for the mind map only on the canvas or a card, not on a button or field. */
  const onCanvasOrCard = (target: EventTarget) =>
    target === hostRef.current ||
    (target instanceof HTMLElement &&
      (target.classList.contains("react-flow__pane") || target.classList.contains("react-flow__node")));

  openFindRef.current = openFind;
  const onCanvasKey = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (presenting || isTyping(e.target)) return;
    const mod = e.metaKey || e.ctrlKey;
    const key = e.key.toLowerCase();
    if (!mod && (e.key === "Backspace" || e.key === "Delete")) {
      const nodes = nodesRef.current.filter((n) => n.selected);
      const edges = edgesRef.current.filter((x) => x.selected);
      if (!nodes.length && !edges.length) return;
      // The focused card is about to go: keep the keyboard on the canvas for ⌘Z.
      hostRef.current?.focus({ preventScroll: true });
      void flow.deleteElements({ nodes, edges });
    } else if (undoKey(e)) {
      return;
    } else if (mod && key === "c") {
      // The cards are copied now; the key isn't cancelled, so the copy event that follows (see
      // onCopy) puts them on the system clipboard too.
      if (!copyCards()) return;
      e.stopPropagation();
      return;
    } else if (mod && key === "v") {
      // The paste event that follows brings what the system clipboard holds (see onPaste): copied
      // cards, or an image. So the key's paste isn't cancelled here.
      const press = { at: performance.now(), done: false, heard: false };
      keyPaste.current = press;
      window.clearTimeout(cardPaste.current);
      cardPaste.current = undefined;
      if (!canvasClipboard.get()) return;
      // No paste event came in time (the system had nothing to paste): the cards go in all the same.
      cardPaste.current = window.setTimeout(() => {
        cardPaste.current = undefined;
        if (press.done || !open.current) return;
        press.done = true;
        pasteCards();
      }, PASTE_FALLBACK_MS);
      return;
    } else if (mod && key === "d") {
      duplicate(selectedIds());
    } else if (mod && !e.shiftKey && !e.altKey && key === "f") {
      openFind();
    } else if (!mod && !e.shiftKey && !e.altKey && (e.key === "Tab" || e.key === "Enter") && onCanvasOrCard(e.target)) {
      const selected = nodesRef.current.filter((n) => n.selected);
      const card = selected.length === 1 ? selected[0].data.node : undefined;
      if (card?.type !== "text" || card.task || edgesRef.current.some((x) => x.selected)) return;
      addMindMapCard(card.id, e.key === "Tab" ? "child" : "sibling");
    } else return;
    e.preventDefault();
    e.stopPropagation();
  };

  // Dragging a group carries the cards inside it, like Obsidian.
  const groupDrag = useRef<{
    id: string;
    start: { x: number; y: number };
    members: Map<string, { x: number; y: number }>;
  } | null>(null);

  // Alignment guides while one card is dragged (not a group carrying its cards, not a multi-selection).
  const [guides, setGuides] = useState<{ x?: number; y?: number }>({});

  const onNodesChange = useCallback((changes: NodeChangeset<FlowNode>) => {
    // getByType returns the changeset's own change objects, so snapping `drag.position` below
    // changes what applyTo() applies.
    const moves = changes.getByType("position");
    // The drag's last change (dragging: false) carries a position too: snap it as well, or it undoes the snap.
    // Resizing from the left or top edge moves the card too, without `dragging`: that isn't snapped,
    // or the edge that should stay put would jump.
    const drag = draggedMove(moves);
    // Snapping to the grid replaces the alignment guides (they would pull cards off the grid).
    if (drag?.position && !groupDrag.current && !snapRef.current) {
      const size = (n: FlowNode) => ({
        width: n.measured?.width ?? n.data.node.width,
        height: n.measured?.height ?? n.data.node.height,
      });
      const me = nodesRef.current.find((n) => n.id === drag.id);
      if (me) {
        const others = nodesRef.current
          .filter((n) => n.id !== drag.id && n.type !== "group-card")
          .map((n) => ({ ...n.position, ...size(n) }));
        const a = align({ ...drag.position, ...size(me) }, others);
        drag.position = { x: a.x, y: a.y };
        setGuides(drag.dragging ? { x: a.guideX, y: a.guideY } : {});
      }
    } else if (moves.length) setGuides({});
    setNodes((ns) => {
      let next = changes.applyTo(ns);
      const g = groupDrag.current;
      if (g) {
        const group = next.find((n) => n.id === g.id);
        if (group) {
          const dx = group.position.x - g.start.x;
          const dy = group.position.y - g.start.y;
          next = next.map((n) => {
            const p = g.members.get(n.id);
            return p ? { ...n, position: { x: p.x + dx, y: p.y + dy } } : n;
          });
        }
      }
      return next;
    });
    // A card the person resizes keeps the size they give it, even if its text then overflows.
    for (const c of changes.getByType("dimensions"))
      if (typeof c.resizing === "boolean") userSizedRef.current.add(c.id);
    const removes = changes.getByType("remove");
    const done =
      removes.length > 0 ||
      moves.some((c) => c.dragging === false) ||
      changes.getByType("dimensions").some((c) => c.resizing === false);
    if (done) {
      if (removes.length) {
        const removed = new Set(removes.map((c) => c.id));
        setEdges((es) => es.filter((e) => !removed.has(e.source) && !removed.has(e.target)));
      }
      queueMicrotask(() => commitRef.current());
    }
  }, []);

  const onEdgesChange = useCallback((changes: EdgeChangeset<Edge>) => {
    setEdges((es) => changes.applyTo(es));
    if (changes.getByType("remove").length) queueMicrotask(() => commitRef.current());
  }, []);

  /** A Board task's title as the cards show it (the live title, else the one the card stored). */
  const taskTitle = (task: string, card: CanvasNode | undefined) =>
    useBoardTasks.getState().tasks.get(task)?.title ?? (card?.text?.trim() || "Board task");
  /**
   * Makes the task `pair.to` wait on `pair.from` on the Board (`wait` false: stops it waiting), and
   * says so. Only these menu items change the Board: deleting the arrow, undo and redo never do.
   */
  const changeDependency = async (pair: TaskPair, wait: boolean) => {
    const current = vaultOperation();
    const waiter = taskTitle(pair.to, pair.toCard);
    const blocker = taskTitle(pair.from, pair.fromCard);
    try {
      if (wait) await api.plannerAddTaskDependency(pair.to, pair.from);
      else await api.plannerRemoveTaskDependency(pair.to, pair.from);
    } catch (e) {
      if (current())
        useUi.getState().showMessage({
          text: `${wait ? `Couldn't make “${waiter}” wait on` : `Couldn't stop “${waiter}” waiting on`} “${blocker}”: ${errorMessage(e)}`,
          tone: "error",
        });
      return;
    }
    if (!current()) return;
    const root = useVault.getState().vault?.root;
    if (root) void loadBoardTasks(root);
    useUi.getState().showMessage({
      text: wait ? `“${waiter}” now waits on “${blocker}”` : `“${waiter}” no longer waits on “${blocker}”`,
      tone: "info",
    });
  };
  /** Whether the Board says `pair.to` waits on `pair.from`. */
  const waitsOn = (pair: TaskPair) =>
    useBoardTasks.getState().tasks.get(pair.to)?.blocked_by?.includes(pair.from) ?? false;
  /** The menu item that adds or removes the dependency an arrow between two task cards stands for. */
  const dependencyItem = (pair: TaskPair): MenuItem => {
    const waiter = taskTitle(pair.to, pair.toCard);
    const blocker = taskTitle(pair.from, pair.fromCard);
    return waitsOn(pair)
      ? {
          label: `Stop “${waiter}” waiting on “${blocker}”`,
          icon: <KanbanSquare size={14} />,
          action: () => void changeDependency(pair, false),
        }
      : {
          label: `Make “${waiter}” wait on “${blocker}”`,
          icon: <KanbanSquare size={14} />,
          action: () => void changeDependency(pair, true),
        };
  };
  /** Right after an arrow joins two task cards: make it a dependency on the Board, or just an arrow. */
  const offerDependency = (pair: TaskPair, at?: { x: number; y: number }) => {
    if (!open.current || waitsOn(pair)) return;
    const { x, y } = at ?? lastPointer.current ?? viewCentre();
    useUi.getState().showMenu(x, y, [dependencyItem(pair), { label: "Just an arrow", action: () => {} }]);
  };
  const offerDependencyRef = useRef(offerDependency);
  offerDependencyRef.current = offerDependency;

  const onConnect = useCallback((c: Connection) => {
    if (!c.source || !c.target || c.source === c.target) return;
    const src = parseHandle(c.sourceHandle);
    const tgt = parseHandle(c.targetHandle);
    const edge: CanvasEdge = {
      id: newId(),
      fromNode: c.source,
      toNode: c.target,
      fromSide: src?.side,
      toSide: tgt?.side,
    };
    if (src && src.offset !== 0.5) edge.fromOffset = src.offset;
    if (tgt && tgt.offset !== 0.5) edge.toOffset = tgt.offset;
    const byId = new Map(nodesRef.current.map((n) => [n.id, n.data.node]));
    setEdges((es) => [...es, toFlowEdge(edge, byId)]);
    queueMicrotask(() => commitRef.current());
    // Between two Board task cards: offer to make the target's task wait on the source's (where
    // the drag ended, see onConnectEnd). The arrow stays either way.
    const tasks = taskPair(byId.get(c.source), byId.get(c.target));
    connectedTasks.current = tasks;
    if (tasks)
      window.setTimeout(() => {
        // onConnectEnd didn't come (a click-to-connect): ask where the pointer last was.
        if (connectedTasks.current !== tasks) return;
        connectedTasks.current = null;
        offerDependencyRef.current(tasks);
      }, 0);
  }, []);
  /** The two task cards just connected, until the menu that offers the dependency opens. */
  const connectedTasks = useRef<TaskPair | null>(null);
  const onConnectEnd = useCallback((e: MouseEvent | TouchEvent) => {
    const tasks = connectedTasks.current;
    if (!tasks) return;
    connectedTasks.current = null;
    const point = "changedTouches" in e ? e.changedTouches[0] : e;
    offerDependencyRef.current(tasks, point && { x: point.clientX, y: point.clientY });
  }, []);

  const addNode = useCallback(
    (partial: Partial<CanvasNode> & Pick<CanvasNode, "type">, at?: { x: number; y: number }) => {
      const center = at ?? flow.screenToFlowPosition({ x: window.innerWidth / 2, y: window.innerHeight / 2 });
      const width = partial.width ?? (partial.type === "group" ? 560 : 260);
      const height = partial.height ?? (partial.type === "group" ? 380 : partial.type === "file" ? 300 : 120);
      const node: CanvasNode = {
        id: newId(),
        x: Math.round(center.x - width / 2),
        y: Math.round(center.y - height / 2),
        width,
        height,
        ...partial,
      };
      const fn: FlowNode = {
        id: node.id,
        type: node.type === "group" ? "group-card" : "card",
        position: { x: node.x, y: node.y },
        width,
        height,
        zIndex: node.type === "group" || (isShape(node.shape) && BACKGROUND.has(node.shape)) ? -1 : 0,
        ...lockFlags(node),
        selected: true,
        data: { node, canvasPath: path, onText, fresh: true },
      };
      // Updated by hand too: when called outside a React event (e.g. after an async import), the
      // commit below would otherwise run before the re-render and save the old nodes.
      nodesRef.current = [...nodesRef.current.map((n) => ({ ...n, selected: false })), fn];
      setNodes(nodesRef.current);
      queueMicrotask(() => commitRef.current());
      return node.id;
    },
    [flow, path, onText],
  );

  const setNodeField = (id: string, patch: Partial<CanvasNode>) => {
    setNodes((ns) =>
      ns.map((n) => (n.id === id ? { ...n, data: { ...n.data, node: { ...n.data.node, ...patch } } } : n)),
    );
    queueMicrotask(() => commitRef.current());
  };

  const colorInput = useRef<HTMLInputElement>(null);
  const applyColor = useRef<((c: string) => void) | null>(null);
  const colorTimer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(colorTimer.current), []);
  // The colour the picker settles on (the native "change" event; React's onChange fires for every
  // colour on the way): applied at once and kept in the recent colours.
  useEffect(() => {
    const input = colorInput.current;
    if (!input) return;
    const settled = () => {
      window.clearTimeout(colorTimer.current);
      const value = input.value;
      rememberColor(value);
      flushSync(() => applyColor.current?.(value));
    };
    input.addEventListener("change", settled);
    return () => input.removeEventListener("change", settled);
  }, []);
  /** Opens the system colour picker on the hidden input; each colour chosen is applied (debounced). */
  const pickColor = (current: string | undefined, apply: (c: string) => void) => {
    const input = colorInput.current;
    if (!input) return;
    input.value = rgbOf(current) ?? "#808080";
    applyColor.current = apply;
    try {
      input.showPicker();
    } catch {
      input.click();
    }
  };
  /**
   * The Colour menu: recent colours, no colour, the swatches, the current custom colour and the picker.
   * `uniform` is false when the targets have different colours, so none is ticked.
   */
  const colorItems = (
    current: string | undefined,
    set: (c: string | undefined) => void,
    uniform = true,
    noneLabel = "No colour",
  ): MenuItem[] => {
    const apply = (c: string | undefined) => {
      if (c) rememberColor(c);
      set(c);
    };
    const same = (value: string) => uniform && current?.toLowerCase() === value.toLowerCase();
    const named = (value: string) => COLOR_SWATCHES.find((s) => s.value.toLowerCase() === value.toLowerCase());
    const recent = useSettings
      .getState()
      .recentColors.map((value) => ({ value, hex: colorOf(value) }))
      .filter((x): x is { value: string; hex: string } => !!x.hex);
    const custom = uniform && current && !named(current) ? colorOf(current) : undefined;
    return [
      ...(recent.length ? [{ label: "Recent", disabled: true }] : []),
      ...recent.map((x) => ({
        label: named(x.value)?.name ?? x.hex,
        icon: swatch(x.hex),
        action: () => apply(x.value),
      })),
      ...(recent.length ? [{ label: "", separator: true }] : []),
      { label: noneLabel, checked: uniform && !colorOf(current), action: () => apply(undefined) },
      ...COLOR_SWATCHES.map((s) => ({
        label: s.name,
        icon: swatch(s.hex),
        checked: same(s.value),
        action: () => apply(s.value),
      })),
      ...(custom ? [{ label: custom, icon: swatch(custom), checked: true, action: () => apply(custom) }] : []),
      // The picker remembers only the colour it settles on (onChange below), not each one on the way.
      { label: "Custom colour…", icon: <Pipette size={14} />, action: () => pickColor(current, set) },
    ];
  };

  const onNodeContextMenu = (e: ReactMouseEvent, n: FlowNode) => {
    e.preventDefault();
    const node = n.data.node;
    const items: MenuItem[] = [];
    // Right-clicking one of several selected cards styles them all (and colours the selected connections).
    const selected = nodesRef.current.filter((x) => x.selected).map((x) => x.data.node);
    const many = n.selected && selected.length > 1;
    const targets = many ? selected : [node];
    // Task cards look like the task: no shape, icon or text style of their own.
    const texts = targets.filter((x) => x.type === "text" && !x.task);
    const selectedEdges = many ? edgesRef.current.filter((x) => x.selected) : [];
    const targetEdges = selectedEdges.map((x) => x.id);
    /** The value every target has, or undefined when they differ. */
    const shared = <T,>(of: (x: CanvasNode) => T, among: CanvasNode[] = targets): T | undefined => {
      const first = among.length ? of(among[0]) : undefined;
      return among.every((x) => of(x) === first) ? first : undefined;
    };
    const setTargets = (ids: string[], key: string, value: unknown, fallback?: unknown) => {
      const set = new Set(ids);
      setNodes((ns) =>
        ns.map((x) =>
          set.has(x.id) ? { ...x, data: { ...x.data, node: withField(x.data.node, key, value, fallback) } } : x,
        ),
      );
      queueMicrotask(() => commitRef.current());
    };
    if (many)
      items.push(
        {
          label: `${targets.length} cards${targetEdges.length ? `, ${targetEdges.length} connections` : ""}`,
          disabled: true,
        },
        { label: "", separator: true },
      );
    if (!many && node.type === "file" && node.file)
      items.push({ label: "Open file", action: () => void useWorkspace.getState().open(node.file!, { newTab: true }) });
    if (!many && node.type === "file" && node.file && kindOf(node.file) === "pdf")
      items.push({ label: "Show page…", action: () => void askPage(node.id, node.file!, pageOf(node)) });
    if (!many && node.type === "link" && node.url)
      items.push({ label: "Open link in browser", action: () => void openExternal(node.url!) });
    if (!many && typeof node.task === "string" && node.task) {
      const id = node.task;
      items.push({ label: "Open on Board", action: () => openBoardTask(id) });
    }
    if (!many && node.type === "group")
      items.push({
        label: "Rename group",
        action: async () => {
          const label = await useUi.getState().askText({ title: "Group label", value: node.label ?? "" });
          if (label !== null) setNodeField(node.id, { label });
        },
      });
    if (texts.length) {
      const ids = texts.map((x) => x.id);
      const setNode = (key: string, value: unknown, fallback?: unknown) => setTargets(ids, key, value, fallback);
      const shape = shared((x) => (isShape(x.shape) ? x.shape : undefined), texts);
      const sameShape = texts.every((x) => (isShape(x.shape) ? x.shape : undefined) === shape);
      const icon = shared((x) => x.icon, texts);
      const sameIcon = texts.every((x) => x.icon === icon);
      items.push({
        label: "Shape",
        children: [
          { label: "Card (no shape)", checked: sameShape && !shape, action: () => setNode("shape", undefined) },
          ...SHAPE_GROUPS.map((g) => ({
            label: g,
            children: SHAPES.filter((sh) => sh.group === g).map((sh) => ({
              label: sh.label,
              checked: shape === sh.name,
              action: () => setNode("shape", sh.name),
            })),
          })),
        ],
      });
      items.push({
        label: "Icon",
        children: [
          { label: "No icon", checked: sameIcon && !icon, action: () => setNode("icon", undefined) },
          ...ICON_NAMES.map((name) => {
            const Glyph = ICONS[name];
            return {
              label: iconLabel(name),
              icon: <Glyph size={16} strokeWidth={1.75} />,
              checked: icon === name,
              action: () => setNode("icon", name),
            };
          }),
        ],
      });
      const shaped = texts.filter((x) => isShape(x.shape));
      if (shaped.length) {
        const border = shared((x) => x.border ?? "solid", shaped);
        items.push({
          label: "Border",
          children: BORDERS.map((b) => ({
            label: b[0].toUpperCase() + b.slice(1),
            checked: border === b,
            action: () =>
              setTargets(
                shaped.map((x) => x.id),
                "border",
                b,
                "solid",
              ),
          })),
        });
      }
    }
    // Text size and alignment: text cards and shapes with a label (not stickers or timing diagrams).
    const styled = texts.filter(
      (x) => !(isShape(x.shape) && (LABELLESS.has(x.shape) || x.shape === "sticker" || x.shape === "timing")),
    );
    if (styled.length) {
      const ids = styled.map((x) => x.id);
      const size = shared((x) => textSizeOf(x), styled);
      const align = shared((x) => textAlignOf(x) ?? (isShape(x.shape) ? "center" : "left"), styled);
      const valign = shared((x) => verticalAlignOf(x) ?? defaultVerticalAlign(x), styled);
      items.push({
        label: "Text",
        children: [
          ...[
            ["Small", "small"],
            ["Medium", "medium"],
            ["Large", "large"],
            ["Extra large", "x-large"],
          ].map(([label, name]) => ({
            label,
            checked: size === TEXT_SIZES[name],
            action: () => setCardsField(ids, "textSize", name, "medium"),
          })),
          { label: "", separator: true },
          ...[
            ["Align left", "left"],
            ["Centre", "center"],
            ["Align right", "right"],
          ].map(([label, name]) => ({
            label,
            checked: align === name,
            // The default for the card (left, or centred in a shape) is stored as no field.
            action: () =>
              editDoc((doc) => ({
                ...doc,
                nodes: doc.nodes.map((x) =>
                  ids.includes(x.id) ? withField(x, "textAlign", name, isShape(x.shape) ? "center" : "left") : x,
                ),
              })),
          })),
          { label: "", separator: true },
          ...[
            ["Top", "top"],
            ["Middle", "middle"],
            ["Bottom", "bottom"],
          ].map(([label, name]) => ({
            label,
            checked: valign === name,
            action: () =>
              editDoc((doc) => ({
                ...doc,
                nodes: doc.nodes.map((x) =>
                  ids.includes(x.id) ? withField(x, "verticalAlign", name, defaultVerticalAlign(x)) : x,
                ),
              })),
          })),
          { label: "", separator: true },
          {
            label: "Fit to text",
            disabled: styled.every((x) => isLocked(x)),
            action: () => fitToText(styled.filter((x) => !isLocked(x)).map((x) => x.id)),
          },
        ],
      });
    }
    const color = shared((x) => x.color);
    items.push(
      {
        label: "Colour",
        children: colorItems(
          color,
          (c) => {
            if (targetEdges.length) setEdgesField(targetEdges, { color: c });
            setTargets(
              targets.map((x) => x.id),
              "color",
              c,
            );
          },
          targets.every((x) => x.color === color) &&
            selectedEdges.every((x) => (x.data?.edge as CanvasEdge | undefined)?.color === color),
        ),
      },
      { label: "", separator: true },
    );
    // Arrange: only cards that aren't locked move.
    const movable = targets.filter((x) => !isLocked(x));
    if (many) items.push(...arrangeItems(movable, node.id), { label: "", separator: true });
    const ids = targets.map((x) => x.id);
    items.push(
      { label: "Bring to front", action: () => editDoc((doc) => reorderNodes(doc, ids, "front")) },
      { label: "Send to back", action: () => editDoc((doc) => reorderNodes(doc, ids, "back")) },
    );
    const anyUnlocked = targets.some((x) => !isLocked(x));
    items.push({
      label: anyUnlocked ? "Lock" : "Unlock",
      icon: <Lock size={14} />,
      action: () => setCardsField(ids, "locked", anyUnlocked ? true : undefined),
    });
    // Text cards (sticky notes and the like) can become Board tasks.
    const taskable = targets.filter((x) => growsToFit(x) && cardTaskFields(x.text ?? ""));
    if (taskable.length)
      items.push({
        label: taskable.length === 1 ? "Make Board task…" : `Make ${taskable.length} Board tasks…`,
        icon: <KanbanSquare size={14} />,
        action: () => void makeBoardTasks(taskable.map((x) => x.id)),
      });
    // A note for the AI: one card at a time (task cards follow their task, so they take none).
    if (!many && !(node.type === "text" && node.task)) {
      const note = aiNoteOf(node);
      items.push({
        label: note ? "Edit note for AI…" : "Note for AI…",
        icon: <Bot size={14} />,
        action: () => void editAiNote(node.id, note),
      });
      if (note)
        items.push({ label: "Remove note for AI", action: () => setCardsField([node.id], "aiNote", undefined) });
    }
    items.push({ label: "", separator: true });
    items.push({
      label: "Duplicate",
      shortcut: "⌘D",
      action: () => duplicate(new Set(ids)),
    });
    const deletable = movable.map((x) => x.id);
    items.push({
      label: "Delete",
      danger: true,
      disabled: !deletable.length,
      action: () =>
        onNodesChange(new NodeChangeset<FlowNode>(deletable.map((id) => ({ type: "remove" as const, id })))),
    });
    useUi.getState().showMenu(e.clientX, e.clientY, items);
  };

  /** Sets fields on the connections `ids` in one step; `patch` may depend on each connection. */
  const setEdgesField = (
    ids: string[],
    patch: Partial<CanvasEdge> | ((edge: CanvasEdge) => Partial<CanvasEdge>),
    fallback?: Record<string, unknown>,
  ) => {
    const set = new Set(ids);
    setEdges((es) =>
      es.map((x) => {
        if (!set.has(x.id)) return x;
        let orig = { ...((x.data?.edge as CanvasEdge) ?? {}) } as CanvasEdge;
        const fields = typeof patch === "function" ? patch(orig) : patch;
        for (const [k, v] of Object.entries(fields)) orig = withField(orig, k, v, fallback?.[k]);
        const byId = new Map(nodesRef.current.map((n) => [n.id, n.data.node]));
        const next = toFlowEdge(orig, byId);
        const loaded = (x.data as DiagramEdgeData | undefined)?.loaded;
        return {
          ...next,
          data: { ...(next.data as DiagramEdgeData), loaded },
          sourceHandle: x.sourceHandle,
          targetHandle: x.targetHandle,
          // Still selected, so the next menu on the selection styles all of it again.
          selected: x.selected,
        };
      }),
    );
    queueMicrotask(() => commitRef.current());
  };

  const onEdgeContextMenu = (e: ReactMouseEvent, edge: Edge) => {
    e.preventDefault();
    const current = (edge.data?.edge as CanvasEdge | undefined) ?? ({} as CanvasEdge);
    // Right-clicking one of several selected connections styles them all.
    const selected = edgesRef.current.filter((x) => x.selected);
    const many = !!edge.selected && selected.length > 1;
    const targets = (many ? selected : [edge]).map(
      (x) => (x.data?.edge as CanvasEdge | undefined) ?? ({} as CanvasEdge),
    );
    const ids = many ? selected.map((x) => x.id) : [edge.id];
    const setEdgeField = (
      patch: Partial<CanvasEdge> | ((edge: CanvasEdge) => Partial<CanvasEdge>),
      fallback?: Record<string, unknown>,
    ) => setEdgesField(ids, patch, fallback);
    /** The value every target has, or undefined when they differ. */
    const shared = <T,>(of: (x: CanvasEdge) => T, among: CanvasEdge[] = targets): T | undefined => {
      const first = among.length ? of(among[0]) : undefined;
      return among.every((x) => of(x) === first) ? first : undefined;
    };
    const route = shared((x) => x.route ?? "curved");
    const line = shared((x) => x.line ?? "solid");
    const fromEnd = shared((x) => edgeEnds(x).from);
    const toEnd = shared((x) => edgeEnds(x).to);
    const thickness = shared((x) => x.thickness ?? 2);
    const color = shared((x) => x.color);
    const labelled = targets.filter((x) => x.label || x.fromLabel || x.toLabel);
    const labelColor = shared((x) => x.labelColor, labelled);
    const single: MenuItem[] = [
      {
        label: "Edit label",
        action: async () => {
          const label = await useUi
            .getState()
            .askText({ title: "Connection label", value: typeof edge.label === "string" ? edge.label : "" });
          if (label !== null) setEdgeField({ label: label || undefined });
        },
      },
      {
        label: flowsOf(current).length ? `Flows: ${flowsOf(current).join(", ")}…` : "Flows…",
        action: async () => {
          const text = await useUi.getState().askText({
            title: "Flows through this connection (comma-separated, e.g. A, B)",
            value: flowsOf(current).join(", "),
          });
          if (text === null) return;
          const flows = parseFlows(text);
          setEdgeField({ flows: flows.length ? flows : undefined });
        },
      },
      {
        label: "Labels at the ends…",
        action: async () => {
          const fromLabel = await useUi
            .getState()
            .askText({ title: "Label at the start (e.g. 1)", value: current.fromLabel ?? "" });
          if (fromLabel === null) return;
          const toLabel = await useUi
            .getState()
            .askText({ title: "Label at the end (e.g. 1..*)", value: current.toLabel ?? "" });
          if (toLabel === null) return;
          setEdgeField({ fromLabel: fromLabel || undefined, toLabel: toLabel || undefined });
        },
      },
    ];
    // An arrow between two Board task cards can stand for a dependency on the Board.
    const byId = new Map(nodesRef.current.map((n) => [n.id, n.data.node]));
    const pair = many ? null : taskPair(byId.get(edge.source), byId.get(edge.target));
    useUi.getState().showMenu(e.clientX, e.clientY, [
      ...(pair ? [dependencyItem(pair), { label: "", separator: true }] : []),
      ...(many
        ? [
            { label: `${ids.length} connections`, disabled: true },
            { label: "", separator: true },
          ]
        : single),
      {
        label: "Path",
        children: [
          ["Curved", "curved"],
          ["Straight", "straight"],
          ["Around cards", "orthogonal"],
        ].map(([label, r]) => ({
          label,
          checked: route === r,
          action: () => setEdgeField({ route: r }, { route: "curved" }),
        })),
      },
      {
        label: "Line",
        children: LINES.map((l) => ({
          label: l[0].toUpperCase() + l.slice(1),
          checked: line === l,
          action: () => setEdgeField({ line: l }, { line: "solid" }),
        })),
      },
      {
        label: "Start",
        children: ENDS.map((x) => ({
          label: x.label,
          checked: fromEnd === x.name,
          action: () => setEdgeField({ fromEnd: x.name }, { fromEnd: "none" }),
        })),
      },
      {
        label: "End",
        children: ENDS.map((x) => ({
          label: x.label,
          checked: toEnd === x.name,
          action: () => setEdgeField({ toEnd: x.name }, { toEnd: "arrow" }),
        })),
      },
      {
        label: "Reverse direction",
        action: () =>
          setEdgeField(
            (x) => {
              const ends = edgeEnds(x);
              return { fromEnd: ends.to, toEnd: ends.from, fromLabel: x.toLabel, toLabel: x.fromLabel };
            },
            { fromEnd: "none", toEnd: "arrow" },
          ),
      },
      {
        label: "Thickness",
        children: [
          ["Thin", 1],
          ["Normal", 2],
          ["Thick", 4],
        ].map(([label, w]) => ({
          label: label as string,
          checked: thickness === w,
          action: () => setEdgeField({ thickness: w as number }, { thickness: 2 }),
        })),
      },
      {
        label: "Colour",
        children: colorItems(
          color,
          (c) => setEdgeField({ color: c }),
          targets.every((x) => x.color === color),
        ),
      },
      ...(labelled.length
        ? [
            {
              label: "Label colour",
              children: colorItems(
                labelColor,
                (c) =>
                  setEdgesField(
                    labelled.map((x) => x.id),
                    { labelColor: c },
                  ),
                labelled.every((x) => x.labelColor === labelColor),
                "Same as text",
              ),
            },
          ]
        : []),
      { label: "", separator: true },
      {
        label: many ? "Delete connections" : "Delete connection",
        danger: true,
        action: () => onEdgesChange(new EdgeChangeset<Edge>(ids.map((id) => ({ type: "remove" as const, id })))),
      },
    ]);
  };

  const onDrop = (e: DragEvent) => {
    const dropped = e.dataTransfer.getData(SHAPE_DRAG);
    if (dropped) {
      // A shape or icon from the palette, centred where it was dropped.
      e.preventDefault();
      const at = flow.screenToFlowPosition({ x: e.clientX, y: e.clientY });
      let card: ReturnType<typeof paletteCard> = null;
      try {
        card = paletteCard(JSON.parse(dropped) as PaletteItem);
      } catch {
        // Not a palette item after all (another app's data under the same type).
      }
      if (card) addNode(card, at);
      return;
    }
    if (isFinderDrag(e.dataTransfer)) {
      // Copied next to the canvas, then one file card each, fanned out from the drop point.
      e.preventDefault();
      const pos = flow.screenToFlowPosition({ x: e.clientX, y: e.clientY });
      void importDropped(
        droppedItems(e.dataTransfer),
        vaultPrefs().attachment_location === "folder" ? vaultPrefs().attachment_folder : parentOf(path),
      ).then((paths) => {
        const dirs = new Set(
          useVault
            .getState()
            .entries.filter((x) => x.is_dir)
            .map((x) => x.path),
        );
        paths
          .filter((p) => !dirs.has(p))
          .forEach((p, i) => addNode({ type: "file", file: p }, { x: pos.x + i * 40, y: pos.y + i * 40 }));
      });
      return;
    }
    const p = treeDragData(e.dataTransfer, TREE_DRAG);
    if (!p) return;
    e.preventDefault();
    const pos = flow.screenToFlowPosition({ x: e.clientX, y: e.clientY });
    if (p.toLowerCase().endsWith(".canvas") && p === path) return;
    addNode({ type: "file", file: p }, pos);
  };

  const addFile = async () => {
    const p = await useUi
      .getState()
      .askText({ title: "Add a file card", value: "", placeholder: "Vault path or note name, e.g. Projects/Plan" });
    if (!p) return;
    const resolved = resolveLink(p, useVault.getState().entries, path) ?? p;
    addNode({ type: "file", file: resolved });
  };

  /** Lays out the selected cards (or all of them) along their connections. Groups stay where they are. */
  const layoutCards = (direction: "TB" | "LR") => {
    // Locked cards stay where they are (and keep their size and sides).
    // The selection (two or more cards) or else every card decides what is laid out; locked ones are
    // then left out, so selecting a locked card never widens Layout to the whole canvas.
    const cards = nodesRef.current.filter((n) => n.type !== "group-card");
    const picked = cards.filter((n) => n.selected).length >= 2 ? cards.filter((n) => n.selected) : cards;
    let chosen = picked.filter((n) => !isLocked(n.data.node));
    if (chosen.length < 2) return;
    // Fork / join bars lie across the flow: upright when it runs left to right, flat when top to bottom.
    chosen = chosen.map((n) => {
      const nd = n.data.node;
      const w = n.measured?.width ?? nd.width;
      const h = n.measured?.height ?? nd.height;
      if (nd.shape !== "bar" || (direction === "LR") === h > w) return n;
      return {
        ...n,
        width: h,
        height: w,
        measured: { width: h, height: w },
        data: { ...n.data, node: { ...nd, width: h, height: w } },
      };
    });
    const turned = new Map(chosen.map((n) => [n.id, n]));
    nodesRef.current = nodesRef.current.map((n) => turned.get(n.id) ?? n);
    const boxes = chosen.map((n) => ({
      id: n.id,
      ...n.position,
      width: n.measured?.width ?? n.data.node.width,
      height: n.measured?.height ?? n.data.node.height,
    }));
    const pos = autoLayout(
      boxes,
      edgesRef.current.map((e) => ({ from: e.source, to: e.target })),
      direction,
    );
    nodesRef.current = nodesRef.current.map((n) => {
      const p = pos.get(n.id);
      return p ? { ...n, position: p, data: { ...n.data, node: { ...n.data.node, ...p } } } : n;
    });
    setNodes(nodesRef.current);
    // Connections between laid-out cards pick their sides again from the new positions.
    const byId = new Map(nodesRef.current.map((n) => [n.id, n.data.node]));
    edgesRef.current = edgesRef.current.map((e) => {
      if (!pos.has(e.source) || !pos.has(e.target)) return e;
      const orig = { ...(e.data?.edge as CanvasEdge) };
      for (const k of ["fromSide", "toSide", "fromOffset", "toOffset"]) delete (orig as Record<string, unknown>)[k];
      return toFlowEdge(orig, byId);
    });
    setEdges(edgesRef.current);
    queueMicrotask(() => {
      commitRef.current();
      void flow.fitView({
        padding: FIT_PADDING,
        duration: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? 0 : 200,
      });
    });
  };

  const tools = toolsHost;
  return (
    <div
      ref={hostRef}
      className={`canvas-host ${presenting ? "presenting" : ""}`}
      // Focusable, so a click on the empty canvas gives it the keyboard for ⌘Z, ⌘V and Delete.
      tabIndex={-1}
      onKeyDown={onCanvasKey}
      onPointerMove={(e) => {
        lastPointer.current = { x: e.clientX, y: e.clientY };
      }}
      onPointerLeave={() => {
        lastPointer.current = null;
      }}
      onFocusCapture={() => {
        lastCanvas = self;
      }}
      onPointerDownCapture={(e) => {
        lastCanvas = self;
        if (!isTyping(e.target) && !hostRef.current?.contains(document.activeElement))
          hostRef.current?.focus({ preventScroll: true });
      }}
      onDragOver={(e) =>
        (e.dataTransfer.types.includes(TREE_DRAG) ||
          treeDragActive() ||
          e.dataTransfer.types.includes(SHAPE_DRAG) ||
          isFinderDrag(e.dataTransfer)) &&
        e.preventDefault()
      }
      onDrop={onDrop}
      onDoubleClick={(e) => {
        if ((e.target as HTMLElement).classList.contains("react-flow__pane"))
          addNode({ type: "text", text: "" }, flow.screenToFlowPosition({ x: e.clientX, y: e.clientY }));
      }}
    >
      <input
        ref={colorInput}
        type="color"
        className="canvas-color-input"
        tabIndex={-1}
        aria-hidden="true"
        onInput={(e) => {
          // The system picker reports every colour on the way; apply once it settles.
          const value = e.currentTarget.value;
          window.clearTimeout(colorTimer.current);
          // Outside a React event: render first (flushSync), or the save that follows would write the old nodes.
          colorTimer.current = window.setTimeout(() => flushSync(() => applyColor.current?.(value)), 250);
        }}
      />
      {tools && (
        <CanvasTools
          canUndo={canUndo}
          canRedo={canRedo}
          onUndo={undoStep}
          onRedo={redoStep}
          onCard={() => addNode({ type: "text", text: "" })}
          onPalette={(item) => {
            const card = paletteCard(item);
            if (card) addNode(card);
          }}
          onGroup={() => addNode({ type: "group", label: "Group" })}
          onFile={() => void addFile()}
          onFit={() =>
            void flow.fitView({
              padding: FIT_PADDING,
              duration: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? 0 : 200,
            })
          }
          onLayout={layoutCards}
          arrange={() =>
            arrangeItems(nodesRef.current.filter((n) => n.selected && !isLocked(n.data.node)).map((n) => n.data.node))
          }
          onTask={() => void addTaskCard()}
          aiNotes={aiNoteCount}
          onAiNotes={(button) => {
            const r = button.getBoundingClientRect();
            useUi.getState().showMenu(r.left, r.bottom + 4, aiNotesMenu(), button);
          }}
          onMore={(button) =>
            useUi.getState().showMenu(
              button.getBoundingClientRect().left,
              button.getBoundingClientRect().bottom + 4,
              [
                {
                  label: "Copy as Mermaid",
                  action: () => {
                    void navigator.clipboard
                      .writeText(canvasToMermaid(docRef.current))
                      .catch((e) => useVault.getState().setError(`Couldn't copy: ${errorMessage(e)}`));
                  },
                },
                { label: "Present", action: present },
                {
                  label: "Insert template",
                  // Boards first (the ones made for a whiteboard), then the diagrams.
                  children: [
                    ...DIAGRAM_TEMPLATES.filter((t) => BOARD_TEMPLATES.includes(t.id)),
                    ...DIAGRAM_TEMPLATES.filter((t) => t.id !== "blank" && !BOARD_TEMPLATES.includes(t.id)),
                  ].map((t) => ({
                    label: t.label,
                    detail: t.detail,
                    action: () => insertTemplate(t.content),
                  })),
                },
                { label: "", separator: true },
                {
                  label: "Show minimap",
                  checked: showMinimap,
                  action: () => useSettings.getState().set("canvasMinimap", !showMinimap),
                },
                {
                  label: "Snap to grid",
                  checked: snapToGrid,
                  action: () => useSettings.getState().set("canvasSnapToGrid", !snapToGrid),
                },
                { label: "", separator: true },
                {
                  label: "Hover shows",
                  children: [
                    ["Neighbouring cards", "neighbours"],
                    ["Whole paths along the arrows", "arrows"],
                  ].map(([label, mode]) => ({
                    label,
                    checked: hoverMode === mode,
                    detail: "When the connections have no flow names",
                    action: () => changeHoverMode(mode as HoverMode),
                  })),
                },
                ...(flowNames.length
                  ? [
                      {
                        label: "Show flow",
                        children: [
                          { label: "None", checked: !pickedFlow, action: () => setPickedFlow(null) },
                          ...flowNames.map((name) => ({
                            label: name,
                            checked: pickedFlow === name,
                            action: () => setPickedFlow(name),
                          })),
                        ],
                      },
                    ]
                  : []),
                ...(["svg", "png"] as const).map((format) => ({
                  label: `Export as ${format.toUpperCase()}`,
                  action: () =>
                    void exportCanvas(path, withLiveTitles(docRef.current), format).catch((e) =>
                      useVault.getState().setError(`Couldn't export: ${errorMessage(e)}`),
                    ),
                })),
              ],
              button,
            )
          }
          host={tools}
        />
      )}
      <EdgeMarkers used={markers} />
      {presenting && (
        <DesignSystemScope className="present-hud canvas-presentation-controls">
          {presenting.index + 1} / {presenting.steps.length}
          {presenting.steps[presenting.index].label && ` · ${presenting.steps[presenting.index].label}`}
          <span> · ← → to move, Esc to stop</span>
        </DesignSystemScope>
      )}
      <CardActions.Provider value={cardActions}>
        <ReactFlow<FlowNode, Edge>
          nodes={shown.nodes}
          edges={shown.edges}
          nodeTypes={NODE_TYPES}
          edgeTypes={EDGE_TYPES}
          onNodeMouseEnter={(_e, n) => !presenting && setHovered(n.id)}
          onNodeMouseLeave={() => setHovered(null)}
          // Selecting a card would otherwise lift it above the connections into it.
          elevateNodesOnSelect={false}
          elevateEdgesOnSelect={false}
          nodesDraggable={!presenting}
          snapToGrid={snapToGrid}
          snapGrid={GRID}
          nodesConnectable={!presenting}
          elementsSelectable={!presenting}
          onNodesChange={onNodesChange}
          onEdgesChange={onEdgesChange}
          onConnect={onConnect}
          onConnectEnd={onConnectEnd}
          onClickConnectEnd={onConnectEnd}
          onNodeDragStart={(_e, n) => {
            if (n.data.node.type !== "group") return;
            const g = n.data.node;
            const x0 = n.position.x;
            const y0 = n.position.y;
            const w = n.measured?.width ?? g.width;
            const h = n.measured?.height ?? g.height;
            const members = new Map<string, { x: number; y: number }>();
            for (const m of nodesRef.current) {
              // A locked card stays where it is when its group moves.
              if (m.id === n.id || isLocked(m.data.node)) continue;
              const mw = m.measured?.width ?? m.data.node.width;
              const mh = m.measured?.height ?? m.data.node.height;
              if (
                m.position.x >= x0 &&
                m.position.y >= y0 &&
                m.position.x + mw <= x0 + w &&
                m.position.y + mh <= y0 + h
              )
                members.set(m.id, { ...m.position });
            }
            groupDrag.current = { id: n.id, start: { ...n.position }, members };
          }}
          onNodeDragStop={() => (groupDrag.current = null)}
          onNodeContextMenu={onNodeContextMenu}
          onEdgeContextMenu={onEdgeContextMenu}
          connectionMode={ConnectionMode.Loose}
          zoomOnDoubleClick={false}
          // Deleting is handled by the canvas's own key handler, so Backspace elsewhere in the window
          // never deletes the canvas selection.
          deleteKeyCode={null}
          forceColorMode={dark ? "dark" : "light"}
          minZoom={0.1}
          maxZoom={4}
          fitView
          fitViewOptions={{ padding: FIT_PADDING }}
          proOptions={{ hideAttribution: true }}
        >
          <Background gap={GRID[0]} />
          <ViewportPortal>
            {guides.x !== undefined && (
              <div className="align-guide vertical" style={{ transform: `translateX(${guides.x}px)` }} />
            )}
            {guides.y !== undefined && (
              <div className="align-guide horizontal" style={{ transform: `translateY(${guides.y}px)` }} />
            )}
          </ViewportPortal>
          {!presenting && (
            <DesignSystemScope className="canvas-navigation-controls">
              <Controls showInteractive={false} />
            </DesignSystemScope>
          )}
          {!presenting && showMinimap && <MiniMap pannable zoomable />}
        </ReactFlow>
      </CardActions.Provider>
      {findQuery !== null && !presenting && (
        <DesignSystemScope className="canvas-find-bar" role="search">
          <input
            ref={findInput}
            type="search"
            aria-label="Find on canvas"
            placeholder="Find on canvas"
            value={findQuery}
            onChange={(e) => {
              setFindQuery(e.target.value);
              setFindAt(0);
              const hits = findOnCanvas(
                {
                  nodes: nodesRef.current.map((n) => ({ ...n.data.node, x: n.position.x, y: n.position.y })),
                  edges: edgesRef.current
                    .map((x) => (x.data as DiagramEdgeData)?.edge)
                    .filter((x): x is CanvasEdge => !!x),
                },
                e.target.value,
                liveTitles(nodesRef.current.map((n) => n.data.node)),
              );
              showHit(hits[0]);
            }}
            onKeyDown={(e) => {
              e.stopPropagation();
              if (e.key === "Enter") {
                e.preventDefault();
                stepFind(e.shiftKey ? -1 : 1);
              } else if (e.key === "Escape") {
                e.preventDefault();
                closeFind();
              } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "f") {
                e.preventDefault();
                e.currentTarget.select();
              }
            }}
          />
          <span className="canvas-find-count" aria-live="polite">
            {findQuery.trim()
              ? findHits.length
                ? `${Math.min(findAt, findHits.length - 1) + 1} of ${findHits.length}`
                : "No matches"
              : ""}
          </span>
          <IconButton label="Previous match" disabled={!findHits.length} onClick={() => stepFind(-1)}>
            <ChevronUp size={16} aria-hidden />
          </IconButton>
          <IconButton label="Next match" disabled={!findHits.length} onClick={() => stepFind(1)}>
            <ChevronDown size={16} aria-hidden />
          </IconButton>
          <IconButton label="Close find" onClick={closeFind}>
            <X size={16} aria-hidden />
          </IconButton>
        </DesignSystemScope>
      )}
      {strayTasks.length > 0 && !presenting && (
        <DesignSystemScope className="canvas-stray-tasks" role="status">
          <span>
            {strayTasks.length === 1
              ? "1 Board task made from this note is still on the Board"
              : `${strayTasks.length} Board tasks made from these notes are still on the Board`}
          </span>
          <Button
            disabled={trashingStray}
            title="Move them to the Board's trash, where they can be restored"
            onClick={() => void trashStrayTasks()}
          >
            Move to trash
          </Button>
          <IconButton label="Dismiss" disabled={trashingStray} onClick={() => setStrayTasks([])}>
            <X size={16} aria-hidden />
          </IconButton>
        </DesignSystemScope>
      )}
    </div>
  );
}

function CanvasTools({
  canUndo,
  canRedo,
  onUndo,
  onRedo,
  onCard,
  onPalette,
  onGroup,
  onFile,
  onFit,
  onLayout,
  arrange,
  onTask,
  onMore,
  aiNotes,
  onAiNotes,
  host,
}: {
  onCard(): void;
  canUndo: boolean;
  canRedo: boolean;
  onUndo(): void;
  onRedo(): void;
  onPalette(item: PaletteItem): void;
  onGroup(): void;
  onFile(): void;
  onFit(): void;
  onLayout(direction: "TB" | "LR"): void;
  /** Align and Distribute for the selected cards. */
  arrange(): MenuItem[];
  onTask(): void;
  onMore(button: HTMLElement): void;
  /** How many cards hold a note for the AI: a button lists them when there are any. */
  aiNotes: number;
  onAiNotes(button: HTMLElement): void;
  host: HTMLElement;
}) {
  const shapeButton = useRef<HTMLButtonElement>(null);
  const stickerButton = useRef<HTMLButtonElement>(null);
  const [palette, setPalette] = useState<{ anchor: DOMRect; kind: PaletteKind } | null>(null);
  const toggle = (kind: PaletteKind, button: HTMLElement) =>
    setPalette(palette?.kind === kind ? null : { anchor: button.getBoundingClientRect(), kind });
  return createPortal(
    <span className="canvas-tools">
      <IconButton label="Undo" title="Undo (⌘Z)" disabled={!canUndo} onClick={onUndo}>
        <Undo2 size={14} />
      </IconButton>
      <IconButton label="Redo" title="Redo (⇧⌘Z)" disabled={!canRedo} onClick={onRedo}>
        <Redo2 size={14} />
      </IconButton>
      <Button aria-label="Card" onClick={onCard} title="Add a text card (or double-click the canvas)">
        <Plus size={14} />
        <span className="canvas-tool-label">Card</span>
      </Button>
      <Button aria-label="Task" onClick={onTask} title="Add a Board task as a card that follows the task">
        <KanbanSquare size={14} />
        <span className="canvas-tool-label">Task</span>
      </Button>
      <Button
        ref={shapeButton}
        aria-label="Shape"
        title="Add a shape: click one, or drag it onto the canvas"
        aria-expanded={palette?.kind === "shapes"}
        onClick={(e) => toggle("shapes", e.currentTarget)}
      >
        <Shapes size={14} />
        <span className="canvas-tool-label">Shape</span>
      </Button>
      <Button
        ref={stickerButton}
        aria-label="Sticker"
        title="Add a sticker: click one, or drag it onto the canvas"
        aria-expanded={palette?.kind === "stickers"}
        onClick={(e) => toggle("stickers", e.currentTarget)}
      >
        <Smile size={14} />
        <span className="canvas-tool-label">Sticker</span>
      </Button>
      {palette && (
        <ShapePalette
          anchor={palette.anchor}
          kind={palette.kind}
          returnFocusRef={palette.kind === "shapes" ? shapeButton : stickerButton}
          onClose={() => setPalette(null)}
          onPick={(item) => {
            setPalette(null);
            onPalette(item);
          }}
        />
      )}
      <Button aria-label="File" onClick={onFile} title="Add a note or file (or drag one from the sidebar)">
        <FileText size={14} />
        <span className="canvas-tool-label">File</span>
      </Button>
      <Button aria-label="Group" title="Add a group (a frame to put cards in)" onClick={onGroup}>
        <SquareDashed size={14} />
        <span className="canvas-tool-label">Group</span>
      </Button>
      <Button
        aria-label="Layout"
        title="Arrange the selected cards (or all) along their connections, or align and distribute them"
        onClick={(e) => {
          const r = e.currentTarget.getBoundingClientRect();
          useUi
            .getState()
            .showMenu(
              r.left,
              r.bottom + 4,
              [
                { label: "Top to bottom", action: () => onLayout("TB") },
                { label: "Left to right", action: () => onLayout("LR") },
                { label: "", separator: true },
                ...arrange(),
              ],
              e.currentTarget,
            );
        }}
      >
        <Network size={14} />
        <span className="canvas-tool-label">Layout</span>
      </Button>
      {aiNotes > 0 && (
        <Button
          aria-label={`Notes for the AI: ${aiNotes}`}
          title="Notes left for the AI on this canvas: go to one, or ask the AI to apply them"
          onClick={(e) => onAiNotes(e.currentTarget)}
        >
          <Bot size={14} />
          <span className="canvas-tool-label">AI notes · {aiNotes}</span>
        </Button>
      )}
      <IconButton label="Fit to view" onClick={onFit}>
        <Maximize size={14} />
      </IconButton>
      <IconButton label="More" onClick={(e) => onMore(e.currentTarget)} title="More: copy as Mermaid, export, present">
        <Ellipsis size={14} />
      </IconButton>
    </span>,
    host,
  );
}

function Handles({ node, extra = [] }: { node: CanvasNode; extra?: string[] }) {
  const ports = portsOf(node);
  const exact = extra.map(parseHandle).filter((h): h is { side: Side; offset: number } => !!h);
  return (
    <>
      {SIDES.flatMap((s) =>
        [...ports, ...exact.filter((h) => h.side === s).map((h) => h.offset)].map((p) => (
          <Handle
            key={handleId(s, p)}
            id={handleId(s, p)}
            type="source"
            position={POS[s]}
            className={`canvas-handle ${p === 0.5 ? "" : "minor"}`}
            style={
              s === "top" || s === "bottom"
                ? { left: `${p * 100}%` }
                : // Sequence messages leave from and arrive at the lifeline itself, not the box's edge.
                  { top: `${p * 100}%`, ...(node.shape === "lifeline" ? { left: "50%" } : {}) }
            }
          />
        )),
      )}
    </>
  );
}

/** The card's text size and alignment as CSS variables (read by `.canvas-text`; see styles.css). */
/** The canvas grid (the background dots): cards snap to it when Snap to grid is on. */
const GRID: [number, number] = [24, 24];
/** Templates made for a whiteboard, listed first in Insert template. */
const BOARD_TEMPLATES = ["mind-map", "retrospective", "kanban"];

/** Where a card's text sits when `verticalAlign` isn't set: middle in shapes, top on cards and sticky notes. */
export const defaultVerticalAlign = (n: CanvasNode): "top" | "middle" =>
  isShape(n.shape) && n.shape !== "sticky" ? "middle" : "top";

/**
 * The height card `id` needs to show its text exactly (larger or smaller than now), from the page,
 * or null when it isn't shown. In a shape the text has only part of the card, so the change is scaled.
 */
function heightForText(host: HTMLElement | null, id: string): number | null {
  const card = host?.querySelector<HTMLElement>(`.react-flow__node[data-id="${CSS.escape(id)}"]`);
  const box = card?.querySelector<HTMLElement>(".canvas-text");
  const content = box?.firstElementChild as HTMLElement | null | undefined;
  if (!card || !box || !content || box.clientHeight === 0) return null;
  const style = getComputedStyle(box);
  const room = box.clientHeight - Number.parseFloat(style.paddingTop) - Number.parseFloat(style.paddingBottom);
  const scale = Math.max(1, card.offsetHeight / box.clientHeight);
  return Math.ceil((card.offsetHeight + (content.offsetHeight - room) * scale) / 4) * 4;
}

/** Where the free space goes around the text, by vertical alignment: [above, below]. */
const VALIGN_MARGINS = { top: ["0", "auto"], middle: ["auto", "auto"], bottom: ["auto", "0"] } as const;

function textVars(n: CanvasNode): CSSProperties {
  const align = textAlignOf(n);
  const valign = verticalAlignOf(n);
  return {
    ...(textSizeOf(n) !== 14 ? { ["--card-text-size" as string]: `${textSizeOf(n)}px` } : {}),
    ...(align ? { ["--card-text-align" as string]: align } : {}),
    ...(valign
      ? {
          ["--card-valign-before" as string]: VALIGN_MARGINS[valign][0],
          ["--card-valign-after" as string]: VALIGN_MARGINS[valign][1],
        }
      : {}),
  };
}

/** A card with a note for the AI: a small robot in its corner, the note in its tooltip. */
function AiNoteBadge({ node }: { node: CanvasNode }) {
  const note = aiNoteOf(node);
  if (!note) return null;
  return (
    <span className="canvas-ai-note" title={`Note for the AI: ${note}`}>
      <Bot size={12} aria-label="Note for the AI" />
    </span>
  );
}

function LockBadge() {
  return (
    <span className="canvas-lock" title="Locked: unlock it from its menu to move, resize, edit or delete it">
      <Lock size={12} aria-label="Locked" />
    </span>
  );
}

const Card = memo(function Card({ data, selected, width, height }: NodeProps<FlowNode>) {
  const n = data.node;
  const color = colorOf(n.color);
  const locked = isLocked(n);
  if (n.type === "text" && typeof n.task === "string" && n.task)
    return (
      <TaskCard
        node={n}
        selected={selected}
        color={color}
        locked={locked}
        handles={<Handles node={n} extra={data.extraHandles} />}
      />
    );
  if (n.type === "text" && isShape(n.shape))
    return (
      <ShapeCard
        data={data}
        selected={selected}
        shape={n.shape}
        color={color}
        // The live size: a card being resized is laid out at its new size, not the one it was loaded with.
        width={width ?? n.width}
        height={height ?? n.height}
      />
    );
  // The resize and connection points sit outside the card's box, which clips its content (see
  // TaskCard too): inside it, their outer half would be cut off and couldn't be grabbed.
  return (
    <>
      <div
        className={`canvas-card ${selected ? "selected" : ""}`}
        style={{ ...(color ? { borderColor: color, ["--card-tint" as string]: color } : {}), ...textVars(n) }}
      >
        {locked && <LockBadge />}
        <AiNoteBadge node={n} />
        {n.type === "text" && iconOf(n.icon) && <CardIcon name={n.icon!} color={color} />}
        {n.type === "text" && (
          <TextCard
            id={n.id}
            text={n.text ?? ""}
            onText={data.onText}
            canvasPath={data.canvasPath}
            startEditing={data.fresh}
            locked={locked}
          />
        )}
        {n.type === "file" && (
          <FileCard id={n.id} file={n.file ?? ""} subpath={n.subpath} page={pageOf(n)} selected={selected} />
        )}
        {n.type === "link" && <LinkCard url={n.url ?? ""} />}
        {!KNOWN_NODE_TYPES.includes(n.type) && (
          <div
            className="canvas-unknown"
            title="Mosaic can't show this card yet. It is kept as is when the canvas is saved."
          >
            Unsupported card type “{n.type}”
          </div>
        )}
      </div>
      <NodeResizer
        isVisible={selected && !locked}
        minWidth={120}
        minHeight={60}
        lineClassName="canvas-resize-line"
        handleClassName="canvas-resize-handle"
      />
      <Handles node={n} extra={data.extraHandles} />
    </>
  );
});

/** Space above a card's icon: 10px, or more where the shape's outline curves in (`iconTop`). */
export function iconTopOf(shape: string | undefined, height: number): number {
  const draw = isShape(shape) ? SHAPES.find((x) => x.name === shape)?.draw : undefined;
  const top = draw && "iconTop" in draw && typeof draw.iconTop === "number" ? draw.iconTop : 0;
  return Math.max(10, Math.round(top * height));
}

function CardIcon({ name, color, top = 10 }: { name: string; color: string | undefined; top?: number }) {
  const Icon = iconOf(name)!;
  return (
    <div className="card-icon" aria-hidden style={top !== 10 ? { paddingTop: top } : undefined}>
      <Icon size={34} strokeWidth={1.75} color={color ?? "currentColor"} />
    </div>
  );
}

/** A text card drawn as a diagram shape: the outline behind, the Markdown text centred on top. */
function ShapeCard({
  data,
  selected,
  shape,
  color,
  width,
  height,
}: {
  data: CardData;
  selected: boolean;
  shape: ShapeName;
  color: string | undefined;
  width: number;
  height: number;
}) {
  const n = data.node;
  const style = {
    stroke: color ?? "var(--shape-stroke)",
    fill: paperFill(shape, color) ?? (color ? `color-mix(in srgb, ${color} 14%, var(--bg))` : "var(--bg)"),
    border: borderOf(shape, n.border),
  };
  const css = cssShape(shape, style);
  const locked = isLocked(n);
  return (
    <div
      className={`canvas-shape shape-${shape} ${selected ? "selected" : ""} ${css ? "css-shape" : ""}`}
      style={{ ...(css ?? {}), ...(shape === "sticker" ? {} : textVars(n)) }}
    >
      {locked && <LockBadge />}
      <AiNoteBadge node={n} />
      {!css && <ShapeOutline shape={shape} style={style} />}
      {iconOf(n.icon) && <CardIcon name={n.icon!} color={color} top={iconTopOf(shape, height)} />}
      {shape === "sticker" ? (
        <div
          className="shape-text"
          // The sticker's text scales with the card, like the Rust renderer's (70 % of its smaller side).
          style={{ fontSize: Math.round(Math.min(width, height) * 0.7), color }}
        >
          <TextCard
            id={n.id}
            text={n.text ?? ""}
            onText={data.onText}
            canvasPath={data.canvasPath}
            startEditing={data.fresh}
            locked={locked}
          />
        </div>
      ) : shape === "timing" ? (
        <TimingCard
          id={n.id}
          text={n.text ?? ""}
          width={width}
          height={height}
          stroke={color}
          onText={data.onText}
          locked={locked}
        />
      ) : (
        !LABELLESS.has(shape) && (
          <div className="shape-text">
            <TextCard
              id={n.id}
              text={n.text ?? ""}
              onText={data.onText}
              canvasPath={data.canvasPath}
              compartments={shape === "class"}
              lineBreaks
              startEditing={data.fresh}
              locked={locked}
            />
          </div>
        )
      )}
      {/* After the outline and text, so neither paints over the inner half of a handle. */}
      <NodeResizer
        isVisible={selected && !locked}
        minWidth={60}
        minHeight={40}
        lineClassName="canvas-resize-line"
        handleClassName="canvas-resize-handle"
      />
      <Handles node={n} extra={data.extraHandles} />
    </div>
  );
}

const GroupCard = memo(function GroupCard({ data, selected }: NodeProps<FlowNode>) {
  const n = data.node;
  const color = colorOf(n.color);
  return (
    <div
      className={`canvas-group ${selected ? "selected" : ""}`}
      style={color ? { borderColor: color, background: tintOf(n.color, "14") } : undefined}
    >
      {isLocked(n) && <LockBadge />}
      <AiNoteBadge node={n} />
      {n.label && (
        <div className="canvas-group-label" style={color ? { color } : undefined}>
          {n.label}
        </div>
      )}
      <NodeResizer
        isVisible={selected && !isLocked(n)}
        minWidth={160}
        minHeight={100}
        lineClassName="canvas-resize-line"
        handleClassName="canvas-resize-handle"
      />
      <Handles node={n} extra={data.extraHandles} />
    </div>
  );
});

const NODE_TYPES = { card: Card, "group-card": GroupCard };

function useLinkClicks(canvasPath: string) {
  return (e: ReactMouseEvent) => {
    const handled = handleRenderedLinkClick(e, {
      resolve: (target, markdown) => resolveLink(target, useVault.getState().entries, canvasPath, [], markdown),
      openNote: (path, newTab, subpath) =>
        useWorkspace
          .getState()
          .open(path, { newTab })
          .then(() => jumpToPdfSubpath(path, subpath)),
      onOpen: (target, markdown, path, newTab) => offerIfAmbiguous(target, markdown, canvasPath, path, newTab),
    });
    if (handled) e.stopPropagation();
  };
}

/**
 * Renders the diagram blocks (Mermaid, Graphviz, Vega-Lite, math) inside static Markdown HTML. The
 * returned `key` changes with the theme, which remounts the element so diagrams redraw in its colours.
 */
function useRenderedBlocks(html: string, path: string) {
  const ref = useRef<HTMLDivElement>(null);
  const dark = useDark();
  useEffect(() => {
    if (ref.current) renderBlocksIn(ref.current, path);
  }, [html, path, dark]);
  return { ref, key: dark ? "dark" : "light" };
}

/** The clickable checkbox an event happened on, if any (see `clickableTasks`). */
const taskBox = (target: EventTarget | null): HTMLInputElement | null =>
  target instanceof HTMLInputElement && target.dataset.task !== undefined ? target : null;

function TextCard({
  id,
  text,
  onText,
  canvasPath,
  compartments = false,
  lineBreaks = false,
  startEditing = false,
  locked = false,
}: {
  id: string;
  text: string;
  onText(id: string, t: string): void;
  canvasPath: string;
  /** A locked card's text can't be edited. */
  locked?: boolean;
  /** UML class boxes: lines of `---` split the text into compartments (name, attributes, operations). */
  compartments?: boolean;
  /** Shape labels keep every line break, like a label rather than a paragraph. */
  lineBreaks?: boolean;
  /** A card just added: open it for typing when it has no text yet. */
  startEditing?: boolean;
}) {
  // Only a card added in this session opens for typing: an empty card loaded from the file (or
  // reloaded after a change on disk) must not take the keyboard from wherever the user is typing.
  const [editing, setEditing] = useState(startEditing && text === "" && !locked);
  const ref = useRef<HTMLTextAreaElement>(null);
  const escaped = useRef(false);
  const entries = useVault((s) => s.entries);
  const html = useMemo(() => {
    if (editing) return "";
    const render = (t: string) => renderMarkdown(t, (target) => resolveLink(target, entries, canvasPath), lineBreaks);
    // Checkboxes can be ticked (class boxes split their text, so theirs stay as drawn).
    if (!compartments) return clickableTasks(render(text));
    return text
      .split(/^[ \t]*-{3,}[ \t]*$/m)
      .map((part) => `<div class="compartment">${render(part.trim())}</div>`)
      .join("");
  }, [editing, text, entries, canvasPath, compartments, lineBreaks]);
  const onLinkClick = useLinkClicks(canvasPath);
  const actions = useContext(CardActions);
  /** A ticked or cleared checkbox changes the card's text, as one step (also on locked cards). */
  const onClick = (e: ReactMouseEvent) => {
    const box = taskBox(e.target);
    if (!box) {
      onLinkClick(e);
      return;
    }
    // The text redraws the box; until then it keeps its state.
    e.preventDefault();
    e.stopPropagation();
    const next = toggleTaskAt(text, Number(box.dataset.task));
    if (next !== null) actions?.setText(id, next);
  };
  const body = useRenderedBlocks(html, canvasPath);
  useEffect(() => {
    if (editing) ref.current?.focus();
  }, [editing]);
  // Text taller than the card: ask the editor to grow the card (it decides whether it may).
  const shownRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = shownRef.current;
    if (editing || !el || !actions || locked) return;
    // The height the card needs for its text, larger or smaller than now. In a shape the text has
    // only part of the card (a diamond's middle), so the editor grows it in a few steps.
    const check = () => {
      const card = el.closest<HTMLElement>(".react-flow__node");
      const content = el.firstElementChild as HTMLElement | null;
      if (!card || !content || el.clientHeight === 0) return;
      const style = getComputedStyle(el);
      const room = el.clientHeight - Number.parseFloat(style.paddingTop) - Number.parseFloat(style.paddingBottom);
      const delta = content.offsetHeight - room;
      if (Math.abs(delta) >= 4) actions.onOverflow(id, card.offsetHeight + delta);
    };
    check();
    const observer = new ResizeObserver(check);
    observer.observe(el);
    return () => observer.disconnect();
  }, [editing, html, actions, locked, id]);
  useFollowText(ref, text);
  if (editing) {
    return (
      <textarea
        ref={ref}
        className="canvas-text-edit nodrag nowheel"
        defaultValue={text}
        placeholder="Write Markdown…"
        // Every keystroke goes to the file's buffer, so it autosaves and a change on disk meanwhile
        // asks what to keep instead of replacing what was typed.
        onInput={(e) => onText(id, e.currentTarget.value)}
        onBlur={(e) => {
          setEditing(false);
          // Done typing (Esc, or the window lost the focus): the keyboard goes back to the card, so
          // Tab and Enter add the next card of a mind map. A click elsewhere keeps its own focus.
          if (escaped.current || e.relatedTarget === null) {
            const card = e.currentTarget.closest<HTMLElement>(".react-flow__node");
            if (escaped.current || document.hasFocus())
              requestAnimationFrame(() => card?.focus({ preventScroll: true }));
          }
          escaped.current = false;
        }}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === "Escape") {
            escaped.current = true;
            (e.target as HTMLTextAreaElement).blur();
          }
        }}
      />
    );
  }
  return (
    <div
      ref={shownRef}
      className="canvas-text md-render nowheel"
      onDoubleClick={(e) => {
        // Ticking a box quickly twice isn't a double-click to edit.
        if (!locked && !taskBox(e.target)) setEditing(true);
      }}
      onClick={onClick}
    >
      {text ? (
        <div
          key={body.key}
          ref={body.ref}
          // biome-ignore lint/security/noDangerouslySetInnerHtml: renderMarkdown output, sanitized by DOMPurify
          dangerouslySetInnerHTML={{ __html: html }}
        />
      ) : (
        <span className="canvas-placeholder">{locked ? "" : "Double-click to write"}</span>
      )}
    </div>
  );
}

/** A timing diagram: lanes drawn from the card's text; double-click to edit the lanes. */
function TimingCard({
  id,
  text,
  width,
  height,
  stroke,
  onText,
  locked = false,
}: {
  id: string;
  text: string;
  width: number;
  height: number;
  stroke: string | undefined;
  onText(id: string, t: string): void;
  locked?: boolean;
}) {
  const [editing, setEditing] = useState(false);
  const box = useRef<HTMLTextAreaElement>(null);
  useFollowText(box, text);
  const svg = useMemo(
    () =>
      timingSvg(text, 0, 0, width, height, {
        stroke: stroke ?? "var(--fg)",
        fg: "var(--fg)",
        muted: "var(--muted)",
        grid: "var(--border)",
      }),
    [text, width, height, stroke],
  );
  if (editing) {
    return (
      <textarea
        ref={box}
        autoFocus
        className="canvas-text-edit timing-edit nodrag nowheel"
        defaultValue={text}
        placeholder={"Title\nDoor: Closed@0 Open@5 Closed@12\ntime: 0..20 s"}
        onInput={(e) => onText(id, e.currentTarget.value)}
        onBlur={() => setEditing(false)}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === "Escape") (e.target as HTMLTextAreaElement).blur();
        }}
      />
    );
  }
  return (
    <svg
      className="timing-svg"
      viewBox={`0 0 ${width} ${height}`}
      onDoubleClick={() => {
        if (!locked) setEditing(true);
      }}
      // biome-ignore lint/security/noDangerouslySetInnerHtml: timingSvg escapes every label it draws
      dangerouslySetInnerHTML={{ __html: svg }}
    />
  );
}

/** What changes when a file card's file does: its time and size, or null when it isn't in the vault. */
export function fileStamp(entries: readonly { path: string; mtime: number; size: number }[], file: string) {
  const entry = entries.find((e) => e.path === file);
  return entry ? `${entry.mtime}:${entry.size}` : null;
}

function FileCard({
  id,
  file,
  subpath,
  page,
  selected,
}: {
  id: string;
  file: string;
  subpath?: string;
  /** The page a PDF shows (see `pageOf`). */
  page: number;
  selected: boolean;
}) {
  const kind = kindOf(file);
  // Read again only when this file changes (its time or size), not on every change in the vault,
  // such as the canvas's own autosave.
  const stamp = useVault((s) => fileStamp(s.entries, file));
  const exists = stamp !== null;
  const [preview, setPreview] = useState<{ html?: string; img?: string } | null>(null);
  useEffect(() => {
    let live = true;
    if (!exists) return;
    if (kind === "image") void fileUrl(file).then((img) => live && setPreview({ img }));
    else if (kind === "markdown")
      void api.read(file).then(
        (f) =>
          live &&
          setPreview({
            html: renderMarkdown((f.content ?? "").replace(/^---\r?\n(?:[\s\S]*?\r?\n)??---\r?\n?/, "").slice(0, 4000)),
          }),
      );
    return () => {
      live = false;
    };
  }, [file, kind, exists, stamp]);
  const name = file.split("/").pop()!.replace(/\.md$/, "");
  const body = useRenderedBlocks(preview?.html ?? "", file);
  const onClick = useLinkClicks(file);
  return (
    <div className="canvas-file">
      <button
        type="button"
        className="canvas-file-title nodrag"
        onClick={(e) => void useWorkspace.getState().open(file, { newTab: e.metaKey })}
        title={file}
      >
        {name}
        {subpath ? ` ${subpath}` : ""}
      </button>
      <div className="canvas-file-body nowheel" onClick={onClick}>
        {!exists && <span className="canvas-placeholder">File not found: {file}</span>}
        {preview?.img && <img src={preview.img} alt={file} />}
        {preview?.html && (
          <div
            key={body.key}
            ref={body.ref}
            className="md-render"
            // biome-ignore lint/security/noDangerouslySetInnerHtml: renderMarkdown output, sanitized by DOMPurify
            dangerouslySetInnerHTML={{ __html: preview.html }}
          />
        )}
        {exists && kind === "pdf" && (
          <PdfCardPage id={id} file={file} version={stamp ?? ""} page={page} selected={selected} />
        )}
        {exists && !preview && kind !== "image" && kind !== "markdown" && kind !== "pdf" && (
          <span className="canvas-placeholder">{kind} file</span>
        )}
      </div>
    </div>
  );
}

/** How long the canvas's zoom stays on a new step before PDF cards redraw for it, in ms. */
const PDF_REDRAW_DELAY = 150;

/**
 * Whether the element is in the canvas's view (`null` until first known): in once it comes within
 * 10% of the view's size of the canvas's edge, out once it is more than 50% away, so a card at the
 * edge isn't redrawn on every small pan. Always in where IntersectionObserver is missing.
 */
function useInCanvasView(ref: RefObject<HTMLElement | null>): boolean | null {
  const [inView, setInView] = useState<boolean | null>(() =>
    typeof IntersectionObserver === "undefined" ? true : null,
  );
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof IntersectionObserver === "undefined") return;
    const root = el.closest<HTMLElement>(".react-flow");
    // A card between the two bounds when first seen counts as out of view.
    const near = new IntersectionObserver(
      (es) => setInView((was) => (es.some((e) => e.isIntersecting) ? true : (was ?? false))),
      { root, rootMargin: "10%" },
    );
    const far = new IntersectionObserver((es) => es.every((e) => !e.isIntersecting) && setInView(false), {
      root,
      rootMargin: "50%",
    });
    near.observe(el);
    far.observe(el);
    return () => {
      near.disconnect();
      far.disconnect();
    };
  }, [ref]);
  return inView;
}

/**
 * One page of a PDF, fitted to the card's width. The selected card shows ‹ › and "p. N / M" to turn
 * pages; each turn is one step, saved as the card's `page`. A page past the end shows the last one.
 */
function PdfCardPage({
  id,
  file,
  version,
  page,
  selected,
}: {
  id: string;
  file: string;
  /** The file's time and size: the PDF loads again when it changes. */
  version: string;
  page: number;
  selected: boolean;
}) {
  const actions = useContext(CardActions);
  const holder = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const [doc, setDoc] = useState<pdfjs.PDFDocumentProxy | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [width, setWidth] = useState(0);
  const [drawn, setDrawn] = useState(0);
  useEffect(() => {
    let live = true;
    setDoc(null);
    setError(null);
    const pdf = openPdf(file, version);
    pdf.promise.then(
      (loaded) => {
        if (live) setDoc(loaded);
      },
      (e) => {
        if (live && !(e instanceof PdfStale)) setError(errorMessage(e));
      },
    );
    return () => {
      live = false;
      pdf.release();
    };
  }, [file, version]);
  useEffect(() => {
    const el = holder.current;
    if (!el) return;
    const measure = () => setWidth(el.clientWidth);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  // Drawn for the canvas's zoom so the page stays sharp zoomed in: redrawn only when the zoom crosses
  // a step, once it has settled there for a moment, not on every frame of a zoom. Only a card in view
  // is drawn finer; one out of view is drawn (or drops back) at 100%, so a canvas of PDFs doesn't
  // hold a large bitmap for each. Nothing is drawn until it is known whether the card is in view.
  const inView = useInCanvasView(holder);
  const step = useViewportStore((s) => (inView === null ? null : cardDrawZoom(s.transform[2], inView)));
  const [zoom, setZoom] = useState<number | null>(step);
  useEffect(() => {
    if (step === zoom || step === null) return;
    if (zoom === null) {
      setZoom(step);
      return;
    }
    const timer = setTimeout(() => setZoom(step), PDF_REDRAW_DELAY);
    return () => clearTimeout(timer);
  }, [step, zoom]);
  const count = doc?.numPages ?? 0;
  const shown = count ? Math.min(page, count) : page;
  useEffect(() => {
    if (!doc || width < 1 || zoom === null) return;
    let live = true;
    setError(null);
    const job = renderPdfPage(doc, shown, () => (live ? canvas.current : null), width, undefined, {
      zoom,
      offscreen: true,
    });
    job.done.then(
      (drew) => {
        if (live && drew) setDrawn(shown);
      },
      (cause) => {
        if (live) setError(errorMessage(cause));
      },
    );
    return () => {
      live = false;
      job.cancel();
    };
  }, [doc, shown, width, zoom]);
  const turn = (to: number) => {
    if (to >= 1 && to <= count && to !== shown) actions?.setPage(id, to);
  };
  return (
    <div ref={holder} className="canvas-pdf" data-page={drawn || undefined}>
      {error ? (
        <span className="canvas-placeholder">Couldn't show this PDF: {error}</span>
      ) : (
        !doc && <span className="canvas-placeholder">Loading PDF…</span>
      )}
      <canvas ref={canvas} hidden={!!error || !doc} role="img" aria-label={`${file}, page ${shown}`} />
      {selected && count > 0 && !error && (
        <div className="canvas-pdf-pager nodrag" role="group" aria-label="Page">
          <button
            type="button"
            className="nodrag"
            aria-label="Previous page"
            disabled={shown <= 1}
            onClick={(e) => {
              e.stopPropagation();
              turn(shown - 1);
            }}
          >
            ‹
          </button>
          <span aria-live="polite">
            p. {shown} / {count}
          </span>
          <button
            type="button"
            className="nodrag"
            aria-label="Next page"
            disabled={shown >= count}
            onClick={(e) => {
              e.stopPropagation();
              turn(shown + 1);
            }}
          >
            ›
          </button>
        </div>
      )}
    </div>
  );
}

function LinkCard({ url }: { url: string }) {
  return (
    <div className="canvas-link">
      <ExternalLink size={16} />
      <button type="button" className="nodrag" onClick={() => void openExternal(url)} title="Open in browser">
        {url}
      </button>
    </div>
  );
}
