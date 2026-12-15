// Notes for the AI in a Markdown note: a line `<!-- ai: text -->` directly above the block it is about.
// An HTML comment, so other Markdown apps hide it; Mosaic shows it as a slim "Note for the AI" bar.

/** A whole line holding one note (inside a quote too): its markup before the comment, and the text. */
export const AI_NOTE_LINE_RE = /^([ \t>]*)<!--[ \t]*ai:[ \t]*(.*?)[ \t]*-->[ \t]*$/;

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

/** The line that stores `text`, or null when there is no text. `prefix` keeps a quote's `> ` markup. */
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

const FENCE_RE = /^[ \t]{0,3}(`{3,}|~{3,})/;

/** Without leading heading, list, quote and task markers. */
const plainLine = (line: string) =>
  line
    .replace(/^[ \t>]*/, "")
    .replace(/^(#{1,6}[ \t]+|(?:[-*+]|\d+[.)])[ \t]+(?:\[[ xX]\][ \t]+)?)/, "")
    .trim();

/** The notes for the AI in a note's Markdown, in order; fenced code and frontmatter don't count. */
export function parseAiNotes(doc: string): AiNote[] {
  if (!doc.includes("ai:")) return [];
  const notes: AiNote[] = [];
  const lines = doc.split("\n");
  let pos = 0;
  let fence: string | null = null;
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
    const f = FENCE_RE.exec(text);
    if (fence !== null) {
      if (f && f[1][0] === fence[0] && f[1].length >= fence.length) fence = null;
      continue;
    }
    if (f) fence = f[1];
    const note = f ? null : aiNoteText(text);
    if (note !== null) {
      const entry = { from, to: from + text.length, line: i + 1, text: note, about: "" };
      notes.push(entry);
      waiting.push(entry);
      continue;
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

/** The text of `doc` with every note line removed (with its line break). */
export function stripAiNotes(doc: string): string {
  const notes = parseAiNotes(doc);
  let out = "";
  let at = 0;
  for (const n of notes) {
    out += doc.slice(at, n.from);
    at = Math.min(doc.length, n.to + 1);
  }
  return out + doc.slice(at);
}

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
