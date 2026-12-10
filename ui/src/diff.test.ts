import { expect, test } from "vitest";
import { acceptHunks, diffLines, foldDiff, lineEndingChange, reviewHunks } from "./diff";

test("accepts line changes one hunk at a time", () => {
  const current = "one\nold\nmiddle\nremove\nend\n";
  const proposed = "one\nnew\nmiddle\nend\nextra\n";
  const lines = reviewHunks(current, proposed);
  expect([...new Set(lines.flatMap((l) => (l.hunk == null ? [] : [l.hunk])))]).toEqual([0, 1, 2]);
  expect(acceptHunks(current, proposed, new Set([0]))).toBe("one\nnew\nmiddle\nremove\nend\n");
  expect(acceptHunks(current, proposed, new Set([1, 2]))).toBe("one\nold\nmiddle\nend\nextra\n");
});

const count = (lines: { op: string }[], op: string) => lines.filter((line) => line.op === op).length;

test("a one-line edit in a long note is one changed line, however long the note", () => {
  const long = Array.from({ length: 2_001 }, (_, i) => `line ${i}`);
  const edited = [...long];
  edited[1_000] = "changed";
  const lines = diffLines(long.join("\n"), edited.join("\n"));
  expect([count(lines, "add"), count(lines, "del")]).toEqual([1, 1]);
  // Two distant edits stay two hunks.
  const twice = Array.from({ length: 2_100 }, (_, i) => `line ${i}`);
  const both = [...twice];
  both[10] = "first";
  both[2_090] = "second";
  const hunks = reviewHunks(twice.join("\n"), both.join("\n"));
  expect(new Set(hunks.flatMap((l) => (l.hunk == null ? [] : [l.hunk]))).size).toBe(2);
  expect(count(hunks, "add") + count(hunks, "del")).toBe(4);
});

test("a CRLF note rewritten with LF shows only its text changes", () => {
  const lines = diffLines("a\r\nb\r\nc\r\n", "a\nB\nc\n");
  expect(lines.filter((l) => l.op !== "same").map((l) => [l.op, l.text])).toEqual([
    ["del", "b\r"],
    ["add", "B"],
  ]);
  expect(lineEndingChange("a\r\nb\r\n", "a\nb\n")).toBe("CRLF → LF");
  expect(lineEndingChange("a\nb\n", "a\r\nb\r\n")).toBe("LF → CRLF");
  expect(lineEndingChange("a\nb\n", "a\nc\n")).toBeNull();
});

test("every diff rebuilds both texts", () => {
  let seed = 7;
  const random = () => (seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31) / 2 ** 31;
  for (let round = 0; round < 200; round++) {
    const words = ["a", "b", "c", "d", "", "a\r", "b\r"];
    const text = (length: number) =>
      Array.from({ length }, () => words[Math.floor(random() * words.length)]).join("\n");
    const a = text(Math.floor(random() * 30));
    const b = random() < 0.5 ? text(Math.floor(random() * 30)) : a.replace("b", "e");
    const lines = diffLines(a, b);
    expect(
      lines
        .filter((l) => l.op !== "add")
        .map((l) => l.text)
        .join("\n"),
    ).toBe(a);
    // Unchanged lines keep `a`'s text, so `b` is rebuilt up to its line endings.
    const noCr = (text: string) => text.replaceAll("\r", "");
    expect(
      noCr(
        lines
          .filter((l) => l.op !== "del")
          .map((l) => l.text)
          .join("\n"),
      ),
    ).toBe(noCr(b));
    const all = new Set(reviewHunks(a, b).flatMap((l) => (l.hunk == null ? [] : [l.hunk])));
    expect(acceptHunks(a, b, all)).toBe(b);
    expect(acceptHunks(a, b, new Set())).toBe(a);
  }
});

test("unchanged stretches fold to three lines of context, and long runs are capped", () => {
  const note = Array.from({ length: 1_500 }, (_, i) => `line ${i}`);
  const edited = [...note];
  edited[700] = "changed";
  const lines = diffLines(note.join("\n"), edited.join("\n"));
  const rows = foldDiff(lines, new Set());
  expect(rows.filter((row) => row.kind === "line")).toHaveLength(3 + 2 + 3);
  const gaps = rows.filter((row) => row.kind === "gap");
  expect(gaps.map((gap) => gap.count)).toEqual([697, 796]);
  // An opened gap shows its lines.
  expect(foldDiff(lines, new Set([0])).filter((row) => row.kind === "line")).toHaveLength(697 + 8);
  // A created 10,000-line file shows 400 lines and the rest behind a gap.
  const created = Array.from({ length: 10_000 }, () => ({ op: "add" as const, text: "x" }));
  const capped = foldDiff(created, new Set());
  expect(capped).toHaveLength(401);
  expect(capped[400]).toEqual({ kind: "gap", start: 400, count: 9_600, changed: true });
  expect(foldDiff(created, new Set([400]))).toHaveLength(10_000);
});

test("a partly accepted CRLF note keeps CRLF, and accepting everything gives the proposal", () => {
  const current = "a\r\nb\r\nc\r\nd\r\n";
  const proposed = "a\nB\nc\nD\n";
  expect(acceptHunks(current, proposed, new Set([0]))).toBe("a\r\nB\r\nc\r\nd\r\n");
  expect(acceptHunks(current, proposed, new Set([1]))).toBe("a\r\nb\r\nc\r\nD\r\n");
  expect(acceptHunks(current, proposed, new Set([0, 1]))).toBe(proposed);
  // An LF note given CRLF lines stays LF.
  expect(acceptHunks("a\nb\nc\nd\n", "a\r\nB\r\nc\r\nD\r\n", new Set([0]))).toBe("a\nB\nc\nd\n");
});
