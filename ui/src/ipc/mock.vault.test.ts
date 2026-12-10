// @vitest-environment jsdom
// The mock behaves like the app where the workspace's races depend on it: the watcher echoes the
// app's own writes, each vault keeps its own state, and paths ignore case like APFS.
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { mockInvoke, mockPropose, resetMock } from "./mock";

const invoke = <T>(cmd: string, args: Record<string, unknown> = {}) => mockInvoke(cmd, args) as Promise<T>;
const rejects = (cmd: string, args: Record<string, unknown>, code: string) =>
  expect(mockInvoke(cmd, args)).rejects.toMatchObject({ code });

let changes: string[][] = [];
const listener = (event: Event) => changes.push((event as CustomEvent<{ paths: string[] }>).detail.paths);
beforeEach(() => {
  resetMock();
  changes = [];
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  window.addEventListener("mock-vault-changed", listener);
});
afterEach(() => {
  window.removeEventListener("mock-vault-changed", listener);
  vi.useRealTimers();
});

test("the app's own changes come back as one vault-changed a moment later", async () => {
  await invoke("create_file", { path: "A.md", content: "- [ ] task", root: null });
  await invoke("write_file", { path: "A.md", content: "- [ ] task\n", expectedHash: null });
  await invoke("append_file", { path: "Inbox.md", content: "x", root: null });
  await invoke("make_dir", { path: "Folder" });
  await invoke("copy_path", { from: "A.md", to: "Folder/B.md" });
  await invoke("rename_path", { from: "Folder/B.md", to: "Folder/C.md" });
  await invoke("delete_path", { path: "Inbox.md" });
  await invoke("import_file", { path: "Pic.png", bytes: [1, 2] });
  await invoke("set_task", { path: "A.md", line: 1, text: "task", done: true });
  expect(changes).toEqual([]);
  vi.advanceTimersByTime(100);
  expect(changes).toHaveLength(1);
  expect(new Set(changes[0])).toEqual(new Set(["A.md", "Inbox.md", "Folder", "Folder/B.md", "Folder/C.md", "Pic.png"]));
  vi.advanceTimersByTime(1000);
  expect(changes).toHaveLength(1);
});

test("a vault switch drops the echo of the vault left behind", async () => {
  await invoke("create_file", { path: "A.md", content: "", root: null });
  await invoke("open_vault", { path: "/mock/other" });
  vi.advanceTimersByTime(100);
  expect(changes).toEqual([]);
});

test("a write based on a hash fails when the file is gone, as in the core", async () => {
  await rejects("write_file", { path: "Gone.md", content: "x", expectedHash: "abc" }, "not_found");
  await rejects("read_file", { path: "Gone.md" }, "not_found");
});

test("each vault keeps its own files, history, bookmarks and planner", async () => {
  await invoke("open_vault", { path: "/mock/vault" });
  await invoke("create_file", { path: "Only A.md", content: "a", root: null });
  await invoke("write_file", { path: "Only A.md", content: "b", expectedHash: null });
  await invoke("set_bookmarks", { paths: ["Only A.md"] });
  await invoke("planner_create_task", {
    input: {
      title: "A task",
      description: "",
      status: "new",
      epic_id: null,
      parent_id: null,
      due_date: null,
      estimate_minutes: null,
    },
  });

  expect(await invoke("open_vault", { path: "/mock/other" })).toMatchObject({ name: "other" });
  await rejects("read_file", { path: "Only A.md" }, "not_found");
  expect(await invoke("list_dir", { dir: "", recursive: true })).toEqual([]);
  expect(await invoke("file_history", { path: "Only A.md" })).toEqual([]);
  expect(await invoke("get_bookmarks")).toEqual([]);
  expect(await invoke("planner_tasks", { includeArchived: true, includeTrashed: true })).toEqual([]);
  await invoke("create_file", { path: "Only B.md", content: "", root: "/mock/other" });

  await invoke("open_vault", { path: "/mock/vault" });
  expect(await invoke("read_file", { path: "Only A.md" })).toMatchObject({ content: "b" });
  expect(await invoke<unknown[]>("file_history", { path: "Only A.md" })).not.toHaveLength(0);
  expect(await invoke("get_bookmarks")).toEqual(["Only A.md"]);
  expect(await invoke("planner_tasks", { includeArchived: false, includeTrashed: false })).toMatchObject([
    { title: "A task" },
  ]);
  await rejects("read_file", { path: "Only B.md" }, "not_found");
});

test("paths ignore case like APFS and keep the case they were made with", async () => {
  await invoke("create_file", { path: "Notes/Plan.md", content: "plan", root: null });
  await invoke("create_file", { path: "Other.md", content: "other", root: null });
  expect(await invoke("read_file", { path: "notes/PLAN.md" })).toMatchObject({ content: "plan" });
  await rejects("create_file", { path: "NOTES/plan.md", content: "", root: null }, "already_exists");
  await rejects("copy_path", { from: "Other.md", to: "notes/plan.MD" }, "already_exists");
  await rejects("rename_path", { from: "Other.md", to: "notes/PLAN.md" }, "already_exists");
  expect(await invoke("import_file", { path: "other.md", bytes: [120] })).toMatchObject({ path: "other 1.md" });
  await invoke("make_dir", { path: "NOTES" });

  // A case-only rename works and stores the new case.
  await invoke("rename_path", { from: "notes/plan.md", to: "Notes/PLAN.md" });
  const paths = (await invoke<{ path: string }[]>("list_dir", { dir: "", recursive: true })).map((e) => e.path);
  expect(paths).toEqual(["Notes", "Notes/PLAN.md", "other 1.md", "Other.md"]);

  // Writing through another case changes the stored file, under its own name.
  await invoke("write_file", { path: "other.MD", content: "changed", expectedHash: null });
  expect(await invoke("read_file", { path: "Other.md" })).toMatchObject({ content: "changed" });
  await invoke("delete_path", { path: "NOTES" });
  expect((await invoke<{ path: string }[]>("list_dir", { dir: "", recursive: true })).map((e) => e.path)).toEqual([
    "other 1.md",
    "Other.md",
  ]);
});

test("history and proposals through a differently cased path stay one file's", async () => {
  await invoke("create_file", { path: "Notes/Plan.md", content: "one", root: null });
  await invoke("write_file", { path: "notes/plan.md", content: "two", expectedHash: null });
  await invoke("write_file", { path: "NOTES/PLAN.md", content: "three", expectedHash: null });
  const history = await invoke<{ id: number; action: string }[]>("file_history", { path: "Notes/Plan.md" });
  expect(history.map((v) => v.action)).toEqual(["edited", "edited", "before"]);
  expect(await invoke("undo_change", { id: history[0].id })).toBe("NOTES/PLAN.md");
  expect(await invoke("read_file", { path: "Notes/Plan.md" })).toMatchObject({ content: "two" });
  const first = mockPropose("Notes/Plan.md", "agent one");
  expect(mockPropose("notes/PLAN.md", "agent two")).toBe(first);
});

test("a linked mention is a wiki link only when the name fits in one", async () => {
  await invoke("create_file", { path: "Notes/Plan.md", content: "", root: null });
  await invoke("create_file", { path: "Notes/C# tips.md", content: "", root: null });
  await invoke("create_file", { path: "Daily/Log.md", content: "Read Plan and C# tips today", root: null });
  await invoke("link_mention", { source: "Daily/Log.md", line: 1, text: "Plan", target: "Notes/Plan.md" });
  await invoke("link_mention", { source: "Daily/Log.md", line: 1, text: "C# tips", target: "Notes/C# tips.md" });
  expect(await invoke("read_file", { path: "Daily/Log.md" })).toMatchObject({
    content: "Read [[Plan]] and [C# tips](../Notes/C%23%20tips.md) today",
  });
});
