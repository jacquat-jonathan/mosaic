import { useCallback, useRef, useState, useSyncExternalStore } from "react";
import type { Edge } from "@xyflow/react";
import type { CanvasDoc } from "./jsonCanvas";
import { hoverModeOf, type HoverMode } from "./flowHighlight";
import { CanvasHistory } from "./history";
import { toFlow, type FlowNode } from "./canvasModel";

/** A presentation: the steps it goes through (groups and frames, else the whole canvas) and the one shown. */
export type Presenting = {
  steps: { x: number; y: number; width: number; height: number; label: string }[];
  index: number;
};

/** One change to the whole canvas, as one step for ⌘Z (see `editDoc` in useCanvasDoc). */
export type EditDoc = (change: (doc: CanvasDoc) => CanvasDoc, select?: ReadonlySet<string>) => void;

/**
 * The canvas editor's shared state: every piece of state or ref that more than one of its hooks
 * reads or writes. CanvasFlow calls it first and hands the result to each feature hook.
 */
export function useCanvasState(initial: CanvasDoc, path: string) {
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
  /** Writes the flow back to the file (`commit` in useCanvasDoc, which sets it on each render). */
  const commitRef = useRef<(opts?: { fold?: string }) => void>(() => {});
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
  /** `editDoc` of useCanvasDoc, which sets it on each render. */
  const editDocRef = useRef<EditDoc>(() => {});

  // Presenting: full window, stepping through groups and frames; connections keep flowing.
  const [presenting, setPresenting] = useState<Presenting | null>(null);
  const presentingRef = useRef(false);
  presentingRef.current = !!presenting;
  const hostRef = useRef<HTMLDivElement>(null);
  const [hoverMode, setHoverMode] = useState<HoverMode>(() => hoverModeOf(initial));

  // The task picker answers after a load: add only if this editor is still open.
  const open = useRef(true);
  /** This editor, for the canvas used last (see canvasFocus.ts). */
  const self = useRef({}).current;
  /** The pointer's last place over the canvas (screen coordinates), for pasted images and menus. */
  const lastPointer = useRef<{ x: number; y: number } | null>(null);
  /** Copied cards waiting to go in with ⌘V, unless the paste brings an image (see onCanvasKey). */
  const cardPaste = useRef<number | undefined>(undefined);
  /**
   * The last ⌘V on this canvas (`performance.now()`), whether its paste is done (by its paste event,
   * or by the fallback when none came in time) and whether its paste event has come. In the app an
   * unhandled ⌘V goes to the menu bar and its paste event comes back later, after the fallback may
   * have pasted. A key press has one paste event: a further one (Edit › Paste) is a paste of its own.
   */
  const keyPaste = useRef<{ at: number; done: boolean; heard: boolean } | null>(null);

  return {
    docRef,
    history,
    canUndo,
    canRedo,
    madeTasks,
    strayTasks,
    setStrayTasks,
    trashingStray,
    setTrashingStray,
    typingRef,
    grownRef,
    lastTypedRef,
    userSizedRef,
    growCountRef,
    commitRef,
    onText,
    nodes,
    setNodes,
    edges,
    setEdges,
    nodesRef,
    edgesRef,
    editDocRef,
    presenting,
    setPresenting,
    presentingRef,
    hostRef,
    hoverMode,
    setHoverMode,
    open,
    self,
    lastPointer,
    cardPaste,
    keyPaste,
  };
}

export type CanvasState = ReturnType<typeof useCanvasState>;
