// Static Markdown → HTML for places that aren't the editor (canvas cards, embeds). Output is always
// sanitised: vault content may come from anywhere (including AI agents) and must never run code here.

import { Marked, type RendererExtension, type Token, type TokenizerAndRendererExtension, type Tokens } from "marked";
import DOMPurify from "dompurify";
import { parseWikiLink, linkLabel } from "./links";
import { renderMath } from "./editor/render";
import { CALLOUT_KINDS, parseCalloutHeader } from "./callouts";
import { openExternal } from "./ipc/api";
import { decodeLinkUrl } from "./markdownSource";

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
    return `<span class="${cls}" data-target="${escapeAttr(l.target)}"${part}>${escapeAttr(linkLabel(l))}</span>`;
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
  },
  extensions: [mathBlock, mathInline, highlight, wikiLink, callout],
  walkTokens(token) {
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

/** Markdown → HTML, not yet sanitised. Use `renderMarkdown`; this is exported for tests. */
export function markdownToHtml(src: string, resolve?: (target: string) => string | null, breaks = false): string {
  return withResolver(resolve, () => marked.parse(src, { async: false, breaks }));
}

/** `breaks`: every line break is kept (diagram shape labels are written line by line). */
export function renderMarkdown(src: string, resolve?: (target: string) => string | null, breaks = false): string {
  return DOMPurify.sanitize(markdownToHtml(src, resolve, breaks), {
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

export interface RenderedLinkOptions {
  /** A `[[wikilink]]` target (`markdown` false) or a relative href (`markdown` true) → vault path. */
  resolve(target: string, markdown: boolean): string | null;
  /** Opens a resolved vault path; ⌘-click asks for a new tab. */
  openNote(path: string, newTab: boolean): unknown;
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
  const open = (written: string, markdown: boolean) => {
    const path = resolve(written, markdown);
    if (path === null) return;
    try {
      const opening = openNote(path, event.metaKey);
      if (opening instanceof Promise) opening.catch(fail);
      onOpen?.(written, markdown, path, event.metaKey);
    } catch (cause) {
      fail(cause);
    }
  };
  if (target !== null) open(target, false);
  else if (href && /^(https?|mailto):/i.test(href)) void openExternal(href).catch(fail);
  else if (href && !/^[a-z][a-z0-9+.-]*:/i.test(href) && !href.startsWith("#")) {
    const path = href.replace(/[?#].*$/, "");
    const decoded = decodeLinkUrl(path);
    if (decoded) open(decoded, true);
  }
  return true;
}
