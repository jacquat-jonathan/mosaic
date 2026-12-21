// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { api } from "../ipc/api";
import type { TagRenamePreview, TagRenamed } from "../ipc/types";
import { requestTagRename, useTagRename } from "../state/tagRename";
import { useUi } from "../state/ui";
import { useVault } from "../state/vault";
import { useWorkspace } from "../state/workspace";
import { TagRenameDialog } from "./TagRenameDialog";

const preview = (over: Partial<TagRenamePreview> = {}): TagRenamePreview => ({
  from: "draft",
  to: "idea",
  unchanged: false,
  merge: false,
  notes_with_target: 0,
  nested: [],
  files: [
    { path: "A.md", hash: "a1", occurrences: 2 },
    { path: "B.md", hash: "b1", occurrences: 1 },
  ],
  skipped: [],
  bookmarks: 0,
  ...over,
});
const renamed = (over: Partial<TagRenamed> = {}): TagRenamed => ({
  from: "draft",
  to: "idea",
  unchanged: false,
  merge: false,
  nested: [],
  changed: ["A.md", "B.md"],
  occurrences: 3,
  skipped: [],
  proposed: [],
  bookmarks: 0,
  operation: 5,
  ...over,
});

let refresh: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  useVault.setState({ vault: { root: "/vault", name: "Vault", history_warning: null } });
  useUi.setState({ message: null });
  vi.spyOn(api, "tags").mockResolvedValue([
    { tag: "draft", count: 2 },
    { tag: "idea", count: 3 },
  ]);
  refresh = vi.spyOn(useVault.getState(), "refresh").mockResolvedValue();
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  useTagRename.setState({ request: null, done: null });
});

const typeName = (value: string) => fireEvent.change(screen.getByLabelText("New name"), { target: { value } });
const line = () => screen.getByRole("status").textContent;

test("previews the rename as the name is typed, renames with the preview's files and offers Undo", async () => {
  const check = vi.spyOn(api, "previewTagRename").mockResolvedValue(preview());
  const rename = vi.spyOn(api, "renameTag").mockResolvedValue(renamed());
  const reload = vi.spyOn(useWorkspace.getState(), "reload").mockResolvedValue();
  useWorkspace.setState({
    buffers: { "A.md": { dirty: false }, "B.md": { dirty: true } } as never,
  });
  act(() => requestTagRename("draft"));
  render(<TagRenameDialog />);
  const name = screen.getByLabelText("New name") as HTMLInputElement;
  // The tag's own name is there to type over, selected.
  expect(name.value).toBe("draft");
  await waitFor(() => expect(document.activeElement).toBe(name));
  expect((screen.getByLabelText("Tag") as HTMLSelectElement).value).toBe("draft");

  typeName("");
  expect(line()).toBe("Type the new name. A name already in use merges the two tags.");
  expect(screen.getByRole("button", { name: "Rename" })).toHaveProperty("disabled", true);
  typeName(" idea ");
  expect(line()).toBe("Checking…");
  await waitFor(() => expect(line()).toBe("Renames #draft to #idea in 2 notes (3 tags)."));
  expect(check).toHaveBeenLastCalledWith("draft", "idea");

  fireEvent.click(screen.getByRole("button", { name: "Rename" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(rename).toHaveBeenCalledWith("draft", "idea", preview().files);
  // The tree and the tag list are refreshed once; the open clean note reloads, the unsaved one
  // is left for the conflict prompt.
  expect(refresh).toHaveBeenCalledTimes(1);
  expect(reload.mock.calls).toEqual([["A.md"]]);
  const message = useUi.getState().message!;
  expect(message.text).toBe("Renamed #draft to #idea in 2 notes.");
  expect(message.action?.label).toBe("Undo");

  // Undo undoes the whole operation, and offers to do it again.
  const undo = vi.spyOn(api, "undoOperation").mockResolvedValue({
    summary: "Renamed #draft to #idea",
    restored: ["A.md", "B.md"],
    skipped: [],
    proposed: [],
    bookmarks: 0,
    operation: 6,
  });
  await act(async () => message.action!.run());
  expect(undo).toHaveBeenCalledWith(5);
  await waitFor(() => expect(useUi.getState().message?.text).toBe("Undid: Renamed #draft to #idea (2 notes)."));
  expect(useUi.getState().message?.action?.label).toBe("Redo");

  // Redo and Undo again alternate, naming the original operation, whatever the core called each step.
  undo.mockResolvedValueOnce({
    summary: "Undid: Renamed #draft to #idea",
    restored: ["A.md", "B.md"],
    skipped: [],
    proposed: [],
    bookmarks: 0,
    operation: 7,
  });
  await act(async () => useUi.getState().message!.action!.run());
  expect(undo).toHaveBeenLastCalledWith(6);
  await waitFor(() => expect(useUi.getState().message?.text).toBe("Redid: Renamed #draft to #idea (2 notes)."));
  expect(useUi.getState().message?.action?.label).toBe("Undo");
  undo.mockResolvedValueOnce({
    summary: "Redid: Renamed #draft to #idea",
    restored: ["A.md"],
    skipped: [],
    proposed: [],
    bookmarks: 0,
    operation: 8,
  });
  await act(async () => useUi.getState().message!.action!.run());
  expect(undo).toHaveBeenLastCalledWith(7);
  await waitFor(() => expect(useUi.getState().message?.text).toBe("Undid: Renamed #draft to #idea (1 note)."));
  expect(useUi.getState().message?.action?.label).toBe("Redo");
});

test("says when it is a merge, what follows, and what will be left alone", async () => {
  vi.spyOn(api, "previewTagRename").mockResolvedValue(
    preview({
      merge: true,
      notes_with_target: 3,
      nested: ["draft/old", "draft/new"],
      bookmarks: 1,
      skipped: [{ path: "C.md", error: "its tags can't be rewritten safely" }],
    }),
  );
  const rename = vi.spyOn(api, "renameTag").mockResolvedValue(
    renamed({
      merge: true,
      changed: ["A.md"],
      bookmarks: 1,
      skipped: [{ path: "B.md", error: "it changed since the preview" }],
    }),
  );
  act(() => requestTagRename("draft"));
  render(<TagRenameDialog />);
  typeName("idea");
  await waitFor(() =>
    expect(line()).toBe(
      "Merges #draft into #idea: 2 notes have #draft; 3 already have #idea. " +
        "2 nested tags follow: #draft/old, #draft/new. 1 saved search follows. " +
        "1 note is left as it is: C.md (its tags can't be rewritten safely).",
    ),
  );
  // The button says what it will do; Enter in the field does it.
  expect(screen.getByRole("button", { name: "Merge" })).toHaveProperty("disabled", false);
  fireEvent.submit(screen.getByLabelText("New name").closest("form")!);
  await waitFor(() => expect(rename).toHaveBeenCalled());
  await waitFor(() =>
    expect(useUi.getState().message?.text).toBe(
      "Merged #draft into #idea in 1 note. 1 saved search updated. " +
        "1 note was left as it is: B.md (it changed since the preview).",
    ),
  );
});

test("a name that can't be a tag is said under the field, and the same name is a no-op that says so", async () => {
  const check = vi
    .spyOn(api, "previewTagRename")
    .mockRejectedValueOnce({ code: "invalid", message: "“two words” can't be a tag." })
    .mockResolvedValueOnce(preview({ to: "draft", unchanged: true, files: [] }))
    .mockResolvedValueOnce(preview({ from: "Draft", to: "draft" }));
  act(() => requestTagRename("draft"));
  render(<TagRenameDialog />);
  typeName("two words");
  const name = screen.getByLabelText("New name");
  await waitFor(() => expect(name.getAttribute("aria-invalid")).toBe("true"));
  expect(screen.getByText("“two words” can't be a tag.")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Rename" })).toHaveProperty("disabled", true);

  typeName("draft");
  await waitFor(() => expect(line()).toBe("Every note already spells it #draft. Nothing to rename."));
  expect(name.getAttribute("aria-invalid")).not.toBe("true");
  expect(screen.getByRole("button", { name: "Rename" })).toHaveProperty("disabled", true);
  // Only the spelling changes: said as that, not as a rename onto itself.
  typeName("draft ");
  typeName("draft");
  expect(check).toHaveBeenCalledTimes(2);
  typeName("#draft");
  await waitFor(() => expect(line()).toBe("Spells it #draft in 2 notes (3 tags)."));
});

test("from the command palette the tag is chosen first, and a failed rename keeps the dialog open", async () => {
  const check = vi.spyOn(api, "previewTagRename").mockResolvedValue(preview());
  vi.spyOn(api, "renameTag").mockRejectedValue(new Error("The vault is read-only"));
  act(() => requestTagRename());
  render(<TagRenameDialog />);
  const tag = screen.getByLabelText("Tag") as HTMLSelectElement;
  await waitFor(() => expect(tag.options).toHaveLength(3));
  expect(document.activeElement).toBe(tag);
  expect(line()).toBe("Choose the tag to rename.");
  expect(tag.options[1].textContent).toBe("#draft · 2 notes");
  fireEvent.change(tag, { target: { value: "draft" } });
  expect((screen.getByLabelText("New name") as HTMLInputElement).value).toBe("draft");
  typeName("idea");
  await waitFor(() => expect(screen.getByRole("button", { name: "Rename" })).toHaveProperty("disabled", false));
  fireEvent.click(screen.getByRole("button", { name: "Rename" }));
  expect((await screen.findByRole("alert")).textContent).toBe("The vault is read-only");
  // The preview may no longer hold: the vault is asked again.
  await waitFor(() => expect(check).toHaveBeenCalledTimes(2));
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(screen.queryByRole("dialog")).toBeNull();
});

test("a vault without tags says so, and the dialog goes with its vault", async () => {
  vi.spyOn(api, "tags").mockResolvedValue([]);
  act(() => requestTagRename());
  render(<TagRenameDialog />);
  expect(await screen.findByText("No tags yet. Add #tags to your notes.")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Rename" })).toHaveProperty("disabled", true);
  act(() => useVault.setState({ vault: { root: "/other", name: "Other", history_warning: null } }));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(useTagRename.getState().request).toBeNull();
});
