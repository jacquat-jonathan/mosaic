// Obsidian-style link parsing and resolution against the vault file list.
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

/** Text shown for a rendered link. */
export function linkLabel(l: WikiLink): string {
  if (l.alias) return l.alias;
  const base = l.target.split("/").pop() ?? l.target;
  const sub = l.heading ? ` › ${l.heading}` : l.block ? ` › ^${l.block}` : "";
  return (base || "") + sub || l.heading || "";
}

const fileName = (path: string) => path.slice(path.lastIndexOf("/") + 1);

/** Joins `rel` (which may contain `..` and `.`) onto `dir`; null if it climbs above the vault root. */
function joinRelative(dir: string, rel: string): string | null {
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

/** An exact vault path, else a file whose path ends with `/name`: in `fromDir` first, then the shortest. */
function lookup(name: string, files: Entry[], fromDir: string): string | null {
  const exact = files.find((e) => fold(e.path) === name);
  if (exact) return exact.path;
  const matches = files
    .filter((e) => fold(e.path).endsWith(`/${name}`))
    .map((e) => e.path)
    .sort((a, b) => scalarLength(a) - scalarLength(b) || codePointOrder(a, b));
  return matches.find((p) => fold(parentOf(p)) === fold(fromDir)) ?? matches[0] ?? null;
}

/**
 * Resolves a link target to a vault path, or null if unresolved. Rules (Obsidian-compatible):
 * case-insensitive; `.md` optional for notes; an exact vault path wins, then a file in the source's
 * folder, then the shortest path (fewest Unicode scalars; ties in code point order). Markdown links (and `../`) try the path
 * relative to the source first. Aliases from frontmatter resolve as a last resort.
 */
export function resolveLink(
  target: string,
  entries: Entry[],
  fromPath: string | null,
  aliases: [string, string][] = [],
  markdown = false,
): string | null {
  const fromDir = fromPath ? parentOf(fromPath) : "";
  let t = target.trim().replace(/\\/g, "/");
  if (!t) return fromPath;
  if (t.startsWith("./")) t = t.slice(2);
  const files = entries.filter((e) => !e.is_dir);
  if (t.startsWith("/")) {
    t = t.replace(/^\/+/, "");
  } else if (markdown || t.startsWith("../")) {
    const rel = joinRelative(fromDir, t);
    if (rel !== null) {
      for (const name of candidates(fold(rel))) {
        const exact = files.find((e) => fold(e.path) === name);
        if (exact) return exact.path;
      }
    }
    if (t.startsWith("../")) return null;
  }
  const lower = fold(t);
  for (const name of candidates(lower)) {
    const found = lookup(name, files, fromDir);
    if (found) return found;
  }
  if (!lower.includes("/")) {
    const alias = aliases.find(([a]) => fold(a) === lower);
    if (alias) return alias[1];
  }
  return null;
}

/** Link text to write for `path` from `fromPath`: the shortest form that resolves back to it. */
export function linkTextFor(path: string, entries: Entry[], fromPath: string | null = null): string {
  const strip = (s: string) => (/\.md$/i.test(path) ? s.slice(0, -3) : s);
  const short = strip(fileName(path));
  return resolveLink(short, entries, fromPath) === path ? short : strip(path);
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
