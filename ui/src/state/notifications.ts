import { vaultOperation } from "./vaultSession";
import { create } from "zustand";
import { api, onPlannerChanged } from "../ipc/api";
import type { PlannerTask } from "../ipc/types";
import { dayStamp } from "../daily";
import { deriveNotifications, type Notification, type Upcoming } from "../notifications/registry";
import { registerBuiltInSources } from "../notifications/sources";
import { pickBanners } from "../notifications/deliver";
import { appInBackground, notifyNative } from "../notifications/native";
import { useAttention } from "./attention";
import { useReview } from "./review";

registerBuiltInSources();

/** Read and dismissed notification ids, per vault. The notifications themselves are derived. */
interface Seen {
  read: string[];
  dismissed: string[];
}
const key = (root: string) => `mosaic:notifications:${root}`;
const MAX_IDS = 500;

export function loadSeen(root: string): Seen {
  try {
    const v: unknown = JSON.parse(localStorage.getItem(key(root)) ?? "{}");
    const ids = (x: unknown) => (Array.isArray(x) ? x.filter((i): i is string => typeof i === "string") : []);
    const o = (v && typeof v === "object" ? v : {}) as Record<string, unknown>;
    return { read: ids(o.read), dismissed: ids(o.dismissed) };
  } catch {
    return { read: [], dismissed: [] };
  }
}

interface NotificationState {
  root: string | null;
  tasks: PlannerTask[];
  upcoming: Upcoming[];
  /** Everything currently derived, including dismissed and read items. */
  all: Notification[];
  read: Set<string>;
  dismissed: Set<string>;
  /** Not dismissed, newest first. */
  visible(): Notification[];
  unreadCount(): number;
  recompute(now?: Date): void;
  refreshTasks(): Promise<void>;
  refreshUpcoming(): Promise<void>;
  markRead(ids: string[]): void;
  dismiss(ids: string[]): void;
  markAllRead(): void;
  dismissAll(): void;
}

export const useNotifications = create<NotificationState>((set, get) => {
  const persist = (read: Set<string>, dismissed: Set<string>) => {
    const root = get().root;
    // Bounded so storage can't grow forever; the oldest ids go first.
    const trim = (s: Set<string>) => [...s].slice(-MAX_IDS);
    if (root) {
      try {
        localStorage.setItem(key(root), JSON.stringify({ read: trim(read), dismissed: trim(dismissed) }));
      } catch {
        /* Still works for this session. */
      }
    }
    set({ read, dismissed });
  };
  return {
    root: null,
    tasks: [],
    upcoming: [],
    all: [],
    read: new Set(),
    dismissed: new Set(),
    visible: () => get().all.filter((n) => !get().dismissed.has(n.id)),
    unreadCount: () =>
      get()
        .visible()
        .filter((n) => !get().read.has(n.id)).length,
    recompute(now = new Date()) {
      const all = deriveNotifications({
        now,
        proposals: useReview.getState().pending,
        runs: useAttention.getState().status?.runs ?? [],
        tasks: get().tasks,
        upcoming: get().upcoming,
      });
      const same = all.length === get().all.length && all.every((n, i) => n.id === get().all[i].id);
      set({ all: same ? get().all : all });
    },
    async refreshTasks() {
      const current = vaultOperation();
      const root = get().root;
      try {
        const tasks = await api.plannerTasks();
        if (get().root !== root || !current()) return;
        set({ tasks });
        get().recompute();
      } catch {
        /* No planner yet: task notifications stay empty. */
      }
    },
    async refreshUpcoming() {
      const current = vaultOperation();
      const root = get().root;
      const today = new Date();
      const tomorrow = new Date(today.getFullYear(), today.getMonth(), today.getDate() + 1);
      try {
        const range = await api.plannerCalendarRange(dayStamp(today), dayStamp(tomorrow));
        if (get().root !== root || !current()) return;
        const timed = (value: string, allDay: boolean) => (allDay ? Number.NaN : Date.parse(value));
        const upcoming: Upcoming[] = [
          ...range.events.map((e) => ({
            id: `${e.event_id}:${e.occurrence_key}`,
            kind: "event" as const,
            title: e.title,
            start: timed(e.start_value, e.all_day),
          })),
          ...range.work_sessions
            .filter((w) => w.session.state === "planned" && w.task_status !== "done")
            .map((w) => ({
              id: w.session.id,
              kind: "session" as const,
              title: w.task_title,
              start: timed(w.session.start_value, w.session.all_day),
            })),
        ].filter((u) => Number.isFinite(u.start));
        set({ upcoming });
        get().recompute();
      } catch {
        /* No planner yet: no reminders. */
      }
    },
    markRead: (ids) => persist(new Set([...get().read, ...ids]), get().dismissed),
    dismiss: (ids) => persist(get().read, new Set([...get().dismissed, ...ids])),
    markAllRead: () =>
      get().markRead(
        get()
          .visible()
          .map((n) => n.id),
      ),
    dismissAll: () =>
      get().dismiss(
        get()
          .visible()
          .map((n) => n.id),
      ),
  };
});

const nativeKey = (root: string) => `mosaic:native-notified:${root}`;
function loadHandled(root: string): Set<string> {
  try {
    const v: unknown = JSON.parse(localStorage.getItem(nativeKey(root)) ?? "[]");
    return new Set(Array.isArray(v) ? v.filter((i): i is string => typeof i === "string") : []);
  } catch {
    return new Set();
  }
}

/** Mirrors newly derived notifications to macOS Notification Center, once each. */
function startNativeBanners(root: string): () => void {
  let handled = loadHandled(root);
  return useNotifications.subscribe((state, previous) => {
    if (state.all === previous.all || state.root !== root) return;
    const seen = new Set([...state.read, ...state.dismissed]);
    const picked = pickBanners(state.all, handled, seen, { now: Date.now(), focused: !appInBackground() });
    if (!picked.handled.length) return;
    handled = new Set([...handled, ...picked.handled]);
    try {
      localStorage.setItem(nativeKey(root), JSON.stringify([...handled].slice(-MAX_IDS)));
    } catch {
      /* Still deduplicated for this session. */
    }
    for (const banner of picked.banners) void notifyNative(banner.title, banner.body);
  });
}

/** Starts deriving notifications for a vault; returns a function that stops. */
export function startNotifications(root: string) {
  const seen = loadSeen(root);
  useNotifications.setState({
    root,
    tasks: [],
    upcoming: [],
    all: [],
    read: new Set(seen.read),
    dismissed: new Set(seen.dismissed),
  });
  const recompute = () => useNotifications.getState().recompute();
  const refreshTasks = () => void useNotifications.getState().refreshTasks();
  const refreshUpcoming = () => void useNotifications.getState().refreshUpcoming();
  const offs = [useReview.subscribe(recompute), useAttention.subscribe(recompute), startNativeBanners(root)];
  recompute();
  refreshTasks();
  refreshUpcoming();
  const refreshPlanner = () => {
    refreshTasks();
    refreshUpcoming();
  };
  let live = true;
  void onPlannerChanged(refreshPlanner).then((off) => (live ? offs.push(off) : off()));
  window.addEventListener("focus", refreshPlanner);
  // Deadlines approach with the clock, not with an event.
  const timer = setInterval(refreshTasks, 15 * 60_000);
  // Reminders need minute precision: re-derive every minute and reread the calendar every five.
  let ticks = 0;
  const minute = setInterval(() => {
    if (++ticks % 5 === 0) refreshUpcoming();
    else recompute();
  }, 60_000);
  return () => {
    live = false;
    clearInterval(timer);
    clearInterval(minute);
    window.removeEventListener("focus", refreshPlanner);
    for (const off of offs) off();
  };
}
