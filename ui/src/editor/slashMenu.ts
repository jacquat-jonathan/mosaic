import type { Completion, CompletionContext, CompletionResult, CompletionSection } from "@codemirror/autocomplete";
import type { EditorState } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { syntaxTree } from "@codemirror/language";
import { splitFrontmatter } from "../markdownSource";
import { TASK_BOX } from "../taskMarks";
import { msg, msgc, t, type MessageKey } from "../i18n";

export interface Insertion {
  /** English (msg); shown through `t`, and matched in English too. */
  label: MessageKey;
  detail: MessageKey;
  group: SlashGroup;
  text: string;
  cursor: number;
  select?: [number, number];
  /** Leave the Markdown block behind the caret so live preview renders it immediately. */
  placeAfter?: boolean;
  icon: string;
  /** The Markdown you could type instead, shown at the right of the option. */
  hint?: string;
  /** Inserted in place, even in the middle of a line (links, dates). Other insertions are blocks. */
  inline?: boolean;
  /** A block that starts a line and takes the text after the caret as its content (headings, lists). */
  wraps?: boolean;
  /** Its own edit, for options that change more than the command's place (a footnote). */
  edit?: (state: EditorState, slash: number, to: number) => SlashChange;
}

interface SlashChange {
  changes: { from: number; to?: number; insert: string } | { from: number; to?: number; insert: string }[];
  selection: { anchor: number; head?: number };
}

/**
 * A footnote: `[^n]` where the command is (n the next number no footnote uses yet), and its definition
 * `[^n]: ` on a new line at the end of the note, where the caret goes to write it.
 */
export function footnoteEdit(state: EditorState, slash: number, to: number): SlashChange {
  const doc = state.doc.toString();
  const used = [...doc.matchAll(/\[\^(\d+)\]/g)].map((m) => Number(m[1]));
  const n = Math.max(0, ...used) + 1;
  const ref = `[^${n}]`;
  const after = doc.slice(0, slash) + ref + doc.slice(to);
  const lastLine = after.trimEnd().split("\n").at(-1) ?? "";
  // Definitions follow each other line by line; the first one is set off from the text by a blank line.
  const gap = /^\[\^[^\]]+\]:/.test(lastLine) ? "\n" : "\n\n";
  const tail = doc.endsWith("\n") ? gap.slice(1) : gap;
  const def = `${tail}[^${n}]: `;
  const length = doc.length - (to - slash) + ref.length + def.length;
  return {
    changes: [
      { from: slash, to, insert: ref },
      { from: doc.length, insert: def },
    ],
    selection: { anchor: length },
  };
}

const footnote: Insertion = {
  label: msg("Footnote"),
  detail: msg("Add a numbered note at the end"),
  group: "Links & media",
  icon: "¹",
  text: "[^1]",
  cursor: 4,
  hint: "[^1]",
  inline: true,
  edit: footnoteEdit,
};

const panel = (type: string, label: MessageKey, detail: MessageKey, icon: string): Insertion => {
  const text = `> [!${type}]\n> `;
  return { label, detail, group: "Panels", icon, text, cursor: text.length, hint: `> [!${type}]`, wraps: true };
};

export const insertions: Insertion[] = [
  {
    label: msg("Heading 1"),
    wraps: true,
    detail: msg("Largest section heading"),
    group: "Basic",
    icon: "H1",
    text: "# ",
    cursor: 2,
    hint: "#",
  },
  {
    label: msg("Heading 2"),
    wraps: true,
    detail: msg("Second-level section heading"),
    group: "Basic",
    icon: "H2",
    text: "## ",
    cursor: 3,
    hint: "##",
  },
  {
    label: msg("Heading 3"),
    wraps: true,
    detail: msg("Third-level section heading"),
    group: "Basic",
    icon: "H3",
    text: "### ",
    cursor: 4,
    hint: "###",
  },
  {
    label: msg("Bullet list"),
    wraps: true,
    detail: msg("Start an unordered list"),
    group: "Basic",
    icon: "•",
    text: "- ",
    cursor: 2,
    hint: "-",
  },
  {
    label: msg("Numbered list"),
    wraps: true,
    detail: msg("Start an ordered list"),
    group: "Basic",
    icon: "1.",
    text: "1. ",
    cursor: 3,
    hint: "1.",
  },
  {
    label: msg("Checkbox"),
    wraps: true,
    detail: msg("Add a checklist item"),
    group: "Basic",
    icon: "✓",
    text: "- [ ] ",
    cursor: 6,
    hint: "[]",
  },
  {
    label: msg("Quote"),
    wraps: true,
    detail: msg("Add a blockquote for emphasis"),
    group: "Basic",
    icon: "❝",
    text: "> ",
    cursor: 2,
    hint: ">",
  },
  {
    label: msg("Divider"),
    detail: msg("Separate content with a rule"),
    group: "Basic",
    icon: "—",
    text: "---\n\n",
    cursor: 5,
    hint: "---",
  },
  panel("info", msg("Info panel"), msg("Highlight information in a blue panel"), "i"),
  panel("note", msg("Note panel"), msg("Add a side note in a purple panel"), "✎"),
  panel("success", msg("Success panel"), msg("Call out a tip or a result in green"), "✓"),
  panel("warning", msg("Warning panel"), msg("Warn about something in amber"), "!"),
  panel("error", msg("Error panel"), msg("Flag a problem or a risk in red"), "×"),
  panel("decision", msg("Decision"), msg("Record a decision that was made"), "⇢"),
  {
    label: msg("Custom panel"),
    detail: msg("A neutral panel with a title you choose"),
    group: "Panels",
    icon: "◆",
    // i18n-ignore: Markdown inserted into the note (content stays English)
    text: "> [!custom] Title\n> ",
    cursor: 12,
    select: [12, 17],
    // i18n-ignore: Markdown inserted into the note (content stays English)
    hint: "> [!custom]",
    wraps: true,
  },
  {
    label: msg("Table"),
    detail: msg("Insert a two-column table"),
    group: "Blocks",
    icon: "▦",
    // i18n-ignore: Markdown inserted into the note (content stays English)
    text: "| Column 1 | Column 2 |\n| --- | --- |\n|  |  |\n",
    cursor: 0,
    placeAfter: true,
  },
  {
    label: msg("Code block"),
    detail: msg("Add a fenced code snippet"),
    group: "Blocks",
    icon: "<>",
    text: "```\n\n```\n",
    cursor: 4,
    hint: "```",
  },
  {
    label: msg("Math block"),
    detail: msg("Write a display equation"),
    group: "Blocks",
    icon: "∑",
    text: "$$\n\n$$\n",
    cursor: 3,
    hint: "$$",
  },
  {
    label: msg("Mermaid diagram"),
    detail: msg("Create a flowchart block"),
    group: "Blocks",
    icon: "◇",
    // i18n-ignore: Markdown inserted into the note (content stays English)
    text: "```mermaid\nflowchart TD\n  A --> B\n```\n",
    cursor: 24,
  },
  {
    label: msg("Query"),
    detail: msg("Insert a live vault query"),
    group: "Blocks",
    icon: "?",
    // i18n-ignore: Markdown inserted into the note (content stays English)
    text: "```query\nmodified>=today-7 sort:-modified\n```\n",
    cursor: 9,
  },
  {
    label: msg("Wikilink"),
    inline: true,
    detail: msg("Link to another Mosaic file"),
    group: "Links & media",
    icon: "[[",
    // i18n-ignore: Markdown inserted into the note (content stays English)
    text: "[[Note]]",
    cursor: 6,
    select: [2, 6],
    hint: "[[",
  },
  {
    label: msg("Web link"),
    inline: true,
    detail: msg("Link text to a web address"),
    group: "Links & media",
    icon: "↗",
    // i18n-ignore: Markdown inserted into the note (content stays English)
    text: "[Link text](https://example.com)",
    cursor: 10,
    select: [1, 10],
  },
  {
    label: msg("Embed file"),
    inline: true,
    detail: msg("Show an image, PDF, note or canvas"),
    group: "Links & media",
    icon: "+",
    // i18n-ignore: Markdown inserted into the note (content stays English)
    text: "![[File]]",
    cursor: 7,
    select: [3, 7],
  },
];

const pad = (n: number) => String(n).padStart(2, "0");

/** Today's date the way Confluence writes it: `dd.mm.yyyy`. */
export function formatDate(d: Date): string {
  return `${pad(d.getDate())}.${pad(d.getMonth() + 1)}.${d.getFullYear()}`;
}

/** A date and 24-hour time: `dd.mm.yyyy HH:MM`. */
export function formatDateTime(d: Date): string {
  return `${formatDate(d)} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** The date options, built when the menu opens so they insert the current date and time. */
export function dateInsertions(now = new Date()): Insertion[] {
  const date = formatDate(now);
  const dateTime = formatDateTime(now);
  return [
    {
      label: msg("Date"),
      detail: msg("Insert today's date"),
      group: "Date & time",
      icon: "▤",
      text: date,
      cursor: date.length,
      hint: date,
      inline: true,
    },
    {
      label: msg("Date and time"),
      detail: msg("Insert the current date and time"),
      group: "Date & time",
      icon: "◷",
      text: dateTime,
      cursor: dateTime.length,
      hint: dateTime,
      inline: true,
    },
  ];
}

/** Groups in menu order (plain-string sections would be sorted by name). */
const GROUPS = {
  Basic: msg("Basic"),
  "Date & time": msg("Date & time"),
  Panels: msgc("slash menu group", "Panels"),
  Blocks: msgc("slash menu group", "Blocks"),
  "Links & media": msg("Links & media"),
} as const;
export type SlashGroup = keyof typeof GROUPS;

let shownSections: Record<string, CompletionSection> | null = null;
/** The menu's sections, named in the interface language (built on first use, once a language is in place). */
export function sections(): Record<string, CompletionSection> {
  return (shownSections ??= Object.fromEntries(
    Object.entries(GROUPS).map(([group, name], rank) => [group, { name: t(name), rank }]),
  ));
}

/** Quote markers, then an optional list marker (with its checkbox), at the start of a line. */
const containerMarker = new RegExp(String.raw`^(\s*(?:>[ \t]*)*)((?:[-*+]|\d{1,9}[.)])[ \t]+(?:${TASK_BOX}[ \t]+)?)?`);

export interface SlashCommand {
  /** Position of the `/`. */
  slash: number;
  /** Text other than indentation or a quote or list marker comes before the slash. */
  midLine: boolean;
  /** What a new line needs to stay inside the quote or list item the slash is in, e.g. `> `. */
  continuation: string;
}

/**
 * The slash command the caret is typing, if any. A slash opens the menu at the start of a line
 * or after a space anywhere on it, so `https://` and `a/b` don't. In the middle of a line the
 * menu closes on a space right after the slash, so `this / that` stays text.
 */
export function slashAt(state: EditorState, pos: number): SlashCommand | null {
  if (state.readOnly || !state.selection.main.empty) return null;
  const line = state.doc.lineAt(pos);
  const before = state.sliceDoc(line.from, pos);
  const match = /(?:^|\s)\/([\w -]*)$/.exec(before);
  if (!match) return null;
  // Typing a slash right in front of a word isn't a command.
  if (/^\S/.test(state.sliceDoc(pos, line.to))) return null;
  const slash = pos - match[1].length - 1;
  const lead = before.slice(0, slash - line.from);
  const container = containerMarker.exec(lead)!;
  const midLine = container[0].length < lead.length;
  if (midLine && match[1].startsWith(" ")) return null;
  const doc = state.doc.toString();
  if (/^---[ \t]*\r?\n/.test(doc)) {
    const fm = splitFrontmatter(doc);
    if (fm && pos <= fm.fenceEnd) return null;
    // A leading divider is also `---`; only unfinished YAML with properties blocks the menu.
    if (!fm && /^[\w-]+\s*:/m.test(doc.slice(4, pos))) return null;
  }
  for (let node = syntaxTree(state).resolveInner(pos, -1); node; node = node.parent!) {
    if (["FencedCode", "CodeBlock", "HTMLBlock", "CommentBlock", "InlineCode"].includes(node.name)) return null;
  }
  const continuation = /\S/.test(container[0]) ? container[1] + " ".repeat((container[2] ?? "").length) : "";
  return { slash, midLine, continuation };
}

/** The text and caret/selection a slash option produces at the command. */
export function slashEdit(state: EditorState, command: SlashCommand, item: Insertion, to: number): SlashChange {
  const { slash, midLine, continuation } = command;
  if (item.edit) return item.edit(state, slash, to);
  if (item.inline) {
    const selection = item.select
      ? { anchor: slash + item.select[0], head: slash + item.select[1] }
      : { anchor: slash + item.cursor };
    return { changes: { from: slash, to, insert: item.text }, selection };
  }
  const line = state.doc.lineAt(slash);
  // Blank space after the command goes; text after it becomes the block's content or follows it.
  const rest = state.sliceDoc(to, line.to);
  const restText = rest.trimStart();
  const end = to + rest.length - restText.length;
  let body = item.text;
  let followingNewline = false;
  if (restText && !item.wraps) body = body.replace(/\n*$/, "\n\n");
  else if (!restText && item.placeAfter) {
    followingNewline = state.sliceDoc(end, end + 1) === "\n";
    if (!followingNewline) body += "\n";
  }
  // In the middle of a line the block starts a paragraph of its own below the text before it.
  const from = midLine ? line.from + state.sliceDoc(line.from, slash).trimEnd().length : slash;
  const prefix = midLine ? `\n${continuation.trimEnd()}\n${continuation}` : "";
  const insert = prefix + body.replace(/\n/g, `\n${continuation}`);
  const at = (offset: number) =>
    from + prefix.length + offset + continuation.length * (body.slice(0, offset).split("\n").length - 1);
  const selection = item.placeAfter
    ? { anchor: from + insert.length + (followingNewline ? 1 : 0) }
    : item.select
      ? { anchor: at(item.select[0]), head: at(item.select[1]) }
      : { anchor: at(item.cursor) };
  return { changes: { from, to: end, insert }, selection };
}

/** A slash at the start of a line, or after a space anywhere on it, opens the insertion menu. */
export function slashCompletion(ctx: CompletionContext): CompletionResult | null {
  const command = slashAt(ctx.state, ctx.pos);
  if (!command) return null;
  return {
    from: command.slash + 1,
    // Keep the menu open while the filter still is a command; mid-line a leading space closes it.
    // Letters of any script: a translated label can have accents.
    validFor: command.midLine ? /^(?:[\p{L}\p{N}_-][\p{L}\p{N}_ -]*)?$/u : /^[\p{L}\p{N}_ -]*$/u,
    options: [...insertions, footnote, ...dateInsertions()].map((item) => {
      const shown = t(item.label);
      return {
        // Typing the English finds an option in any language; the menu shows the translation.
        ...(shown === item.label ? { label: shown } : { label: `${shown} ${item.label}`, displayLabel: shown }),
        detail: t(item.detail),
        section: sections()[item.group],
        type: `mosaic-slash:${item.icon}`,
        hint: item.hint,
        apply(view: EditorView, _completion: Completion, from: number, to: number) {
          // `from` follows edits made while the menu was open; the slash sits just before it.
          const at = { ...command, slash: from - 1 };
          view.dispatch({ ...slashEdit(view.state, at, item, to), userEvent: "input.complete" });
        },
      };
    }),
  };
}

/** The Markdown shortcut shown at the right of a slash option, e.g. `##` for Heading 2. */
export function slashHint(completion: Completion): HTMLElement | null {
  const hint = (completion as Completion & { hint?: string }).hint;
  if (!hint) return null;
  const el = document.createElement("kbd");
  el.className = "cm-slash-hint";
  el.textContent = hint;
  return el;
}

export function slashIcon(type?: string): HTMLElement | null {
  if (!type?.startsWith("mosaic-slash:")) return null;
  const icon = document.createElement("span");
  icon.className = "cm-slash-icon";
  icon.textContent = type.slice("mosaic-slash:".length);
  icon.setAttribute("aria-hidden", "true");
  return icon;
}
