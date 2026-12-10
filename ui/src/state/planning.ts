import { vaultOperation } from "./vaultSession";
import { useEffect } from "react";
import { create } from "zustand";
import { useUi } from "./ui";
import { dayStamp } from "../daily";
import { vaultStorageKey } from "./vaultStorage";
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
    const title = await useUi.getState().askText({ title: "Planning view name", value: "", placeholder: "My project" });
    if (!title?.trim() || !current()) return;
    const query = await useUi
      .getState()
      .askText({ title: "Task query", value: "task:open", placeholder: "task:open tag:project" });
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
export function useFollowToday() {
  useEffect(() => {
    const follow = () => usePlanning.getState().followToday();
    const visible = () => document.visibilityState === "visible" && follow();
    const timer = window.setInterval(follow, 60_000);
    window.addEventListener("focus", follow);
    document.addEventListener("visibilitychange", visible);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", follow);
      document.removeEventListener("visibilitychange", visible);
    };
  }, []);
}
