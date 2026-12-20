// The mock's tag rename and the undo of an operation, like the core's
// (crates/mosaic-core/src/api/tags.rs). Canvas cards, agents' folder rules and review are the
// core's alone.

import type { commands, FailedLink, TagFile, TagRenamePreview } from "../../bindings";
import { kindOf } from "../../kinds";
import { M } from "../state";
import { files, err, hash, write, checkGeneration } from "../files";
import { keepBefore, track, undoVersion } from "../history";
import { mockPropsAndTags } from "../query";
import { isUnderTag, isValidTag, normalizeTag, renameTagIn, tagRename, type TagRename, UNSAFE } from "../tagRename";

const byText = (x: string, y: string) => (x < y ? -1 : x > y ? 1 : 0);

/** The spelling most notes use; of two used as much, the first in byte order (as the tag list). */
const listedSpelling = (spellings: Map<string, number> | undefined) =>
  [...(spellings ?? [])].sort((a, b) => b[1] - a[1] || byText(a[0], b[0]))[0]?.[0];

/** `tag:` filters in a saved search or query: the filter with what precedes it, then its values. */
const TAG_FILTER = /((?:^|[\s(])-?tag:)([^\s"()]+)/gi;

/** The bookmarks (saved searches and queries) that name the tag, as [now, renamed]. */
function bookmarkRenames(rename: TagRename): [string, string][] {
  return M.bookmarks.flatMap((saved): [string, string][] => {
    const prefix = ["search:", "query:"].find((p) => saved.startsWith(p));
    if (!prefix) return [];
    const query = saved.slice(prefix.length);
    const out = query.replace(TAG_FILTER, (_all, filter: string, values: string) => {
      const renamed = values.split("|").map((value) => {
        const name = value.replace(/^#+/, "");
        const to = rename(name);
        return to === null ? value : value.slice(0, value.length - name.length) + to;
      });
      return filter + renamed.join("|");
    });
    return out === query ? [] : [[saved, prefix + out]];
  });
}

/** Replaces each bookmark still in the list with its pair (dropping it if that is there already). */
function replaceBookmarks(pairs: [string, string][]): number {
  let replaced = 0;
  const list = [...M.bookmarks];
  for (const [before, after] of pairs) {
    const at = list.indexOf(before);
    if (at < 0) continue;
    if (list.includes(after)) list.splice(at, 1);
    else list[at] = after;
    replaced++;
  }
  if (replaced) M.bookmarks = list;
  return replaced;
}

/** What a rename of `from` to `to` covers: both names checked, the spellings in use, and the notes. */
function tagScope(fromTyped: unknown, toTyped: unknown) {
  const from = normalizeTag(String(fromTyped ?? ""));
  const typed = normalizeTag(String(toTyped ?? ""));
  if (!from) throw err("invalid", "Name the tag to rename.");
  if (!isValidTag(typed))
    throw err(
      "invalid",
      typed
        ? `“${typed}” can't be a tag: a tag is letters, digits, _ and -, with / between nested parts, and can't be only digits.`
        : "Give the tag a name.",
    );
  const [fromKey, toKey] = [from.toLowerCase(), typed.toLowerCase()];
  const fromSpellings = new Map<string, number>();
  const toSpellings = new Map<string, number>();
  const nested = new Map<string, Map<string, number>>();
  const count = (spellings: Map<string, number>, tag: string) => spellings.set(tag, (spellings.get(tag) ?? 0) + 1);
  const candidates: string[] = [];
  let withTarget = 0;
  for (const path of [...files.keys()].filter((p) => kindOf(p) === "markdown").sort(byText)) {
    let carries = false;
    let target = false;
    for (const tag of mockPropsAndTags(files.get(path)!.content).tags) {
      const key = tag.toLowerCase();
      if (isUnderTag(key, fromKey)) {
        carries = true;
        count(key === fromKey ? fromSpellings : (nested.get(key) ?? nested.set(key, new Map()).get(key)!), tag);
      } else if (isUnderTag(key, toKey)) {
        target = true;
        if (key === toKey) count(toSpellings, tag);
      }
    }
    if (carries) candidates.push(path);
    if (target) withTarget++;
  }
  if (!candidates.length) throw err("not_found", `tag #${from}`);
  // One spelling per tag: a tag that joins another takes the name the vault lists it under.
  const to = listedSpelling(toSpellings) ?? typed;
  const preview: TagRenamePreview = {
    from: listedSpelling(fromSpellings) ?? from,
    to,
    unchanged: false,
    merge: withTarget > 0,
    notes_with_target: withTarget,
    nested: [...nested.values()].map((spellings) => listedSpelling(spellings)!).sort(byText),
    files: [],
    skipped: [],
    bookmarks: 0,
  };
  return { rename: tagRename(fromKey, to), same: fromKey === toKey, candidates, preview };
}

/** The undo's name for an operation: undoing an undo does it again. */
function undoSummary(summary: string): string {
  if (summary.startsWith("Undid: ")) return `Redid: ${summary.slice(7)}`;
  return `Undid: ${summary.startsWith("Redid: ") ? summary.slice(7) : summary}`;
}

/** Runs `work` as operation `id`: the versions it tracks belong to it. Dropped if it changed nothing. */
function asOperation<T>(summary: string, bookmarks: [string, string][], work: () => T): { id: number; out: T } {
  const id = M.nextOperation++;
  M.operations.set(id, { summary, bookmarks });
  M.operation = { id, summary };
  try {
    return { id, out: work() };
  } finally {
    M.operation = null;
  }
}

export const tagsCommands = {
  previewTagRename: async (from, to) => {
    const { rename, same, candidates, preview } = tagScope(from, to);
    for (const path of candidates) {
      const content = files.get(path)!.content;
      const rewritten = renameTagIn(content, rename);
      if (rewritten === UNSAFE) preview.skipped.push({ path, error: UNSAFE });
      else if (rewritten) preview.files.push({ path, hash: hash(content), occurrences: rewritten.occurrences });
    }
    preview.bookmarks = bookmarkRenames(rename).length;
    preview.unchanged = same && !preview.files.length && !preview.skipped.length && !preview.bookmarks;
    return preview;
  },
  renameTag: async (from, to, seen, generation) => {
    checkGeneration(generation);
    const { rename, same, candidates, preview } = tagScope(from, to);
    const expected = new Map((seen as TagFile[]).map((f) => [f.path, f.hash]));
    const changed: string[] = [];
    const skipped: FailedLink[] = [];
    let occurrences = 0;
    const pairs = bookmarkRenames(rename);
    const summary = preview.merge
      ? `Merged #${preview.from} into #${preview.to}`
      : `Renamed #${preview.from} to #${preview.to}`;
    const { id, out: bookmarks } = asOperation(summary, pairs, () => {
      for (const path of candidates) {
        const content = files.get(path)!.content;
        const rewritten = renameTagIn(content, rename);
        if (!rewritten) continue;
        const problem =
          rewritten === UNSAFE
            ? UNSAFE
            : !expected.has(path)
              ? "it got the tag after the preview"
              : expected.get(path) !== hash(content)
                ? "it changed since the preview"
                : null;
        if (problem || rewritten === UNSAFE) {
          skipped.push({ path, error: problem ?? UNSAFE });
          continue;
        }
        keepBefore(path);
        write(path, rewritten.text);
        track(path, "edited", rewritten.text);
        occurrences += rewritten.occurrences;
        changed.push(path);
      }
      return replaceBookmarks(pairs);
    });
    const kept = changed.length > 0 || bookmarks > 0;
    if (!kept) M.operations.delete(id);
    return {
      from: preview.from,
      to: preview.to,
      unchanged: same && !changed.length && !skipped.length && !bookmarks,
      merge: preview.merge,
      nested: preview.nested,
      changed,
      occurrences,
      skipped,
      proposed: [],
      bookmarks,
      operation: kept ? id : null,
    };
  },
  undoOperation: async (id, generation) => {
    checkGeneration(generation);
    const operation = M.operations.get(id as number);
    const versions = M.versions.filter((v) => v.operation?.id === id);
    const pairs = (operation?.bookmarks ?? []).map(([before, after]): [string, string] => [after, before]);
    if (!operation || (!versions.length && !pairs.length)) throw err("not_found", `operation ${id}`);
    const restored: string[] = [];
    const skipped: FailedLink[] = [];
    const { id: undo, out: bookmarks } = asOperation(undoSummary(operation.summary), pairs, () => {
      for (const v of versions) {
        try {
          restored.push(undoVersion(v.id));
        } catch (e) {
          const { code, message } = e as { code?: string; message?: string };
          skipped.push({
            path: v.path,
            error:
              code === "conflict" ? "it changed again since" : code === "not_found" ? "it is gone" : String(message),
          });
        }
      }
      return replaceBookmarks(pairs);
    });
    const kept = restored.length > 0 || bookmarks > 0;
    if (!kept) M.operations.delete(undo);
    return { summary: operation.summary, restored, skipped, proposed: [], bookmarks, operation: kept ? undo : null };
  },
} satisfies Partial<typeof commands>;
