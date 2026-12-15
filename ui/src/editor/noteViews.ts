// The editor of each open note, so commands can act on the active one (e.g. "Add a property").

import type { EditorView } from "@codemirror/view";
import { textChanges } from "./textDiff";
import { FRONTMATTER_RE } from "./livePreview";
import { insertSiblingSection, moveSection, moveSectionTo } from "../views/outline";

/** The editors of each open note, the one used last at the end (a note split into two panes has two). */
const views = new Map<string, EditorView[]>();
const viewOf = (path: string) => views.get(path)?.at(-1);

export interface NoteSelection {
  path: string;
  text: string;
  from: number;
  to: number;
}

/** Registers an editor of `path` as the one used last; `null` forgets all of the note's editors. */
export function setNoteView(path: string, view: EditorView | null) {
  if (!view) {
    views.delete(path);
    return;
  }
  views.set(path, [...(views.get(path) ?? []).filter((v) => v !== view), view]);
}

/** Forgets one editor of `path` (its pane closed), keeping the note's other editors. */
export function dropNoteView(path: string, view: EditorView) {
  const rest = (views.get(path) ?? []).filter((v) => v !== view);
  if (rest.length) views.set(path, rest);
  else views.delete(path);
}

/** The editor of `path` used last, for commands that act on the active note (e.g. "Add note for the AI"). */
export const noteView = (path: string): EditorView | null => viewOf(path) ?? null;

/** The current source position, including the new heading position after a section move. */
export function noteCursorPosition(path: string): number | null {
  return viewOf(path)?.state.selection.main.head ?? null;
}

/** The person's current non-empty selection in an open note. */
export function noteSelection(path: string): NoteSelection | null {
  const view = viewOf(path);
  if (!view) return null;
  const range = view.state.selection.main;
  if (range.empty) return null;
  const text = view.state.sliceDoc(range.from, range.to);
  return text.trim() ? { path, text, from: range.from, to: range.to } : null;
}

/** Asks the properties panel to open its "Add property" form (the panel mounting next, or one shown). */
let addOnMount = false;
export const ADD_PROPERTY_EVENT = "mosaic:add-property";
export function takeAddOnMount(): boolean {
  const a = addOnMount;
  addOnMount = false;
  return a;
}

/**
 * Opens the "Add property" form of the note at `path`, first giving it frontmatter if it has none.
 * Returns false when the note isn't open in an editor.
 */
export function addProperty(path: string): boolean {
  const view = viewOf(path);
  if (!view) return false;
  const doc = view.state.doc.toString();
  const fm = FRONTMATTER_RE.exec(doc);
  if (fm) {
    // The caret inside the frontmatter shows it as YAML: move below it so the panel shows.
    const end = fm.index + fm[0].length;
    if (view.state.selection.main.head <= end) view.dispatch({ selection: { anchor: Math.min(doc.length, end + 1) } });
    addOnMount = true;
    window.dispatchEvent(new Event(ADD_PROPERTY_EVENT));
    return true;
  }
  const insert = doc.length ? "---\n\n---\n" : "---\n\n---\n\n";
  addOnMount = true;
  view.dispatch({ changes: { from: 0, insert }, selection: { anchor: insert.length } });
  view.focus();
  return true;
}

/** Reveal source at an offset, used by workspace context actions. */
export function revealNotePosition(path: string, position: number): void {
  const view = viewOf(path);
  if (!view) return;
  view.dispatch({ selection: { anchor: Math.min(position, view.state.doc.length) }, scrollIntoView: true });
  view.focus();
}

function applySectionEdit(path: string, edit: ReturnType<typeof moveSection>): boolean {
  const view = viewOf(path);
  if (!view || !edit) return false;
  const doc = view.state.doc.toString();
  view.dispatch({
    changes: textChanges(doc, edit.text),
    selection: edit.select ?? { anchor: edit.focus },
    scrollIntoView: true,
    userEvent: "move.section",
  });
  return true;
}

/** Moves a heading section one sibling earlier/later, as one undoable editor change. */
export function moveNoteSection(path: string, line: number, direction: -1 | 1): boolean {
  const view = viewOf(path);
  if (!view) return false;
  return applySectionEdit(path, moveSection(view.state.doc.toString(), line, direction));
}

/** Drops a heading section before/after another sibling, as one undoable editor change. */
export function dropNoteSection(
  path: string,
  fromLine: number,
  targetLine: number,
  place: "before" | "after",
): boolean {
  const view = viewOf(path);
  if (!view) return false;
  return applySectionEdit(path, moveSectionTo(view.state.doc.toString(), fromLine, targetLine, place));
}

/** Creates a same-level section after this heading and selects its placeholder title. */
export function addSiblingNoteSection(path: string, line: number): boolean {
  const view = viewOf(path);
  if (!view) return false;
  const changed = applySectionEdit(path, insertSiblingSection(view.state.doc.toString(), line));
  if (changed) view.focus();
  return changed;
}
