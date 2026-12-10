import { expect, test } from "vitest";
import { parseWikiLink, TAG_RE, WIKI_RE } from "./links";
import shared from "../../fixtures/markdown.json";

// Cases shared with crates/mosaic-core/src/parse.rs.

test.each(shared.wikiInner)("wiki link parts: $why", ({ inner, target, heading, block, alias }) => {
  expect(parseWikiLink(inner)).toEqual({ target, heading, block, alias });
  // The link pattern finds the same text between the brackets, escaped pipe included.
  expect([...`x [[${inner}]] y`.matchAll(WIKI_RE)].map((m) => m[2])).toEqual([inner]);
});

test.each(shared.lineTags)("tags in a line: $why", ({ line, tags }) => {
  expect([...line.matchAll(TAG_RE)].map((m) => m[2])).toEqual(tags);
});
