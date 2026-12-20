// A card's Markdown text (shown, or edited in place) and a timing diagram's lanes.

import {
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
} from "react";
import { useWorkspace } from "../../../state/workspace";
import type { Entry } from "../../../ipc/types";
import { linkEntries, useVault } from "../../../state/vault";
import { jumpToPdfSubpath } from "../../pdfJump";
import { resolveLink } from "../../../links";
import { offerIfAmbiguous } from "../../../linkChoices";
import { handleRenderedLinkClick, renderMarkdown } from "../../../markdown";
import { renderBlocksIn } from "../../../editor/blocks";
import { useDark } from "../../../theme";
import { timingSvg } from "../../../diagrams/timing";
import { clickableTasks, toggleTaskAt, useFollowText } from "../cardText";
import { CardActions } from "./CardActions";
import { t } from "../../../i18n";

/**
 * The height card `id` needs to show its text exactly (larger or smaller than now), from the page,
 * or null when it isn't shown. In a shape the text has only part of the card, so the change is scaled.
 */
export function heightForText(host: HTMLElement | null, id: string): number | null {
  const card = host?.querySelector<HTMLElement>(`.react-flow__node[data-id="${CSS.escape(id)}"]`);
  const box = card?.querySelector<HTMLElement>(".canvas-text");
  const content = box?.firstElementChild as HTMLElement | null | undefined;
  if (!card || !box || !content || box.clientHeight === 0) return null;
  const style = getComputedStyle(box);
  const room = box.clientHeight - Number.parseFloat(style.paddingTop) - Number.parseFloat(style.paddingBottom);
  const scale = Math.max(1, card.offsetHeight / box.clientHeight);
  return Math.ceil((card.offsetHeight + (content.offsetHeight - room) * scale) / 4) * 4;
}

export function useLinkClicks(canvasPath: string) {
  return (e: ReactMouseEvent) => {
    const handled = handleRenderedLinkClick(e, {
      resolve: (target, markdown) => resolveLink(target, useVault.getState().entries, canvasPath, [], markdown),
      openNote: (path, newTab, subpath) =>
        useWorkspace
          .getState()
          .open(path, { newTab })
          .then(() => jumpToPdfSubpath(path, subpath)),
      onOpen: (target, markdown, path, newTab) => offerIfAmbiguous(target, markdown, canvasPath, path, newTab),
    });
    if (handled) e.stopPropagation();
  };
}

/**
 * Renders the diagram blocks (Mermaid, Graphviz, Vega-Lite, math) inside static Markdown HTML. The
 * returned `key` changes with the theme, which remounts the element so diagrams redraw in its colours.
 */
export function useRenderedBlocks(html: string, path: string) {
  const ref = useRef<HTMLDivElement>(null);
  const dark = useDark();
  useEffect(() => {
    if (ref.current) renderBlocksIn(ref.current, path);
  }, [html, path, dark]);
  return { ref, key: dark ? "dark" : "light" };
}

/** How many rendered card texts are kept (see `cachedHtml`). */
const HTML_CACHE_SIZE = 2000;
const htmlCache = new WeakMap<Entry[], Map<string, string>>();

/**
 * A card's rendered HTML, kept for the vault files its links were resolved against: a big canvas
 * draws only the cards in view (see CanvasEditor), and a card scrolled back into view, or the same
 * text on another card, then reuses it instead of rendering its Markdown again.
 */
function cachedHtml(entries: Entry[], key: string, render: () => string): string {
  let cache = htmlCache.get(entries);
  if (!cache) {
    cache = new Map();
    htmlCache.set(entries, cache);
  }
  let html = cache.get(key);
  if (html === undefined) {
    html = render();
    // Oldest first: drop the one rendered longest ago.
    if (cache.size >= HTML_CACHE_SIZE) cache.delete(cache.keys().next().value!);
    cache.set(key, html);
  }
  return html;
}

/** The clickable checkbox an event happened on, if any (see `clickableTasks`). */
const taskBox = (target: EventTarget | null): HTMLInputElement | null =>
  target instanceof HTMLInputElement && target.dataset.task !== undefined ? target : null;

export function TextCard({
  id,
  text,
  onText,
  canvasPath,
  compartments = false,
  lineBreaks = false,
  startEditing = false,
  locked = false,
}: {
  id: string;
  text: string;
  onText(id: string, t: string): void;
  canvasPath: string;
  /** A locked card's text can't be edited. */
  locked?: boolean;
  /** UML class boxes: lines of `---` split the text into compartments (name, attributes, operations). */
  compartments?: boolean;
  /** Shape labels keep every line break, like a label rather than a paragraph. */
  lineBreaks?: boolean;
  /** A card just added: open it for typing when it has no text yet. */
  startEditing?: boolean;
}) {
  // Only a card added in this session opens for typing: an empty card loaded from the file (or
  // reloaded after a change on disk) must not take the keyboard from wherever the user is typing.
  const [editing, setEditing] = useState(startEditing && text === "" && !locked);
  const ref = useRef<HTMLTextAreaElement>(null);
  const escaped = useRef(false);
  // Not redrawn when a save changes a file's size or time (every card on the canvas would be).
  const entries = useVault((s) => linkEntries(s.entries));
  const html = useMemo(() => {
    if (editing) return "";
    return cachedHtml(entries, `${canvasPath}\0${Number(compartments)}${Number(lineBreaks)}\0${text}`, () => {
      const render = (t: string) => renderMarkdown(t, (target) => resolveLink(target, entries, canvasPath), lineBreaks);
      // Checkboxes can be ticked (class boxes split their text, so theirs stay as drawn).
      if (!compartments) return clickableTasks(render(text));
      return text
        .split(/^[ \t]*-{3,}[ \t]*$/m)
        .map((part) => `<div class="compartment">${render(part.trim())}</div>`)
        .join("");
    });
  }, [editing, text, entries, canvasPath, compartments, lineBreaks]);
  const onLinkClick = useLinkClicks(canvasPath);
  const actions = useContext(CardActions);
  /** A ticked or cleared checkbox changes the card's text, as one step (also on locked cards). */
  const onClick = (e: ReactMouseEvent) => {
    const box = taskBox(e.target);
    if (!box) {
      onLinkClick(e);
      return;
    }
    // The text redraws the box; until then it keeps its state.
    e.preventDefault();
    e.stopPropagation();
    const next = toggleTaskAt(text, Number(box.dataset.task));
    if (next !== null) actions?.setText(id, next);
  };
  const body = useRenderedBlocks(html, canvasPath);
  useEffect(() => {
    if (editing) ref.current?.focus();
  }, [editing]);
  // Text taller than the card: ask the editor to grow the card (it decides whether it may).
  const shownRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = shownRef.current;
    if (editing || !el || !actions || locked) return;
    // The height the card needs for its text, larger or smaller than now. In a shape the text has
    // only part of the card (a diamond's middle), so the editor grows it in a few steps.
    const check = () => {
      const card = el.closest<HTMLElement>(".react-flow__node");
      const content = el.firstElementChild as HTMLElement | null;
      if (!card || !content || el.clientHeight === 0) return;
      const style = getComputedStyle(el);
      const room = el.clientHeight - Number.parseFloat(style.paddingTop) - Number.parseFloat(style.paddingBottom);
      const delta = content.offsetHeight - room;
      if (Math.abs(delta) >= 4) actions.onOverflow(id, card.offsetHeight + delta);
    };
    check();
    const observer = new ResizeObserver(check);
    observer.observe(el);
    return () => observer.disconnect();
  }, [editing, html, actions, locked, id]);
  useFollowText(ref, text);
  if (editing) {
    return (
      <textarea
        ref={ref}
        className="canvas-text-edit nodrag nowheel"
        defaultValue={text}
        placeholder={t("Write Markdown…")}
        // Every keystroke goes to the file's buffer, so it autosaves and a change on disk meanwhile
        // asks what to keep instead of replacing what was typed.
        onInput={(e) => onText(id, e.currentTarget.value)}
        onBlur={(e) => {
          setEditing(false);
          // Done typing (Esc, or the window lost the focus): the keyboard goes back to the card, so
          // Tab and Enter add the next card of a mind map. A click elsewhere keeps its own focus.
          if (escaped.current || e.relatedTarget === null) {
            const card = e.currentTarget.closest<HTMLElement>(".react-flow__node");
            if (escaped.current || document.hasFocus())
              requestAnimationFrame(() => card?.focus({ preventScroll: true }));
          }
          escaped.current = false;
        }}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === "Escape") {
            escaped.current = true;
            (e.target as HTMLTextAreaElement).blur();
          }
        }}
      />
    );
  }
  return (
    // biome-ignore lint/a11y/noNoninteractiveElementInteractions: a11y baseline
    // biome-ignore lint/a11y/noStaticElementInteractions: a11y baseline
    // biome-ignore lint/a11y/useKeyWithClickEvents: a11y baseline
    <div
      ref={shownRef}
      className="canvas-text md-render nowheel"
      onDoubleClick={(e) => {
        // Ticking a box quickly twice isn't a double-click to edit.
        if (!locked && !taskBox(e.target)) setEditing(true);
      }}
      onClick={onClick}
    >
      {text ? (
        <div
          key={body.key}
          ref={body.ref}
          // biome-ignore lint/security/noDangerouslySetInnerHtml: renderMarkdown output, sanitized by DOMPurify
          dangerouslySetInnerHTML={{ __html: html }}
        />
      ) : (
        <span className="canvas-placeholder">{locked ? "" : t("Double-click to write")}</span>
      )}
    </div>
  );
}

/** A timing diagram: lanes drawn from the card's text; double-click to edit the lanes. */
export function TimingCard({
  id,
  text,
  width,
  height,
  stroke,
  onText,
  locked = false,
}: {
  id: string;
  text: string;
  width: number;
  height: number;
  stroke: string | undefined;
  onText(id: string, t: string): void;
  locked?: boolean;
}) {
  const [editing, setEditing] = useState(false);
  const box = useRef<HTMLTextAreaElement>(null);
  useFollowText(box, text);
  const svg = useMemo(
    () =>
      timingSvg(text, 0, 0, width, height, {
        stroke: stroke ?? "var(--fg)",
        fg: "var(--fg)",
        muted: "var(--muted)",
        grid: "var(--border)",
      }),
    [text, width, height, stroke],
  );
  if (editing) {
    return (
      <textarea
        ref={box}
        autoFocus
        className="canvas-text-edit timing-edit nodrag nowheel"
        defaultValue={text}
        placeholder={t("Title\nDoor: Closed@0 Open@5 Closed@12\ntime: 0..20 s")}
        onInput={(e) => onText(id, e.currentTarget.value)}
        onBlur={() => setEditing(false)}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === "Escape") (e.target as HTMLTextAreaElement).blur();
        }}
      />
    );
  }
  return (
    // biome-ignore lint/a11y/noNoninteractiveElementInteractions: a11y baseline
    <svg
      className="timing-svg"
      viewBox={`0 0 ${width} ${height}`}
      onDoubleClick={() => {
        if (!locked) setEditing(true);
      }}
      // biome-ignore lint/security/noDangerouslySetInnerHtml: timingSvg escapes every label it draws
      dangerouslySetInnerHTML={{ __html: svg }}
    />
  );
}
