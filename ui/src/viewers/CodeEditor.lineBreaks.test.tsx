// @vitest-environment jsdom
import { act, cleanup, render } from "@testing-library/react";
import { EditorView } from "@codemirror/view";
import { afterEach, beforeAll, beforeEach, expect, test, vi } from "vitest";
import { useWorkspace } from "../state/workspace";
import { AUTOSAVE_MS } from "../state/buffers";
import { api } from "../ipc/api";
import { resetMock } from "../ipc/mock";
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
const disk = async (path: string) => (await api.read(path)).content;
/** Lets the editor report and the autosave run. */
const settle = () => act(() => new Promise((done) => setTimeout(done, AUTOSAVE_MS + 100)));

function Editor({ path }: { path: string }) {
  const buffer = useWorkspace((s) => s.buffers[path]);
  return buffer ? <CodeEditor buffer={buffer} wrap /> : null;
}

async function show(path: string) {
  await ws().open(path);
  const { container } = render(<Editor path={path} />);
  await vi.waitFor(() => expect(container.querySelector(".cm-editor")).not.toBeNull());
  return EditorView.findFromDOM(container.querySelector(".cm-editor") as HTMLElement)!;
}

const CRLF = "# Title\r\n\r\nFirst line\r\nSecond line\r\n";

test("a CRLF file opened and left alone stays byte-identical on disk", async () => {
  await api.write("Notes/crlf.txt", CRLF);
  const view = await show("Notes/crlf.txt");
  await settle();
  expect(view.state.doc.toString()).toBe("# Title\n\nFirst line\nSecond line\n");
  expect(ws().buffers["Notes/crlf.txt"].dirty).toBe(false);
  expect(await disk("Notes/crlf.txt")).toBe(CRLF);
});

test("an edit to a CRLF file keeps its CRLF line breaks", async () => {
  await api.write("Notes/crlf.txt", CRLF);
  const view = await show("Notes/crlf.txt");
  act(() => view.dispatch({ changes: { from: view.state.doc.length, insert: "Third line\n" }, userEvent: "input" }));
  await settle();
  expect(await disk("Notes/crlf.txt")).toBe(`${CRLF}Third line\r\n`);
  expect(ws().buffers["Notes/crlf.txt"].dirty).toBe(false);
});

test("a CRLF file changed on disk while open is shown, not rewritten", async () => {
  await api.write("Notes/crlf.txt", CRLF);
  const view = await show("Notes/crlf.txt");
  const restored = "# Title\r\n\r\nRestored line\r\n";
  await api.write("Notes/crlf.txt", restored);
  await act(() => ws().externalChange("Notes/crlf.txt"));
  await settle();
  expect(view.state.doc.toString()).toBe("# Title\n\nRestored line\n");
  expect(await disk("Notes/crlf.txt")).toBe(restored);
});

test("an LF file is left untouched and stays LF after an edit", async () => {
  await api.write("Notes/lf.txt", "one\ntwo\n");
  const view = await show("Notes/lf.txt");
  await settle();
  expect(ws().buffers["Notes/lf.txt"].dirty).toBe(false);
  act(() => view.dispatch({ changes: { from: 0, insert: "zero\n" }, userEvent: "input" }));
  await settle();
  expect(await disk("Notes/lf.txt")).toBe("zero\none\ntwo\n");
});

test("a CSV table edit keeps a bare line break inside a quoted cell of a CRLF file", async () => {
  const csv = 'name,note\r\na,"two\nlines"\r\nb,c\r\n';
  await api.write("Data/table.csv", csv);
  await ws().open("Data/table.csv");
  expect(ws().buffers["Data/table.csv"].eol).toBe("\r\n");
  // What the table editor writes: untouched rows as they were, the changed row with the file's CRLF.
  const edited = 'name,note\r\na,"two\nlines"\r\nB,c\r\n';
  ws().edit("Data/table.csv", edited);
  await ws().save("Data/table.csv");
  expect(await disk("Data/table.csv")).toBe(edited);
  // Edited as text, the editor's "\n" line breaks still become the file's CRLF.
  ws().edit("Data/table.csv", "name,note\nz,y\n", {});
  await ws().save("Data/table.csv");
  expect(await disk("Data/table.csv")).toBe("name,note\r\nz,y\r\n");
});
