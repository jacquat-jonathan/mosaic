// @vitest-environment jsdom
import { expect, test } from "vitest";
import { cellMarkdown, renderCellMarkdown } from "./tableCell";
import { renderInlineMarkdown } from "../markdown";
import { formatTable, parseTable } from "./tableEdit";

test("edited rich cells retain formatting, wikilinks, code, math and line breaks as Markdown", () => {
  const cell = document.createElement("td");
  renderCellMarkdown(cell, "**Bold** and *italic*, ~~old~~, `a` [[Notes/Plan|the plan]] $x^2$<br>next");
  const source = cellMarkdown(cell);
  expect(source).toContain("**Bold**");
  expect(source).toContain("*italic*");
  expect(source).toContain("~~old~~");
  expect(source).toContain("`a`");
  expect(source).toContain("[[Notes/Plan|the plan]]");
  expect(source).toContain("$x^2$");
  expect(source).toContain("<br>next");
});
test("literal punctuation and pipes survive rich editing and table round trips", () => {
  const cell = document.createElement("td");
  cell.textContent = "literal *stars* and a|b [x]";
  const source = cellMarkdown(cell);
  const t = { header: ["Cell"], align: [null], rows: [[source]] };
  const next = parseTable(formatTable(t));
  const rendered = document.createElement("div");
  rendered.innerHTML = renderInlineMarkdown(next.rows[0][0]);
  expect(rendered.textContent).toBe(cell.textContent);
  expect(rendered.querySelector("em")).toBeNull();
});

test("native placeholder breaks and whitespace at formatting boundaries stay valid Markdown", () => {
  const cell = document.createElement("td");
  cell.innerHTML = "<br>";
  expect(cellMarkdown(cell)).toBe("");
  cell.innerHTML = "<b>bold </b>next <i> italic </i>";
  expect(cellMarkdown(cell)).toBe("**bold** next  *italic* ");
  cell.innerHTML = "<b></b>";
  expect(cellMarkdown(cell)).toBe("");
});

test("double brackets in a code span stay literal in a cell and through an edit", () => {
  const cell = document.createElement("td");
  renderCellMarkdown(cell, "`[[Note]]`");
  expect(cell.querySelector("code")?.textContent).toBe("[[Note]]");
  expect(cell.querySelector("[data-target]")).toBeNull();
  expect(cellMarkdown(cell)).toBe("`[[Note]]`");
});

/** Types `char` at the end of the cell, as a caret after its last character would. */
function typeAtEnd(cell: HTMLElement, char: string) {
  const last = cell.lastChild;
  if (last?.nodeType === Node.TEXT_NODE) (last as Text).appendData(char);
  else cell.append(char);
}

test.each([
  "See [[Spec#Rollout]] now",
  "[[Spec^abc123]]",
  "[[#Local heading]]",
  "![[pic.png|300]] and [[Notes/Plan|the plan]]",
  "H<sub>2</sub>O and <kbd>Ctrl</kbd>",
  "`$a$` costs $b$",
  "note[^1]",
  '[site](url "Title")',
  "__strong__ _em_ ~one~ ==mark== a_b \\* x &amp; y <br> z",
  "<span>unknown</span> tail",
])("typing in a cell keeps the rest of its Markdown byte for byte: %s", (source) => {
  const cell = document.createElement("td");
  renderCellMarkdown(cell, source);
  expect(cellMarkdown(cell)).toBe(source);
  typeAtEnd(cell, "!");
  expect(cellMarkdown(cell)).toBe(`${source}!`);
});

test("an edit inside formatting or a link label rewrites only that part", () => {
  const cell = document.createElement("td");
  renderCellMarkdown(cell, '__bold__ [site](url "Title") [[Spec#Rollout|spec]] `$a$` costs $b$');
  (cell.querySelector("strong")!.firstChild as Text).appendData("er");
  (cell.querySelector("a")!.firstChild as Text).insertData(0, "my ");
  (cell.querySelector("[data-target]")!.firstChild as Text).appendData("s");
  const costs = [...cell.childNodes].find((n) => n.textContent === " costs ") as Text;
  costs.insertData(6, " *");
  expect(cellMarkdown(cell)).toBe('__bolder__ [my site](url "Title") [[Spec#Rollout|specs]] `$a$` costs \\* $b$');
  expect(cell.querySelector<HTMLElement>("[data-markdown-source]")?.dataset.markdownSource).toBe("$b$");
});
