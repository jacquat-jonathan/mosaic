// Undo after moving files to the Trash. The core keeps what a deletion needs to be undone (one
// operation in the history, see crates/mosaic-core/src/api/trash.rs); the message that says what was
// moved offers Undo, which puts everything back where it was and reopens the tabs the deletion closed.
// ⌘Z in the file tree does the same for the last deletion. The copies in the Trash stay there.

import { api } from "./ipc/api";
import { kindOf } from "./ipc/kinds";
import { errorMessage, type Trashed } from "./ipc/types";
import { useUi } from "./state/ui";
import { useVault } from "./state/vault";
import { useWorkspace } from "./state/workspace";
import { sessionGeneration, vaultOperation } from "./state/vaultSession";
import { baseName, isSameOrInside } from "./paths";
import { displayName } from "./views/FileTree";

/** The last deletion that can be undone, in the vault activation it was made in. */
let last: { operation: number; generation: string; tabs: string[] } | null = null;
/** Whether a message has said that the Trash keeps its copy (said once). */
let copyMentioned = false;

/** Tests only. */
export function resetTrashUndo() {
  last = null;
  copyMentioned = false;
}

const what = (paths: string[]) =>
  paths.length === 1
    ? `“${displayName({ name: baseName(paths[0]), kind: kindOf(paths[0]) })}”`
    : `${paths.length} items`;

/** The tabs open on `paths` or inside them, which deleting them closes. */
export function tabsUnder(paths: string[]): string[] {
  const open = useWorkspace.getState().panes.flatMap((p) => p.tabs);
  return [...new Set(open.filter((t) => paths.some((p) => isSameOrInside(t, p))))];
}

/** Says what a deletion moved to the Trash, with Undo when the core kept what it needs. */
export function announceTrash(trashed: Trashed, tabs: string[], again = false) {
  if (!trashed.deleted.length) return;
  const moved = `Moved ${what(trashed.deleted)} to the Trash${again ? " again" : ""}.`;
  const operation = trashed.operation;
  if (operation === null) {
    last = null;
    useUi.getState().showMessage({
      text: `${moved} It's too large to undo here; it is in the Trash if you need it back.`,
      tone: "info",
    });
    return;
  }
  last = { operation, generation: sessionGeneration(), tabs };
  useUi.getState().showMessage({
    text: moved,
    tone: "info",
    action: { label: "Undo", run: () => void undoTrash(operation, tabs) },
  });
}

/** ⌘Z in the file tree: undoes the last deletion, if there is one to undo. */
export function undoLastTrash(): boolean {
  if (!last || last.generation !== sessionGeneration()) return false;
  void undoTrash(last.operation, last.tabs);
  return true;
}

/** Puts back what deletion `operation` moved to the Trash and reopens its tabs. */
export async function undoTrash(operation: number, tabs: string[]) {
  const current = vaultOperation();
  if (last?.operation === operation) last = null;
  try {
    const undone = await api.undoOperation(operation);
    if (!current()) return;
    await useVault.getState().refresh();
    if (!current()) return;
    for (const tab of tabs)
      if (undone.restored.includes(tab)) await useWorkspace.getState().open(tab, { newTab: true });
    if (!current()) return;
    const back = what(undone.restored.length ? undone.restored : tabs);
    const copy = copyMentioned ? "" : " The Trash keeps a copy.";
    copyMentioned = true;
    const skipped = undone.skipped.length ? ` ${undone.skipped.length} couldn't be brought back.` : "";
    const redo = undone.operation;
    useUi.getState().showMessage({
      text: `Brought back ${back}.${copy}${skipped}`,
      tone: skipped && !undone.restored.length ? "error" : "info",
      action: redo === null ? undefined : { label: "Redo", run: () => void redoTrash(redo) },
    });
  } catch (cause) {
    if (!current()) return;
    const { code, message } = cause as { code?: string; message?: string };
    const taken = code === "already_exists" ? message?.replace(/^already exists: /, "") : undefined;
    useUi.getState().showMessage({
      text: taken
        ? `Couldn't undo: “${baseName(taken)}” exists again. Rename or move it, then try again.`
        : `Couldn't undo: ${errorMessage(cause)}`,
      tone: "error",
    });
  }
}

/** Closes the tabs of a deleted item; their unsaved changes went with it. */
export function closeDeleted(path: string) {
  for (const b of Object.values(useWorkspace.getState().buffers)) {
    if (isSameOrInside(b.path, path))
      useWorkspace.setState((s) => ({ buffers: { ...s.buffers, [b.path]: { ...b, dirty: false } } }));
  }
  useWorkspace.getState().deleted(path);
}

/** Undoes an undo: what it brought back goes to the Trash again (and can be undone again). */
async function redoTrash(operation: number) {
  const current = vaultOperation();
  try {
    const redone = await api.undoOperation(operation);
    if (!current()) return;
    const closing = tabsUnder(redone.restored);
    for (const path of redone.restored) closeDeleted(path);
    await useVault.getState().refresh();
    if (!current()) return;
    announceTrash({ deleted: redone.restored, proposed: [], operation: redone.operation, failed: null }, closing, true);
  } catch (cause) {
    if (current()) useUi.getState().showMessage({ text: `Couldn't redo: ${errorMessage(cause)}`, tone: "error" });
  }
}
