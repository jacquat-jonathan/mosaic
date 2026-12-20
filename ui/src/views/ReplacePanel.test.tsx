// @vitest-environment jsdom
// The replace part of the search panel, on the mock vault.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { api } from "../ipc/api";
import { mockInvoke, resetMock } from "../ipc/mock";
import type { ReplaceFile, ReplacePreview } from "../ipc/types";
import * as buffers from "../state/buffers";
import { useReplace } from "../state/replace";
import { useUi } from "../state/ui";
import { useVault } from "../state/vault";
import { useWorkspace } from "../state/workspace";
import { replaceRows } from "./ReplacePanel";
import { SearchPanel } from "./SearchPanel";

const read = async (path: string) => ((await mockInvoke("read_file", { path })) as { content: string }).content;
const write = (path: string, content: string) => mockInvoke("write_file", { path, content, expectedHash: null });
const find = (value: string) =>
  fireEvent.change(screen.getByRole("textbox", { name: "Search notes" }), { target: { value } });
const replaceWith = (value: string) =>
  fireEvent.change(screen.getByRole("textbox", { name: "Replace with" }), { target: { value } });
const list = () => screen.getByRole("list", { name: "Replacements" });
/** Scrolls `box` to its end, as jsdom lays nothing out: 600 px of a list 600 px high. */
const scrollToEnd = (box: HTMLElement) => {
  for (const [key, value] of Object.entries({ scrollHeight: 1200, clientHeight: 600 }))
    Object.defineProperty(box, key, { configurable: true, value });
  box.scrollTop = 600;
  fireEvent.scroll(box);
};
/** The line that says how much was found (a notice beside it is a status too). */
const summary = () => document.querySelector(".replace-summary .mds-hint")!.textContent;
/** What is read out: the same line without how far the search or the replace has got. */
const announced = () => document.querySelector(".replace-summary [role=status]")!.textContent;
const box = (name: string | RegExp) => screen.getByRole("checkbox", { name }) as HTMLInputElement;
const page = (over: Partial<ReplacePreview>): ReplacePreview => ({
  files: [],
  skipped: [],
  searched: 0,
  total: null,
  unsearched: 0,
  next: null,
  capped: false,
  ...over,
});
const file = (path: string, changes: number): ReplaceFile => ({
  path,
  hash: `h-${path}`,
  matches: Array.from({ length: changes }, (_, index) => ({
    index,
    line: index + 1,
    before: "an ",
    matched: "old",
    replacement: "new",
    after: " thing",
  })),
});

beforeEach(async () => {
  resetMock();
  useUi.setState({ searchQuery: "", searchFocus: 0, message: null });
  useReplace.setState({ open: true, replace: "", matchCase: false, wholeWord: false, regex: false });
  useVault.setState({
    vault: { root: "/vault", name: "Vault", history_warning: null },
    bookmarks: [],
    indexing: null,
    revision: 0,
  });
  useWorkspace.setState({ buffers: {} });
  vi.spyOn(useVault.getState(), "refresh").mockImplementation(async () => {
    useVault.setState((s) => ({ revision: s.revision + 1 }));
  });
  await write("Notes/A.md", "---\ntitle: old plan\n---\nAn Old thing and an old one.\n");
  await write("Notes/B.md", "[[old note]]\n");
  await write("Other.txt", "nothing\n");
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  useReplace.setState({ open: false, replace: "", matchCase: false, wholeWord: false, regex: false });
});

test("the preview is rows of files and changes, flat, with what is opted out", () => {
  const rows = replaceRows([file("A.md", 2), file("B.md", 1)], new Map([["A.md", new Set([1])]]));
  expect(rows.map((row) => [row.kind, row.key, row.chosen])).toEqual([
    ["file", "A.md", 1],
    ["match", "A.md\n0", true],
    ["match", "A.md\n1", false],
    ["file", "B.md", 1],
    ["match", "B.md\n0", true],
  ]);
});

test("each change is listed with its line; one opted out is left alone, and Undo puts the rest back", async () => {
  render(<SearchPanel />);
  expect(summary()).toBe("Type the text to find above.");
  find("old");
  replaceWith("new");
  await waitFor(() => expect(summary()).toBe("4 replacements in 2 notes"));
  // The search's own list and its bookmark button give way to the replace.
  expect(screen.queryByRole("list", { name: "Search results" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Bookmark this search" })).toBeNull();
  const rows = within(list()).getAllByRole("listitem");
  expect(rows.map((row) => row.textContent)).toEqual([
    "Notes/A.md3",
    "2title: oldnew plan",
    "4An Oldnew thing and an old one.",
    "4An Old thing and an oldnew one.",
    "Notes/B.md1",
    "1[[oldnew note]]",
  ]);
  expect(rows[1].querySelector("del")?.textContent).toBe("old");
  expect(rows[1].querySelector("ins")?.textContent).toBe("new");

  // The frontmatter title stays as it is.
  fireEvent.click(box("Line 2: “old” becomes “new”"));
  expect(summary()).toBe("4 replacements in 2 notes · 3 selected");
  const whole = box("Notes/A.md: 3 replacements");
  expect(whole.checked).toBe(false);
  expect(whole.indeterminate).toBe(true);
  expect(within(list()).getAllByRole("listitem")[0].textContent).toBe("Notes/A.md2 of 3");
  // A file's box takes all of its changes out, and brings them all back.
  fireEvent.click(whole);
  expect(summary()).toBe("4 replacements in 2 notes");
  fireEvent.click(whole);
  expect(screen.getByRole("button", { name: "Replace 1 in 1 note…" })).toBeTruthy();
  fireEvent.click(whole);
  fireEvent.click(box("Line 2: “old” becomes “new”"));

  // Enter in the replace field asks once, saying what will happen.
  fireEvent.keyDown(screen.getByRole("textbox", { name: "Replace with" }), { key: "Enter" });
  const dialog = screen.getByRole("dialog", { name: "Replace in 2 notes?" });
  expect(dialog.textContent).toContain("Replaces “old” with “new” 3 times in 2 notes.");
  fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(await read("Notes/B.md")).toBe("[[old note]]\n");
  fireEvent.click(screen.getByRole("button", { name: "Replace 3 in 2 notes…" }));
  fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Replace" }));

  await waitFor(() => expect(useUi.getState().message?.text).toBe("Replaced 3 in 2 notes."));
  expect(await read("Notes/A.md")).toBe("---\ntitle: old plan\n---\nAn new thing and an new one.\n");
  expect(await read("Notes/B.md")).toBe("[[new note]]\n");
  // The list is made again: what was opted out is still there to replace.
  await waitFor(() => expect(summary()).toBe("1 replacement in 1 note"));
  expect(within(list()).getAllByRole("listitem").length).toBe(2);

  act(() => useUi.getState().message!.action!.run());
  await waitFor(() => expect(useUi.getState().message?.text).toBe("Undid: Replaced “old” with “new” (2 notes)."));
  expect(await read("Notes/B.md")).toBe("[[old note]]\n");
  await waitFor(() => expect(summary()).toBe("4 replacements in 2 notes"));
});

test("options narrow the matches, a pattern puts groups back, and one that can't run says why", async () => {
  render(<SearchPanel />);
  find("old");
  replaceWith("new");
  await waitFor(() => expect(summary()).toBe("4 replacements in 2 notes"));
  const matchCase = screen.getByRole("button", { name: "Match case" });
  expect(matchCase.getAttribute("aria-pressed")).toBe("false");
  fireEvent.click(matchCase);
  expect(matchCase.getAttribute("aria-pressed")).toBe("true");
  await waitFor(() => expect(summary()).toBe("3 replacements in 2 notes"));
  fireEvent.click(matchCase);
  find("ol");
  fireEvent.click(screen.getByRole("button", { name: "Whole word" }));
  await waitFor(() => expect(summary()).toBe("No matches."));
  expect(screen.queryByRole("button", { name: /^Replace \d/ })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Whole word" }));

  // A pattern: the hint under each field says how it reads.
  fireEvent.click(screen.getByRole("button", { name: "Regular expression" }));
  expect(screen.getByText("$1 puts a group back, \\n starts a new line.")).toBeTruthy();
  expect(screen.getByText(/^A regular expression; \^ and \$ are line ends\./)).toBeTruthy();
  find("\\[\\[(\\w+) (\\w+)\\]\\]");
  replaceWith("[[$2 $1]]");
  await waitFor(() => expect(summary()).toBe("1 replacement in 1 note"));
  expect(within(list()).getAllByRole("listitem")[1].textContent).toBe("1[[old note]][[note old]]");
  find("(");
  expect((await screen.findByRole("alert")).textContent).toMatch(/^Not a regular expression Mosaic can run: /);
  expect(summary()).toBe("");
  expect(within(list()).queryAllByRole("listitem")).toEqual([]);
  find("a*");
  await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("can match nothing at all"));
  fireEvent.click(screen.getByRole("button", { name: "Regular expression" }));

  // The search field's filters narrow it, and an empty replacement removes.
  find("old path:Notes/B.md");
  replaceWith("");
  await waitFor(() => expect(summary()).toBe("1 replacement in 1 note"));
  expect(box("Line 1: remove “old”").checked).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "Remove 1 in 1 note…" }));
  const dialog = screen.getByRole("dialog", { name: "Remove in 1 note?" });
  expect(dialog.textContent).toContain("Removes “old” once in 1 note. Nothing is put in its place.");
  fireEvent.click(within(dialog).getByRole("button", { name: "Remove" }));
  await waitFor(() => expect(useUi.getState().message?.text).toBe("Removed 1 in 1 note."));
  expect(await read("Notes/B.md")).toBe("[[ note]]\n");
});

test("a long search shows how far it is and can be stopped; too many matches are capped, with the number", async () => {
  const pages: ((value: ReplacePreview) => void)[] = [];
  const asked = vi.spyOn(api, "previewReplace").mockImplementation(
    () =>
      new Promise((resolve) => {
        pages.push(resolve);
      }),
  );
  useReplace.setState({ replace: "new" });
  render(<SearchPanel />);
  find("old");
  expect(summary()).toBe("Looking for matches…");
  await waitFor(() => expect(pages.length).toBe(1));
  expect(screen.queryByRole("button", { name: "Stop" })).toBeNull();
  await act(async () => pages[0](page({ files: [file("A.md", 2)], searched: 500, total: 20000, next: "A.md" })));
  expect(summary()).toBe("Looking for matches… 500 of 20,000 files");
  // Progress is shown, not read out page by page: the status says the search runs, then its result.
  expect(announced()).toBe("Looking for matches…");
  // Not replaceable while the search runs.
  expect((screen.getByRole("button", { name: "Replace 2 in 1 note…" }) as HTMLButtonElement).disabled).toBe(true);
  await waitFor(() => expect(pages.length).toBe(2));
  fireEvent.click(screen.getByRole("button", { name: "Stop" }));
  expect(summary()).toBe("2 replacements in 1 note · stopped after 500 of 20,000 files");
  // A page that arrives after the stop is dropped; what was listed can be replaced.
  await act(async () => pages[1](page({ files: [file("B.md", 1)], searched: 500 })));
  expect(within(list()).getAllByRole("listitem").length).toBe(3);
  expect((screen.getByRole("button", { name: "Replace 2 in 1 note…" }) as HTMLButtonElement).disabled).toBe(false);
  // A change in the vault doesn't start a stopped search again; "Search again" does.
  act(() => useVault.setState((s) => ({ revision: s.revision + 1 })));
  await new Promise((done) => setTimeout(done, 400));
  expect(asked).toHaveBeenCalledTimes(2);
  fireEvent.click(screen.getByRole("button", { name: "Search again" }));
  await waitFor(() => expect(pages.length).toBe(3));

  // 2 files with 400 changes: the first 300 rows are drawn, the rest as the list is scrolled.
  await act(async () =>
    pages[2](
      page({
        files: [file("A.md", 200), file("B.md", 200)],
        skipped: [{ path: "Data.json", error: "the result would not be valid JSON" }],
        searched: 3,
        total: 9,
        unsearched: 2,
        capped: true,
      }),
    ),
  );
  expect(summary()).toBe("400 replacements in 2 notes");
  expect(screen.getByText(/^Too many matches to list at once\. These are the first 400;/)).toBeTruthy();
  expect(
    screen.getByText(
      "1 note is left as it is: Data.json (the result would not be valid JSON). 2 files were not searched (over 2 MB, or not text).",
    ),
  ).toBeTruthy();
  expect(within(list()).getAllByRole("listitem").length).toBe(300);
  expect(screen.queryByRole("button", { name: /^Show more/ })).toBeNull();
  scrollToEnd(list());
  expect(within(list()).getAllByRole("listitem").length).toBe(402);

  // A failure that is not about the query can be tried again.
  asked.mockRejectedValueOnce({ code: "io", message: "The index is busy." });
  find("other");
  expect((await screen.findByRole("alert")).textContent).toContain("The index is busy.");
  fireEvent.click(within(screen.getByRole("alert")).getByRole("button", { name: "Search again" }));
  await waitFor(() => expect(pages.length).toBe(4));
  await act(async () => pages[3](page({ searched: 9, total: 9 })));
  expect(summary()).toBe("No matches.");
});

test("a replace under way shows its progress and can be stopped; a file's name opens it", async () => {
  const open = vi.spyOn(useWorkspace.getState(), "open").mockResolvedValue();
  let finish!: () => void;
  const real = api.replaceInFiles;
  vi.spyOn(api, "replaceInFiles").mockImplementation(async (...args) => {
    await new Promise<void>((done) => {
      finish = done;
    });
    return real(...args);
  });
  render(<SearchPanel />);
  find("old");
  replaceWith("new");
  await waitFor(() => expect(summary()).toBe("4 replacements in 2 notes"));
  fireEvent.click(screen.getByRole("button", { name: "Notes/A.md" }), { metaKey: true });
  expect(open).toHaveBeenCalledWith("Notes/A.md", { newTab: true });

  fireEvent.click(screen.getByRole("button", { name: "Replace 4 in 2 notes…" }));
  fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Replace" }));
  await waitFor(() => expect(summary()).toBe("Replacing… 0 of 2 notes"));
  expect(announced()).toBe("Replacing…");
  expect(box("Notes/A.md: 3 replacements").disabled).toBe(true);
  expect((screen.getByRole("textbox", { name: "Replace with" }) as HTMLInputElement).disabled).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "Stop" }));
  await waitFor(() => expect(finish).toBeTypeOf("function"));
  await act(async () => finish());
  await waitFor(() => expect(useUi.getState().message?.text).toBe("Replaced 4 in 2 notes."));
  await waitFor(() => expect(summary()).toBe("No matches."));
});

test("a replace is reported with its Undo even when the file list can't be refreshed after it", async () => {
  render(<SearchPanel />);
  find("old");
  replaceWith("new");
  await waitFor(() => expect(summary()).toBe("4 replacements in 2 notes"));
  vi.mocked(useVault.getState().refresh).mockRejectedValueOnce(new Error("The vault can't be listed."));
  fireEvent.click(screen.getByRole("button", { name: "Replace 4 in 2 notes…" }));
  fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Replace" }));
  await waitFor(() =>
    expect(useUi.getState().message).toMatchObject({
      text: "Replaced 4 in 2 notes. The file list could not be refreshed: The vault can't be listed.",
      tone: "error",
      action: { label: "Undo" },
    }),
  );
  // The list is made again from what the vault now holds.
  await waitFor(() => expect(summary()).toBe("No matches."));
});

test("a replace that can't start says why in the status message", async () => {
  // A save of an open note is on its way and fails: nothing is replaced.
  useWorkspace.setState({ buffers: { "Notes/A.md": {} } } as never);
  vi.spyOn(buffers, "savesSettled").mockRejectedValueOnce(new Error("The note could not be saved."));
  render(<SearchPanel />);
  find("old");
  replaceWith("new");
  await waitFor(() => expect(summary()).toBe("4 replacements in 2 notes"));
  fireEvent.click(screen.getByRole("button", { name: "Replace 4 in 2 notes…" }));
  fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Replace" }));
  await waitFor(() =>
    expect(useUi.getState().message).toMatchObject({ text: "The note could not be saved.", tone: "error" }),
  );
  expect(await read("Notes/B.md")).toBe("[[old note]]\n");
});

test("closing the replace part brings the search back; the toggle says whether it is open", async () => {
  vi.spyOn(api, "search").mockResolvedValue([]);
  render(<SearchPanel />);
  const toggle = screen.getByRole("button", { name: "Replace" });
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  find("old");
  expect(api.search).not.toHaveBeenCalled();
  fireEvent.click(toggle);
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  expect(screen.queryByRole("textbox", { name: "Replace with" })).toBeNull();
  await screen.findByText("No notes match this search.");
  expect(api.search).toHaveBeenCalledWith("old", 100);
});

test("a long preview draws rows as it is scrolled; boxes keep their state before they are drawn, All acts on every row, and keys move between rows", async () => {
  // 202 notes and 405 changes: Notes/A.md and B.md, then 200 more with one change each.
  for (let n = 0; n < 200; n++) await write(`Many/N${String(n).padStart(3, "0")}.md`, "an old thing\n");
  render(<SearchPanel />);
  find("old");
  replaceWith("new");
  await waitFor(() => expect(summary()).toBe("204 replacements in 202 notes"));
  const drawn = () => list().children as HTMLCollectionOf<HTMLElement>;
  expect(drawn().length).toBe(300);
  // Each row says where it is among all of them, drawn or not.
  expect([drawn()[0].getAttribute("aria-posinset"), drawn()[0].getAttribute("aria-setsize")]).toEqual(["1", "406"]);

  // Keys move from box to box; past the last drawn row the next rows are drawn and focus goes on.
  const first = drawn()[0].querySelector("input")!;
  first.focus();
  fireEvent.keyDown(first, { key: "ArrowDown" });
  expect(document.activeElement).toBe(drawn()[1].querySelector("input"));
  fireEvent.keyDown(document.activeElement!, { key: "End" });
  expect(document.activeElement).toBe(drawn()[299].querySelector("input"));
  fireEvent.keyDown(document.activeElement!, { key: "ArrowDown" });
  await waitFor(() => expect(document.activeElement).toBe(drawn()[300].querySelector("input")));
  expect(drawn().length).toBe(406);
  fireEvent.keyDown(document.activeElement!, { key: "Home" });
  expect(document.activeElement).toBe(first);

  // A box's state is the data's, not the row's: a row drawn later shows it, and All acts on every row.
  const all = screen.getByRole("checkbox", { name: "All" }) as HTMLInputElement;
  fireEvent.click(all);
  expect(summary()).toBe("204 replacements in 202 notes · 0 selected");
  expect([...list().querySelectorAll("input")].every((input) => !(input as HTMLInputElement).checked)).toBe(true);
  expect(screen.getByRole("button", { name: /^Replace 0 in 0 notes/ })).toHaveProperty("disabled", true);
  fireEvent.click(all);
  expect(summary()).toBe("204 replacements in 202 notes");
  expect(all.checked).toBe(true);
  const last = drawn()[405].querySelector("input")!;
  fireEvent.click(last);
  expect(summary()).toBe("204 replacements in 202 notes · 203 selected");
  expect(all.indeterminate).toBe(true);
});

test("an opted-out change keeps its state while it is not drawn, until it is scrolled to", async () => {
  for (let n = 0; n < 200; n++) await write(`Many/N${String(n).padStart(3, "0")}.md`, "an old thing\n");
  render(<SearchPanel />);
  find("old");
  replaceWith("new");
  await waitFor(() => expect(summary()).toBe("204 replacements in 202 notes"));
  // With every box off, one file drawn now is turned back on; the files not drawn yet stay off.
  fireEvent.click(screen.getByRole("checkbox", { name: "All" }));
  fireEvent.click(box("Many/N000.md: 1 replacement"));
  expect(summary()).toBe("204 replacements in 202 notes · 1 selected");
  expect(list().children.length).toBe(300);
  expect(screen.queryByRole("checkbox", { name: "Notes/A.md: 3 replacements" })).toBeNull();
  scrollToEnd(list());
  expect(list().children.length).toBe(406);
  expect(box("Notes/A.md: 3 replacements").checked).toBe(false);
  expect(box("Notes/B.md: 1 replacement").checked).toBe(false);
  expect(box("Many/N000.md: 1 replacement").checked).toBe(true);
  expect(screen.getByRole("button", { name: /^Replace 1 in 1 note…/ })).toBeTruthy();
});
