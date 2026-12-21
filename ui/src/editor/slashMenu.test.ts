import { afterEach, expect, test, vi } from "vitest";
import { EditorState, type TransactionSpec } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { CompletionContext, type CompletionSection } from "@codemirror/autocomplete";
import { markdown } from "@codemirror/lang-markdown";
import { footnoteEdit, formatDate, formatDateTime, slashCompletion } from "./slashMenu";
import { install } from "../i18n";

function completion(doc: string, pos = doc.length, readOnly = false) {
  const state = EditorState.create({
    doc,
    selection: { anchor: pos },
    extensions: [markdown(), EditorState.readOnly.of(readOnly)],
  });
  return slashCompletion(new CompletionContext(state, pos, false));
}
test("slash menu opens at the start of a line or after a space anywhere on it", () => {
  expect(completion("# Note\n\n/")?.options.map((o) => o.label)).toContain("Table");
  expect(completion("  /heading")?.from).toBe(3);
  expect(completion("---\n\n/table")?.options.map((o) => o.label)).toContain("Table");
  expect(completion("Words /table")?.from).toBe(7);
  expect(completion("Meeting on /da")?.from).toBe(12);
  expect(completion("Meeting on / with Bob", 12)?.from).toBe(12);
  expect(completion("/table remaining", 6)?.from).toBe(1);
  for (const doc of ["https://", "a/b", "1/2", "Words / or", "```js\n/table", "---\nname: x\n/table", "<!--\n/table"])
    expect(completion(doc)).toBeNull();
  // Right in front of a word, or inside inline code, a slash is just text.
  expect(completion("/table", 1)).toBeNull();
  expect(completion("Say `a /b ` here", 9)).toBeNull();
  expect(completion("/table", 6, true)).toBeNull();
});

test("in the middle of a line, a space right after the slash closes the menu", () => {
  const midLine = completion("Words /")!;
  expect(midLine.validFor).toBeInstanceOf(RegExp);
  const validFor = midLine.validFor as RegExp;
  expect(validFor.test("")).toBe(true);
  expect(validFor.test("date and")).toBe(true);
  expect(validFor.test(" or")).toBe(false);
  // At the start of a line the filter may start with a space, as before.
  expect((completion("/")!.validFor as RegExp).test(" heading")).toBe(true);
});

test("slash commands are grouped and include the agreed text, block, link and media helpers", () => {
  const options = completion("/")!.options;
  expect(options.map((option) => option.label)).toEqual(
    expect.arrayContaining(["Info panel", "Custom panel", "Math block", "Wikilink", "Web link", "Embed file"]),
  );
  // Sections carry a rank, so the menu shows them in this order rather than alphabetically.
  const ranked = [...new Set(options.map((option) => option.section as CompletionSection))].sort(
    (a, b) => Number(a.rank ?? 0) - Number(b.rank ?? 0),
  );
  expect(ranked.map((section) => section.name)).toEqual(["Basic", "Date & time", "Panels", "Blocks", "Links & media"]);
  expect(options.every((option) => option.type?.startsWith("mosaic-slash:"))).toBe(true);
});

test("placeholder-based commands select the text to replace", () => {
  let state = EditorState.create({ doc: "/wiki", selection: { anchor: 5 }, extensions: [markdown()] });
  const result = slashCompletion(new CompletionContext(state, 5, false))!;
  const option = result.options.find((o) => o.label === "Wikilink")!;
  const view = {
    get state() {
      return state;
    },
    dispatch(spec: TransactionSpec) {
      state = state.update(spec).state;
    },
  } as EditorView;
  if (typeof option.apply !== "function") throw new Error("Expected an insertion command");
  option.apply(view, option, result.from, 5);
  expect(state.doc.toString()).toBe("[[Note]]");
  expect(state.sliceDoc(state.selection.main.from, state.selection.main.to)).toBe("Note");
});
test("table insertion replaces the command and leaves the caret outside the rendered block", () => {
  let state = EditorState.create({ doc: "Before\n/table\nAfter", selection: { anchor: 13 }, extensions: [markdown()] });
  const result = slashCompletion(new CompletionContext(state, 13, false))!;
  const option = result.options.find((o) => o.label === "Table")!;
  const view = {
    get state() {
      return state;
    },
    dispatch(spec: TransactionSpec) {
      state = state.update(spec).state;
    },
  } as EditorView;
  if (typeof option.apply !== "function") throw new Error("Expected an insertion command");
  option.apply(view, option, result.from, 13);
  expect(state.doc.toString()).toBe("Before\n| Column 1 | Column 2 |\n| --- | --- |\n|  |  |\n\nAfter");
  expect(state.selection.main.head).toBe(state.doc.toString().indexOf("After"));
});

test("a table inserted at the end keeps a blank separator after it", () => {
  let state = EditorState.create({ doc: "/table", selection: { anchor: 6 }, extensions: [markdown()] });
  const result = slashCompletion(new CompletionContext(state, 6, false))!;
  const option = result.options.find((o) => o.label === "Table")!;
  const view = {
    get state() {
      return state;
    },
    dispatch(spec: TransactionSpec) {
      state = state.update(spec).state;
    },
  } as EditorView;
  if (typeof option.apply !== "function") throw new Error("Expected an insertion command");
  option.apply(view, option, result.from, 6);
  expect(state.doc.toString()).toBe("| Column 1 | Column 2 |\n| --- | --- |\n|  |  |\n\n");
  expect(state.selection.main.head).toBe(state.doc.length);
});

function apply(label: string) {
  let state = EditorState.create({ doc: "Before\n\n/", selection: { anchor: 9 }, extensions: [markdown()] });
  const result = slashCompletion(new CompletionContext(state, 9, false))!;
  const option = result.options.find((o) => o.label === label)!;
  const view = {
    get state() {
      return state;
    },
    dispatch(spec: TransactionSpec) {
      state = state.update(spec).state;
    },
  } as EditorView;
  if (typeof option.apply !== "function") throw new Error("Expected an insertion command");
  option.apply(view, option, result.from, 9);
  return { state, option };
}

test("panels insert a callout with the caret on its body line; a custom panel selects its title", () => {
  for (const [label, type] of [
    ["Info panel", "info"],
    ["Note panel", "note"],
    ["Success panel", "success"],
    ["Warning panel", "warning"],
    ["Error panel", "error"],
    ["Decision", "decision"],
  ]) {
    const { state, option } = apply(label);
    expect(state.doc.toString()).toBe(`Before\n\n> [!${type}]\n> `);
    expect(state.selection.main.head).toBe(state.doc.length);
    expect((option as { hint?: string }).hint).toBe(`> [!${type}]`);
  }
  const { state } = apply("Custom panel");
  expect(state.doc.toString()).toBe("Before\n\n> [!custom] Title\n> ");
  expect(state.sliceDoc(state.selection.main.from, state.selection.main.to)).toBe("Title");
});

test("most options show the Markdown you could type instead", () => {
  const options = completion("/")!.options as { label: string; hint?: string }[];
  const hint = (label: string) => options.find((o) => o.label === label)?.hint;
  expect(hint("Heading 2")).toBe("##");
  expect(hint("Bullet list")).toBe("-");
  expect(hint("Code block")).toBe("```");
});

function run(doc: string, label: string, pos = doc.indexOf("|")) {
  doc = doc.replace("|", "");
  let state = EditorState.create({ doc, selection: { anchor: pos }, extensions: [markdown()] });
  const result = slashCompletion(new CompletionContext(state, pos, false))!;
  const option = result.options.find((o) => o.label === label)!;
  const view = {
    get state() {
      return state;
    },
    dispatch(spec: TransactionSpec) {
      state = state.update(spec).state;
    },
  } as EditorView;
  if (typeof option.apply !== "function") throw new Error("Expected an insertion command");
  option.apply(view, option, result.from, pos);
  const { from, to, head } = state.selection.main;
  const text = state.doc.toString();
  // The caret shows as `|`, a selection as `[...]`.
  return from === to
    ? `${text.slice(0, head)}|${text.slice(head)}`
    : `${text.slice(0, from)}[${text.slice(from, to)}]${text.slice(to)}`;
}

test("links and dates are inserted in place in the middle of a line", () => {
  expect(run("See /wiki| for more", "Wikilink")).toBe("See [[[Note]]] for more");
  expect(run("Read /link|", "Web link")).toBe("Read [[Link text]](https://example.com)");
});

test("a block chosen in the middle of a line starts a paragraph below it, taking the text after the caret", () => {
  expect(run("Hello /h1|", "Heading 1")).toBe("Hello\n\n# |");
  expect(run("Hello /h1| world", "Heading 1")).toBe("Hello\n\n# |world");
  expect(run("Plan /todo| call Bob", "Checkbox")).toBe("Plan\n\n- [ ] |call Bob");
  expect(run("Note /info| careful", "Info panel")).toBe("Note\n\n> [!info]\n> |careful");
  // A divider straight under text would turn it into a heading, so there's a blank line between.
  expect(run("Hello /div|", "Divider")).toBe("Hello\n\n---\n\n|");
});

test("text after a table, code or math block chosen mid-line follows the block after a blank line", () => {
  expect(run("Hello /table| world", "Table")).toBe(
    "Hello\n\n| Column 1 | Column 2 |\n| --- | --- |\n|  |  |\n\n|world",
  );
  expect(run("Hello /code| world", "Code block")).toBe("Hello\n\n```\n|\n```\n\nworld");
  expect(run("/math| world", "Math block")).toBe("$$\n|\n$$\n\nworld");
  expect(run("Hello /table|\nAfter", "Table")).toBe(
    "Hello\n\n| Column 1 | Column 2 |\n| --- | --- |\n|  |  |\n\n|After",
  );
});

test("in a quote, panel or list item, blocks stay inside it", () => {
  expect(run("> /h1|", "Heading 1")).toBe("> # |");
  expect(run("- /todo|", "Checkbox")).toBe("- - [ ] |");
  expect(run("> [!info]\n> /code|", "Code block")).toBe("> [!info]\n> ```\n> |\n> ```\n> ");
  expect(run("> note /warn|", "Warning panel")).toBe("> note\n>\n> > [!warning]\n> > |");
  expect(run("- item /quote| text", "Quote")).toBe("- item\n\n  > |text");
  expect(run("- [>] moved /quote| text", "Quote")).toBe("- [>] moved\n\n      > |text");
  expect(run("> /custom|", "Custom panel")).toBe("> > [!custom] [Title]\n> > ");
});

afterEach(() => {
  vi.useRealTimers();
});

test("dates are written dd.mm.yyyy, with a 24-hour time", () => {
  expect(formatDate(new Date(2026, 0, 5, 9, 7))).toBe("05.01.2026");
  expect(formatDateTime(new Date(2026, 11, 31, 18, 4))).toBe("31.12.2026 18:04");
});

test("the date options insert the current date, and show it before you choose", () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 11, 10, 14, 30));
  const options = completion("/")!.options as { label: string; hint?: string; section?: unknown }[];
  expect(options.find((o) => o.label === "Date")?.hint).toBe("10.12.2026");
  expect(options.find((o) => o.label === "Date and time")?.hint).toBe("10.12.2026 14:30");
  expect(run("Meeting on /date|", "Date")).toBe("Meeting on 10.12.2026|");
  expect(run("Sent /date| to Bob", "Date and time")).toBe("Sent 10.12.2026 14:30| to Bob");
  expect(run("/date|", "Date")).toBe("10.12.2026|");
});

test("Footnote inserts the next free number and its definition at the end, with the caret there", () => {
  const { state } = apply("Footnote");
  expect(state.doc.toString()).toBe("Before\n\n[^1]\n\n[^1]: ");
  expect(state.selection.main.head).toBe(state.doc.length);
  const edited = (doc: string, at: number) => {
    const s = EditorState.create({ doc });
    return s.update(footnoteEdit(s, at, at + 1)).state;
  };
  // Mid-line, after earlier footnotes: the next number, its definition under the others.
  const doc = "Claim[^1] and more /\n\n[^1]: Source\n";
  const next = edited(doc, doc.indexOf("/"));
  expect(next.doc.toString()).toBe("Claim[^1] and more [^2]\n\n[^1]: Source\n[^2]: ");
  expect(next.selection.main.head).toBe(next.doc.length);
  expect(edited("Text /", 5).doc.toString()).toBe("Text [^1]\n\n[^1]: ");
});

test("in another language an option shows its translation and is found by either word, accents included", () => {
  install({
    language: "fr",
    translate: (key) => (key === "Heading 1" ? "Titre 1" : key === "Table" ? "Tableau à deux" : undefined),
  });
  try {
    const result = completion("/")!;
    const heading = result.options.find((o) => o.displayLabel === "Titre 1")!;
    expect(heading.label).toBe("Titre 1 Heading 1");
    expect(result.options.find((o) => o.label === "Divider")?.displayLabel).toBeUndefined();
    const validFor = result.validFor as RegExp;
    expect(validFor.test("tableau à")).toBe(true);
    expect(validFor.test("table")).toBe(true);
  } finally {
    install({ language: "en" });
  }
});
