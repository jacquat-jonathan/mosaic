import { flushSync } from "react-dom";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type MouseEvent as ReactMouseEvent,
} from "react";
import {
  type AriaLabelConfig,
  ReactFlow,
  ReactFlowProvider,
  Background,
  Controls,
  MiniMap,
  ConnectionMode,
  ViewportPortal,
  useReactFlow,
  type NodeChangeset,
  type EdgeChangeset,
  type FitViewOptions,
  type Edge,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import { X, ChevronDown, ChevronUp } from "lucide-react";
import type { Buffer } from "../../state/buffers";
import { useVault } from "../../state/vault";
import { parentOf } from "../../paths";
import { droppedItems, importDropped, isFinderDrag } from "../../actions";
import { vaultPrefs } from "../../state/vaultPreferences";
import { useSettings } from "../../state/settings";
import { useUi, type MenuItem } from "../../state/ui";
import { resolveLink } from "../../links";
import { CodeEditor } from "../CodeEditor";
import { DocumentToolbar } from "../Toolbar";
import { Button, IconButton, Notice, SegmentedControl } from "../../design-system/components";
import { DesignSystemScope } from "../../views/DesignSystemScope";
import "./canvasControls.css";
import {
  CanvasParseError,
  isLocked,
  newId,
  parseCanvas,
  detectCanvasFormat,
  type CanvasDoc,
  type CanvasFormat,
  type CanvasEdge,
  type CanvasNode,
} from "./jsonCanvas";
import { useDark } from "../../theme";
import { BACKGROUND, EdgeMarkers, isShape, type EndName } from "../../diagrams/shapes";
import { liveTitles, withLiveTitles } from "./taskCards";
import { DiagramEdge, edgeEnds, type DiagramEdgeData } from "./DiagramEdge";
import type { HoverMode } from "./flowHighlight";
import { findOnCanvas } from "./canvasFind";
import { align, alignBoxes, distributeBoxes, matchSize, type AlignEdge, type Axis } from "./align";
import { moveCards } from "./arrange";
import { autoLayout } from "./layout";
import { SHAPE_DRAG, type PaletteItem } from "./ShapePalette";
import { canvasToMermaid } from "../../diagrams/canvasToMermaid";
import { exportCanvas } from "../../diagrams/export";
import { treeDragActive, treeDragData } from "../../dragOut";
import { DIAGRAM_TEMPLATES } from "../../diagrams/templates";
import { errorMessage } from "../../ipc/types";
import { openPdf, PdfStale } from "../pdfRender";
import {
  BOARD_TEMPLATES,
  FIT_PADDING,
  GRID,
  TREE_DRAG,
  draggedMove,
  fileStamp,
  isTyping,
  lockFlags,
  paletteCard,
  toFlowEdge,
  withField,
  type FlowNode,
} from "./canvasModel";
import { CardActions } from "./cards/CardActions";
import { NODE_TYPES } from "./cards/nodeTypes";
import { CanvasTools } from "./CanvasTools";
import { heightForText } from "./cards/TextCard";
import { useCanvasState } from "./canvasState";
import { useCanvasDoc } from "./useCanvasDoc";
import { usePresent } from "./usePresent";
import { useCanvasFind } from "./useCanvasFind";
import { useCanvasAiNotes } from "./useCanvasAiNotes";
import { useCanvasTasks } from "./useCanvasTasks";
import { useCanvasWindowKeys } from "./useCanvasWindowKeys";
import { useCanvasClipboard } from "./useCanvasClipboard";
import { useCanvasKeyHandler } from "./canvasKeys";
import { onEdgeContextMenu, onNodeContextMenu, useColorPicker, type CanvasMenuActions } from "./canvasMenus";
import { markCanvasUsed } from "./canvasFocus";
import { t, tc } from "../../i18n";

const EDGE_TYPES = { diagram: DiagramEdge };
/**
 * From this many cards, only the cards and connections in view are drawn: hovering, dragging and
 * panning then cost what is on screen, not the whole canvas. Smaller canvases draw everything, so a
 * card scrolled into view never has to draw itself again.
 */
const DRAW_IN_VIEW_FROM = 150;
const FIT_VIEW_OPTIONS: FitViewOptions = { padding: FIT_PADDING };
const PRO_OPTIONS = { hideAttribution: true };

/** `fn` as a function that keeps its identity across renders and always runs the latest `fn`. */
function useStableHandler<A extends unknown[], R>(fn: (...args: A) => R): (...args: A) => R {
  const latest = useRef(fn);
  latest.current = fn;
  return useCallback((...args: A) => latest.current(...args), []);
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
      <DocumentToolbar label={t("Canvas controls")}>
        <SegmentedControl<"canvas" | "source">
          label={t("Canvas view")}
          value={showSource ? "source" : "canvas"}
          onChange={setMode}
          options={[
            { value: "canvas", label: t("Canvas") },
            { value: "source", label: t("Source") },
          ]}
        />
        {parsed.error && (
          <Notice tone="error">
            {t("Can't display this canvas: {error}. The file is left untouched — fix it in Source.", {
              error: parsed.error,
            })}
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

/** React Flow's own words (its controls, and what it tells a screen reader), in the interface language. */
function flowAriaLabels(): Partial<AriaLabelConfig> {
  return {
    "node.a11yDescription.default": t(
      "Press enter or space to select a node. You can then use the arrow keys to move the node around. Press delete to remove it and escape to cancel.",
    ),
    "node.a11yDescription.keyboardDisabled": t(
      "Press enter or space to select a node. Press delete to remove it and escape to cancel.",
    ),
    "node.a11yDescription.ariaLiveMessage": ({ direction, x, y }) =>
      direction === "up"
        ? t("Moved selected node up. New position, x: {x}, y: {y}", { x, y })
        : direction === "down"
          ? t("Moved selected node down. New position, x: {x}, y: {y}", { x, y })
          : direction === "left"
            ? t("Moved selected node left. New position, x: {x}, y: {y}", { x, y })
            : t("Moved selected node right. New position, x: {x}, y: {y}", { x, y }),
    "edge.a11yDescription.default": t(
      "Press enter or space to select an edge. You can then press delete to remove it or escape to cancel.",
    ),
    "controls.ariaLabel": t("Control Panel"),
    "controls.zoomIn.ariaLabel": t("Zoom In"),
    "controls.zoomOut.ariaLabel": t("Zoom Out"),
    "controls.fitView.ariaLabel": t("Fit View"),
    "controls.interactive.ariaLabel": t("Toggle Interactivity"),
    "minimap.ariaLabel": t("Mini Map"),
    "handle.ariaLabel": t("Handle"),
  };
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
  const s = useCanvasState(initial, path);
  const {
    docRef,
    canUndo,
    canRedo,
    strayTasks,
    setStrayTasks,
    trashingStray,
    grownRef,
    userSizedRef,
    commitRef,
    onText,
    setNodes,
    edges,
    setEdges,
    nodesRef,
    edgesRef,
    editDocRef,
    presenting,
    hostRef,
    hoverMode,
    open,
    self,
    lastPointer,
    cardPaste,
  } = s;
  const { onOverflow, showDoc, editDoc, addCopy, undoStep, redoStep } = useCanvasDoc(s, initial, path, format);
  const dark = useDark();

  const { setHovered, pickedFlow, setPickedFlow, shownBase, flowNames, changeHoverMode, present } = usePresent(s, flow);
  const {
    shown,
    findQuery,
    setFindQuery,
    findAt,
    setFindAt,
    findHits,
    findInput,
    openFind,
    openFindRef,
    closeFind,
    showHit,
    stepFind,
  } = useCanvasFind(s, flow, shownBase);
  /** Sets `key` to `value` on the cards `ids` (removed when it equals `fallback`), as one step. */
  const setCardsField = (ids: Iterable<string>, key: string, value: unknown, fallback?: unknown) => {
    const set = new Set(ids);
    editDoc((doc) => ({
      ...doc,
      nodes: doc.nodes.map((n) => (set.has(n.id) ? withField(n, key, value, fallback) : n)),
    }));
  };
  const { aiNoteCount, editAiNote, aiNotesMenu } = useCanvasAiNotes(s, path, { showDoc, showHit, setCardsField });
  // The language is fixed for the page's life (a change reloads it).
  const ariaLabelConfig = useMemo(flowAriaLabels, []);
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
  /** The middle of the canvas on screen. */
  const viewCentre = () => {
    const box = hostRef.current?.getBoundingClientRect();
    return box
      ? { x: box.left + box.width / 2, y: box.top + box.height / 2 }
      : { x: window.innerWidth / 2, y: window.innerHeight / 2 };
  };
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
    [flow, path, onText, nodesRef, setNodes, commitRef],
  );
  const { makeBoardTasks, addTaskCard, trashStrayTasks, dependencyItem, onConnect, onConnectEnd } = useCanvasTasks(
    s,
    path,
    flow,
    { editDoc, addNode, viewCentre },
  );
  /** Sets one card's field (removed when it equals `fallback`) as one step, for the cards themselves. */
  const setCardField = useCallback(
    (id: string, key: string, value: unknown, fallback?: unknown) =>
      editDocRef.current((doc) => ({
        ...doc,
        nodes: doc.nodes.map((n) => (n.id === id ? withField(n, key, value, fallback) : n)),
      })),
    [editDocRef],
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
    // A big canvas draws only the cards in view (DRAW_IN_VIEW_FROM), and a card's text is measured
    // on the page: bring them all into view first, then measure once they are drawn.
    const drawn = (id: string) => hostRef.current?.querySelector(`.react-flow__node[data-id="${CSS.escape(id)}"]`);
    if (ids.some((id) => !drawn(id))) {
      void flow
        .fitView({ nodes: ids.map((id) => ({ id })), padding: FIT_PADDING, duration: 0 })
        .then(() => requestAnimationFrame(() => requestAnimationFrame(() => fitDrawnToText(ids))));
      return;
    }
    fitDrawnToText(ids);
  };
  const fitDrawnToText = (ids: string[]) => {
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
  /** Asks which page of its PDF a file card shows (1 to the PDF's page count), as one step. */
  const askPage = async (id: string, file: string, current: number) => {
    const ui = useUi.getState();
    const pdf = openPdf(file, fileStamp(useVault.getState().entries, file) ?? "");
    let count: number;
    try {
      count = (await pdf.promise).numPages;
    } catch (e) {
      if (!(e instanceof PdfStale))
        ui.showMessage({ text: t("Couldn't open this PDF: {error}", { error: errorMessage(e) }), tone: "error" });
      return;
    } finally {
      pdf.release();
    }
    if (!open.current) return;
    const text = await ui.askText({
      title: t("Show page (1–{count})", { count }),
      value: String(Math.min(current, count)),
    });
    if (text === null || !open.current) return;
    const page = /^\s*\d+\s*$/.test(text) ? Number(text) : Number.NaN;
    if (!(page >= 1 && page <= count)) {
      ui.showMessage({
        text: t("There is no page “{text}”: this PDF has pages 1 to {count}.", { text: text.trim(), count }),
        tone: "error",
      });
      return;
    }
    setCardField(id, "page", page, 1);
  };

  // The task picker answers after a load: add only if this editor is still open.
  useEffect(() => {
    open.current = true;
    return () => {
      open.current = false;
    };
  }, [open]);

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
        label: t("Align"),
        disabled: cards.length < 2,
        children: [
          { label: t("Left edges"), action: align("left") },
          { label: t("Centres"), action: align("center") },
          { label: t("Right edges"), action: align("right") },
          { label: "", separator: true },
          { label: t("Top edges"), action: align("top") },
          { label: t("Middles"), action: align("middle") },
          { label: t("Bottom edges"), action: align("bottom") },
        ],
      },
      {
        label: t("Distribute"),
        disabled: cards.length < 3,
        children: [
          { label: t("Horizontally"), action: spread("horizontal") },
          { label: t("Vertically"), action: spread("vertical") },
        ],
      },
      ...(refId && ids.has(refId)
        ? [
            {
              label: t("Match size"),
              disabled: cards.length < 2,
              children: (
                [
                  [t("Width of this card"), "width"],
                  [t("Height of this card"), "height"],
                  [t("Size of this card"), "both"],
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

  useEffect(() => () => window.clearTimeout(cardPaste.current), [cardPaste]);

  const { undoKey } = useCanvasWindowKeys(s, { undoStep, redoStep, openFindRef });
  const { selectedIds, duplicate, copyCards, pasteCards } = useCanvasClipboard(s, path, flow, {
    addCopy,
    editDoc,
    viewCentre,
  });
  const { onCanvasKey } = useCanvasKeyHandler(s, flow, {
    editDoc,
    undoKey,
    copyCards,
    pasteCards,
    duplicate,
    selectedIds,
    openFind,
  });

  // Dragging a group carries the cards inside it, like Obsidian.
  const groupDrag = useRef<{
    id: string;
    start: { x: number; y: number };
    members: Map<string, { x: number; y: number }>;
  } | null>(null);

  // Alignment guides while one card is dragged (not a group carrying its cards, not a multi-selection).
  const [guides, setGuides] = useState<{ x?: number; y?: number }>({});

  const onNodesChange = useCallback(
    (changes: NodeChangeset<FlowNode>) => {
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
    },
    [nodesRef, setNodes, userSizedRef, setEdges, commitRef],
  );

  const onNodeDragStart = useCallback(
    (_e: unknown, n: FlowNode) => {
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
        if (m.position.x >= x0 && m.position.y >= y0 && m.position.x + mw <= x0 + w && m.position.y + mh <= y0 + h)
          members.set(m.id, { ...m.position });
      }
      groupDrag.current = { id: n.id, start: { ...n.position }, members };
    },
    [nodesRef],
  );
  const onNodeDragStop = useCallback(() => {
    groupDrag.current = null;
  }, []);

  const onEdgesChange = useCallback(
    (changes: EdgeChangeset<Edge>) => {
      setEdges((es) => changes.applyTo(es));
      if (changes.getByType("remove").length) queueMicrotask(() => commitRef.current());
    },
    [setEdges, commitRef],
  );

  const setNodeField = (id: string, patch: Partial<CanvasNode>) => {
    setNodes((ns) =>
      ns.map((n) => (n.id === id ? { ...n, data: { ...n.data, node: { ...n.data.node, ...patch } } } : n)),
    );
    queueMicrotask(() => commitRef.current());
  };

  const { colorInput, applyColor, colorTimer, pickColor } = useColorPicker();
  const menuActions: CanvasMenuActions = {
    nodesRef,
    edgesRef,
    commitRef,
    setNodes,
    setEdges,
    editDoc,
    setCardsField,
    setNodeField,
    askPage,
    fitToText,
    arrangeItems,
    makeBoardTasks,
    editAiNote,
    duplicate,
    dependencyItem,
    onNodesChange,
    onEdgesChange,
    pickColor,
  };
  // React Flow hands its handlers to every card and connection: new functions on each render
  // would redraw all of them, so these keep their identity and call the latest code.
  const onNodeMenu = useStableHandler((e: ReactMouseEvent, n: FlowNode) => onNodeContextMenu(menuActions, e, n));
  const onEdgeMenu = useStableHandler((e: ReactMouseEvent, edge: Edge) => onEdgeContextMenu(menuActions, e, edge));
  const onNodeMouseEnter = useStableHandler((_e: ReactMouseEvent, n: FlowNode) => {
    if (!presenting) setHovered(n.id);
  });
  const onNodeMouseLeave = useCallback(() => setHovered(null), [setHovered]);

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
    const p = await useUi.getState().askText({
      title: t("Add a file card"),
      value: "",
      placeholder: t("Vault path or note name, e.g. Projects/Plan"),
    });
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
    // biome-ignore lint/a11y/noNoninteractiveElementInteractions: a11y baseline
    // biome-ignore lint/a11y/noStaticElementInteractions: a11y baseline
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
        markCanvasUsed(self);
      }}
      onPointerDownCapture={(e) => {
        markCanvasUsed(self);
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
          onGroup={() => addNode({ type: "group", label: t("Group") })}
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
                  label: t("Copy as Mermaid"),
                  action: () => {
                    void navigator.clipboard
                      .writeText(canvasToMermaid(docRef.current))
                      .catch((e) =>
                        useVault.getState().setError(t("Couldn't copy: {error}", { error: errorMessage(e) })),
                      );
                  },
                },
                { label: t("Present"), action: present },
                {
                  label: t("Insert template"),
                  // Boards first (the ones made for a whiteboard), then the diagrams.
                  children: [
                    ...DIAGRAM_TEMPLATES.filter((template) => BOARD_TEMPLATES.includes(template.id)),
                    ...DIAGRAM_TEMPLATES.filter(
                      (template) => template.id !== "blank" && !BOARD_TEMPLATES.includes(template.id),
                    ),
                  ].map((template) => ({
                    label: t(template.label),
                    detail: t(template.detail),
                    action: () => insertTemplate(template.content),
                  })),
                },
                { label: "", separator: true },
                {
                  label: t("Show minimap"),
                  checked: showMinimap,
                  action: () => useSettings.getState().set("canvasMinimap", !showMinimap),
                },
                {
                  label: t("Snap to grid"),
                  checked: snapToGrid,
                  action: () => useSettings.getState().set("canvasSnapToGrid", !snapToGrid),
                },
                { label: "", separator: true },
                {
                  label: t("Hover shows"),
                  children: [
                    [t("Neighbouring cards"), "neighbours"],
                    [t("Whole paths along the arrows"), "arrows"],
                  ].map(([label, mode]) => ({
                    label,
                    checked: hoverMode === mode,
                    detail: t("When the connections have no flow names"),
                    action: () => changeHoverMode(mode as HoverMode),
                  })),
                },
                ...(flowNames.length
                  ? [
                      {
                        label: t("Show flow"),
                        children: [
                          {
                            label: tc("no flow shown", "None"),
                            checked: !pickedFlow,
                            action: () => setPickedFlow(null),
                          },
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
                  label: t("Export as {format}", { format: format.toUpperCase() }),
                  action: () =>
                    void exportCanvas(path, withLiveTitles(docRef.current), format).catch((e) =>
                      useVault.getState().setError(t("Couldn't export: {error}", { error: errorMessage(e) })),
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
          <span> {tc("presentation controls", "· ← → to move, Esc to stop")}</span>
        </DesignSystemScope>
      )}
      <CardActions.Provider value={cardActions}>
        <ReactFlow<FlowNode, Edge>
          ariaLabelConfig={ariaLabelConfig}
          className={shownBase.dimming ? "canvas-dimming" : undefined}
          nodes={shown.nodes}
          edges={shown.edges}
          onlyRenderVisibleElements={shown.nodes.length >= DRAW_IN_VIEW_FROM}
          nodeTypes={NODE_TYPES}
          edgeTypes={EDGE_TYPES}
          onNodeMouseEnter={onNodeMouseEnter}
          onNodeMouseLeave={onNodeMouseLeave}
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
          onNodeDragStart={onNodeDragStart}
          onNodeDragStop={onNodeDragStop}
          onNodeContextMenu={onNodeMenu}
          onEdgeContextMenu={onEdgeMenu}
          connectionMode={ConnectionMode.Loose}
          zoomOnDoubleClick={false}
          // Deleting is handled by the canvas's own key handler, so Backspace elsewhere in the window
          // never deletes the canvas selection.
          deleteKeyCode={null}
          forceColorMode={dark ? "dark" : "light"}
          minZoom={0.1}
          maxZoom={4}
          fitView
          fitViewOptions={FIT_VIEW_OPTIONS}
          proOptions={PRO_OPTIONS}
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
            aria-label={t("Find on canvas")}
            placeholder={t("Find on canvas")}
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
                ? t("{number} of {count}", {
                    number: Math.min(findAt, findHits.length - 1) + 1,
                    count: findHits.length,
                  })
                : t("No matches")
              : ""}
          </span>
          <IconButton label={t("Previous match")} disabled={!findHits.length} onClick={() => stepFind(-1)}>
            <ChevronUp size={16} aria-hidden />
          </IconButton>
          <IconButton label={t("Next match")} disabled={!findHits.length} onClick={() => stepFind(1)}>
            <ChevronDown size={16} aria-hidden />
          </IconButton>
          <IconButton label={t("Close find")} onClick={closeFind}>
            <X size={16} aria-hidden />
          </IconButton>
        </DesignSystemScope>
      )}
      {strayTasks.length > 0 && !presenting && (
        <DesignSystemScope className="canvas-stray-tasks" role="status">
          <span>
            {strayTasks.length === 1
              ? t("1 Board task made from this note is still on the Board")
              : t("{count} Board tasks made from these notes are still on the Board", { count: strayTasks.length })}
          </span>
          <Button
            disabled={trashingStray}
            title={t("Move them to the Board's trash, where they can be restored")}
            onClick={() => void trashStrayTasks()}
          >
            {t("Move to trash")}
          </Button>
          <IconButton label={t("Dismiss")} disabled={trashingStray} onClick={() => setStrayTasks([])}>
            <X size={16} aria-hidden />
          </IconButton>
        </DesignSystemScope>
      )}
    </div>
  );
}
