import { useEffect, useRef, type RefObject } from "react";
import { forgetCanvas, isLastCanvas } from "./canvasFocus";
import type { CanvasState } from "./canvasState";

/**
 * Undo and redo keys (`undoKey`, which the canvas's own key handler also uses), and the window's
 * keys for the canvas used last when nothing has the keyboard: undo, redo and Find.
 */
export function useCanvasWindowKeys(
  s: Pick<CanvasState, "self" | "presentingRef" | "hostRef">,
  {
    undoStep,
    redoStep,
    openFindRef,
  }: { undoStep: () => void; redoStep: () => void; openFindRef: RefObject<() => void> },
) {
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
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (!isLastCanvas(s.self) || e.defaultPrevented || s.presentingRef.current) return;
      const active = document.activeElement;
      if (active && active !== document.body) return;
      if (!s.hostRef.current?.getClientRects().length) return;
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
      forgetCanvas(s.self);
    };
  }, [s.self, s.presentingRef, s.hostRef, openFindRef]);
  return { undoKey };
}
