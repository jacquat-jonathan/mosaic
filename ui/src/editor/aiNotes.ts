// Notes for the AI in the note editor: the slim bar live preview draws for a `<!-- ai: … -->` line,
// adding, editing and removing notes, and the note toolbar's "AI notes" menu.

import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import type { ChangeSet, EditorState, Text } from "@codemirror/state";
import { EditorView, WidgetType } from "@codemirror/view";
import { createElement } from "react";
import { Bot } from "lucide-react";
import { renderToStaticMarkup } from "react-dom/server";
import { AI_NOTE_LINE_RE, aiNoteLine, aiNoteText, applyAiNotesDraft, parseAiNotes } from "../aiNotes";
import { isNoteWindow } from "../noteWindow";
import { useChat } from "../state/chat";
import { type MenuItem, useUi } from "../state/ui";
import { useWorkspace } from "../state/workspace";
import { splitFrontmatter } from "../markdownSource";
import { editorButton, editorScope } from "./designSystemDom";
import { t } from "../i18n";

let botSvg: string | null = null;
const botIcon = () => (botSvg ??= renderToStaticMarkup(createElement(Bot, { size: 14, "aria-hidden": true })));

/** The note line at `from` as it is now, if it still is a note for the AI. */
function noteLineAt(view: EditorView, from: number) {
  if (from < 0 || from > view.state.doc.length) return null;
  const line = view.state.doc.lineAt(from);
  const m = AI_NOTE_LINE_RE.exec(line.text);
  return m && line.from === from ? { from: line.from, to: line.to, prefix: m[1], text: aiNoteText(line.text)! } : null;
}

/** Deletes the note's line with its line break, as one undoable change. */
function removeLine(view: EditorView, from: number, to: number) {
  const doc = view.state.doc;
  const end = to < doc.length ? to + 1 : to;
  const start = end === to && from > 0 ? from - 1 : from;
  view.dispatch({ changes: { from: start, to: end }, userEvent: "delete" });
}

/** Asks for a note's new text; a blank answer removes it. */
export async function editAiNoteAt(view: EditorView, from: number): Promise<void> {
  const before = noteLineAt(view, from);
  if (!before) return;
  const text = await useUi.getState().askText({
    title: t("Note for the AI"),
    value: before.text,
    placeholder: t("What should the AI change here? E.g. make this shorter"),
  });
  if (text === null || !view.dom.isConnected) return;
  // The note where it is now: the prompt is modal, but the file can change on disk meanwhile.
  const now = noteLineAt(view, from);
  if (!now || now.text !== before.text) return;
  const line = aiNoteLine(text, now.prefix);
  if (!line) removeLine(view, now.from, now.to);
  else view.dispatch({ changes: { from: now.from, to: now.to, insert: line }, userEvent: "input" });
  view.focus();
}

export function removeAiNoteAt(view: EditorView, from: number): boolean {
  const note = noteLineAt(view, from);
  if (!note) return false;
  removeLine(view, note.from, note.to);
  view.focus();
  return true;
}

/** Markup that makes or unmakes a note for the AI: a comment, or a fence or frontmatter line around it. */
const NOTE_MARKUP_RE = /<!--|-->|```|~~~|^(?:---|\.\.\.)/m;

/**
 * Whether `changes` (from `before` to `after`) can have added or removed a note for the AI: some line
 * they touched holds note, fence or frontmatter markup before or after. Typing elsewhere can't, so the
 * note needn't be scanned again on every key.
 */
export function aiNotesMayChange(changes: ChangeSet, before: Text, after: Text): boolean {
  const lines = (doc: Text, from: number, to: number) => doc.sliceString(doc.lineAt(from).from, doc.lineAt(to).to);
  let may = false;
  changes.iterChangedRanges((fromA, toA, fromB, toB) => {
    may ||= NOTE_MARKUP_RE.test(lines(before, fromA, toA)) || NOTE_MARKUP_RE.test(lines(after, fromB, toB));
  });
  return may;
}

/** A `<!-- ai: … -->` line in live preview: the note, with Edit and Remove. */
export class AiNoteWidget extends WidgetType {
  /** `selected`: the selection is the note's line, as Backspace or Delete next to it leaves it. */
  constructor(
    readonly text: string,
    readonly selected = false,
  ) {
    super();
  }
  eq(other: AiNoteWidget) {
    return other.text === this.text && other.selected === this.selected;
  }
  toDOM(view: EditorView) {
    const dom = editorScope(document.createElement("div"));
    dom.className += this.selected ? " cm-ai-note cm-ai-note-selected" : " cm-ai-note";
    if (this.selected) dom.title = t("Selected: press Backspace or Delete again to remove this note for the AI");
    dom.setAttribute("role", "note");
    dom.setAttribute("aria-label", t("Note for the AI: {text}", { text: this.text }));
    const icon = document.createElement("span");
    icon.innerHTML = botIcon();
    icon.style.display = "contents";
    const label = document.createElement("span");
    label.className = "cm-ai-note-label";
    label.textContent = t("Note for the AI:");
    const text = document.createElement("span");
    text.className = "cm-ai-note-text";
    text.textContent = this.text;
    const button = (name: string, title: string, run: (from: number) => void) => {
      const b = editorButton(document.createElement("button"));
      b.textContent = name;
      b.title = title;
      b.addEventListener("mousedown", (e) => e.preventDefault());
      b.addEventListener("click", (e) => {
        e.preventDefault();
        // Where the note is now: edits above move it after it was drawn.
        run(view.posAtDOM(dom));
      });
      return b;
    };
    dom.append(
      icon,
      label,
      text,
      button(t("Edit"), t("Edit this note for the AI"), (from) => void editAiNoteAt(view, from)),
      button(t("Remove"), t("Remove this note for the AI"), (from) => removeAiNoteAt(view, from)),
    );
    return dom;
  }
  get estimatedHeight() {
    return 28;
  }
  ignoreEvent() {
    return true;
  }
}

/**
 * Where a note for the block at `pos` goes: the start of the top-level block (paragraph, list, heading,
 * quote…) holding `pos`, or the next one below a blank line. Null below the last block.
 */
export function aiNoteTarget(state: EditorState, pos: number): number | null {
  const tree = ensureSyntaxTree(state, state.doc.length, 200) ?? syntaxTree(state);
  const fm = splitFrontmatter(state.doc.sliceString(0, Math.min(state.doc.length, 64 * 1024)));
  const bodyStart = fm ? fm.fenceEnd : 0;
  for (let block = tree.topNode.firstChild; block; block = block.nextSibling) {
    if (block.to < pos || block.from < bodyStart) continue;
    return state.doc.lineAt(block.from).from;
  }
  return null;
}

/** Asks for a note for the AI about the block at the selection and adds it on the line above. */
export function addAiNote(view: EditorView): boolean {
  if (view.state.readOnly) return false;
  const at = aiNoteTarget(view.state, view.state.selection.main.from);
  if (at === null) {
    useUi.getState().showMessage({
      text: t("Put the cursor in a paragraph, list or heading to leave a note for the AI about it."),
      tone: "info",
    });
    return false;
  }
  const before = view.state.doc;
  void useUi
    .getState()
    .askText({
      title: t("Note for the AI"),
      value: "",
      placeholder: t("What should the AI change here? E.g. make this shorter"),
    })
    .then((text) => {
      if (text === null || !view.dom.isConnected) return;
      const line = aiNoteLine(text);
      if (!line) return view.focus();
      // The block's start now, should the note have changed while the prompt was open.
      const from = view.state.doc === before ? at : aiNoteTarget(view.state, view.state.selection.main.from);
      if (from === null) return;
      view.dispatch({ changes: { from, insert: `${line}\n` }, userEvent: "input" });
      view.focus();
    });
  return true;
}

/** Brings a note into view, with the caret at the start of the block it is about. */
function showNote(view: EditorView, from: number, to: number) {
  const anchor = Math.min(view.state.doc.length, to + 1);
  view.dispatch({ selection: { anchor }, effects: EditorView.scrollIntoView(from, { y: "center" }) });
  view.focus();
}

/** Opens a new chat about the note, with a message (not sent) asking to apply its notes for the AI. */
export async function askAiToApplyNotes(path: string, doc: string): Promise<void> {
  // The AI reads the file: what is on screen must be on disk first.
  await useWorkspace
    .getState()
    .save(path)
    .catch(() => {});
  const name = path.slice(path.lastIndexOf("/") + 1).replace(/\.md$/i, "");
  const id = useChat.getState().create([path]);
  useChat.getState().update(id, { draft: applyAiNotesDraft(name, parseAiNotes(doc)) });
  useUi.setState({ destination: "ai", leftSidebar: true, aiSection: "chats" });
  useUi.getState().openView("chat", id);
}

/** The note toolbar's "AI notes" menu: each note (jumps to it), then apply or remove them all. */
export function aiNotesMenu(view: EditorView, path: string): MenuItem[] {
  const doc = view.state.doc.toString();
  const notes = parseAiNotes(doc);
  return [
    ...notes.map((n) => ({
      label: n.text.length > 60 ? `${n.text.slice(0, 59)}…` : n.text,
      detail: n.about ? t("Above “{slice}”", { slice: n.about.slice(0, 48) }) : t("Line {line}", { line: n.line }),
      action: () => showNote(view, n.from, n.to),
    })),
    { label: "", separator: true },
    // Chats are the main window's (its store holds them, and only it may send): a note in a window
    // of its own lists and removes its notes, and the AI is asked from the main window.
    ...(isNoteWindow()
      ? []
      : [
          {
            label: t("Ask AI to apply them…"),
            icon: createElement(Bot, { size: 14 }),
            action: () => void askAiToApplyNotes(path, view.state.doc.toString()),
          },
        ]),
    {
      label: t("Remove all notes for AI"),
      danger: true,
      action: () => {
        const now = view.state.doc;
        const changes = parseAiNotes(now.toString()).map((n) => ({
          from: n.from,
          to: n.to < now.length ? n.to + 1 : n.to,
        }));
        if (changes.length) view.dispatch({ changes, userEvent: "delete" });
      },
    },
  ];
}
