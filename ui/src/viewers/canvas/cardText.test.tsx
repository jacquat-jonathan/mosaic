// @vitest-environment jsdom
import { fireEvent, render } from "@testing-library/react";
import { useRef, useState } from "react";
import { expect, test } from "vitest";
import { clickableTasks, taskBoxOffsets, toggleTaskAt, useFollowText } from "./cardText";
import { renderMarkdown } from "../../markdown";

/** An open card: the text box, with each keystroke sent to the card's text as the editor does. */
function OpenCard({ text, onText }: { text: string; onText(t: string): void }) {
  const ref = useRef<HTMLTextAreaElement>(null);
  useFollowText(ref, text);
  return <textarea ref={ref} defaultValue={text} onInput={(e) => onText(e.currentTarget.value)} />;
}

function Harness({ outside }: { outside: string | null }) {
  const [text, setText] = useState("Old");
  const shown = outside ?? text;
  return <OpenCard text={shown} onText={setText} />;
}

test("an open card that hasn't been typed in takes the text changed on disk", () => {
  const { container, rerender } = render(<Harness outside={null} />);
  const box = container.querySelector("textarea")!;
  expect(box.value).toBe("Old");
  rerender(<Harness outside="From the agent" />);
  expect(box.value).toBe("From the agent");
});

test("typing is never replaced by its own echo", () => {
  const { container } = render(<Harness outside={null} />);
  const box = container.querySelector("textarea")!;
  fireEvent.input(box, { target: { value: "Old and new" } });
  expect(box.value).toBe("Old and new");
});

/** The boxes of `text` as drawn: ticked or not, in order. */
const boxes = (text: string) => {
  const div = document.createElement("div");
  div.innerHTML = renderMarkdown(text);
  return [...div.querySelectorAll<HTMLInputElement>("input[type=checkbox]")].map((b) => b.checked);
};
/** Each box's character, as found in the text. */
const marks = (text: string) => taskBoxOffsets(text).map((at) => (at === null ? null : text[at]));

test("each drawn checkbox is found in the text, in order", () => {
  const text = "- [ ] one\n- [x] two\n  - [ ] nested\n    - [X] deeper\n- plain\n";
  expect(boxes(text)).toEqual([false, true, false, true]);
  expect(marks(text)).toEqual([" ", "x", " ", "X"]);
  expect(toggleTaskAt(text, 0)).toBe("- [x] one\n- [x] two\n  - [ ] nested\n    - [X] deeper\n- plain\n");
  expect(toggleTaskAt(text, 3)).toBe("- [ ] one\n- [x] two\n  - [ ] nested\n    - [ ] deeper\n- plain\n");
  expect(toggleTaskAt(text, 4)).toBeNull();
});

test("ordered lists and the other bullets", () => {
  const text = "1. [ ] first\n2) [x] second\n\n* [ ] star\n\n+ [ ] plus\n";
  expect(boxes(text)).toEqual([false, true, false, false]);
  expect(toggleTaskAt(text, 1)).toBe("1. [ ] first\n2) [ ] second\n\n* [ ] star\n\n+ [ ] plus\n");
  expect(toggleTaskAt(text, 3)).toBe("1. [ ] first\n2) [x] second\n\n* [ ] star\n\n+ [x] plus\n");
});

test("a box in a code fence is not one, and the boxes after it still match", () => {
  const text =
    "```\n- [ ] in code\n```\n\n- [ ] in code\n  ```md\n  - [ ] fenced in an item\n  ```\n- [ ] fenced in an item\n";
  expect(boxes(text)).toEqual([false, false]);
  const ticked = toggleTaskAt(text, 1)!;
  expect(ticked).toBe(
    "```\n- [ ] in code\n```\n\n- [ ] in code\n  ```md\n  - [ ] fenced in an item\n  ```\n- [x] fenced in an item\n",
  );
  expect(toggleTaskAt(text, 0)!.startsWith("```\n- [ ] in code\n```\n\n- [x] in code")).toBe(true);
});

test("boxes in quotes and callouts, with Windows line ends", () => {
  const text = "> - [ ] quoted\r\n> > - [x] deeper\r\n\r\n> [!todo] Today\r\n> - [ ] in a panel\r\n";
  expect(boxes(text)).toEqual([false, true, false]);
  expect(marks(text)).toEqual([" ", "x", " "]);
  expect(toggleTaskAt(text, 2)).toBe(
    "> - [ ] quoted\r\n> > - [x] deeper\r\n\r\n> [!todo] Today\r\n> - [x] in a panel\r\n",
  );
});

test("the same line twice: each box is its own", () => {
  const text = "- [ ] same\n- [ ] same\n";
  expect(toggleTaskAt(text, 1)).toBe("- [ ] same\n- [x] same\n");
});

test("only canvas cards get clickable boxes", () => {
  const html = renderMarkdown("- [ ] a\n- [x] b");
  expect(html).toContain("disabled");
  const cards = clickableTasks(html);
  expect(cards).not.toContain("disabled");
  const div = document.createElement("div");
  div.innerHTML = cards;
  const inputs = [...div.querySelectorAll<HTMLInputElement>("input")];
  expect(inputs.map((b) => [b.dataset.task, b.checked, b.classList.contains("nodrag")])).toEqual([
    ["0", false, true],
    ["1", true, true],
  ]);
});

test("a checkbox written as HTML is not numbered, so the task boxes after it keep their places", () => {
  const text =
    '<input type="checkbox" checked>\n\nRaw <input type=checkbox data-md-task> too\n\n- [ ] first\n- [ ] second\n';
  const div = document.createElement("div");
  div.innerHTML = clickableTasks(renderMarkdown(text));
  const inputs = [...div.querySelectorAll<HTMLInputElement>("input[type=checkbox]")];
  expect(inputs.map((b) => b.dataset.task ?? null)).toEqual([null, null, "0", "1"]);
  // The raw boxes stay as written: not clickable, and they can't pass for a task item's box.
  expect(inputs[0].classList.contains("canvas-task-box")).toBe(false);
  expect(inputs[1].hasAttribute("data-md-task")).toBe(false);
  // Ticking box 1 ticks the second task item, not the one before it.
  expect(toggleTaskAt(text, Number(inputs[3].dataset.task))).toBe(text.replace("- [ ] second", "- [x] second"));
});
