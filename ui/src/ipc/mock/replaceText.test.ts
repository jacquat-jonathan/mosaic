// The mock's find and replace runs the cases the core's runs (crates/mosaic-core/src/replace.rs).
import { expect, test } from "vitest";
import shared from "../../../../fixtures/replace.json";
import type { ReplaceMatch, ReplaceQuery } from "../bindings";
import { MAX_REPLACE_CHARS, MAX_RESULT_BYTES, matcher, replaceSummary, utf8Length } from "./replaceText";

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

test("a replacement that names groups is never built past the limit", () => {
  // Each `$0` copies the whole match: 2,500 of them on a 2 MB note would be 5 GB. The scan stops as
  // soon as the text would pass what a file may hold, having built next to nothing.
  const note = "x".repeat(MAX_RESULT_BYTES);
  const started = performance.now();
  const whole = matcher({ find: "[\\s\\S]+", replace: "$0".repeat(2_500), regex: true });
  let scan = whole.scan(note, Number.MAX_SAFE_INTEGER);
  expect([scan.tooLarge, scan.more, scan.found.length]).toEqual([true, false, 0]);
  // Many small matches, each growing a hundredfold: stopped when their sum is too much.
  const each = matcher({ find: "(x{1000})", replace: "$1".repeat(100), regex: true });
  scan = each.scan(note, Number.MAX_SAFE_INTEGER);
  expect([scan.tooLarge, scan.found.length]).toEqual([true, Math.floor(MAX_RESULT_BYTES / 100_000)]);
  // Text without groups is bounded the same way.
  scan = matcher({ find: "x", replace: "y".repeat(MAX_REPLACE_CHARS) }).scan(note, Number.MAX_SAFE_INTEGER);
  expect([scan.tooLarge, scan.found.length]).toEqual([true, Math.floor(MAX_RESULT_BYTES / MAX_REPLACE_CHARS)]);
  expect(performance.now() - started).toBeLessThan(5_000);

  // Exactly what a file may hold is not too much, and one more is.
  const fits = matcher({ find: "a", replace: "$0$0", regex: true });
  const half = "a".repeat(MAX_RESULT_BYTES / 2);
  scan = fits.scan(half, Number.MAX_SAFE_INTEGER);
  expect([scan.tooLarge, scan.rewritten(() => true).length]).toEqual([false, MAX_RESULT_BYTES]);
  expect(fits.scan(`${half}a`, Number.MAX_SAFE_INTEGER).tooLarge).toBe(true);
  // A change left out is found and counted without its text: only the chosen ones weigh.
  scan = whole.scan(note, Number.MAX_SAFE_INTEGER, () => false);
  expect([scan.tooLarge, scan.found.length, scan.found[0].replacement]).toEqual([false, 1, ""]);
  expect(scan.rewritten(() => false)).toBe(note);
  scan = each.scan(note, Number.MAX_SAFE_INTEGER, (index) => index === 2_000);
  expect([scan.tooLarge, scan.found.length]).toEqual([false, Math.floor(MAX_RESULT_BYTES / 1_000)]);
  expect(scan.rewritten((index) => index === 2_000).length).toBe(MAX_RESULT_BYTES + 99_000);
  // A match that stays as it is is not a change, however little room is left.
  const same = matcher({ find: "(a+)|(b+)", replace: "$1$1$2", regex: true });
  scan = same.scan("a".repeat(MAX_RESULT_BYTES / 2 - 2) + "b".repeat(64), Number.MAX_SAFE_INTEGER);
  expect([scan.found.length, scan.more, scan.tooLarge]).toEqual([1, false, false]);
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

test("a text's size is its UTF-8 bytes, as the core counts it", () => {
  const texts = [
    "",
    "plain",
    "é",
    "ß and ẞ",
    "日本語",
    "🙂",
    "a🙂b\u00e9",
    "\ud83d",
    "\ude42x",
    "x\ud83d",
    "\ufeffBOM",
  ];
  for (const text of texts) expect(utf8Length(text), JSON.stringify(text)).toBe(new TextEncoder().encode(text).length);
});
