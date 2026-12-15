// @vitest-environment jsdom
import { expect, test } from "vitest";
import { markdownToHtml, renderMarkdown } from "./markdown";

const dom = (html: string) => {
  const host = document.createElement("div");
  host.innerHTML = html;
  return host;
};

test("references are numbered in order of first reference and the definitions listed at the end", () => {
  const md = "Second[^b] then first[^a] and b again[^b].\n\n[^a]: Note *A*\n[^b]: Note B\n    continued\n\nAfter.";
  const host = dom(renderMarkdown(md));
  const refs = [...host.querySelectorAll("sup.footnote-ref a")];
  expect(refs.map((a) => a.textContent)).toEqual(["1", "2", "1"]);
  // The definitions leave the text; the section comes last.
  const paragraphs = [...host.querySelectorAll(":scope > p")].map((p) => p.textContent);
  expect(paragraphs).toEqual(["Second1 then first2 and b again1.", "After."]);
  expect(host.lastElementChild?.matches("section.footnotes")).toBe(true);
  const items = [...host.querySelectorAll("section.footnotes li")];
  expect(items.map((li) => li.textContent?.replace(/\s*↩.*$/s, ""))).toEqual(["Note B\ncontinued", "Note A"]);
  expect(items[1].querySelector("em")?.textContent).toBe("A");
  // Each reference links to its note and back.
  const [first, second, again] = refs;
  const byId = (href: string | null) => host.querySelector(`[id="${href!.slice(1)}"]`);
  expect(byId(first.getAttribute("href"))).toBe(items[0]);
  expect(byId(second.getAttribute("href"))).toBe(items[1]);
  const backs = [...items[0].querySelectorAll("a.footnote-backref")].map((a) => a.getAttribute("href"));
  expect(backs).toEqual([`#${first.id}`, `#${again.id}`]);
  expect(byId(backs[1])).toBe(again);
});

test("a reference without a definition, and one in code, stay as written", () => {
  const html = markdownToHtml("Missing[^x] and `code[^a]`\n\n```\n[^a]\n```\n\n[^a]: Unused");
  expect(html).toContain("Missing[^x]");
  expect(html).toContain("<code>code[^a]</code>");
  expect(html).toContain("[^a]\n</code></pre>");
  expect(html).not.toContain("footnote");
  expect(html).not.toContain("Unused");
});

test("each render prefixes its ids so two renders on one page don't collide", () => {
  const md = "Text[^1]\n\n[^1]: One";
  const a = dom(renderMarkdown(md));
  const b = dom(renderMarkdown(md));
  const id = (host: HTMLElement) => host.querySelector("section.footnotes li")!.id;
  expect(id(a)).not.toBe(id(b));
  expect(a.querySelector("sup a")!.getAttribute("href")).toBe(`#${id(a)}`);
});

test("notes for the AI show as an aside in the app and are left out of exports", () => {
  const md = "<!-- ai: Make this <b>shorter</b> &amp; &#45;&#45;fix -->\nThe paragraph.";
  const shown = dom(renderMarkdown(md));
  const aside = shown.querySelector("aside.md-ai-note")!;
  expect(aside.textContent).toBe("Note for the AI Make this <b>shorter</b> & --fix");
  expect(aside.querySelector("b")).toBeNull();
  expect(shown.querySelector("p")?.textContent).toBe("The paragraph.");
  const exported = renderMarkdown(md, undefined, false, { aiNotes: "strip" });
  expect(exported).not.toContain("shorter");
  expect(exported).toContain("<p>The paragraph.</p>");
  // Other comments stay comments.
  expect(markdownToHtml("<!-- plain -->\nText")).not.toContain("aside");
});

test("a note for the AI ends at its first `-->`, and a quoted one is quoted text", () => {
  const early = dom(renderMarkdown("<!-- ai: x --> visible [[Link]] -->\n\nAfter."));
  expect(early.querySelector("aside")).toBeNull();
  const quoted = dom(renderMarkdown("> <!-- ai: quoted -->\n> Quote."));
  expect(quoted.querySelector("aside")).toBeNull();
  expect(quoted.querySelector("blockquote")?.textContent).toContain("Quote.");
  // Only a whole line: text before the comment keeps it in the paragraph.
  expect(dom(renderMarkdown("x<!-- ai: y -->\nMore")).querySelector("aside")).toBeNull();
  expect(dom(renderMarkdown("Text\n<!-- ai: y -->\nMore")).querySelector("aside")?.textContent).toContain("y");
});

test("a reference that is a link's text stays a link; adjacent references both count", () => {
  const md =
    "See [^caret](https://example.test/c) and [^x][ref], then a[^1][^2].\n\n" +
    "[ref]: https://example.test/r\n[^caret]: C\n[^x]: X\n[^1]: One\n[^2]: Two";
  const host = dom(renderMarkdown(md));
  const links = [...host.querySelectorAll(":scope > p a:not([data-footnote-ref])")];
  expect(links.map((a) => [a.textContent, a.getAttribute("href")])).toEqual([
    ["^caret", "https://example.test/c"],
    ["^x", "https://example.test/r"],
  ]);
  expect([...host.querySelectorAll("sup.footnote-ref a")].map((a) => a.textContent)).toEqual(["1", "2"]);
});
