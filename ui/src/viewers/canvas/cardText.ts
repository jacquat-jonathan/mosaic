import { useLayoutEffect, type RefObject } from "react";
import type { Token, Tokens } from "marked";
import { markdownTokens, TASK_BOX_ATTR } from "../../markdown";

/**
 * Keeps a card's open text box in step with the card's text in the file. Every keystroke is sent to
 * the file as it is typed, so the box only differs from `text` when the file changed elsewhere (an
 * agent, another app, Reload): the box then takes the new text instead of writing the old one back
 * over it with the next keystroke. While the file has unsaved typing, a change on disk doesn't reach
 * the card at all; it goes to the conflict bar.
 */
export function useFollowText(ref: RefObject<HTMLTextAreaElement | null>, text: string) {
  useLayoutEffect(() => {
    const box = ref.current;
    if (box && box.value !== text) box.value = text;
  }, [ref, text]);
}

/** What may come before a list item's marker on its line: indentation, quote marks, outer list markers. */
const LINE_PREFIX = /^(?:[ \t>]|(?:[-*+]|\d{1,9}[.)])[ \t]+)*$/;
/** A task item's first line: its marker, then the box. */
const TASK_START = /^(?:[-*+]|\d{1,9}[.)])[ \t]+\[[ xX]\]/;

/**
 * Where each checkbox a card shows is in its text, in the order they are drawn: the offset of the
 * character between the brackets (" ", "x" or "X"), or null for one that can't be placed. The boxes
 * are the task items Markdown finds (the same lexer as the card's rendering); each is placed on the
 * next line of the text that holds its first line. Code blocks, HTML and math are stepped over line
 * by line, so a `- [ ]` inside a code fence is never taken for one.
 */
export function taskBoxOffsets(text: string): (number | null)[] {
  const lines: { start: number; text: string }[] = [];
  let start = 0;
  for (const line of text.split("\n")) {
    lines.push({ start, text: line.replace(/\r$/, "") });
    start += line.length + 1;
  }
  let cursor = 0;
  /** The next line (from the cursor) that ends with `want` after only a prefix; moves past it. */
  const find = (want: string): { line: (typeof lines)[number]; prefix: number } | null => {
    for (let i = cursor; i < lines.length; i++) {
      const line = lines[i].text;
      if (!line.endsWith(want)) continue;
      const prefix = line.length - want.length;
      if (!LINE_PREFIX.test(line.slice(0, prefix))) continue;
      cursor = i + 1;
      return { line: lines[i], prefix };
    }
    return null;
  };
  const out: (number | null)[] = [];
  const walk = (tokens: readonly Token[]) => {
    for (const t of tokens) {
      if (t.type === "list") walk((t as Tokens.List).items);
      else if (t.type === "list_item") {
        const item = t as Tokens.ListItem;
        if (item.task) {
          const first = item.raw.split("\n", 1)[0].replace(/\r$/, "").trimStart();
          const box = TASK_START.exec(first);
          const at = box ? find(first) : null;
          out.push(at && box ? at.line.start + at.prefix + box[0].length - 2 : null);
        }
        walk(item.tokens);
      } else if (t.type === "blockquote") walk((t as Tokens.Blockquote).tokens);
      else if (t.type === "code" || t.type === "html" || t.type === "mathBlock")
        for (const line of t.raw.split("\n")) {
          const want = line.replace(/\r$/, "").trimStart();
          if (want) find(want);
        }
    }
  };
  walk(markdownTokens(text));
  return out;
}

/** `text` with checkbox `index` (in drawing order) ticked or cleared, or null when it can't be found. */
export function toggleTaskAt(text: string, index: number): string | null {
  const at = taskBoxOffsets(text)[index];
  if (at === null || at === undefined) return null;
  return text.slice(0, at) + (text[at] === " " ? "x" : " ") + text.slice(at + 1);
}

/** A task item's box as `renderMarkdown` draws it (see `TASK_BOX_ATTR`). */
const TASK_BOX = new RegExp(`\\s${TASK_BOX_ATTR}(?:="[^"]*")?(?=[\\s/]|$)`);

/**
 * A card's rendered Markdown with its checkboxes made clickable: enabled, numbered in drawing order
 * (`data-task`, the order of `taskBoxOffsets`) and kept from dragging the card. Only the boxes of
 * task items count: a checkbox written as HTML in the card stays as it is and doesn't shift the
 * numbers. Only canvas cards do this; notes' rendered views keep their boxes read-only.
 */
export function clickableTasks(html: string): string {
  let n = 0;
  return html.replace(/<input\b([^>]*)>/g, (tag, attrs: string) => {
    if (!/\btype="checkbox"/.test(attrs) || !TASK_BOX.test(attrs)) return tag;
    const rest = attrs.replace(/\s+disabled(?:="[^"]*")?/, "");
    return `<input class="nodrag canvas-task-box" data-task="${n++}"${rest}>`;
  });
}
