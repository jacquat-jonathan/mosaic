import { expect, test } from "vitest";
import { parseWikiLink, TAG_RE, WIKI_RE } from "./links";
import shared from "../../fixtures/markdown.json";
import { aiNoteText } from "./aiNotes";
import { parseTaskLine, taskStatus } from "./taskMarks";

// Cases shared with crates/mosaic-core/src/parse.rs.

test.each(shared.wikiInner)("wiki link parts: $why", ({ inner, target, heading, block, alias }) => {
  expect(parseWikiLink(inner)).toEqual({ target, heading, block, alias });
  // The link pattern finds the same text between the brackets, escaped pipe included.
  expect([...`x [[${inner}]] y`.matchAll(WIKI_RE)].map((m) => m[2])).toEqual([inner]);
});

test.each(shared.lineTags)("tags in a line: $why", ({ line, tags }) => {
  expect([...line.matchAll(TAG_RE)].map((m) => m[2])).toEqual(tags);
});

test.each(shared.aiNotes)("a note for the AI: $why", ({ line, note }) => {
  expect(aiNoteText(line) !== null).toBe(note);
});

test.each(shared.taskLines)("a task line: $why", ({ line, task }) => {
  const parsed = parseTaskLine(line);
  expect(parsed && { mark: parsed.mark, text: parsed.text, status: taskStatus(parsed.mark) }).toEqual(task);
});
