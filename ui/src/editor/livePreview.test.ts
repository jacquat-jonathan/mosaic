// @vitest-environment jsdom
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { forceParsing, syntaxTreeAvailable } from "@codemirror/language";
import { EditorSelection, EditorState, type Extension } from "@codemirror/state";
import { EditorView, runScopeHandlers } from "@codemirror/view";
import { cursorCharLeft, history, undo } from "@codemirror/commands";
import { afterEach, expect, test, vi } from "vitest";
import { editorContext, type EditorContext } from "./context";
import { blockRenderers } from "./blocks";
import { livePreview, pdfEmbed, refreshPreview, selectionTouches } from "./livePreview";

function state(anchor: number, head = anchor) {
  return EditorState.create({ doc: "abcd", selection: { anchor, head } });
}

test("a caret belongs to the span that starts at its position, not the one that ends there", () => {
  expect(selectionTouches(state(2), 0, 2)).toBe(false);
  expect(selectionTouches(state(2), 2, 4)).toBe(true);
  expect(selectionTouches(state(4), 2, 4)).toBe(false);
});

test("a non-empty selection touches every span it intersects", () => {
  expect(selectionTouches(state(1, 3), 0, 2)).toBe(true);
  expect(selectionTouches(state(1, 3), 2, 4)).toBe(true);
  expect(selectionTouches(state(2, 4), 0, 2)).toBe(false);
});

afterEach(() => {
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

test.each(["initial", "incremental"])(
  "live preview decorates rich Markdown and reveals syntax around the selection (%s parse)",
  async (parsing) => {
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        disconnect() {}
      },
    );
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      callback(0);
      return 1;
    });
    vi.stubGlobal("cancelAnimationFrame", vi.fn());
    vi.stubGlobal("matchMedia", () => ({
      matches: false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));
    const context: EditorContext = {
      path: "Notes/Rich.md",
      resolve: vi.fn((target) => {
        if (target === "Missing") return null;
        if (/\.(png|pdf|canvas)$/i.test(target)) return `Assets/${target}`;
        return `Notes/${target}.md`;
      }),
      openLink: vi.fn(),
      openExternal: vi.fn(),
      openTag: vi.fn(),
      fileUrl: vi.fn(async (path) => `blob:${path}`),
      readText: vi.fn(async (path) => (path.endsWith(".canvas") ? '{"nodes":[],"edges":[]}' : "# Embedded note")),
      importDrop: vi.fn(() => null),
      linkCandidates: vi.fn(() => []),
    };
    const doc = `---
title: Rich
---
# Heading
## Heading two
Paragraph with *emphasis*, **strong**, ~~strike~~, \`code\`, ==highlight==, $x+1$, #tag/nested and <https://example.test>.

[Internal](Target.md) and [External](https://example.test/page) and ![remote](https://example.test/image.png).
![local|240](photo.png)
[[Target|Alias]] [[Missing]] ![[photo.png|300]] ![[paper.pdf]] ![[diagram.canvas]] ![[Note]].

> Quote

---
- bullet
- [ ] open task
- [x] done task
1. ordered

<!-- mosaic:state=in-progress -->

| A | B |
| --- | --- |
| one | two |

$$
x^2
$$

\`\`\`text
plain code
\`\`\`

<div>html block</div>
`;
    const parent = document.body.appendChild(document.createElement("div"));
    // CodeMirror's initial parse is time-sliced. Model the partial tree seen on
    // slower, coverage-instrumented CI runners rather than relying on CPU speed.
    let clock = Date.now();
    const parseClock = parsing === "incremental" ? vi.spyOn(Date, "now").mockImplementation(() => (clock += 25)) : null;
    let initialState: EditorState;
    try {
      initialState = EditorState.create({
        doc,
        selection: { anchor: doc.length },
        extensions: [editorContext.of(context), markdown({ base: markdownLanguage }), livePreview()],
      });
      if (parsing === "incremental") expect(syntaxTreeAvailable(initialState, doc.length)).toBe(false);
    } finally {
      parseClock?.mockRestore();
    }
    const view = new EditorView({ parent, state: initialState });
    try {
      expect(forceParsing(view, doc.length, 1000)).toBe(true);

      expect(parent.querySelector(".cm-h1")).toBeTruthy();
      expect(parent.querySelector(".cm-em")).toBeTruthy();
      expect(parent.querySelector(".cm-strong")).toBeTruthy();
      expect(parent.querySelector(".cm-strike")).toBeTruthy();
      expect(parent.querySelector(".cm-highlight")).toBeTruthy();
      expect(parent.querySelector(".cm-tag")?.getAttribute("data-tag")).toBe("tag/nested");
      expect(parent.querySelector(".cm-math")).toBeTruthy();
      expect(parent.querySelector(".cm-task")).toBeTruthy();
      expect(parent.querySelector(".cm-table-wrap")).toBeTruthy();
      expect(parent.querySelector(".cm-wikilink")).toBeTruthy();
      expect(parent.querySelector(".cm-embed-image, .cm-embed-note, .cm-embed-canvas")).toBeTruthy();

      const renderedWiki = parent.querySelector<HTMLElement>(".cm-wikilink");
      renderedWiki?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
      expect(context.openLink).toHaveBeenCalled();
      const tag = parent.querySelector<HTMLElement>(".cm-tag");
      tag?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
      expect(context.openTag).toHaveBeenCalledWith("tag/nested");

      const emphasis = doc.indexOf("*emphasis*") + 2;
      view.dispatch({ selection: { anchor: emphasis }, effects: refreshPreview.of(null) });
      expect(parent.textContent).toContain("*emphasis*");
      view.dispatch({ selection: { anchor: 2 } });
      expect(parent.textContent).toContain("title: Rich");
      view.dispatch({ selection: { anchor: doc.indexOf("plain code") } });
      expect(parent.textContent).toContain("plain code");
      window.dispatchEvent(new Event("mosaic-theme"));
    } finally {
      view.destroy();
      // React-backed widgets defer unmounting; finish that cleanup before jsdom exits.
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  },
);

test("a callout renders as a panel; its marker shows as an icon unless the caret is on the marker", () => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  const context = {
    path: "Panel.md",
    resolve: vi.fn(() => null),
    linkCandidates: vi.fn(() => []),
  } as unknown as EditorContext;
  const doc = "Intro\n\n> [!warning] Mind the gap\n> Body line\n\n> Plain quote\n";
  const parent = document.body.appendChild(document.createElement("div"));
  const view = new EditorView({
    parent,
    state: EditorState.create({
      doc,
      selection: { anchor: doc.indexOf("Body") + 2 },
      extensions: [editorContext.of(context), markdown({ base: markdownLanguage }), livePreview()],
    }),
  });
  try {
    forceParsing(view, doc.length, 1000);
    const panel = [...parent.querySelectorAll(".cm-callout")];
    expect(panel).toHaveLength(2);
    expect(panel[0].className).toContain("cm-callout-warning");
    expect(panel[0].className).toContain("cm-callout-first");
    expect(panel[1].className).toContain("cm-callout-last");
    // The caret on the body (or on the title) leaves the marker rendered: the line doesn't change.
    expect(parent.querySelector(".cm-callout-icon")?.getAttribute("aria-label")).toBe("Warning");
    expect(panel[0].textContent).not.toContain("[!warning]");
    view.dispatch({ selection: { anchor: doc.indexOf("Mind") + 1 } });
    expect(parent.querySelector(".cm-callout-icon")).toBeTruthy();
    // On the marker itself, its source shows for editing.
    view.dispatch({ selection: { anchor: doc.indexOf("[!warning]") + 3 } });
    expect(parent.querySelector(".cm-callout-icon")).toBeNull();
    expect(parent.querySelector(".cm-callout-first")?.textContent).toContain("[!warning]");
    // A plain quote stays a quote.
    expect(parent.querySelector(".cm-quote")?.textContent).toContain("Plain quote");
  } finally {
    view.destroy();
  }
});

test("a caret anywhere on a list, heading, quote or task line leaves its markup rendered", () => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  const context = {
    path: "Lines.md",
    resolve: vi.fn(() => null),
    linkCandidates: vi.fn(() => []),
  } as unknown as EditorContext;
  const doc = "## Title\n\n- one\n  - two\n    - three\n      - four\n- [ ] task\n\n> quote\n";
  const parent = document.body.appendChild(document.createElement("div"));
  const view = new EditorView({
    parent,
    state: EditorState.create({
      doc,
      extensions: [editorContext.of(context), markdown({ base: markdownLanguage }), livePreview()],
    }),
  });
  const lines = () => [...parent.querySelectorAll(".cm-line")].map((l) => l.textContent);
  try {
    forceParsing(view, doc.length, 1000);
    const rendered = lines();
    // Bullets change with depth and come round again.
    expect(rendered.slice(2, 6)).toEqual(["• one", "  ◦ two", "    ▪ three", "      • four"]);
    for (const word of ["Title", "one", "two", "task", "quote"]) {
      for (const offset of [0, 1, word.length]) {
        view.dispatch({ selection: { anchor: doc.indexOf(word) + offset } });
        expect(lines()).toEqual(rendered);
      }
    }
    // Selecting over the markup shows it, to edit or copy.
    view.dispatch({ selection: { anchor: 0, head: 4 } });
    expect(lines()[0]).toBe("## Title");
  } finally {
    view.destroy();
  }
});

function tableView(doc: string, extra: Extension[] = []) {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  const context = {
    path: "Notes/Tables.md",
    resolve: vi.fn(() => null),
    openLink: vi.fn(),
    openExternal: vi.fn(),
    openTag: vi.fn(),
    fileUrl: vi.fn(async (path: string) => `blob:${path}`),
    readText: vi.fn(async () => ""),
    importDrop: vi.fn(() => null),
    linkCandidates: vi.fn(() => []),
  } as unknown as EditorContext;
  const parent = document.body.appendChild(document.createElement("div"));
  const view = new EditorView({
    parent,
    state: EditorState.create({
      doc,
      selection: { anchor: 0 },
      extensions: [editorContext.of(context), markdown({ base: markdownLanguage }), livePreview(), extra],
    }),
  });
  forceParsing(view, doc.length, 1000);
  return view;
}

/** Types one character at the end of the table cell whose text is `shown`, as the browser would. */
function typeInCell(view: EditorView, shown: string) {
  const cell = [...view.dom.querySelectorAll<HTMLElement>(".cm-table-wrap th, .cm-table-wrap td")].find(
    (c) => c.textContent === shown,
  );
  if (!cell) throw new Error(`no cell ${shown}`);
  const last = cell.lastChild;
  if (last?.nodeType === Node.TEXT_NODE) (last as Text).appendData("!");
  else cell.append("!");
  cell.dispatchEvent(new InputEvent("input", { bubbles: true }));
}

test("typing in a table cell inside a callout, a quote or a list changes only that character", () => {
  const doc = [
    "> [!note] Numbers",
    "> | a | b |",
    "> | - | - |",
    "> | 1 | 2 |",
    "",
    "> | q | r |",
    "> |---|---|",
    "> | 3 | 4 |",
    "",
    "- item",
    "",
    "  | x | y |",
    "  | - | - |",
    "  | 5 | 6 |",
    "",
  ].join("\n");
  const view = tableView(doc);
  try {
    expect(view.dom.querySelectorAll(".cm-table-wrap")).toHaveLength(3);
    expect([...view.dom.querySelectorAll(".cm-table-wrap th")].map((c) => c.textContent)).toEqual([
      "a",
      "b",
      "q",
      "r",
      "x",
      "y",
    ]);
    let expected = doc;
    for (const [shown, line] of [
      ["2", "> | 1 | 2 |"],
      ["4", "> | 3 | 4 |"],
      ["6", "  | 5 | 6 |"],
      ["x", "  | x | y |"],
    ]) {
      typeInCell(view, shown);
      expected = expected.replace(line, line.replace(` ${shown} `, ` ${shown}! `));
      expect(view.state.doc.toString()).toBe(expected);
    }
  } finally {
    view.destroy();
  }
});

test("typing in a rich table cell keeps every other cell and the rest of the edited one", () => {
  const cells = [
    ["See [[Spec#Rollout]] now", "See Spec › Rollout now"],
    ["[[Spec^abc123]]", "Spec › ^abc123"],
    ["[[#Local heading]]", " › Local heading"],
    ["H<sub>2</sub>O and <kbd>Ctrl</kbd>", "H2O and Ctrl"],
    ['[site](url "Title")', "site"],
    ["note[^1]", "note[^1]"],
  ];
  const doc = `| Source | Other |\n| --- | --- |\n${cells.map(([source]) => `| ${source} | keep \`$a$\` costs $b$ |`).join("\n")}\n`;
  const view = tableView(doc);
  try {
    for (const [source, shown] of cells) {
      const before = view.state.doc.toString();
      typeInCell(view, shown);
      expect(view.state.doc.toString()).toBe(before.replace(`| ${source} |`, `| ${source}! |`));
    }
    const formula = [...view.dom.querySelectorAll<HTMLElement>(".cm-table-wrap td")].find((c) =>
      c.textContent?.startsWith("keep"),
    )!;
    (formula.firstChild as Text).insertData(4, "s");
    formula.dispatchEvent(new InputEvent("input", { bubbles: true }));
    expect(view.state.doc.toString()).toContain("| keeps `$a$` costs $b$ |");
  } finally {
    view.destroy();
  }
});

test("a table whose rows sit in different containers stays as Markdown", () => {
  const view = tableView("> | a | b |\n> | - | - |\n| 1 | 2 |\n");
  try {
    expect(view.dom.querySelector(".cm-table-wrap")).toBeNull();
  } finally {
    view.destroy();
  }
});

test("each decoration rebuild resolves a repeated link target once", () => {
  const doc = "[[A]] and [[A]], [[A|again]] and [[B]]\n\nMore text\n";
  const view = tableView(doc);
  try {
    const resolve = view.state.facet(editorContext).resolve as ReturnType<typeof vi.fn>;
    resolve.mockClear();
    view.dispatch({ selection: { anchor: doc.indexOf("More") } });
    expect(resolve.mock.calls.filter(([t]) => t === "A")).toHaveLength(1);
    expect(resolve.mock.calls.filter(([t]) => t === "B")).toHaveLength(1);
  } finally {
    view.destroy();
  }
});

test("an image URL with a stray % renders and leaves the rest of the note rendered", () => {
  const doc = "# Title\n\n![x](50%.png) and ![y](<Sales 50%.png>) and **bold**\n\nEnd\n";
  const view = tableView(doc);
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    const resolve = view.state.facet(editorContext).resolve as ReturnType<typeof vi.fn>;
    view.dispatch({ selection: { anchor: doc.indexOf("End") } });
    expect(resolve).toHaveBeenCalledWith("50%.png", true);
    expect(resolve).toHaveBeenCalledWith("Sales 50%.png", true);
    expect(view.dom.querySelector(".cm-h1")?.textContent).toBe("Title");
    expect(view.dom.querySelector(".cm-strong")?.textContent).toBe("bold");
    expect(warn).not.toHaveBeenCalled();
  } finally {
    view.destroy();
  }
});

test("a node whose decoration throws stays as source and the rest of the note still renders", () => {
  const doc = "# Title\n\n[[Boom]] and [[Fine]] and **bold**\n\nEnd\n";
  const view = tableView(doc);
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    const resolve = view.state.facet(editorContext).resolve as ReturnType<typeof vi.fn>;
    resolve.mockImplementation((t: string) => {
      if (t === "Boom") throw new Error("boom");
      return null;
    });
    view.dispatch({ selection: { anchor: doc.indexOf("End") } });
    expect(view.dom.textContent).toContain("[[Boom]]");
    expect(view.dom.querySelector(".cm-wikilink")?.textContent).toBe("Fine");
    expect(view.dom.querySelector(".cm-strong")?.textContent).toBe("bold");
    // Later updates keep rendering: the plugin wasn't switched off.
    view.dispatch({ changes: { from: doc.indexOf("End"), insert: "**more** " } });
    view.dispatch({ selection: { anchor: view.state.doc.length } });
    expect([...view.dom.querySelectorAll(".cm-strong")].map((e) => e.textContent)).toContain("more");
    expect(warn).toHaveBeenCalled();
  } finally {
    view.destroy();
  }
});

test("the caret at the very end of a table enters its last row, and Escape there leaves a line below", async () => {
  const doc = "Intro\n\n| a | b |\n| - | - |\n| 1 | 2 |";
  const view = tableView(doc);
  Object.defineProperty(view, "hasFocus", { get: () => true });
  try {
    const tableFrom = doc.indexOf("| a");
    const atoms = view.state.facet(EditorView.atomicRanges).map((f) => f(view));
    const spans: [number, number][] = [];
    for (const set of atoms) set.between(0, doc.length, (from, to) => void spans.push([from, to]));
    expect(spans).toContainEqual([tableFrom, doc.length]);

    // jsdom can't focus a contenteditable cell, so record which element the table focuses first
    // (with the cell not really focused, jsdom then moves the caret again).
    const focus = vi.spyOn(HTMLElement.prototype, "focus");
    view.dispatch({ selection: { anchor: doc.length } });
    await vi.waitFor(() => expect(focus).toHaveBeenCalled());
    const cell = focus.mock.contexts[0] as HTMLElement;
    expect(cell.matches("td")).toBe(true);
    expect(cell.dataset.row).toBe("0");

    focus.mockRestore();
    cell.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    expect(view.state.doc.toString()).toBe(`${doc}\n`);
    expect(view.state.selection.main.head).toBe(doc.length + 1);
  } finally {
    view.destroy();
  }
});

test("a hidden task state marker moves as one unit and Backspace after it deletes the visible text", () => {
  const marker = "<!-- mosaic:state=in-progress -->";
  const doc = `- [ ] Ship it ${marker}\n\nMore\n`;
  const view = tableView(doc);
  try {
    view.dispatch({ selection: { anchor: doc.indexOf("More") } });
    const end = doc.indexOf(marker) + marker.length;
    // ArrowLeft from the end of the line skips the hidden marker.
    expect(view.moveByChar(EditorSelection.cursor(end), false).head).toBe(doc.indexOf(marker));
    view.dispatch({ selection: { anchor: end } });
    const press = (key: string) =>
      runScopeHandlers(
        view,
        new KeyboardEvent("keydown", { key, keyCode: key === "Delete" ? 46 : 8, bubbles: true, cancelable: true }),
        "editor",
      );
    expect(press("Backspace")).toBe(true);
    expect(view.state.doc.toString()).toBe(`- [ ] Ship it${marker}\n\nMore\n`);
    expect(view.state.selection.main.head).toBe(doc.indexOf(marker) - 1);
    // Delete just before the marker removes the line break after it, not the marker.
    view.dispatch({ selection: { anchor: view.state.doc.toString().indexOf(marker) } });
    expect(press("Delete")).toBe(true);
    expect(view.state.doc.toString()).toBe(`- [ ] Ship it${marker}\nMore\n`);
  } finally {
    view.destroy();
  }
});

test("clicking a rendered Markdown link opens its decoded path as a Markdown link", () => {
  const doc = "See [tips](C%23%20tips.md#Intro) here\n\nEnd\n";
  const view = tableView(doc);
  try {
    view.dispatch({ selection: { anchor: doc.indexOf("End") } });
    const link = view.dom.querySelector<HTMLElement>(".cm-link")!;
    link.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
    expect(view.state.facet(editorContext).openLink).toHaveBeenCalledWith("C# tips.md", false, true, "Intro");
  } finally {
    view.destroy();
  }
});

test("clicking a Markdown link to a PDF page passes the page on", () => {
  const doc = "See [p. 2](Docs/sample.pdf#page=2) and [all](<Docs/sample.pdf>)\n\nEnd\n";
  const view = tableView(doc);
  try {
    view.dispatch({ selection: { anchor: doc.indexOf("End") } });
    const [page, all] = view.dom.querySelectorAll<HTMLElement>(".cm-link");
    const openLink = view.state.facet(editorContext).openLink;
    page.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
    expect(openLink).toHaveBeenLastCalledWith("Docs/sample.pdf", false, true, "page=2");
    all.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
    expect(openLink).toHaveBeenLastCalledWith("Docs/sample.pdf", false, true, null);
  } finally {
    view.destroy();
  }
});

test("a PDF embed with #page=N starts at that page; one without starts at the first", () => {
  const paged = pdfEmbed("Docs/sample.pdf", 2);
  const plain = pdfEmbed("Docs/sample.pdf", null);
  expect(paged.render().props).toMatchObject({ path: "Docs/sample.pdf", maxPages: 3, compact: true, startPage: 2 });
  expect(plain.render().props).toMatchObject({ path: "Docs/sample.pdf", maxPages: 3, compact: true });
  expect((plain.render().props as { startPage?: number }).startPage).toBeUndefined();
  // Changing the page redraws the embed.
  expect(paged.eq(plain)).toBe(false);
  expect(paged.eq(pdfEmbed("Docs/sample.pdf", 2))).toBe(true);
});

test("typing above an image, a rendered block or a task keeps their drawing instead of redrawing it", () => {
  let renders = 0;
  blockRenderers.set("count-renders", (source, el) => {
    renders++;
    el.textContent = source;
  });
  const doc = "Para\n\n![[pic.png]] and ![x](pic.png)\n\n```count-renders\nbody\n```\n\n- [ ] task\n\nEnd\n";
  const view = tableView(doc);
  try {
    view.dispatch({ selection: { anchor: doc.indexOf("End") } });
    const images = [...view.dom.querySelectorAll(".cm-embed-image")];
    const block = view.dom.querySelector(".cm-lang-count-renders");
    const box = view.dom.querySelector(".cm-task");
    expect(images).toHaveLength(2);
    expect(block).not.toBeNull();
    const before = renders;
    for (const ch of "typed") view.dispatch({ changes: { from: 4, insert: ch }, selection: { anchor: 5 } });
    view.dispatch({ selection: { anchor: view.state.doc.toString().indexOf("End") } });
    expect([...view.dom.querySelectorAll(".cm-embed-image")]).toEqual(images);
    expect(view.dom.querySelector(".cm-lang-count-renders")).toBe(block);
    expect(view.dom.querySelector(".cm-task")).toBe(box);
    expect(renders).toBe(before);
    // The kept checkbox still toggles the task where it is now.
    (box as HTMLElement).dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    expect(view.state.doc.toString()).toContain("- [x] task");
  } finally {
    blockRenderers.delete("count-renders");
    view.destroy();
  }
});

test("resizing an image from the keyboard writes the width and keeps the focus on its handle", async () => {
  const doc = "Intro\n\n![[pic.png]]\n\nEnd\n";
  const view = tableView(doc);
  try {
    vi.mocked(view.state.facet(editorContext).resolve).mockReturnValue("pic.png");
    view.dispatch({ effects: refreshPreview.of(null), selection: { anchor: doc.indexOf("End") } });
    // Text typed above moves the image after it was drawn.
    view.dispatch({ changes: { from: 0, insert: "More " } });
    view.dispatch({ selection: { anchor: view.state.doc.length } });
    const handle = view.dom.querySelector<HTMLButtonElement>(".image-resize")!;
    handle.focus();
    handle.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true, cancelable: true }));
    expect(view.state.doc.toString()).toBe(doc.replace("Intro", "More Intro"));
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(200);
    handle.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }));
    expect(view.state.doc.toString()).toContain("![[pic.png|210]]");
    await Promise.resolve();
    const redrawn = view.dom.querySelector<HTMLButtonElement>(".image-resize");
    expect(redrawn).not.toBe(handle);
    expect(document.activeElement).toBe(redrawn);
  } finally {
    vi.restoreAllMocks();
    view.destroy();
  }
});

test("$$ lines inside code blocks stay code instead of becoming display math", () => {
  const doc = "Intro\n\n```markdown\n$$\nx^2\n$$\n```\n\n    $$\n\nText\n\n$$\ny\n$$\n\nEnd\n";
  const view = tableView(doc);
  try {
    view.dispatch({ selection: { anchor: doc.indexOf("End") } });
    const fence = [...view.dom.querySelectorAll(".cm-codeblock")].map((l) => l.textContent);
    expect(fence).toContain("x^2");
    expect(view.dom.textContent).toContain("Text");
    // Only the real math block after the code renders as math.
    expect(view.dom.querySelectorAll(".cm-math-block")).toHaveLength(1);
  } finally {
    view.destroy();
  }
});

test("an inline data: image shows as the image, and a remote one doesn't dump its whole URL", () => {
  const data = `data:image/png;base64,${"iVBOR".repeat(100)}`;
  const remote = `https://example.test/${"x".repeat(200)}.png`;
  const doc = `![logo|120](${data})\n\n![far](${remote})\n\nEnd\n`;
  const view = tableView(doc);
  try {
    view.dispatch({ selection: { anchor: doc.indexOf("End") } });
    const img = view.dom.querySelector<HTMLImageElement>(".cm-embed-image img")!;
    expect(img.getAttribute("src")).toBe(data);
    expect(img.width).toBe(120);
    const missing = view.dom.querySelector<HTMLElement>(".cm-embed-missing")!;
    expect(missing.textContent).toContain("Remote image not loaded");
    expect(missing.textContent!.length).toBeLessThan(140);
    expect(view.dom.textContent).not.toContain("iVBORiVBOR");
  } finally {
    view.destroy();
  }
});

test("a note for the AI shows as a bar with Edit and Remove, and the caret steps over its line", async () => {
  const { useUi } = await import("../state/ui");
  const note = "<!-- ai: Make this &gt; shorter -->";
  const doc = `Intro\n\n${note}\nThe paragraph.\n\nEnd\n`;
  const view = tableView(doc);
  try {
    view.dispatch({ selection: { anchor: doc.indexOf("End") } });
    const bar = view.dom.querySelector<HTMLElement>(".cm-ai-note")!;
    expect(bar.textContent).toContain("Note for the AI:Make this > shorter");
    expect(view.dom.textContent).not.toContain("<!--");
    // The note stays drawn with the caret right below it, and arrows skip its source and the line break
    // before it, so the caret never rests at the start of its line.
    const below = doc.indexOf("The paragraph.");
    view.dispatch({ selection: { anchor: below } });
    expect(view.dom.querySelector(".cm-ai-note")).not.toBeNull();
    expect(view.moveByChar(EditorSelection.cursor(below), false).head).toBe(doc.indexOf(note) - 1);
    expect(view.moveByChar(EditorSelection.cursor(doc.indexOf(note) - 1), true).head).toBe(below);

    vi.spyOn(useUi.getState(), "askText").mockResolvedValueOnce("Make it -- punchy");
    const [edit, remove] = [...view.dom.querySelectorAll<HTMLButtonElement>(".cm-ai-note button")];
    edit.click();
    await vi.waitFor(() => expect(view.state.doc.toString()).toContain("<!-- ai: Make it &#45;- punchy -->"));
    view.dom.querySelector<HTMLButtonElement>(".cm-ai-note button:last-child")!.click();
    expect(view.state.doc.toString()).toBe("Intro\n\nThe paragraph.\n\nEnd\n");
    expect(remove.isConnected).toBe(false);
  } finally {
    vi.restoreAllMocks();
    view.destroy();
  }
});

test("Backspace below a note for the AI, or Delete above it, selects the note, then deletes only its line", () => {
  const note = "<!-- ai: Keep me short -->";
  const doc = `Intro\n${note}\nThe paragraph.\n`;
  const view = tableView(doc, [history()]);
  const press = (key: string) =>
    runScopeHandlers(
      view,
      new KeyboardEvent("keydown", { key, keyCode: key === "Delete" ? 46 : 8, bubbles: true, cancelable: true }),
      "editor",
    );
  const from = doc.indexOf(note);
  const selected = () => view.dom.querySelector(".cm-ai-note")?.classList.contains("cm-ai-note-selected");
  try {
    // Backspace at the start of the line below: the note is selected, nothing is deleted.
    view.dispatch({ selection: { anchor: doc.indexOf("The paragraph.") } });
    expect(selected()).toBe(false);
    expect(press("Backspace")).toBe(true);
    expect(view.state.doc.toString()).toBe(doc);
    expect(view.state.selection.main).toMatchObject({ from, to: from + note.length });
    expect(selected()).toBe(true);
    // The second Backspace deletes the note's line; the lines around it stay apart.
    expect(press("Backspace")).toBe(true);
    expect(view.state.doc.toString()).toBe("Intro\nThe paragraph.\n");
    expect(view.state.selection.main.head).toBe("Intro\n".length);
    // One step to undo, back to exactly the text before.
    expect(undo(view)).toBe(true);
    expect(view.state.doc.toString()).toBe(doc);

    // Delete at the end of the line above does the same, the caret staying on that line.
    view.dispatch({ selection: { anchor: "Intro".length } });
    expect(press("Delete")).toBe(true);
    expect(view.state.doc.toString()).toBe(doc);
    expect(selected()).toBe(true);
    expect(press("Delete")).toBe(true);
    expect(view.state.doc.toString()).toBe("Intro\nThe paragraph.\n");
    expect(view.state.selection.main.head).toBe("Intro".length);
    expect(undo(view)).toBe(true);
    expect(view.state.doc.toString()).toBe(doc);

    // Moving away unselects it, and Backspace elsewhere deletes text as always.
    view.dispatch({ selection: { anchor: doc.indexOf("The paragraph.") } });
    press("Backspace");
    view.dispatch({ selection: { anchor: doc.indexOf("paragraph") } });
    expect(selected()).toBe(false);
    expect(press("Backspace")).toBe(false);
  } finally {
    view.destroy();
  }
});

test("a note for the AI on the last line is selected, then deleted with the line break before it", () => {
  const note = "<!-- ai: Last -->";
  const doc = `Intro\n${note}`;
  const view = tableView(doc, [history()]);
  const press = () =>
    runScopeHandlers(
      view,
      new KeyboardEvent("keydown", { key: "Backspace", keyCode: 8, bubbles: true, cancelable: true }),
      "editor",
    );
  try {
    view.dispatch({ selection: { anchor: doc.length } });
    expect(press()).toBe(true);
    expect(view.state.selection.main).toMatchObject({ from: doc.indexOf(note), to: doc.length });
    expect(press()).toBe(true);
    expect(view.state.doc.toString()).toBe("Intro");
    expect(undo(view)).toBe(true);
    expect(view.state.doc.toString()).toBe(doc);
  } finally {
    view.destroy();
  }
});

test("typing next to a note for the AI's hidden line never changes the note", () => {
  const note = "<!-- ai: Keep me -->";
  const type = (view: EditorView, text: string) =>
    view.dispatch({ ...view.state.replaceSelection(text), userEvent: "input.type" });
  // ArrowLeft from the block below, then typing: the text goes on the line above.
  let view = tableView(`Intro\n${note}\nThe paragraph.\n`);
  try {
    view.dispatch({ selection: { anchor: view.state.doc.toString().indexOf("The paragraph.") } });
    expect(cursorCharLeft(view)).toBe(true);
    type(view, "!");
    expect(view.state.doc.toString()).toBe(`Intro!\n${note}\nThe paragraph.\n`);
  } finally {
    view.destroy();
  }
  // At the very top of the note the caret can rest before the note: typing gets a line of its own.
  view = tableView(`${note}\nThe paragraph.\n`);
  try {
    view.dispatch({ selection: { anchor: 0 } });
    type(view, "H");
    type(view, "i");
    expect(view.state.doc.toString()).toBe(`Hi\n${note}\nThe paragraph.\n`);
    expect(view.state.selection.main.head).toBe(2);
    expect(view.dom.querySelector(".cm-ai-note")).not.toBeNull();
  } finally {
    view.destroy();
  }
});

test("Add note for the AI puts the note above the block at the caret", async () => {
  const { useUi } = await import("../state/ui");
  const { addAiNote } = await import("./aiNotes");
  const doc = "# Title\n\nFirst line\nsecond line\n\n- one\n- two\n";
  const view = tableView(doc);
  try {
    vi.spyOn(useUi.getState(), "askText").mockResolvedValue("Tighten this");
    view.dispatch({ selection: { anchor: doc.indexOf("second") + 3 } });
    expect(addAiNote(view)).toBe(true);
    await vi.waitFor(() => expect(view.state.doc.toString()).toContain("Tighten"));
    expect(view.state.doc.toString()).toBe(
      "# Title\n\n<!-- ai: Tighten this -->\nFirst line\nsecond line\n\n- one\n- two\n",
    );
    // On a blank line, the next block; in a list, the whole list.
    const next = view.state.doc.toString();
    view.dispatch({ selection: { anchor: next.indexOf("- two") + 4 } });
    addAiNote(view);
    await vi.waitFor(() => expect(view.state.doc.toString()).toContain("\n<!-- ai: Tighten this -->\n- one"));
    view.dispatch({ selection: { anchor: view.state.doc.length } });
    const message = vi.spyOn(useUi.getState(), "showMessage");
    expect(addAiNote(view)).toBe(false);
    expect(message).toHaveBeenCalled();
  } finally {
    vi.restoreAllMocks();
    view.destroy();
  }
});

test("footnote references show as superscripts with their text, and definitions as muted lines", () => {
  const doc = "A claim[^src] here.\n\n[^src]: The source, page 4\n\nEnd\n";
  const view = tableView(doc);
  try {
    view.dispatch({ selection: { anchor: doc.indexOf("End") } });
    const refs = [...view.dom.querySelectorAll<HTMLElement>(".cm-footnote-ref")];
    expect(refs.map((r) => r.textContent)).toEqual(["src", "src"]);
    expect(refs[0].title).toBe("The source, page 4");
    // The definition's `[^`, `]:` and the space after it are hidden: `¹ text`.
    expect(view.dom.querySelector(".cm-footnote-def")?.textContent).toBe("srcThe source, page 4");
    expect(view.dom.querySelector(".cm-link")).toBeNull();
    // The source stays editable: with the caret on it, the brackets show.
    view.dispatch({ selection: { anchor: doc.indexOf("[^src]") + 2 } });
    expect(view.dom.querySelector(".cm-footnote-ref")?.textContent).toBe("[^src]");
    // With the caret anywhere on the definition line, its whole marker shows.
    view.dispatch({ selection: { anchor: doc.indexOf("page 4") } });
    expect(view.dom.querySelector(".cm-footnote-def")?.textContent).toBe("[^src]: The source, page 4");
    view.dispatch({ selection: { anchor: doc.indexOf("page 4") + "page 4".length } });
    expect(view.dom.querySelector(".cm-footnote-def")?.textContent).toBe("[^src]: The source, page 4");
  } finally {
    view.destroy();
  }
});
