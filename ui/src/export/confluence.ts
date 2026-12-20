// A note in the two shapes Confluence takes in:
//
// - Storage format: the XHTML Confluence keeps pages in (its REST API and storage-format editors).
//   Panels, code, task lists, links between notes and attachments become Confluence macros and links.
// - Paste HTML: plain rich HTML for the clipboard. Confluence's editor drops macros it gets as HTML,
//   so panels become quotes under a bold title and tasks get a box in front, and nothing is lost.
//
// Pure: Markdown in, text out. Linked files are found through `resolve`, so this needs no vault.
//
// Choices worth knowing:
// - Properties (frontmatter) become a Page Properties (`details`) macro: Confluence's own place for
//   a page's facts, which its Page Properties Report can gather across pages. When pasted, a table.
// - Diagrams (Mermaid, Graphviz, Vega-Lite), math and query blocks keep their source in a code
//   macro titled with what it is: Confluence has no standard macro to draw them.
// - Local images and files refer to page attachments by file name; `attachments` lists them, since
//   they must be uploaded to the page. A note embed becomes the Include Page macro.

import { Marked, type Token, type TokenizerAndRendererExtension, type Tokens } from "marked";
import { parse as parseYaml } from "yaml";
import { type CalloutHeader, type CalloutKind, parseCalloutHeader } from "../callouts";
import { isMediaKind, kindOf } from "../ipc/kinds";
import { linkLabel, parseWikiLink } from "../links";
import { aiNote, footnoteDef, footnoteRef, highlight, mathBlock, mathInline, mediaLinkTo } from "../markdown";
import { decodeLinkUrl, splitFrontmatter as splitNoteFrontmatter } from "../markdownSource";

export type ConfluenceFlavor = "storage" | "paste";

export interface ConfluenceOptions {
  /**
   * The vault path a link target refers to, or null. `markdown` is set for `[text](url)` links and
   * images, whose targets are relative to the note.
   */
  resolve?: (target: string, markdown: boolean) => string | null;
}

export interface ConfluenceResult {
  /** Storage-format XHTML, or HTML for pasting. */
  html: string;
  /** File names of the local images and files the page refers to, in order: upload them to the page. */
  attachments: string[];
}

interface WikiToken {
  type: "wikiLink";
  raw: string;
  embed: boolean;
  inner: string;
}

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
  renderer: () => "",
};

const lexer = new Marked({
  gfm: true,
  breaks: false,
  extensions: [aiNote, footnoteDef, mathBlock, mathInline, highlight, footnoteRef, wikiLink],
});

const ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  copy: "©",
  reg: "®",
  trade: "™",
  hellip: "…",
  mdash: "—",
  ndash: "–",
};

/** Markdown text keeps HTML entities as written (`&amp;`); this decodes them so they're escaped once. */
function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, name: string) => {
    if (name[0] === "#") {
      const code = name[1] === "x" || name[1] === "X" ? Number.parseInt(name.slice(2), 16) : Number(name.slice(1));
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    return ENTITIES[name.toLowerCase()] ?? whole;
  });
}

const escapeText = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const escapeAttr = (s: string) => escapeText(s).replace(/"/g, "&quot;");
/** A CDATA section holding `s`; `]]>` inside is split across two sections. */
export const cdata = (s: string) => `<![CDATA[${s.replace(/\]\]>/g, "]]]]><![CDATA[>")}]]>`;

const baseName = (path: string) => path.slice(path.lastIndexOf("/") + 1);
const noteTitle = (path: string) => baseName(path).replace(/\.(md|markdown)$/i, "");
/** Notes are written with `.md` or without an extension; anything else with one is a file. */
const isNotePath = (path: string) => {
  const kind = kindOf(path);
  return kind === "markdown" || (kind === "other" && !baseName(path).includes("."));
};
const isExternal = (href: string) => /^[a-z][a-z0-9+.-]*:/i.test(href) || href.startsWith("//");
const safeDecode = decodeLinkUrl;

/** Languages Confluence's code macro names differently from Markdown's usual fence names. */
const LANGUAGES: Record<string, string> = {
  js: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  ts: "typescript",
  py: "python",
  rb: "ruby",
  rs: "rust",
  kt: "kotlin",
  sh: "bash",
  shell: "bash",
  zsh: "bash",
  console: "bash",
  yml: "yaml",
  cs: "c#",
  csharp: "c#",
  "c++": "cpp",
  golang: "go",
  ps1: "powershell",
  objc: "objective-c",
  md: "text",
  markdown: "text",
  txt: "text",
  plaintext: "text",
  html: "xml",
  svg: "xml",
};

/** The code macro's `language` for a fence's info string, or "" for none. */
export function confluenceLanguage(info: string | undefined): string {
  const lang = (info ?? "").trim().split(/\s+/)[0].toLowerCase();
  return LANGUAGES[lang] ?? lang;
}

/** Fenced blocks Mosaic draws or computes: their source is kept, under this title. */
const SOURCE_BLOCKS: Record<string, string> = {
  mermaid: "Mermaid diagram (source)",
  dot: "Graphviz diagram (source)",
  graphviz: "Graphviz diagram (source)",
  "vega-lite": "Vega-Lite chart (source)",
  vegalite: "Vega-Lite chart (source)",
  chart: "Vega-Lite chart (source)",
  math: "Math (LaTeX)",
  latex: "Math (LaTeX)",
  tex: "Math (LaTeX)",
  query: "Mosaic query (source)",
};

/**
 * Mosaic's panel kinds as Confluence panels. Confluence's own Note panel is the yellow caution one and
 * its Warning panel is red, so they take Mosaic's warning and error. The kinds Confluence has no
 * macro for become a Panel in their colour, titled so the kind still reads.
 */
const PANELS: Record<CalloutKind, { macro: string; color?: string }> = {
  info: { macro: "info" },
  success: { macro: "tip" },
  warning: { macro: "note" },
  error: { macro: "warning" },
  note: { macro: "panel", color: "#EAE6FF" },
  decision: { macro: "panel", color: "#E3FCEF" },
  custom: { macro: "panel", color: "#F4F5F7" },
};

const param = (name: string, value: string) => `<ac:parameter ac:name="${name}">${escapeText(value)}</ac:parameter>`;

const codeMacro = (body: string, language: string, title = "") =>
  `<ac:structured-macro ac:name="code">${title ? param("title", title) : ""}${language ? param("language", language) : ""}<ac:plain-text-body>${cdata(body)}</ac:plain-text-body></ac:structured-macro>`;

/** Text of inline tokens without markup: link labels and macro titles. */
function plainText(tokens: Token[] | undefined): string {
  return (tokens ?? [])
    .map((t) => {
      if (t.type === "wikiLink") return linkLabel(parseWikiLink((t as unknown as WikiToken).inner));
      if (t.type === "image") return (t as Tokens.Image).text;
      if (t.type === "br") return " ";
      if (t.type === "html") return "";
      if ("tokens" in t && t.tokens) return plainText(t.tokens);
      return decodeEntities((t as { text?: string }).text ?? "");
    })
    .join("");
}

/** The text of an HTML snippet, tags and comments removed. */
const stripTags = (html: string) => decodeEntities(html.replace(/<!--[\s\S]*?-->/g, "").replace(/<[^>]*>/g, ""));

class Writer {
  private readonly files: string[] = [];
  private taskId = 0;
  /** Footnote definitions by lower-cased label, and the labels in order of first reference. */
  private readonly notes = new Map<string, Token[]>();
  private readonly noteOrder: string[] = [];

  constructor(
    private readonly flavor: ConfluenceFlavor,
    private readonly options: ConfluenceOptions,
  ) {}

  /** Reads the footnote definitions first: a reference may come before its definition. */
  collectFootnotes(tokens: Token[]) {
    lexer.walkTokens(tokens, (t) => {
      if (t.type !== "footnoteDef") return;
      const def = t as Tokens.Generic;
      const label = String(def.id).toLowerCase();
      if (!this.notes.has(label)) this.notes.set(label, def.tokens ?? []);
    });
  }

  /** The referenced footnotes as a numbered list after a rule, or "" when there are none. */
  footnotes(): string {
    const items: string[] = [];
    // A footnote that references another adds it to the list.
    for (let i = 0; i < this.noteOrder.length; i++)
      items.push(`<li>${this.inline(this.notes.get(this.noteOrder[i]))}</li>`);
    return items.length ? `${this.storage ? "<hr/>" : "<hr>"}<ol>${items.join("")}</ol>` : "";
  }

  get attachments() {
    return [...this.files];
  }

  private attach(name: string) {
    if (!this.files.includes(name)) this.files.push(name);
  }

  private get storage() {
    return this.flavor === "storage";
  }

  /** `separator` goes between top-level blocks: a new line keeps a saved file readable. */
  blocks(tokens: Token[], separator = ""): string {
    return tokens
      .map((t) => this.block(t))
      .filter(Boolean)
      .join(separator);
  }

  private block(t: Token): string {
    switch (t.type) {
      case "space":
        return "";
      case "heading": {
        const h = t as Tokens.Heading;
        return `<h${h.depth}>${this.inline(h.tokens)}</h${h.depth}>`;
      }
      case "paragraph":
        return this.paragraph(t as Tokens.Paragraph);
      case "text": {
        const text = t as Tokens.Text;
        return text.tokens ? this.inline(text.tokens) : escapeText(decodeEntities(text.text));
      }
      case "code":
        return this.code(t as Tokens.Code);
      case "mathBlock":
        return this.code({
          type: "code",
          raw: t.raw,
          lang: "math",
          text: (t as Tokens.Generic as unknown as { text: string }).text,
        });
      case "blockquote":
        return this.quote(t as Tokens.Blockquote);
      case "list":
        return this.list(t as Tokens.List);
      case "table":
        return this.table(t as Tokens.Table);
      case "hr":
        return this.storage ? "<hr/>" : "<hr>";
      // Listed at the end (`footnotes`); notes for the AI aren't for the page's readers.
      case "footnoteDef":
      case "aiNote":
        return "";
      case "html": {
        const text = stripTags((t as Tokens.HTML).text).trim();
        return text ? `<p>${escapeText(text)}</p>` : "";
      }
      default:
        // Link definitions (`[id]: url`) and the like say nothing on the page.
        return "";
    }
  }

  private paragraph(p: Tokens.Paragraph): string {
    const only = p.tokens.filter((t) => !(t.type === "text" && !(t as Tokens.Text).text.trim()));
    // A note embedded on its own line is a block macro, not a paragraph.
    if (only.length === 1 && only[0].type === "wikiLink") {
      const wiki = only[0] as unknown as WikiToken;
      if (wiki.embed && this.isNote(wiki)) return this.noteEmbed(wiki, true);
    }
    return `<p>${this.inline(p.tokens)}</p>`;
  }

  private code(c: Tokens.Code): string {
    const lang = (c.lang ?? "").trim().split(/\s+/)[0].toLowerCase();
    const title = SOURCE_BLOCKS[lang];
    if (this.storage) return codeMacro(c.text, title ? "" : confluenceLanguage(lang), title);
    const language = !title && lang ? ` class="language-${escapeAttr(lang)}"` : "";
    return `${title ? `<p><em>${escapeText(title)}</em></p>` : ""}<pre><code${language}>${escapeText(c.text)}</code></pre>`;
  }

  private quote(q: Tokens.Blockquote): string {
    const header = parseCalloutHeader(q.raw.split("\n", 1)[0]);
    if (!header) return `<blockquote>${this.blocks(q.tokens)}</blockquote>`;
    const newline = q.text.indexOf("\n");
    const body = newline < 0 ? "" : q.text.slice(newline + 1);
    const inner = body.trim() ? this.blocks(lexer.lexer(body)) : "";
    return this.storage ? this.panel(header, inner) : this.pastedPanel(header, inner);
  }

  private titleTokens(header: CalloutHeader) {
    return header.title ? lexer.Lexer.lexInline(header.title, lexer.defaults) : null;
  }

  private panel(header: CalloutHeader, inner: string): string {
    const { macro, color } = PANELS[header.kind];
    const written = this.titleTokens(header);
    const title = written ? plainText(written) : header.defaultTitle;
    // Info, Tip, Note and Warning say what they are with their icon; a Panel needs its title.
    const showTitle = !header.fold && (written || macro === "panel");
    const panel =
      `<ac:structured-macro ac:name="${macro}">${showTitle ? param("title", title) : ""}` +
      `${color ? param("bgColor", color) : ""}<ac:rich-text-body>${inner}</ac:rich-text-body></ac:structured-macro>`;
    if (!header.fold) return panel;
    // A foldable panel folds in an Expand, titled as the panel was.
    return `<ac:structured-macro ac:name="expand">${param("title", title)}<ac:rich-text-body>${panel}</ac:rich-text-body></ac:structured-macro>`;
  }

  private pastedPanel(header: CalloutHeader, inner: string): string {
    const written = this.titleTokens(header);
    const title = written ? this.inline(written) : escapeText(header.defaultTitle);
    return `<blockquote><p><strong>${title}</strong></p>${inner}</blockquote>`;
  }

  private list(list: Tokens.List): string {
    if (!this.storage || !list.items.some((i) => i.task)) return this.plainList(list, list.items, Number(list.start));
    // Confluence's task lists hold only tasks: a mixed list splits into runs of tasks and of items.
    let out = "";
    let at = 0;
    while (at < list.items.length) {
      const task = list.items[at].task;
      let end = at;
      while (end < list.items.length && list.items[end].task === task) end++;
      const run = list.items.slice(at, end);
      out += task ? this.taskList(run) : this.plainList(list, run, Number(list.start) + at);
      at = end;
    }
    return out;
  }

  private plainList(list: Tokens.List, items: Tokens.ListItem[], start: number): string {
    const tag = list.ordered ? "ol" : "ul";
    const from = list.ordered && Number.isFinite(start) && start !== 1 ? ` start="${start}"` : "";
    const lis = items.map((item) => {
      const box = !item.task ? "" : item.checked ? "☑ " : "☐ ";
      return `<li>${box}${this.itemBody(item.tokens)}</li>`;
    });
    return `<${tag}${from}>${lis.join("")}</${tag}>`;
  }

  /** An item's content; a tight item's text stays inline, as Confluence writes list items. */
  private itemBody(tokens: Token[]): string {
    return tokens
      .filter((t) => t.type !== "checkbox")
      .map((t) =>
        t.type === "paragraph" ? this.paragraph({ ...(t as Tokens.Paragraph), tokens: unboxed(t) }) : this.block(t),
      )
      .join("");
  }

  private taskList(items: Tokens.ListItem[]): string {
    const tasks = items.map((item) => {
      const own = item.tokens.filter((t) => t.type !== "list" && t.type !== "checkbox");
      const lists = item.tokens.filter((t): t is Tokens.List => t.type === "list");
      // Sub-tasks follow their task in the same task list, as Confluence nests them.
      const subtasks = lists.filter((l) => l.items.every((i) => i.task));
      const others = lists.filter((l) => !subtasks.includes(l));
      const body = own
        .map((t) => (t.type === "paragraph" ? this.inline(unboxed(t)) : this.block(t)))
        .join(" ")
        .trim();
      const status = item.checked ? "complete" : "incomplete";
      const task = `<ac:task><ac:task-id>${++this.taskId}</ac:task-id><ac:task-status>${status}</ac:task-status><ac:task-body>${body}${this.blocks(others)}</ac:task-body></ac:task>`;
      return task + subtasks.map((l) => this.taskList(l.items)).join("");
    });
    return `<ac:task-list>${tasks.join("")}</ac:task-list>`;
  }

  private table(table: Tokens.Table): string {
    const cell = (c: Tokens.TableCell, tag: "th" | "td") => {
      const align = c.align ? `text-align: ${c.align};` : "";
      const content = this.inline(c.tokens);
      if (this.storage) return `<${tag}><p${align ? ` style="${align}"` : ""}>${content}</p></${tag}>`;
      return `<${tag}${align ? ` style="${align}"` : ""}>${content}</${tag}>`;
    };
    const head = `<tr>${table.header.map((c) => cell(c, "th")).join("")}</tr>`;
    const rows = table.rows.map((r) => `<tr>${r.map((c) => cell(c, "td")).join("")}</tr>`).join("");
    return `<table><tbody>${head}${rows}</tbody></table>`;
  }

  inline(tokens: Token[] | undefined): string {
    return (tokens ?? []).map((t) => this.inlineToken(t)).join("");
  }

  private inlineToken(t: Token): string {
    switch (t.type) {
      case "text":
        return "tokens" in t && t.tokens ? this.inline(t.tokens) : escapeText(decodeEntities((t as Tokens.Text).text));
      case "escape":
        return escapeText((t as Tokens.Escape).text);
      case "strong":
        return `<strong>${this.inline((t as Tokens.Strong).tokens)}</strong>`;
      case "em":
        return `<em>${this.inline((t as Tokens.Em).tokens)}</em>`;
      case "del": {
        const inner = this.inline((t as Tokens.Del).tokens);
        return this.storage ? `<span style="text-decoration: line-through;">${inner}</span>` : `<s>${inner}</s>`;
      }
      case "highlight": {
        const inner = this.inline((t as { tokens?: Token[] }).tokens);
        return this.storage
          ? `<span style="background-color: rgb(255,240,179);">${inner}</span>`
          : `<mark>${inner}</mark>`;
      }
      case "codespan":
        return `<code>${escapeText((t as Tokens.Codespan).text)}</code>`;
      case "mathInline":
        return `<code>${escapeText((t as Tokens.Generic as unknown as { text: string }).text)}</code>`;
      case "br":
        return this.storage ? "<br/>" : "<br>";
      case "link":
        return this.link(t as Tokens.Link);
      case "image":
        return this.image(t as Tokens.Image);
      case "wikiLink":
        return this.wiki(t as unknown as WikiToken);
      case "footnoteRef": {
        const label = String((t as Tokens.Generic).id).toLowerCase();
        if (!this.notes.has(label)) return escapeText(t.raw);
        let n = this.noteOrder.indexOf(label) + 1;
        if (!n) n = this.noteOrder.push(label);
        return `<sup>${n}</sup>`;
      }
      case "html":
        // Raw HTML could leave the page's XHTML unbalanced: only line breaks are kept; text between
        // tags is its own token.
        return /^<br\s*\/?>$/i.test((t as Tokens.Tag).text) ? (this.storage ? "<br/>" : "<br>") : "";
      default:
        return escapeText(decodeEntities("text" in t && typeof t.text === "string" ? t.text : t.raw));
    }
  }

  private resolve(target: string, markdown: boolean) {
    return this.options.resolve?.(target, markdown) ?? null;
  }

  private link(link: Tokens.Link): string {
    const href = link.href;
    const label = this.inline(link.tokens);
    if (isExternal(href) || href.startsWith("#") || !href) {
      const title = link.title ? ` title="${escapeAttr(link.title)}"` : "";
      return `<a href="${escapeAttr(href)}"${title}>${label}</a>`;
    }
    // A link to a file in the vault.
    const target = safeDecode(href.split("#")[0]);
    const anchor = href.includes("#") ? safeDecode(href.slice(href.indexOf("#") + 1)) : "";
    const path = this.resolve(target, true) ?? target;
    const note = isNotePath(path);
    if (!note) this.attach(baseName(path));
    // Pasted, a link into the vault would lead nowhere: its text stays.
    if (!this.storage) return label;
    const text = plainText(link.tokens);
    if (note) return this.pageLink(noteTitle(path), anchor, text);
    return this.attachmentLink(baseName(path), text);
  }

  private image(img: Tokens.Image): string {
    // `![alt|300](pic.png)` sets the width, as in the editor.
    const sized = /^(.*?)\|\s*(\d+)(?:x\d+)?\s*$/.exec(img.text);
    const alt = sized ? sized[1].trim() : img.text;
    const width = sized ? sized[2] : "";
    const media = isMediaKind(kindOf(img.href.replace(/[?#].*$/, "")));
    const to = media ? mediaLinkTo(img.href) : null;
    // A clip that is neither on the web nor in the vault (`file:`, `javascript:`): its text, no link.
    if (media && to === null) return escapeText(alt || img.href);
    if (to === "web") {
      // A clip on the web: a link to it, as Confluence has no player for it.
      return `<a href="${escapeAttr(img.href)}">${escapeText(alt || img.href)}</a>`;
    }
    if (media) {
      // A clip from the vault: attached to the page and linked, like a PDF.
      const name = baseName(this.resolve(safeDecode(img.href), true) ?? safeDecode(img.href));
      this.attach(name);
      if (!this.storage) return escapeText(alt || name);
      return this.attachmentLink(name, alt || name);
    }
    if (isExternal(img.href)) {
      if (!this.storage) return `<img src="${escapeAttr(img.href)}" alt="${escapeAttr(alt)}">`;
      return `${this.imageOpen(alt, width)}<ri:url ri:value="${escapeAttr(img.href)}"/></ac:image>`;
    }
    const target = safeDecode(img.href);
    return this.localImage(baseName(this.resolve(target, true) ?? target), alt, width);
  }

  private imageOpen(alt: string, width: string) {
    return `<ac:image${alt ? ` ac:alt="${escapeAttr(alt)}"` : ""}${width ? ` ac:width="${width}"` : ""}>`;
  }

  private localImage(name: string, alt: string, width: string): string {
    this.attach(name);
    if (!this.storage) return `<em>[Image: ${escapeText(name)}]</em>`;
    return `${this.imageOpen(alt, width)}<ri:attachment ri:filename="${escapeAttr(name)}"/></ac:image>`;
  }

  /** The vault file a wiki link points at, or its target as written when it isn't in the vault. */
  private wikiPath(wiki: WikiToken) {
    const target = parseWikiLink(wiki.inner).target;
    return this.resolve(target, false) ?? target;
  }

  private isNote(wiki: WikiToken) {
    return isNotePath(this.wikiPath(wiki));
  }

  private wiki(wiki: WikiToken): string {
    const parsed = parseWikiLink(wiki.inner);
    // `[[#Heading]]` links within the note: its label is the heading.
    const label = parsed.target ? linkLabel(parsed) : (parsed.alias ?? parsed.heading ?? "");
    const path = this.wikiPath(wiki);
    const note = this.isNote(wiki);
    if (wiki.embed && note) return this.noteEmbed(wiki, false);
    if (wiki.embed && kindOf(path) === "image") {
      // `![[pic.png|300]]` sets the width.
      const width = /^\d+(?:x\d+)?$/.test(parsed.alias ?? "") ? parsed.alias!.split("x")[0] : "";
      return this.localImage(baseName(path), "", width);
    }
    // Other embeds (PDFs, canvases…) and links: a link to the page or the attachment.
    if (!note) this.attach(baseName(path));
    if (!this.storage) return escapeText(label);
    if (note) return this.pageLink(parsed.target ? noteTitle(path) : "", parsed.heading ?? "", label);
    return this.attachmentLink(baseName(path), label);
  }

  /** The Include Page macro, which shows the other page in this one. */
  private noteEmbed(wiki: WikiToken, block: boolean): string {
    const title = noteTitle(this.wikiPath(wiki));
    if (!this.storage) {
      const text = `<em>[Embedded note: ${escapeText(title)}]</em>`;
      return block ? `<p>${text}</p>` : text;
    }
    return `<ac:structured-macro ac:name="include"><ac:parameter ac:name=""><ac:link><ri:page ri:content-title="${escapeAttr(title)}"/></ac:link></ac:parameter></ac:structured-macro>`;
  }

  private pageLink(title: string, anchor: string, label: string): string {
    const at = anchor ? ` ac:anchor="${escapeAttr(anchor)}"` : "";
    const page = title ? `<ri:page ri:content-title="${escapeAttr(title)}"/>` : "";
    return `<ac:link${at}>${page}<ac:plain-text-link-body>${cdata(label)}</ac:plain-text-link-body></ac:link>`;
  }

  private attachmentLink(name: string, label: string): string {
    return `<ac:link><ri:attachment ri:filename="${escapeAttr(name)}"/><ac:plain-text-link-body>${cdata(label)}</ac:plain-text-link-body></ac:link>`;
  }

  /** Properties as a Page Properties macro (storage) or a table (paste); "" when there are none. */
  properties(yaml: string): string {
    let data: unknown;
    try {
      data = parseYaml(yaml);
    } catch {
      return "";
    }
    if (!data || typeof data !== "object" || Array.isArray(data)) return "";
    const rows = Object.entries(data as Record<string, unknown>)
      .map(([key, value]) => [key, propertyText(value)] as const)
      .filter(([, value]) => value !== "");
    if (!rows.length) return "";
    const p = (s: string) => (this.storage ? `<p>${escapeText(s)}</p>` : escapeText(s));
    const table = `<table><tbody>${rows.map(([k, v]) => `<tr><th>${p(k)}</th><td>${p(v)}</td></tr>`).join("")}</tbody></table>`;
    return this.storage
      ? `<ac:structured-macro ac:name="details"><ac:rich-text-body>${table}</ac:rich-text-body></ac:structured-macro>`
      : table;
  }
}

/** A paragraph's inline tokens without the task checkbox marked may leave in a loose item. */
const unboxed = (t: Token) => ((t as Tokens.Paragraph).tokens ?? []).filter((x) => x.type !== "checkbox");

export function propertyText(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (Array.isArray(value)) return value.map(propertyText).filter(Boolean).join(", ");
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  if (typeof value === "object") return JSON.stringify(value);
  return String(value);
}

/** Splits a note into its frontmatter YAML (null when it has none) and its body. */
export function splitFrontmatter(markdown: string): { yaml: string | null; body: string } {
  const fm = splitNoteFrontmatter(markdown);
  return fm ? { yaml: fm.yaml, body: fm.body } : { yaml: null, body: markdown };
}

/** A note's Markdown as Confluence storage format or as HTML to paste into Confluence's editor. */
export function toConfluence(
  markdown: string,
  flavor: ConfluenceFlavor,
  options: ConfluenceOptions = {},
): ConfluenceResult {
  const { yaml, body } = splitFrontmatter(markdown);
  const writer = new Writer(flavor, options);
  const props = yaml ? writer.properties(yaml) : "";
  // Storage format puts each top-level block on its own line; Confluence ignores the line breaks.
  const separator = flavor === "storage" ? "\n" : "";
  const tokens = lexer.lexer(body);
  writer.collectFootnotes(tokens);
  const html = [props, writer.blocks(tokens, separator), writer.footnotes()].filter(Boolean).join(separator);
  return { html, attachments: writer.attachments };
}
