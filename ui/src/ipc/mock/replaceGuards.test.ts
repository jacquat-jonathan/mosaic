// The mock's replace keeps the core's limits (crates/mosaic-core/src/api/replace.rs): what a
// selection may name, what one operation makes, and what a file left as it is costs the run.
import { beforeEach, expect, test } from "vitest";
import type { ReplacePreview, ReplaceQuery, Replaced, ReplaceSelection } from "../bindings";
import { mockInvoke, resetMock } from "../mock";
import { MATCH_CAP } from "./replaceText";

const write = (path: string, content: string) => mockInvoke("write_file", { path, content, expectedHash: null });
const read = async (path: string) => ((await mockInvoke("read_file", { path })) as { content: string }).content;
const preview = (query: ReplaceQuery) =>
  mockInvoke("preview_replace", { query, after: null, found: 0 }) as Promise<ReplacePreview>;
const replace = (query: ReplaceQuery, files: ReplaceSelection[], operation: number | null = null) =>
  mockInvoke("replace_in_files", { query, files, operation }) as Promise<Replaced>;
const count = (n: number) => Array.from({ length: n }, (_, index) => index);

beforeEach(() => resetMock());

test("a selection past the limit is invalid and writes nothing, in one call or over an operation", async () => {
  await write("A.md", "a a a\n");
  await write("B.md", "a a a\n");
  const q = { find: "a", replace: "b" };
  const found = await preview(q);
  const pick = (file: number, matches: number[]): ReplaceSelection => ({
    path: found.files[file].path,
    hash: found.files[file].hash,
    matches,
  });
  for (const index of [MATCH_CAP, Number.MAX_SAFE_INTEGER, -1, Number.NaN])
    await expect(replace(q, [pick(0, [0, 1]), pick(1, [0, index])])).rejects.toMatchObject({ code: "invalid" });
  const half = count(MATCH_CAP / 2 + 1);
  await expect(replace(q, [pick(0, half), pick(1, half)])).rejects.toMatchObject({
    code: "invalid",
    message: expect.stringContaining("5000"),
  });
  expect([await read("A.md"), await read("B.md")]).toEqual(["a a a\n", "a a a\n"]);
  // A match named twice counts once; the limit is the operation's.
  const one = await replace(q, [pick(0, [0, 0, 0])]);
  expect([one.replacements, await read("A.md")]).toEqual([1, "b a a\n"]);
  await expect(replace(q, [pick(1, count(MATCH_CAP))], one.operation)).rejects.toMatchObject({ code: "invalid" });
  const rest = await replace(q, [pick(1, count(MATCH_CAP - 1))], one.operation);
  expect(rest.skipped[0].error).toBe("it changed since the preview");
  await expect(replace(q, [pick(1, [0])], one.operation)).rejects.toMatchObject({ code: "invalid" });
  expect((await replace(q, [pick(1, [0])])).changed).toEqual(["B.md"]);
});

test("a file left as it is does not use up the run or end it", async () => {
  // A JSON list with more matches than a run makes, which the replace would break; a note that
  // would grow past what a version can hold; and, after both, a note to change.
  const list = `[${'"q",'.repeat(MATCH_CAP + 5)}"q"]\n`;
  await write("A.json", list);
  await write("B.md", `${"q ".repeat(MATCH_CAP + 5)}\n`);
  await write("C.md", 'one "q" here\n');
  let found = await preview({ find: '"q"', replace: "q" });
  expect(found.capped).toBe(false);
  expect(found.files.map((f) => [f.path, f.matches.length])).toEqual([["C.md", 1]]);
  expect(found.skipped).toEqual([{ path: "A.json", error: "the result would not be valid JSON" }]);
  found = await preview({ find: "q", replace: "y".repeat(1_000) });
  expect(found.capped).toBe(false);
  expect(found.files.map((f) => f.path)).toEqual(["C.md"]);
  expect(found.skipped.map((s) => s.path)).toEqual(["A.json", "B.md"]);
  expect(new Set(found.skipped.map((s) => s.error)).size).toBe(1);
  expect(await read("A.json")).toBe(list);
});
