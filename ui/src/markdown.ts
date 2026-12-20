// Static Markdown → HTML for places that aren't the editor (canvas cards, embeds). Output is always
// sanitised: vault content may come from anywhere (including AI agents) and must never run code here.

import { Marked, type RendererExtension, type Token, type TokenizerAndRendererExtension, type Tokens } from "marked";
import DOMPurify from "dompurify";
import { parseWikiLink, linkLabel, pdfPage } from "./links";
import { renderMath } from "./editor/render";
import { CALLOUT_KINDS, parseCalloutHeader } from "./callouts";
import { openExternal } from "./ipc/api";
import { decodeLinkUrl } from "./markdownSource";
import { isMediaKind, kindOf } from "./ipc/kinds";
import { unescapeAiNote } from "./aiNotes";

/**
 * Where `![](href)` to an audio or video file points: a file of the vault, an http(s) address, or
 * (`null`) neither, which no renderer turns into a link. Read as a browser reads a URL: spaces and
 * control characters don't hide its scheme (`java\tscript:`).
 */
export function mediaLinkTo(href: string): "vault" | "web" | null {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: the characters a URL parser drops.
  const url = href.replace(/[\u0000-\u0020]/g, "");
  if (/^https?:/i.test(url) || url.startsWith("//")) return "web";
  return /^[a-z][a-z0-9+.-]*:/i.test(url) ? null : "vault";
}

/**
 * Inline math `$…$`, as in notes: no space inside the dollars, and `$5` prices don't count. No regex
 * lookbehind: WKWebView before macOS 13.3 rejects it, and this module loads at startup. The closing
 * guard is the last content character's class; the opening one (not after `\` or `$`) is checked in exec,
 * which retries one character later, as a lookbehind would. String methods and matchAll all go through it.
 */
class InlineMathPattern extends RegExp {
  override exec(input: string): RegExpExecArray | null {
    const advances = this.global || this.sticky;
    const scan = new RegExp(this.source, this.sticky ? "y" : "g");
    scan.lastIndex = advances ? this.lastIndex : 0;
    let m = scan.exec(input);
    while (m && /[\\$]/.test(input[m.index - 1] ?? "")) {
      scan.lastIndex = m.index + 1;
      m = this.sticky ? null : scan.exec(input);
    }
    if (advances) this.lastIndex = m ? scan.lastIndex : 0;
    return m;
  }
}
export const MATH_INLINE_RE: RegExp = new InlineMathPattern(String.raw`\$(?![\s$])([^$\n]*?[^$\s\\])\$(?!\d)`, "g");

export const mathInline: TokenizerAndRendererExtension = {
  name: "mathInline",
  level: "inline",
  start: (src) => src.indexOf("$"),
  tokenizer(src) {
    const m = /^\$(?![\s$])([^$\n]*?[^$\s\\])\$(?!\d)/.exec(src);
    return m ? { type: "mathInline", raw: m[0], text: m[1] } : undefined;
  },
  renderer: (t) => renderMath(t.text, false),
};

/** Display math: `$$` on its own line … `$$` on its own line. */
export const mathBlock: TokenizerAndRendererExtension = {
  name: "mathBlock",
  level: "block",
  start: (src) => src.match(/^\$\$/m)?.index,
  tokenizer(src) {
    const m = /^\$\$[ \t]*\n([\s\S]*?)\n\$\$[ \t]*(?:\n|$)/.exec(src);
    return m ? { type: "mathBlock", raw: m[0], text: m[1] } : undefined;
  },
  renderer: (t) => `<div class="md-math">${renderMath(t.text, true)}</div>`,
};

/** Obsidian highlights: `==text==`. */
export const highlight: TokenizerAndRendererExtension = {
  name: "highlight",
  level: "inline",
  start: (src) => src.indexOf("=="),
  tokenizer(src) {
    const m = /^==(?!\s)([^=\n]*?[^=\s])==/.exec(src);
    return m ? { type: "highlight", raw: m[0], text: m[1], tokens: this.lexer.inlineTokens(m[1]) } : undefined;
  },
  renderer(t) {
    return `<mark>${this.parser.parseInline(t.tokens ?? [])}</mark>`;
  },
};

const escapeAttr = (s: string) => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
const escapeText = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** Panels: a blockquote whose first line is `[!type] title` (see callouts.ts); others render as quotes. */
const callout: RendererExtension = {
  name: "blockquote",
  renderer(token) {
    const quote = token as Tokens.Blockquote;
    // A quote inside a quote stays a quote, as in the editor.
    if ((quote as Tokens.Blockquote & { nested?: boolean }).nested) return false;
    const header = parseCalloutHeader(quote.raw.split("\n", 1)[0]);
    if (!header) return false;
    // The header shares its paragraph with any body lines right below it: cut its line off and
    // render the rest of the quote's text as the body.
    const newline = quote.text.indexOf("\n");
    const body = newline < 0 ? "" : quote.text.slice(newline + 1);
    const style = CALLOUT_KINDS[header.kind];
    const breaks = this.parser.options.breaks;
    const title = header.title
      ? marked.parseInline(header.title, { async: false, breaks })
      : escapeText(header.defaultTitle);
    // The instance defaults carry the extensions (wikilinks, math, highlights); `lexer` would drop them.
    const tokens = body.trim() ? marked.lexer(body, { ...marked.defaults, breaks }) : [];
    // Quotes inside a panel stay quotes (this lexing skips walkTokens).
    for (const t of tokens) if (t.type === "blockquote") (t as Tokens.Blockquote & { nested?: boolean }).nested = true;
    const inner = tokens.length ? this.parser.parse(tokens) : "";
    return (
      `<div class="callout callout-${header.kind}" data-callout="${escapeAttr(header.type)}">` +
      `<div class="callout-title"><span class="callout-icon" aria-hidden="true">${escapeText(style.icon)}</span>` +
      `<span>${title}</span></div>${inner ? `<div class="callout-body">${inner}</div>` : ""}</div>\n`
    );
  },
};

/** How the render in progress shows notes for the AI (`<!-- ai: … -->` lines). */
let aiNotesShown = true;

/**
 * A note for the AI: a `<!-- ai: … -->` line (see aiNotes.ts). The app shows it as an aside, so it stays
 * visible wherever the note is read; exports leave it out (`RenderOptions.aiNotes`).
 */
export const aiNote: TokenizerAndRendererExtension = {
  name: "aiNote",
  level: "block",
  // Where a paragraph's text gives way to a note: only at a line start. marked passes the text from its
  // second character, so a match at 0 would split `\<!-- ai: …` or `x<!-- ai: …` after one character.
  start: (src) => {
    const at = src.search(/\n[ \t]*<!--[ \t]*ai:/);
    return at < 0 ? undefined : at + 1;
  },
  tokenizer(src) {
    // Not in a quote, where it is quoted text (see AI_NOTE_LINE_RE); the comment ends at its first `-->`.
    if (this.lexer.state.inBlockquote) return undefined;
    const m = /^[ \t]{0,3}<!--[ \t]*ai:[ \t]*((?:(?!-->).)*?)[ \t]*-->[ \t]*(?:\n|$)/.exec(src);
    return m ? { type: "aiNote", raw: m[0], text: unescapeAiNote(m[1]) } : undefined;
  },
  renderer: (t) =>
    aiNotesShown
      ? `<aside class="md-ai-note"><span class="md-ai-note-label">Note for the AI</span> ${escapeText(t.text)}</aside>\n`
      : "",
};

/** The footnotes of the render in progress: ids are prefixed per render so pages can show several. */
interface FootnoteState {
  prefix: string;
  /** Definitions by lower-cased label. */
  defs: Map<string, Token[]>;
  /** Labels in order of first reference: a footnote's number is its place here, from 1. */
  order: string[];
  /** References drawn so far per label, for their ids and back-links. */
  refs: Map<string, number>;
}
let footnotes: FootnoteState | undefined;
let footnoteRenders = 0;

const footnoteLabel = (id: string) => id.toLowerCase();

/** `[^id]`: a superscript number linking to its footnote; text as written when nothing defines it. */
export const footnoteRef: TokenizerAndRendererExtension = {
  name: "footnoteRef",
  level: "inline",
  start: (src) => {
    const at = src.indexOf("[^");
    return at < 0 ? undefined : at;
  },
  tokenizer(src) {
    // Not the text of a link (`[^x](url)`, `[^x][ref]`): marked's link tokenizer takes those. Another
    // reference right after (`[^1][^2]`) is no link.
    const m = /^\[\^([^\]\s^]+)\](?!\(|\[(?!\^))/.exec(src);
    return m ? { type: "footnoteRef", raw: m[0], id: m[1] } : undefined;
  },
  renderer(t) {
    const fn = footnotes;
    const label = footnoteLabel(t.id);
    if (!fn?.defs.has(label)) return escapeText(t.raw);
    let n = fn.order.indexOf(label) + 1;
    if (!n) n = fn.order.push(label);
    const k = (fn.refs.get(label) ?? 0) + 1;
    fn.refs.set(label, k);
    const id = `${fn.prefix}ref-${n}${k > 1 ? `-${k}` : ""}`;
    return `<sup class="footnote-ref"><a href="#${fn.prefix}${n}" id="${id}" data-footnote-ref="">${n}</a></sup>`;
  },
};

/**
 * `[^id]: text`, with continuation lines indented four spaces: taken out of the flow and listed in the
 * footnotes section at the end of the render.
 */
export const footnoteDef: TokenizerAndRendererExtension = {
  name: "footnoteDef",
  level: "block",
  start: (src) => src.match(/^\[\^[^\]\s^]+\]:/m)?.index,
  tokenizer(src) {
    const m = /^\[\^([^\]\s^]+)\]:[ \t]*([^\n]*(?:\n(?: {4}|\t)[^\n]*)*)(?:\n|$)/.exec(src);
    if (!m) return undefined;
    const text = m[2]
      .split("\n")
      .map((l) => l.replace(/^(?: {4}|\t)/, ""))
      .join("\n")
      .trim();
    return { type: "footnoteDef", raw: m[0], id: m[1], text, tokens: this.lexer.inlineTokens(text) };
  },
  renderer: () => "",
};

/** The numbered footnotes with back-links to each reference, or "" when nothing was referenced. */
function footnoteSection(fn: FootnoteState, breaks: boolean): string {
  const items: string[] = [];
  // A footnote may reference another one, which then joins the list.
  for (let i = 0; i < fn.order.length; i++) {
    const label = fn.order[i];
    const n = i + 1;
    const body = marked.Parser.parseInline(fn.defs.get(label) ?? [], { ...marked.defaults, breaks });
    const count = fn.refs.get(label) ?? 1;
    const backs = Array.from({ length: count }, (_, k) => {
      const ref = `${fn.prefix}ref-${n}${k ? `-${k + 1}` : ""}`;
      return `<a href="#${ref}" class="footnote-backref" aria-label="Back to reference ${n}${count > 1 ? `-${k + 1}` : ""}">↩${k ? `<sup>${k + 1}</sup>` : ""}</a>`;
    }).join(" ");
    items.push(`<li id="${fn.prefix}${n}"><p>${body} ${backs}</p></li>`);
  }
  return items.length ? `<section class="footnotes" data-footnotes=""><hr><ol>${items.join("")}</ol></section>\n` : "";
}

/** The link check for the render in progress; parsing is synchronous, so one slot is enough. */
let resolveLinks: ((target: string) => string | null) | undefined;

/**
 * Wikilinks become spans the host can make clickable; embeds become a labelled chip. A tokenizer, not
 * a text replacement, so `[[…]]` inside code spans and fences stays literal.
 */
const wikiLink: TokenizerAndRendererExtension = {
  name: "wikiLink",
  level: "inline",
  start: (src) => {
    const at = src.search(/!?\[\[/);
    return at < 0 ? undefined : at;
  },
  tokenizer(src) {
    const m = /^(!?)\[\[([^[\]\n]+?)\]\]/.exec(src);
    return m ? { type: "wikiLink", raw: m[0], embed: !!m[1], inner: m[2] } : undefined;
  },
  renderer(t) {
    const l = parseWikiLink(t.inner);
    const resolved = resolveLinks ? resolveLinks(l.target) !== null : true;
    const cls = `md-wikilink${resolved ? "" : " unresolved"}${t.embed ? " embed" : ""}`;
    // An embed's section and size (`![[Note#Part]]`, `![[pic.png|300]]`), for exports.
    const part = t.embed
      ? [
          ["heading", l.heading],
          ["block", l.block],
          ["alias", l.alias],
        ]
          .filter(([, v]) => v)
          .map(([k, v]) => ` data-${k}="${escapeAttr(v!)}"`)
          .join("")
      : "";
    // A link to a PDF page (`[[file.pdf#page=2]]`) opens there.
    const page = !t.embed && /\.pdf$/i.test(l.target) ? pdfPage(l.heading) : null;
    const pageAttr = page ? ` data-page="${page}"` : "";
    return `<span class="${cls}" data-target="${escapeAttr(l.target)}"${part}${pageAttr}>${escapeAttr(linkLabel(l))}</span>`;
  },
};

/**
 * Marks the checkboxes Markdown draws for task items (`- [ ]`), so canvas cards number only those
 * (`clickableTasks`), never an `<input type="checkbox">` written as HTML in the text. Raw HTML can't
 * carry the mark: it is renamed there.
 */
export const TASK_BOX_ATTR = "data-md-task";
const TASK_BOX_IN_HTML = new RegExp(TASK_BOX_ATTR, "gi");

const marked = new Marked({
  gfm: true,
  breaks: false,
  renderer: {
    checkbox: ({ checked }) =>
      `<input ${checked ? 'checked="" ' : ""}disabled="" type="checkbox" ${TASK_BOX_ATTR}=""> `,
    html: ({ text }) => text.replace(TASK_BOX_IN_HTML, "data-html-task"),
    // Rendered HTML has no player: `![](clip.mp4)` is a link that opens the file (and loads nothing).
    // Only a file of the vault or a web address is linked: anything else is its name, as text.
    image: ({ href, text }) => {
      const file = href.replace(/[?#].*$/, "");
      if (!isMediaKind(kindOf(file))) return false;
      const label = text.replace(/\|\s*\d+(?:x\d+)?\s*$/, "").trim() || decodeLinkUrl(file).split("/").pop() || file;
      if (mediaLinkTo(href) === null) return escapeAttr(label);
      return `<a class="md-media-link" href="${escapeAttr(href)}">${escapeAttr(label)}</a>`;
    },
  },
  extensions: [aiNote, footnoteDef, mathBlock, mathInline, highlight, footnoteRef, wikiLink, callout],
  walkTokens(token) {
    if (token.type === "footnoteDef" && footnotes) {
      const def = token as Tokens.Generic;
      const label = footnoteLabel(def.id);
      if (!footnotes.defs.has(label)) footnotes.defs.set(label, def.tokens ?? []);
      return;
    }
    if (token.type !== "blockquote") return;
    for (const child of (token as Tokens.Blockquote).tokens)
      if (child.type === "blockquote") (child as Tokens.Blockquote & { nested?: boolean }).nested = true;
  },
});

/** Runs `parse` with `resolve` as the link check for wikilinks. */
function withResolver<T>(resolve: ((target: string) => string | null) | undefined, parse: () => T): T {
  const outer = resolveLinks;
  resolveLinks = resolve;
  try {
    return parse();
  } finally {
    resolveLinks = outer;
  }
}

export interface RenderOptions {
  /** Notes for the AI: shown as an aside (the default, in the app) or left out (exports). */
  aiNotes?: "aside" | "strip";
}

/** Markdown → HTML, not yet sanitised. Use `renderMarkdown`; this is exported for tests. */
export function markdownToHtml(
  src: string,
  resolve?: (target: string) => string | null,
  breaks = false,
  options: RenderOptions = {},
): string {
  const outer = { footnotes, aiNotesShown };
  const fn: FootnoteState = { prefix: `fn${++footnoteRenders}-`, defs: new Map(), order: [], refs: new Map() };
  footnotes = fn;
  aiNotesShown = options.aiNotes !== "strip";
  try {
    return withResolver(resolve, () => marked.parse(src, { async: false, breaks }) + footnoteSection(fn, breaks));
  } finally {
    ({ footnotes, aiNotesShown } = outer);
  }
}

/** `breaks`: every line break is kept (diagram shape labels are written line by line). */
export function renderMarkdown(
  src: string,
  resolve?: (target: string) => string | null,
  breaks = false,
  options: RenderOptions = {},
): string {
  return DOMPurify.sanitize(markdownToHtml(src, resolve, breaks, options), {
    ADD_ATTR: ["data-target", "data-callout"],
    FORBID_TAGS: ["style", "iframe", "form"],
  });
}

/** The block tokens `renderMarkdown` draws `src` from (same extensions and options). */
export const markdownTokens = (src: string): Token[] => marked.lexer(src, { ...marked.defaults });

/** Inline Markdown for table cells and labels, without a wrapping paragraph. */
export const inlineMarkdownToHtml = (src: string, resolve?: (target: string) => string | null) =>
  withResolver(resolve, () => marked.parseInline(src, { async: false }));
export function renderInlineMarkdown(src: string, resolve?: (target: string) => string | null): string {
  return DOMPurify.sanitize(inlineMarkdownToHtml(src, resolve), {
    ADD_ATTR: ["data-target"],
    FORBID_TAGS: ["style", "iframe", "form"],
  });
}

/** A cell's inline tokens, lexed with the same extensions as `renderInlineMarkdown`. */
export const inlineTokens = (src: string): Token[] => marked.Lexer.lexInline(src, marked.defaults);
/** Sanitised HTML for some of a cell's inline tokens. */
export const renderInlineTokens = (tokens: Token[]): string =>
  DOMPurify.sanitize(marked.Parser.parseInline(tokens, marked.defaults), {
    ADD_ATTR: ["data-target"],
    FORBID_TAGS: ["style", "iframe", "form"],
  });

const XLINK = "http://www.w3.org/1999/xlink";

/**
 * A `#id` link (footnotes and their back-links) scrolls to that id within the rendered HTML it sits in:
 * the nearest container around the link that holds it.
 */
function scrollToAnchor(link: Element, id: string) {
  const selector = `[id="${id.replace(/["\\]/g, "\\$&")}"]`;
  for (let box = link.parentElement; box; box = box.parentElement) {
    const target = box.querySelector(selector);
    if (target) {
      target.scrollIntoView({ block: "nearest" });
      return;
    }
  }
}

export interface RenderedLinkOptions {
  /** A `[[wikilink]]` target (`markdown` false) or a relative href (`markdown` true) → vault path. */
  resolve(target: string, markdown: boolean): string | null;
  /**
   * Opens a resolved vault path; ⌘-click asks for a new tab. `subpath` is what followed `#` in the link
   * (`page=2` for `doc.pdf#page=2` or `[[doc.pdf#page=2]]`), or null.
   */
  openNote(path: string, newTab: boolean, subpath: string | null): unknown;
  onError?(cause: unknown): void;
  /** Called once `openNote` has been asked to open `path` for a link written as `target`, e.g. to
   * offer the other notes an ambiguous link could mean (`offerIfAmbiguous`). */
  onOpen?(target: string, markdown: boolean, path: string, newTab: boolean): void;
}

/**
 * The one click handler for rendered HTML and SVG (Markdown, transcripts, diagrams): a link must never
 * navigate the app window. http(s) and mailto links open in the browser, wikilinks and relative links
 * open the note, anything else does nothing. Returns whether the click was on a link.
 */
export function handleRenderedLinkClick(
  event: Pick<MouseEvent, "target" | "metaKey" | "preventDefault">,
  { resolve, openNote, onError, onOpen }: RenderedLinkOptions,
): boolean {
  if (!(event.target instanceof Element)) return false;
  const link = event.target.closest("[data-target], a, area");
  if (!link) return false;
  const target = link.getAttribute("data-target");
  // The attribute as written: `.href` is already absolute against the app's own origin.
  const href = link.getAttribute("href") ?? link.getAttributeNS(XLINK, "href") ?? link.getAttribute("xlink:href");
  if (target === null && (href === null || link.hasAttribute("download"))) return false;
  event.preventDefault();
  const fail = (cause: unknown) => onError?.(cause);
  const open = (written: string, markdown: boolean, subpath: string | null) => {
    const path = resolve(written, markdown);
    if (path === null) return;
    try {
      const opening = openNote(path, event.metaKey, subpath);
      if (opening instanceof Promise) opening.catch(fail);
      onOpen?.(written, markdown, path, event.metaKey);
    } catch (cause) {
      fail(cause);
    }
  };
  if (target !== null) {
    const page = link.getAttribute("data-page");
    open(target, false, page ? `page=${page}` : null);
  } else if (href?.startsWith("#") && href.length > 1) scrollToAnchor(link, href.slice(1));
  else if (href && /^(https?|mailto):/i.test(href)) void openExternal(href).catch(fail);
  else if (href && !/^[a-z][a-z0-9+.-]*:/i.test(href) && !href.startsWith("#")) {
    const path = href.replace(/[?#].*$/, "");
    const decoded = decodeLinkUrl(path);
    const hash = href.indexOf("#");
    if (decoded) open(decoded, true, hash >= 0 ? decodeLinkUrl(href.slice(hash + 1)) || null : null);
  }
  return true;
}
