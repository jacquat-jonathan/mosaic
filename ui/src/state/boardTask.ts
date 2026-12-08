// Opens a task on the Board from elsewhere. The request lasts only as long as the Board it opened stays on
// screen, so it can't select a task when the person opens the Board later.

import { create } from "zustand";
import { viewPath } from "../views/specialTabs";
import { vaultOperation } from "./vaultSession";
import { useWorkspace } from "./workspace";

interface Request {
  id: string;
  pane: string;
  /** False once the vault was switched or reopened. */
  current(): boolean;
}

const BOARD = viewPath("board");
let latest = 0;

/** The task the Board should select, until the Board takes it. */
export const useBoardTask = create<{ request: Request | null }>(() => ({ request: null }));

const showsBoard = (id: string) =>
  useWorkspace.getState().panes.some((pane) => pane.id === id && pane.active === BOARD);

useWorkspace.subscribe(() => {
  const { request } = useBoardTask.getState();
  if (request && !showsBoard(request.pane)) useBoardTask.setState({ request: null });
});

/** Opens the Board, or goes to one already on screen, and selects the task once it has loaded. */
export function openBoardTask(id: string): void {
  const { panes, focused } = useWorkspace.getState();
  const pane = showsBoard(focused) ? focused : (panes.find((p) => p.active === BOARD)?.id ?? focused);
  const current = vaultOperation();
  const request = ++latest;
  useBoardTask.setState({ request: null });
  void useWorkspace
    .getState()
    .open(BOARD, { newTab: true, pane })
    .then(() => {
      // The person may have stayed with an unsaved draft instead.
      if (request === latest && current() && showsBoard(pane))
        useBoardTask.setState({ request: { id, pane, current } });
    });
}

/** Hands the requested task to the Board, once. */
export function takeBoardTask(): string | null {
  const { request } = useBoardTask.getState();
  if (!request) return null;
  useBoardTask.setState({ request: null });
  return request.current() ? request.id : null;
}
