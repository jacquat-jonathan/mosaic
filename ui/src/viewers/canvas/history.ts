// Undo and redo for the canvas editor (whole-document snapshots taken at each save to the buffer),
// and copies of cards for Duplicate and Paste.

import { newId, type CanvasDoc, type CanvasEdge, type CanvasNode } from "./jsonCanvas";

/** How many steps back ⌘Z can go. */
export const HISTORY_LIMIT = 100;

export class CanvasHistory {
  private past: CanvasDoc[] = [];
  private future: CanvasDoc[] = [];
  /** The card whose typing the last step holds: more typing in it joins that step. */
  private typing: string | null = null;
  private listeners = new Set<() => void>();
  /** Bumped at each change, for `useSyncExternalStore` (the Undo and Redo buttons). */
  version = 0;

  get canUndo() {
    return this.past.length > 0;
  }
  get canRedo() {
    return this.future.length > 0;
  }
  /** Calls `listener` after each change; returns the function that stops it. */
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  private changed() {
    this.version += 1;
    for (const listener of this.listeners) listener();
  }

  /** Remembers `before`, the canvas as it was before a change. `typing` names the card being typed in. */
  record(before: CanvasDoc, typing: string | null = null) {
    const hadFuture = this.future.length > 0;
    this.future = [];
    if (typing !== null && typing === this.typing) {
      if (hadFuture) this.changed();
      return;
    }
    this.typing = typing;
    this.past.push(before);
    if (this.past.length > HISTORY_LIMIT) this.past.shift();
    this.changed();
  }

  /** The canvas one step back, given the current one, or null when there is nothing to undo. */
  undo(current: CanvasDoc): CanvasDoc | null {
    const doc = this.past.pop();
    if (!doc) return null;
    this.typing = null;
    this.future.push(current);
    this.changed();
    return doc;
  }

  redo(current: CanvasDoc): CanvasDoc | null {
    const doc = this.future.pop();
    if (!doc) return null;
    this.typing = null;
    this.past.push(current);
    this.changed();
    return doc;
  }

  /** Forgets the steps redo would bring back, as a new change does (they would undo it). */
  dropFuture() {
    if (!this.future.length) return;
    this.future = [];
    this.changed();
  }

  /** Forgets every step (the file changed on disk: older snapshots would undo that change too). */
  clear() {
    this.past = [];
    this.future = [];
    this.typing = null;
    this.changed();
  }
}

/** Cards and the connections between them, as copied. */
export interface CanvasClip {
  nodes: CanvasNode[];
  edges: CanvasEdge[];
}

/** The chosen cards and the connections that join two of them. */
export function clipOf(doc: CanvasDoc, ids: ReadonlySet<string>): CanvasClip | null {
  const nodes = doc.nodes.filter((n) => ids.has(n.id));
  if (!nodes.length) return null;
  const edges = doc.edges.filter((e) => ids.has(e.fromNode) && ids.has(e.toNode));
  return structuredClone({ nodes, edges });
}

/** A copy of `clip` with fresh ids, moved by `offset`, ready to add to a canvas. */
export function copyOf(clip: CanvasClip, offset: { x: number; y: number }, id: () => string = newId): CanvasClip {
  const ids = new Map(clip.nodes.map((n) => [n.id, id()]));
  return structuredClone({
    // A copy is a new card to move about: it isn't locked like the card it came from, and a note
    // for the AI stays on the card it was left on (the AI would act on it twice).
    nodes: clip.nodes.map(({ locked: _locked, aiNote: _aiNote, ...n }) => ({
      ...n,
      id: ids.get(n.id)!,
      x: n.x + offset.x,
      y: n.y + offset.y,
    })),
    edges: clip.edges.map((e) => ({ ...e, id: id(), fromNode: ids.get(e.fromNode)!, toNode: ids.get(e.toNode)! })),
  });
}

/**
 * The clipboard type a canvas copy writes next to its text: it says the system clipboard holds the
 * cards copied in Mosaic (the value is the copy's `canvasClipboard.id()`), so ⌘V pastes them rather
 * than an image left there by an earlier copy.
 */
export const CANVAS_CLIP_TYPE = "application/x-mosaic-canvas-cards";

/** The copied cards as plain text, for other apps: each card's text, file, link or group label. */
export function clipText(clip: CanvasClip): string {
  return clip.nodes
    .map((n) => (n.type === "file" ? n.file : n.type === "link" ? n.url : n.type === "group" ? n.label : n.text))
    .filter((text): text is string => typeof text === "string" && text.trim() !== "")
    .join("\n\n");
}

/** Cards copied in this window (⌘C), for ⌘V in any canvas, and an id for each copy. */
let clipboard: { clip: CanvasClip; id: string } | null = null;
let copies = 0;
export const canvasClipboard = {
  get: (): CanvasClip | null => clipboard?.clip ?? null,
  id: (): string | null => clipboard?.id ?? null,
  /** Keeps `clip` as the copied cards; returns the copy's id. */
  set: (clip: CanvasClip | null): string | null => {
    clipboard = clip && { clip, id: `${Date.now().toString(36)}-${++copies}` };
    return clipboard?.id ?? null;
  },
};
