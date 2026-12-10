import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { PlannerChanged } from "../ipc/types";

const listeners: ((change: PlannerChanged) => void)[] = [];
const unsubscribe = vi.fn();
vi.mock("../ipc/api", () => ({
  onPlannerChanged: vi.fn(async (cb: (change: PlannerChanged) => void) => {
    listeners.push(cb);
    return unsubscribe;
  }),
}));

const { onPlannerChanged } = await import("../ipc/api");
const { onPlannerReload, PLANNER_RELOAD_DELAY_MS } = await import("./plannerChanges");

const change = (revision: number, root = "/vault") =>
  ({ root, revision, affected_ids: [], session: { root, generation: "1", vault_id: null } }) as PlannerChanged;
const emit = (event: PlannerChanged) => {
  for (const listener of listeners) listener(event);
};

beforeEach(() => {
  vi.useFakeTimers();
  listeners.length = 0;
  vi.mocked(onPlannerChanged).mockClear();
  unsubscribe.mockClear();
});
afterEach(() => vi.useRealTimers());

test("a burst of changes reloads every planner view once, through one subscription", async () => {
  const board = vi.fn(),
    todo = vi.fn();
  const subscriptions = [onPlannerReload("/vault", board), onPlannerReload("/vault", todo)];
  expect(onPlannerChanged).toHaveBeenCalledOnce();
  // An agent's 50 writes, then the file watcher's echo of the last one.
  for (let revision = 1; revision <= 50; revision++) emit(change(revision));
  emit(change(50));
  vi.advanceTimersByTime(PLANNER_RELOAD_DELAY_MS - 1);
  expect(board).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(board).toHaveBeenCalledOnce();
  expect(todo).toHaveBeenCalledOnce();
  // The same revision again needs no reload.
  emit(change(50));
  vi.advanceTimersByTime(PLANNER_RELOAD_DELAY_MS);
  expect(board).toHaveBeenCalledOnce();
  for (const subscription of subscriptions) subscription.stop();
  await Promise.resolve();
  expect(unsubscribe).toHaveBeenCalledOnce();
});

test("a view that already shows a revision isn't reloaded for it, the others are", () => {
  const board = vi.fn(),
    calendar = vi.fn(),
    other = vi.fn();
  const own = onPlannerReload("/vault", board);
  const subscriptions = [own, onPlannerReload("/vault", calendar), onPlannerReload("/other", other)];
  // The Board wrote and reloaded at revision 7 before the change event arrived.
  own.applied(7);
  emit(change(7));
  vi.advanceTimersByTime(PLANNER_RELOAD_DELAY_MS);
  expect(board).not.toHaveBeenCalled();
  expect(calendar).toHaveBeenCalledOnce();
  expect(other).not.toHaveBeenCalled();
  emit(change(8));
  vi.advanceTimersByTime(PLANNER_RELOAD_DELAY_MS);
  expect(board).toHaveBeenCalledOnce();
  for (const subscription of subscriptions) subscription.stop();
});
