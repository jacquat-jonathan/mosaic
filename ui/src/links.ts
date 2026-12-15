// Link parsing and resolution against the vault file list: Obsidian's rules, except that among
// several notes with the same name the nearest wins (see `resolveLink`).
// Mirrors crates/mosaic-core/src/links.rs; both are tested against fixtures/links.json.

import type { Entry } from "./ipc/types";

/** The folder of a vault path ("" at the root). Kept here so link resolution imports no app state
 * (the browser mock uses it too). */
const parentOf = (path: string) => {
  const i = path.lastIndexOf("/");
  return i < 0 ? "" : path.slice(0, i);
};

export interface WikiLink {
  /** Note or file name/path as written, without #heading, ^block or |alias. */
  target: string;
  heading: string | null;
  block: string | null;
  alias: string | null;
}

/** A wiki link or embed: `!` in group 1, the text between the brackets in group 2. Mirrors `WIKI` in
 * crates/mosaic-core/src/parse.rs; both are tested against fixtures/markdown.json. */
export const WIKI_RE = /(!?)\[\[([^[\]\n]+?)\]\]/g;

/** A #tag: the character before it in group 1, the tag without `#` in group 2. Mirrors `TAG` in
 * crates/mosaic-core/src/parse.rs; both are tested against fixtures/markdown.json. */
export const TAG_RE = /(^|[\s(,])#([\p{L}\p{N}_\-/]*[\p{L}_\-/][\p{L}\p{N}_\-/]*)/gu;

export function parseWikiLink(inner: string): WikiLink {
  let rest = inner;
  let alias: string | null = null;
  const bar = rest.indexOf("|");
  if (bar >= 0) {
    alias = rest.slice(bar + 1).trim() || null;
    // `\|` is the pipe escaped inside a table cell; the backslash isn't part of the target.
    rest = rest.slice(0, rest[bar - 1] === "\\" ? bar - 1 : bar);
  }
  let block: string | null = null;
  const caret = rest.indexOf("^");
  if (caret >= 0) {
    block = rest.slice(caret + 1).trim() || null;
    rest = rest.slice(0, caret);
  }
  let heading: string | null = null;
  const hash = rest.indexOf("#");
  if (hash >= 0) {
    heading = rest.slice(hash + 1).trim() || null;
    rest = rest.slice(0, hash);
  }
  return { target: rest.trim(), heading, block, alias };
}

/**
 * The page a `#page=N` subpath names (from 1), or null. `[[file.pdf#page=2]]` opens the PDF at page 2;
 * for a PDF it is a page, not a heading, and the core keeps it through renames like any subpath.
 */
export function pdfPage(subpath: string | null | undefined): number | null {
  const m = /^page=(\d{1,6})$/i.exec(subpath?.trim() ?? "");
  const page = m ? Number(m[1]) : 0;
  return page >= 1 ? page : null;
}

/** Text shown for a rendered link. */
export function linkLabel(l: WikiLink): string {
  if (l.alias) return l.alias;
  const base = l.target.split("/").pop() ?? l.target;
  const page = /\.pdf$/i.test(l.target) ? pdfPage(l.heading) : null;
  const sub = page ? ` › p. ${page}` : l.heading ? ` › ${l.heading}` : l.block ? ` › ^${l.block}` : "";
  return (base || "") + sub || l.heading || "";
}

const fileName = (path: string) => path.slice(path.lastIndexOf("/") + 1);

/** Joins `rel` (which may contain `..` and `.`) onto `dir`; null if it climbs above the vault root. */
export function joinRelative(dir: string, rel: string): string | null {
  const parts = dir.split("/").filter(Boolean);
  for (const seg of rel.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      if (!parts.length) return null;
      parts.pop();
    } else parts.push(seg);
  }
  return parts.join("/");
}

/** Notes are linked without ".md"; other files (and notes written with it) by full name. */
const candidates = (lower: string) => (lower.endsWith(".md") ? [lower] : [`${lower}.md`, lower]);

/** Length in Unicode scalars (code points), like Rust's `chars().count()`; `.length` counts UTF-16 units. */
const scalarLength = (s: string) => {
  let n = 0;
  for (const _ of s) n++;
  return n;
};

/** Code point order, like Rust's string comparison (upper case before lower case). Plain `<` compares
 * UTF-16 units and misorders astral characters against U+E000..U+FFFF. */
const codePointOrder = (a: string, b: string) => {
  const x = a[Symbol.iterator]();
  const y = b[Symbol.iterator]();
  for (;;) {
    const p = x.next();
    const q = y.next();
    if (p.done || q.done) return p.done === q.done ? 0 : p.done ? -1 : 1;
    const d = p.value.codePointAt(0)! - q.value.codePointAt(0)!;
    if (d) return d;
  }
};

/** How names are compared: lower case in NFC, as macOS treats `Plan`/`plan` and NFC/NFD `Café` as one. */
const fold = (s: string): string => s.normalize("NFC").toLowerCase().normalize("NFC");

/** Lookup tables for one file list, built once per `entries` array (like Rust's `FileSet`). */
interface FileIndex {
  /** Folded vault path (see `fold`) → the first file with that path. */
  exact: Map<string, string>;
  /** Folded file name → files with that name, shortest path first (ties in code point order); `lookup`
   * then orders them by distance. */
  byName: Map<string, string[]>;
}

const indexes = new WeakMap<Entry[], FileIndex>();

/** The index for `entries`, cached while the array is unchanged (the vault replaces it on every change). */
function indexFor(entries: Entry[]): FileIndex {
  let index = indexes.get(entries);
  if (index) return index;
  index = { exact: new Map(), byName: new Map() };
  for (const e of entries) {
    if (e.is_dir) continue;
    const folded = fold(e.path);
    if (!index.exact.has(folded)) index.exact.set(folded, e.path);
    const name = fileName(folded);
    const bucket = index.byName.get(name);
    if (bucket) bucket.push(e.path);
    else index.byName.set(name, [e.path]);
  }
  for (const bucket of index.byName.values())
    bucket.sort((a, b) => scalarLength(a) - scalarLength(b) || codePointOrder(a, b));
  indexes.set(entries, index);
  return index;
}

/** Steps between two folders (folded, "" for the root) in the folder tree: up from `a` to their
 * deepest common ancestor, then down to `b`. */
function folderDistance(a: string, b: string): number {
  const x = a.split("/").filter(Boolean);
  const y = b.split("/").filter(Boolean);
  let common = 0;
  while (common < x.length && common < y.length && x[common] === y[common]) common++;
  return x.length - common + y.length - common;
}

/** An exact vault path, else the files whose path ends with `/name`, nearest to `fromDir` first
 * (ties: shortest path, then code point order). With `legacy`, the old order: a file in `fromDir`
 * first, then the shortest path; links Mosaic writes must read the same under both. */
function lookup(name: string, index: FileIndex, fromDir: string, legacy: boolean): string[] {
  const exact = index.exact.get(name);
  if (exact !== undefined) return [exact];
  const suffix = `/${name}`;
  const dir = fold(fromDir);
  // The bucket is already shortest first, ties in code point order; `sort` is stable.
  return (index.byName.get(fileName(name)) ?? [])
    .filter((p) => fold(p).endsWith(suffix))
    .map((p) => {
      const d = fold(parentOf(p));
      return { p, rank: legacy ? Number(d !== dir) : folderDistance(dir, d) };
    })
    .sort((a, b) => a.rank - b.rank)
    .map((m) => m.p);
}

/** The matches for `target`, and the key to look up as an alias when there are none. */
function matchesFor(
  target: string,
  entries: Entry[],
  fromPath: string | null,
  markdown: boolean,
  legacy: boolean,
): { found: string[]; alias: string | null } {
  const fromDir = fromPath ? parentOf(fromPath) : "";
  let t = target.trim().replace(/\\/g, "/");
  if (!t) return { found: fromPath === null ? [] : [fromPath], alias: null };
  if (t.startsWith("./")) t = t.slice(2);
  const index = indexFor(entries);
  if (t.startsWith("/")) {
    t = t.replace(/^\/+/, "");
  } else if (markdown || t.startsWith("../")) {
    const rel = joinRelative(fromDir, t);
    if (rel !== null) {
      for (const name of candidates(fold(rel))) {
        const exact = index.exact.get(name);
        if (exact !== undefined) return { found: [exact], alias: null };
      }
    }
    if (t.startsWith("../")) return { found: [], alias: null };
  }
  const lower = fold(t);
  for (const name of candidates(lower)) {
    const found = lookup(name, index, fromDir, legacy);
    if (found.length) return { found, alias: null };
  }
  return { found: [], alias: lower.includes("/") ? null : lower };
}

function resolveWith(
  target: string,
  entries: Entry[],
  fromPath: string | null,
  aliases: [string, string][],
  markdown: boolean,
  legacy: boolean,
): string | null {
  const { found, alias } = matchesFor(target, entries, fromPath, markdown, legacy);
  if (found.length) return found[0];
  if (alias !== null) return aliases.find(([a]) => fold(a) === alias)?.[1] ?? null;
  return null;
}

/**
 * Resolves a link target to a vault path, or null if unresolved. Rules: Obsidian's, except that among
 * several same-named notes the nearest wins. Case-insensitive; `.md` optional for notes; an exact
 * vault path wins, then, among the files whose path ends with the target, the one whose folder is
 * fewest steps from the source's folder in the folder tree (up to the common ancestor, then down; the
 * root when there is no source; the source's own folder is 0), then the shortest path (fewest Unicode
 * scalars), then code point order. Markdown links (and `../`) try the path relative to the source
 * first. Aliases from frontmatter resolve as a last resort.
 */
export function resolveLink(
  target: string,
  entries: Entry[],
  fromPath: string | null,
  aliases: [string, string][] = [],
  markdown = false,
): string | null {
  return resolveWith(target, entries, fromPath, aliases, markdown, false);
}

/**
 * Every file `target` could mean, the one `resolveLink` picks first (nearest first, as it orders
 * them). Empty when it resolves to nothing, or only to an alias. More than one only when the target
 * is a name or path suffix several files share, not an exact path: an ambiguous link.
 */
export function linkMatches(target: string, entries: Entry[], fromPath: string | null, markdown = false): string[] {
  return matchesFor(target, entries, fromPath, markdown, false).found;
}

/** Link text to write for `path` from `fromPath`: the bare name when it resolves back to `path` both
 * under the nearest-note rule and under the older one (same folder, else shortest path) that
 * Obsidian and earlier Mosaic use; otherwise the vault path. */
export function linkTextFor(path: string, entries: Entry[], fromPath: string | null = null): string {
  const strip = (s: string) => (/\.md$/i.test(path) ? s.slice(0, -3) : s);
  const short = strip(fileName(path));
  const both =
    resolveWith(short, entries, fromPath, [], false, false) === path &&
    resolveWith(short, entries, fromPath, [], false, true) === path;
  return both ? short : strip(path);
}

/** Whether `text` can sit inside `[[...]]` and parse back as the same target (`#`, `^`, `|` and brackets can't). */
export const wikiSafe = (text: string) => !/[#^|[\]]/.test(text);

/** Percent-encodes what would end or change a Markdown link URL. Mirrors `encode_url_text` in links.rs. */
export function encodeUrlText(s: string): string {
  const special = /[\s%#()[\]<>"?^|`\\]/;
  const encoder = new TextEncoder();
  let out = "";
  for (const c of s) {
    const code = c.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f || special.test(c)) {
      for (const b of encoder.encode(c)) out += `%${b.toString(16).toUpperCase().padStart(2, "0")}`;
    } else out += c;
  }
  return out;
}

/** Relative Markdown link URL from `fromPath`'s folder to `path`. Mirrors `markdown_url_for` in links.rs. */
export function markdownUrlFor(path: string, fromPath: string): string {
  const fromParts = parentOf(fromPath).split("/").filter(Boolean);
  const toParts = path.split("/");
  let common = 0;
  while (common < fromParts.length && common < toParts.length && fromParts[common] === toParts[common]) common++;
  const segs = [...Array<string>(fromParts.length - common).fill(".."), ...toParts.slice(common)];
  return segs.map(encodeUrlText).join("/");
}

/** A Markdown link to `path` from `fromPath`, for names `[[…]]` can't hold. Brackets in the label are escaped. */
export const markdownLinkFor = (label: string, path: string, fromPath: string) =>
  `[${label.replace(/[\\[\]]/g, "\\$&")}](${markdownUrlFor(path, fromPath)})`;
