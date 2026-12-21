// Obsidian-style live preview: Markdown syntax is hidden and rendered everywhere except where the
// selection is, so the file on disk stays plain Markdown while the screen reads like a document.

import {
  EditorState,
  Prec,
  StateEffect,
  StateField,
  type Extension,
  type Range,
  type Transaction,
} from "@codemirror/state";
import { Decoration, EditorView, ViewPlugin, keymap, type DecorationSet, type ViewUpdate } from "@codemirror/view";
import { deleteCharBackward, deleteCharForward } from "@codemirror/commands";
import { syntaxTree } from "@codemirror/language";
import type { SyntaxNode, SyntaxNodeRef } from "@lezer/common";
import { editorContext, type EditorContext } from "./context";
import { onVisualThemeChange } from "../theme";
import { parseWikiLink, linkLabel, pdfPage, TAG_RE, WIKI_RE } from "../links";
import { kindOf } from "../ipc/kinds";
import { blockRenderers } from "./blocks";
import { outlineNumber } from "./outline";
import { MATH_INLINE_RE } from "../markdown";
import { FRONTMATTER_RE, markdownLinkPath, markdownLinkSubpath, splitFrontmatter } from "../markdownSource";
import {
  BulletWidget,
  CalloutMarkerWidget,
  OutlineNumberWidget,
  CanvasEmbedWidget,
  CheckboxWidget,
  ImageWidget,
  MediaWidget,
  LinkWidget,
  MathWidget,
  NoteEmbedWidget,
  RenderedBlockWidget,
  RuleWidget,
  TableWidget,
  ReactWidget,
  createElement,
} from "./widgets";
import { PdfViewer } from "../viewers/PdfViewer";

import { editTableSource, tableSource, TableSourceButton } from "./tableSource";
import { focusTableAtSelection } from "./TableWidget";
import { parseWidths } from "./tableWidths";
import { rowPrefix } from "./tableEdit";
import { CALLOUT_KINDS, parseCalloutHeader, shownDefaultTitle } from "../callouts";
import { aiNoteText } from "../aiNotes";
import { AiNoteWidget } from "./aiNotes";

const hide = Decoration.replace({});
/** Hides a task's `<!-- mosaic:state=… -->` marker, which the caret skips as a unit (see `hiddenMarkers`). */
const hideMarker = Decoration.replace({});
const mark = (cls: string, attrs?: Record<string, string>) => Decoration.mark({ class: cls, attributes: attrs });
const line = (cls: string) => Decoration.line({ class: cls });

export { FRONTMATTER_RE };
export const HIGHLIGHT_RE = /==(?!\s)([^=\n]*?[^=\s])==/g;

export function selectionTouches(state: EditorState, from: number, to: number): boolean {
  return state.selection.ranges.some((r) =>
    r.empty
      ? // A caret at the start belongs to this span; a caret at the end belongs to what follows it.
        // Treating both boundaries as inside made adjacent live-preview spans repeatedly reveal and
        // hide while the person moved with the arrow keys, which visually displaced the caret.
        r.head >= from && r.head < to
      : r.from < to && r.to > from,
  );
}

/**
 * Whether a line's own markup (`#`, `-`, `>`, `[ ]`, `---`) shows as source. Only a caret strictly inside
 * the marker or a selection over it does: a caret elsewhere on the line leaves the line exactly as rendered,
 * so moving or typing in it never shifts its text.
 */
export function markerTouched(state: EditorState, from: number, to: number): boolean {
  return state.selection.ranges.some((r) => (r.empty ? r.head > from && r.head < to : r.from < to && r.to > from));
}

function lineTouches(state: EditorState, pos: number): boolean {
  const l = state.doc.lineAt(pos);
  return selectionTouches(state, l.from, l.to);
}

/** How deeply a list mark is nested: 0 in a top-level list. */
function listDepth(mark: SyntaxNode): number {
  let depth = -1;
  for (let n: SyntaxNode | null = mark.parent; n; n = n.parent)
    if (n.name === "BulletList" || n.name === "OrderedList") depth++;
  return Math.max(0, depth);
}

interface Span {
  from: number;
  to: number;
}
const inside = (spans: Span[], from: number, to: number) => spans.some((s) => from < s.to && to > s.from);

/** Width suffix like `|300` in `![[img.png|300]]`. */
function embedWidth(alias: string | null): number | null {
  const m = alias ? /^(\d+)(x\d+)?$/.exec(alias.split("|").at(-1)!.trim()) : null;
  return m ? Number(m[1]) : null;
}

function isExternal(url: string) {
  return /^[a-z][a-z0-9+.-]*:/i.test(url);
}

/**
 * Wraps one node's decoration work. If it throws, whatever it added is dropped so that span shows as
 * source: CodeMirror switches off a plugin that throws (and a throwing state field breaks every edit),
 * so one bad link or image would otherwise stop live preview for the whole note.
 */
function guarded<A, T>(out: Range<Decoration>[], fallback: T, work: (arg: A) => T): (arg: A) => T {
  return (arg) => {
    const mark = out.length;
    try {
      return work(arg);
    } catch (error) {
      out.length = mark;
      console.warn("Live preview left a span as source:", error);
      return fallback;
    }
  };
}

interface Blocks {
  decorations: DecorationSet;
  /** Replaced by block widgets: nothing else may decorate inside. */
  blocked: Span[];
  /** Frontmatter, code, math and tables: no wikilink/tag/math parsing inside. */
  code: Span[];
  bodyStart: number;
  /** Rendered tables (with their widths line) and notes for the AI: the caret never rests inside their source. */
  atomic: DecorationSet;
  /** Where each note for the AI's line starts. */
  noteStarts: number[];
}

/** A footnote reference `[^id]`, or a definition `[^id]:` when it starts a line. */
export const FOOTNOTE_RE = /\[\^([^\]\s^]+)\](:?)/g;

/** Footnote definitions (`[^id]: text`) by lower-cased label, per document. */
const footnoteDefsCache = new WeakMap<EditorState["doc"], Map<string, string>>();
function footnoteDefs(doc: EditorState["doc"]): Map<string, string> {
  let defs = footnoteDefsCache.get(doc);
  if (!defs) {
    defs = new Map();
    for (const text of doc.iterLines()) {
      const m = /^\[\^([^\]\s^]+)\]:[ \t]*(.*)$/.exec(text);
      if (m && !defs.has(m[1].toLowerCase())) defs.set(m[1].toLowerCase(), m[2].trim());
    }
    footnoteDefsCache.set(doc, defs);
  }
  return defs;
}

/**
 * Block-level widgets (properties, display math, rendered fences, tables). CodeMirror requires these to
 * come from a state field; there are few of them, so the whole document is scanned cheaply by walking
 * only block-level syntax nodes.
 */
function buildBlocks(state: EditorState): Blocks {
  const ctx = state.facet(editorContext);
  const doc = state.doc;
  const out: Range<Decoration>[] = [];
  const blocked: Span[] = [];
  const code: Span[] = [];
  /**
   * Notes for the AI: their line with the line breaks around it move as one unit, so the caret steps from
   * the line above to the line below and never rests at the start of the note, where typing would turn
   * it into text.
   */
  const notes: Range<Decoration>[] = [];
  const noteStarts: number[] = [];

  let bodyStart = 0;
  const head = doc.sliceString(0, Math.min(doc.length, 64 * 1024));
  const fm = splitFrontmatter(head);
  if (fm) {
    const end = fm.fenceEnd;
    bodyStart = end;
    code.push({ from: 0, to: end });
    if (!selectionTouches(state, 0, end)) {
      // Properties live in the workspace context panel. Keep their source out of the note until
      // "Edit as YAML" deliberately places the caret inside it.
      out.push(Decoration.replace({ block: true }).range(0, end));
      blocked.push({ from: 0, to: end });
    }
  }

  // `$$` lines inside code (a fence showing how to write math) are code, not math delimiters.
  const codeBlocks: Span[] = [];
  syntaxTree(state).iterate({
    enter: ({ name, from, to }) => {
      if (name === "FencedCode" || name === "CodeBlock") codeBlocks.push({ from, to });
      return ["Document", "BulletList", "OrderedList", "ListItem", "Blockquote"].includes(name);
    },
  });

  // Display math: $$ on its own line … $$ on its own line. iterLines is a cheap sequential scan.
  let pos = 0;
  let open: { from: number; bodyFrom: number } | null = null;
  for (const text of doc.iterLines()) {
    const lineFrom = pos;
    pos += text.length + 1;
    if (lineFrom < bodyStart || text.charCodeAt(0) !== 36 /* $ */ || !/^\$\$[ \t]*$/.test(text)) continue;
    if (inside(codeBlocks, lineFrom, lineFrom + text.length)) continue;
    if (!open) {
      open = { from: lineFrom, bodyFrom: pos };
      continue;
    }
    const from = open.from;
    const to = lineFrom + text.length;
    code.push({ from, to });
    if (!selectionTouches(state, from, to)) {
      out.push(
        Decoration.replace({
          widget: new MathWidget(doc.sliceString(open.bodyFrom, Math.max(open.bodyFrom, lineFrom - 1)), true),
          block: true,
        }).range(from, to),
      );
      blocked.push({ from, to });
    }
    open = null;
  }

  syntaxTree(state).iterate({
    enter: guarded(out, false, (ref: SyntaxNodeRef) => {
      const { name, from, to } = ref;
      if (to <= bodyStart) return false;
      switch (name) {
        case "Document":
        case "BulletList":
        case "OrderedList":
        case "ListItem":
        case "Blockquote":
          return undefined;
        case "FencedCode": {
          if (from < bodyStart || inside(blocked, from, to)) return false;
          code.push({ from, to });
          const info = ref.node.getChild("CodeInfo");
          const lang = info ? doc.sliceString(info.from, info.to).trim().toLowerCase() : "";
          const start = doc.lineAt(from);
          const end = doc.lineAt(to);
          if (blockRenderers.has(lang) && end.number > start.number) {
            const bodyFrom = end.number - start.number >= 2 ? doc.line(start.number + 1).from : start.to;
            const bodyTo = end.number - start.number >= 2 ? doc.line(end.number - 1).to : start.to;
            const body = doc.sliceString(bodyFrom, bodyTo);
            if (!selectionTouches(state, start.from, end.to)) {
              out.push(
                Decoration.replace({
                  widget: new RenderedBlockWidget(lang, body, ctx, undefined, undefined, bodyFrom - start.from),
                  block: true,
                }).range(start.from, end.to),
              );
              blocked.push({ from: start.from, to: end.to });
            } else {
              // Editing the block: its source shows, with a live preview underneath that keeps the
              // last good drawing while the source has an error.
              const widget = new RenderedBlockWidget(
                lang,
                body,
                ctx,
                undefined,
                `${ctx.path}:${start.number}`,
                bodyFrom - end.to,
              );
              out.push(Decoration.widget({ widget, block: true, side: 1 }).range(end.to));
            }
          }
          return false;
        }
        case "Table": {
          if (from < bodyStart || inside(blocked, from, to)) return false;
          code.push({ from, to });
          if (!editableTable(state, ref.node)) return false;
          const source = state.field(tableSource, false);
          if (!source || source.from !== doc.lineAt(from).from) {
            const first = doc.lineAt(from);
            const tableStart = first.from;
            const end = doc.lineAt(to).to;
            // A `<!-- widths … -->` line directly above belongs to the table and is hidden with it.
            const above = first.number > 1 ? doc.line(first.number - 1) : null;
            const widths =
              above && above.from >= bodyStart && parseWidths(above.text) && !inside(blocked, above.from, above.to)
                ? above
                : null;
            const start = widths ? widths.from : tableStart;
            out.push(
              Decoration.replace({
                widget: new TableWidget(doc.sliceString(tableStart, end), widths?.text ?? ""),
                block: true,
              }).range(start, end),
            );
            blocked.push({ from: start, to: end });
          } else {
            out.push(
              Decoration.widget({ widget: new TableSourceButton(), block: true, side: -1 }).range(
                doc.lineAt(from).from,
              ),
            );
          }
          return false;
        }
        case "CommentBlock": {
          code.push({ from, to });
          // A note for the AI on its own line: a slim bar with the note, whatever the caret does.
          const first = doc.lineAt(from);
          const text = first.to >= to - 1 && from >= bodyStart ? aiNoteText(first.text) : null;
          if (text !== null && !inside(blocked, first.from, first.to)) {
            // Selected (by Backspace or Delete next to it, see `noteKeys`): drawn as selected.
            const sel = state.selection.main;
            const selected = sel.from === first.from && sel.to === first.to && first.from < first.to;
            out.push(
              Decoration.replace({ widget: new AiNoteWidget(text, selected), block: true }).range(first.from, first.to),
            );
            blocked.push({ from: first.from, to: first.to });
            // Not over the line break that ends frontmatter: the caret would rest on its closing fence.
            const start = first.from > bodyStart ? first.from - 1 : first.from;
            notes.push(hide.range(start, Math.min(doc.length, first.to + 1)));
            noteStarts.push(first.from);
          }
          return false;
        }
        case "CodeBlock":
        case "HTMLBlock":
          code.push({ from, to });
          return false;
        default:
          return false;
      }
    }),
  });
  const decorations = Decoration.set(out, true);
  const atomic: Range<Decoration>[] = [...notes];
  for (const iter = decorations.iter(); iter.value; iter.next())
    if (iter.value.spec.widget instanceof TableWidget) atomic.push(iter.value.range(iter.from, iter.to));
  return { decorations, blocked, code, bodyStart, atomic: Decoration.set(atomic, true), noteStarts };
}

/**
 * Whether the table editor can rewrite this table's rows in place: the quote or list markup before
 * each row must be what `rowPrefix` splits off, and the rows below the header must share theirs, so
 * a new row lands in the same container. Any other table stays as Markdown rather than be damaged.
 */
function editableTable(state: EditorState, table: SyntaxNode): boolean {
  const doc = state.doc;
  const prefixes: string[] = [];
  for (let row = table.firstChild; row; row = row.nextSibling) {
    if (row.name !== "TableHeader" && row.name !== "TableDelimiter" && row.name !== "TableRow") continue;
    const line = doc.lineAt(row.from);
    const prefix = doc.sliceString(line.from, row.from);
    if (prefix !== rowPrefix(line.text, prefixes.length === 0)) return false;
    prefixes.push(prefix);
  }
  const lines = doc.lineAt(table.to).number - doc.lineAt(table.from).number + 1;
  return prefixes.length === lines && prefixes.length >= 2 && prefixes.every((p, i) => i === 0 || p === prefixes[1]);
}

type Resolve = EditorContext["resolve"];

/** `ctx.resolve` remembered for one decoration rebuild: a note often links the same target many times. */
function memoResolve(ctx: EditorContext): Resolve {
  const seen = new Map<string, string | null>();
  return (target, markdown = false) => {
    const key = `${markdown ? "m" : "w"}${target}`;
    let hit = seen.get(key);
    if (hit === undefined) {
      hit = ctx.resolve(target, markdown);
      seen.set(key, hit);
    }
    return hit;
  };
}

/** Inline decorations for one visible range: syntax hiding, marks, links, tags, inline math. */
function buildInline(
  state: EditorState,
  blocks: Blocks,
  rangeFrom: number,
  rangeTo: number,
  out: Range<Decoration>[],
  resolve: Resolve,
) {
  const ctx = state.facet(editorContext);
  const doc = state.doc;
  const from0 = doc.lineAt(Math.max(rangeFrom, blocks.bodyStart)).from;
  const to0 = doc.lineAt(rangeTo).to;
  if (from0 > to0 || to0 <= blocks.bodyStart) return;
  const { blocked, bodyStart } = blocks;
  const code: Span[] = [...blocks.code.filter((c) => c.to > from0 && c.from < to0)];
  const text = doc.sliceString(from0, to0);

  if (bodyStart > 0 && !inside(blocked, 0, bodyStart) && from0 <= bodyStart) {
    for (let p = 0; p < bodyStart; ) {
      const l = doc.lineAt(p);
      out.push(line("cm-frontmatter").range(l.from));
      p = l.to + 1;
    }
  }

  // Wikilinks look like nested reference links to CommonMark; find them first so the tree pass leaves them alone.
  const wikiMatches = [...text.matchAll(WIKI_RE)].map((m) => ({
    m,
    from: from0 + m.index!,
    to: from0 + m.index! + m[0].length,
  }));
  const wikiSpans: Span[] = wikiMatches.map(({ from, to }) => ({ from, to }));
  // Footnotes look like reference links too: the tree pass leaves `[^id]` and `[^id]: …` to the pass below.
  const footnoteMatches = text.includes("[^")
    ? [...text.matchAll(FOOTNOTE_RE)].map((m) => ({
        m,
        from: from0 + m.index!,
        to: from0 + m.index! + m[0].length,
        // A definition: `[^id]:` at the start of a line.
        def: m[2] === ":" && (m.index === 0 || text[m.index! - 1] === "\n"),
      }))
    : [];
  const footnoteSpans: Span[] = footnoteMatches.map(({ from, to }) => ({ from, to }));
  const lines = (from: number, to: number, cls: string) => {
    for (let p = Math.max(from, from0); p <= Math.min(to, to0); ) {
      const l = doc.lineAt(p);
      out.push(line(cls).range(l.from));
      p = l.to + 1;
    }
  };

  syntaxTree(state).iterate({
    from: from0,
    to: to0,
    enter: guarded(out, false, (ref: SyntaxNodeRef) => {
      const { name, from, to } = ref;
      if (to <= bodyStart) return false;
      if (name === "Document") return undefined;
      if (from < bodyStart || inside(blocked, from, to)) return false;
      const node = ref.node;
      switch (name) {
        case "ATXHeading1":
        case "ATXHeading2":
        case "ATXHeading3":
        case "ATXHeading4":
        case "ATXHeading5":
        case "ATXHeading6":
        case "SetextHeading1":
        case "SetextHeading2":
          out.push(line(`cm-h cm-h${name.slice(-1)}`).range(doc.lineAt(from).from));
          break;
        case "HeaderMark": {
          const parent = node.parent?.name ?? "";
          const after = doc.sliceString(to, to + 1) === " " ? to + 1 : to;
          if (parent.startsWith("ATX") && !markerTouched(state, from, after)) {
            out.push(hide.range(from, after));
          } else if (parent.startsWith("Setext") && !markerTouched(state, from, to)) {
            out.push(hide.range(from, to));
          }
          break;
        }
        case "Emphasis":
          out.push(mark("cm-em").range(from, to));
          break;
        case "StrongEmphasis":
          out.push(mark("cm-strong").range(from, to));
          break;
        case "Strikethrough":
          out.push(mark("cm-strike").range(from, to));
          break;
        case "EmphasisMark":
        case "StrikethroughMark":
          if (!selectionTouches(state, node.parent!.from, node.parent!.to)) out.push(hide.range(from, to));
          break;
        case "InlineCode":
          code.push({ from, to });
          out.push(mark("cm-inline-code").range(from, to));
          if (!selectionTouches(state, from, to)) {
            for (const m of node.getChildren("CodeMark")) out.push(hide.range(m.from, m.to));
          }
          return false;
        case "Link":
          if (inside(wikiSpans, from, to)) return false;
          if (/^\[\^[^\]\s^]+\]$/.test(doc.sliceString(from, to))) return false;
          decorateLink(state, node, out, code);
          return false;
        case "LinkReference":
          if (inside(footnoteSpans, from, from + 2)) return false;
          return undefined;
        case "Image":
          if (inside(wikiSpans, from, to)) return false;
          decorateImage(state, ctx, node, out, code, resolve);
          return false;
        case "URL":
        case "Autolink":
          code.push({ from, to });
          out.push(mark("cm-link", { "data-href": doc.sliceString(from, to).replace(/^<|>$/g, "") }).range(from, to));
          return false;
        case "Blockquote": {
          const first = doc.lineAt(from);
          const header = ref.node.parent?.name === "Blockquote" ? null : parseCalloutHeader(first.text);
          if (!header) {
            lines(from, to, "cm-quote");
            break;
          }
          // A panel: every line is part of one tinted box; the `[!type]` marker becomes its icon.
          const last = doc.lineAt(to > from && doc.lineAt(to).from === to ? to - 1 : to);
          for (let n = first.number; n <= last.number; n++) {
            const l = doc.line(n);
            if (l.to < from0 || l.from > to0) continue;
            let cls = `cm-callout cm-callout-${header.kind}`;
            if (n === first.number) cls += " cm-callout-first";
            if (n === last.number) cls += " cm-callout-last";
            out.push(line(cls).range(l.from));
          }
          const markerFrom = first.from + header.markerFrom;
          const markerTo = first.from + header.markerTo;
          // Only the marker itself reveals its source, so typing the title or body never moves the line.
          if (!selectionTouches(state, markerFrom, markerTo)) {
            const style = CALLOUT_KINDS[header.kind];
            const widget = new CalloutMarkerWidget(
              header.kind,
              style.icon,
              shownDefaultTitle(header),
              header.title ? "" : shownDefaultTitle(header),
            );
            out.push(Decoration.replace({ widget }).range(markerFrom, markerTo));
          }
          break;
        }
        case "QuoteMark": {
          const after = doc.sliceString(to, to + 1) === " " ? to + 1 : to;
          if (!markerTouched(state, from, after)) out.push(hide.range(from, after));
          break;
        }
        case "HorizontalRule":
          if (!markerTouched(state, from, to))
            out.push(Decoration.replace({ widget: new RuleWidget() }).range(from, to));
          break;
        case "ListMark": {
          const mk = doc.sliceString(from, to);
          const task = node.nextSibling?.name === "Task";
          const after = doc.sliceString(to, to + 1) === " " ? to + 1 : to;
          if (markerTouched(state, from, after)) break;
          if (task) {
            // The task checkbox replaces the bullet.
            out.push(hide.range(from, after));
          } else if (/^[-*+]$/.test(mk)) {
            out.push(Decoration.replace({ widget: new BulletWidget(listDepth(node)) }).range(from, to));
          } else if (/^\d+[.)]$/.test(mk)) {
            const label = outlineNumber(node, (a, b) => doc.sliceString(a, b));
            if (label) out.push(Decoration.replace({ widget: new OutlineNumberWidget(label) }).range(from, to));
          }
          break;
        }
        case "TaskMarker": {
          const checked = /x/i.test(doc.sliceString(from, to));
          const lineEnd = doc.lineAt(from).to;
          if (!markerTouched(state, from, to)) {
            const text = doc.sliceString(to, lineEnd).trim();
            out.push(Decoration.replace({ widget: new CheckboxWidget(checked, text) }).range(from, to));
          }
          if (checked && to + 1 < lineEnd) out.push(mark("cm-task-done").range(to + 1, lineEnd));
          break;
        }
        case "FencedCode": {
          const start = doc.lineAt(from);
          const end = doc.lineAt(to);
          for (
            let n = Math.max(start.number, doc.lineAt(from0).number);
            n <= Math.min(end.number, doc.lineAt(to0).number);
            n++
          ) {
            const cls =
              n === start.number
                ? "cm-codeblock cm-codeblock-begin"
                : n === end.number
                  ? "cm-codeblock cm-codeblock-end"
                  : "cm-codeblock";
            out.push(line(cls).range(doc.line(n).from));
          }
          if (!selectionTouches(state, start.from, end.to)) {
            for (const m of node.getChildren("CodeMark")) out.push(hide.range(m.from, m.to));
            const info = node.getChild("CodeInfo");
            if (info) out.push(mark("cm-codeinfo").range(info.from, info.to));
          }
          return false;
        }
        case "CodeBlock":
          lines(from, to, "cm-codeblock");
          return false;
        case "Table":
          lines(from, to, "cm-table-src");
          return false;
        case "Comment":
          if (
            /^<!--\s*mosaic:state=(new|blocked|in-progress|in-qa|done)\s*-->$/.test(doc.sliceString(from, to)) &&
            !markerTouched(state, from, to)
          )
            out.push(hideMarker.range(from, to));
          code.push({ from, to });
          return false;
        case "HTMLBlock":
        case "CommentBlock":
        case "HTMLTag":
          code.push({ from, to });
          return false;
      }
      return undefined;
    }),
  });

  // Obsidian syntax the CommonMark parser doesn't know: wikilinks, embeds, tags, math, highlights.
  const skip = (from: number, to: number) => from < bodyStart || inside(blocked, from, to) || inside(code, from, to);
  const decorateWiki = guarded(out, undefined, ({ m, from, to }: (typeof wikiMatches)[number]) => {
    if (skip(from, to)) return;
    const link = parseWikiLink(m[2]);
    const embed = m[1] === "!";
    const resolved = resolve(link.target);
    code.push({ from, to });
    if (selectionTouches(state, from, to)) {
      out.push(mark("cm-wikilink-src").range(from, to));
      return;
    }
    if (embed) {
      const kind = kindOf(resolved ?? link.target);
      const widget =
        kind === "audio" || kind === "video"
          ? new MediaWidget(resolved, link.target.split("/").pop() ?? link.target, kind, embedWidth(link.alias), ctx)
          : kind === "image"
            ? new ImageWidget(resolved, link.target, embedWidth(link.alias), ctx, null, {
                from,
                to,
                text: doc.sliceString(from, to),
              })
            : kind === "pdf" && resolved
              ? pdfEmbed(resolved, pdfPage(link.heading))
              : kind === "canvas" && resolved
                ? new CanvasEmbedWidget(resolved, link.target, ctx)
                : new NoteEmbedWidget(resolved, link.target, ctx);
      out.push(Decoration.replace({ widget }).range(from, to));
    } else {
      const target = m[2].split("|")[0];
      out.push(
        Decoration.replace({ widget: new LinkWidget(linkLabel(link), target, resolved !== null) }).range(from, to),
      );
    }
  });
  for (const w of wikiMatches) decorateWiki(w);
  for (const m of text.matchAll(TAG_RE)) {
    const from = from0 + m.index! + m[1].length;
    const to = from + 1 + m[2].length;
    if (skip(from, to)) continue;
    out.push(mark("cm-tag", { "data-tag": m[2] }).range(from, to));
  }
  for (const m of text.matchAll(MATH_INLINE_RE)) {
    const from = from0 + m.index!;
    const to = from + m[0].length;
    if (skip(from, to)) continue;
    if (selectionTouches(state, from, to)) out.push(mark("cm-math-src").range(from, to));
    else out.push(Decoration.replace({ widget: new MathWidget(m[1], false) }).range(from, to));
  }
  const defs = footnoteMatches.length ? footnoteDefs(doc) : null;
  for (const f of footnoteMatches) {
    if (skip(f.from, f.to)) continue;
    const label = f.m[1];
    const close = f.from + 2 + label.length;
    if (f.def) {
      // A definition line reads `¹ text`: `[^`, `]:` and the space after it show while the caret is on the line.
      const l = doc.lineAt(f.from);
      out.push(line("cm-footnote-def").range(l.from));
      if (state.selection.ranges.some((r) => r.from <= l.to && r.to >= l.from)) {
        out.push(mark("cm-footnote-ref").range(f.from, close + 1));
      } else {
        const after = f.to + (/^[ \t]*/.exec(doc.sliceString(f.to, l.to))?.[0].length ?? 0);
        out.push(mark("cm-footnote-ref cm-footnote-label").range(f.from + 2, close));
        out.push(hide.range(f.from, f.from + 2), hide.range(close, after));
      }
      continue;
    }
    const definition = defs?.get(label.toLowerCase());
    out.push(mark("cm-footnote-ref", definition ? { title: definition } : undefined).range(f.from, close + 1));
    if (!selectionTouches(state, f.from, f.to)) out.push(hide.range(f.from, f.from + 2), hide.range(close, close + 1));
  }
  for (const m of text.matchAll(HIGHLIGHT_RE)) {
    const from = from0 + m.index!;
    const to = from + m[0].length;
    if (skip(from, to)) continue;
    out.push(mark("cm-highlight").range(from, to));
    if (!selectionTouches(state, from, to)) out.push(hide.range(from, from + 2), hide.range(to - 2, to));
  }
}

/** `![[file.pdf]]` shows its first pages; `![[file.pdf#page=N]]` shows pages from N. */
export function pdfEmbed(path: string, page: number | null) {
  const startPage = page ?? undefined;
  return new ReactWidget(
    `pdf:${path}#${page ?? 1}`,
    () => createElement(PdfViewer, { path, maxPages: 3, compact: true, startPage }),
    "cm-embed-pdf",
  );
}

function decorateLink(state: EditorState, node: SyntaxNode, out: Range<Decoration>[], code: Span[]) {
  const doc = state.doc;
  const marks = node.getChildren("LinkMark");
  const url = node.getChild("URL");
  code.push({ from: node.from, to: node.to });
  if (marks.length < 2) return;
  const labelFrom = marks[0].to;
  const labelTo = marks[1].from;
  const href = url ? doc.sliceString(url.from, url.to).replace(/^<|>$/g, "") : "";
  if (labelTo > labelFrom) out.push(mark("cm-link", { "data-href": href }).range(labelFrom, labelTo));
  if (!selectionTouches(state, node.from, node.to) && labelTo > labelFrom) {
    out.push(hide.range(node.from, labelFrom), hide.range(labelTo, node.to));
  }
}

function decorateImage(
  state: EditorState,
  ctx: EditorContext,
  node: SyntaxNode,
  out: Range<Decoration>[],
  code: Span[],
  resolve: Resolve,
) {
  const doc = state.doc;
  code.push({ from: node.from, to: node.to });
  if (selectionTouches(state, node.from, node.to)) return;
  const marks = node.getChildren("LinkMark");
  const url = node.getChild("URL");
  const alt = marks.length >= 2 ? doc.sliceString(marks[0].to, marks[1].from) : "";
  const raw = url ? doc.sliceString(url.from, url.to).replace(/^<|>$/g, "") : "";
  // A stray `%` (`50%.png`) must not throw here: that would switch off live preview for the whole note.
  const src = isExternal(raw) ? raw : markdownLinkPath(raw);
  const media = kindOf(src.replace(/[?#].*$/, ""));
  if (media === "audio" || media === "video") {
    const name =
      src
        .replace(/[?#].*$/, "")
        .split("/")
        .pop() || src;
    const width = embedWidth(alt.includes("|") ? alt : null);
    const widget = isExternal(src)
      ? new MediaWidget(null, name, media, width, ctx, src)
      : new MediaWidget(resolve(src, true), name, media, width, ctx);
    out.push(Decoration.replace({ widget }).range(node.from, node.to));
    return;
  }
  const widget = isExternal(src)
    ? new ImageWidget(null, alt, embedWidth(alt.includes("|") ? alt : null), ctx, src, {
        from: node.from,
        to: node.to,
        text: doc.sliceString(node.from, node.to),
      })
    : new ImageWidget(resolve(src, true), alt || src, embedWidth(alt.includes("|") ? alt : null), ctx, null, {
        from: node.from,
        to: node.to,
        text: doc.sliceString(node.from, node.to),
      });
  out.push(Decoration.replace({ widget }).range(node.from, node.to));
}

/** Dispatch to re-render after something outside the document changed (e.g. files were created). */
export const refreshPreview = StateEffect.define<null>();

const needsRebuild = (tr: Transaction) =>
  tr.docChanged ||
  !!tr.selection ||
  syntaxTree(tr.state) !== syntaxTree(tr.startState) ||
  tr.reconfigured ||
  tr.effects.some((e) => e.is(refreshPreview) || e.is(editTableSource));

const blockField = StateField.define<Blocks>({
  create: buildBlocks,
  update: (value, tr) => (needsRebuild(tr) ? buildBlocks(tr.state) : value),
  provide: (f) => EditorView.decorations.from(f, (b) => b.decorations),
});

/** Inline decorations, computed only for what's on screen so large notes stay fast. */
const inlinePlugin = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    /** Hidden state markers on screen. */
    markers: DecorationSet = Decoration.none;
    constructor(view: EditorView) {
      this.decorations = this.build(view);
    }
    update(u: ViewUpdate) {
      if (u.viewportChanged || u.transactions.some(needsRebuild)) this.decorations = this.build(u.view);
    }
    build(view: EditorView): DecorationSet {
      const blocks = view.state.field(blockField);
      const out: Range<Decoration>[] = [];
      const resolve = memoResolve(view.state.facet(editorContext));
      for (const r of view.visibleRanges) buildInline(view.state, blocks, r.from, r.to, out, resolve);
      this.markers = Decoration.set(out.filter((r) => r.value === hideMarker));
      return Decoration.set(out, true);
    }
  },
  { decorations: (p) => p.decorations },
);

/** Opens links on click. Rendered links open on a plain click; source links need ⌘-click. */
const linkClicks = EditorView.domEventHandlers({
  mousedown(e, view) {
    const tag = (e.target as HTMLElement).closest<HTMLElement>(".cm-tag");
    if (tag?.dataset.tag && e.button === 0 && (e.metaKey || !lineTouches(view.state, view.posAtDOM(tag)))) {
      e.preventDefault();
      view.state.facet(editorContext).openTag(tag.dataset.tag);
      return true;
    }
    const el = (e.target as HTMLElement).closest<HTMLElement>(".cm-wikilink, .cm-link");
    if (!el || e.button !== 0) return false;
    const ctx = view.state.facet(editorContext);
    const rendered = el.classList.contains("cm-wikilink") || !lineTouches(view.state, view.posAtDOM(el));
    if (!rendered && !e.metaKey) return false;
    e.preventDefault();
    if (el.dataset.target !== undefined) ctx.openLink(el.dataset.target, e.metaKey);
    else if (el.dataset.href) {
      const href = el.dataset.href;
      if (isExternal(href)) ctx.openExternal(href);
      else ctx.openLink(markdownLinkPath(href), e.metaKey, true, markdownLinkSubpath(href));
    }
    return true;
  },
});

/** Redraws diagrams when the theme flips, since they bake their colours in. */
const themeRedraw = ViewPlugin.define((view) => {
  const stop = onVisualThemeChange(() => view.dispatch({ effects: refreshPreview.of(null) }));
  return { destroy: stop };
});

const tableKeyboardFocus = ViewPlugin.define((view) => {
  const focus = () =>
    queueMicrotask(() => {
      if (!view.state.field(tableSource, false)) focusTableAtSelection(view);
    });
  focus();
  return {
    update(update) {
      if (
        update.selectionSet ||
        update.viewportChanged ||
        update.docChanged ||
        update.transactions.some((tr) => tr.effects.some((effect) => effect.is(editTableSource)))
      )
        focus();
    },
  };
});
/**
 * Source that never shows while the caret is next to it moves as a unit: rendered tables (entered
 * through `focusTableAtSelection`) and hidden task state markers. Otherwise the caret could rest
 * inside it and typing or deleting would change text nobody can see.
 */
const hiddenSource = EditorView.atomicRanges.of((view) => view.state.field(blockField).atomic);
const hiddenMarkers = EditorView.atomicRanges.of((view) => view.plugin(inlinePlugin)?.markers ?? Decoration.none);

/**
 * Input at the very start of a note for the AI's line (where the caret can still rest at the top of the
 * note or right after frontmatter) would make the note part of a paragraph: it gets a line of its own
 * above the note instead, with the caret at its end.
 */
const keepNotesWhole = EditorState.transactionFilter.of((tr) => {
  if (!tr.docChanged || !tr.isUserEvent("input")) return tr;
  const starts = tr.startState.field(blockField, false)?.noteStarts;
  if (!starts?.length) return tr;
  const breaks: number[] = [];
  tr.changes.iterChanges((fromA, toA, _fromB, toB, inserted) => {
    if (fromA !== toA || !inserted.length || !starts.includes(fromA)) return;
    if (inserted.sliceString(inserted.length - 1) !== "\n") breaks.push(toB);
  });
  if (!breaks.length) return tr;
  return [tr, { changes: breaks.map((at) => ({ from: at, insert: "\n" })), sequential: true }];
});

/** The hidden state marker that ends (`side` -1) or starts (`side` 1) at the caret, if any. */
function markerAtCaret(view: EditorView, side: -1 | 1): Span | null {
  const range = view.state.selection.main;
  if (!range.empty || view.state.selection.ranges.length > 1) return null;
  let found: Span | null = null;
  view.plugin(inlinePlugin)?.markers.between(range.head, range.head, (from, to) => {
    if ((side < 0 ? to : from) === range.head) found = { from, to };
  });
  return found;
}

/**
 * Backspace just after a hidden state marker deletes the visible character before it, and Delete just
 * before one deletes the character after it, as the person sees the line. The marker stays intact.
 */
const markerKeys = Prec.high(
  keymap.of([
    {
      key: "Backspace",
      run: (view) => {
        const marker = markerAtCaret(view, -1);
        if (!marker || marker.from === 0) return false;
        view.dispatch({ selection: { anchor: marker.from } });
        return deleteCharBackward(view);
      },
    },
    {
      key: "Delete",
      run: (view) => {
        const marker = markerAtCaret(view, 1);
        if (!marker || marker.to === view.state.doc.length) return false;
        view.dispatch({ selection: { anchor: marker.to } });
        return deleteCharForward(view);
      },
    },
  ]),
);

/** The notes for the AI drawn as bars, each as its line: `from` to `to`, without the line break. */
function drawnNotes(state: EditorState): Span[] {
  return (state.field(blockField, false)?.noteStarts ?? []).map((from) => ({ from, to: state.doc.lineAt(from).to }));
}

/**
 * Backspace at the start of the line below a note for the AI, or Delete at the end of the line above
 * it, selects the note (drawn as selected) instead of deleting it with the line break next to it; a
 * second press deletes the note's line, and only it: the lines around it stay apart. One step to undo.
 */
function noteKey(view: EditorView, backward: boolean): boolean {
  const { state } = view;
  if (state.readOnly || state.selection.ranges.length > 1) return false;
  const doc = state.doc;
  const sel = state.selection.main;
  const notes = drawnNotes(state);
  const chosen = notes.find((n) => sel.from === n.from && sel.to === n.to && !sel.empty);
  if (chosen) {
    // The note's line and one line break: the one after it, or before it on the last line.
    const [from, to] =
      chosen.to < doc.length ? [chosen.from, chosen.to + 1] : [Math.max(0, chosen.from - 1), chosen.to];
    const anchor = backward ? from : chosen.from > 0 ? Math.min(from, chosen.from - 1) : 0;
    view.dispatch({ changes: { from, to }, selection: { anchor }, userEvent: "delete", scrollIntoView: true });
    return true;
  }
  if (!sel.empty) return false;
  const at = sel.head;
  const next = notes.find((n) =>
    backward ? at === (n.to < doc.length ? n.to + 1 : n.to) && at > n.from : n.from > 0 && at === n.from - 1,
  );
  if (!next) return false;
  view.dispatch({ selection: { anchor: next.from, head: next.to }, scrollIntoView: true, userEvent: "select" });
  return true;
}

const noteKeys = Prec.high(
  keymap.of([
    { key: "Backspace", run: (view) => noteKey(view, true) },
    { key: "Delete", run: (view) => noteKey(view, false) },
  ]),
);

export function livePreview(): Extension {
  return [
    tableSource,
    blockField,
    inlinePlugin,
    hiddenSource,
    hiddenMarkers,
    keepNotesWhole,
    markerKeys,
    noteKeys,
    linkClicks,
    themeRedraw,
    tableKeyboardFocus,
    EditorView.domEventHandlers({
      focus: (_event, view) => {
        queueMicrotask(() => {
          if (!view.state.field(tableSource, false)) focusTableAtSelection(view);
        });
        return false;
      },
    }),
  ];
}
