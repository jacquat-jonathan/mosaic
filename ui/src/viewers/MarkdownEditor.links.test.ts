// @vitest-environment jsdom
import { afterEach, expect, test, vi } from "vitest";
import type { Entry } from "../ipc/types";
import { useUi } from "../state/ui";
import { useVault } from "../state/vault";
import { useWorkspace } from "../state/workspace";
import { editorContextFor } from "./MarkdownEditor";
import { usePdfJumps } from "./pdfJump";

const entries = (...paths: string[]): Entry[] =>
  paths.map((path) => ({ path, name: path.split("/").pop()!, is_dir: false, kind: null, size: 0, mtime: 0 }));

afterEach(() => vi.restoreAllMocks());

test("a Markdown link click resolves relative to the note and keeps # in file names", async () => {
  useVault.setState({ entries: entries("Note.md", "Projects/Note.md", "Projects/A.md", "C# tips.md"), aliases: [] });
  const open = vi.spyOn(useWorkspace.getState(), "open").mockResolvedValue(undefined);
  const ctx = editorContextFor("Projects/A.md");
  await ctx.openLink("Note.md", false, true);
  expect(open).toHaveBeenLastCalledWith("Projects/Note.md", expect.anything());
  await ctx.openLink("../C# tips.md", false, true);
  expect(open).toHaveBeenLastCalledWith("C# tips.md", expect.anything());
  // A wikilink still splits off the heading, and an exact vault path wins for it, as in the index.
  await ctx.openLink("Note#Section", false);
  expect(open).toHaveBeenLastCalledWith("Note.md", expect.anything());
});

test("a link to a PDF page opens the PDF there, a Markdown link's #heading still opens the note", async () => {
  useVault.setState({ entries: entries("Docs/sample.pdf", "Docs/Guide.md", "A.md"), aliases: [] });
  usePdfJumps.setState({ jumps: {} });
  const open = vi.spyOn(useWorkspace.getState(), "open").mockResolvedValue(undefined);
  const ctx = editorContextFor("A.md");
  await ctx.openLink("Docs/sample.pdf", false, true, "page=2");
  expect(open).toHaveBeenLastCalledWith("Docs/sample.pdf", expect.anything());
  expect(usePdfJumps.getState().jumps["Docs/sample.pdf"]?.page).toBe(2);
  await ctx.openLink("sample.pdf#page=4", false);
  expect(usePdfJumps.getState().jumps["Docs/sample.pdf"]?.page).toBe(4);
  usePdfJumps.setState({ jumps: {} });
  await ctx.openLink("Docs/sample.pdf", false, true, null);
  await ctx.openLink("Docs/Guide.md", false, true, "page=2");
  expect(open).toHaveBeenLastCalledWith("Docs/Guide.md", expect.anything());
  expect(usePdfJumps.getState().jumps).toEqual({});
});

test("an ambiguous wikilink opens the nearest note and offers the others", async () => {
  useVault.setState({
    entries: entries("Archive/Plan.md", "Projects/Plan.md", "Projects/Mosaic/Plan.md", "Projects/A.md", "Ideas.md"),
    aliases: [],
  });
  useUi.setState({ message: null, picker: null });
  const open = vi.spyOn(useWorkspace.getState(), "open").mockResolvedValue(undefined);
  const ctx = editorContextFor("Projects/A.md");
  await ctx.openLink("Plan#Goals", false);
  expect(open).toHaveBeenLastCalledWith("Projects/Plan.md", expect.anything());
  const message = useUi.getState().message!;
  expect(message.text).toBe("3 notes are named “Plan” — opened Projects/Plan");
  expect(message.action?.label).toBe("Open another…");
  message.action!.run();
  const picker = useUi.getState().picker!;
  // Nearest first: Projects/Mosaic is 1 step away, Archive 2.
  expect(picker.items.map((i) => i.label)).toEqual(["Projects/Mosaic/Plan", "Archive/Plan"]);
  picker.onPick(picker.items[1]);
  expect(open).toHaveBeenLastCalledWith("Archive/Plan.md", { newTab: false });

  // An exact path or a unique name opens without a message.
  useUi.setState({ message: null });
  await ctx.openLink("Archive/Plan", false);
  await ctx.openLink("Ideas", false);
  expect(useUi.getState().message).toBeNull();
});

test("completion offers a Markdown link for names a wikilink can't hold", () => {
  useVault.setState({ entries: entries("Here.md", "C# tips.md", "Plain.md"), aliases: [["Csharp", "C# tips.md"]] });
  const candidates = editorContextFor("Here.md").linkCandidates();
  expect(candidates).toContainEqual({ label: "Plain", detail: "" });
  expect(candidates).toContainEqual({ label: "C# tips", detail: "", markdown: "[C# tips](C%23%20tips.md)" });
  expect(candidates).toContainEqual({
    label: "Csharp",
    detail: "alias of C# tips.md",
    markdown: "[Csharp](C%23%20tips.md)",
  });
});
