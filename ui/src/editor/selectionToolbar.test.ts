import { expect, test } from "vitest";
import { cleanNoteName, markdownMarkEdit, suggestNoteName } from "./selectionToolbar";

function apply(doc: string, from: number, to: number, mark: "**" | "*") {
  const edit = markdownMarkEdit(doc, from, to, mark);
  let text = doc;
  for (const change of [...edit.changes].sort((a, b) => b.from - a.from)) {
    text = text.slice(0, change.from) + (change.insert ?? "") + text.slice(change.to ?? change.from);
  }
  return { text, selected: text.slice(edit.selection.anchor, edit.selection.head) };
}

test("bold and italic actions wrap the selection and retain it", () => {
  expect(apply("Make this clear", 5, 9, "**")).toEqual({ text: "Make **this** clear", selected: "this" });
});

test("a formatting action toggles surrounding Markdown markers off", () => {
  expect(apply("Make **this** clear", 7, 11, "**")).toEqual({ text: "Make this clear", selected: "this" });
});

test("italic composes with bold instead of removing one bold marker", () => {
  expect(apply("Make **this** clear", 7, 11, "*")).toEqual({ text: "Make ***this*** clear", selected: "this" });
  expect(apply("Make ***this*** clear", 8, 12, "*")).toEqual({ text: "Make **this** clear", selected: "this" });
});

test("a moved selection's name is its first heading, else its first line, without markup", () => {
  expect(suggestNoteName("Intro text\n\n## The **big** [[Plan|plan]]\nMore")).toBe("The big plan");
  expect(suggestNoteName("\n- [ ] Call [Anna](https://x.y) about `deploy`: 3/4 done?\n")).toBe(
    "Call Anna about deploy 3 4 done",
  );
  expect(suggestNoteName("> ==Quoted== #tag ^id")).toBe("Quoted tag id");
  expect(suggestNoteName("- [>] Call the bank")).toBe("Call the bank");
  expect(suggestNoteName("1. [-] Old idea")).toBe("Old idea");
  expect(suggestNoteName("...hidden")).toBe("hidden");
  const long = suggestNoteName("word ".repeat(30));
  expect(long.length).toBeLessThanOrEqual(60);
  expect(long.endsWith("word")).toBe(true);
  expect(cleanNoteName("a".repeat(80))).toHaveLength(60);
  expect(suggestNoteName("   ")).toBe("");
});
