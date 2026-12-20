// The tag rename dialog's request: which tag to rename (none yet from the command palette), and
// renaming, merging and undoing a rename across the vault.
import { create } from "zustand";
import { api } from "../ipc/api";
import { errorMessage, type TagRenamePreview } from "../ipc/types";
import { savesSettled } from "./buffers";
import { useUi } from "./ui";
import { useVault } from "./vault";
import { vaultOperation } from "./vaultSession";
import { useWorkspace } from "./workspace";

interface TagRenameRequest {
  root: string;
  /** The tag to rename, or null to choose one in the dialog. */
  tag: string | null;
  /** What had focus, to give it back when the dialog closes. */
  opener: HTMLElement | null;
}

export const useTagRename = create<{
  request: TagRenameRequest | null;
  /** The name the last rename gave its tag, so the tag list can put focus on that row. */
  done: { to: string } | null;
}>(() => ({ request: null, done: null }));

/** Opens the rename dialog for `tag`, or to choose a tag. */
export function requestTagRename(tag: string | null = null, opener: HTMLElement | null = null) {
  const root = useVault.getState().vault?.root;
  if (root) useTagRename.setState({ request: { root, tag, opener } });
}

const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** "2 notes were left as they are: A.md (it changed since the preview), B.md (…)", or "". */
export function skippedText(skipped: { path: string; error: string }[], verb = "were"): string {
  if (!skipped.length) return "";
  const shown = skipped.slice(0, 3).map((s) => `${s.path} (${s.error})`);
  const more = skipped.length > shown.length ? `, and ${skipped.length - shown.length} more` : "";
  const subject = skipped.length === 1 ? `1 note ${verb === "were" ? "was" : "is"}` : `${skipped.length} notes ${verb}`;
  return `${subject} left as ${skipped.length === 1 ? "it is" : "they are"}: ${shown.join(", ")}${more}.`;
}

/** What a rename would do, in a sentence or two: rename or merge, how much, and what follows. */
export function previewText(preview: TagRenamePreview): string {
  if (preview.unchanged) return `Every note already spells it #${preview.to}. Nothing to rename.`;
  const notes = preview.files.length;
  const tags = preview.files.reduce((sum, file) => sum + (file.occurrences ?? 0), 0);
  const respell = preview.from.toLowerCase() === preview.to.toLowerCase();
  const parts = [
    respell
      ? `Spells it #${preview.to} in ${count(notes, "note")} (${count(tags, "tag")}).`
      : preview.merge
        ? `Merges #${preview.from} into #${preview.to}: ${count(notes, "note has", "notes have")} #${preview.from}; ${preview.notes_with_target} already ${preview.notes_with_target === 1 ? "has" : "have"} #${preview.to}.`
        : `Renames #${preview.from} to #${preview.to} in ${count(notes, "note")} (${count(tags, "tag")}).`,
  ];
  if (preview.nested.length)
    parts.push(
      `${count(preview.nested.length, "nested tag follows", "nested tags follow")}: ${preview.nested.map((tag) => `#${tag}`).join(", ")}.`,
    );
  if (preview.bookmarks) parts.push(`${count(preview.bookmarks, "saved search follows", "saved searches follow")}.`);
  const skipped = skippedText(preview.skipped, "are");
  if (skipped) parts.push(skipped);
  return parts.join(" ");
}

/** Open notes that changed on disk show the new text; one with unsaved edits keeps them, and its
 *  next save meets the conflict prompt (as after a move rewrote its links). */
export function reloadClean(paths: string[]) {
  for (const path of paths) {
    const buffer = useWorkspace.getState().buffers[path];
    if (buffer && !buffer.dirty) void useWorkspace.getState().reload(path);
  }
}

/**
 * Renames the tag as `preview` showed it: each note is written only if it is still as the preview
 * read it. Says what happened in the status message, with Undo. Resolves to whether it ran.
 */
export async function applyTagRename(from: string, to: string, preview: TagRenamePreview): Promise<boolean> {
  const current = vaultOperation();
  // A save already on its way to one of the notes lands first: the rename then skips that note
  // (it changed since the preview) rather than race it.
  await Promise.all(
    preview.files.filter((file) => useWorkspace.getState().buffers[file.path]).map((file) => savesSettled(file.path)),
  );
  if (!current()) return false;
  const done = await api.renameTag(from, to, preview.files);
  if (!current()) return false;
  useTagRename.setState({ done: { to: done.to } });
  reloadClean(done.changed);
  // One refresh: the tree, and (through the vault revision) the tag list, once.
  await useVault.getState().refresh();
  if (!current()) return false;
  const operation = done.operation;
  const what = done.unchanged
    ? `Every note already spells it #${done.to}.`
    : `${done.merge ? `Merged #${done.from} into #${done.to}` : `Renamed #${done.from} to #${done.to}`} in ${count(done.changed.length, "note")}.`;
  const also = done.bookmarks ? ` ${count(done.bookmarks, "saved search")} updated.` : "";
  const skipped = skippedText(done.skipped);
  useUi.getState().showMessage({
    text: `${what}${also}${skipped ? ` ${skipped}` : ""}`,
    tone: skipped && !done.changed.length ? "error" : "info",
    action: operation === null ? undefined : { label: "Undo", run: () => void undoTagOperation(operation) },
  });
  return true;
}

/**
 * Undoes a tag rename (or redoes one, given the undo's own operation) as one step, and says so.
 * `direction` is what this step does, and `summary` is the core's summary of the original operation,
 * kept from the first undo: core text is shown as it is, never parsed for the direction.
 */
export async function undoTagOperation(
  operation: number,
  direction: "undo" | "redo" = "undo",
  summary?: string,
): Promise<void> {
  const current = vaultOperation();
  try {
    const undone = await api.undoOperation(operation);
    if (!current()) return;
    reloadClean(undone.restored);
    await useVault.getState().refresh();
    if (!current()) return;
    const redo = undone.operation;
    const skipped = skippedText(undone.skipped);
    const original = summary ?? undone.summary;
    const what = direction === "undo" ? `Undid: ${original}` : `Redid: ${original}`;
    const next = direction === "undo" ? "redo" : "undo";
    useUi.getState().showMessage({
      text: `${what} (${count(undone.restored.length, "note")}).${skipped ? ` ${skipped}` : ""}`,
      tone: skipped && !undone.restored.length ? "error" : "info",
      action:
        redo === null
          ? undefined
          : {
              label: next === "redo" ? "Redo" : "Undo",
              run: () => void undoTagOperation(redo, next, original),
            },
    });
  } catch (cause) {
    if (current()) useUi.getState().showMessage({ text: errorMessage(cause), tone: "error" });
  }
}
