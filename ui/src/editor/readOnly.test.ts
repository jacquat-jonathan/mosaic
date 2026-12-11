// @vitest-environment jsdom
import { Transaction } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, expect, test, vi } from "vitest";
import { applyReload } from "./CodeMirror";
import { codeExtensions } from "./setup";

afterEach(() => {
  vi.useRealTimers();
});

const editor = (doc: string, readOnly: boolean, onChange = vi.fn()) =>
  new EditorView({ doc, extensions: codeExtensions(null, onChange, readOnly) });

test("a read-only editor refuses changes dispatched by widgets, and reports nothing", () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const onChange = vi.fn();
  const view = editor("- [ ] task", true, onChange);
  // What a task checkbox, a query sort or a paste does: a change dispatched by code, not typing.
  view.dispatch({ changes: { from: 3, to: 4, insert: "x" } });
  view.dispatch({ changes: { from: 0, insert: "pasted " } });
  vi.advanceTimersByTime(200);
  expect(view.state.doc.toString()).toBe("- [ ] task");
  expect(onChange).not.toHaveBeenCalled();
  view.destroy();
});

test("a read-only editor still takes reloads from disk", () => {
  const view = editor("old", true);
  applyReload(view, "new from disk");
  expect(view.state.doc.toString()).toBe("new from disk");
  view.dispatch({ changes: { from: 0, insert: "x" }, annotations: Transaction.remote.of(true) });
  expect(view.state.doc.toString()).toBe("xnew from disk");
  view.destroy();
});

test("an editable editor takes widget changes as before", () => {
  const view = editor("- [ ] task", false);
  view.dispatch({ changes: { from: 3, to: 4, insert: "x" } });
  expect(view.state.doc.toString()).toBe("- [x] task");
  view.destroy();
});
