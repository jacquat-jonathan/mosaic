// PDF highlights: text selected in the PDF viewer goes to a note next to the PDF,
// "<pdf name> highlights.md", as a quote followed by a link to its page:
//
//   > The selected text
//   [[file.pdf#page=2|p. 2]]
//
// The viewer reads that note back and marks each quote on its page.

import { api } from "../ipc/api";
import { linkTextFor, markdownLinkFor, markdownUrlFor, wikiSafe } from "../links";
import { useVault } from "../state/vault";
import { baseName, parentOf } from "../paths";
import { vaultPrefs } from "../state/vaultPreferences";
import { useWorkspace } from "../state/workspace";
import type { Entry } from "../ipc/types";

/** A quote of the highlights note and the page its link names. */
export interface Highlight {
  page: number;
  /** The quote, whitespace collapsed. */
  text: string;
}

const stemOf = (pdf: string) => baseName(pdf).replace(/\.pdf$/i, "");

/** The highlights note of the PDF at `pdf`: "<stem> highlights.md" in the PDF's folder. */
export function highlightsPathFor(pdf: string): string {
  const dir = parentOf(pdf);
  return `${dir ? `${dir}/` : ""}${stemOf(pdf)} highlights.md`;
}

/** The selected text as quote lines: whitespace collapsed in each line, empty lines dropped. */
export function quoteLines(text: string): string[] {
  return text
    .split(/\r\n?|\n/)
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter(Boolean);
}

/**
 * A link from `note` to page `page` of `pdf`: `[[name.pdf#page=N|p. N]]`, or a Markdown link when the
 * vault uses them or the name can't sit in `[[…]]`.
 */
export function pageLinkFor(pdf: string, note: string, page: number, entries: Entry[], markdownStyle: boolean) {
  const label = `p. ${page}`;
  const target = linkTextFor(pdf, entries, note);
  if (!markdownStyle && wikiSafe(target)) return `[[${target}#page=${page}|${label}]]`;
  return `[${label}](${markdownUrlFor(pdf, note)}#page=${page})`;
}

/** The note's first lines: its title and a link to the PDF. */
export function highlightsHeader(pdf: string, note: string, entries: Entry[], markdownStyle: boolean): string {
  const name = baseName(pdf);
  const target = linkTextFor(pdf, entries, note);
  const link = !markdownStyle && wikiSafe(target) ? `[[${target}]]` : markdownLinkFor(name, pdf, note);
  return `# Highlights: ${stemOf(pdf)}\n\nFrom ${link}\n\n`;
}

/**
 * A quote line as Markdown that reads as the same text: what the PDF holds (its text layer can hold
 * invisible text too) never becomes a link, tag, block id, HTML or a note for the AI, nor formatting.
 * Characters that start such syntax are backslash-escaped, as are a leading list marker and the `(`
 * that would make an escaped `]` a link's end for indexers that don't read escapes.
 */
export function escapeQuoteLine(line: string): string {
  return (
    line
      .replace(/[\\`*_[\]<>#|~=$&^]/g, "\\$&")
      // `](` would start a link: escape its `(` too. No lookbehind, which WebKit 15 lacks.
      .replace(/\\\]\(/g, "\\]\\(")
      .replace(/^[-+]/, "\\$&")
      .replace(/^(\d+)([.)])/, "$1\\$2")
  );
}

/** The text of a quote line: Markdown's backslash escapes of ASCII punctuation undone. */
export const unescapeQuoteLine = (line: string) => line.replace(/\\([!-/:-@[-`{-~])/g, "$1");

/** One highlight as written to the note: the quote, the page link, and a blank line. */
export function highlightEntry(lines: string[], link: string): string {
  return `${lines.map((line) => `> ${escapeQuoteLine(line)}`).join("\n")}\n${link}\n\n`;
}

/** The highlights in a note: each quote whose next line links to a `#page=N`. */
export function parseHighlights(content: string): Highlight[] {
  const out: Highlight[] = [];
  let quote: string[] = [];
  for (const line of content.split(/\r\n?|\n/)) {
    const q = /^ {0,3}>\s?(.*)$/.exec(line);
    if (q) {
      quote.push(unescapeQuoteLine(q[1]));
      continue;
    }
    if (quote.length) {
      const link = /\[\[[^\]]*#page=(\d+)[^\]]*\]\]|\]\([^)\s]*#page=(\d+)\)/i.exec(line);
      const page = link ? Number(link[1] ?? link[2]) : 0;
      const text = quote.join(" ").replace(/\s+/g, " ").trim();
      if (page >= 1 && text) out.push({ page, text });
    }
    quote = [];
  }
  return out;
}

/** What to put before more text at the end of `content` so it starts a new paragraph. */
function separatorAfter(content: string): string {
  if (!content || content.endsWith("\n\n")) return "";
  return content.endsWith("\n") ? "\n" : "\n\n";
}

/**
 * Adds a highlight of `text` on `page` of `pdf` to its highlights note, creating the note on first
 * use; returns the note's path. A note open in Mosaic gets it through its editor (so unsaved edits
 * stay and it saves as usual); otherwise it is appended on disk, which never overwrites.
 */
export async function addHighlight(pdf: string, page: number, text: string): Promise<string | null> {
  const lines = quoteLines(text);
  if (!lines.length) return null;
  const note = highlightsPathFor(pdf);
  const vault = useVault.getState();
  const markdownStyle = vaultPrefs().link_style === "markdown";
  const entry = highlightEntry(lines, pageLinkFor(pdf, note, page, vault.entries, markdownStyle));
  const ws = useWorkspace.getState();
  const open = ws.buffers[note];
  if (open && open.content !== null && !open.readOnly && !open.conflict && !open.deleted) {
    const body = open.content || highlightsHeader(pdf, note, vault.entries, markdownStyle);
    ws.replaceContent(note, body + separatorAfter(body) + entry);
    return note;
  }
  const exists = vault.entries.some((e) => !e.is_dir && e.path === note);
  if (exists) {
    const current = (await api.read(note)).content ?? "";
    await api.append(note, separatorAfter(current) + entry);
  } else {
    await api.append(note, highlightsHeader(pdf, note, vault.entries, markdownStyle) + entry);
  }
  await useVault.getState().refresh();
  return note;
}

/**
 * Where the highlights fall in a page's text layer: for each text item (by index), the character
 * ranges to mark. Matches ignore whitespace, so a quote is found across items and line ends however
 * the PDF splits its text; only whole, contiguous matches count.
 */
export function highlightRanges(items: string[], quotes: string[]): Map<number, [number, number][]> {
  const item: number[] = [];
  const offset: number[] = [];
  let compact = "";
  items.forEach((s, i) => {
    for (let k = 0; k < s.length; k++) {
      if (/\s/.test(s[k])) continue;
      compact += s[k];
      item.push(i);
      offset.push(k);
    }
  });
  const marked = new Map<number, Set<number>>();
  for (const quote of quotes) {
    const needle = quote.replace(/\s+/g, "");
    if (!needle) continue;
    for (let at = compact.indexOf(needle); at >= 0; at = compact.indexOf(needle, at + needle.length)) {
      for (let k = at; k < at + needle.length; k++) {
        let set = marked.get(item[k]);
        if (!set) marked.set(item[k], (set = new Set()));
        set.add(offset[k]);
      }
    }
  }
  const out = new Map<number, [number, number][]>();
  for (const [i, set] of marked) {
    const s = items[i];
    const ranges: [number, number][] = [];
    let start = -1;
    let end = -1;
    for (let k = 0; k <= s.length; k++) {
      if (set.has(k)) {
        if (start < 0) start = k;
        end = k + 1;
      } else if (k === s.length || !/\s/.test(s[k])) {
        // Whitespace between marked characters is marked with them.
        if (start >= 0) ranges.push([start, end]);
        start = -1;
      }
    }
    out.set(i, ranges);
  }
  return out;
}

/** Wraps the ranges of each text item's span in `<mark>`, undoing earlier marks first. */
export function markTextLayer(spans: HTMLElement[], items: string[], ranges: Map<number, [number, number][]>) {
  spans.forEach((span, i) => {
    const text = items[i] ?? "";
    const mine = ranges.get(i);
    if (!mine?.length) {
      if (span.dataset.highlighted) {
        span.textContent = text;
        delete span.dataset.highlighted;
      }
      return;
    }
    const parts: Node[] = [];
    let at = 0;
    for (const [from, to] of mine) {
      if (from > at) parts.push(document.createTextNode(text.slice(at, from)));
      const mark = document.createElement("mark");
      mark.className = "pdf-highlight";
      mark.textContent = text.slice(from, to);
      parts.push(mark);
      at = to;
    }
    if (at < text.length) parts.push(document.createTextNode(text.slice(at)));
    span.replaceChildren(...parts);
    span.dataset.highlighted = "true";
  });
}
