import type { KeyboardEvent as ReactKeyboardEvent } from "react";
import type { Edge, ReactFlowInstance } from "@xyflow/react";
import { newId, type CanvasNode } from "./jsonCanvas";
import { canvasClipboard } from "./history";
import { childPlacement, siblingPlacement } from "./mindMap";
import { PASTE_FALLBACK_MS, isTyping, type FlowNode } from "./canvasModel";
import type { CanvasState, EditDoc } from "./canvasState";
import type { useCanvasWindowKeys } from "./useCanvasWindowKeys";
import type { useCanvasClipboard } from "./useCanvasClipboard";

type Clipboard = ReturnType<typeof useCanvasClipboard>;

/**
 * The canvas's own key handler (`onCanvasKey`): delete, undo and redo, copy, paste, duplicate,
 * Find, and the mind-map keys. It only builds callbacks: it has no effects of its own.
 */
export function useCanvasKeyHandler(
  s: CanvasState,
  flow: ReactFlowInstance<FlowNode, Edge>,
  {
    editDoc,
    undoKey,
    copyCards,
    pasteCards,
    duplicate,
    selectedIds,
    openFind,
  }: {
    editDoc: EditDoc;
    undoKey: ReturnType<typeof useCanvasWindowKeys>["undoKey"];
    copyCards: Clipboard["copyCards"];
    pasteCards: Clipboard["pasteCards"];
    duplicate: Clipboard["duplicate"];
    selectedIds: Clipboard["selectedIds"];
    openFind: () => void;
  },
) {
  // Keys work only while the canvas has the focus (a card, a connection, the canvas itself or its
  // toolbar, whose events reach the canvas through the portal), never while typing in a card or
  // anywhere else in the window.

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
    s.nodesRef.current = s.nodesRef.current.map((n) => (n.id === nid ? { ...n, data: { ...n.data, fresh: true } } : n));
    s.setNodes(s.nodesRef.current);
    // Keep it in view.
    const box = s.hostRef.current?.getBoundingClientRect();
    const corner = flow.flowToScreenPosition({ x: added.x + added.width, y: added.y + added.height });
    const origin = flow.flowToScreenPosition({ x: added.x, y: added.y });
    if (box && (origin.x < box.left || origin.y < box.top || corner.x > box.right || corner.y > box.bottom))
      void flow.setCenter(added.x + added.width / 2, added.y + added.height / 2, { zoom: flow.getZoom(), duration: 0 });
  };
  /** Tab and Enter count for the mind map only on the canvas or a card, not on a button or field. */
  const onCanvasOrCard = (target: EventTarget) =>
    target === s.hostRef.current ||
    (target instanceof HTMLElement &&
      (target.classList.contains("react-flow__pane") || target.classList.contains("react-flow__node")));

  const onCanvasKey = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (s.presenting || isTyping(e.target)) return;
    const mod = e.metaKey || e.ctrlKey;
    const key = e.key.toLowerCase();
    if (!mod && (e.key === "Backspace" || e.key === "Delete")) {
      const nodes = s.nodesRef.current.filter((n) => n.selected);
      const edges = s.edgesRef.current.filter((x) => x.selected);
      if (!nodes.length && !edges.length) return;
      // The focused card is about to go: keep the keyboard on the canvas for ⌘Z.
      s.hostRef.current?.focus({ preventScroll: true });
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
      s.keyPaste.current = press;
      window.clearTimeout(s.cardPaste.current);
      s.cardPaste.current = undefined;
      if (!canvasClipboard.get()) return;
      // No paste event came in time (the system had nothing to paste): the cards go in all the same.
      s.cardPaste.current = window.setTimeout(() => {
        s.cardPaste.current = undefined;
        if (press.done || !s.open.current) return;
        press.done = true;
        pasteCards();
      }, PASTE_FALLBACK_MS);
      return;
    } else if (mod && key === "d") {
      duplicate(selectedIds());
    } else if (mod && !e.shiftKey && !e.altKey && key === "f") {
      openFind();
    } else if (!mod && !e.shiftKey && !e.altKey && (e.key === "Tab" || e.key === "Enter") && onCanvasOrCard(e.target)) {
      const selected = s.nodesRef.current.filter((n) => n.selected);
      const card = selected.length === 1 ? selected[0].data.node : undefined;
      if (card?.type !== "text" || card.task || s.edgesRef.current.some((x) => x.selected)) return;
      addMindMapCard(card.id, e.key === "Tab" ? "child" : "sibling");
    } else return;
    e.preventDefault();
    e.stopPropagation();
  };
  return { onCanvasKey, onCanvasOrCard, addMindMapCard };
}
