// @vitest-environment jsdom
// Invariants for the editor: it never changes text nobody touched. Opening a note, moving through it and
// typing in one table cell must leave every other byte of the file as it was.
import { forceParsing } from "@codemirror/language";
import { EditorState, Transaction } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, beforeAll, expect, test, vi } from "vitest";
import type { EditorContext } from "./context";
import { markdownExtensions } from "./setup";
import { cellMarkdown, renderCellMarkdown } from "./tableCell";

beforeAll(() => {
  Range.prototype.getClientRects ??= () => [] as unknown as DOMRectList;
  Range.prototype.getBoundingClientRect ??= () => new DOMRect();
});
afterEach(() => {
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

const context = {
  path: "Notes/Round trip.md",
  resolve: () => null,
  openLink: vi.fn(),
  openExternal: vi.fn(),
  openTag: vi.fn(),
  fileUrl: async (path: string) => `blob:${path}`,
  readText: async () => "",
  importDrop: () => null,
  linkCandidates: () => [],
} as unknown as EditorContext;

function mount(doc: string) {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  const changes: string[] = [];
  const onChange = vi.fn();
  const parent = document.body.appendChild(document.createElement("div"));
  const view = new EditorView({
    parent,
    state: EditorState.create({
      doc,
      extensions: [
        markdownExtensions(context, onChange, false),
        EditorView.updateListener.of((u) => {
          for (const tr of u.transactions) if (tr.docChanged) changes.push(tr.annotation(Transaction.userEvent) ?? "?");
        }),
      ],
    }),
  });
  forceParsing(view, doc.length, 1000);
  return { view, changes, onChange };
}

const NOTE = [
  "---",
  "title: Round trip",
  "tags: [a, b]",
  "---",
  "# Heading",
  "",
  "Text with **bold**, [[Link#Part|alias]], `code`, $x^2$ and ==mark==.",
  "",
  "- [ ] Task <!-- mosaic:state=in-progress -->",
  "- [x] Done",
  "  1. nested",
  "",
  "> [!note] Panel",
  "> | a | b |",
  "> | - | - |",
  "> | 1 | 2 |",
  "",
  "<!-- widths 120 80 -->",
  "| Name | Link |",
  "| :--- | ---: |",
  "| x    | [[Spec#Rollout]] |",
  "",
  "```mermaid",
  "graph TD; A-->B",
  "```",
  "",
  "![[pic.png|200]] ![alt](pic%20one.png)",
  "",
  "| last | table |",
  "| --- | --- |",
  "| end | here |",
].join("\n");

test.each([
  ["LF", `${NOTE}\n`],
  ["CRLF", `${NOTE.replace(/\n/g, "\r\n")}\r\n`],
  ["no trailing newline", NOTE],
])("opening and moving through a note changes nothing (%s)", async (_name, doc) => {
  const { view, changes, onChange } = mount(doc);
  try {
    // Walk the caret through every line, then let deferred work (table focus, widgets) run.
    for (let n = 1; n <= view.state.doc.lines; n++) {
      const line = view.state.doc.line(n);
      for (const pos of [line.from, Math.floor((line.from + line.to) / 2), line.to])
        view.dispatch({ selection: { anchor: pos }, userEvent: "select" });
    }
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(changes).toEqual([]);
    expect(onChange).not.toHaveBeenCalled();
    expect(view.state.doc.toString()).toBe(doc.replace(/\r\n/g, "\n"));
  } finally {
    view.destroy();
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
});

/** The cells of a table row's source, between unescaped pipes. */
const cellsOf = (line: string) => {
  const body = line.replace(/^[ \t>]*/, "");
  const parts: string[] = [];
  let cell = "";
  for (let i = 0; i < body.length; i++) {
    if (body[i] === "\\" && body[i + 1] === "|") {
      cell += "\\|";
      i++;
    } else if (body[i] === "|") {
      parts.push(cell);
      cell = "";
    } else cell += body[i];
  }
  parts.push(cell);
  return parts.slice(1, -1);
};

const TABLES = [
  "| a | b |\n| --- | --- |\n| 1 | 2 |",
  "> | q | r |\n> |---|---|\n> | 3 | 4 |",
  "- | l | m |\n  | - | - |\n  | 5 | 6 |",
  "| Link | Html | Code |\n| :-- | :-: | --: |\n| [[Spec#Rollout]] | <kbd>K</kbd> x<sub>2</sub> | `a [[b]]` $y$ |",
  '| Bold | Foot |\n| --- | --- |\n| __b__ and *i* | ref[^1] and [t](u "title") |',
];

test.each(TABLES.map((t) => [t.split("\n")[0], t]))("typing in one cell changes only that cell: %s", (_h, table) => {
  const doc = `Before\n\n${table}\n\nAfter\n`;
  const lines = doc.split("\n");
  const { view } = mount(doc);
  try {
    view.dispatch({ selection: { anchor: doc.length } });
    const cells = [...view.dom.querySelectorAll<HTMLElement>(".cm-table-wrap th, .cm-table-wrap td")];
    expect(cells.length).toBeGreaterThan(0);
    for (const index of cells.keys()) {
      const before = view.state.doc.toString();
      const cell = [...view.dom.querySelectorAll<HTMLElement>(".cm-table-wrap th, .cm-table-wrap td")][index];
      const row = Number(cell.dataset.row);
      const col = Number(cell.dataset.col);
      cell.append("!");
      cell.dispatchEvent(new InputEvent("input", { bubbles: true }));
      expect(view.state.doc.toString()).not.toBe(before);
      const after = view.state.doc.toString().split("\n");
      const old = before.split("\n");
      expect(after.length).toBe(old.length);
      const lineIndex = lines.indexOf(table.split("\n")[0]) + (row < 0 ? 0 : row + 2);
      for (const [i, text] of after.entries()) {
        if (i !== lineIndex) {
          expect(text).toBe(old[i]);
          continue;
        }
        expect(text.slice(0, text.indexOf("|"))).toBe(old[i].slice(0, old[i].indexOf("|")));
        const was = cellsOf(old[i]);
        const now = cellsOf(text);
        expect(now.length).toBe(was.length);
        for (const c of was.keys())
          if (c === col) expect(now[c].trim()).toBe(`${was[c].trim()}!`);
          else expect(now[c]).toBe(was[c]);
      }
    }
  } finally {
    view.destroy();
  }
});

test.each([
  "plain text",
  "**Bold** and *italic*, ~~old~~",
  "`code` and `a [[b]]`",
  "[[Notes/Plan|the plan]] and [[Spec#Rollout]] and [[Doc^block]]",
  "$x^2$ next to `y`",
  "a<br>b",
  "<kbd>K</kbd> and x<sub>2</sub>",
  '[text](https://example.test "title")',
  "literal \\| pipe",
  "__bold__ and _em_",
  "ref[^1]",
])("a cell renders and reads back as the same Markdown: %s", (source) => {
  const cell = document.createElement("td");
  renderCellMarkdown(cell, source);
  expect(cellMarkdown(cell)).toBe(source);
});
