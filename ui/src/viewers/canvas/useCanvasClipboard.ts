import { useEffect, useRef } from "react";
import type { Edge, ReactFlowInstance } from "@xyflow/react";
import { useVault } from "../../state/vault";
import { useUi } from "../../state/ui";
import { errorMessage } from "../../ipc/types";
import { vaultOperation } from "../../state/vaultSession";
import { attachmentDir, importPastedImages, pastedImages } from "../paste";
import { newId, type CanvasNode } from "./jsonCanvas";
import { CANVAS_CLIP_TYPE, canvasClipboard, clipOf, clipText, type CanvasClip } from "./history";
import { PASTE_ECHO_MS, PASTE_OFFSET, cardSizeFor, isTyping, type FlowNode } from "./canvasModel";
import { isLastCanvas } from "./canvasFocus";
import type { CanvasState, EditDoc } from "./canvasState";
import { t } from "../../i18n";

/**
 * Copying, duplicating and pasting cards, pasting images as file cards, and the document's paste
 * and copy listeners. Returns what the canvas's key handler and menus need.
 */
export function useCanvasClipboard(
  s: CanvasState,
  path: string,
  flow: ReactFlowInstance<FlowNode, Edge>,
  {
    addCopy,
    editDoc,
    viewCentre,
  }: {
    addCopy: (clip: CanvasClip, offset: { x: number; y: number }) => void;
    editDoc: EditDoc;
    viewCentre: () => { x: number; y: number };
  },
) {
  const selectedIds = () => new Set(s.nodesRef.current.filter((n) => n.selected).map((n) => n.id));
  const duplicate = (ids: ReadonlySet<string>) => {
    s.commitRef.current();
    const clip = clipOf(s.docRef.current, ids);
    if (clip) addCopy(clip, { x: PASTE_OFFSET, y: PASTE_OFFSET });
  };
  const pasteCount = useRef(0);
  /** Keeps the selected cards as the copied ones; null when none are selected. */
  const copyCards = (): CanvasClip | null => {
    s.commitRef.current();
    const clip = clipOf(s.docRef.current, selectedIds());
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
    const waiting = s.cardPaste.current !== undefined;
    window.clearTimeout(s.cardPaste.current);
    s.cardPaste.current = undefined;
    const key = s.keyPaste.current;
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
      void pasteImages(images, flow.screenToFlowPosition(s.lastPointer.current ?? viewCentre()));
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
        useUi.getState().showMessage({
          text: t("Couldn't save the pasted image: {error}", { error: errorMessage(e) }),
          tone: "error",
        });
      return;
    }
    if (!current()) return;
    // The cards find their files in the vault's list.
    await useVault.getState().refresh();
    if (!current() || !s.open.current) return;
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
  // Paste (⌘V or Edit › Paste) and copy on this canvas: while it has the focus, or nothing has and it
  // was used last. WebKit sends the paste to the page's body when the focus isn't in a text field, and
  // enables Paste only if a `beforepaste` is cancelled, so both are heard on the document.
  const onPasteRef = useRef(onPaste);
  onPasteRef.current = onPaste;
  const onCopyRef = useRef(onCopy);
  onCopyRef.current = onCopy;
  useEffect(() => {
    const ours = (e: Event) => {
      if (e.defaultPrevented || s.presentingRef.current) return false;
      const host = s.hostRef.current;
      const active = document.activeElement;
      if (!host?.getClientRects().length || isTyping(e.target) || isTyping(active)) return false;
      if (active && host.contains(active)) return true;
      return isLastCanvas(s.self) && (!active || active === document.body);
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
      return !chosen || chosen.isCollapsed || !!s.hostRef.current?.contains(chosen.anchorNode);
    };
    const beforeCopy = (e: Event) => {
      if (copiesCards(e) && s.nodesRef.current.some((n) => n.selected)) e.preventDefault();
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
  }, [s.self, s.presentingRef, s.hostRef, s.nodesRef]);
  return { selectedIds, duplicate, copyCards, pasteCards };
}
