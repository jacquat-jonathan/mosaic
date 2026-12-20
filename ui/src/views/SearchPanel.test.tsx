// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { api } from "../ipc/api";
import type { SearchHit } from "../ipc/types";
import { useUi } from "../state/ui";
import { useVault } from "../state/vault";
import { useWorkspace } from "../state/workspace";
import { SearchPanel } from "./SearchPanel";
import { usePdfJumps } from "../viewers/pdfJump";

const hit = (title: string): SearchHit => ({
  path: `Notes/${title}.md`,
  title,
  snippet: "Safe **bold** \uE000match\uE001 <img src=x>",
  score: 1,
  page: null,
  pdf: null,
});
beforeEach(() => {
  useUi.setState({ searchQuery: "", searchFocus: 0 });
  useVault.setState({ vault: { root: "/vault", name: "Vault" }, bookmarks: [], indexing: null });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

test("search results preserve plain-text snippets, keyboard opening and Escape clearing", async () => {
  vi.spyOn(api, "search").mockResolvedValue([hit("Found")]);
  const open = vi.spyOn(useWorkspace.getState(), "open").mockResolvedValue();
  const { container } = render(<SearchPanel />);
  const input = screen.getByRole("textbox", { name: "Search notes" });
  fireEvent.change(input, { target: { value: "match" } });
  await screen.findByTitle("Notes/Found.md");
  // Only the core's markers highlight; a `**` written in the note stays as text.
  expect([...container.querySelectorAll("mark")].map((m) => m.textContent)).toEqual(["match"]);
  expect(container.textContent).toContain("**bold**");
  expect(container.querySelector("img")).toBeNull();
  fireEvent.keyDown(input, { key: "Enter", metaKey: true });
  expect(open).toHaveBeenCalledWith("Notes/Found.md", { newTab: true });
  fireEvent.keyDown(input, { key: "Escape" });
  expect(screen.queryByTitle("Notes/Found.md")).toBeNull();
  expect(useUi.getState().searchQuery).toBe("");
});

test("search and bookmark failures retain retryable state", async () => {
  vi.spyOn(api, "search").mockRejectedValueOnce(new Error("Index unavailable")).mockResolvedValue([]);
  const save = vi
    .spyOn(api, "toggleBookmarks")
    .mockRejectedValueOnce(new Error("Read only"))
    .mockResolvedValue(["search:none"]);
  render(<SearchPanel />);
  const input = screen.getByRole("textbox", { name: "Search notes" });
  fireEvent.change(input, { target: { value: "none" } });
  expect((await screen.findByRole("alert")).textContent).toContain("Index unavailable");
  fireEvent.click(screen.getByRole("button", { name: "Retry search" }));
  await screen.findByText("No notes match this search.");
  expect(document.activeElement).toBe(input);
  fireEvent.click(screen.getByRole("button", { name: "Bookmark this search" }));
  expect((await screen.findByRole("alert")).textContent).toContain("Read only");
  expect(useVault.getState().bookmarks).toEqual([]);
  fireEvent.click(screen.getByRole("button", { name: "Bookmark this search" }));
  await screen.findByRole("button", { name: "Remove this search from Bookmarks" });
  expect(save).toHaveBeenCalledTimes(2);
  expect(useVault.getState().bookmarks).toEqual(["search:none"]);
});

test("late search results cannot replace a newer query or open stale hits", async () => {
  let resolve!: (value: SearchHit[]) => void;
  const search = vi
    .spyOn(api, "search")
    .mockImplementationOnce(
      () =>
        new Promise((done) => {
          resolve = done;
        }),
    )
    .mockResolvedValue([hit("New")]);
  const open = vi.spyOn(useWorkspace.getState(), "open").mockResolvedValue();
  render(<SearchPanel />);
  const input = screen.getByRole("textbox", { name: "Search notes" });
  fireEvent.change(input, { target: { value: "old" } });
  await waitFor(() => expect(search).toHaveBeenCalledWith("old", 100));
  fireEvent.change(input, { target: { value: "new" } });
  fireEvent.keyDown(input, { key: "Enter" });
  expect(open).not.toHaveBeenCalled();
  await screen.findByTitle("Notes/New.md");
  await act(async () => resolve([hit("Old")]));
  expect(screen.queryByTitle("Notes/Old.md")).toBeNull();
});

test("clearing a query during a bookmark save keeps acknowledged state without stealing focus", async () => {
  let resolve!: (value: string[]) => void;
  vi.spyOn(api, "search").mockResolvedValue([]);
  vi.spyOn(api, "toggleBookmarks").mockImplementation(
    () =>
      new Promise((done) => {
        resolve = done;
      }),
  );
  render(<SearchPanel />);
  const input = screen.getByRole("textbox", { name: "Search notes" });
  fireEvent.change(input, { target: { value: "save me" } });
  fireEvent.click(screen.getByRole("button", { name: "Bookmark this search" }));
  input.focus();
  fireEvent.change(input, { target: { value: "" } });
  await act(async () => resolve(["search:save me"]));
  expect(useVault.getState().bookmarks).toEqual(["search:save me"]);
  expect(document.activeElement).toBe(input);
});

test("a save elsewhere refreshes the results in place instead of emptying the list", async () => {
  let release!: (hits: SearchHit[]) => void;
  const search = vi
    .spyOn(api, "search")
    .mockResolvedValueOnce([hit("Found")])
    .mockImplementationOnce(
      () =>
        new Promise((done) => {
          release = done;
        }),
    );
  render(<SearchPanel />);
  fireEvent.change(screen.getByRole("textbox", { name: "Search notes" }), { target: { value: "match" } });
  await screen.findByTitle("Notes/Found.md");
  act(() => useVault.getState().touched());
  await waitFor(() => expect(search).toHaveBeenCalledTimes(2));
  // While the results are fetched again they stay, and nothing says "Searching…".
  expect(screen.getByTitle("Notes/Found.md")).toBeTruthy();
  expect(screen.queryByText(/Searching/)).toBeNull();
  await act(async () => release([hit("Found"), hit("New")]));
  await screen.findByTitle("Notes/New.md");
});

test("a PDF hit shows its page and opens the PDF there; a highlight hit offers its PDF page", async () => {
  usePdfJumps.setState({ jumps: {} });
  vi.spyOn(api, "search").mockResolvedValue([
    {
      path: "Papers/Cells.pdf",
      title: "Cells.pdf",
      snippet: "\uE000Mitochondria\uE001 produce",
      score: 2,
      page: 4,
      pdf: null,
    },
    {
      path: "Papers/Cells highlights.md",
      title: "Cells highlights",
      snippet: "\uE000Mitochondria\uE001 quote",
      score: 1,
      page: 7,
      pdf: "Papers/Cells.pdf",
    },
  ]);
  const open = vi.spyOn(useWorkspace.getState(), "open").mockResolvedValue();
  render(<SearchPanel />);
  fireEvent.change(screen.getByRole("textbox", { name: "Search notes" }), { target: { value: "mitochondria" } });
  const pdf = await screen.findByRole("button", { name: /Cells\.pdf.*p\. 4/ });
  fireEvent.click(pdf);
  await waitFor(() => expect(open).toHaveBeenCalledWith("Papers/Cells.pdf", { newTab: false }));
  await waitFor(() => expect(usePdfJumps.getState().jumps["Papers/Cells.pdf"]?.page).toBe(4));
  // The highlights note opens as a note; its button opens the quoted page.
  fireEvent.click(screen.getByRole("button", { name: /^Cells highlights/ }));
  await waitFor(() => expect(open).toHaveBeenLastCalledWith("Papers/Cells highlights.md", { newTab: false }));
  expect(usePdfJumps.getState().jumps["Papers/Cells.pdf"]?.page).toBe(4);
  fireEvent.click(screen.getByRole("button", { name: "Open Cells.pdf at p. 7" }));
  await waitFor(() => expect(usePdfJumps.getState().jumps["Papers/Cells.pdf"]?.page).toBe(7));
});

/** `total` hits for any query, served a page at a time as the core does (`limit` after `offset`). */
const many = (total: number) => {
  const all = Array.from({ length: total }, (_, index) => hit(`Hit ${index + 1}`));
  return vi
    .spyOn(api, "search")
    .mockImplementation(async (_query, limit = 50, offset = 0) => all.slice(offset, offset + limit));
};
/** The results list (found by its label: a role query over thousands of rows is slow). */
const results = () => document.querySelector<HTMLElement>('[role="list"][aria-label="Search results"]')!;
const rows = () => results().children as HTMLCollectionOf<HTMLElement>;
/** The status line that says what the search found. */
const found = () => document.querySelector(".search-summary")!.textContent;
/** Scrolls the results to their end, as jsdom lays nothing out: a list two screens high. */
const scrollToEnd = () => {
  const box = results();
  for (const [key, value] of Object.entries({ scrollHeight: 1200, clientHeight: 600 }))
    Object.defineProperty(box, key, { configurable: true, value });
  box.scrollTop = 600;
  fireEvent.scroll(box);
};
const searchFor = (value: string) =>
  fireEvent.change(screen.getByRole("textbox", { name: "Search notes" }), { target: { value } });
/** The line under the results (the button in it is found directly: thousands of rows make role queries slow). */
const footer = () => results().nextElementSibling?.textContent;
const showMore = () => results().nextElementSibling!.querySelector("button")!;
const focusedRow = () => document.activeElement?.closest('[role="listitem"]');

test("5,000 hits draw one page of rows; scrolling and the button add pages until all are shown", async () => {
  const search = many(5000);
  render(<SearchPanel />);
  searchFor("hit");
  await screen.findByTitle("Notes/Hit 1.md");
  // Only the first page is in the list, each row saying where it is in a list whose end isn't known.
  expect(rows().length).toBe(100);
  expect(found()).toMatch(/^100\+ results · /);
  expect([rows()[0].getAttribute("aria-posinset"), rows()[0].getAttribute("aria-setsize")]).toEqual(["1", "-1"]);
  expect(footer()).toBe("Showing the first 100 results.Show more results");
  scrollToEnd();
  await waitFor(() => expect(rows().length).toBe(200));
  expect(search).toHaveBeenLastCalledWith("hit", 100, 100);
  // The status said once what the search found; a page added later doesn't say it again.
  expect(found()).toMatch(/^100\+ results · /);
  for (let page = 2; page < 50; page++) {
    fireEvent.click(showMore());
    await waitFor(() => expect(rows().length).toBe((page + 1) * 100));
  }
  // The 50th page was full, so one more is asked for: it is empty, and the end is said.
  fireEvent.click(showMore());
  await waitFor(() => expect(footer()).toBe("All 5,000 results shown."));
  expect(rows().length).toBe(5000);
  expect(rows()[4999].getAttribute("aria-setsize")).toBe("5000");
  expect(rows()[4999].getAttribute("aria-posinset")).toBe("5000");
  expect(results().nextElementSibling?.querySelector("button")).toBeNull();
}, 30_000);

test("paging stops at the core's 10,000 with a message to narrow the search", async () => {
  // A refresh asks for every hit on screen at once: this one finds the 9,900 already listed.
  const search = many(20_000);
  render(<SearchPanel />);
  searchFor("hit");
  await screen.findByTitle("Notes/Hit 1.md");
  for (let page = 1; page < 99; page++) {
    fireEvent.click(showMore());
    await waitFor(() => expect(rows().length).toBe((page + 1) * 100));
  }
  fireEvent.click(showMore());
  await waitFor(() => expect(footer()).toBe("Showing the first 10,000 results. Narrow the search to see the rest."));
  expect(rows().length).toBe(10_000);
  expect(search).toHaveBeenLastCalledWith("hit", 100, 9900);
  scrollToEnd();
  await new Promise((done) => setTimeout(done, 20));
  expect(search).toHaveBeenLastCalledWith("hit", 100, 9900);
}, 60_000);

test("a page that comes back after a new search is dropped; a failed page keeps the rows and can be retried", async () => {
  const all = Array.from({ length: 300 }, (_, index) => hit(`Old ${index + 1}`));
  let late!: (value: SearchHit[]) => void;
  const search = vi
    .spyOn(api, "search")
    .mockResolvedValueOnce(all.slice(0, 100))
    .mockImplementationOnce(
      () =>
        new Promise((done) => {
          late = done;
        }),
    )
    .mockResolvedValueOnce(Array.from({ length: 100 }, (_, index) => hit(`New ${index + 1}`)))
    .mockRejectedValueOnce(new Error("The index is busy."))
    .mockResolvedValueOnce([hit("New 101")]);
  render(<SearchPanel />);
  searchFor("old");
  await screen.findByTitle("Notes/Old 1.md");
  fireEvent.click(screen.getByRole("button", { name: "Show more results" }));
  expect(screen.getByRole("button", { name: "Loading more…" })).toBeTruthy();
  searchFor("new");
  await screen.findByTitle("Notes/New 1.md");
  // The old search's second page arrives now: nothing of it is added to the new list.
  await act(async () => late(all.slice(100, 200)));
  expect(rows().length).toBe(100);
  expect(screen.queryByTitle("Notes/Old 101.md")).toBeNull();
  expect(rows()[0].textContent).toContain("New 1");

  fireEvent.click(screen.getByRole("button", { name: "Show more results" }));
  expect((await screen.findByRole("alert")).textContent).toBe(
    "Couldn’t load more results: The index is busy.Try again",
  );
  expect(rows().length).toBe(100);
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  await screen.findByText("All 101 results shown.");
  expect(search).toHaveBeenLastCalledWith("new", 100, 100);
  expect(screen.queryByRole("alert")).toBeNull();
});

test("the keyboard moves through the results, loads the next page past the last row, and types into the field", async () => {
  const search = many(150);
  const open = vi.spyOn(useWorkspace.getState(), "open").mockResolvedValue();
  render(<SearchPanel />);
  const input = screen.getByRole("textbox", { name: "Search notes" });
  searchFor("hit");
  await screen.findByTitle("Notes/Hit 1.md");
  fireEvent.keyDown(input, { key: "ArrowDown" });
  expect(document.activeElement).toBe(screen.getByTitle("Notes/Hit 1.md"));
  fireEvent.keyDown(document.activeElement!, { key: "ArrowDown" });
  expect(document.activeElement).toBe(screen.getByTitle("Notes/Hit 2.md"));
  // End goes to the last row on hand, without asking for more.
  fireEvent.keyDown(document.activeElement!, { key: "End" });
  expect(document.activeElement).toBe(screen.getByTitle("Notes/Hit 100.md"));
  expect(search).toHaveBeenCalledTimes(1);
  // Past the last row the next page comes, and focus goes on to its first row.
  fireEvent.keyDown(document.activeElement!, { key: "ArrowDown" });
  await waitFor(() => expect(document.activeElement).toBe(screen.getByTitle("Notes/Hit 101.md")));
  expect(focusedRow()?.getAttribute("aria-posinset")).toBe("101");
  expect(focusedRow()?.getAttribute("aria-setsize")).toBe("150");
  expect(footer()).toBe("All 150 results shown.");
  fireEvent.click(document.activeElement!);
  await waitFor(() => expect(open).toHaveBeenCalledWith("Notes/Hit 101.md", { newTab: false }));
  fireEvent.keyDown(document.activeElement!, { key: "Home" });
  expect(document.activeElement).toBe(screen.getByTitle("Notes/Hit 1.md"));
  fireEvent.keyDown(document.activeElement!, { key: "ArrowUp" });
  expect(document.activeElement).toBe(input);
  // A letter typed on a result goes to the search field (the browser then types it there).
  fireEvent.keyDown(input, { key: "ArrowDown" });
  fireEvent.keyDown(document.activeElement!, { key: "s" });
  expect(document.activeElement).toBe(input);
});

test("a refresh keeps every loaded page and the focused hit; a focused hit that left passes focus to its neighbour", async () => {
  const all = Array.from({ length: 200 }, (_, index) => hit(`Hit ${index + 1}`));
  let listed = all;
  const search = vi
    .spyOn(api, "search")
    .mockImplementation(async (_query, limit = 50, offset = 0) => listed.slice(offset, offset + limit));
  render(<SearchPanel />);
  searchFor("hit");
  await screen.findByTitle("Notes/Hit 1.md");
  scrollToEnd();
  await waitFor(() => expect(rows().length).toBe(200));
  const kept = screen.getByTitle("Notes/Hit 150.md");
  kept.focus();
  // A save elsewhere asks again for all 200 at once; the row is the same element, still focused.
  listed = all.filter((one) => one.title !== "Hit 3");
  act(() => useVault.getState().touched());
  await waitFor(() => expect(rows().length).toBe(199));
  expect(search).toHaveBeenLastCalledWith("hit", 200);
  expect(document.activeElement).toBe(kept);
  expect(screen.getByTitle("Notes/Hit 150.md")).toBe(kept);
  // Now the focused hit itself goes: the row that takes its place is focused, not the page.
  listed = listed.filter((one) => one.title !== "Hit 150");
  act(() => useVault.getState().touched());
  await waitFor(() => expect(rows().length).toBe(198));
  expect(document.activeElement).toBe(screen.getByTitle("Notes/Hit 151.md"));
});
