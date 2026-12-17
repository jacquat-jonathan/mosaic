// @vitest-environment jsdom
import { act, cleanup, render } from "@testing-library/react";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, beforeAll, beforeEach, expect, test, vi } from "vitest";
import { useWorkspace } from "../state/workspace";
import { AUTOSAVE_MS } from "../state/buffers";
import { api } from "../ipc/api";
import { resetMock } from "../ipc/mock";
import { dropNoteView, noteCursorPosition, setNoteView } from "../editor/noteViews";
import { CodeEditor } from "./CodeEditor";

// jsdom has no layout; CodeMirror measures text ranges after each update.
beforeAll(() => {
  Range.prototype.getClientRects ??= () => [] as unknown as DOMRectList;
  Range.prototype.getBoundingClientRect ??= () => new DOMRect();
});
beforeEach(() => {
  resetMock();
  useWorkspace.setState({ panes: [{ id: "p", tabs: [], active: null }], focused: "p", buffers: {}, direction: "row" });
});
afterEach(cleanup);

const ws = () => useWorkspace.getState();
/** Lets the editor report and the autosave run. */
const settle = () => act(() => new Promise((done) => setTimeout(done, AUTOSAVE_MS + 100)));

function Editor({ path }: { path: string }) {
  const buffer = useWorkspace((s) => s.buffers[path]);
  return buffer ? <CodeEditor buffer={buffer} wrap /> : null;
}

const append = (view: EditorView, text: string) =>
  act(() => view.dispatch({ changes: { from: view.state.doc.length, insert: text }, userEvent: "input" }));

test("edits in two panes on the same file both reach disk and both panes", async () => {
  const path = "Plain.txt";
  await api.write(path, "Plain text file.\nSecond line.\n");
  await ws().open(path);
  ws().split("row");
  const { container } = render(
    <>
      <Editor path={path} />
      <Editor path={path} />
    </>,
  );
  await vi.waitFor(() => expect(container.querySelectorAll(".cm-editor")).toHaveLength(2));
  const [left, right] = [...container.querySelectorAll(".cm-editor")].map(
    (el) => EditorView.findFromDOM(el as HTMLElement)!,
  );
  act(() => right.dispatch({ selection: { anchor: 3, head: 8 } }));

  append(left, "LEFT EDIT\n");
  await settle();
  expect(right.state.doc.toString()).toBe("Plain text file.\nSecond line.\nLEFT EDIT\n");
  // The passive pane's selection is kept, not reset to the start.
  expect(right.state.selection.main).toMatchObject({ anchor: 3, head: 8 });

  append(right, "RIGHT EDIT");
  await settle();
  const expected = "Plain text file.\nSecond line.\nLEFT EDIT\nRIGHT EDIT";
  expect((await api.read(path)).content).toBe(expected);
  expect(left.state.doc.toString()).toBe(expected);
  expect(ws().buffers[path]).toMatchObject({ content: expected, dirty: false, conflict: null });
});

test("closing one pane's editor keeps the note's other editor for commands", () => {
  const view = (head: number) => ({ state: EditorState.create({ doc: "abcdef", selection: { anchor: head } }) });
  const left = view(1) as unknown as EditorView;
  const right = view(4) as unknown as EditorView;
  setNoteView("Idea.md", left);
  setNoteView("Idea.md", right);
  expect(noteCursorPosition("Idea.md")).toBe(4);
  // Using the left pane again makes it the one commands act on.
  setNoteView("Idea.md", left);
  expect(noteCursorPosition("Idea.md")).toBe(1);
  dropNoteView("Idea.md", left);
  expect(noteCursorPosition("Idea.md")).toBe(4);
  dropNoteView("Idea.md", right);
  expect(noteCursorPosition("Idea.md")).toBeNull();
});
