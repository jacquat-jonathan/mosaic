import type { Token } from "marked";
import { inlineTokens, renderInlineTokens } from "../markdown";

// Convert the small inline editing surface back into portable Markdown. Untouched cells keep their
// original source; only actual input uses this serializer. Pasted HTML never enters the surface.
// Every rendered node remembers the Markdown it came from, so an edit rewrites only the node it
// touched: headings in links, link titles, inline HTML, footnotes and formulas elsewhere in the cell
// are written back exactly as they were.

interface Origin {
  /** The node's Markdown. */
  raw: string;
  /** What the node looked like when rendered; while it still does, `raw` is written back. */
  seen?: string;
  /** For a container (bold, link, inline HTML …): the Markdown around its children. */
  open?: string;
  close?: string;
  /** For a wikilink: everything before the label, such as `[[Spec#Rollout` or `![[pic.png`. */
  wikiTarget?: string;
}
const origins = new WeakMap<Node, Origin>();
const snapshot = (node: Node) => (node instanceof Element ? node.outerHTML : (node.textContent ?? ""));
const escapeText = (text: string) => text.replace(/\u00a0/g, " ").replace(/([\\*_`~[\]<>])/g, "\\$1");
const marked = (text: string, delimiter: string) => {
  const [, leading, content, trailing] = /^(\s*)([\s\S]*?)(\s*)$/.exec(text)!;
  return content ? `${leading}${delimiter}${content}${delimiter}${trailing}` : text;
};
export function cellMarkdown(cell: HTMLElement): string {
  if (cell.childNodes.length === 1 && cell.firstChild instanceof HTMLBRElement) return "";
  const read = (node: Node): string => {
    const origin = origins.get(node);
    if (origin && (origin.seen === undefined || origin.seen === snapshot(node))) return origin.raw;
    if (node.nodeType === Node.TEXT_NODE) {
      const now = node.textContent ?? "";
      if (!origin || origin.raw !== origin.seen) return escapeText(now);
      // Plain text whose Markdown reads as it shows: keep it, escaping only what was typed.
      const seen = origin.seen;
      let start = 0;
      while (start < seen.length && start < now.length && seen[start] === now[start]) start++;
      let end = 0;
      while (end < seen.length - start && end < now.length - start && seen.at(-1 - end) === now.at(-1 - end)) end++;
      return seen.slice(0, start) + escapeText(now.slice(start, now.length - end)) + seen.slice(seen.length - end);
    }
    if (!(node instanceof HTMLElement)) return "";
    if (node.dataset.markdownSource !== undefined) return node.dataset.markdownSource;
    const text = () => [...node.childNodes].map(read).join("");
    if (origin?.open !== undefined) return `${origin.open}${text()}${origin.close}`;
    if (origin?.wikiTarget !== undefined) {
      const label = node.textContent ?? "";
      return `${origin.wikiTarget}${label ? `|${label}` : ""}]]`;
    }
    const math = node.matches(".katex") ? node.querySelector('annotation[encoding="application/x-tex"]') : null;
    if (math) return `$${math.textContent}$`;
    const target = node.dataset.target;
    if (target !== undefined) {
      const label = node.textContent ?? target;
      return `${node.classList.contains("embed") ? "!" : ""}[[${target}${label === target || label === target.split("/").at(-1) ? "" : `|${label}`}]]`;
    }
    switch (node.tagName) {
      case "B":
      case "STRONG":
        return marked(text(), "**");
      case "I":
      case "EM":
        return marked(text(), "*");
      case "S":
      case "DEL":
      case "STRIKE":
        return marked(text(), "~~");
      case "CODE": {
        const raw = node.textContent ?? "";
        const fence = "`".repeat(Math.max(0, ...[...raw.matchAll(/`+/g)].map((m) => m[0].length)) + 1);
        return `${fence}${raw.includes("`") ? " " : ""}${raw}${raw.includes("`") ? " " : ""}${fence}`;
      }
      case "MARK":
        return marked(text(), "==");
      case "BR":
        return "<br>";
      case "A":
        return `[${text()}](<${(node.getAttribute("href") ?? "").replace(/>/g, "%3E")}>)`;
      case "IMG":
        return `![${node.getAttribute("alt") ?? ""}](<${node.getAttribute("src") ?? ""}>)`;
      case "DIV":
      case "P":
        return `${node.previousSibling ? "<br>" : ""}${text()}`;
      default:
        return text();
    }
  };
  return [...cell.childNodes].map(read).join("");
}

const VOID = /^(?:br|hr|img|wbr|input|col|area|source|track|embed)$/i;

/** Splits tokens into the pieces that render as one node: an inline HTML tag pair goes with its content. */
function pieces(tokens: Token[]): Token[][] {
  const out: Token[][] = [];
  for (let i = 0; i < tokens.length; i++) {
    const open = tokens[i].type === "html" ? /^<([a-z][\w-]*)\b[^>]*?(\/?)>$/i.exec(tokens[i].raw) : null;
    if (open && !open[2] && !VOID.test(open[1])) {
      let depth = 0;
      let close = -1;
      for (let j = i; j < tokens.length && close < 0; j++) {
        if (tokens[j].type !== "html") continue;
        if (new RegExp(`^<${open[1]}\\b[^>]*>$`, "i").test(tokens[j].raw)) depth++;
        else if (new RegExp(`^</${open[1]}\\s*>$`, "i").test(tokens[j].raw) && --depth === 0) close = j;
      }
      if (close > 0) {
        out.push(tokens.slice(i, close + 1));
        i = close;
        continue;
      }
    }
    out.push([tokens[i]]);
  }
  return out;
}

const NESTED = new Set(["strong", "em", "del", "link", "highlight"]);

/** Renders `tokens` into `parent`, recording each node's Markdown in `made`. */
function build(tokens: Token[], parent: Node, made: Node[]) {
  for (const piece of pieces(tokens)) {
    const raw = piece.map((t) => t.raw).join("");
    const first = piece[0];
    const template = document.createElement("template");
    template.innerHTML = renderInlineTokens(piece);
    const nodes = [...template.content.childNodes];
    const el = nodes.length === 1 && nodes[0] instanceof HTMLElement ? nodes[0] : null;
    let node: Node;
    if (el && piece.length > 1 && el.tagName.toLowerCase() === /^<([\w-]+)/.exec(first.raw)?.[1].toLowerCase()) {
      // An inline HTML element: its children are Markdown of their own.
      el.replaceChildren();
      build(piece.slice(1, -1), el, made);
      origins.set(el, { raw, open: first.raw, close: piece.at(-1)!.raw });
      node = el;
    } else if (el && piece.length === 1 && NESTED.has(first.type) && "tokens" in first && first.tokens) {
      const inner = (first as Token & { text: string }).text;
      const at = first.type === "link" ? 1 : (raw.length - inner.length) / 2;
      if (raw.slice(at, at + inner.length) === inner) {
        el.replaceChildren();
        build(first.tokens, el, made);
        origins.set(el, { raw, open: raw.slice(0, at), close: raw.slice(at + inner.length) });
      } else origins.set(el, { raw });
      node = el;
    } else if (nodes.length === 1) {
      node = nodes[0];
      const origin: Origin = { raw };
      if (first.type === "wikiLink") origin.wikiTarget = raw.slice(0, -2).replace(/\|[\s\S]*$/, "");
      if (first.type === "mathInline" && el) {
        // Formulas can't be edited in place; they keep their source while text around them changes.
        el.dataset.markdownSource = raw;
        el.contentEditable = "false";
      }
      origins.set(node, origin);
    } else {
      // Renders to nothing (or to several nodes): a marker keeps its Markdown in place.
      if (nodes.length) {
        const span = document.createElement("span");
        span.append(template.content);
        node = span;
      } else node = document.createComment("");
      origins.set(node, { raw });
    }
    parent.appendChild(node);
    made.push(node);
  }
}

/** Renders a cell's Markdown, remembering each node's source so edits keep the rest of the cell. */
export function renderCellMarkdown(cell: HTMLElement, source: string) {
  const made: Node[] = [];
  const fragment = document.createDocumentFragment();
  build(inlineTokens(source), fragment, made);
  cell.replaceChildren(fragment);
  for (const node of made) {
    const origin = origins.get(node);
    // A comment marker never changes; everything else is compared with how it was rendered.
    if (origin && node.nodeType !== Node.COMMENT_NODE) origin.seen = snapshot(node);
  }
}
