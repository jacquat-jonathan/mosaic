// Pins the inline `$math$` and `==highlight==` patterns. WKWebView before macOS 13.3 has no regex
// lookbehind, so these are written without it; the cases below are the ones lookbehind used to guard.
import { expect, test } from "vitest";
import { MATH_INLINE_RE, highlight, mathInline } from "./markdown";
import { HIGHLIGHT_RE } from "./editor/livePreview";

const all = (s: string, re: RegExp) => [...s.matchAll(re)].map((m) => [m.index, m[0], m[1]]);
const lexer = { lexer: { inlineTokens: () => [] } };
type Tokenizer = (this: unknown, src: string) => { raw: string; text: string } | undefined;
const token = (ext: typeof mathInline, src: string) => {
  const t = ("tokenizer" in ext ? (ext.tokenizer as Tokenizer) : undefined)?.call(lexer, src);
  return t ? [t.raw, t.text] : null;
};

const mathCases: [string, [number, string, string][]][] = [
  ["$x$", [[0, "$x$", "x"]]],
  [
    "a $x$ b $y$",
    [
      [2, "$x$", "x"],
      [8, "$y$", "y"],
    ],
  ],
  ["\\$x$", []], // escaped opening dollar
  ["\\\\$x$", []],
  ["$$x$", []], // `$$` is not an opening
  ["$$x$y$", [[3, "$y$", "y"]]], // a rejected opening lets a later one match
  ["$$$a$", []],
  ["\\$$a$", []],
  ["$x$$", [[0, "$x$", "x"]]],
  ["$a$$b$", [[0, "$a$", "a"]]],
  ["$x $", []], // whitespace before the closing dollar
  ["$x $", []],
  ["$ x$", []],
  ["$ $", []],
  ["$$", []],
  ["$x\\$", []], // backslash before the closing dollar
  ["$x\\$ y$", []],
  ["$x$5", []], // a digit after the closing dollar
  ["$5 and $6", []],
  ["$x$١", [[0, "$x$", "x"]]],
  ["$x$y$", [[0, "$x$", "x"]]],
  ["$a\nb$", []],
  ["x$y$", [[1, "$y$", "y"]]],
  ["$\\alpha$", [[0, "$\\alpha$", "\\alpha"]]],
  [
    "$x$-$y$",
    [
      [0, "$x$", "x"],
      [4, "$y$", "y"],
    ],
  ],
  [
    "$a$ \\$b$ $c$",
    [
      [0, "$a$", "a"],
      [9, "$c$", "c"],
    ],
  ],
  ["$a$b", [[0, "$a$", "a"]]],
];

test.each(mathCases)("inline math matches in %j", (src, expected) => {
  expect(all(src, MATH_INLINE_RE)).toEqual(expected);
  // The shared pattern is stateful only through lastIndex; repeated scans agree.
  expect(all(src, MATH_INLINE_RE)).toEqual(expected);
});

test("the inline math pattern behaves as a global RegExp for exec, test and replace", () => {
  expect(MATH_INLINE_RE).toBeInstanceOf(RegExp);
  expect(MATH_INLINE_RE.global).toBe(true);
  expect("$$x$y$ \\$z$".replace(MATH_INLINE_RE, "[$1]")).toBe("$$x[y] \\$z$");
  expect(MATH_INLINE_RE.test("$$x$")).toBe(false);
  expect(MATH_INLINE_RE.lastIndex).toBe(0);
  expect("a $x$ b".match(MATH_INLINE_RE)).toEqual(["$x$"]);
  expect("p $x$ q".split(MATH_INLINE_RE)).toEqual(["p ", "x", " q"]);
  expect("\\$x$".split(MATH_INLINE_RE)).toEqual(["\\$x$"]);
});

const tokenCases: [string, [string, string] | null][] = [
  ["$x$", ["$x$", "x"]],
  ["$x$$", ["$x$", "x"]],
  ["$a$$b$", ["$a$", "a"]],
  ["$x$y$", ["$x$", "x"]],
  ["$\\alpha$", ["$\\alpha$", "\\alpha"]],
  ["$a$b", ["$a$", "a"]],
  ["$x$١", ["$x$", "x"]],
  ["$$x$", null],
  ["$x $", null],
  ["$x $", null],
  ["$ x$", null],
  ["$x\\$", null],
  ["$x\\$ y$", null],
  ["$x$5", null],
  ["$5 and $6", null],
  ["$a\nb$", null],
  ["x$y$", null],
];

test.each(tokenCases)("the inline math tokenizer reads %j", (src, expected) => {
  expect(token(mathInline, src)).toEqual(expected);
});

const highlightTokens: [string, [string, string] | null][] = [
  ["==a==", ["==a==", "a"]],
  ["==a b==", ["==a b==", "a b"]],
  ["==a===", ["==a==", "a"]],
  ["==x== ==y==", ["==x==", "x"]],
  ["== a==", null],
  ["==a ==", null],
  ["==a ==", null],
  ["a == b == c", null],
  ["==a=b==", null],
  ["===a==", null],
  ["==a\nb==", null],
  ["====", null],
  ["==a\t==x==", null],
];

test.each(highlightTokens)("the highlight tokenizer reads %j", (src, expected) => {
  expect(token(highlight, src)).toEqual(expected);
});

const highlightMatches: [string, [number, string, string][]][] = [
  ["==a==", [[0, "==a==", "a"]]],
  ["==a b==", [[0, "==a b==", "a b"]]],
  ["==a===", [[0, "==a==", "a"]]],
  ["===a==", [[1, "==a==", "a"]]],
  [
    "==x== ==y==",
    [
      [0, "==x==", "x"],
      [6, "==y==", "y"],
    ],
  ],
  ["==a\t==x==", [[4, "==x==", "x"]]], // whitespace before `==` closes nothing; a later span still matches
  ["== a==", []],
  ["==a ==", []],
  ["a == b == c", []],
  ["==a=b==", []],
  ["==a\nb==", []],
  ["====", []],
];

test.each(highlightMatches)("editor highlights match in %j", (src, expected) => {
  expect(all(src, HIGHLIGHT_RE)).toEqual(expected);
});

test("the rewritten patterns agree with the lookbehind originals on generated text", () => {
  // The originals, kept only here: Node supports lookbehind, old WKWebView does not.
  const oldMath = /(?<![\\$])\$(?![\s$])([^$\n]+?)(?<![\s\\])\$(?!\d)/g;
  const oldMathToken = /^\$(?![\s$])([^$\n]+?)(?<![\s\\])\$(?!\d)/;
  const oldHighlight = /==(?!\s)([^=\n]+?)(?<!\s)==/g;
  const oldHighlightToken = /^==(?!\s)([^=\n]+?)(?<!\s)==/;
  const alphabet = ["$", "$", "\\", " ", "x", "5", "\n", "=", "=", "\t", " "];
  let seed = 42;
  const next = () => {
    seed = (seed * 1103515245 + 12345) % 2 ** 31;
    return seed;
  };
  for (let i = 0; i < 20000; i++) {
    const src = Array.from({ length: next() % 12 }, () => alphabet[next() % alphabet.length]).join("");
    expect(all(src, MATH_INLINE_RE), src).toEqual(all(src, oldMath));
    expect(all(src, HIGHLIGHT_RE), src).toEqual(all(src, oldHighlight));
    expect(token(mathInline, src), src).toEqual(oldMathToken.exec(src)?.slice(0, 2) ?? null);
    expect(token(highlight, src), src).toEqual(oldHighlightToken.exec(src)?.slice(0, 2) ?? null);
  }
});
