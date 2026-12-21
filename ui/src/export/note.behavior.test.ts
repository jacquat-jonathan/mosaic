// @vitest-environment jsdom
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { Buffer } from "../state/buffers";
import { useVault } from "../state/vault";
import { useWorkspace } from "../state/workspace";

vi.mock("../editor/blocks", () => ({ renderBlocksAll: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../ipc/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../ipc/api")>();
  return { ...actual, fileUrl: vi.fn() };
});

import { api, fileUrl } from "../ipc/api";
import { exportNoteHtml, noteToHtml, printNote } from "./note";

const main = `---
title: <Unsafe & useful>
tags: [one, two]
empty:
---
# Main
[[Target|Ordinary]]
![[Missing]]
![[Images/pic.png]]
![[Images/broken.png]]
![[Diagram.canvas]]
![[Embedded]]
![[File.pdf]]
![local](../Images/local-inline.png)
![remote](https://example.test/image.png)
`;

const buffer = (path: string, content: string): Buffer => ({
  path,
  kind: "markdown",
  content,
  baseHash: "hash",
  dirty: true,
  conflict: null,
  deleted: false,
  error: null,
  version: 1,
});

beforeEach(() => {
  document.body.replaceChildren();
  useVault.setState({
    vault: { root: "/vault", name: "Vault" },
    entries: [
      "Notes/Main.md",
      "Notes/Target.md",
      "Notes/Embedded.md",
      "Notes/Deep.md",
      "Images/pic.png",
      "Images/broken.png",
      "Images/local-inline.png",
      "Diagram.canvas",
      "File.pdf",
      "Notes/Remote.md",
    ].map((path) => ({ path, name: path.split("/").pop()!, is_dir: false, kind: null, size: 1, mtime: 1 })),
    setError: vi.fn(),
  });
  useWorkspace.setState({ buffers: { "Notes/Main.md": buffer("Notes/Main.md", main) } });
  vi.mocked(fileUrl).mockImplementation(async (path) => {
    if (path.includes("broken")) throw new Error("missing bytes");
    if (path.includes("local-inline")) return "blob:local-inline";
    return "data:image/png;base64,eA==";
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(new Blob(["pixels"], { type: "image/png" }))),
  );
  vi.spyOn(api, "read").mockImplementation(async (path) => ({
    path,
    kind: path.endsWith(".canvas") ? "canvas" : "markdown",
    size: 1,
    mtime: 1,
    hash: "hash",
    review: null,
    content: path.endsWith(".canvas")
      ? '{"nodes":[],"edges":[]}'
      : path.endsWith("Embedded.md")
        ? "---\ntitle: Nested\n---\n## Embedded\n![[Deep]]"
        : "# Loaded from disk",
  }));
  vi.spyOn(api, "importFile").mockResolvedValue({ path: "Notes/Main.html", hash: "written", review: null });
  vi.spyOn(api, "printWindow").mockResolvedValue(undefined);
  vi.spyOn(useWorkspace.getState(), "open").mockResolvedValue(undefined);
});

afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

test("standalone note export resolves every embed kind and image fallback", async () => {
  const html = await noteToHtml("Notes/Main.md");
  expect(html).toContain("&lt;Unsafe &amp; useful&gt;");
  expect(html).toContain('<span class="link">Ordinary</span>');
  expect(html).toContain("Missing (missing)");
  expect(html).toContain('<img src="data:image/png;base64,eA=="');
  expect(html).toContain('<span class="missing">Images/broken.png</span>');
  expect(html).toContain('class="embed-canvas"');
  expect(html).toContain('class="embed-note"');
  expect(html).toContain("Embedded");
  expect(html).toContain("Deep");
  expect(html).toContain("File.pdf");
  expect(html).toContain("https://example.test/image.png");
  expect(html).not.toContain("empty:</dt>");
  expect(fetch).toHaveBeenCalledWith("blob:local-inline");

  useWorkspace.setState({ buffers: {} });
  const loaded = await noteToHtml("Notes/Remote.md");
  expect(loaded).toContain("Loaded from disk");
  expect(api.read).toHaveBeenCalledWith("Notes/Remote.md");
});

test("HTML export writes beside the note and opens the result", async () => {
  const path = await exportNoteHtml("Notes/Main.md");
  expect(path).toBe("Notes/Main.html");
  expect(vi.mocked(api.importFile).mock.calls[0][0]).toBe("Notes/Main.html");
  expect(ArrayBuffer.isView(vi.mocked(api.importFile).mock.calls[0][1])).toBe(true);
  expect(useWorkspace.getState().open).toHaveBeenCalledWith("Notes/Main.html", { newTab: true });

  useWorkspace.setState({ buffers: { "Root.md": buffer("Root.md", "Root") } });
  vi.mocked(api.importFile).mockResolvedValueOnce({ path: "Root.html", hash: "root", review: null });
  expect(await exportNoteHtml("Root.md")).toBe("Root.html");
  expect(vi.mocked(api.importFile).mock.calls.at(-1)?.[0]).toBe("Root.html");
});

test("print preview handles print errors, close and Escape", async () => {
  vi.mocked(api.printWindow).mockRejectedValueOnce(new Error("printer unavailable"));
  await printNote("Notes/Main.md");
  const first = document.querySelector<HTMLElement>(".print-root")!;
  first.querySelector<HTMLButtonElement>('[data-act="print"]')!.click();
  await vi.waitFor(() => expect(useVault.getState().setError).toHaveBeenCalledWith("printer unavailable"));
  first.querySelector<HTMLButtonElement>('[data-act="close"]')!.click();
  expect(document.querySelector(".print-root")).toBeNull();

  await printNote("Notes/Main.md");
  await printNote("Notes/Main.md");
  expect(document.querySelectorAll(".print-root")).toHaveLength(1);
  document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  expect(document.querySelector(".print-root")).toBeNull();
});

test("print preview closes on a click on the dimmed area, not on a drag out of the page", async () => {
  await printNote("Notes/Main.md");
  const root = document.querySelector<HTMLElement>(".print-root")!;
  const page = root.querySelector<HTMLElement>(".print-page")!;
  page.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
  root.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  expect(root.isConnected).toBe(true);
  root.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
  root.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  expect(root.isConnected).toBe(false);
});

test("a note whose frontmatter is empty exports and prints, and images with a stray % don't break it", async () => {
  // Removing the last property in the Properties panel leaves an empty `---`/`---` block.
  useWorkspace.setState({
    buffers: { "Notes/Main.md": buffer("Notes/Main.md", "---\n---\n# Body\n![chart](50%.png) ![r](R%2BD.png)\n") },
  });
  useVault.setState({
    entries: ["Notes/Main.md", "Notes/50%.png", "Notes/R+D.png"].map((path) => ({
      path,
      name: path.split("/").pop()!,
      is_dir: false,
      kind: null,
      size: 1,
      mtime: 1,
    })),
  });
  const html = await noteToHtml("Notes/Main.md");
  expect(html).toContain("<h1");
  expect(html).not.toContain('class="properties"');
  expect(html.match(/src="data:image\/png/g)).toHaveLength(2);
  expect(await exportNoteHtml("Notes/Main.md")).toBe("Notes/Main.html");
  await printNote("Notes/Main.md");
  expect(document.querySelector(".print-root")).not.toBeNull();
  expect(useVault.getState().setError).not.toHaveBeenCalled();
});

test("a failed export or print says so instead of failing silently", async () => {
  vi.mocked(api.importFile).mockRejectedValueOnce(new Error("disk full"));
  expect(await exportNoteHtml("Notes/Main.md")).toBeNull();
  expect(useVault.getState().setError).toHaveBeenCalledWith("Couldn't export the note as HTML: disk full");
  vi.mocked(api.read).mockRejectedValueOnce(new Error("gone"));
  await printNote("Notes/Elsewhere.md");
  expect(useVault.getState().setError).toHaveBeenCalledWith("Couldn't print the note: gone");
  expect(document.querySelector(".print-root")).toBeNull();
});

test("export keeps block-list properties, image widths, embedded sections and frozen query controls", async () => {
  const { renderBlocksAll } = await import("../editor/blocks");
  vi.mocked(renderBlocksAll).mockImplementationOnce(async (root) => {
    const block = document.createElement("div");
    block.className = "md-diagram md-lang-query";
    block.innerHTML =
      '<table><tr><th><button>Name ▲</button></th></tr><tr><td><input type="checkbox" checked> done</td></tr></table><select><option>x</option></select>';
    root.append(block);
  });
  vi.mocked(api.read).mockImplementation(async (path) => ({
    path,
    kind: "markdown",
    size: 1,
    mtime: 1,
    hash: "hash",
    review: null,
    content:
      "# Top\nIntro\n## Part\nIn part\n### Sub\nStill part\n## Other\nNot part\n\nFirst line\nBlock line ^blk\n\nAfter\n",
  }));
  useWorkspace.setState({
    buffers: {
      "Notes/Main.md": buffer(
        "Notes/Main.md",
        "---\ntags:\n  - one\n  - two\nstatus: draft\nempty:\n---\n![[Images/pic.png|300]]\n![small|120](../Images/local-inline.png)\n![[Embedded#Part]]\n![[Embedded^blk]]\n![[Embedded#Nowhere]]\n",
      ),
    },
  });
  const html = await noteToHtml("Notes/Main.md");
  expect(html).toContain("<dt>tags</dt><dd>one, two</dd>");
  expect(html).toContain("<dt>status</dt><dd>draft</dd>");
  expect(html).not.toContain("<dt>empty</dt>");
  expect(html).toMatch(/<img src="data:[^"]+" alt="Images\/pic.png" width="300">/);
  expect(html).toMatch(/<img[^>]*alt="small"[^>]*width="120"|<img[^>]*width="120"[^>]*alt="small"/);
  expect(html).toContain("In part");
  expect(html).toContain("Still part");
  expect(html).not.toContain("Not part");
  expect(html).toContain("Block line");
  expect(html).not.toContain("^blk");
  expect(html).toContain("Embedded#Nowhere (missing)");
  expect(html).toContain("<span>Name ▲</span>");
  expect(html).toContain("☑ done");
  expect(html).not.toMatch(/<button|<input|<select/);
});

test("audio and video export as links to the file, never read into the page", async () => {
  useVault.setState({
    entries: ["Notes/Clips.md", "Media/clip.mp4", "Notes/voice memo.m4a"].map((path) => ({
      path,
      name: path.split("/").pop()!,
      is_dir: false,
      kind: null,
      size: 1,
      mtime: 1,
    })),
  });
  useWorkspace.setState({
    buffers: {
      "Notes/Clips.md": buffer(
        "Notes/Clips.md",
        "![[clip.mp4|320]]\n\n![[voice memo.m4a]]\n\n![Talk](../Media/clip.mp4)\n",
      ),
    },
  });
  const html = await noteToHtml("Notes/Clips.md");
  expect(html).toContain('<a class="md-media-link" href="../Media/clip.mp4">clip.mp4</a>');
  expect(html).toContain('<a class="md-media-link" href="voice%20memo.m4a">voice memo.m4a</a>');
  expect(html).toContain('<a class="md-media-link" href="../Media/clip.mp4">Talk</a>');
  expect(html).not.toContain("<video");
  expect(html).not.toContain("<audio");
  expect(fileUrl).not.toHaveBeenCalled();
});
