import { EditorState, type TransactionSpec } from "@codemirror/state";
import { expect, test } from "vitest";
import { countAiNotes } from "../aiNotes";
import { aiNotesMayChange } from "./aiNotes";

test("the notes are counted again only when an edit touches note, fence or frontmatter markup", () => {
  const state = EditorState.create({ doc: "Intro\n\n<!-- ai: Shorter -->\nThe paragraph.\n" });
  const may = (spec: TransactionSpec) => {
    const tr = state.update(spec);
    return aiNotesMayChange(tr.changes, state.doc, tr.newDoc);
  };
  const doc = state.doc.toString();
  // Typing in the paragraph can't change the count.
  expect(may({ changes: { from: doc.indexOf("paragraph"), insert: "x" } })).toBe(false);
  // Typing on the note's line, deleting it, or adding one can.
  expect(may({ changes: { from: doc.indexOf("<!--"), insert: "x" } })).toBe(true);
  expect(may({ changes: { from: doc.indexOf("<!--"), to: doc.indexOf("The") } })).toBe(true);
  expect(may({ changes: { from: 0, insert: "<!-- ai: More -->\n" } })).toBe(true);
  // So can a fence that would take the notes below into code, and frontmatter.
  expect(may({ changes: { from: 0, insert: "```\n" } })).toBe(true);
  expect(may({ changes: { from: 0, insert: "---\n" } })).toBe(true);
  // A whole new text is checked as a whole.
  expect(may({ changes: { from: 0, to: doc.length, insert: "Plain" } })).toBe(true);
  expect(countAiNotes(doc)).toBe(1);
});
