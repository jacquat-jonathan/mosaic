import { vaultOperation } from "./vaultSession";
import { useEffect } from "react";
import { create } from "zustand";
import { useUi } from "./ui";
import { dayStamp } from "../daily";
import { vaultStorageKey } from "./vaultStorage";
import { useVisibleInterval } from "./visible";
import { t, tc } from "../i18n";
export interface PlanningView {
  id: string;
  title: string;
  query: string;
}
interface Planning {
  root: string | null;
  views: PlanningView[];
  selectedDay: string;
  restore(root: string): void;
  /** Moves the day on to today once the date has changed. */
  followToday(): void;
  create(): Promise<void>;
}
export const usePlanning = create<Planning>((set, get) => ({
  root: null,
  views: [],
  selectedDay: dayStamp(),
  restore(root) {
    let views: PlanningView[] = [];
    try {
      const v = JSON.parse(localStorage.getItem(vaultStorageKey("planning", root)) ?? "[]");
      if (Array.isArray(v))
        views = v.filter((x) => typeof x.id === "string" && typeof x.title === "string" && typeof x.query === "string");
    } catch {
      /* Empty on invalid storage. */
    }
    set({ root, views, selectedDay: dayStamp() });
  },
  followToday() {
    const today = dayStamp();
    if (get().selectedDay !== today) set({ selectedDay: today });
  },
  async create() {
    const current = vaultOperation();
    const root = get().root;
    const title = await useUi
      .getState()
      .askText({ title: t("Planning view name"), value: "", placeholder: t("My project") });
    if (!title?.trim() || !current()) return;
    const query = await useUi.getState().askText({
      title: t("Task query"),
      value: "task:open",
      placeholder: tc("example query", "task:open tag:project"),
    });
    if (!query?.trim() || root !== get().root || !current()) return;
    const id = crypto.randomUUID();
    const views = [...get().views, { id, title: title.trim(), query: query.trim() }];
    try {
      localStorage.setItem(vaultStorageKey("planning", String(root)), JSON.stringify(views));
      set({ views });
      useUi.getState().openView("planning", id);
    } catch {
      /* Keep the view usable for this session. */ set({ views });
    }
  },
}));

/** Keeps `selectedDay` on today while the app stays open overnight: checked every minute and when
 *  the window comes back. */
const follow = () => usePlanning.getState().followToday();

export function useFollowToday() {
  // Every minute while the window is visible, and at once when it is shown again.
  useVisibleInterval(follow, 60_000);
  useEffect(() => {
    window.addEventListener("focus", follow);
    return () => window.removeEventListener("focus", follow);
  }, []);
}
