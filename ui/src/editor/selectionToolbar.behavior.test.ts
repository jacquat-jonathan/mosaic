// @vitest-environment jsdom
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, beforeAll, expect, test, vi } from "vitest";
import { api } from "../ipc/api";
import type { Agent, AgentRule, SubjectKind } from "../ipc/types";
import { useAttention } from "../state/attention";
import * as watch from "../state/runOnWatch";
import { useUi } from "../state/ui";
import { useVault } from "../state/vault";
import { type EditorContext, editorContext } from "./context";
import { useVaultPreferences } from "../state/vaultPreferences";
import { addNoteLink, addWebLink, moveSelectionToNewNote, selectionFormatting } from "./selectionToolbar";

// jsdom has no layout; CodeMirror measures text ranges after each update.
beforeAll(() => {
  Range.prototype.getClientRects ??= () => [] as unknown as DOMRectList;
  Range.prototype.getBoundingClientRect ??= () => new DOMRect();
});
let mounted: EditorView | null = null;
afterEach(() => {
  // First: changing the store copies its functions, spies included.
  vi.restoreAllMocks();
  mounted?.destroy();
  mounted = null;
  useAttention.setState({ agents: [] });
  useUi.setState({ menu: null, prompt: null, message: null });
  document.body.replaceChildren();
});
function editor() {
  const dom = document.createElement("div");
  document.body.append(dom);
  useVault.setState({ vault: { root: "/first", name: "First" } });
  return {
    dom,
    state: EditorState.create({ doc: "Chosen", selection: { anchor: 0, head: 6 } }),
    dispatch: vi.fn(),
    focus: vi.fn(),
  };
}
test("link prompts restore focus on cancellation and apply to the connected selection", async () => {
  const view = editor();
  vi.spyOn(useUi.getState(), "askText").mockResolvedValueOnce(null).mockResolvedValueOnce("https://example.com");
  expect(addWebLink(view as unknown as EditorView)).toBe(true);
  await Promise.resolve();
  expect(view.focus).toHaveBeenCalledOnce();
  expect(view.dispatch).not.toHaveBeenCalled();
  addWebLink(view as unknown as EditorView);
  await Promise.resolve();
  expect(view.dispatch).toHaveBeenCalledWith(
    expect.objectContaining({ changes: { from: 0, to: 6, insert: "[Chosen](https://example.com)" } }),
  );
});
test.each(["closed editor", "different vault"])("a late link choice cannot edit a %s", async (condition) => {
  let resolve!: (value: string | null) => void;
  const pending = new Promise<string | null>((done) => {
    resolve = done;
  });
  vi.spyOn(useUi.getState(), "askText").mockReturnValue(pending);
  const view = editor();
  addWebLink(view as unknown as EditorView);
  if (condition === "closed editor") view.dom.remove();
  else useVault.setState({ vault: { root: "/second", name: "Second" } });
  resolve("https://example.com");
  await pending;
  expect(view.dispatch).not.toHaveBeenCalled();
  expect(view.focus).not.toHaveBeenCalled();
});

const workflow = (title: string, run_on: SubjectKind[], ask: string | null = null): Agent => ({
  name: title.toLowerCase(),
  title,
  description: "",
  path: `Agents/${title}.md`,
  skill_folder: false,
  schedule: null,
  on: [],
  model: null,
  may_change: [],
  web: false,
  run_on,
  run_on_unknown: [],
  ask,
  instructions: "",
});
const translate = workflow("Translate", ["selection"], "Which language?");
const path = "Work/Plan.md";
const runTitle = "Run workflow on selected text";
const formatting = [
  "Bold (⌘B)",
  "Italic (⌘I)",
  "Add web link (⌘K)",
  "Link to a Mosaic note",
  "Move to new note",
  "Add note for the AI",
];
const titles = () => [...document.querySelectorAll<HTMLElement>(".cm-selection-toolbar button")].map((b) => b.title);
const runButton = () => document.querySelector<HTMLButtonElement>(`.cm-selection-toolbar button[title="${runTitle}"]`)!;
const menuLabels = () => useUi.getState().menu?.items.map((item) => (item.separator ? "---" : item.label));

/** A real editor with "First" selected, so the toolbar is open. */
function openToolbar(agents: Agent[], rules: AgentRule[] = []) {
  useVault.setState({ vault: { root: "/first", name: "First" } });
  useAttention.setState({ agents });
  vi.spyOn(api, "agentRules").mockResolvedValue(rules);
  vi.spyOn(api, "tesseraRunOn").mockResolvedValue({ id: 7, waiting: false });
  vi.spyOn(watch, "watchRunOn").mockImplementation(() => {});
  const parent = document.createElement("div");
  document.body.append(parent);
  mounted = new EditorView({
    parent,
    state: EditorState.create({
      doc: "First second",
      selection: { anchor: 0, head: 5 },
      extensions: [editorContext.of({ path } as EditorContext), selectionFormatting],
    }),
  });
  return mounted;
}

test("the run button follows the workflows while the toolbar is open", () => {
  openToolbar([workflow("Notes only", ["note", "task"])]);
  const toolbar = document.querySelector(".cm-selection-toolbar");
  expect(titles()).toEqual(formatting);
  useAttention.setState({ agents: [translate] });
  expect(titles()).toEqual([...formatting, runTitle]);
  const button = runButton();
  useAttention.setState({ agents: [translate, workflow("Explain", ["selection"])] });
  expect(runButton()).toBe(button);
  useAttention.setState({ agents: [] });
  expect(titles()).toEqual(formatting);
  expect(document.querySelector(".cm-selection-toolbar")).toBe(toolbar);
});

test("a closed toolbar stops following the workflows", () => {
  const view = openToolbar([]);
  const toolbar = document.querySelector(".cm-selection-toolbar")!;
  view.dispatch({ selection: { anchor: 0 } });
  expect(toolbar.isConnected).toBe(false);
  useAttention.setState({ agents: [translate] });
  expect(toolbar.querySelectorAll("button")).toHaveLength(formatting.length);
});

test("arrow keys reach the run button, and focus returns to the note if it goes away", () => {
  const view = openToolbar([translate]);
  const first = document.querySelector<HTMLButtonElement>(".cm-selection-toolbar button")!;
  const press = (key: string) =>
    document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  first.focus();
  press("ArrowLeft");
  expect(document.activeElement).toBe(runButton());
  press("ArrowRight");
  expect(document.activeElement).toBe(first);
  press("End");
  expect(document.activeElement).toBe(runButton());
  useAttention.setState({ agents: [] });
  expect(document.activeElement).toBe(view.contentDOM);
});

test("the run button opens the workflows as a menu under itself and keeps the selection", async () => {
  const view = openToolbar([translate, workflow("Explain", ["selection"]), workflow("Other", ["note"])]);
  vi.spyOn(runButton(), "getBoundingClientRect").mockReturnValue(new DOMRect(40, 60, 30, 28));
  const press = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
  runButton().dispatchEvent(press);
  expect(press.defaultPrevented).toBe(true);
  runButton().click();
  await vi.waitFor(() => expect(menuLabels()).toEqual(["Explain", "Translate…", "---", "Set up workflows…"]));
  expect(useUi.getState().menu).toMatchObject({ x: 40, y: 92 });
  expect(view.state.selection.main).toMatchObject({ from: 0, to: 5 });
  expect(runButton().isConnected).toBe(true);
});

test("for a note hidden from AI the menu holds only the disabled item", async () => {
  openToolbar([translate], [{ path: "Work", access: "hidden" }]);
  runButton().click();
  await vi.waitFor(() =>
    expect(useUi.getState().menu?.items).toEqual([{ label: "Run workflow", disabled: true, detail: "Hidden from AI" }]),
  );
});

test("the text sent is the text at the click, whatever is selected or typed later", async () => {
  const view = openToolbar([translate]);
  let loaded!: (rules: AgentRule[]) => void;
  vi.mocked(api.agentRules).mockReturnValue(
    new Promise((resolve) => {
      loaded = resolve;
    }),
  );
  runButton().click();
  view.dispatch({ selection: { anchor: 6, head: 12 } });
  loaded([]);
  await vi.waitFor(() => expect(menuLabels()?.[0]).toBe("Translate…"));
  useUi.getState().menu!.items[0].action!();
  await vi.waitFor(() => expect(useUi.getState().prompt?.title).toBe("Which language?"));
  view.dispatch({ changes: { from: 0, to: 5, insert: "Changed" }, selection: { anchor: 0, head: 3 } });
  useUi.getState().answerText("French");
  await vi.waitFor(() =>
    expect(api.tesseraRunOn).toHaveBeenCalledExactlyOnceWith(
      "translate",
      { kind: "selection", path, text: "First" },
      "French",
      "",
    ),
  );
});

test("pressing the run button again closes its menu", async () => {
  openToolbar([translate]);
  runButton().click();
  await vi.waitFor(() => expect(menuLabels()?.[0]).toBe("Translate…"));
  expect(useUi.getState().menu?.trigger).toBe(runButton());
  runButton().click();
  expect(useUi.getState().menu).toBeNull();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(useUi.getState().menu).toBeNull();
  expect(api.agentRules).toHaveBeenCalledOnce();
});

test.each([
  ["the toolbar closes", (view: EditorView) => view.dispatch({ selection: { anchor: 0 } })],
  ["its workflow is removed", () => useAttention.setState({ agents: [] })],
])("the menu doesn't open if %s while it loads", async (_, leave) => {
  const view = openToolbar([translate]);
  let loaded!: (rules: AgentRule[]) => void;
  vi.mocked(api.agentRules).mockReturnValue(
    new Promise((resolve) => {
      loaded = resolve;
    }),
  );
  const button = runButton();
  button.click();
  leave(view);
  expect(button.isConnected).toBe(false);
  loaded([]);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(useUi.getState().menu).toBeNull();
});

test("linking text to a note whose name a wikilink can't hold writes a Markdown link", () => {
  const view = editor();
  view.state = EditorState.create({
    doc: "Chosen",
    selection: { anchor: 0, head: 6 },
    extensions: [editorContext.of({ path: "Lessons/Intro.md" } as EditorContext)],
  });
  const entry = (path: string) => ({ path, name: path, is_dir: false, kind: "markdown", size: 0, mtime: 0 }) as const;
  useVault.setState({ entries: [entry("Lessons/Intro.md"), entry("C# Basics.md"), entry("Plain.md")] });
  expect(addNoteLink(view as unknown as EditorView)).toBe(true);
  useUi.getState().picker!.onPick({ id: "C# Basics.md", label: "C# Basics" });
  expect(view.dispatch).toHaveBeenLastCalledWith(
    expect.objectContaining({ changes: { from: 0, to: 6, insert: "[Chosen](../C%23%20Basics.md)" } }),
  );
  addNoteLink(view as unknown as EditorView);
  useUi.getState().picker!.onPick({ id: "Plain.md", label: "Plain" });
  expect(view.dispatch).toHaveBeenLastCalledWith(
    expect.objectContaining({ changes: { from: 0, to: 6, insert: "[[Plain|Chosen]]" } }),
  );
});

const entry = (path: string) =>
  ({ path, name: path.split("/").pop()!, is_dir: false, kind: "markdown", size: 0, mtime: 0 }) as const;

/** An editor of `Work/Plan.md` with `text` selected in "Intro\n<text>\nEnd". */
function moving(text: string) {
  const view = editor();
  const doc = `Intro\n${text}\nEnd`;
  view.state = EditorState.create({
    doc,
    selection: { anchor: 6, head: 6 + text.length },
    extensions: [editorContext.of({ path: "Work/Plan.md" } as EditorContext)],
  });
  useVault.setState({ entries: [entry("Work/Plan.md"), entry("Work/Launch.md")] });
  vi.spyOn(useVault.getState(), "refresh").mockResolvedValue(undefined);
  return view;
}

test("moving a selection to a new note creates it next to this one and links to it in one change", async () => {
  const view = moving("## Launch *day*\nDetails");
  const ask = vi.spyOn(useUi.getState(), "askText").mockResolvedValue("Launch");
  const create = vi.spyOn(api, "create").mockResolvedValue(undefined as never);
  expect(moveSelectionToNewNote(view as unknown as EditorView)).toBe(true);
  expect(ask).toHaveBeenCalledWith(expect.objectContaining({ value: "Launch day" }));
  await vi.waitFor(() => expect(view.dispatch).toHaveBeenCalledOnce());
  // "Launch" is taken: the new note never replaces it.
  expect(create).toHaveBeenCalledWith("Work/Launch 1.md", "## Launch *day*\nDetails\n");
  expect(view.dispatch).toHaveBeenCalledWith(
    expect.objectContaining({ changes: { from: 6, to: 29, insert: "[[Launch 1]]" } }),
  );
  expect(useUi.getState().message).toMatchObject({ text: "Moved to “Launch 1”", tone: "info" });
});

test("moving a selection honours the Markdown link style", async () => {
  const view = moving("Some text");
  useVaultPreferences.setState({ value: { ...useVaultPreferences.getState().value, link_style: "markdown" } });
  try {
    vi.spyOn(useUi.getState(), "askText").mockResolvedValue("C# notes");
    const create = vi.spyOn(api, "create").mockResolvedValue(undefined as never);
    moveSelectionToNewNote(view as unknown as EditorView);
    await vi.waitFor(() => expect(view.dispatch).toHaveBeenCalledOnce());
    // `#` can't be in a note's name or link: it is left out.
    expect(create).toHaveBeenCalledWith("Work/C notes.md", "Some text\n");
    expect(view.dispatch).toHaveBeenCalledWith(
      expect.objectContaining({ changes: { from: 6, to: 15, insert: "[C notes](C%20notes.md)" } }),
    );
  } finally {
    useVaultPreferences.setState({ value: { ...useVaultPreferences.getState().value, link_style: "wiki" } });
  }
});

test("when the note can't be made the editor is left as it was and the error shows", async () => {
  const view = moving("Some text");
  vi.spyOn(useUi.getState(), "askText").mockResolvedValue("New");
  vi.spyOn(api, "create").mockRejectedValue(new Error("disk full"));
  moveSelectionToNewNote(view as unknown as EditorView);
  await vi.waitFor(() => expect(useUi.getState().message?.tone).toBe("error"));
  expect(useUi.getState().message?.text).toBe("Couldn't create “New”: disk full");
  expect(view.dispatch).not.toHaveBeenCalled();
});

test("cancelling the name, or an empty selection, moves nothing", async () => {
  const view = moving("Some text");
  vi.spyOn(useUi.getState(), "askText").mockResolvedValue(null);
  const create = vi.spyOn(api, "create");
  moveSelectionToNewNote(view as unknown as EditorView);
  await vi.waitFor(() => expect(view.focus).toHaveBeenCalled());
  expect(create).not.toHaveBeenCalled();
  view.state = EditorState.create({ doc: "  \n", selection: { anchor: 0, head: 3 } });
  expect(moveSelectionToNewNote(view as unknown as EditorView)).toBe(false);
});
