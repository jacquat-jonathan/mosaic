// Undo after moving files to the Trash. The core keeps what a deletion needs to be undone (one
// operation in the history, see crates/mosaic-core/src/api/trash.rs); the message that says what was
// moved offers Undo, which puts everything back where it was and reopens the tabs the deletion closed.
// ⌘Z in the file tree does the same for the last deletion. The copies in the Trash stay there.

import { api } from "./ipc/api";
import { displayName, kindOf } from "./ipc/kinds";
import { errorMessage, type FailedLink, type Trashed } from "./ipc/types";
import { useUi } from "./state/ui";
import { useVault } from "./state/vault";
import { useWorkspace } from "./state/workspace";
import { sessionGeneration, vaultOperation } from "./state/vaultSession";
import { baseName, isSameOrInside } from "./paths";
import { t, tn } from "./i18n";

/** The last deletion that can be undone, in the vault activation it was made in. */
let last: { operation: number; generation: string; tabs: string[] } | null = null;
/** Whether a message has said that the Trash keeps its copy (said once). */
let copyMentioned = false;

/** Tests only. */
export function resetTrashUndo() {
  last = null;
  copyMentioned = false;
}

/** The item's name, for one path. The sentence around it puts it in quotes, so a translation can use its own. */
const nameOf = (path: string) => displayName({ name: baseName(path), kind: kindOf(path) });

/** Whole sentences, joined the way the messages always were. */
const sentences = (...parts: (string | null)[]) => parts.filter(Boolean).join(" ");

/** The tabs open on `paths` or inside them, which deleting them closes. */
export function tabsUnder(paths: string[]): string[] {
  const open = useWorkspace.getState().panes.flatMap((p) => p.tabs);
  return [...new Set(open.filter((t) => paths.some((p) => isSameOrInside(t, p))))];
}

/** What a move to the Trash left where it was: the item it stopped at, or what changed since an undo. */
const leftText = (left: FailedLink[]) =>
  left.length === 0
    ? null
    : left.length === 1
      ? t("“{name}” stayed: {error}.", { name: nameOf(left[0].path), error: left[0].error })
      : tn(
          left.length,
          "{count} item stayed (the first, “{name}”: {error}).",
          "{count} items stayed (the first, “{name}”: {error}).",
          {
            name: nameOf(left[0].path),
            error: left[0].error,
          },
        );

/** "Moved … to the Trash." */
const movedText = (paths: string[], again: boolean) =>
  paths.length === 1
    ? again
      ? t("Moved “{name}” to the Trash again.", { name: nameOf(paths[0]) })
      : t("Moved “{name}” to the Trash.", { name: nameOf(paths[0]) })
    : again
      ? tn(paths.length, "Moved {count} item to the Trash again.", "Moved {count} items to the Trash again.")
      : tn(paths.length, "Moved {count} item to the Trash.", "Moved {count} items to the Trash.");

/**
 * Says what a deletion moved to the Trash, with Undo when the core kept what it needs. A move that
 * stopped partway says where and why (`trashed.failed`), and Undo is for the part that went;
 * `left` is what a redo didn't move again.
 */
export function announceTrash(trashed: Trashed, tabs: string[], again = false, left: FailedLink[] = []) {
  if (!trashed.deleted.length) return;
  const stayed = leftText(trashed.failed ? [trashed.failed, ...left] : left);
  const moved = movedText(trashed.deleted, again);
  const tone = stayed ? "error" : "info";
  const operation = trashed.operation;
  if (operation === null) {
    last = null;
    useUi.getState().showMessage({
      text: sentences(moved, t("It's too large to undo here; it is in the Trash if you need it back."), stayed),
      tone,
    });
    return;
  }
  last = { operation, generation: sessionGeneration(), tabs };
  useUi.getState().showMessage({
    text: sentences(moved, stayed),
    tone,
    action: { label: t("Undo"), run: () => void undoTrash(operation, tabs) },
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
    const back = undone.restored.length ? undone.restored : tabs;
    const copy = copyMentioned ? null : t("The Trash keeps a copy.");
    copyMentioned = true;
    const skipped = undone.skipped.length
      ? tn(undone.skipped.length, "{count} couldn't be brought back.", "{count} couldn't be brought back.")
      : null;
    const redo = undone.operation;
    useUi.getState().showMessage({
      text: sentences(
        back.length === 1
          ? t("Brought back “{name}”.", { name: nameOf(back[0]) })
          : tn(back.length, "Brought back {count} item.", "Brought back {count} items."),
        copy,
        skipped,
      ),
      tone: skipped && !undone.restored.length ? "error" : "info",
      action: redo === null ? undefined : { label: t("Redo"), run: () => void redoTrash(redo) },
    });
  } catch (cause) {
    if (!current()) return;
    const { code, message } = cause as { code?: string; message?: string };
    const taken = code === "already_exists" ? message?.replace(/^already exists: /, "") : undefined;
    useUi.getState().showMessage({
      text: taken
        ? t("Couldn't undo: “{name}” exists again. Rename or move it, then try again.", { name: baseName(taken) })
        : t("Couldn't undo: {error}", { error: errorMessage(cause) }),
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
    if (!redone.restored.length && redone.skipped.length) {
      // Everything changed since it came back: nothing went, and nothing is hidden about why.
      useUi.getState().showMessage({
        text: sentences(t("Nothing was moved to the Trash."), leftText(redone.skipped)),
        tone: "error",
      });
      return;
    }
    announceTrash(
      { deleted: redone.restored, proposed: [], operation: redone.operation, failed: null },
      closing,
      true,
      redone.skipped,
    );
  } catch (cause) {
    if (current())
      useUi
        .getState()
        .showMessage({ text: t("Couldn't redo: {error}", { error: errorMessage(cause) }), tone: "error" });
  }
}
