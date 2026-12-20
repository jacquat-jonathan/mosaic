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
import { t, tn } from "../i18n";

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

/** "3 notes", as a noun phrase for a sentence with a second count in it. */
const notes = (n: number) => tn(n, "{count} note", "{count} notes");

/** "2 notes were left as they are: A.md (it changed since the preview), B.md (…)", or "".
 *  `tense` "present" says "are" (a preview); "past" says "were" (what a step did). */
export function skippedText(skipped: { path: string; error: string }[], tense: "past" | "present" = "past"): string {
  if (!skipped.length) return "";
  const shown = skipped
    .slice(0, 3)
    .map((s) => `${s.path} (${s.error})`)
    .join(", ");
  const extra = skipped.length - 3;
  const names = extra > 0 ? tn(extra, "{shown}, and {count} more", "{shown}, and {count} more", { shown }) : shown;
  return tense === "past"
    ? tn(skipped.length, "1 note was left as it is: {names}.", "{count} notes were left as they are: {names}.", {
        names,
      })
    : tn(skipped.length, "1 note is left as it is: {names}.", "{count} notes are left as they are: {names}.", {
        names,
      });
}

/** What a rename would do, in a sentence or two: rename or merge, how much, and what follows. */
export function previewText(preview: TagRenamePreview): string {
  if (preview.unchanged) return t("Every note already spells it #{to}. Nothing to rename.", { to: preview.to });
  const count = preview.files.length;
  const tags = preview.files.reduce((sum, file) => sum + (file.occurrences ?? 0), 0);
  const respell = preview.from.toLowerCase() === preview.to.toLowerCase();
  const tagCount = tn(tags, "{count} tag", "{count} tags");
  const parts = [
    respell
      ? t("Spells it #{to} in {notes} ({tags}).", { to: preview.to, notes: notes(count), tags: tagCount })
      : preview.merge
        ? tn(
            count,
            "Merges #{from} into #{to}: 1 note has #{from}; {already}.",
            "Merges #{from} into #{to}: {count} notes have #{from}; {already}.",
            {
              from: preview.from,
              to: preview.to,
              already: tn(preview.notes_with_target, "{count} already has #{to}", "{count} already have #{to}", {
                to: preview.to,
              }),
            },
          )
        : t("Renames #{from} to #{to} in {notes} ({tags}).", {
            from: preview.from,
            to: preview.to,
            notes: notes(count),
            tags: tagCount,
          }),
  ];
  if (preview.nested.length)
    parts.push(
      tn(preview.nested.length, "1 nested tag follows: {tags}.", "{count} nested tags follow: {tags}.", {
        tags: preview.nested.map((tag) => `#${tag}`).join(", "),
      }),
    );
  if (preview.bookmarks) parts.push(tn(preview.bookmarks, "1 saved search follows.", "{count} saved searches follow."));
  const skipped = skippedText(preview.skipped, "present");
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
    ? t("Every note already spells it #{to}.", { to: done.to })
    : done.merge
      ? tn(done.changed.length, "Merged #{from} into #{to} in 1 note.", "Merged #{from} into #{to} in {count} notes.", {
          from: done.from,
          to: done.to,
        })
      : tn(done.changed.length, "Renamed #{from} to #{to} in 1 note.", "Renamed #{from} to #{to} in {count} notes.", {
          from: done.from,
          to: done.to,
        });
  const also = done.bookmarks
    ? ` ${tn(done.bookmarks, "1 saved search updated.", "{count} saved searches updated.")}`
    : "";
  const skipped = skippedText(done.skipped);
  useUi.getState().showMessage({
    text: `${what}${also}${skipped ? ` ${skipped}` : ""}`,
    tone: skipped && !done.changed.length ? "error" : "info",
    action: operation === null ? undefined : { label: t("Undo"), run: () => void undoTagOperation(operation) },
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
    const restored = undone.restored.length;
    const what =
      direction === "undo"
        ? tn(restored, "Undid: {summary} (1 note).", "Undid: {summary} ({count} notes).", { summary: original })
        : tn(restored, "Redid: {summary} (1 note).", "Redid: {summary} ({count} notes).", { summary: original });
    const next = direction === "undo" ? "redo" : "undo";
    useUi.getState().showMessage({
      text: `${what}${skipped ? ` ${skipped}` : ""}`,
      tone: skipped && !undone.restored.length ? "error" : "info",
      action:
        redo === null
          ? undefined
          : {
              label: next === "redo" ? t("Redo") : t("Undo"),
              run: () => void undoTagOperation(redo, next, original),
            },
    });
  } catch (cause) {
    if (current()) useUi.getState().showMessage({ text: errorMessage(cause), tone: "error" });
  }
}
