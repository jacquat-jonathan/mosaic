// @vitest-environment jsdom
import { EditorState } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { act, cleanup } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { blockRenderers } from "./blocks";
import { editorContext, type EditorContext } from "./context";
import {
  BulletWidget,
  CanvasEmbedWidget,
  CheckboxWidget,
  ImageWidget,
  LinkWidget,
  MathWidget,
  NoteEmbedWidget,
  OutlineNumberWidget,
  ReactWidget,
  RenderedBlockWidget,
  RuleWidget,
  TableWidget,
  stripFrontmatter,
} from "./widgets";
import { useUi } from "../state/ui";

const context: EditorContext = {
  path: "Notes/Test.md",
  resolve: vi.fn(() => null),
  openLink: vi.fn(),
  openExternal: vi.fn(),
  openTag: vi.fn(),
  fileUrl: vi.fn(async (path) => `blob:${path}`),
  readText: vi.fn(async () => "---\ntitle: Hidden\n---\n# Visible\nBody"),
  importDrop: vi.fn(() => null),
  importPaste: vi.fn(() => null),
  linkCandidates: vi.fn(() => []),
  openAsDiagram: vi.fn(),
};

const state = () =>
  EditorState.create({ doc: "| A | B |\n| --- | --- |\n| one | two |\n", extensions: [editorContext.of(context)] });
const fakeView = (editorState = state()) =>
  ({
    state: editorState,
    dispatch: vi.fn(),
    focus: vi.fn(),
    posAtDOM: vi.fn(() => 0),
  }) as unknown as EditorView;

beforeEach(() => {
  class ResizeObserverMock {
    observe() {}
    disconnect() {}
  }
  vi.stubGlobal("ResizeObserver", ResizeObserverMock);
  vi.clearAllMocks();
  localStorage.clear();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  blockRenderers.delete("coverage-sync");
  blockRenderers.delete("coverage-async");
  blockRenderers.delete("coverage-fail");
});

test("small widgets render, compare and dispatch their interactions", async () => {
  const view = fakeView();
  const link = new LinkWidget("Alias", "Notes/Target", true);
  expect(link.eq(new LinkWidget("Alias", "Notes/Target", true))).toBe(true);
  expect(link.eq(new LinkWidget("Other", "Notes/Target", false))).toBe(false);
  expect(link.toDOM()).toMatchObject({ textContent: "Alias", className: "cm-wikilink" });
  expect(link.ignoreEvent()).toBe(false);

  const remote = new ImageWidget(null, "Remote", null, context, "https://example.test/a.png").toDOM(view);
  expect(remote.textContent).toContain("offline mode");
  const missing = new ImageWidget(null, "Missing", null, context).toDOM(view);
  expect(missing.textContent).toContain("Missing file");
  const image = new ImageWidget("Assets/a.png", "A", 320, context).toDOM(view);
  await vi.waitFor(() => expect(image.querySelector("img")?.src).toContain("blob:Assets/a.png"));
  expect(
    new ImageWidget("Assets/a.png", "A", 320, context).eq(new ImageWidget("Assets/a.png", "A", 320, context)),
  ).toBe(true);

  const math = new MathWidget("x^2", true);
  expect(math.toDOM(view).className).toBe("cm-math-block");
  expect(math.eq(new MathWidget("x^2", true))).toBe(true);
  expect(math.eq(new MathWidget("x", false))).toBe(false);

  expect(new OutlineNumberWidget("2.1.").toDOM().textContent).toBe("2.1.");
  expect(new BulletWidget().toDOM().textContent).toBe("•");
  expect(new RuleWidget().toDOM().className).toBe("cm-hr");
  // The box toggles the marker where it is when clicked: an edit above moved it since it was drawn.
  const taskView = fakeView(EditorState.create({ doc: "Intro\n- [ ] task" }));
  vi.mocked(taskView.posAtDOM).mockReturnValue(8);
  const checkbox = new CheckboxWidget(false).toDOM(taskView);
  checkbox.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
  checkbox.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  expect(taskView.dispatch).toHaveBeenCalledWith({ changes: { from: 9, to: 10, insert: "x" } });
  expect(new CheckboxWidget(true).eq(new CheckboxWidget(true))).toBe(true);
  // Named after its task; typing in the task renames the same box, a changed state draws a new one.
  expect(checkbox.getAttribute("aria-label")).toBe("Done");
  const named = new CheckboxWidget(false, "Buy milk");
  const box = named.toDOM(taskView);
  expect(box.getAttribute("aria-label")).toBe("Done: Buy milk");
  expect(named.eq(new CheckboxWidget(false, "Buy oat milk"))).toBe(false);
  expect(new CheckboxWidget(false, "Buy oat milk").updateDOM(box)).toBe(true);
  expect(box.getAttribute("aria-label")).toBe("Done: Buy oat milk");
  expect(new CheckboxWidget(true, "Buy oat milk").updateDOM(box)).toBe(false);
});

test("note and canvas embeds cover resolved, missing and failed content", async () => {
  const view = fakeView();
  const existing = new NoteEmbedWidget("Notes/Target.md", "Target", context).toDOM(view);
  await vi.waitFor(() => expect(existing.textContent).toContain("# Visible"));
  expect(existing.textContent).not.toContain("Hidden");
  const missing = new NoteEmbedWidget(null, "Absent", context).toDOM(view);
  expect(missing.textContent).toContain("doesn't exist");
  expect(new NoteEmbedWidget(null, "Absent", context).eq(new NoteEmbedWidget(null, "Absent", context))).toBe(true);

  const brokenContext = { ...context, readText: vi.fn(async () => Promise.reject(new Error("read failed"))) };
  const broken = new NoteEmbedWidget("broken.md", "Broken", brokenContext).toDOM(view);
  await vi.waitFor(() => expect(broken.textContent).toContain("read failed"));

  const canvas = new CanvasEmbedWidget("Diagram.canvas", "Diagram", {
    ...context,
    readText: vi.fn(async () => '{"nodes":[],"edges":[]}'),
  }).toDOM();
  document.body.append(canvas);
  await vi.waitFor(() => expect(canvas.querySelector("svg")).toBeTruthy(), { timeout: 10_000 });
  canvas.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, metaKey: true }));
  expect(context.openLink).toHaveBeenCalledWith("Diagram", true);
  expect(new CanvasEmbedWidget("Diagram.canvas", "Diagram", context).estimatedHeight).toBe(240);
  // Turning High contrast on or off redraws embedded diagrams with the new colours.
  const before = new CanvasEmbedWidget("Diagram.canvas", "Diagram", context, false);
  document.documentElement.dataset.colorTheme = "high-contrast";
  const after = new CanvasEmbedWidget("Diagram.canvas", "Diagram", context, false);
  const block = new RenderedBlockWidget("coverage-sync", "diagram", context, false);
  delete document.documentElement.dataset.colorTheme;
  expect(after.eq(before)).toBe(false);
  expect(block.eq(new RenderedBlockWidget("coverage-sync", "diagram", context, false))).toBe(false);
  expect(stripFrontmatter("---\na: 1\n---\nBody")).toBe("Body");
  expect(stripFrontmatter("Body")).toBe("Body");
  // The same block the editor and exports accept: spaces after the opening fence, or nothing inside.
  expect(stripFrontmatter("--- \na: 1\n---\nBody")).toBe("Body");
  expect(stripFrontmatter("---\n---\nBody")).toBe("Body");
});

test("rendered blocks handle links, source replacement, async success and errors", async () => {
  const view = fakeView(EditorState.create({ doc: "x\ndiagram\n", extensions: [editorContext.of(context)] }));
  blockRenderers.set("coverage-sync", (source, element, options) => {
    element.innerHTML = `<button data-target="Target">${source}</button>`;
    options.replaceSource?.("replacement");
  });
  const widget = new RenderedBlockWidget("coverage-sync", "diagram", context, false, undefined, 2);
  const element = widget.toDOM(view);
  element.querySelector("button")?.click();
  expect(context.openLink).toHaveBeenCalledWith("Target", false, false, null);
  expect(view.dispatch).toHaveBeenCalledWith({ changes: { from: 2, to: 9, insert: "replacement" } });
  expect(widget.eq(new RenderedBlockWidget("coverage-sync", "diagram", context, false, undefined, 2))).toBe(true);
  expect(widget.ignoreEvent()).toBe(true);
  expect(widget.estimatedHeight).toBe(120);

  blockRenderers.set("coverage-async", async (_source, target) => {
    target.textContent = "drawn";
  });
  expect(new RenderedBlockWidget("coverage-async", "ok", context, false, "preview").toDOM(view)).toBeTruthy();
  blockRenderers.set("coverage-fail", async () => Promise.reject(new Error("drawing failed")));
  const failed = new RenderedBlockWidget("coverage-fail", "bad", context, false, "failure").toDOM(view);
  await vi.waitFor(() => expect(failed.textContent).toContain("drawing failed"));
});

test("React widgets mount, update and unmount", async () => {
  const view = fakeView();
  const react = new ReactWidget("key", () => <strong>Hosted content</strong>, "hosted");
  const reactDom = react.toDOM(view);
  document.body.append(reactDom);
  await act(async () => {});
  expect(reactDom.textContent).toContain("Hosted content");
  expect(react.eq(new ReactWidget("key", () => <span />, "other"))).toBe(true);
  react.destroy(reactDom);
  await new Promise((resolve) => setTimeout(resolve));
});

test("table widget edits cells, opens its menu and exposes add controls", async () => {
  const view = fakeView();
  const widget = new TableWidget("| A | B |\n| --- | --- |\n| one | two |\n");
  const table = widget.toDOM(view);
  document.body.append(table);
  await Promise.resolve();
  expect(table.querySelectorAll("th,td")).toHaveLength(4);
  expect(table.querySelectorAll('[role="separator"]')).toHaveLength(1);
  const cell = table.querySelector("td") as HTMLElement;
  cell.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
  cell.textContent = "changed";
  cell.dispatchEvent(new InputEvent("input", { bubbles: true }));
  cell.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 5, clientY: 6 }));
  const menu = useUi.getState().menu!.items;
  expect(menu.filter((item) => !item.separator)).toHaveLength(5);
  expect(menu.find((item) => item.label === "Row")?.children?.some((item) => item.label === "Insert row below")).toBe(
    true,
  );
  cell.dispatchEvent(new FocusEvent("focusout", { bubbles: true, relatedTarget: document.body }));
  expect(view.dispatch).toHaveBeenCalled();
  widget.destroy(table);

  const addView = fakeView();
  const addTable = new TableWidget("| A |\n| --- |\n| one |\n").toDOM(addView);
  document.body.append(addTable);
  addTable
    .querySelector<HTMLButtonElement>('[aria-label="Insert row 2"]')
    ?.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  expect(addView.dispatch).toHaveBeenCalled();
});

/** The table text after a dispatched table edit (the widget sits at position 0 of the fake view). */
function applied(source: string, spec: unknown) {
  const changes = (spec as { changes: { from: number; to: number; insert: string }[] }).changes;
  return [...changes].reverse().reduce((s, c) => s.slice(0, c.from) + c.insert + s.slice(c.to), source);
}

test("table toolbar preserves drafts on alignment, spreadsheet paste grows the table, and read-only tables hide editing", async () => {
  const view = fakeView();
  const widget = new TableWidget("| A | B |\n| --- | --- |\n| one | two |\n");
  const dom = widget.toDOM(view);
  document.body.append(dom);
  await Promise.resolve();
  const cell = dom.querySelector("td")!;
  cell.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
  cell.innerHTML = "<strong>draft</strong>";
  cell.dispatchEvent(new InputEvent("input", { bubbles: true }));
  expect(view.dispatch).toHaveBeenCalledTimes(1);
  const drafted = applied("| A | B |\n| --- | --- |\n| one | two |\n", vi.mocked(view.dispatch).mock.calls[0][0]);
  expect(drafted).toBe("| A | B |\n| --- | --- |\n| **draft** | two |\n");
  new TableWidget(drafted).updateDOM(dom);
  vi.mocked(view.dispatch).mockClear();
  const align = dom.querySelector<HTMLSelectElement>('[aria-label="Column alignment"]')!;
  align.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
  expect(view.dispatch).not.toHaveBeenCalled();
  cell.dispatchEvent(new FocusEvent("focusout", { bubbles: true, relatedTarget: align }));
  expect(view.dispatch).not.toHaveBeenCalled();
  align.value = "right";
  align.dispatchEvent(new Event("change", { bubbles: true }));
  expect(applied(drafted, vi.mocked(view.dispatch).mock.calls[0][0])).toBe(
    "| A | B |\n| --: | --- |\n| **draft** | two |\n",
  );
  widget.destroy(dom);

  const pasteView = fakeView();
  const paste = new TableWidget("| A |\n| --- |\n| one |\n");
  const pasteDom = paste.toDOM(pasteView);
  document.body.append(pasteDom);
  await Promise.resolve();
  const event = new Event("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "clipboardData", { value: { getData: () => "left\tright\nnext\trow\n" } });
  pasteDom.querySelector("td")!.dispatchEvent(event);
  expect(event.defaultPrevented).toBe(true);
  expect(applied("| A |\n| --- |\n| one |\n", vi.mocked(pasteView.dispatch).mock.calls[0][0])).toBe(
    "| A    |       |\n| ---- | ----- |\n| left | right |\n| next | row   |\n",
  );
  paste.destroy(pasteDom);

  const readonly = fakeView(EditorState.create({ doc: "", extensions: [EditorState.readOnly.of(true)] }));
  const readonlyWidget = new TableWidget("| A |\n| --- |\n| one |\n");
  const readonlyDom = readonlyWidget.toDOM(readonly);
  expect(readonlyDom.querySelector<HTMLElement>(".table-toolbar")?.hidden).toBe(true);
  expect(readonlyDom.querySelector("select")).toBeNull();
  expect(readonlyDom.querySelector<HTMLElement>("td")?.contentEditable).toBe("false");
  readonlyWidget.destroy(readonlyDom);
});

describe("table widths", () => {
  beforeEach(() => {
    // jsdom has no layout: give the table and each cell a width.
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      const width = this.matches("table") ? 1000 : this.matches("th,td") ? 500 : 0;
      return new DOMRect(0, 0, width, 20);
    });
  });
  afterEach(() => vi.restoreAllMocks());
  const source = "| A | B |\n| --- | --- |\n| one | two |";
  const comment = "<!-- widths 30 70 -->";

  test("a widths comment sets percentage columns", async () => {
    const dom = new TableWidget(source, comment).toDOM(fakeView());
    document.body.append(dom);
    await Promise.resolve();
    expect([...dom.querySelectorAll("col")].map((c) => (c as HTMLElement).style.width)).toEqual(["30%", "70%"]);
    expect(dom.querySelector("table")!.classList.contains("resized")).toBe(true);
    // Only inner borders can be dragged: the table always spans the page.
    expect(dom.querySelectorAll(".table-resize")).toHaveLength(1);
  });

  test("a comment that doesn't match the table is ignored", async () => {
    const dom = new TableWidget(source, "<!-- widths 20 30 50 -->").toDOM(fakeView());
    document.body.append(dom);
    await Promise.resolve();
    expect(dom.querySelector("table")!.classList.contains("resized")).toBe(false);
  });

  test("resizing writes the comment above the table as one change", async () => {
    const view = fakeView();
    const dom = new TableWidget(source, comment).toDOM(view);
    document.body.append(dom);
    await Promise.resolve();
    dom
      .querySelector(".table-resize")!
      .dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    expect(vi.mocked(view.dispatch).mock.calls[0][0]).toMatchObject({
      changes: [{ from: 0, to: comment.length, insert: "<!-- widths 31 69 -->" }],
    });
  });

  test("the first resize adds the comment; resetting removes it", async () => {
    const view = fakeView();
    const dom = new TableWidget(source).toDOM(view);
    document.body.append(dom);
    await Promise.resolve();
    const handle = dom.querySelector(".table-resize")!;
    handle.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    expect(vi.mocked(view.dispatch).mock.calls[0][0]).toMatchObject({
      changes: [{ from: 0, to: 0, insert: "<!-- widths 51 49 -->\n" }],
    });

    const view2 = fakeView();
    const dom2 = new TableWidget(source, comment).toDOM(view2);
    document.body.append(dom2);
    await Promise.resolve();
    dom2.querySelector(".table-resize")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true }));
    expect(vi.mocked(view2.dispatch).mock.calls[0][0]).toMatchObject({
      changes: [{ from: 0, to: comment.length + 1, insert: "" }],
    });
  });

  test("adding a column updates the widths and the table in one change", async () => {
    const view = fakeView();
    const dom = new TableWidget(source, comment).toDOM(view);
    document.body.append(dom);
    await Promise.resolve();
    dom
      .querySelector<HTMLButtonElement>('[aria-label="Insert column 3"]')!
      .dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(view.dispatch).toHaveBeenCalledTimes(1);
    const spec = vi.mocked(view.dispatch).mock.calls[0][0] as { changes: { from: number; insert: string }[] };
    expect(spec.changes[0]).toEqual({ from: 0, to: comment.length, insert: "<!-- widths 20 47 33 -->" });
    // The table text itself starts after the comment line.
    expect(spec.changes.slice(1).every((c) => c.from > comment.length)).toBe(true);
  });
});

describe("table widths comment is never repaired behind the user's back", () => {
  test("adding a column to a table whose comment doesn't match leaves the comment alone", async () => {
    const view = fakeView();
    const stale = "<!-- widths 20 30 50 -->";
    const dom = new TableWidget("| A | B |\n| --- | --- |\n| one | two |", stale).toDOM(view);
    document.body.append(dom);
    await Promise.resolve();
    dom
      .querySelector<HTMLButtonElement>('[aria-label="Insert column 3"]')!
      .dispatchEvent(new MouseEvent("click", { bubbles: true }));
    const spec = vi.mocked(view.dispatch).mock.calls[0][0] as { changes: { from: number }[] };
    expect(spec.changes.every((c) => c.from > stale.length)).toBe(true);
  });
});

test("links in a rendered block open Markdown links as Markdown links", () => {
  const view = fakeView();
  blockRenderers.set("coverage-sync", (_source, element) => {
    element.innerHTML = '<a href="C%23%20tips.md#Intro">md</a><span data-target="Note#Part">wiki</span>';
  });
  const element = new RenderedBlockWidget("coverage-sync", "links", context, false).toDOM(view);
  element.querySelector("a")!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  expect(context.openLink).toHaveBeenLastCalledWith("C# tips.md", false, true, "Intro");
  element.querySelector("span")!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  expect(context.openLink).toHaveBeenLastCalledWith("Note#Part", false, false, null);
});
