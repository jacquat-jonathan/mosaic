// Renaming a tag in a note's text, like the core's (crates/mosaic-core/src/tags.rs): inline #tags
// where the mock's parser finds them, frontmatter `tags`/`tag` values in place, and every rewrite
// read back before it counts. Both run the cases in fixtures/tag-rename.json.

import { parse as parseYaml } from "yaml";
import { TAG_RE } from "../../links";
import { frontmatterStrings, mockPropsAndTags, mockTagRanges, uniqueTags } from "./query";

/** Why a note that carries the tag was left alone. */
export const UNSAFE = "its tags are written in a way Mosaic can't rewrite safely; rename them by hand";

/** A tag as someone typed it, without the `#` it may be written with. */
export const normalizeTag = (tag: string) => tag.trim().replace(/^#+/, "").trim();

/** Whether `tag` can be written as an inline `#tag` and every part between its slashes has something in it. */
export function isValidTag(tag: string): boolean {
  if (tag.split("/").some((part) => part === "")) return false;
  const found = [...`#${tag}`.matchAll(TAG_RE)];
  return found.length === 1 && found[0][2] === tag;
}

/** Whether the tag with key `key` is the tag with key `root` or nested under it. */
export const isUnderTag = (key: string, root: string) => key === root || key.startsWith(`${root}/`);

/** The new name of a tag, if the rename covers it. */
export type TagRename = (tag: string) => string | null;

/** One rename: `from` (whatever its case) and every tag nested under it take `to` in its place. */
export function tagRename(from: string, to: string): TagRename {
  const fromKey = from.toLowerCase();
  return (tag) => {
    if (tag.toLowerCase() === fromKey) return to;
    for (let i = tag.indexOf("/"); i >= 0; i = tag.indexOf("/", i + 1))
      if (tag.slice(0, i).toLowerCase() === fromKey) return to + tag.slice(i);
    return null;
  };
}

type Range = [number, number];
/** One replacement. `counts` marks an occurrence of the renamed tag: renamed, or taken out as a repeat. */
type Edit = { range: Range; text: string; counts: boolean };
/** One tag in a frontmatter value: its name, and what to take out to remove it after a kept item or first. */
type Item = { name: Range; withBefore: Range; withAfter: Range };

const isSpace = (c: string | undefined) => c === " " || c === "\t" || c === "\r" || c === "\n";
const isBlank = (c: string | undefined) => c === " " || c === "\t";

/** The lines of `text` between `from` and `to`, each with its line break and where it starts. */
function linesOf(text: string, from: number, to: number): { at: number; line: string }[] {
  const out: { at: number; line: string }[] = [];
  for (let at = from; at < to; ) {
    const nl = text.indexOf("\n", at);
    const end = nl < 0 || nl >= to ? to : nl + 1;
    out.push({ at, line: text.slice(at, end) });
    at = end;
  }
  return out;
}

/** The value of the top-level key `name`: from after its colon to the next top-level key. */
function valueRegion(yaml: string, name: string): Range | null {
  let start: number | null = null;
  for (const { at, line } of linesOf(yaml, 0, yaml.length)) {
    if (start !== null) {
      // Indented lines, list items, a closing bracket, comments and blank lines belong to the value.
      if (!/^[ \t\-\]#\r\n]/.test(line)) return [start, at];
      continue;
    }
    for (const quote of ["", '"', "'"]) {
      const key = `${quote}${name}${quote}`;
      if (!line.startsWith(key)) continue;
      const rest = line.slice(key.length).replace(/^[ \t]+/, "");
      if (!rest.startsWith(":")) continue;
      const value = rest.slice(1);
      if (value !== "" && !isSpace(value[0])) continue;
      start = at + line.length - value.length;
      break;
    }
  }
  return start === null ? null : [start, yaml.length];
}

const isCommentStart = (yaml: string, at: number) => yaml[at] === "#" && (at === 0 || isSpace(yaml[at - 1]));

function trimmed(yaml: string, [start, end]: Range): Range {
  while (start < end && isSpace(yaml[start])) start++;
  while (end > start && isSpace(yaml[end - 1])) end--;
  return [start, end];
}

/** The tag's name in `range`: without the spaces around it or the `#`s it may start with. */
function nameRange(yaml: string, range: Range): Range {
  let [start, end] = trimmed(yaml, range);
  while (start < end && yaml[start] === "#") start++;
  return [start, end];
}

/** The end of the quoted scalar that opens at `at`, when it sits on one line and has no escapes. */
function quotedEnd(yaml: string, at: number, limit: number): number | null {
  const quote = yaml[at];
  const found = yaml.slice(at + 1, limit).indexOf(quote);
  if (found < 0) return null;
  const close = at + 1 + found;
  const inner = yaml.slice(at + 1, close);
  const escaped = inner.includes("\\") || yaml.slice(close + 1, limit).startsWith(quote);
  return !escaped && !inner.includes("\n") ? close + 1 : null;
}

/** The scalar between `start` and `end` of one line, as [whole, inside its quotes]. */
function scalarIn(yaml: string, start: number, end: number): [Range, Range] | null {
  const [at, stopAt] = trimmed(yaml, [start, end]);
  if (at >= stopAt) return null;
  if (yaml[at] === '"' || yaml[at] === "'") {
    const close = quotedEnd(yaml, at, stopAt);
    if (close === null) return null;
    // Only spaces or a comment may follow the closing quote.
    const rest = yaml.slice(close, stopAt).replace(/^[ \t]+/, "");
    return rest === "" || rest.startsWith("#")
      ? [
          [at, close],
          [at + 1, close - 1],
        ]
      : null;
  }
  if ("[{&*!|>#".includes(yaml[at])) return null;
  let stop = stopAt;
  for (let i = at; i < stopAt; i++)
    if (isCommentStart(yaml, i)) {
      stop = i;
      break;
    }
  const plain = trimmed(yaml, [at, stop]);
  return [plain, plain];
}

/** The tags of a flow list, from after its `[` to its `]`; nothing for one that holds more than strings. */
function flowItems(yaml: string, from: number, to: number): Item[] {
  const items: Item[] = [];
  let comma: number | null = null;
  let quoted: Range | null = null;
  let plain: number | null = null;
  for (let at = from; at < to; at++) {
    const c = yaml[at];
    if ((c === '"' || c === "'") && plain === null && quoted === null) {
      const close = quotedEnd(yaml, at, to);
      if (close === null) return [];
      quoted = [at, close];
      at = close - 1;
    } else if (c === "," || c === "]") {
      const text: Range | null = plain === null ? null : trimmed(yaml, [plain, at]);
      const whole: Range | null = quoted ?? text;
      const inner: Range | null = quoted ? [quoted[0] + 1, quoted[1] - 1] : text;
      if (whole && inner) {
        // Removed first of its list, an item takes the comma and spaces after it.
        let after = whole[1];
        if (c === ",") {
          after = at + 1;
          while (after < to && isBlank(yaml[after])) after++;
        }
        items.push({
          name: nameRange(yaml, inner),
          withBefore: [comma ?? whole[0], whole[1]],
          withAfter: [whole[0], after],
        });
      }
      if (c === "]") return items;
      comma = at;
      quoted = null;
      plain = null;
    } else if ("[{}&*".includes(c) || (c === "#" && isCommentStart(yaml, at))) return [];
    else if (!isSpace(c)) {
      // Text after a closing quote isn't a string this reads.
      if (quoted) return [];
      plain ??= at;
    }
  }
  return [];
}

/** The tags of a list: a flow list (`[a, "b"]`) or one `- item` per line. */
function listItems(yaml: string, [from, to]: Range): Item[] {
  const first = trimmed(yaml, [from, to])[0];
  if (first < to && yaml[first] === "[") return flowItems(yaml, first + 1, to);
  const items: Item[] = [];
  for (const { at, line } of linesOf(yaml, from, to)) {
    const body = line.replace(/[\r\n]+$/, "");
    const indent = body.length - body.replace(/^[ \t]+/, "").length;
    if (body[indent] !== "-") continue;
    const rest = body.slice(indent + 1);
    if (rest !== "" && !isBlank(rest[0])) continue;
    const scalar = scalarIn(yaml, at + indent + 1, at + body.length);
    if (!scalar) continue;
    // The item goes with its line; a last line without a line break takes the one before it.
    const whole: Range = [at, at + line.length];
    if (!line.endsWith("\n")) {
      if (whole[0] > 0 && yaml[whole[0] - 1] === "\n") whole[0]--;
      if (whole[0] > 0 && yaml[whole[0] - 1] === "\r") whole[0]--;
    }
    items.push({ name: nameRange(yaml, scalar[1]), withBefore: whole, withAfter: whole });
  }
  return items;
}

/** The tags of one string, separated by commas (`tags: a, b` or `tags: "#a, b"`). */
function stringItems(yaml: string, [from, to]: Range): Item[] {
  const nl = yaml.slice(from, to).indexOf("\n");
  const scalar = scalarIn(yaml, from, nl < 0 ? to : from + nl);
  if (!scalar) return [];
  const [start, end] = scalar[1];
  const items: Item[] = [];
  let partStart = start;
  let comma: number | null = null;
  for (let at = start; at <= end; at++) {
    if (at < end && yaml[at] !== ",") continue;
    const whole = trimmed(yaml, [partStart, at]);
    let after = at;
    if (at < end) {
      after++;
      while (after < end && isBlank(yaml[after])) after++;
    }
    items.push({
      name: nameRange(yaml, whole),
      withBefore: [comma ?? whole[0], whole[1]],
      withAfter: [whole[0], after],
    });
    comma = at;
    partStart = at + 1;
  }
  return items;
}

/**
 * The edits that rename the tags of a frontmatter block: each tag the rename covers gets its new
 * name where it is written, and a tag the rename makes a repeat of another in the block is taken out.
 */
function frontmatterEdits(yaml: string, rename: TagRename): Edit[] {
  let map: unknown;
  try {
    map = parseYaml(yaml);
  } catch {
    return [];
  }
  if (!map || typeof map !== "object" || Array.isArray(map)) return [];
  const values = ["tags", "tag"].flatMap((name) =>
    name in map ? [[name, (map as Record<string, unknown>)[name]] as const] : [],
  );
  // Only a block that carries a tag to rename is looked into.
  if (!values.some(([, v]) => frontmatterStrings(v, true).some((t) => rename(t) !== null))) return [];
  const lists: Item[][] = [];
  for (const [name, value] of values) {
    const region = valueRegion(yaml, name);
    if (!region) continue;
    lists.push(
      Array.isArray(value) ? listItems(yaml, region) : typeof value === "string" ? stringItems(yaml, region) : [],
    );
  }
  // In the order they are written, so the first of two equal tags is the one kept.
  lists.sort((a, b) => (a[0]?.name[0] ?? -1) - (b[0]?.name[0] ?? -1));
  const edits: Edit[] = [];
  // Per tag already met in the block: whether the rename gave it that name.
  const seen = new Map<string, boolean>();
  for (const items of lists) {
    let keptBefore = false;
    for (const item of items) {
      const written = yaml.slice(item.name[0], item.name[1]);
      if (written === "") continue;
      const renamed = rename(written);
      const key = (renamed ?? written).toLowerCase();
      const earlier = seen.get(key);
      // A repeat the rename made: one of the two took the other's name.
      if (earlier !== undefined && (earlier || renamed !== null)) {
        edits.push({ range: keptBefore ? item.withBefore : item.withAfter, text: "", counts: renamed !== null });
        continue;
      }
      if (earlier === undefined) seen.set(key, renamed !== null);
      keptBefore = true;
      if (renamed !== null && renamed !== written) edits.push({ range: item.name, text: renamed, counts: true });
    }
  }
  return edits;
}

/** A note's properties other than its tags, to check a rewrite left them as they were. */
function otherProperties(props: Record<string, unknown>): string {
  const { tags: _tags, tag: _tag, ...rest } = props;
  return JSON.stringify(rest);
}

/**
 * A Markdown note's text after `rename` and how many tags were rewritten in it: null when it has
 * nothing to rename, `UNSAFE` when it carries the tag but can't be rewritten safely.
 */
export function renameTagIn(
  text: string,
  rename: TagRename,
): { text: string; occurrences: number } | typeof UNSAFE | null {
  const before = mockPropsAndTags(text);
  const expected = uniqueTags(before.tags.map((t) => rename(t) ?? t));
  const where = mockTagRanges(text);
  const edits: Edit[] = [];
  if (where.frontmatter) {
    const [start, end] = where.frontmatter;
    for (const e of frontmatterEdits(text.slice(start, end), rename))
      edits.push({ ...e, range: [e.range[0] + start, e.range[1] + start] });
  }
  for (const [start, end] of where.tags) {
    const to = rename(text.slice(start, end));
    if (to !== null && to !== text.slice(start, end)) edits.push({ range: [start, end], text: to, counts: true });
  }
  if (!edits.length) return expected.join("\n") === before.tags.join("\n") ? null : UNSAFE;
  const occurrences = edits.filter((e) => e.counts).length;
  edits.sort((a, b) => a.range[0] - b.range[0]);
  // Two repeats taken out side by side can share a line break: they go as one.
  const merged: Edit[] = [];
  for (const e of edits) {
    const last = merged.at(-1);
    if (last && e.range[0] < last.range[1]) {
      if (last.text !== "" || e.text !== "") return UNSAFE;
      last.range = [last.range[0], Math.max(last.range[1], e.range[1])];
    } else merged.push({ ...e });
  }
  let out = text;
  for (const e of merged.reverse()) out = out.slice(0, e.range[0]) + e.text + out.slice(e.range[1]);
  // The parser has the last word: the tags are the renamed ones, and the other properties stayed.
  const after = mockPropsAndTags(out);
  if (after.tags.join("\n") !== expected.join("\n") || otherProperties(after.props) !== otherProperties(before.props))
    return UNSAFE;
  return { text: out, occurrences };
}
