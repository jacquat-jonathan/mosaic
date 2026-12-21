// @vitest-environment jsdom
// The replace against the mock vault: the search field's filters, the paged preview, and a replace
// made in batches as one undoable operation.
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { api } from "../ipc/api";
import { mockInvoke, resetMock } from "../ipc/mock";
import { mockReplaceBatch } from "../ipc/mock/commands/replace";
import type { ReplaceQuery } from "../ipc/types";
import {
  APPLY_BATCH,
  applyReplace,
  previewReplace,
  replaceQueryOf,
  selectionOf,
  showReplace,
  useReplace,
  type ReplaceFound,
} from "./replace";
import { useUi } from "./ui";
import { useVault } from "./vault";
import { useWorkspace } from "./workspace";

const plain = { replace: "new", matchCase: false, wholeWord: false, regex: false };
const read = async (path: string) => ((await mockInvoke("read_file", { path })) as { content: string }).content;
const write = (path: string, content: string) => mockInvoke("write_file", { path, content, expectedHash: null });
const query = (find: string, over: Partial<ReplaceQuery> = {}): ReplaceQuery => ({ find, replace: "new", ...over });
/** The whole preview of `q`, and how many times it reported on the way. */
async function found(q: ReplaceQuery) {
  const reports: ReplaceFound[] = [];
  await previewReplace(
    q,
    () => true,
    (next) => reports.push(next),
  );
  return { last: reports[reports.length - 1], reports };
}

beforeEach(() => {
  resetMock();
  useVault.setState({ vault: { root: "/vault", name: "Vault", history_warning: null } });
  useUi.setState({ message: null });
  useWorkspace.setState({ buffers: {} });
  vi.spyOn(useVault.getState(), "refresh").mockResolvedValue();
});
afterEach(() => {
  mockReplaceBatch(null);
  vi.restoreAllMocks();
  useReplace.setState({ open: false, replace: "", matchCase: false, wholeWord: false, regex: false });
});

test("the search field's tag: and path: words narrow a replace; the rest is found exactly as typed", () => {
  const table: [string, string, string | null, string | null][] = [
    ["old thing", "old thing", null, null],
    ["tag:project old", "old", null, "project"],
    ["old path:Notes/Sub thing", "old thing", "Notes/Sub", null],
    ["tag:a path:b old", "old", "b", "a"],
    ["old tag:x", "old", null, "x"],
    ["old tag:x ", "old", null, "x"],
    // Spaces are part of the text: only the one beside a filter goes with it.
    ["  two  spaces ", "  two  spaces ", null, null],
    ['"quoted phrase"', '"quoted phrase"', null, null],
    // Not a filter inside a word, and an empty filter narrows nothing.
    ["mailto:tag:x", "mailto:tag:x", null, null],
    ["tag: old", "old", null, null],
    ["", "", null, null],
  ];
  for (const [text, find, path, tag] of table)
    expect(replaceQueryOf(text, plain), text).toEqual({
      find,
      replace: "new",
      match_case: false,
      whole_word: false,
      regex: false,
      path,
      tag,
    });
  expect(replaceQueryOf("a", { replace: "", matchCase: true, wholeWord: true, regex: true })).toMatchObject({
    replace: "",
    match_case: true,
    whole_word: true,
    regex: true,
  });
});

test("a preview is read in pages and reports as it goes; a stop keeps what was read", async () => {
  for (const name of ["A", "B", "C", "D", "E"]) await write(`${name}.md`, `an old thing in ${name}\n`);
  await write("F.md", "nothing here\n");
  await write("Tagged/G.md", "---\ntags: [project]\n---\nold in G\n");
  mockReplaceBatch(2);
  const { last, reports } = await found(query("old"));
  expect(reports.length).toBe(4);
  expect(reports.map((r) => [r.searched, r.done])).toEqual([
    [2, false],
    [4, false],
    [6, false],
    [7, true],
  ]);
  expect(last.total).toBe(7);
  expect(last.files.map((file) => file.path)).toEqual(["A.md", "B.md", "C.md", "D.md", "E.md", "Tagged/G.md"]);
  expect(last.files[0].matches).toEqual([
    { index: 0, line: 1, before: "an ", matched: "old", replacement: "new", after: " thing in A" },
  ]);
  // The filters of the search field narrow it.
  const tagged = await found(replaceQueryOf("tag:project old", plain));
  expect(tagged.last.files.map((file) => file.path)).toEqual(["Tagged/G.md"]);
  const inFolder = await found(replaceQueryOf("old path:tagged", plain));
  expect(inFolder.last.files.map((file) => file.path)).toEqual(["Tagged/G.md"]);

  // Stopped after the first page: nothing more is asked or reported.
  const asked = vi.spyOn(api, "previewReplace");
  let live = true;
  const seen: ReplaceFound[] = [];
  await previewReplace(
    query("old"),
    () => live,
    (next) => {
      seen.push(next);
      live = false;
    },
  );
  expect(seen.length).toBe(1);
  expect(seen[0].done).toBe(false);
  expect(asked).toHaveBeenCalledTimes(2);

  // A query that can't run is refused with the reason.
  await expect(found(query("(", { regex: true }))).rejects.toMatchObject({ code: "invalid" });
});

test("the chosen changes are made in batches as one operation, and one Undo puts every note back", async () => {
  const names = Array.from({ length: APPLY_BATCH + 3 }, (_, i) => `N${String(i).padStart(2, "0")}.md`);
  for (const name of names) await write(name, "old and old again\n");
  const { last } = await found(query("old"));
  // The second change of the first note is opted out, and the second note entirely.
  const off = new Map([
    [names[0], new Set([1])],
    [names[1], new Set([0, 1])],
  ]);
  const selection = selectionOf(last.files, off);
  expect(selection.length).toBe(names.length - 1);
  expect(selection[0]).toEqual({ path: names[0], hash: last.files[0].hash, matches: [0] });
  // One note changes after the preview: it is left alone.
  await write(names[2], "old, but edited since\n");

  const calls = vi.spyOn(api, "replaceInFiles");
  const progress: [number, number][] = [];
  expect(await applyReplace(query("old"), selection, (done, of) => progress.push([done, of]))).toBe(true);
  expect(calls).toHaveBeenCalledTimes(2);
  // The second batch joins the operation the first one began.
  expect(calls.mock.calls[0][2]).toBeNull();
  expect(calls.mock.calls[1][2]).toEqual(expect.any(Number));
  expect(progress).toEqual([
    [0, selection.length],
    [APPLY_BATCH, selection.length],
    [selection.length, selection.length],
  ]);
  expect(await read(names[0])).toBe("new and old again\n");
  expect(await read(names[1])).toBe("old and old again\n");
  expect(await read(names[2])).toBe("old, but edited since\n");
  expect(await read(names[names.length - 1])).toBe("new and new again\n");
  const changed = names.length - 2;
  const message = useUi.getState().message!;
  expect(message.text).toBe(
    `Replaced ${(changed * 2 - 1).toLocaleString("en-US")} in ${changed} notes. 1 note was left as it is: ${names[2]} (it changed since the preview).`,
  );
  expect(message.tone).toBe("info");
  expect(message.action?.label).toBe("Undo");

  message.action!.run();
  await vi.waitFor(() => expect(useUi.getState().message?.text).toMatch(/^Undid: Replaced “old” with “new”/));
  expect(useUi.getState().message!.text).toBe(`Undid: Replaced “old” with “new” (${changed} notes).`);
  expect(await read(names[0])).toBe("old and old again\n");
  expect(await read(names[names.length - 1])).toBe("old and old again\n");
});

test("a stopped replace keeps what it wrote as one operation; an empty replacement removes", async () => {
  const names = Array.from({ length: APPLY_BATCH + 2 }, (_, i) => `N${String(i).padStart(2, "0")}.md`);
  for (const name of names) await write(name, "an old thing\n");
  const remove = query("old ", { replace: "" });
  const { last } = await found(remove);
  let asked = 0;
  // Asked before each batch: go once, then stop.
  expect(await applyReplace(remove, selectionOf(last.files, new Map()), undefined, () => asked++ > 0)).toBe(true);
  expect(await read(names[0])).toBe("an thing\n");
  expect(await read(names[APPLY_BATCH])).toBe("an old thing\n");
  expect(useUi.getState().message!.text).toBe(
    `Removed ${APPLY_BATCH} in ${APPLY_BATCH} notes. Stopped with 2 notes to go.`,
  );
  expect(useUi.getState().message!.action?.label).toBe("Undo");
});

test("a failure part of the way is reported with what was done; nothing changed says so", async () => {
  await write("A.md", "old\n");
  const { last } = await found(query("old"));
  const selection = selectionOf(last.files, new Map());
  vi.spyOn(api, "replaceInFiles").mockRejectedValueOnce({ code: "io", message: "The disk is full." });
  expect(await applyReplace(query("old"), selection)).toBe(true);
  expect(useUi.getState().message).toMatchObject({
    text: "Nothing was replaced. Then it stopped: The disk is full.",
    tone: "error",
    action: undefined,
  });
  vi.restoreAllMocks();
  vi.spyOn(useVault.getState(), "refresh").mockResolvedValue();

  // The only note changed since the preview: an error, with the note named, and nothing to undo.
  await write("A.md", "old, edited\n");
  expect(await applyReplace(query("old"), selection)).toBe(true);
  expect(useUi.getState().message).toMatchObject({
    text: "Nothing was replaced. 1 note was left as it is: A.md (it changed since the preview).",
    tone: "error",
    action: undefined,
  });

  // Another vault opened meanwhile: nothing is said about this one.
  useUi.setState({ message: null });
  const fresh = (await found(query("old"))).last;
  const run = applyReplace(query("old"), selectionOf(fresh.files, new Map()));
  useVault.setState({ vault: { root: "/other", name: "Other", history_warning: null } });
  expect(await run).toBe(false);
  expect(useUi.getState().message).toBeNull();
});

test("the command opens the search panel with its replace part", () => {
  useUi.setState({ sidebarTab: "files", searchFocus: 0 });
  showReplace();
  expect(useReplace.getState().open).toBe(true);
  expect(useUi.getState().sidebarTab).toBe("search");
  expect(useUi.getState().searchFocus).toBe(1);
});
