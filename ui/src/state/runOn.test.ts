// @vitest-environment jsdom
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { api } from "../ipc/api";
import type { Agent, AgentRule, RunSubject } from "../ipc/types";
import { useAttention } from "./attention";
import { askQuestion, hiddenFromAi, pickWorkflow, runWorkflowItem, startRunOn, workflowsFor } from "./runOn";
import * as watch from "./runOnWatch";
import { useUi } from "./ui";
import { useVault } from "./vault";
import { useWorkspace } from "./workspace";
import type { Buffer } from "./buffers";

const agent = (title: string, run_on: Agent["run_on"], ask: string | null = null): Agent => ({
  name: title.toLowerCase().replaceAll(" ", "-"),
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
const extract = agent("Extract tasks", ["note", "task"]);
const translate = agent("translate", ["note", "selection"], "Which language?");
const path = "Work/Meeting 12 Dec.md";
const note: RunSubject = { kind: "note", path };
const unsaved = 'Save "Meeting 12 Dec" first: it has changes Mosaic couldn\'t save.';

// Each vault an activation of its own, named like the vault so calls show which one they were for.
const activate = (root: string) =>
  useVault.setState({ vault: { root, name: root, session: { root, generation: root, vault_id: root } } });
const open = (patch: Partial<Buffer> = {}) =>
  useWorkspace.setState({
    buffers: {
      [path]: {
        path,
        kind: "markdown",
        content: "new",
        baseHash: "h1",
        dirty: true,
        conflict: null,
        deleted: false,
        error: null,
        version: 1,
        ...patch,
      },
    },
  });
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

beforeEach(() => {
  activate("/a");
  useWorkspace.setState({ buffers: {} });
  useAttention.setState({ agents: [translate, agent("Plan", ["task"]), agent("Old", []), extract] });
  useUi.setState({ message: null, picker: null, prompt: null });
  vi.spyOn(api, "agentRules").mockResolvedValue([]);
  vi.spyOn(api, "tesseraRunOn").mockResolvedValue({ id: 7, waiting: false });
  vi.spyOn(api, "write").mockResolvedValue({ path, hash: "h2" });
  vi.spyOn(watch, "watchRunOn").mockImplementation(() => {});
  vi.spyOn(useVault.getState(), "touched").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

test("lists only the workflows for that kind of item, by title", () => {
  expect(workflowsFor("note").map((a) => a.title)).toEqual(["Extract tasks", "translate"]);
  expect(workflowsFor("selection")).toEqual([translate]);
  expect(workflowsFor("task").map((a) => a.title)).toEqual(["Extract tasks", "Plan"]);
});

test("the menu item lists workflows, marks questions and always offers the setup", async () => {
  const openView = vi.spyOn(useUi.getState(), "openView").mockImplementation(() => {});
  const item = await runWorkflowItem(note);
  expect(item).toMatchObject({ label: "Run workflow" });
  expect(item.disabled).toBeFalsy();
  expect(item.children!.map((c) => (c.separator ? "---" : c.label))).toEqual([
    "Extract tasks",
    "translate…",
    "---",
    "Set up workflows…",
  ]);
  item.children![0].action!();
  await vi.waitFor(() => expect(api.tesseraRunOn).toHaveBeenCalledWith("extract-tasks", note, null, "/a"));
  item.children!.at(-1)!.action!();
  expect(openView).toHaveBeenCalledExactlyOnceWith("workflows");

  useAttention.setState({ agents: [] });
  expect((await runWorkflowItem(note)).children!.map((c) => c.label)).toEqual(["Set up workflows…"]);
});

test("a menu can get its item ready before the question, or stop the start", async () => {
  const ask = vi.spyOn(useUi.getState(), "askText").mockResolvedValue("French");
  const ready = deferred<RunSubject | null>();
  const prepare = vi.fn(() => ready.promise);
  const item = await runWorkflowItem(note, prepare);
  expect(prepare).not.toHaveBeenCalled();
  item.children![1].action!();
  expect(prepare).toHaveBeenCalledOnce();
  expect(ask).not.toHaveBeenCalled();
  const renamed: RunSubject = { kind: "note", path: "Work/Renamed.md" };
  ready.resolve(renamed);
  await vi.waitFor(() => expect(api.tesseraRunOn).toHaveBeenCalledWith("translate", renamed, "French", "/a"));

  ask.mockClear();
  vi.mocked(api.tesseraRunOn).mockClear();
  const stopped = await runWorkflowItem(note, async () => null);
  stopped.children![1].action!();
  const switched = deferred<RunSubject | null>();
  (await runWorkflowItem(note, () => switched.promise)).children![1].action!();
  activate("/b");
  switched.resolve(note);
  await new Promise((done) => setTimeout(done));
  expect(ask).not.toHaveBeenCalled();
  expect(api.tesseraRunOn).not.toHaveBeenCalled();
});

test.each<[string, AgentRule[], boolean]>([
  ["Private/Plan.md", [{ path: "private", access: "hidden" }], true],
  ["Private/Deep/Plan.md", [{ path: "Private", access: "hidden" }], true],
  ["Private.md", [{ path: "Private", access: "hidden" }], false],
  ["Privately/Plan.md", [{ path: "Private", access: "hidden" }], false],
  ["Café/Plan.md", [{ path: "CAFÉ", access: "hidden" }], true],
  ["Private/Plan.md", [{ path: "Private", access: "read-only" }], false],
  // As in the backend, the strictest rule wins, not the closest one.
  [
    "Private/Open/Plan.md",
    [
      { path: "Private/Open", access: "review" },
      { path: "Private", access: "hidden" },
    ],
    true,
  ],
  ["Plan.md", [{ path: "", access: "hidden" }], true],
  [".claude/Plan.md", [], true],
])("hidden from AI: %s with %j is %s", (file, rules, hidden) => {
  expect(hiddenFromAi(rules, file)).toBe(hidden);
});

test("a hidden note disables the item and never opens the picker", async () => {
  vi.mocked(api.agentRules).mockResolvedValue([{ path: "work", access: "hidden" }]);
  expect(await runWorkflowItem(note)).toEqual({ label: "Run workflow", disabled: true, detail: "Hidden from AI" });
  expect((await runWorkflowItem({ kind: "selection", path, text: "x" })).disabled).toBe(true);
  expect((await runWorkflowItem({ kind: "task", id: "t1", title: "Fix login" })).disabled).toBeFalsy();
  await pickWorkflow(note);
  expect(useUi.getState().picker).toBeNull();
  expect(useUi.getState().message).toMatchObject({
    text: "This is hidden from AI, so workflows can't use it.",
    tone: "error",
  });
});

test("rules that can't be loaded don't block the menu", async () => {
  vi.mocked(api.agentRules).mockRejectedValue(new Error("Unreadable"));
  expect((await runWorkflowItem(note)).children).toHaveLength(4);
});

test("the picker offers the same list", async () => {
  await pickWorkflow(note);
  const picker = useUi.getState().picker!;
  expect(picker.items.map((i) => i.label)).toEqual(["Extract tasks", "translate…", "Set up workflows…"]);
  picker.onPick(picker.items[0]);
  await vi.waitFor(() => expect(api.tesseraRunOn).toHaveBeenCalledWith("extract-tasks", note, null, "/a"));
});

test("a list made in another vault neither opens nor starts anything", async () => {
  const item = await runWorkflowItem(note);
  const rules = deferred<AgentRule[]>();
  vi.mocked(api.agentRules).mockReturnValueOnce(rules.promise);
  const picking = pickWorkflow(note);
  activate("/b");
  rules.resolve([]);
  await picking;
  expect(useUi.getState().picker).toBeNull();
  const ask = vi.spyOn(useUi.getState(), "askText").mockResolvedValue(null);
  item.children![1].action!();
  expect(ask).not.toHaveBeenCalled();
});

test("the question is the dialog's title; cancelling, a blank answer and no question differ", async () => {
  const ask = vi.spyOn(useUi.getState(), "askText").mockResolvedValueOnce(null).mockResolvedValueOnce("");
  expect(await askQuestion(translate)).toBeNull();
  expect(ask).toHaveBeenCalledWith(expect.objectContaining({ title: "Which language?", value: "" }));
  expect(await askQuestion(translate)).toEqual({ reply: "" });
  expect(await askQuestion(extract)).toEqual({ reply: null });
  expect(ask).toHaveBeenCalledTimes(2);
});

test("cancelling the question does nothing at all", async () => {
  open();
  const save = vi.spyOn(useWorkspace.getState(), "save");
  vi.spyOn(useUi.getState(), "askText").mockResolvedValue(null);
  await startRunOn(translate, note);
  expect(save).not.toHaveBeenCalled();
  expect(api.tesseraRunOn).not.toHaveBeenCalled();
  expect(watch.watchRunOn).not.toHaveBeenCalled();
  expect(useUi.getState().message).toBeNull();
});

test("a blank answer is sent as an empty string", async () => {
  vi.spyOn(useUi.getState(), "askText").mockResolvedValue("");
  await startRunOn(translate, note);
  expect(api.tesseraRunOn).toHaveBeenCalledExactlyOnceWith("translate", note, "", "/a");
});

test.each<[RunSubject, string]>([
  [note, '"Meeting 12 Dec"'],
  [{ kind: "selection", path, text: "Some text" }, 'selected text in "Meeting 12 Dec"'],
  [{ kind: "task", id: "t1", title: "Fix login" }, '"Fix login"'],
])("starts on %j and watches it as %s", async (subject, label) => {
  await startRunOn(extract, subject);
  expect(api.tesseraRunOn).toHaveBeenCalledExactlyOnceWith("extract-tasks", subject, null, "/a");
  expect(watch.watchRunOn).toHaveBeenCalledExactlyOnceWith(7, label, false);
});

test("the watcher is told that a run waits", async () => {
  vi.mocked(api.tesseraRunOn).mockResolvedValue({ id: 8, waiting: true });
  await startRunOn(extract, note);
  expect(watch.watchRunOn).toHaveBeenCalledExactlyOnceWith(8, '"Meeting 12 Dec"', true);
});

test.each<RunSubject>([note, { kind: "selection", path, text: "new" }])(
  "unsaved edits are written before a run on %j starts",
  async (subject) => {
    open();
    await startRunOn(extract, subject);
    expect(api.write).toHaveBeenCalledExactlyOnceWith(path, "new", "h1", "/a");
    expect(vi.mocked(api.write).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(api.tesseraRunOn).mock.invocationCallOrder[0],
    );
    expect(useWorkspace.getState().buffers[path].dirty).toBe(false);
  },
);

test.each<[string, Partial<Buffer>]>([
  ["in conflict", { conflict: { diskHash: "h9" } }],
  ["deleted on disk", { deleted: true }],
  ["with an error", { dirty: false, error: "Couldn't read it" }],
])("a note %s starts nothing", async (_, patch) => {
  open(patch);
  await startRunOn(extract, note);
  expect(api.tesseraRunOn).not.toHaveBeenCalled();
  expect(useUi.getState().message).toEqual({ text: unsaved, tone: "error" });
});

test("a failed save, or typing during the save, starts nothing", async () => {
  open();
  vi.mocked(api.write).mockRejectedValueOnce(new Error("Disk full"));
  await startRunOn(extract, note);
  expect(useUi.getState().message?.text).toBe(unsaved);

  open();
  useUi.setState({ message: null });
  vi.mocked(api.write).mockImplementationOnce(async () => {
    open({ content: "newer" });
    return { path, hash: "h2" };
  });
  await startRunOn(extract, note);
  expect(useUi.getState().message?.text).toBe(unsaved);
  expect(api.tesseraRunOn).not.toHaveBeenCalled();
});

test("changing vault during the question starts nothing", async () => {
  open();
  const answer = deferred<string | null>();
  vi.spyOn(useUi.getState(), "askText").mockReturnValue(answer.promise);
  const starting = startRunOn(translate, note);
  activate("/b");
  answer.resolve("French");
  await starting;
  expect(api.write).not.toHaveBeenCalled();
  expect(api.tesseraRunOn).not.toHaveBeenCalled();
  expect(useUi.getState().message).toBeNull();
});

test("changing vault during the save starts nothing and says nothing in the new vault", async () => {
  open();
  const written = deferred<{ path: string; hash: string }>();
  vi.mocked(api.write).mockReturnValue(written.promise);
  const starting = startRunOn(extract, note);
  await vi.waitFor(() => expect(api.write).toHaveBeenCalled());
  activate("/b");
  written.resolve({ path, hash: "h2" });
  await starting;
  expect(api.tesseraRunOn).not.toHaveBeenCalled();
  expect(useUi.getState().message).toBeNull();
});

test("a refusal is shown as an error, unless the vault changed meanwhile", async () => {
  const refusal = { code: "invalid", message: "This is already waiting.", current_hash: null };
  vi.mocked(api.tesseraRunOn).mockRejectedValueOnce(refusal);
  await startRunOn(extract, note);
  expect(useUi.getState().message).toEqual({ text: "This is already waiting.", tone: "error" });
  expect(watch.watchRunOn).not.toHaveBeenCalled();

  useUi.setState({ message: null });
  vi.mocked(api.tesseraRunOn).mockImplementationOnce(async () => {
    activate("/b");
    throw refusal;
  });
  await startRunOn(extract, note);
  expect(api.tesseraRunOn).toHaveBeenCalledTimes(2);
  expect(useUi.getState().message).toBeNull();
});

test("a run that starts as the vault changes isn't watched in the new vault", async () => {
  vi.mocked(api.tesseraRunOn).mockImplementationOnce(async () => {
    activate("/b");
    return { id: 8, waiting: false };
  });
  await startRunOn(extract, note);
  expect(api.tesseraRunOn).toHaveBeenCalledOnce();
  expect(watch.watchRunOn).not.toHaveBeenCalled();
});

test.each([
  ["too long", "🧩".repeat(20_001), "Select at most 20,000 characters, or run the workflow on the whole note."],
  ["blank", " \n\t", "Select some text first."],
])("a selection that is %s is refused before the question", async (_, text, message) => {
  open();
  const ask = vi.spyOn(useUi.getState(), "askText").mockResolvedValue("French");
  await startRunOn(translate, { kind: "selection", path, text });
  expect(useUi.getState().message).toEqual({ text: message, tone: "error" });
  expect(ask).not.toHaveBeenCalled();
  expect(api.write).not.toHaveBeenCalled();
  expect(api.tesseraRunOn).not.toHaveBeenCalled();
});

test("the limit counts characters as the backend does, not UTF-16 units", async () => {
  const subject: RunSubject = { kind: "selection", path, text: "🧩".repeat(20_000) };
  await startRunOn(extract, subject);
  expect(api.tesseraRunOn).toHaveBeenCalledExactlyOnceWith("extract-tasks", subject, null, "/a");
});
