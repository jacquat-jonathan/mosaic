// Export a note as one standalone HTML file (diagrams drawn, images and canvases embedded, math as
// MathML, so it opens anywhere without Mosaic or the network), or print it ("Save as PDF").

import { openDismissLayer } from "../design-system/dismiss";
import { api, fileUrl } from "../ipc/api";
import { errorMessage } from "../ipc/types";
import { isMediaKind, kindOf } from "../ipc/kinds";
import { resolveLink, parseWikiLink } from "../links";
import { handleRenderedLinkClick, renderMarkdown } from "../markdown";
import { offerIfAmbiguous } from "../linkChoices";
import { decodeLinkUrl, splitFrontmatter } from "../markdownSource";
import { parse as parseYaml } from "yaml";
import { propertyText } from "./confluence";
import { sanitizeSvg } from "../sanitizeSvg";
import { renderBlocksAll } from "../editor/blocks";
import { useVault } from "../state/vault";
import { parentOf } from "../paths";
import { useWorkspace } from "../state/workspace";
import { t } from "../i18n";

const escapeHtml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** A light, readable page; KaTeX's HTML layer is hidden so browsers show its MathML (no fonts needed). */
const RULES: [selector: string, declarations: string][] = [
  [
    "body",
    'font: 16px/1.6 -apple-system, BlinkMacSystemFont, "Segoe UI", Helvetica, Arial, sans-serif; color: #1f2328; background: #fff; max-width: 760px; margin: 40px auto; padding: 0 24px',
  ],
  ["h1, h2, h3, h4", "line-height: 1.25; margin: 1.4em 0 0.5em"],
  ["h1", "font-size: 2em"],
  ["h2", "font-size: 1.5em"],
  ["h3", "font-size: 1.2em"],
  ["a, .link", "color: #2f6feb; text-decoration: none"],
  [
    "code",
    "font: 0.9em ui-monospace, SFMono-Regular, Menlo, monospace; background: #f3f4f6; padding: 0.1em 0.35em; border-radius: 4px",
  ],
  ["pre", "background: #f6f8fa; padding: 12px 16px; border-radius: 8px; overflow: auto"],
  ["pre code", "background: none; padding: 0"],
  ["blockquote", "margin: 1em 0; padding: 0 1em; color: #57606a; border-left: 3px solid #d0d7de"],
  [".callout", "margin: 1em 0; padding: 10px 14px; border-left: 3px solid #8c959f; background: #f6f8fa"],
  [".callout-info", "border-left-color: #2f6fde; background: #eef3fc"],
  [".callout-note", "border-left-color: #7a5af5; background: #f2effe"],
  [".callout-success", "border-left-color: #1f8a4c; background: #edf6f0"],
  [".callout-warning", "border-left-color: #c77d00; background: #fbf4e8"],
  [".callout-error", "border-left-color: #d64545; background: #fcefef"],
  [".callout-decision", "border-left-color: #0e8f8f; background: #ebf6f6"],
  [".callout-title", "font-weight: 600"],
  ["table", "border-collapse: collapse; margin: 1em 0"],
  ["th, td", "border: 1px solid #d0d7de; padding: 6px 12px"],
  ["img, svg", "max-width: 100%; height: auto"],
  [".md-diagram, .embed-canvas", "margin: 1em 0; text-align: center"],
  [".katex-html", "display: none"],
  [
    ".properties",
    "font-size: 0.9em; color: #57606a; border: 1px solid #d0d7de; border-radius: 8px; padding: 8px 14px; margin-bottom: 24px",
  ],
  [".properties dt", "float: left; clear: left; width: 120px; font-weight: 600"],
  [".properties dd", "margin: 0 0 0 130px"],
  [".embed-note", "border-left: 3px solid #d0d7de; padding-left: 1em; margin: 1em 0"],
  [".missing", "color: #8a8f9c; font-style: italic"],
  [".footnote-ref a, .footnote-backref", "text-decoration: none"],
  [".footnotes", "margin-top: 2em; font-size: 0.9em; color: #57606a"],
  [".footnotes hr", "border: none; border-top: 1px solid #d0d7de"],
];

/** The page's CSS for a standalone file, or scoped under `prefix` (the print preview inside the app). */
export function exportCss(prefix?: string): string {
  const scope = (sel: string) =>
    sel
      .split(",")
      .map((x) => (prefix ? (x.trim() === "body" ? prefix : `${prefix} ${x.trim()}`) : x.trim()))
      .join(", ");
  return `${prefix ? "" : ":root { color-scheme: light; }\n"}${RULES.map(([sel, decl]) => `${scope(sel)} { ${decl}; }`).join("\n")}\n@page { margin: 18mm; }\n`;
}

async function asDataUrl(path: string): Promise<string | null> {
  try {
    const url = await fileUrl(path);
    if (url.startsWith("data:")) return url;
    const blob = await (await fetch(url)).blob();
    return await new Promise((resolve) => {
      const r = new FileReader();
      r.onload = () => resolve(String(r.result));
      r.readAsDataURL(blob);
    });
  } catch {
    return null;
  }
}

/** The note's properties as a definition list, read as YAML (block lists included), like the Properties panel. */
function propertiesHtml(yaml: string): string {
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
  return `<dl class="properties">${rows.map(([k, v]) => `<dt>${escapeHtml(k)}</dt><dd>${escapeHtml(v)}</dd>`).join("")}</dl>`;
}

/** A width suffix (`300` or `300x200`) as in `![[pic.png|300]]`, or null. */
const widthOf = (alias: string | undefined) => {
  const m = alias ? /^(\d+)(?:x\d+)?$/.exec(alias.split("|").at(-1)!.trim()) : null;
  return m ? m[1] : null;
};

/**
 * The part of a note an embed shows: from the heading to the next heading of the same or a higher
 * level, or the paragraph or list item ending in `^block`. Null if it isn't there.
 */
export function embeddedPart(text: string, heading: string | null, block: string | null): string | null {
  const lines = (splitFrontmatter(text)?.body ?? text).split(/\r?\n/);
  let fence: string | null = null;
  const code = lines.map((line) => {
    const f = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
    if (f && (fence === null || (f[0] === fence[0] && f.length >= fence.length))) {
      fence = fence === null ? f : null;
      return true;
    }
    return fence !== null;
  });
  if (heading) {
    const want = heading.trim().toLowerCase();
    const at = lines.findIndex((l, i) => !code[i] && /^#{1,6}\s/.test(l) && headingText(l) === want);
    if (at < 0) return null;
    const level = /^#+/.exec(lines[at])![0].length;
    let end = at + 1;
    while (
      end < lines.length &&
      !(!code[end] && /^#{1,6}\s/.test(lines[end]) && /^#+/.exec(lines[end])![0].length <= level)
    )
      end++;
    return lines.slice(at, end).join("\n");
  }
  if (block) {
    const marker = new RegExp(`\\s\\^${block.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*$`);
    const at = lines.findIndex((l, i) => !code[i] && marker.test(l));
    if (at < 0) return null;
    let start = at;
    if (!/^\s*([-*+]|\d+[.)])\s/.test(lines[at]))
      while (start > 0 && lines[start - 1].trim() && !/^\s*([-*+]|\d+[.)]|#{1,6})\s/.test(lines[start - 1])) start--;
    return lines
      .slice(start, at + 1)
      .join("\n")
      .replace(marker, "");
  }
  return text;
}

const headingText = (line: string) =>
  line
    .replace(/^#{1,6}\s+/, "")
    .replace(/\s+#+\s*$/, "")
    .trim()
    .toLowerCase();

/** Exported pages can't sort, filter or tick: controls drawn by query blocks become plain text. */
function freezeControls(root: HTMLElement) {
  for (const block of root.querySelectorAll<HTMLElement>(".md-diagram")) {
    for (const box of block.querySelectorAll<HTMLInputElement>("input[type=checkbox]"))
      box.replaceWith(box.checked ? "☑" : "☐");
    for (const button of block.querySelectorAll("button")) {
      const span = document.createElement("span");
      span.textContent = button.textContent;
      button.replaceWith(span);
    }
    for (const control of block.querySelectorAll("input, select, textarea")) control.remove();
  }
}

/** A relative URL from note `from` to vault file `to`, as an exported page beside the note links it. */
function hrefFrom(from: string, to: string): string {
  const dir = from.split("/").slice(0, -1);
  const target = to.split("/");
  let same = 0;
  while (same < dir.length && same < target.length - 1 && dir[same] === target[same]) same++;
  return [...dir.slice(same).map(() => ".."), ...target.slice(same)].map(encodeURIComponent).join("/");
}

/** The note's body as standalone HTML (no <html> wrapper). `depth` stops embedded notes recursing. */
async function noteBody(path: string, text: string, depth = 0): Promise<string> {
  const fm = splitFrontmatter(text);
  const body = fm ? fm.body : text;
  const entries = useVault.getState().entries;
  const host = document.createElement("div");
  // Laid out off screen: Mermaid measures text while drawing.
  host.style.cssText = "position:fixed;left:-10000px;top:0;width:760px";
  // Notes for the AI are for the person and the AI working on the note, not for its readers.
  host.innerHTML = renderMarkdown(body, (t) => resolveLink(t, entries, path), false, { aiNotes: "strip" });
  document.body.appendChild(host);
  try {
    await renderBlocksAll(host, path);
    freezeControls(host);
    for (const span of [...host.querySelectorAll<HTMLElement>(".md-wikilink")]) {
      const target = span.dataset.target ?? "";
      const resolved = resolveLink(target, entries, path);
      if (!span.classList.contains("embed")) {
        span.outerHTML = `<span class="link">${escapeHtml(span.textContent ?? target)}</span>`;
        continue;
      }
      if (!resolved) {
        span.outerHTML = `<span class="missing">${escapeHtml(target)} (missing)</span>`;
        continue;
      }
      const kind = kindOf(resolved);
      if (isMediaKind(kind)) {
        // A page can't carry a clip: a link to the file beside the note, under its name.
        span.outerHTML = `<a class="md-media-link" href="${escapeHtml(hrefFrom(path, resolved))}">${escapeHtml(resolved.split("/").pop() ?? target)}</a>`;
      } else if (kind === "image") {
        const data = await asDataUrl(resolved);
        const width = widthOf(span.dataset.alias);
        span.outerHTML = data
          ? `<img src="${data}" alt="${escapeHtml(parseWikiLink(target).target)}"${width ? ` width="${width}"` : ""}>`
          : `<span class="missing">${escapeHtml(target)}</span>`;
      } else if (kind === "canvas") {
        const [{ parseCanvas }, { canvasToSvg }] = await Promise.all([
          import("../viewers/canvas/jsonCanvas"),
          import("../diagrams/canvasToSvg"),
        ]);
        span.outerHTML = `<div class="embed-canvas">${sanitizeSvg(canvasToSvg(parseCanvas((await api.read(resolved)).content ?? ""), false))}</div>`;
      } else if (kind === "markdown" && depth < 1) {
        const { heading = null, block = null } = span.dataset;
        const part = embeddedPart((await api.read(resolved)).content ?? "", heading, block);
        span.outerHTML =
          part === null
            ? `<span class="missing">${escapeHtml(`${target}#${heading ?? `^${block}`}`)} (missing)</span>`
            : `<div class="embed-note">${await noteBody(resolved, part, depth + 1)}</div>`;
      } else {
        span.outerHTML = `<span class="link">${escapeHtml(target)}</span>`;
      }
    }
    // Markdown images ![](picture.png) point at vault files: embed them too.
    for (const img of [...host.querySelectorAll<HTMLImageElement>("img")]) {
      const src = img.getAttribute("src") ?? "";
      if (/^(data:|https?:)/.test(src)) continue;
      const resolved = resolveLink(decodeLinkUrl(src), entries, path, [], true);
      const data = resolved && (await asDataUrl(resolved));
      if (data) img.src = data;
    }
    // `![alt|300](pic.png)` sets the width, as in the editor.
    for (const img of [...host.querySelectorAll<HTMLImageElement>("img[alt*='|']")]) {
      const width = widthOf(img.alt);
      if (!width) continue;
      img.alt = img.alt.slice(0, img.alt.lastIndexOf("|")).trim();
      img.setAttribute("width", width);
    }
    return (fm && depth === 0 ? propertiesHtml(fm.yaml) : "") + host.innerHTML;
  } finally {
    host.remove();
  }
}

function noteText(path: string): Promise<string> {
  const buf = useWorkspace.getState().buffers[path];
  return buf?.content != null ? Promise.resolve(buf.content) : api.read(path).then((f) => f.content ?? "");
}

const titleOf = (path: string) => path.split("/").pop()!.replace(/\.md$/i, "");

/** A complete HTML document for the note. */
export async function noteToHtml(path: string): Promise<string> {
  const body = await noteBody(path, await noteText(path));
  return `<!doctype html>\n<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(titleOf(path))}</title><style>${exportCss()}</style></head><body>${body}</body></html>\n`;
}

/** Shows why an export failed instead of letting the menu command fail silently. */
function reportExportError(message: string): null {
  useVault.getState().setError(message);
  return null;
}

/** Writes `<note>.html` next to the note (never overwriting) and opens it; null if that failed (reported). */
export async function exportNoteHtml(path: string): Promise<string | null> {
  try {
    const html = await noteToHtml(path);
    const dir = parentOf(path);
    const name = `${titleOf(path)}.html`;
    const written = await api.importFile(dir ? `${dir}/${name}` : name, new TextEncoder().encode(html));
    await useWorkspace.getState().open(written.path, { newTab: true });
    return written.path;
  } catch (error) {
    return reportExportError(t("Couldn't export the note as HTML: {error}", { error: errorMessage(error) }));
  }
}

let closePreview: (() => void) | null = null;

/**
 * A print preview of the note over the app; "Print / Save as PDF" opens the macOS print dialog.
 * Print CSS shows only the preview's page. Escape or a click on the dimmed area closes it.
 */
export async function printNote(path: string): Promise<void> {
  let body: string;
  try {
    body = await noteBody(path, await noteText(path));
  } catch (error) {
    reportExportError(t("Couldn't print the note: {error}", { error: errorMessage(error) }));
    return;
  }
  closePreview?.();
  document.querySelector(".print-root")?.remove();
  const root = document.createElement("div");
  root.className = "print-root";
  root.innerHTML = `<div class="print-toolbar"><span>${escapeHtml(titleOf(path))}</span><span class="spacer"></span><button class="secondary" data-act="close">${escapeHtml(t("Close"))}</button><button class="primary" data-act="print">${escapeHtml(t("Print / Save as PDF"))}</button></div><div class="print-page"><style>${exportCss(".print-page")}</style>${body}</div>`;
  const close = () => {
    removeLayer();
    root.remove();
    if (closePreview === close) closePreview = null;
  };
  const removeLayer = openDismissLayer({
    modal: true,
    inside: () => [root.querySelector(".print-toolbar"), root.querySelector(".print-page")],
    dismiss: close,
  });
  closePreview = close;
  root.addEventListener("click", (e) => {
    // Links in the note open in the browser, or close the preview and open the note.
    const linked = handleRenderedLinkClick(e, {
      resolve: (target, markdown) => resolveLink(target, useVault.getState().entries, path, [], markdown),
      openNote: (note, newTab) => {
        close();
        return useWorkspace.getState().open(note, { newTab });
      },
      onOpen: (target, markdown, note, newTab) => offerIfAmbiguous(target, markdown, path, note, newTab),
      onError: (err) => useVault.getState().setError(String((err as Error)?.message ?? err)),
    });
    if (linked) return;
    const act = (e.target as HTMLElement).closest<HTMLElement>("[data-act]")?.dataset.act;
    if (act === "close") close();
    if (act === "print")
      void api.printWindow().catch((err) => useVault.getState().setError(String(err?.message ?? err)));
  });
  document.body.appendChild(root);
}
