import { expect, test } from "vitest";
import {
  linkLabel,
  linkMatches,
  linkTextFor,
  markdownUrlFor,
  parseWikiLink,
  pdfPage,
  resolveLink,
  wikiSafe,
} from "./links";
import { isTextKind, kindOf } from "./ipc/kinds";
import type { Entry } from "./ipc/types";
import shared from "../../fixtures/links.json";

const files = (...paths: string[]): Entry[] =>
  paths.map((path) => ({ path, name: path.split("/").pop()!, is_dir: false, kind: null, size: 0, mtime: 0 }));

// Cases shared with crates/mosaic-core/src/links.rs.
const vault = files(...shared.files);
const aliases = shared.aliases as [string, string][];

test("parses target, heading, block and alias", () => {
  expect(parseWikiLink("Note#Heading|Shown")).toEqual({
    target: "Note",
    heading: "Heading",
    block: null,
    alias: "Shown",
  });
  expect(parseWikiLink("Note^abc")).toEqual({ target: "Note", heading: null, block: "abc", alias: null });
  expect(linkLabel(parseWikiLink("a/b/Note#H"))).toBe("Note › H");
});

test.each(shared.resolve.map((c) => [c.why, c] as const))("resolves: %s", (_why, c) => {
  expect(resolveLink(c.target, vault, c.from, aliases, "markdown" in c ? c.markdown : false)).toBe(c.expected);
});

test("lists every note an ambiguous link could mean, the one it opens first", () => {
  // Nearest first: Projects/Mosaic is 1 step up, Archive 4 steps away.
  expect(linkMatches("Plan", vault, "Projects/Mosaic/Notes/X.md")).toEqual([
    "Projects/Mosaic/Plan.md",
    "Archive/Plan.md",
  ]);
  expect(linkMatches("plan", vault, null)).toEqual(["Archive/Plan.md", "Projects/Mosaic/Plan.md"]);
  expect(linkMatches("Knot", vault, "Hub/X.md")).toEqual(["Hub/B/Knot.md", "Hub/a/Knot.md", "K/Knot.md"]);
  // The first match is always what resolveLink opens.
  for (const c of shared.resolve) {
    const found = linkMatches(c.target, vault, c.from, "markdown" in c ? c.markdown : false);
    if (found.length) expect(found[0]).toBe(c.expected);
  }
  // An exact path, a unique name, a relative link and a path suffix that only one file has: one match.
  expect(linkMatches("Archive/Plan", vault, "Home.md")).toEqual(["Archive/Plan.md"]);
  expect(linkMatches("Ideas", vault, null)).toEqual(["Ideas.md"]);
  expect(linkMatches("Plan.md", vault, "Archive/Index.md", true)).toEqual(["Archive/Plan.md"]);
  expect(linkMatches("Mosaic/Plan", vault, null)).toEqual(["Projects/Mosaic/Plan.md"]);
  // Unresolved, an alias and an empty target with no source: none.
  expect(linkMatches("Nope", vault, null)).toEqual([]);
  expect(linkMatches("Start", vault, null)).toEqual([]);
  expect(linkMatches("../Ideas.md", vault, "Projects/Mosaic/Plan.md")).toEqual([]);
});

test.each(shared.linkText.map((c) => [c.why, c] as const))("link text: %s", (_why, c) => {
  expect(linkTextFor(c.path, vault, c.from)).toBe(c.expected);
});

test.each(shared.markdownUrl.map((c) => [c.why, c] as const))("markdown url: %s", (_why, c) => {
  expect(markdownUrlFor(c.path, c.from)).toBe(c.expected);
});

test.each(shared.wikiSafe.map((c) => [c.why, c] as const))("wiki safe: %s", (_why, c) => {
  expect(wikiSafe(c.text)).toBe(c.expected);
});

test("covers empty fragments, root traversal, aliases and deterministic ties", () => {
  expect(parseWikiLink("Note|")).toEqual({ target: "Note", heading: null, block: null, alias: null });
  expect(parseWikiLink("Note^")).toEqual({ target: "Note", heading: null, block: null, alias: null });
  expect(parseWikiLink("Note#")).toEqual({ target: "Note", heading: null, block: null, alias: null });
  expect(linkLabel(parseWikiLink("Folder/Note^block"))).toBe("Note › ^block");
  expect(linkLabel(parseWikiLink("|Alias"))).toBe("Alias");
  expect(linkLabel(parseWikiLink("#Heading"))).toBe(" › Heading");

  const tied = files("Z/Note.md", "a/Note.md", "Root.md");
  expect(resolveLink("Note", tied, "Elsewhere/From.md")).toBe("Z/Note.md");
  expect(resolveLink("Note", files("a/Note.md", "Z/Note.md"), "Elsewhere/From.md")).toBe("Z/Note.md");
  expect(resolveLink("", tied, "Root.md")).toBe("Root.md");
  expect(resolveLink("", tied, null)).toBeNull();
  expect(resolveLink("../../outside", tied, "From.md", [], true)).toBeNull();
  expect(resolveLink("/Root", tied, null)).toBe("Root.md");
  expect(resolveLink("./Root", tied, null, [], true)).toBe("Root.md");
  expect(resolveLink("nickname", tied, null, [["NickName", "Root.md"]])).toBe("Root.md");
  expect(linkTextFor("Root.md", tied)).toBe("Root");
});

test("file kinds cover extensionless and unknown paths", () => {
  expect(kindOf("README")).toBe("other");
  expect(kindOf("archive.unlisted")).toBe("other");
  expect(kindOf("chart.vl.json")).toBe("json");
  expect(isTextKind("other")).toBe(false);
  expect(isTextKind("markdown")).toBe(true);
});

test("resolving many links reads the file list once, not once per link", () => {
  const list = files(...Array.from({ length: 2000 }, (_, i) => `Folder ${i % 40}/Note ${i}.md`));
  let reads = 0;
  const counted = new Proxy(list, {
    get(target, key, receiver) {
      if (typeof key === "string" && /^\d+$/.test(key)) reads++;
      return Reflect.get(target, key, receiver);
    },
  });
  for (const e of list)
    expect(resolveLink(linkTextFor(e.path, counted, "Folder 1/Here.md"), counted, "Folder 1/Here.md")).toBe(e.path);
  expect(reads).toBeLessThanOrEqual(list.length);
  // A new array (the vault changed) is indexed afresh.
  expect(resolveLink("Added", [...list, ...files("Added.md")], null)).toBe("Added.md");
});

test("a #page=N subpath on a PDF names a page: it resolves to the PDF and labels as the page", () => {
  const link = parseWikiLink("Docs/sample.pdf#page=2");
  expect(link).toEqual({ target: "Docs/sample.pdf", heading: "page=2", block: null, alias: null });
  expect(resolveLink(link.target, files("Docs/sample.pdf"), "Docs/sample highlights.md")).toBe("Docs/sample.pdf");
  expect(pdfPage(link.heading)).toBe(2);
  expect(linkLabel(link)).toBe("sample.pdf › p. 2");
  expect(linkLabel(parseWikiLink("sample.pdf#page=2|p. 2"))).toBe("p. 2");
  // Anything else stays a heading.
  expect(linkLabel(parseWikiLink("Note#page=2"))).toBe("Note › page=2");
  for (const other of [null, "", "page=0", "page=", "page=x", "Page 2", "page=2&zoom=3"])
    expect(pdfPage(other)).toBeNull();
  expect(pdfPage("PAGE=12")).toBe(12);
});
