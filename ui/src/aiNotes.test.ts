import { expect, test } from "vitest";
import {
  aiNoteLine,
  aiNoteText,
  applyAiNotesDraft,
  countAiNotes,
  escapeAiNote,
  parseAiNotes,
  stripAiNotes,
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
  expect(aiNoteLine("Quote it", "> ")).toBe("> <!-- ai: Quote it -->");
});

test("only a whole comment line starting with ai: is a note", () => {
  expect(aiNoteText("<!-- ai: Fix the dates -->")).toBe("Fix the dates");
  expect(aiNoteText("  <!--ai:x-->  ")).toBe("x");
  expect(aiNoteText("> <!-- ai: in a quote -->")).toBe("in a quote");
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
  ].join("\n");
  const notes = parseAiNotes(doc);
  expect(notes.map((n) => [n.line, n.text, n.about])).toEqual([
    [4, "First", "The *plan*"],
    [5, "Second", "The *plan*"],
    [12, "About the list", "Ship it"],
  ]);
  expect(doc.slice(notes[0].from, notes[0].to)).toBe("<!-- ai: First -->");
  expect(countAiNotes(doc)).toBe(3);
  expect(countAiNotes("No notes")).toBe(0);
  expect(stripAiNotes("<!-- ai: x -->\nKeep\n<!-- ai: y -->")).toBe("Keep\n");
});

test("the chat draft quotes the notes as data in a fence their text can't close", () => {
  const notes = parseAiNotes("<!-- ai: Use ```code``` here -->\nIntro\n");
  const draft = applyAiNotesDraft("Plan", notes);
  expect(draft).toContain("“Plan”");
  expect(draft).toContain("````text\n- line 1, above “Intro”: Use ```code``` here\n````");
  expect(draft).toContain("delete each `<!-- ai: … -->` line you acted on");
});
