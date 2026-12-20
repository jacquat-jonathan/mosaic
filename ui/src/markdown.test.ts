// @vitest-environment jsdom
import { expect, test } from "vitest";
import { inlineMarkdownToHtml, markdownToHtml, mediaLinkTo, renderMarkdown } from "./markdown";

test("inline and display math render with KaTeX, like in notes", () => {
  expect(markdownToHtml("Area: $\\pi r^2$")).toContain('class="katex"');
  expect(markdownToHtml("$$\nE = mc^2\n$$")).toContain('class="katex-display"');
});

test("prices and spaced dollars stay text", () => {
  const html = markdownToHtml("It costs $5 and $6, or $ 7 $.");
  expect(html).not.toContain("katex");
  expect(html).toContain("$5 and $6");
});

test("diagram blocks stay as fenced code for renderBlocksIn to replace", () => {
  expect(markdownToHtml("```mermaid\ngraph LR\nA-->B\n```")).toContain('<code class="language-mermaid">');
});

test("shape labels can keep single line breaks", () => {
  expect(markdownToHtml("«interface»\nPayable", undefined, true)).toContain("<br>");
  expect(markdownToHtml("«interface»\nPayable")).not.toContain("<br>");
});

test("==highlights== render as marks, with formatting inside", () => {
  expect(markdownToHtml("a ==**bold** note== b")).toContain("<mark><strong>bold</strong> note</mark>");
  expect(markdownToHtml("a == b == c")).not.toContain("<mark>");
});

test("renders inline Markdown without a paragraph for table cells", () => {
  expect(inlineMarkdownToHtml("*soft* and **strong**")).toBe("<em>soft</em> and <strong>strong</strong>");
});

test("panels render from callouts, with the header line split off its paragraph", () => {
  const html = markdownToHtml("> [!warning] Mind **this**\n> Body text\n> - item\n");
  expect(html).toContain('<div class="callout callout-warning" data-callout="warning">');
  expect(html).toMatch(/<div class="callout-title">.*<span>Mind <strong>this<\/strong><\/span><\/div>/);
  expect(html).toMatch(/<div class="callout-body"><p>Body text<\/p>\s*<ul>\s*<li>item<\/li>/);
  expect(html).not.toContain("[!warning]");
});

test("a panel without a title shows its type's name; a header-only panel has no body", () => {
  const html = markdownToHtml("> [!tip]\n>\n> After a blank line\n");
  expect(html).toContain("callout-success");
  expect(html).toContain("<span>Success</span>");
  expect(html).toContain('<div class="callout-body"><p>After a blank line</p>');
  const empty = markdownToHtml("> [!note]\n");
  expect(empty).toContain("<span>Note</span>");
  expect(empty).not.toContain("callout-body");
});

test("plain quotes stay quotes, and panel titles are sanitised", () => {
  expect(markdownToHtml("> Just a quote\n")).toContain("<blockquote>");
  const html = renderMarkdown('> [!custom] <img src=x onerror="alert(1)"> Title\n> body\n');
  expect(html).toContain("callout-custom");
  expect(html).not.toContain("onerror");
});

test("a callout nested in a quote stays a quote, as in the editor", () => {
  const html = markdownToHtml("> Outer\n>\n> > [!info] Inner\n> > text\n");
  expect(html).not.toContain("callout");
  expect(html.match(/<blockquote>/g)).toHaveLength(2);
});

test("a callout inside a panel stays a quote inside it", () => {
  const html = markdownToHtml("> [!note] Outer\n> > [!info] Inner\n");
  expect(html.match(/class="callout /g)).toHaveLength(1);
  expect(html).toContain("<blockquote>");
});

test("double brackets inside code spans and fences stay literal", () => {
  const inline = markdownToHtml("Use `[[Note]]` to link.");
  expect(inline).toContain("<code>[[Note]]</code>");
  expect(inline).not.toContain("md-wikilink");
  const fenced = markdownToHtml('```bash\nif [[ -f "$file" ]]; then\n```');
  expect(fenced).toContain("if [[ -f &quot;$file&quot; ]]; then");
  expect(fenced).not.toContain("md-wikilink");
  const table = markdownToHtml("| Syntax | Use |\n| --- | --- |\n| `[[Note]]` | link |");
  expect(table).toContain("<code>[[Note]]</code>");
  expect(table).not.toContain("md-wikilink");
  expect(inlineMarkdownToHtml("`[[Note]]` and [[Note]]")).toBe(
    '<code>[[Note]]</code> and <span class="md-wikilink" data-target="Note">Note</span>',
  );
});

test("wikilinks, aliases, headings and embeds still render as link spans", () => {
  const resolve = (t: string) => (t === "Missing" ? null : `${t}.md`);
  const html = renderMarkdown("[[Note]] [[Note|label]] [[Note#Heading]] ![[pic.png]] **[[Missing]]**", resolve);
  expect(html).toContain('<span class="md-wikilink" data-target="Note">Note</span>');
  expect(html).toContain('<span class="md-wikilink" data-target="Note">label</span>');
  expect(html).toContain('<span class="md-wikilink" data-target="Note">Note › Heading</span>');
  expect(html).toContain('<span class="md-wikilink embed" data-target="pic.png">');
  expect(html).toContain('<strong><span class="md-wikilink unresolved" data-target="Missing">Missing</span></strong>');
  // Inside a callout too, with the same link check.
  expect(renderMarkdown("> [!note] Title\n> See [[Missing]]", resolve)).toContain("md-wikilink unresolved");
  expect(markdownToHtml("> [!note] Title\n> Area $x^2$")).toContain('class="katex"');
});

test("a Markdown image of an audio or video file renders as a link to it, loading nothing", () => {
  const html = renderMarkdown(
    "![Talk|400](rec/talk%20one.mov) ![](voice.m4a?t=3) ![far](https://example.test/x.mp4) ![pic](a.png)",
  );
  expect(html).toContain('<a class="md-media-link" href="rec/talk%20one.mov">Talk</a>');
  expect(html).toContain('<a class="md-media-link" href="voice.m4a?t=3">voice.m4a</a>');
  expect(html).toContain('<a class="md-media-link" href="https://example.test/x.mp4">far</a>');
  expect(html).toContain('<img src="a.png" alt="pic">');
  expect(html).not.toMatch(/<(audio|video)/);
});

test("a clip that is neither in the vault nor on the web is its name as text, never a link", () => {
  const unsafe = [
    "javascript:alert(1)//a.mp3",
    "JaVaScRiPt:alert(1)//a.mp4",
    "data:text/html,<script>alert(1)</script>//a.mov",
    "file:///Users/me/secret.m4a",
    "vbscript:x//a.wav",
    "mosaic-asset://localhost/a.mp4",
  ];
  for (const href of unsafe) {
    const src = `![clip](<${href}>)`;
    // Before sanitising too: the renderer itself writes no link.
    for (const html of [markdownToHtml(src), renderMarkdown(src)]) {
      expect(html, href).not.toMatch(/<a\b|href=|src=/);
      expect(html, href).toContain("clip");
    }
    expect(mediaLinkTo(href), href).toBeNull();
  }
  // What a browser drops from a URL doesn't hide the scheme.
  expect(mediaLinkTo(" java\tscript:x//a.mp3")).toBeNull();
  expect(mediaLinkTo("\u0001javascript:x//a.mp3")).toBeNull();
  expect(mediaLinkTo("Media/a:b/clip.mp4")).toBe("vault");
  expect(mediaLinkTo("HTTPS://example.test/a.mp4")).toBe("web");
  expect(mediaLinkTo("//example.test/a.mp4")).toBe("web");
  // Without a label it is the file's name.
  expect(markdownToHtml("![](file:///Users/me/secret.m4a)")).toContain("<p>secret.m4a</p>");
});
