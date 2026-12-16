// Notes for the AI in a Markdown note: a line `<!-- ai: text -->` directly above the block it is about.
// An HTML comment, so other Markdown apps hide it; Mosaic shows it as a slim "Note for the AI" bar.

import { TASK_BOX } from "./taskMarks";

/**
 * A whole line holding one note: its indentation before the comment, and the text. The comment ends at
 * its first `-->`, as in HTML, so a line with text after that is no note. A line in a quote is quoted
 * text (a PDF highlight, say), not a note.
 */
export const AI_NOTE_LINE_RE = /^([ \t]*)<!--[ \t]*ai:[ \t]*((?:(?!-->).)*?)[ \t]*-->[ \t]*$/;

/**
 * Note text as it can sit inside the comment: one line, trimmed, and never `--` or `>`, which could
 * close the comment early. `&` is escaped first so `unescapeAiNote` gives back exactly what was written.
 */
export function escapeAiNote(text: string): string {
  return text
    .replace(/\s+/g, " ")
    .trim()
    .replace(/&/g, "&amp;")
    .replace(/>/g, "&gt;")
    .replace(/-(?=-)/g, "&#45;");
}

export function unescapeAiNote(text: string): string {
  return text.replace(/&#45;/g, "-").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
}

/** The line that stores `text`, or null when there is no text. `prefix` keeps the line's indentation. */
export function aiNoteLine(text: string, prefix = ""): string | null {
  const escaped = escapeAiNote(text);
  return escaped ? `${prefix}<!-- ai: ${escaped} -->` : null;
}

/** The note's text if `line` is a note for the AI. */
export function aiNoteText(line: string): string | null {
  const m = AI_NOTE_LINE_RE.exec(line);
  return m ? unescapeAiNote(m[2]) : null;
}

export interface AiNote {
  /** Offsets of the note's line (without its line break). */
  from: number;
  to: number;
  /** 1-based line number. */
  line: number;
  text: string;
  /** The first non-blank line below, without Markdown markers: what the note is about. */
  about: string;
}

/** A heading's `#`s, or a list marker with a task's box (any mark). */
const BLOCK_MARKER = new RegExp(String.raw`^(#{1,6}[ \t]+|(?:[-*+]|\d+[.)])[ \t]+(?:${TASK_BOX}[ \t]+)?)`);
const FENCE_RE = /^([ \t]*)(`{3,}|~{3,})/;
const LIST_ITEM_RE = /^[ \t]*(?:[-*+]|\d+[.)])(?:[ \t]|$)/;
/** Tabs count as four columns, as in core's parse.rs. */
const indentWidth = (ws: string) => [...ws].reduce((n, c) => n + (c === "\t" ? 4 : 1), 0);

/** Without leading heading, list, quote and task markers. */
const plainLine = (line: string) =>
  line
    .replace(/^[ \t>]*/, "")
    .replace(BLOCK_MARKER, "")
    .trim();

/** The notes for the AI in a note's Markdown, in order; fenced code and frontmatter don't count. */
export function parseAiNotes(doc: string): AiNote[] {
  if (!doc.includes("ai:")) return [];
  const notes: AiNote[] = [];
  const lines = doc.split("\n");
  let pos = 0;
  let fence: string | null = null;
  let inList = false;
  let frontmatter = lines[0]?.replace(/\r$/, "").trim() === "---";
  let waiting: AiNote[] = [];
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const text = raw.replace(/\r$/, "");
    const from = pos;
    pos += raw.length + 1;
    if (frontmatter) {
      if (i > 0 && /^(---|\.\.\.)[ \t]*$/.test(text)) frontmatter = false;
      continue;
    }
    // A fence indented past 3 columns is still one inside a list item (core's parse.rs, `in_list`).
    const fm = FENCE_RE.exec(text);
    const f = fm && (inList || indentWidth(fm[1]) <= 3) ? fm[2] : null;
    if (fence !== null) {
      if (f && f[0] === fence[0] && f.length >= fence.length) fence = null;
      continue;
    }
    if (f) fence = f;
    const note = f ? null : aiNoteText(text);
    if (note !== null) {
      const entry = { from, to: from + text.length, line: i + 1, text: note, about: "" };
      notes.push(entry);
      waiting.push(entry);
      continue;
    }
    if (!f) {
      if (LIST_ITEM_RE.test(text)) inList = true;
      else if (!/^[ \t]/.test(text) && text.trim()) inList = false;
    }
    if (waiting.length && text.trim()) {
      const about = f ? text.trim() : plainLine(text);
      for (const w of waiting) w.about = about;
      waiting = [];
    }
  }
  return notes;
}

/** How many notes for the AI `doc` holds; cheap when it holds none. */
export const countAiNotes = (doc: string) => (doc.includes("<!--") ? parseAiNotes(doc).length : 0);

/** A fence for quoting `text` that no backtick run inside it can close. */
function fenceFor(text: string): string {
  const longest = Math.max(2, ...[...text.matchAll(/`+/g)].map((m) => m[0].length));
  return "`".repeat(longest + 1);
}

/**
 * The chat message asking the AI to apply a note's notes. The notes are quoted as data in a fence, each
 * with its line and the line it is above, so the request is the person's and the notes only say what.
 */
export function applyAiNotesDraft(name: string, notes: AiNote[]): string {
  const list = notes
    .map((n) => `- line ${n.line}${n.about ? `, above “${n.about.slice(0, 80)}”` : ""}: ${n.text}`)
    .join("\n");
  const fence = fenceFor(list);
  return (
    `Apply the notes for the AI in “${name}”. Each one is a \`<!-- ai: … -->\` line directly above the block ` +
    "it is about. Here they are, quoted from the note:\n\n" +
    `${fence}text\n${list}\n${fence}\n\n` +
    "Make each change in this note, then delete each `<!-- ai: … -->` line you acted on. Leave a note in place " +
    "if you couldn't apply it, and tell me why."
  );
}
