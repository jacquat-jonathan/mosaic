// @vitest-environment jsdom
import { afterEach, expect, test, vi } from "vitest";
import type { Entry } from "../ipc/types";
import { useVault } from "../state/vault";
import { useWorkspace } from "../state/workspace";
import { editorContextFor } from "./MarkdownEditor";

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
