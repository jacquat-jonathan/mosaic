// Board tasks for the canvas's task cards: one load per vault, shared by every task card on screen and
// reloaded when the planner changes. Nothing loads while no task card is shown.

import { create } from "zustand";
import { api } from "../../ipc/api";
import type { PlannerEpic, PlannerTask } from "../../ipc/types";
import { onPlannerReload, type PlannerReload } from "../../state/plannerChanges";
import { vaultOperation } from "../../state/vaultSession";
import { taskLifecycles, type PlannerLifecycle } from "../../views/planner/plannerModel";

export interface BoardTasks {
  /** The vault these tasks belong to. */
  root: string;
  /** "unavailable": the vault has no Board, or it couldn't be read; cards show their stored title. */
  status: "idle" | "loading" | "ready" | "unavailable";
  tasks: Map<string, PlannerTask>;
  epics: Map<string, PlannerEpic>;
  lifecycles: Map<string, PlannerLifecycle>;
}

const EMPTY: Omit<BoardTasks, "root" | "status"> = { tasks: new Map(), epics: new Map(), lifecycles: new Map() };

export const useBoardTasks = create<BoardTasks>(() => ({ root: "", status: "idle", ...EMPTY }));

let users = 0;
let reload: PlannerReload | null = null;
let generation = 0;

/** Loads the Board of `root`; a load that finishes after the vault changed, or after a newer load, is dropped. */
export async function loadBoardTasks(root: string): Promise<void> {
  const current = vaultOperation();
  const mine = ++generation;
  const fresh = () => current() && mine === generation && useBoardTasks.getState().root === root;
  try {
    const [tasks, epics] = await Promise.all([api.plannerTasks(true, true), api.plannerEpics(true, true)]);
    if (!fresh()) return;
    useBoardTasks.setState({
      status: "ready",
      tasks: new Map(tasks.map((t) => [t.id, t])),
      epics: new Map(epics.map((e) => [e.id, e])),
      lifecycles: taskLifecycles(tasks, epics),
    });
  } catch {
    if (fresh()) useBoardTasks.setState({ status: "unavailable", ...EMPTY });
  }
}

/** Starts showing tasks of `root` (a task card or the task picker appeared); returns the function that stops. */
export function watchBoardTasks(root: string): () => void {
  if (useBoardTasks.getState().root !== root) {
    // Another vault: the cards of the old one are gone or going, and stop without counting here.
    reload?.stop();
    reload = null;
    users = 0;
    useBoardTasks.setState({ root, status: "loading", ...EMPTY });
  }
  users += 1;
  if (!reload && root) {
    reload = onPlannerReload(root, () => void loadBoardTasks(root));
    void loadBoardTasks(root);
  }
  let stopped = false;
  return () => {
    if (stopped) return;
    stopped = true;
    if (useBoardTasks.getState().root !== root) return;
    users -= 1;
    if (users > 0) return;
    reload?.stop();
    reload = null;
    generation += 1;
    useBoardTasks.setState({ root: "", status: "idle", ...EMPTY });
  };
}

/** What a task card shows: the task, or why it can't. */
export type TaskView =
  | {
      kind: "task";
      task: PlannerTask;
      epic: PlannerEpic | undefined;
      lifecycle: PlannerLifecycle;
      subtasks: { done: number; total: number };
    }
  | { kind: "loading" | "unavailable" | "missing" };

export function taskView(state: BoardTasks, id: string): TaskView {
  if (state.status === "idle" || state.status === "loading") return { kind: "loading" };
  if (state.status === "unavailable") return { kind: "unavailable" };
  const task = state.tasks.get(id);
  if (!task) return { kind: "missing" };
  let done = 0;
  let total = 0;
  for (const t of state.tasks.values())
    if (t.parent_id === id && !t.trashed_at) {
      total += 1;
      if (t.status === "done") done += 1;
    }
  return {
    kind: "task",
    task,
    epic: task.epic_id ? state.epics.get(task.epic_id) : undefined,
    lifecycle: state.lifecycles.get(id) ?? "active",
    subtasks: { done, total },
  };
}

/** The live title of each task card whose stored `text` is out of date (for the next save and exports). */
export function liveTitles(nodes: { id: string; task?: unknown; text?: string }[]): Map<string, string> {
  const state = useBoardTasks.getState();
  const out = new Map<string, string>();
  if (state.status !== "ready") return out;
  for (const n of nodes) {
    if (typeof n.task !== "string") continue;
    const task = state.tasks.get(n.task);
    if (task && task.title !== n.text) out.set(n.id, task.title);
  }
  return out;
}

/** `doc` with each task card's text set to its task's current title (for exports). */
export function withLiveTitles<D extends { nodes: { id: string; task?: unknown; text?: string }[] }>(doc: D): D {
  const titles = liveTitles(doc.nodes);
  if (!titles.size) return doc;
  return { ...doc, nodes: doc.nodes.map((n) => (titles.has(n.id) ? { ...n, text: titles.get(n.id) } : n)) };
}
