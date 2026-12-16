import { expect, test } from "vitest";
import {
  aiNoteLine,
  aiNoteText,
  applyAiNotesDraft,
  countAiNotes,
  escapeAiNote,
  parseAiNotes,
  unescapeAiNote,
} from "./aiNotes";

test("a note is stored on one trimmed line that its text can never close", () => {
  const text = "  Shorten this --> and <!-- that -- a->b &gt;\n second line ";
  const line = aiNoteLine(text)!;
  expect(line).not.toContain("\n");
  // The only `--` and `>` are the comment's own.
  expect(line.slice(4, -3)).not.toMatch(/--|>/);
  expect(aiNoteText(line)).toBe("Shorten this --> and <!-- that -- a->b &gt; second line");
  expect(unescapeAiNote(escapeAiNote("a&#45;b"))).toBe("a&#45;b");
  expect(aiNoteLine("   ")).toBeNull();
  expect(aiNoteLine("Indented", "  ")).toBe("  <!-- ai: Indented -->");
});

test("only a whole comment line starting with ai: is a note", () => {
  expect(aiNoteText("<!-- ai: Fix the dates -->")).toBe("Fix the dates");
  expect(aiNoteText("  <!--ai:x-->  ")).toBe("x");
  // A quoted line is quoted text, not a note.
  expect(aiNoteText("> <!-- ai: in a quote -->")).toBeNull();
  // The comment ends at its first `-->`: what follows is text, so the line is no note.
  expect(aiNoteText("<!-- ai: x --> visible [[Link]] -->")).toBeNull();
  expect(aiNoteText("<!-- note: not for the AI -->")).toBeNull();
  expect(aiNoteText("Text <!-- ai: inline -->")).toBeNull();
  expect(aiNoteText("<!-- ai: x --> and more")).toBeNull();
});

test("notes are found with their line and the block they are above, not in code or frontmatter", () => {
  const doc = [
    "---",
    "<!-- ai: in frontmatter -->",
    "---",
    "<!-- ai: First -->",
    "<!-- ai: Second -->",
    "",
    "## The *plan*",
    "",
    "```",
    "<!-- ai: in code -->",
    "```",
    "<!-- ai: About the list -->",
    "- [ ] Ship it",
    "<!-- ai: About a moved task -->",
    "- [>] Call the bank",
  ].join("\n");
  const notes = parseAiNotes(doc);
  expect(notes.map((n) => [n.line, n.text, n.about])).toEqual([
    [4, "First", "The *plan*"],
    [5, "Second", "The *plan*"],
    [12, "About the list", "Ship it"],
    [14, "About a moved task", "Call the bank"],
  ]);
  expect(doc.slice(notes[0].from, notes[0].to)).toBe("<!-- ai: First -->");
  expect(countAiNotes(doc)).toBe(4);
  expect(countAiNotes("No notes")).toBe(0);
});

test("a fence indented inside a list item is code, as core reads it", () => {
  const doc = [
    "- Item",
    "",
    "      ```",
    "      <!-- ai: in the item's code -->",
    "      ```",
    "",
    "Paragraph",
    "",
    "    ```",
    "<!-- ai: below an indented code line -->",
    "Last",
  ].join("\n");
  // Outside a list, four spaces make indented code, not a fence, so the last note counts.
  expect(parseAiNotes(doc).map((n) => [n.line, n.text, n.about])).toEqual([
    [10, "below an indented code line", "Last"],
  ]);
});

test("the chat draft quotes the notes as data in a fence their text can't close", () => {
  const notes = parseAiNotes("<!-- ai: Use ```code``` here -->\nIntro\n");
  const draft = applyAiNotesDraft("Plan", notes);
  expect(draft).toContain("“Plan”");
  expect(draft).toContain("````text\n- line 1, above “Intro”: Use ```code``` here\n````");
  expect(draft).toContain("delete each `<!-- ai: … -->` line you acted on");
});
