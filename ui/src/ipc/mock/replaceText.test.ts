// The mock's find and replace runs the cases the core's runs (crates/mosaic-core/src/replace.rs).
import { expect, test } from "vitest";
import shared from "../../../../fixtures/replace.json";
import type { ReplaceMatch, ReplaceQuery } from "../bindings";
import { matcher, replaceSummary } from "./replaceText";

type Case = {
  why: string;
  query: ReplaceQuery;
  text: string;
  result?: string;
  skip?: number[];
  matches?: ReplaceMatch[];
  refused?: boolean;
};

for (const c of shared.texts as Case[])
  test(`replace: ${c.why}`, () => {
    if (c.refused) {
      expect(() => matcher(c.query).scan(c.text, Number.MAX_SAFE_INTEGER)).toThrow();
      return;
    }
    const scan = matcher(c.query).scan(c.text, Number.MAX_SAFE_INTEGER);
    expect(scan.rewritten((index) => !c.skip?.includes(index))).toBe(c.result);
    if (c.matches) expect(scan.shown()).toEqual(c.matches);
  });

test("the limit counts changes, and says when there are more", () => {
  const scan = matcher({ find: "a", replace: "b" }).scan("a a a\n", 2);
  expect([scan.found.length, scan.more, scan.rewritten(() => true)]).toEqual([2, true, "b b a\n"]);
  expect(matcher({ find: "a", replace: "b" }).scan("a a\n", 2).more).toBe(false);
});

test("a query that can't run says why, for the person who typed it", () => {
  const why = (query: ReplaceQuery) => {
    try {
      matcher(query);
    } catch (message) {
      return String(message);
    }
    return null;
  };
  expect(why({ find: "", replace: "" })).toBe("Type the text to find.");
  expect(why({ find: "(a)", replace: "$1x", regex: true })).toMatch(/\$\{1\}x/);
  expect(why({ find: "(", replace: "", regex: true })).toMatch(/^Not a regular expression Mosaic can run: /);
  expect(why({ find: "a".repeat(1_001), replace: "" })).toContain("1000 characters");
  expect(why({ find: "a", replace: "b".repeat(10_001) })).toContain("10000 characters");
  expect(why({ find: "a", replace: "b" })).toBeNull();
});

test("the history names what a replace did", () => {
  expect(replaceSummary({ find: "old", replace: "new" })).toBe("Replaced “old” with “new”");
  expect(replaceSummary({ find: "old", replace: "" })).toBe("Removed “old”");
  expect(replaceSummary({ find: "\\d+", replace: "n", regex: true })).toBe("Replaced /\\d+/ with “n”");
  expect(replaceSummary({ find: "x".repeat(50), replace: "a\nb" })).toBe(`Replaced “${"x".repeat(40)}…” with “a b”`);
});
