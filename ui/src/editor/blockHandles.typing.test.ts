// @vitest-environment jsdom
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, beforeAll, expect, test, vi } from "vitest";

const scans = vi.hoisted(() => ({ count: 0 }));
vi.mock("./blockRanges", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./blockRanges")>();
  return {
    ...actual,
    blockRanges: (...args: Parameters<typeof actual.blockRanges>) => {
      scans.count++;
      return actual.blockRanges(...args);
    },
  };
});

import { blockHandles } from "./blockHandles";

beforeAll(() => {
  Range.prototype.getClientRects ??= () => [] as unknown as DOMRectList;
  Range.prototype.getBoundingClientRect ??= () => new DOMRect();
});
afterEach(() => document.body.replaceChildren());

test("typing with the block buttons shown doesn't rescan every block per keystroke", () => {
  const parent = document.body.appendChild(document.createElement("div"));
  const doc = "First paragraph\n\nSecond\n\nThird\n";
  const view = new EditorView({
    parent,
    state: EditorState.create({ doc, extensions: [markdown({ base: markdownLanguage }), blockHandles] }),
  });
  try {
    vi.spyOn(view, "posAtCoords").mockReturnValue(2);
    view.scrollDOM.dispatchEvent(new MouseEvent("mousemove", { clientX: 10, clientY: 0, bubbles: true }));
    const handle = view.scrollDOM.querySelector<HTMLButtonElement>('[aria-label="Move block"]')!;
    expect(view.scrollDOM.querySelector<HTMLElement>(".cm-block-actions")!.hidden).toBe(false);
    const before = scans.count;
    for (let i = 0; i < 5; i++) view.dispatch({ changes: { from: 5 + i, insert: "x" } });
    expect(scans.count).toBe(before);
    // Using the buttons finds the block where it is now, grown by the typing.
    handle.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    expect(view.state.selection.main.from).toBe(0);
    expect(view.state.selection.main.to).toBe("First paragraph".length + 5);
    expect(scans.count).toBe(before + 1);
  } finally {
    view.destroy();
  }
});
