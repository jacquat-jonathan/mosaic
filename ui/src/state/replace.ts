// Find and replace across the vault: the search field's text as a replace query, the preview read
// in pages, and making and undoing a replace.
import { create } from "zustand";
import { api } from "../ipc/api";
import {
  errorMessage,
  type FailedLink,
  type ReplaceFile,
  type ReplaceQuery,
  type ReplaceSelection,
} from "../ipc/types";
import { savesSettled } from "./buffers";
import { reloadClean, skippedText, undoTagOperation } from "./tagRename";
import { useUi } from "./ui";
import { useVault } from "./vault";
import { vaultOperation } from "./vaultSession";
import { useWorkspace } from "./workspace";
import { t, tn, tnc } from "../i18n";
import { number } from "../i18n/format";

/** The replace part of the search panel: whether it is open, and what was typed and chosen there. */
export const useReplace = create<{
  open: boolean;
  replace: string;
  matchCase: boolean;
  wholeWord: boolean;
  regex: boolean;
}>(() => ({ open: false, replace: "", matchCase: false, wholeWord: false, regex: false }));

/** Opens the search panel with its replace part, focus in the search field. */
export function showReplace() {
  useReplace.setState({ open: true });
  useUi.getState().showSearch();
}

/** How many files one call changes. Between two calls a replace can be stopped. */
export const APPLY_BATCH = 25;

/** A count as the replace part writes it: "1,234". */
export const amount = (n: number) => number(n, undefined, "en-US");
/**
 * "3 notes", "1 file", "12 replacements": noun phrases for sentences that hold two counts, with a
 * context of their own, so they can agree with the replace messages they are slotted into.
 * Translator: slotted into the replace messages, such as “Removed {count} in {notes}.”.
 */
export const notesCount = (n: number) =>
  tnc("count in a replace message", n, "{count} note", "{count} notes", { count: amount(n) });
/** Translator: slotted into the replace messages, such as “{done} of {files}”. */
export const filesCount = (n: number) =>
  tnc("count in a replace message", n, "{count} file", "{count} files", { count: amount(n) });
/** Translator: slotted into the replace messages, such as “{replacements} in {notes}”. */
export const replacementsCount = (n: number) =>
  tnc("count in a replace message", n, "{count} replacement", "{count} replacements", { count: amount(n) });

/**
 * The search field's text as a replace: `tag:x` and `path:folder` words narrow it, as in a search,
 * and the rest is the text to find, exactly as typed (quotes and spaces included).
 */
export function replaceQueryOf(
  text: string,
  options: { replace: string; matchCase: boolean; wholeWord: boolean; regex: boolean },
): ReplaceQuery {
  let path: string | null = null,
    tag: string | null = null,
    find = "",
    endsWithFilter = false;
  // Words at even places, the white space after each at odd ones.
  const parts = text.split(/(\s+)/);
  for (let i = 0; i < parts.length; i += 2) {
    const word = parts[i],
      filter = /^(tag|path):(.*)$/.exec(word);
    if (filter) {
      if (filter[1] === "tag") tag = filter[2] || null;
      else path = filter[2] || null;
      // A filter goes with the space after it.
      endsWithFilter = true;
      continue;
    }
    find += word + (parts[i + 1] ?? "");
    if (word) endsWithFilter = false;
  }
  // A filter at the end goes with the space before it.
  if (endsWithFilter) find = find.trimEnd();
  return {
    find,
    replace: options.replace,
    match_case: options.matchCase,
    whole_word: options.wholeWord,
    regex: options.regex,
    path,
    tag,
  };
}

/** What a preview has found so far. */
export interface ReplaceFound {
  files: ReplaceFile[];
  /** Files with matches that a replace would leave alone, and why. */
  skipped: FailedLink[];
  /** Files looked at so far, of `total`. */
  searched: number;
  total: number;
  /** Files too large to search, or not text. */
  unsearched: number;
  /** There are more matches than one replace takes: only these can be replaced. */
  capped: boolean;
  /** Every file was looked at (or the limit was reached). */
  done: boolean;
}

/**
 * Reads the preview page by page, reporting after each, until every file was looked at, the limit
 * is reached or `live` says to stop. Rejects when the query can't run.
 */
export async function previewReplace(
  query: ReplaceQuery,
  live: () => boolean,
  report: (found: ReplaceFound) => void,
): Promise<void> {
  let found: ReplaceFound = {
    files: [],
    skipped: [],
    searched: 0,
    total: 0,
    unsearched: 0,
    capped: false,
    done: false,
  };
  let after: string | null = null,
    changes = 0;
  for (;;) {
    const page = await api.previewReplace(query, after, changes);
    if (!live()) return;
    changes += page.files.reduce((sum, file) => sum + file.matches.length, 0);
    after = page.next;
    found = {
      files: found.files.concat(page.files),
      skipped: found.skipped.concat(page.skipped),
      searched: found.searched + page.searched,
      total: page.total ?? found.total,
      unsearched: found.unsearched + page.unsearched,
      capped: page.capped,
      done: page.capped || after === null,
    };
    report(found);
    if (found.done) return;
  }
}

/** The chosen changes of a preview: every match of each file but those in `off`. */
export function selectionOf(files: ReplaceFile[], off: ReadonlyMap<string, ReadonlySet<number>>): ReplaceSelection[] {
  const chosen: ReplaceSelection[] = [];
  for (const file of files) {
    const out = off.get(file.path);
    const matches = file.matches.map((match) => match.index).filter((index) => !out?.has(index));
    if (matches.length) chosen.push({ path: file.path, hash: file.hash, matches });
  }
  return chosen;
}

/**
 * Makes the chosen changes, a batch of files at a time as one operation, and says what happened in
 * the status message, with Undo. A file that changed since the preview is skipped and named.
 * `stop` is asked between batches; what was written by then stays, as that one operation.
 * Resolves to whether anything ran in this vault.
 */
export async function applyReplace(
  query: ReplaceQuery,
  files: ReplaceSelection[],
  progress: (done: number, of: number) => void = () => {},
  stop: () => boolean = () => false,
): Promise<boolean> {
  const current = vaultOperation();
  // A save already on its way to one of the notes lands first: the replace then skips that note
  // (it changed since the preview) rather than race it.
  await Promise.all(
    files.filter((file) => useWorkspace.getState().buffers[file.path]).map((file) => savesSettled(file.path)),
  );
  if (!current()) return false;
  let operation: number | null = null,
    replacements = 0,
    done = 0,
    failure: string | null = null;
  const changed: string[] = [],
    skipped: FailedLink[] = [];
  progress(0, files.length);
  while (done < files.length && !stop()) {
    const batch = files.slice(done, done + APPLY_BATCH);
    try {
      const result = await api.replaceInFiles(query, batch, operation);
      if (!current()) return false;
      operation = result.operation ?? operation;
      replacements += result.replacements;
      changed.push(...result.changed);
      skipped.push(...result.skipped);
      reloadClean(result.changed);
    } catch (cause) {
      if (!current()) return false;
      failure = errorMessage(cause);
      break;
    }
    done += batch.length;
    progress(done, files.length);
  }
  // One refresh: the tree and, through the vault revision, everything that lists notes. If it
  // fails, what was replaced is still said, with its Undo.
  let unlisted: string | null = null;
  try {
    await useVault.getState().refresh();
  } catch (cause) {
    unlisted = errorMessage(cause);
  }
  if (!current()) return false;
  const stopped = done < files.length && !failure;
  const values = { count: amount(replacements), notes: notesCount(changed.length) };
  const parts = [
    changed.length
      ? query.replace === ""
        ? tn(replacements, "Removed {count} in {notes}.", "Removed {count} in {notes}.", values)
        : tn(replacements, "Replaced {count} in {notes}.", "Replaced {count} in {notes}.", values)
      : t("Nothing was replaced."),
  ];
  if (stopped) parts.push(t("Stopped with {notes} to go.", { notes: notesCount(files.length - done) }));
  if (failure) parts.push(t("Then it stopped: {error}", { error: failure }));
  const left = skippedText(skipped);
  if (left) parts.push(left);
  if (unlisted) parts.push(t("The file list could not be refreshed: {error}", { error: unlisted }));
  const undo = operation;
  useUi.getState().showMessage({
    text: parts.join(" "),
    tone: failure || unlisted || (left && !changed.length) ? "error" : "info",
    action: undo === null ? undefined : { label: t("Undo"), run: () => void undoTagOperation(undo) },
  });
  return true;
}
