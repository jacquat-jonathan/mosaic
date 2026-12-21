// "Open as canvas" on an epic: opens `<Epic title>.canvas` (made if missing) and asks its canvas editor
// to add the epic's tasks as live task cards with their dependency arrows. The editor makes the change
// itself (see CanvasEditor), so it is one ⌘Z step like any other change to the canvas, also when the
// canvas was already open.

import { create } from "zustand";
import { api } from "../ipc/api";
import { errorMessage, type PlannerTask } from "../ipc/types";
import { epicCanvasName } from "../viewers/canvas/epicMerge";
import { isSpecialTab } from "../views/specialTabs";
import { useUi } from "./ui";
import { useVault } from "./vault";
import { baseName, joinPath, parentOf } from "../paths";
import { vaultOperation } from "./vaultSession";
import { useWorkspace } from "./workspace";
import { t } from "../i18n";

export interface EpicCanvasRequest {
  epicTitle: string;
  /** The epic's tasks (active ones, sub-tasks included). */
  tasks: PlannerTask[];
  /** False once the vault was switched or reopened. */
  current(): boolean;
}

/** Requests waiting for the canvas editor of each path. */
export const useEpicCanvasRequests = create<{ requests: Record<string, EpicCanvasRequest> }>(() => ({
  requests: {},
}));

/** Takes the request for `path`, if any (the canvas editor calls this once it shows the canvas). */
export function takeEpicCanvasRequest(path: string): EpicCanvasRequest | null {
  const request = useEpicCanvasRequests.getState().requests[path];
  if (!request) return null;
  const { [path]: _taken, ...rest } = useEpicCanvasRequests.getState().requests;
  useEpicCanvasRequests.setState({ requests: rest });
  return request.current() ? request : null;
}

/** Where "New diagram…" puts a canvas: the active file's folder, else the vault's top folder. */
function canvasFolder(): string {
  const active = useWorkspace.getState().activePath();
  return active && !isSpecialTab(active) ? parentOf(active) : "";
}

/**
 * The epic's canvas: `<title>.canvas` in the folder new canvases go to when it is there, else the one
 * canvas of that name elsewhere in the vault (it was moved), else a new one in that folder.
 */
export function findEpicCanvas(title: string, dir = canvasFolder()): { path: string; exists: boolean } {
  const name = `${epicCanvasName(title)}.canvas`;
  const wanted = joinPath(dir, name);
  const entries = useVault.getState().entries.filter((entry) => !entry.is_dir);
  const here = entries.find((entry) => entry.path.toLowerCase() === wanted.toLowerCase());
  if (here) return { path: here.path, exists: true };
  const elsewhere = entries.filter((entry) => baseName(entry.path).toLowerCase() === name.toLowerCase());
  if (elsewhere.length === 1) return { path: elsewhere[0].path, exists: true };
  return { path: wanted, exists: false };
}

/** Opens the epic's canvas with a live card for each of its tasks and an arrow for each dependency. */
export async function openEpicAsCanvas(epic: { id: string; title: string }): Promise<string | null> {
  const current = vaultOperation();
  const fail = (e: unknown) => {
    if (current())
      useUi.getState().showMessage({
        text: t("Couldn't open “{title}” as a canvas: {error}", { title: epic.title, error: errorMessage(e) }),
        tone: "error",
      });
    return null;
  };
  let tasks: PlannerTask[];
  try {
    tasks = (await api.plannerTasks(false, false)).filter((task) => task.epic_id === epic.id);
  } catch (e) {
    return fail(e);
  }
  if (!current()) return null;
  const { path, exists } = findEpicCanvas(epic.title);
  if (!exists) {
    try {
      await api.create(path, '{\n\t"nodes":[],\n\t"edges":[]\n}\n');
      if (!current()) return null;
      await useVault.getState().refresh();
    } catch (e) {
      return fail(e);
    }
  }
  if (!current()) return null;
  useEpicCanvasRequests.setState((state) => ({
    requests: { ...state.requests, [path]: { epicTitle: epic.title, tasks, current } },
  }));
  await useWorkspace.getState().open(path, { newTab: true });
  return path;
}

/** "Open epic as canvas…" in the command palette: picks one of the Board's active epics. */
export async function pickEpicForCanvas() {
  const current = vaultOperation();
  let epics: { id: string; title: string }[];
  try {
    epics = await api.plannerEpics(false, false);
  } catch (e) {
    if (current())
      useUi
        .getState()
        .showMessage({ text: t("Couldn't read the Board: {error}", { error: errorMessage(e) }), tone: "error" });
    return;
  }
  if (!current()) return;
  if (!epics.length) {
    useUi.getState().showMessage({ text: t("There are no epics on the Board yet."), tone: "info" });
    return;
  }
  useUi.getState().openPicker({
    title: t("Open epic as canvas"),
    placeholder: t("Search epics…"),
    items: epics.map((epic) => ({ id: epic.id, label: epic.title })),
    hint: t("Opens or adds to “<epic>.canvas”, with a live card for each task and an arrow for each dependency."),
    onPick: (item) => {
      const epic = epics.find((other) => other.id === item.id);
      if (epic && current()) void openEpicAsCanvas(epic);
    },
  });
}
