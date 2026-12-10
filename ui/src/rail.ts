// The left bar's items, their order and which are hidden. The bar has two groups: destinations that
// open a sidebar (Files, Find, AI) and views that open in the workspace (Board, To-do, …). Items move
// within their group, so the sidebar destinations stay one tab list. Settings is always shown.

export const SIDEBAR_ITEMS = ["notes", "find", "ai"] as const;
export const VIEW_ITEMS = ["board", "todo", "calendar", "graph", "notifications"] as const;
/** Shown or hidden, never moved: pinned to the bottom of the bar. */
export const PINNED_ITEMS = ["feedback"] as const;

export type SidebarItem = (typeof SIDEBAR_ITEMS)[number];
export type ViewItem = (typeof VIEW_ITEMS)[number];
export type RailItem = SidebarItem | ViewItem | (typeof PINNED_ITEMS)[number];
export type RailGroup = "sidebar" | "view";

export interface RailLayout {
  /** Order of the sidebar destinations. */
  sidebar: SidebarItem[];
  /** Order of the views. */
  views: ViewItem[];
  hidden: RailItem[];
}

export const RAIL_LABELS: Record<RailItem, string> = {
  notes: "Files",
  find: "Find",
  ai: "AI",
  board: "Board",
  todo: "To-do list",
  calendar: "Calendar",
  graph: "Graph view",
  notifications: "Notifications",
  feedback: "Send feedback",
};

export const DEFAULT_RAIL: RailLayout = { sidebar: [...SIDEBAR_ITEMS], views: [...VIEW_ITEMS], hidden: [] };

const ALL: readonly string[] = [...SIDEBAR_ITEMS, ...VIEW_ITEMS, ...PINNED_ITEMS];

/** Keeps a saved order's known items, drops unknown ones and puts items it doesn't list yet (added by a
 *  newer version) at their default place, after the items that come before them by default. */
function order<T extends string>(saved: unknown, defaults: readonly T[]): T[] {
  const kept = (Array.isArray(saved) ? saved : []).filter(
    (id, at, all): id is T => defaults.includes(id as T) && all.indexOf(id) === at,
  );
  for (const [at, id] of defaults.entries()) {
    if (kept.includes(id)) continue;
    const before = defaults.slice(0, at).filter((other) => kept.includes(other));
    const after = before.length ? kept.indexOf(before[before.length - 1]) + 1 : 0;
    kept.splice(after, 0, id);
  }
  return kept;
}

export function sanitizeRail(raw: unknown): RailLayout {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const hidden = (Array.isArray(r.hidden) ? r.hidden : []).filter(
    (id, at, all): id is RailItem => typeof id === "string" && ALL.includes(id) && all.indexOf(id) === at,
  );
  return { sidebar: order(r.sidebar, SIDEBAR_ITEMS), views: order(r.views, VIEW_ITEMS), hidden };
}

export const groupOf = (id: RailItem): RailGroup | null =>
  (SIDEBAR_ITEMS as readonly string[]).includes(id)
    ? "sidebar"
    : (VIEW_ITEMS as readonly string[]).includes(id)
      ? "view"
      : null;

const listOf = (layout: RailLayout, group: RailGroup): RailItem[] =>
  group === "sidebar" ? layout.sidebar : layout.views;

function withList(layout: RailLayout, group: RailGroup, list: RailItem[]): RailLayout {
  return group === "sidebar" ? { ...layout, sidebar: list as SidebarItem[] } : { ...layout, views: list as ViewItem[] };
}

/** Moves `id` to index `to` within its group (clamped). */
export function moveTo(layout: RailLayout, id: RailItem, to: number): RailLayout {
  const group = groupOf(id);
  if (!group) return layout;
  const list = listOf(layout, group).filter((other) => other !== id);
  list.splice(Math.max(0, Math.min(list.length, to)), 0, id);
  return withList(layout, group, list);
}

/** Moves `id` one step up (-1) or down (+1) among the *shown* items of its group, so a move is never
 *  spent passing a hidden item. */
export function moveBy(layout: RailLayout, id: RailItem, step: -1 | 1): RailLayout {
  const group = groupOf(id);
  if (!group) return layout;
  const list = listOf(layout, group);
  const shown = list.filter((other) => other === id || !layout.hidden.includes(other));
  const target = shown[shown.indexOf(id) + step];
  return target ? moveTo(layout, id, list.indexOf(target)) : layout;
}

export function canMove(layout: RailLayout, id: RailItem, step: -1 | 1): boolean {
  return moveBy(layout, id, step) !== layout;
}

export function setHidden(layout: RailLayout, id: RailItem, hidden: boolean): RailLayout {
  const without = layout.hidden.filter((other) => other !== id);
  return { ...layout, hidden: hidden ? [...without, id] : without };
}

export const isDefaultRail = (layout: RailLayout) =>
  JSON.stringify(sanitizeRail(layout)) === JSON.stringify(DEFAULT_RAIL);
