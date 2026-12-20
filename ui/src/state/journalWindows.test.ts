// @vitest-environment jsdom
// Every note window is a page of its own over one local storage. Two of them journaling at the same
// moment must never drop each other's entry: a dropped entry is unsaved text lost after a crash.
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { VaultInfo } from "../ipc/types";
import type { Buffer } from "./buffers";

const vault: VaultInfo = { root: "/a", name: "A", session: { root: "/a", generation: "1", vault_id: "a" } };
const unsaved = (path: string, content: string): Buffer => ({
  path,
  kind: "markdown",
  content,
  baseHash: "base",
  dirty: true,
  conflict: null,
  deleted: false,
  error: null,
  version: 1,
});

/** One page: its own copy of every module, as a window has, over the storage all windows share. */
async function noteWindowEditing(path: string, content: string) {
  vi.resetModules();
  const { setWindowKindForTests } = await import("../noteWindow");
  const { useVault } = await import("./vault");
  const { useWorkspace } = await import("./workspace");
  const journal = await import("./journal");
  setWindowKindForTests("note");
  useVault.setState({ vault, offline: false });
  useWorkspace.setState({
    panes: [{ id: "p", tabs: [path], active: path }],
    focused: "p",
    buffers: { [path]: unsaved(path, content) },
  });
  return journal;
}

/** Every note journaled by any note window. */
const journaled = () =>
  Object.keys(localStorage)
    .filter((key) => key !== "mosaic:unsaved-journal")
    .flatMap((key) => Object.values(JSON.parse(localStorage.getItem(key) ?? "{}") as Record<string, { path: string }>))
    .map((e) => e.path)
    .sort();

beforeEach(() => localStorage.clear());
afterEach(() => {
  vi.restoreAllMocks();
  vi.resetModules();
});

test("a window writing between another window's read and write loses nothing", async () => {
  const a = await noteWindowEditing("A.md", "typed in window A");
  const b = await noteWindowEditing("B.md", "typed in window B");
  // Window B journals right after window A has read the journal and before A writes it back.
  const read = Storage.prototype.getItem;
  let between = false;
  vi.spyOn(Storage.prototype, "getItem").mockImplementation(function (this: Storage, key: string) {
    const value = read.call(this, key);
    if (!between) {
      between = true;
      b.journalNow();
    }
    return value;
  });
  a.journalNow();
  expect(between).toBe(true);
  expect(journaled()).toEqual(["A.md", "B.md"]);
});

test("a window saving its note leaves the other windows' entries", async () => {
  const a = await noteWindowEditing("A.md", "typed in window A");
  a.journalNow();
  const b = await noteWindowEditing("B.md", "typed in window B");
  b.journalNow();
  expect(journaled()).toEqual(["A.md", "B.md"]);
  const { useWorkspace } = await import("./workspace");
  useWorkspace.setState((s) => ({ buffers: { "B.md": { ...s.buffers["B.md"], dirty: false } } }));
  b.journalNow();
  expect(journaled()).toEqual(["A.md"]);
});
