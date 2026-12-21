import { describe, expect, test } from "vitest";
import { cdata, confluenceLanguage, splitFrontmatter, toConfluence } from "./confluence";

const storage = (md: string, resolve?: (target: string, markdown: boolean) => string | null) =>
  toConfluence(md, "storage", { resolve }).html;
const paste = (md: string, resolve?: (target: string, markdown: boolean) => string | null) =>
  toConfluence(md, "paste", { resolve }).html;

describe("storage format", () => {
  test("headings, paragraphs and inline styles", () => {
    const html = storage(
      "# Title *one*\n\n### Third\n\nSome **bold**, _em_, ~~gone~~, ==marked== and `code`.\n\n---\n",
    );
    expect(html).toContain("<h1>Title <em>one</em></h1>");
    expect(html).toContain("<h3>Third</h3>");
    expect(html).toContain("<strong>bold</strong>");
    expect(html).toContain("<em>em</em>");
    expect(html).toContain('<span style="text-decoration: line-through;">gone</span>');
    expect(html).toContain('<span style="background-color: rgb(255,240,179);">marked</span>');
    expect(html).toContain("<code>code</code>");
    expect(html).toContain("<hr/>");
  });

  test("text is escaped once, entities written in Markdown included", () => {
    const html = storage("Fish & chips < 5 > 3 &amp; &copy; &#169; &#xA9; &bogus; \\*star\\*");
    expect(html).toBe("<p>Fish &amp; chips &lt; 5 &gt; 3 &amp; © © © &amp;bogus; *star*</p>");
  });

  test("raw HTML is reduced to its text so the page stays well-formed", () => {
    expect(storage("a <b>bold</b><br> b")).toBe("<p>a bold<br/> b</p>");
    expect(storage("<div>\n<p>Block & co</p>\n</div>\n\n<!-- hidden -->")).toBe("<p>Block &amp; co</p>");
  });

  test("hard line breaks are self-closed", () => {
    expect(storage("one  \ntwo")).toBe("<p>one<br/>two</p>");
  });

  test("code blocks are code macros with their language and a CDATA body", () => {
    const html = storage('```py\nif a < b and c > "d" & e:\n    pass\n```');
    expect(html).toBe(
      '<ac:structured-macro ac:name="code"><ac:parameter ac:name="language">python</ac:parameter>' +
        '<ac:plain-text-body><![CDATA[if a < b and c > "d" & e:\n    pass]]></ac:plain-text-body></ac:structured-macro>',
    );
    expect(storage("```\nplain\n```")).not.toContain('ac:name="language"');
    expect(storage("```elixir\nx\n```")).toContain('<ac:parameter ac:name="language">elixir</ac:parameter>');
  });

  test("]]> inside code can't end the CDATA section early", () => {
    const html = storage("```xml\n<a><![CDATA[x]]></a>\n```");
    expect(html).toContain("<![CDATA[<a><![CDATA[x]]]]><![CDATA[></a>]]>");
    expect(cdata("a]]>b]]>c")).toBe("<![CDATA[a]]]]><![CDATA[>b]]]]><![CDATA[>c]]>");
    // Inline code is escaped text.
    expect(storage("`a]]>b & <c>`")).toBe("<p><code>a]]&gt;b &amp; &lt;c&gt;</code></p>");
  });

  test("diagrams, math and queries keep their source in a titled code macro", () => {
    const mermaid = storage("```mermaid\ngraph TD; A-->B\n```");
    expect(mermaid).toContain('<ac:parameter ac:name="title">Mermaid diagram (source)</ac:parameter>');
    expect(mermaid).toContain("<![CDATA[graph TD; A-->B]]>");
    expect(mermaid).not.toContain('ac:name="language"');
    expect(storage("```dot\ndigraph { a -> b }\n```")).toContain("Graphviz diagram (source)");
    expect(storage("```vega-lite\n{}\n```")).toContain("Vega-Lite chart (source)");
    expect(storage("```query\ntag:x\n```")).toContain("Mosaic query (source)");
    expect(storage("$$\nE = mc^2\n$$")).toContain(
      '<ac:parameter ac:name="title">Math (LaTeX)</ac:parameter><ac:plain-text-body><![CDATA[E = mc^2]]>',
    );
    expect(storage("Area $\\pi r^2$ here")).toBe("<p>Area <code>\\pi r^2</code> here</p>");
  });

  test("panels map to Confluence's panels; written titles become the title parameter", () => {
    const panel = (type: string, title = "") => storage(`> [!${type}]${title ? ` ${title}` : ""}\n> Body`);
    expect(panel("info")).toBe(
      '<ac:structured-macro ac:name="info"><ac:rich-text-body><p>Body</p></ac:rich-text-body></ac:structured-macro>',
    );
    expect(panel("info", "Read **me** & go")).toContain(
      '<ac:parameter ac:name="title">Read me &amp; go</ac:parameter>',
    );
    expect(panel("success")).toContain('ac:name="tip"');
    expect(panel("tip")).toContain('ac:name="tip"');
    // Confluence's Note panel is the yellow caution one, its Warning the red one.
    expect(panel("warning")).toContain('ac:name="note"');
    expect(panel("error")).toContain('ac:name="warning"');
    expect(panel("danger")).toContain('ac:name="warning"');
    const note = panel("note");
    expect(note).toContain('ac:name="panel"');
    expect(note).toContain('<ac:parameter ac:name="title">Note</ac:parameter>');
    expect(note).toContain('<ac:parameter ac:name="bgColor">#EAE6FF</ac:parameter>');
    expect(panel("decision")).toContain('<ac:parameter ac:name="title">Decision</ac:parameter>');
    expect(panel("custom", "🚀 Launch")).toContain('<ac:parameter ac:name="title">🚀 Launch</ac:parameter>');
    expect(panel("recipe")).toContain('<ac:parameter ac:name="title">Recipe</ac:parameter>');
  });

  test("panel bodies keep their Markdown, and quotes inside stay quotes", () => {
    const html = storage("> [!warning] Careful\n> - one\n> - two\n>\n> > quoted");
    expect(html).toContain(
      "<ac:rich-text-body><ul><li>one</li><li>two</li></ul><blockquote><p>quoted</p></blockquote>",
    );
    expect(storage("> [!info] Title only")).toContain("<ac:rich-text-body></ac:rich-text-body>");
  });

  test("foldable panels fold in an Expand macro", () => {
    const html = storage("> [!faq]- Details\n> Hidden");
    expect(html).toBe(
      '<ac:structured-macro ac:name="expand"><ac:parameter ac:name="title">Details</ac:parameter><ac:rich-text-body>' +
        '<ac:structured-macro ac:name="info"><ac:rich-text-body><p>Hidden</p></ac:rich-text-body></ac:structured-macro>' +
        "</ac:rich-text-body></ac:structured-macro>",
    );
    expect(storage("> [!warning]+\n> Open")).toContain(
      'ac:name="expand"><ac:parameter ac:name="title">Warning</ac:parameter>',
    );
  });

  test("plain quotes stay quotes", () => {
    expect(storage("> Just a quote\n> on two lines")).toBe(
      "<blockquote><p>Just a quote\non two lines</p></blockquote>",
    );
  });

  test("nested and ordered lists", () => {
    const html = storage("- one\n  - inner *a*\n    1. deep\n- two\n\n3. three\n4. four");
    expect(html).toContain("<ul><li>one<ul><li>inner <em>a</em><ol><li>deep</li></ol></li></ul></li><li>two</li></ul>");
    expect(html).toContain('<ol start="3"><li>three</li><li>four</li></ol>');
    expect(storage("1. a\n2. b")).toBe("<ol><li>a</li><li>b</li></ol>");
    // Loose items keep their paragraphs.
    expect(storage("- a\n\n- b")).toBe("<ul><li><p>a</p></li><li><p>b</p></li></ul>");
  });

  test("task lists become Confluence tasks, sub-tasks nested after their task", () => {
    const html = storage("- [ ] Write **it**\n  - [x] Outline\n- [x] Ship");
    expect(html).toBe(
      "<ac:task-list>" +
        "<ac:task><ac:task-id>1</ac:task-id><ac:task-status>incomplete</ac:task-status><ac:task-body>Write <strong>it</strong></ac:task-body></ac:task>" +
        "<ac:task-list><ac:task><ac:task-id>2</ac:task-id><ac:task-status>complete</ac:task-status><ac:task-body>Outline</ac:task-body></ac:task></ac:task-list>" +
        "<ac:task><ac:task-id>3</ac:task-id><ac:task-status>complete</ac:task-status><ac:task-body>Ship</ac:task-body></ac:task>" +
        "</ac:task-list>",
    );
  });

  test("a list mixing tasks and items splits into task lists and lists", () => {
    const html = storage("1. [ ] task\n2. item\n3. [x] done");
    expect(html).toMatch(
      /^<ac:task-list>.*task<\/ac:task-body>.*<\/ac:task-list><ol start="2"><li>item<\/li><\/ol><ac:task-list>/,
    );
    expect(html).toContain("<ac:task-id>2</ac:task-id><ac:task-status>complete</ac:task-status><ac:task-body>done");
  });

  test("a task's other content stays in its body", () => {
    const html = storage("- [ ] Plan\n  - note under the task\n\n- [ ] Loose");
    expect(html).toContain("<ac:task-body>Plan<ul><li>note under the task</li></ul></ac:task-body>");
    expect(html).toContain("<ac:task-body>Loose</ac:task-body>");
  });

  test("tables, with column alignment", () => {
    const html = storage("| Name | Qty | Price |\n|:-----|:---:|------:|\n| Tea & co | 2 | 3.50 |\n| `x` | | 1 |");
    expect(html).toContain(
      '<table><tbody><tr><th><p style="text-align: left;">Name</p></th><th><p style="text-align: center;">Qty</p></th><th><p style="text-align: right;">Price</p></th></tr>',
    );
    expect(html).toContain('<td><p style="text-align: left;">Tea &amp; co</p></td>');
    expect(html).toContain(
      '<td><p style="text-align: left;"><code>x</code></p></td><td><p style="text-align: center;"></p></td>',
    );
    expect(storage("| a |\n|---|\n| b |")).toBe(
      "<table><tbody><tr><th><p>a</p></th></tr><tr><td><p>b</p></td></tr></tbody></table>",
    );
  });

  test("wiki links to notes are page links titled after the note", () => {
    const resolve = (t: string) =>
      t === "Deep" ? "Folder/Deep.md" : t === "Old name" ? "Notes/New & better.md" : null;
    const html = storage("See [[Deep]], [[Old name|the new one]], [[Folder/Deep#Part two]] and [[#Local]].", resolve);
    expect(html).toContain(
      '<ac:link><ri:page ri:content-title="Deep"/><ac:plain-text-link-body><![CDATA[Deep]]></ac:plain-text-link-body></ac:link>',
    );
    expect(html).toContain(
      '<ri:page ri:content-title="New &amp; better"/><ac:plain-text-link-body><![CDATA[the new one]]>',
    );
    expect(html).toContain('<ac:link ac:anchor="Part two"><ri:page ri:content-title="Deep"/>');
    expect(html).toContain('<ac:link ac:anchor="Local"><ac:plain-text-link-body><![CDATA[Local]]>');
    // Wiki syntax inside code is code.
    expect(storage("`[[Deep]]`")).toBe("<p><code>[[Deep]]</code></p>");
  });

  test("Markdown links: external ones are links, vault ones page or attachment links", () => {
    const resolve = (t: string, md: boolean) => (md && t === "../Other note.md" ? "Other note.md" : null);
    const html = storage(
      '[site](https://example.com/?a=1&b=2 "The site") [doc](Files/spec%20v2.pdf) [other](../Other%20note.md#Intro) [top](#top)',
      resolve,
    );
    expect(html).toContain('<a href="https://example.com/?a=1&amp;b=2" title="The site">site</a>');
    expect(html).toContain(
      '<ac:link><ri:attachment ri:filename="spec v2.pdf"/><ac:plain-text-link-body><![CDATA[doc]]>',
    );
    expect(html).toContain('<ac:link ac:anchor="Intro"><ri:page ri:content-title="Other note"/>');
    expect(html).toContain('<a href="#top">top</a>');
  });

  test("local images are page attachments; remote ones stay URLs", () => {
    const resolve = (t: string) => (t === "pic.png" ? "Images/pic.png" : null);
    const result = toConfluence(
      "![[pic.png|300]]\n\n![A chart|200](Images/chart%201.png) ![logo](https://example.com/logo.svg) ![[pic.png]]",
      "storage",
      { resolve },
    );
    expect(result.html).toContain('<p><ac:image ac:width="300"><ri:attachment ri:filename="pic.png"/></ac:image></p>');
    expect(result.html).toContain(
      '<ac:image ac:alt="A chart" ac:width="200"><ri:attachment ri:filename="chart 1.png"/></ac:image>',
    );
    expect(result.html).toContain(
      '<ac:image ac:alt="logo"><ri:url ri:value="https://example.com/logo.svg"/></ac:image>',
    );
    expect(result.attachments).toEqual(["pic.png", "chart 1.png"]);
  });

  test("audio and video are attachment links, never images; a clip on the web stays a link", () => {
    const resolve = (t: string, md: boolean) => (md && t === "Media/talk 1.mov" ? "Media/talk 1.mov" : null);
    const md = "![[voice.m4a]] ![Talk|300](Media/talk%201.mov) ![](https://example.com/x.mp4)";
    const result = toConfluence(md, "storage", { resolve });
    expect(result.html).toContain(
      '<ac:link><ri:attachment ri:filename="voice.m4a"/><ac:plain-text-link-body><![CDATA[voice.m4a]]>',
    );
    expect(result.html).toContain(
      '<ac:link><ri:attachment ri:filename="talk 1.mov"/><ac:plain-text-link-body><![CDATA[Talk]]>',
    );
    expect(result.html).toContain('<a href="https://example.com/x.mp4">https://example.com/x.mp4</a>');
    expect(result.html).not.toContain("ac:image");
    expect(result.attachments).toEqual(["voice.m4a", "talk 1.mov"]);
    expect(paste(md, resolve)).toContain("voice.m4a Talk");
  });

  test("a clip with any other scheme is text: no link, no image, no attachment", () => {
    for (const href of ["javascript:alert(1)//a.mp3", "data:text/html,x//a.mov", "file:///Users/me/a.m4a"]) {
      for (const format of ["storage", "paste"] as const) {
        const result = toConfluence(`![clip](<${href}>) ![](<${href}>)`, format);
        expect(result.html, href).not.toMatch(/href=|src=|ri:url|ri:attachment/);
        expect(result.html, href).toContain("clip");
        expect(result.attachments).toEqual([]);
      }
    }
  });

  test("embedded notes are Include Page macros; other embeds link to their attachment", () => {
    const result = toConfluence("![[Meeting notes]]\n\nInline ![[Meeting notes]] and ![[Report.pdf]]", "storage");
    const include =
      '<ac:structured-macro ac:name="include"><ac:parameter ac:name=""><ac:link><ri:page ri:content-title="Meeting notes"/></ac:link></ac:parameter></ac:structured-macro>';
    expect(result.html.startsWith(include)).toBe(true);
    expect(result.html).toContain(`<p>Inline ${include} and <ac:link><ri:attachment ri:filename="Report.pdf"/>`);
    expect(result.attachments).toEqual(["Report.pdf"]);
  });

  test("properties become a Page Properties macro", () => {
    const html = storage(
      "---\ntitle: Plan & budget\ntags: [work, q3]\nempty:\ncount: 3\ndone: false\nmeta: {a: 1}\n---\n# Body",
    );
    expect(html).toBe(
      '<ac:structured-macro ac:name="details"><ac:rich-text-body><table><tbody>' +
        "<tr><th><p>title</p></th><td><p>Plan &amp; budget</p></td></tr>" +
        "<tr><th><p>tags</p></th><td><p>work, q3</p></td></tr>" +
        "<tr><th><p>count</p></th><td><p>3</p></td></tr>" +
        "<tr><th><p>done</p></th><td><p>false</p></td></tr>" +
        '<tr><th><p>meta</p></th><td><p>{"a":1}</p></td></tr>' +
        "</tbody></table></ac:rich-text-body></ac:structured-macro>\n<h1>Body</h1>",
    );
  });

  test("empty or broken properties are left out, not the note", () => {
    expect(storage("---\n---\nText")).toBe("<p>Text</p>");
    expect(storage("---\nempty:\n---\nText")).toBe("<p>Text</p>");
    expect(storage("---\n- a list\n---\nText")).toBe("<p>Text</p>");
    expect(storage("---\nkey: [unclosed\n---\nText")).toBe("<p>Text</p>");
  });

  test("each top-level block is on its own line; pasted HTML is one run", () => {
    expect(storage("# A\n\nText\n\n- item")).toBe("<h1>A</h1>\n<p>Text</p>\n<ul><li>item</li></ul>");
    expect(paste("# A\n\nText")).toBe("<h1>A</h1><p>Text</p>");
  });

  test("link definitions say nothing", () => {
    expect(storage("[a][ref]\n\n[ref]: https://example.com")).toBe('<p><a href="https://example.com">a</a></p>');
  });
});

describe("paste HTML", () => {
  test("panels are quotes under a bold title", () => {
    expect(paste("> [!warning] Mind *this*\n> Body")).toBe(
      "<blockquote><p><strong>Mind <em>this</em></strong></p><p>Body</p></blockquote>",
    );
    expect(paste("> [!decision]\n> We go")).toBe(
      "<blockquote><p><strong>Decision</strong></p><p>We go</p></blockquote>",
    );
    expect(paste("> [!info]- Folded")).toBe("<blockquote><p><strong>Folded</strong></p></blockquote>");
  });

  test("code is a pre block with its language; diagrams say what they are", () => {
    expect(paste("```ts\nconst a = 1 < 2;\n```")).toBe(
      '<pre><code class="language-ts">const a = 1 &lt; 2;</code></pre>',
    );
    expect(paste("```mermaid\nA-->B\n```")).toBe(
      "<p><em>Mermaid diagram (source)</em></p><pre><code>A--&gt;B</code></pre>",
    );
    expect(paste("```\nx\n```")).toBe("<pre><code>x</code></pre>");
  });

  test("tasks keep a box; tables align with cell styles", () => {
    expect(paste("- [ ] todo\n- [x] done\n- plain")).toBe("<ul><li>☐ todo</li><li>☑ done</li><li>plain</li></ul>");
    expect(paste("| a | b |\n|:-:|--:|\n| 1 | 2 |")).toBe(
      '<table><tbody><tr><th style="text-align: center;">a</th><th style="text-align: right;">b</th></tr><tr><td style="text-align: center;">1</td><td style="text-align: right;">2</td></tr></tbody></table>',
    );
  });

  test("vault links keep their text; local images become a note to upload them", () => {
    const result = toConfluence(
      "[[Other|label]] [doc](spec.pdf) [web](https://example.com) ![[pic.png]] ![x](https://e.com/i.png) ![[Embedded]]\n\n![[Embedded]]",
      "paste",
    );
    expect(result.html).toBe(
      '<p>label doc <a href="https://example.com">web</a> <em>[Image: pic.png]</em> <img src="https://e.com/i.png" alt="x"> <em>[Embedded note: Embedded]</em></p>' +
        "<p><em>[Embedded note: Embedded]</em></p>",
    );
    expect(result.attachments).toEqual(["spec.pdf", "pic.png"]);
  });

  test("inline styles are plain HTML", () => {
    expect(paste("~~a~~ ==b== $c$ d  \ne")).toBe("<p><s>a</s> <mark>b</mark> <code>c</code> d<br>e</p>");
    expect(paste("***")).toBe("<hr>");
  });

  test("properties become a table", () => {
    expect(paste("---\nstatus: draft\n---\nHi")).toBe(
      "<table><tbody><tr><th>status</th><td>draft</td></tr></tbody></table><p>Hi</p>",
    );
  });
});

test("code macro languages use Confluence's names", () => {
  expect(confluenceLanguage("js")).toBe("javascript");
  expect(confluenceLanguage("TS")).toBe("typescript");
  expect(confluenceLanguage("sh title=run")).toBe("bash");
  expect(confluenceLanguage("yml")).toBe("yaml");
  expect(confluenceLanguage("c++")).toBe("cpp");
  expect(confluenceLanguage("html")).toBe("xml");
  expect(confluenceLanguage("go")).toBe("go");
  expect(confluenceLanguage("")).toBe("");
  expect(confluenceLanguage(undefined)).toBe("");
});

test("frontmatter is split off the body", () => {
  expect(splitFrontmatter("---\na: 1\n---\nBody")).toEqual({ yaml: "a: 1", body: "Body" });
  expect(splitFrontmatter("---\n---\nBody")).toEqual({ yaml: "", body: "Body" });
  expect(splitFrontmatter("No frontmatter\n---\n")).toEqual({ yaml: null, body: "No frontmatter\n---\n" });
});

test("footnotes become plain superscripts and a numbered list; notes for the AI are left out", () => {
  const md = "<!-- ai: Shorten -->\nFirst[^b] and second[^a], missing[^x].\n\n[^a]: Alpha\n[^b]: Beta *bold*\n";
  for (const html of [storage(md), paste(md)]) {
    expect(html).toContain("First<sup>1</sup> and second<sup>2</sup>, missing[^x].");
    expect(html).toMatch(/<hr\/?><ol><li>Beta <em>bold<\/em><\/li><li>Alpha<\/li><\/ol>$/);
    expect(html).not.toContain("Shorten");
  }
});
