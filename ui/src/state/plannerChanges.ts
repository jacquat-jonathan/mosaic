import { onPlannerChanged } from "../ipc/api";
import type { PlannerChanged } from "../ipc/types";

/** How long after the last `planner-changed` the planner views reload: an agent's burst of writes,
 *  or a command's event and the file watcher's, become one reload. */
export const PLANNER_RELOAD_DELAY_MS = 150;

interface Subscription {
  root: string;
  reload(): void;
  /** The newest planner revision this subscriber has shown. */
  applied: number;
}

const subscriptions = new Set<Subscription>();
let listening: Promise<() => void> | null = null;
let timer: ReturnType<typeof setTimeout> | null = null;
/** The newest revision announced per vault root since the last flush. */
const pending = new Map<string, number>();

function flush() {
  timer = null;
  const changes = [...pending];
  pending.clear();
  for (const [root, revision] of changes)
    for (const subscription of [...subscriptions])
      if (subscription.root === root && subscription.applied < revision && subscriptions.has(subscription)) {
        subscription.applied = revision;
        subscription.reload();
      }
}

function received(change: PlannerChanged) {
  pending.set(change.root, Math.max(change.revision, pending.get(change.root) ?? -1));
  if (timer) clearTimeout(timer);
  timer = setTimeout(flush, PLANNER_RELOAD_DELAY_MS);
}

export interface PlannerReload {
  /** Records that this subscriber already shows `revision` (it reloaded after its own write), so
   *  the change event for it doesn't reload it again. */
  applied(revision: number): void;
  stop(): void;
}

/** Calls `reload` when the planner of `root` changed, at most once per burst of changes and never
 *  for a revision the subscriber already reported as `applied`. Every planner view shares one
 *  `planner-changed` subscription. */
export function onPlannerReload(root: string, reload: () => void): PlannerReload {
  const subscription: Subscription = { root, reload, applied: -1 };
  subscriptions.add(subscription);
  if (!listening) listening = onPlannerChanged(received);
  return {
    applied(revision) {
      subscription.applied = Math.max(subscription.applied, revision);
    },
    stop() {
      subscriptions.delete(subscription);
      if (subscriptions.size || !listening) return;
      const off = listening;
      listening = null;
      if (timer) clearTimeout(timer);
      timer = null;
      pending.clear();
      void off.then((unsubscribe) => unsubscribe());
    },
  };
}
