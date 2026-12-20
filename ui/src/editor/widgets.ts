import { type EditorView, WidgetType } from "@codemirror/view";
import { createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { cacheGet, cacheSet, renderMath } from "./render";
import { handleRenderedLinkClick } from "../markdown";
import { splitFrontmatter } from "../markdownSource";
import { sanitizeSvg } from "../sanitizeSvg";
import { editorScope, editorButton } from "./designSystemDom";
import "./editorControls.css";
import { isDark, isHighContrast } from "../theme";
import type { EditorContext } from "./context";
import { imageWithWidth } from "./imageResize";
import { imageMenu } from "./imageMenu";

import { blockRenderers, showRenderError as showError } from "./blocks";
import { errorMessage } from "../ipc/types";
import { diagramKind } from "../diagrams/mermaidToCanvas";
import { CHECKBOX_RE } from "../taskMarks";
import { t, tc } from "../i18n";
export { splitRow } from "./tableEdit";

/** Moves the cursor to `pos` so the source is revealed for editing. */
function revealOnClick(dom: HTMLElement, view: EditorView, pos: () => number) {
  dom.addEventListener("mousedown", (e) => {
    if ((e.target as HTMLElement).closest("a, input, button, .cm-link, .cm-wikilink")) return;
    e.preventDefault();
    view.dispatch({ selection: { anchor: pos() } });
    view.focus();
  });
}

/**
 * Where `text` sits now: `offset` from the widget's current position, if the document there still holds
 * it. Widgets work out positions when they're used, not when they're drawn: an edit above shifts them,
 * and keeping them in the widget's identity would redraw it (an image reload, a query) on every keystroke.
 */
export function liveSource(view: EditorView, dom: HTMLElement, offset: number, text: string) {
  let at: number;
  try {
    at = view.posAtDOM(dom);
  } catch {
    return null;
  }
  const from = at + offset;
  const to = from + text.length;
  if (from < 0 || to > view.state.doc.length || view.state.doc.sliceString(from, to) !== text) return null;
  return { from, to, text };
}

/** The last drawing that rendered without error, per block being edited (`path:line`). */
const lastGood = new Map<string, string>();

export class RenderedBlockWidget extends WidgetType {
  constructor(
    readonly lang: string,
    readonly source: string,
    readonly ctx: EditorContext,
    // Diagrams bake the theme into their SVG, so a theme change must produce an unequal widget.
    readonly dark = isDark(),
    /** Set while the block's source is being edited: this is the live preview under it. */
    readonly previewKey?: string,
    /**
     * Where a rendered fenced block's body (`source`) starts, relative to the widget's position; lets
     * interactive renderers update their source.
     */
    readonly sourceOffset?: number,
  ) {
    super();
  }
  /** High contrast redraws diagrams with its own colours, like a scheme change. */
  readonly highContrast = isHighContrast();
  eq(o: RenderedBlockWidget) {
    return (
      o.lang === this.lang &&
      o.source === this.source &&
      o.dark === this.dark &&
      o.highContrast === this.highContrast &&
      o.previewKey === this.previewKey &&
      o.sourceOffset === this.sourceOffset
    );
  }
  toDOM(view: EditorView) {
    const el = document.createElement("div");
    el.className = `cm-rendered-block cm-lang-${this.lang}${this.previewKey ? " cm-block-preview" : ""}`;
    // Links drawn by a renderer (query tables, Graphviz `URL`s): the editor ignores events inside
    // widgets, so open them here, never in the window.
    el.addEventListener("click", (e) => {
      // A Markdown link opens as one (relative to the note, `#` kept in names), like the editor's own.
      let markdownLink = false;
      const linked = handleRenderedLinkClick(e, {
        resolve: (target, markdown) => {
          markdownLink = markdown;
          return target;
        },
        openNote: (target, newTab, subpath) => this.ctx.openLink(target, newTab, markdownLink, subpath),
      });
      if (linked) e.stopPropagation();
    });
    const r = blockRenderers.get(this.lang);
    const key = this.previewKey;
    const failed = (e: unknown) => {
      const good = key && cacheGet(lastGood, key);
      if (!good) return showError(el, e);
      // Keep the last good drawing, with the error under it, instead of a blank box while typing.
      el.innerHTML = good;
      const note = document.createElement("div");
      note.className = "cm-render-error";
      note.textContent = errorMessage(e);
      el.appendChild(note);
    };
    const succeeded = () => {
      if (key) cacheSet(lastGood, key, el.innerHTML);
      // Added after rendering: the renderer replaces the block's content when the drawing arrives.
      else this.addOpenAsDiagram(el);
    };
    try {
      const offset = this.sourceOffset;
      const replaceSource =
        offset === undefined
          ? undefined
          : (source: string) => {
              const range = liveSource(view, el, offset, this.source);
              if (range) view.dispatch({ changes: { from: range.from, to: range.to, insert: source } });
            };
      const out = r?.(this.source, el, { ...this.ctx, replaceSource });
      if (out instanceof Promise) out.then(succeeded, failed);
      else succeeded();
    } catch (e) {
      failed(e);
    }
    if (key) return el;
    revealOnClick(el, view, () => view.posAtDOM(el));
    return el;
  }
  /** "Open as diagram" on a rendered Mermaid flowchart, state or class diagram. */
  private addOpenAsDiagram(el: HTMLElement) {
    if (this.lang !== "mermaid" || !this.ctx.openAsDiagram || !diagramKind(this.source)) return;
    const actions = editorScope(document.createElement("span"));
    actions.classList.add("editor-block-actions");
    const open = editorButton(document.createElement("button"));
    open.classList.add("block-action");
    open.textContent = t("Open as diagram");
    open.title = t("Make an editable canvas from this diagram, next to the note");
    open.addEventListener("click", (e) => {
      e.stopPropagation();
      this.ctx.openAsDiagram!(this.source);
    });
    actions.append(open);
    el.appendChild(actions);
  }
  get estimatedHeight() {
    return 120;
  }
  ignoreEvent() {
    return true;
  }
}

export class MathWidget extends WidgetType {
  constructor(
    readonly source: string,
    readonly display: boolean,
  ) {
    super();
  }
  eq(o: MathWidget) {
    return o.source === this.source && o.display === this.display;
  }
  toDOM(view: EditorView) {
    const el = document.createElement(this.display ? "div" : "span");
    el.className = this.display ? "cm-math-block" : "cm-math";
    el.innerHTML = renderMath(this.source, this.display);
    revealOnClick(el, view, () => view.posAtDOM(el) + (this.display ? 2 : 1));
    return el;
  }
  ignoreEvent() {
    return true;
  }
}

export class LinkWidget extends WidgetType {
  constructor(
    readonly label: string,
    readonly target: string,
    readonly resolved: boolean,
  ) {
    super();
  }
  eq(o: LinkWidget) {
    return o.label === this.label && o.target === this.target && o.resolved === this.resolved;
  }
  toDOM() {
    const el = document.createElement("span");
    el.className = this.resolved ? "cm-wikilink" : "cm-wikilink unresolved";
    el.textContent = this.label;
    el.dataset.target = this.target;
    el.title = this.resolved ? this.target : t("{target} (not created yet — click to create)", { target: this.target });
    return el;
  }
  ignoreEvent() {
    return false;
  }
}

/** The image (by position) whose resize handle had focus when its width was written. */
const resizeFocus = new WeakMap<EditorView, number>();

export class ImageWidget extends WidgetType {
  constructor(
    readonly path: string | null,
    readonly alt: string,
    readonly width: number | null,
    readonly ctx: EditorContext,
    readonly remote: string | null = null,
    readonly source?: { from: number; to: number; text: string },
  ) {
    super();
  }
  eq(o: ImageWidget) {
    return (
      o.path === this.path &&
      o.alt === this.alt &&
      o.width === this.width &&
      o.remote === this.remote &&
      o.source?.text === this.source?.text
    );
  }
  toDOM(view: EditorView) {
    const wrap = document.createElement("span");
    wrap.className = "cm-embed-image";
    let resetSize: (() => void) | undefined;
    if (this.remote && /^data:image\//i.test(this.remote)) {
      // An image inlined in the note (imported from another tool): no network needed.
      const img = document.createElement("img");
      img.alt = this.alt;
      if (this.width) img.width = this.width;
      img.src = this.remote;
      wrap.appendChild(img);
    } else if (this.remote) {
      wrap.classList.add("cm-embed-missing");
      const shown = this.remote.length > 80 ? `${this.remote.slice(0, 80)}…` : this.remote;
      wrap.textContent = t("Remote image not loaded (offline mode): {shown}", { shown });
      wrap.title = this.remote.length > 2000 ? "" : this.remote;
    } else if (!this.path) {
      wrap.classList.add("cm-embed-missing");
      wrap.textContent = t("Missing file: {alt}", { alt: this.alt });
    } else {
      const img = document.createElement("img");
      img.alt = this.alt;
      if (this.width) img.width = this.width;
      void this.ctx.fileUrl(this.path).then((u) => (img.src = u));
      wrap.appendChild(img);
      if (this.source && !view.state.readOnly) {
        const text = this.source.text;
        // Resizing redraws the image (its text changed): the new drawing takes the keyboard focus back.
        if (resizeFocus.get(view) === this.source.from) {
          resizeFocus.delete(view);
          queueMicrotask(() => wrap.querySelector<HTMLElement>(".image-resize")?.focus());
        }
        const handle = document.createElement("button");
        handle.type = "button";
        handle.className = "image-resize";
        handle.setAttribute("aria-label", t("Resize image {alt}", { alt: this.alt }));
        handle.title = t("Drag to resize · Arrow keys adjust · Home or double-click resets size");
        let drag: { x: number; width: number; next: number; scale: number; doc: typeof view.state.doc } | null = null;
        const renderedWidth = () => img.offsetWidth || this.width || img.naturalWidth || 300;
        const clamp = (width: number) => Math.round(Math.max(48, Math.min(width, view.contentDOM.clientWidth || 2000)));
        const restore = () => {
          if (this.width) img.width = this.width;
          else img.removeAttribute("width");
          wrap.classList.remove("resizing");
        };
        const commit = (width: number | null) => {
          const source = liveSource(view, wrap, 0, text);
          if (view.state.readOnly || !source) return;
          const insert = imageWithWidth(source.text, width);
          if (insert !== source.text) {
            // Set before dispatching: the view draws the resized image during the dispatch.
            resizeFocus.set(view, source.from);
            view.dispatch({ changes: { from: source.from, to: source.to, insert }, userEvent: "input.resize" });
            queueMicrotask(() => resizeFocus.delete(view));
          }
        };
        if (this.width) resetSize = () => commit(null);
        handle.addEventListener("pointerdown", (event) => {
          if (event.button !== 0) return;
          event.preventDefault();
          event.stopPropagation();
          handle.focus();
          const width = renderedWidth();
          const scale = view.contentDOM.getBoundingClientRect().width / view.contentDOM.offsetWidth || 1;
          drag = { x: event.clientX, width, next: width, scale, doc: view.state.doc };
          wrap.classList.add("resizing");
          handle.setPointerCapture(event.pointerId);
        });
        handle.addEventListener("pointermove", (event) => {
          if (!drag) return;
          drag.next = clamp(drag.width + (event.clientX - drag.x) / drag.scale);
          img.width = drag.next;
          handle.title = t("{next} px", { next: drag.next });
          view.requestMeasure();
        });
        handle.addEventListener("pointerup", () => {
          const finished = drag;
          drag = null;
          restore();
          if (finished && finished.doc === view.state.doc && Math.abs(finished.next - finished.width) >= 1)
            commit(finished.next);
        });
        const cancel = () => {
          drag = null;
          restore();
        };
        handle.addEventListener("pointercancel", cancel);
        handle.addEventListener("lostpointercapture", cancel);
        handle.addEventListener("mousedown", (event) => event.stopPropagation());
        handle.addEventListener("dblclick", (event) => {
          event.preventDefault();
          commit(null);
        });
        handle.addEventListener("keydown", (event) => {
          if (event.key === "Escape") {
            event.preventDefault();
            cancel();
            view.focus();
            return;
          }
          if (!["ArrowLeft", "ArrowRight", "Home"].includes(event.key)) return;
          event.preventDefault();
          event.stopPropagation();
          commit(
            event.key === "Home"
              ? null
              : clamp(renderedWidth() + (event.key === "ArrowRight" ? 1 : -1) * (event.shiftKey ? 40 : 10)),
          );
        });
        wrap.appendChild(handle);
      }
    }
    const text = this.source?.text;
    imageMenu(
      wrap,
      view,
      this.ctx,
      this.path,
      text === undefined ? undefined : () => liveSource(view, wrap, 0, text),
      resetSize,
    );
    return wrap;
  }
  ignoreEvent() {
    return true;
  }
}

/** The players of embedded media, by placeholder: stops each when its embed goes away. */
const mediaCleanups = new WeakMap<HTMLElement, () => void>();

/**
 * `![[clip.mp4]]`, `![[voice.m4a|300]]` or `![](clip.mov)` in a note: a placeholder that becomes a
 * player (in a lazily loaded chunk) once it comes near the screen, so a note with many clips doesn't
 * open a media pipeline for each.
 */
export class MediaWidget extends WidgetType {
  constructor(
    readonly path: string | null,
    readonly name: string,
    readonly kind: "audio" | "video",
    readonly width: number | null,
    readonly ctx: EditorContext,
    readonly remote: string | null = null,
  ) {
    super();
  }
  eq(o: MediaWidget) {
    return (
      o.path === this.path &&
      o.name === this.name &&
      o.kind === this.kind &&
      o.width === this.width &&
      o.remote === this.remote
    );
  }
  toDOM() {
    const el = document.createElement("div");
    el.className = `cm-embed-media cm-embed-media--${this.kind}`;
    if (this.remote || !this.path) {
      // Like images: nothing from the internet is loaded into a note.
      el.classList.add("cm-embed-missing");
      const shown = this.remote && this.remote.length > 80 ? `${this.remote.slice(0, 80)}…` : this.remote;
      el.textContent = this.remote
        ? this.kind === "video"
          ? t("Remote video not loaded (offline mode): {shown}", { shown })
          : t("Remote audio not loaded (offline mode): {shown}", { shown })
        : t("Missing file: {name}", { name: this.name });
      return el;
    }
    el.textContent = this.name;
    el.style.minHeight = this.kind === "video" ? "120px" : "40px";
    const { path, name, kind, width, ctx } = this;
    let cleanup: (() => void) | null = null;
    let gone = false;
    const mount = () =>
      void import("./mediaEmbed").then(({ mountMediaEmbed }) => {
        if (!gone) cleanup = mountMediaEmbed(el, { path, name, kind, width, ctx });
      });
    const observer =
      typeof IntersectionObserver === "undefined"
        ? null
        : new IntersectionObserver(
            (entries) => {
              if (!entries.some((e) => e.isIntersecting)) return;
              observer?.disconnect();
              mount();
            },
            { rootMargin: "300px 0px" },
          );
    if (observer) observer.observe(el);
    else mount();
    mediaCleanups.set(el, () => {
      gone = true;
      observer?.disconnect();
      cleanup?.();
    });
    return el;
  }
  destroy(dom: HTMLElement) {
    mediaCleanups.get(dom)?.();
  }
  get estimatedHeight() {
    return this.kind === "video" ? 240 : 48;
  }
  ignoreEvent() {
    return true;
  }
}

export class NoteEmbedWidget extends WidgetType {
  constructor(
    readonly path: string | null,
    readonly target: string,
    readonly ctx: EditorContext,
  ) {
    super();
  }
  eq(o: NoteEmbedWidget) {
    return o.path === this.path && o.target === this.target;
  }
  toDOM(view: EditorView) {
    const el = document.createElement("div");
    el.className = "cm-embed-note";
    const head = document.createElement("div");
    head.className = `cm-embed-note-title cm-wikilink${this.path ? "" : " unresolved"}`;
    head.textContent = this.target;
    head.dataset.target = this.target;
    el.appendChild(head);
    const body = document.createElement("div");
    body.className = "cm-embed-note-body";
    el.appendChild(body);
    if (this.path) {
      void this.ctx.readText(this.path).then(
        (t) => (body.textContent = stripFrontmatter(t).split("\n").slice(0, 16).join("\n").trim()),
        (e) => showError(body, e),
      );
    } else {
      body.textContent = t("This note doesn't exist yet.");
    }
    revealOnClick(el, view, () => view.posAtDOM(el));
    return el;
  }
  ignoreEvent() {
    return false;
  }
}

/** `![[Diagram.canvas]]` in a note: the canvas drawn as a picture; click it to open the canvas. */
/** Fewer than other drawings: the key holds the canvas file's whole text. */
const CANVAS_EMBED_CACHE_SIZE = 20;
/** Drawn canvas embeds by theme and canvas text: the drawing depends on nothing else. */
const canvasEmbeds = new Map<string, string>();

export class CanvasEmbedWidget extends WidgetType {
  constructor(
    readonly path: string,
    readonly target: string,
    readonly ctx: EditorContext,
    readonly dark = isDark(),
  ) {
    super();
  }
  readonly highContrast = isHighContrast();
  eq(o: CanvasEmbedWidget) {
    return o.path === this.path && o.dark === this.dark && o.highContrast === this.highContrast;
  }
  toDOM() {
    const el = document.createElement("div");
    el.className = "cm-embed-canvas";
    el.title = t("Open {target}", { target: this.target });
    el.dataset.target = this.target;
    void Promise.all([
      this.ctx.readText(this.path),
      import("../viewers/canvas/jsonCanvas"),
      import("../diagrams/canvasToSvg"),
    ]).then(
      ([text, { parseCanvas }, { canvasToSvg }]) => {
        // Scrolling away and back rebuilds the widget: the same canvas isn't drawn again.
        const key = `${this.dark}\n${this.highContrast}\n${text}`;
        let svg = cacheGet(canvasEmbeds, key, CANVAS_EMBED_CACHE_SIZE);
        if (svg === undefined) {
          svg = sanitizeSvg(canvasToSvg(parseCanvas(text), this.dark, this.highContrast));
          cacheSet(canvasEmbeds, key, svg, CANVAS_EMBED_CACHE_SIZE);
        }
        el.innerHTML = svg;
      },
      (e) => showError(el, e),
    );
    el.addEventListener("mousedown", (e) => {
      e.preventDefault();
      this.ctx.openLink(this.target, e.metaKey);
    });
    return el;
  }
  get estimatedHeight() {
    return 240;
  }
  ignoreEvent() {
    return true;
  }
}

export function stripFrontmatter(text: string): string {
  return splitFrontmatter(text)?.body ?? text;
}

/** A nested ordered list's number shown as an outline number ("2.1."); the Markdown keeps "1.". */
export class OutlineNumberWidget extends WidgetType {
  constructor(readonly label: string) {
    super();
  }
  eq(o: OutlineNumberWidget) {
    return o.label === this.label;
  }
  toDOM() {
    const el = document.createElement("span");
    el.className = "cm-outline-number";
    el.textContent = this.label;
    return el;
  }
}

/** Bullets change with depth, like Confluence: •, ◦, ▪, then again. */
export const BULLETS = ["•", "◦", "▪"];

export class BulletWidget extends WidgetType {
  constructor(readonly depth = 0) {
    super();
  }
  eq(other: BulletWidget) {
    return other.depth === this.depth;
  }
  toDOM() {
    const el = document.createElement("span");
    el.className = "cm-bullet";
    el.textContent = BULLETS[this.depth % BULLETS.length];
    return el;
  }
}

export class CheckboxWidget extends WidgetType {
  /** `text` is the task's own text, so the box is named "Done: <task>" rather than one of many "Done". */
  constructor(
    readonly checked: boolean,
    readonly text = "",
  ) {
    super();
  }
  eq(o: CheckboxWidget) {
    return o.checked === this.checked && o.text === this.text;
  }
  get label() {
    return this.text ? t("Done: {task}", { task: this.text }) : tc("task checkbox, a task without text", "Done");
  }
  /** Typing in the task keeps its box and renames it; a box whose state changed is drawn again. */
  updateDOM(dom: HTMLElement) {
    if (!(dom instanceof HTMLInputElement) || dom.checked !== this.checked) return false;
    dom.setAttribute("aria-label", this.label);
    return true;
  }
  toDOM(view: EditorView) {
    const box = document.createElement("input");
    box.type = "checkbox";
    box.className = "cm-task";
    box.checked = this.checked;
    box.setAttribute("aria-label", this.label);
    box.addEventListener("mousedown", (e) => e.preventDefault());
    box.addEventListener("click", (e) => {
      e.preventDefault();
      // The task marker's position now, not when the box was drawn: edits above move it.
      const from = view.posAtDOM(box);
      if (CHECKBOX_RE.test(view.state.sliceDoc(from, from + 3)))
        view.dispatch({ changes: { from: from + 1, to: from + 2, insert: this.checked ? " " : "x" } });
    });
    return box;
  }
  ignoreEvent() {
    return true;
  }
}

export class RuleWidget extends WidgetType {
  eq() {
    return true;
  }
  toDOM() {
    const el = document.createElement("span");
    el.className = "cm-hr";
    return el;
  }
}

/** A panel's `[!type]` marker, shown as its icon (and its default title when it has none). */
export class CalloutMarkerWidget extends WidgetType {
  constructor(
    readonly kind: string,
    readonly icon: string,
    readonly label: string,
    readonly defaultTitle: string,
  ) {
    super();
  }
  eq(other: CalloutMarkerWidget) {
    return (
      other.kind === this.kind &&
      other.icon === this.icon &&
      other.label === this.label &&
      other.defaultTitle === this.defaultTitle
    );
  }
  toDOM() {
    const el = document.createElement("span");
    el.className = "cm-callout-marker";
    const icon = document.createElement("span");
    icon.className = "cm-callout-icon";
    icon.textContent = this.icon;
    icon.setAttribute("role", "img");
    icon.setAttribute("aria-label", this.label);
    el.append(icon);
    if (this.defaultTitle) {
      const title = document.createElement("span");
      title.className = "cm-callout-default-title";
      title.textContent = this.defaultTitle;
      el.append(title);
    }
    return el;
  }
}

export { TableWidget } from "./TableWidget";

/** Hosts a React component inside the editor (PDF pages, canvases…). */
export class ReactWidget extends WidgetType {
  private roots = new WeakMap<HTMLElement, Root>();
  constructor(
    readonly key: string,
    readonly render: () => ReactElement,
    readonly className: string,
  ) {
    super();
  }
  eq(o: ReactWidget) {
    return o.key === this.key;
  }
  toDOM(view: EditorView) {
    const el = document.createElement("div");
    el.className = this.className;
    const root = createRoot(el);
    root.render(this.render());
    this.roots.set(el, root);
    revealOnClick(el, view, () => view.posAtDOM(el));
    return el;
  }
  destroy(dom: HTMLElement) {
    const root = this.roots.get(dom);
    if (root) setTimeout(() => root.unmount());
  }
  ignoreEvent() {
    return true;
  }
}

export { createElement };
