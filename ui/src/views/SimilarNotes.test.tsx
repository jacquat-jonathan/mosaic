// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { api } from "../ipc/api";
import { useVault } from "../state/vault";
import { useWorkspace } from "../state/workspace";
import { requestSimilarNotes, SimilarNotes } from "./SimilarNotes";

beforeEach(() => {
  useVault.setState({ vault: { root: "/v", name: "V" }, revision: 0 });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const note = {
  path: "Papers/Organelles.md",
  title: "Organelles",
  score: 3.2,
  excerpt: "Parts of a cell.",
  linked: false,
  reasons: ["tags: #biology", "both link to Cells.pdf"],
};

test("similar notes load when opened, show why they rank, and open on click", async () => {
  const similar = vi
    .spyOn(api, "similarNotes")
    .mockResolvedValue([note, { ...note, path: "L.md", title: "L", linked: true }]);
  const open = vi.spyOn(useWorkspace.getState(), "open").mockResolvedValue();
  render(<SimilarNotes path="Biology.md" root="/v" revision={0} />);
  expect(similar).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: /Similar notes/ }));
  expect(await screen.findAllByText("Parts of a cell.", { selector: "p" })).toHaveLength(2);
  expect(screen.getAllByText("tags: #biology · both link to Cells.pdf")).toHaveLength(2);
  expect(screen.getByRole("button", { name: "L linked" })).toBeTruthy();
  expect(similar).toHaveBeenCalledWith("Biology.md", 10);
  fireEvent.click(screen.getByRole("button", { name: "Organelles" }));
  await waitFor(() => expect(open).toHaveBeenCalledWith("Papers/Organelles.md", { newTab: false }));
});

test("an empty result and a failure are told apart; the command opens the section", async () => {
  const similar = vi.spyOn(api, "similarNotes").mockRejectedValueOnce(new Error("index busy")).mockResolvedValue([]);
  render(<SimilarNotes path="Biology.md" root="/v" revision={0} />);
  requestSimilarNotes();
  expect((await screen.findByRole("alert")).textContent).toContain("index busy");
  fireEvent.click(screen.getByRole("button", { name: "Retry similar notes" }));
  expect(await screen.findByText("No related notes found by links, tags, folder or shared words.")).toBeTruthy();
  expect(similar).toHaveBeenCalledTimes(2);
  expect(screen.getByRole("button", { name: /Similar notes/ }).getAttribute("aria-expanded")).toBe("true");
});
