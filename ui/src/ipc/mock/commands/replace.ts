// The mock's find and replace across the vault, like the core's
// (crates/mosaic-core/src/api/replace.rs). Agents' folder rules and review are the core's alone.

import type { commands, FailedLink, ReplacePreview, ReplaceQuery, ReplaceSelection } from "../../bindings";
import { kindOf } from "../../kinds";
import { M } from "../state";
import { files, err, hash, norm, write, checkGeneration } from "../files";
import { beginOperation, keepBefore, track, withinOperation } from "../history";
import { mockPropsAndTags } from "../query";
import { isUnderTag } from "../tagRename";
import { MATCH_CAP, matcher, replaceSummary, utf8Length, type Matcher } from "../replaceText";

/** The kinds a replace looks at: Markdown and the kinds stored as plain text. Not canvases or drawings. */
const KINDS = new Set(["markdown", "text", "csv", "json", "yaml", "graphviz", "html", "code"]);
/** Too large to keep a version of, so a change couldn't be undone. */
const MAX_BYTES = 2 * 1024 * 1024;
/** The most files one preview call reads, as in the core. */
const BATCH_FILES = 500;

const CHANGED = "it changed since the preview";
const TOO_LARGE = "the result would be over 2 MB, too large to keep a version of";

const byText = (x: string, y: string) => (x < y ? -1 : x > y ? 1 : 0);

/** The query's matcher; a query that can't run is `invalid`, with why. */
function matcherOf(query: ReplaceQuery): Matcher {
  try {
    return matcher(query);
  } catch (message) {
    throw err("invalid", String(message));
  }
}

/** A scan that reports a pattern matching nothing as `invalid`, like the core. */
function scanOf(found: Matcher, text: string, limit: number, keep?: (index: number) => boolean) {
  try {
    return found.scan(text, limit, keep);
  } catch (message) {
    throw err("invalid", String(message));
  }
}

/** Whether a replace with this query looks at `path`: its kind, the folder and the tag. */
function scopeOf(query: ReplaceQuery): (path: string) => boolean {
  const folder = (query.path ?? "")
    .trim()
    .replace(/^\/+|\/+$/g, "")
    .toLowerCase();
  const tag = (query.tag ?? "")
    .trim()
    .replace(/^#+|#+$/g, "")
    .toLowerCase();
  return (path) => {
    if (!KINDS.has(kindOf(path))) return false;
    const lower = path.toLowerCase();
    if (folder && lower !== folder && !lower.startsWith(`${folder}/`)) return false;
    if (!tag) return true;
    return (
      kindOf(path) === "markdown" &&
      mockPropsAndTags(files.get(path)?.content ?? "").tags.some((t) => isUnderTag(t.toLowerCase(), tag))
    );
  };
}

/** Why `after` must not be written in place of `before`, if it must not. */
function refusal(path: string, before: string, after: string): string | null {
  if (utf8Length(after) > MAX_BYTES) return TOO_LARGE;
  const valid = (text: string) => {
    try {
      JSON.parse(text);
      return true;
    } catch {
      return false;
    }
  };
  // A JSON file that was valid stays valid; one already broken is the person's to mend.
  return kindOf(path) === "json" && valid(before) && !valid(after) ? "the result would not be valid JSON" : null;
}

/** Why not every match in `content` may be replaced, if they may not (the core's `whole_refusal`). */
function wholeRefusal(find: Matcher, path: string, content: string): string | null {
  const whole = scanOf(find, content, Number.MAX_SAFE_INTEGER);
  return whole.tooLarge
    ? TOO_LARGE
    : refusal(
        path,
        content,
        whole.rewritten(() => true),
      );
}

let batchFiles = BATCH_FILES;
/** Makes the preview page through fewer files a call (tests of the paging; `null` puts the core's back). */
export function mockReplaceBatch(size: number | null) {
  batchFiles = size ?? BATCH_FILES;
}

export const replaceCommands = {
  previewReplace: async (query, after, found) => {
    const find = matcherOf(query);
    const inScope = scopeOf(query);
    const all = [...files.keys()].filter(inScope).sort(byText);
    const rest = all.filter((path) => after === null || path > after);
    const out: ReplacePreview = {
      files: [],
      skipped: [],
      searched: 0,
      total: after === null ? all.length : null,
      unsearched: 0,
      next: null,
      capped: false,
    };
    let left = Math.max(0, MATCH_CAP - found);
    for (const path of rest.slice(0, batchFiles)) {
      out.searched++;
      const file = files.get(path)!;
      if (file.unreadable || utf8Length(file.content) > MAX_BYTES) {
        out.unsearched++;
        continue;
      }
      const scan = scanOf(find, file.content, left);
      // A file with more changes than the run has left is judged on all of them too: one whose
      // whole replacement must not be written isn't offered in part.
      const error = scan.tooLarge
        ? TOO_LARGE
        : scan.found.length
          ? (refusal(
              path,
              file.content,
              scan.rewritten(() => true),
            ) ?? (scan.more ? wholeRefusal(find, path, file.content) : null))
          : null;
      // A file left as it is takes none of the run's limit and doesn't end the run.
      if (error) {
        out.skipped.push({ path, error });
        continue;
      }
      if (scan.found.length) {
        left -= scan.found.length;
        out.files.push({ path, hash: hash(file.content), matches: scan.shown() });
      }
      if (scan.more) {
        out.capped = true;
        break;
      }
    }
    if (!out.capped && rest.length > batchFiles) out.next = rest[batchFiles - 1];
    return out;
  },
  replaceInFiles: async (query, selections, operation, generation) => {
    checkGeneration(generation);
    const find = matcherOf(query);
    const inScope = scopeOf(query);
    // The selection is checked whole before anything is written, like the core.
    let asked = 0;
    for (const selection of selections as ReplaceSelection[]) {
      if (selection.matches.some((index) => !(index >= 0 && index < MATCH_CAP)))
        throw err("invalid", `${selection.path}: a replace numbers its changes in a file from 0 to ${MATCH_CAP - 1}`);
      asked += new Set(selection.matches).size;
    }
    // Only the operation of this very query can be joined (in the core, by the caller that began it).
    const askedQuery = JSON.stringify([
      query.find,
      query.replace,
      !!query.match_case,
      !!query.whole_word,
      !!query.regex,
      query.path ?? null,
      query.tag ?? null,
    ]);
    const joined = operation === null ? undefined : M.operations.get(operation)?.replace;
    if (operation !== null && joined?.query !== askedQuery) throw err("not_found", `replace operation ${operation}`);
    const made = joined?.made ?? 0;
    if (made + asked > MATCH_CAP)
      throw err("invalid", `One replace makes at most ${MATCH_CAP} changes. Run it again for the rest.`);
    // What is asked for counts against the operation before any of it is written, as in the core.
    const counted = { query: askedQuery, made: made + asked };
    const id = operation ?? beginOperation(replaceSummary(query), [], counted);
    M.operations.get(id)!.replace = counted;
    const changed: string[] = [];
    const skipped: FailedLink[] = [];
    let replacements = 0;
    withinOperation(id, () => {
      for (const selection of selections as ReplaceSelection[]) {
        const skip = (error: string) => skipped.push({ path: selection.path, error });
        // The path as the vault lists it; one that is no path of the vault is refused as that.
        let path: string;
        try {
          const given = norm(selection.path);
          path = files.storedKey(given) ?? given;
        } catch (cause) {
          skip(`invalid path: ${(cause as { message: string }).message}`);
          continue;
        }
        const file = files.get(path);
        if (!inScope(path)) skip("it is not part of this search");
        else if (!file) skip("it is gone");
        else if (file.unreadable) skip("it can't be read as text");
        else if (hash(file.content) !== selection.hash) skip(CHANGED);
        else if (selection.matches.length) {
          const chosen = new Set(selection.matches);
          const limit = Math.max(...chosen) + 1;
          const scan = scanOf(find, file.content, limit, (index) => chosen.has(index));
          if (scan.tooLarge) {
            skip(TOO_LARGE);
            continue;
          }
          if (scan.found.length < limit) {
            skip(CHANGED);
            continue;
          }
          const text = scan.rewritten((index) => chosen.has(index));
          if (text === file.content) continue;
          // Some of the file's matches only: refused when all of them would be, as the preview
          // refuses the file then.
          const partial = scan.more || scan.found.length !== chosen.size;
          const error = refusal(path, file.content, text) ?? (partial ? wholeRefusal(find, path, file.content) : null);
          if (error) {
            skip(error);
            continue;
          }
          keepBefore(path);
          write(path, text);
          track(path, "edited", text);
          replacements += chosen.size;
          changed.push(path);
        }
      }
    });
    // An operation this call began and that changed nothing is forgotten.
    const kept = operation !== null || changed.length > 0;
    if (!kept) M.operations.delete(id);
    return {
      changed,
      replacements,
      skipped,
      proposed: [],
      operation: kept ? id : null,
      unsearched: 0,
      capped: false,
    };
  },
} satisfies Partial<typeof commands>;
