// The Board's search and filters, and the named views saved from them. Views are remembered per vault in
// the app's storage, like collapsed lanes; the filters in use are shared by the Board and its sidebar so a
// view picked in the sidebar applies to the Board.

import { create } from "zustand";
import type { PlannerTaskStatus } from "../ipc/types";
import { useUi } from "./ui";
import { PLANNER_STATUSES, statusTitle } from "../views/planner/plannerModel";
import { t, tc } from "../i18n";
import { vaultStorageKey } from "./vaultStorage";

export interface BoardFilters {
  search: string;
  /** "" for every status. */
  status: PlannerTaskStatus | "";
  /** An epic id, "__unassigned", or "" for every epic. */
  epic: string;
  /** How the Board shows its tasks: status columns per epic, or bars on a timeline. */
  layout: BoardLayout;
}

export type BoardLayout = "board" | "timeline";

export interface BoardView extends BoardFilters {
  id: string;
  name: string;
  /** The epic's title when the view was saved, to describe the view without loading the planner. */
  epicTitle?: string;
}

export const NO_FILTERS: BoardFilters = { search: "", status: "", epic: "", layout: "board" };
const STATUSES: string[] = PLANNER_STATUSES.map((item) => item.id);
const storageKey = (root: string) => vaultStorageKey("board-views", root);

export const hasFilters = (f: BoardFilters) => !!(f.search.trim() || f.status || f.epic || f.layout === "timeline");
export const sameFilters = (a: BoardFilters, b: BoardFilters) =>
  a.search.trim() === b.search.trim() && a.status === b.status && a.epic === b.epic && a.layout === b.layout;

function sanitize(raw: unknown): BoardView[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  return raw.flatMap((item) => {
    if (!item || typeof item !== "object") return [];
    const v = item as Record<string, unknown>;
    if (typeof v.id !== "string" || !v.id || seen.has(v.id) || typeof v.name !== "string" || !v.name.trim()) return [];
    seen.add(v.id);
    return [
      {
        id: v.id,
        name: v.name.trim().slice(0, 80),
        search: typeof v.search === "string" ? v.search : "",
        status: STATUSES.includes(String(v.status)) ? (v.status as PlannerTaskStatus) : "",
        epic: typeof v.epic === "string" ? v.epic : "",
        // Views saved before the timeline existed show the Board's columns.
        layout: v.layout === "timeline" ? "timeline" : "board",
        ...(typeof v.epicTitle === "string" && v.epicTitle ? { epicTitle: v.epicTitle.slice(0, 200) } : {}),
      },
    ];
  });
}

export function loadViews(root: string): BoardView[] {
  if (!root) return [];
  try {
    return sanitize(JSON.parse(localStorage.getItem(storageKey(root)) ?? "[]"));
  } catch {
    return [];
  }
}

function saveViews(root: string, views: BoardView[]) {
  if (!root) return;
  try {
    if (views.length) localStorage.setItem(storageKey(root), JSON.stringify(views));
    else localStorage.removeItem(storageKey(root));
  } catch {
    /* Kept for this session only. */
  }
}

const newId = () =>
  typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;

interface BoardViewsState {
  root: string;
  views: BoardView[];
  filters: BoardFilters;
  /** Epic titles by id, from the Board's loads in this vault, so a saved view can name its epic. */
  epicNames: Record<string, string>;
  setEpicNames(names: Record<string, string>): void;
  /** Loads `root`'s views and clears the filters when the vault changes; does nothing for the same vault. */
  use(root: string): void;
  setFilters(patch: Partial<BoardFilters>): void;
  /** Saves the filters in use as a new view and returns it, or the existing view with the same name, updated. */
  save(name: string): BoardView | null;
  /** Renames a view; false when the name is empty or another view already has it. */
  rename(id: string, name: string): boolean;
  remove(id: string): void;
  move(id: string, step: -1 | 1): void;
  /** Applies a saved view; `null` clears the search and filters but keeps the layout. */
  apply(id: string | null): void;
}

export const useBoardViews = create<BoardViewsState>((set, get) => {
  const commit = (views: BoardView[]) => {
    saveViews(get().root, views);
    set({ views });
  };
  return {
    root: "",
    views: [],
    filters: NO_FILTERS,
    epicNames: {},
    setEpicNames: (names) => set({ epicNames: { ...get().epicNames, ...names } }),
    use: (root) => {
      if (root === get().root) return;
      set({ root, views: loadViews(root), filters: NO_FILTERS, epicNames: {} });
    },
    setFilters: (patch) => set({ filters: { ...get().filters, ...patch } }),
    save: (raw) => {
      const name = raw.trim().slice(0, 80);
      if (!name || !get().root) return null;
      const { filters, views, epicNames } = get();
      const epicTitle = epicNames[filters.epic];
      const existing = views.find((view) => view.name.toLowerCase() === name.toLowerCase());
      const view: BoardView = {
        ...filters,
        search: filters.search.trim(),
        id: existing?.id ?? newId(),
        name,
        ...(filters.epic && filters.epic !== "__unassigned" && epicTitle ? { epicTitle } : {}),
      };
      commit(existing ? views.map((other) => (other.id === view.id ? view : other)) : [...views, view]);
      return view;
    },
    rename: (id, raw) => {
      const name = raw.trim().slice(0, 80);
      const views = get().views;
      if (!name || views.some((view) => view.id !== id && view.name.toLowerCase() === name.toLowerCase())) return false;
      commit(views.map((view) => (view.id === id ? { ...view, name } : view)));
      return true;
    },
    remove: (id) => commit(get().views.filter((view) => view.id !== id)),
    move: (id, step) => {
      const views = [...get().views];
      const at = views.findIndex((view) => view.id === id);
      const to = at + step;
      if (at < 0 || to < 0 || to >= views.length) return;
      [views[at], views[to]] = [views[to], views[at]];
      commit(views);
    },
    apply: (id) => {
      const view = id ? get().views.find((other) => other.id === id) : null;
      set({
        filters: view
          ? { search: view.search, status: view.status, epic: view.epic, layout: view.layout }
          : { ...NO_FILTERS, layout: get().filters.layout },
      });
    },
  };
});

/** The saved view the filters in use match, if any. */
export const activeView = (views: BoardView[], filters: BoardFilters) =>
  hasFilters(filters) ? (views.find((view) => sameFilters(view, filters)) ?? null) : null;

/** What a view filters, in words: "Timeline · Blocked · “login” · Epic: Billing". */
export function describeView(view: BoardFilters & { epicTitle?: string }): string {
  const status = STATUSES.includes(view.status) ? statusTitle(view.status) : "";
  const epic = !view.epic
    ? ""
    : view.epic === "__unassigned"
      ? t("Unassigned")
      : t("Epic: {title}", { title: view.epicTitle ?? tc("lane", "another epic") });
  return [
    view.layout === "timeline" ? t("Timeline") : "",
    status,
    view.search.trim()
      ? tc("the search of a saved view, in its description", "“{text}”", { text: view.search.trim() })
      : "",
    epic,
  ]
    .filter(Boolean)
    .join(" · ");
}

/** Shows the Board with its sidebar of saved views, applying `viewId` first when given (`null` clears the
 *  filters). The Board's rail button and ⌘3 use this. */
export function showBoard(viewId?: string | null) {
  if (viewId !== undefined) useBoardViews.getState().apply(viewId);
  useUi.setState({ destination: "board", leftSidebar: true });
  useUi.getState().openView("board");
}
