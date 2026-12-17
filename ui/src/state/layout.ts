// The panes (split views) and their tabs: the layout's types and pure helpers, the pane ids, and the
// vault whose layout is remembered. useWorkspace (workspace.ts) holds the panes themselves.

export interface Pane {
  id: string;
  tabs: string[];
  active: string | null;
  /** Relative size (flex-grow) within the split. */
  size?: number;
  /** Pinned tabs: kept at the start of the strip, never replaced by opening another file. */
  pinned?: string[];
}

/** Keeps a pane's pinned tabs real and in front of the others, in their own order. */
export function withPins(pane: Pane): Pane {
  const pinned = pane.tabs.filter((tab) => pane.pinned?.includes(tab));
  if (!pinned.length) {
    if (!pane.pinned) return pane;
    const { pinned: _, ...rest } = pane;
    return rest;
  }
  return { ...pane, pinned, tabs: [...pinned, ...pane.tabs.filter((tab) => !pinned.includes(tab))] };
}

export type SplitDirection = "row" | "column";

/** Accept the original string-tab layout and sanitize it before using it as workspace state. */
export function migrateLayout(value: unknown): { panes: Pane[]; direction: SplitDirection; focused: string } | null {
  if (!value || typeof value !== "object") return null;
  const saved = value as { panes?: unknown; direction?: unknown; focused?: unknown };
  if (!Array.isArray(saved.panes)) return null;
  const panes: Pane[] = saved.panes
    .filter((p) => p && Array.isArray(p.tabs))
    .map((p, i) => {
      const tabs: string[] = [
        ...new Set<string>(p.tabs.filter((t: unknown): t is string => typeof t === "string" && !!t)),
      ];
      return withPins({
        id: typeof p.id === "string" ? p.id : `restored-${i}`,
        tabs,
        active: tabs.includes(p.active) ? p.active : (tabs[0] ?? null),
        size: typeof p.size === "number" && Number.isFinite(p.size) && p.size > 0 ? p.size : 1,
        pinned: Array.isArray(p.pinned) ? p.pinned.filter((t: unknown): t is string => typeof t === "string") : [],
      });
    });
  if (!panes.length) return null;
  return {
    panes,
    direction: saved.direction === "column" ? "column" : "row",
    focused: panes.some((p) => p.id === saved.focused) ? (saved.focused as string) : panes[0].id,
  };
}

let paneSeq = 1;
export const newPaneId = () => `pane-${paneSeq++}`;

let layoutRoot: string | null = null;
/** The vault root whose layout is being remembered, or null while none is. */
export const getLayoutRoot = () => layoutRoot;
export function setLayoutRoot(root: string | null) {
  layoutRoot = root;
}

/**
 * Puts this module's state back for the next test. Tests only.
 * By kind of value: a counter that guards against stale work (an epoch or generation) is bumped,
 * never rewound, so work still in flight from an earlier test finds itself stale; a held promise goes
 * back to its initial value; a timer is cleared; a subscription is unlistened through its stored
 * function, then its flag or handle is reset; anything else goes back to its declared initial value.
 * `paneSeq` counts like a generation: the workspace store keeps the pane ids it was given (its first
 * pane is made when it loads), so a rewound count would hand out an id a pane already has.
 */
export function resetLayoutForTests() {
  // Pane id counter: bumped.
  paneSeq++;
  // The rest: its initial value.
  layoutRoot = null;
}

/** Keep pane weights well-conditioned after removing a split; a lone pane always owns the workspace. */
export function normalizePaneSizes(panes: Pane[]): Pane[] {
  if (panes.length === 1) return [{ ...panes[0], size: 1 }];
  const total = panes.reduce((sum, pane) => sum + (pane.size ?? 1), 0);
  return panes.map((pane) => ({ ...pane, size: ((pane.size ?? 1) * panes.length) / total }));
}
