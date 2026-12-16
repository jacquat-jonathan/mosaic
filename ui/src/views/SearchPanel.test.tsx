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
