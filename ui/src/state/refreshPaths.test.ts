// @vitest-environment jsdom
// A change on disk lists the folders it touched, not the vault (see treePatch.ts), against the mock
// backend: what the store holds afterwards is what a whole listing gives.
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { api } from "../ipc/api";
import type { Entry } from "../ipc/types";
import { mockInvoke, resetMock } from "../ipc/mock";
import { M } from "../ipc/mock/state";
import { startVaultSync } from "../sync";
import { resetBuffersForTests } from "./buffers";
import { resetVaultForTests, useVault } from "./vault";
import { DEFAULT_VAULT_PREFS, useVaultPreferences } from "./vaultPreferences";
import { useWorkspace } from "./workspace";

const vault = () => useVault.getState();
const paths = (entries: Entry[]) => entries.map((e) => e.path);
const create = (path: string) => mockInvoke("create_file", { path, content: "x", root: null });
function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((ok) => {
    resolve = ok;
  });
  return { promise, resolve };
}

async function showHidden(on: boolean) {
  await api.setVaultPreferences({ show_hidden_files: on });
  useVaultPreferences.setState({
    root: "/mock/vault",
    value: { ...DEFAULT_VAULT_PREFS, show_hidden_files: on },
    error: null,
  });
}

/** What a whole listing gives now, asked of the backend directly: the store and the spies aren't touched. */
const whole = async () =>
  paths((await mockInvoke("list_dir", { dir: "", recursive: true, includeHidden: false, asTree: false })) as Entry[]);
/** The real listing of one folder, for tests that hold a listing back. */
const realInTree = api.listInTree;

beforeEach(async () => {
  resetMock();
  resetVaultForTests();
  resetBuffersForTests();
  await showHidden(false);
  useVault.setState({ entries: [], hiddenEntries: [], expanded: new Set(), selected: new Set() });
  useWorkspace.setState({ panes: [{ id: "p", tabs: [], active: null }], focused: "p", buffers: {} });
  await create("Area/a.md");
  await create("Area/Sub/b.md");
  await vault().refresh();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

test("one changed note lists its folder, not the vault", async () => {
  const list = vi.spyOn(api, "list");
  const inTree = vi.spyOn(api, "listInTree");
  const before = vault().revision;
  const untouched = vault().entries.find((e) => e.path === "Area/Sub/b.md");
  await create("Area/New.md");
  await vault().refreshPaths(["Area/New.md"]);
  expect(list).not.toHaveBeenCalled();
  expect(inTree.mock.calls).toEqual([["Area", false, false]]);
  expect(paths(vault().entries)).toEqual(await whole());
  expect(paths(vault().entries)).toContain("Area/New.md");
  // Derived views refetch, and rows that didn't change keep their entry.
  expect(vault().revision).toBe(before + 1);
  expect(vault().entries.find((e) => e.path === "Area/Sub/b.md")).toBe(untouched);
});

test("a folder that appears, moves or goes is followed with everything inside it", async () => {
  const list = vi.spyOn(api, "list");
  await create("Clone/src/deep/c.md");
  await create("Clone/README.md");
  await vault().refreshPaths(["Clone"]);
  expect(paths(vault().entries)).toContain("Clone/src/deep/c.md");
  expect(list).not.toHaveBeenCalled();
  expect(paths(vault().entries)).toEqual(await whole());

  useVault.setState({ selected: new Set(["Clone/README.md", "Area/a.md"]) });
  await mockInvoke("rename_path", { from: "Clone", to: "Area/Sub/Clone" });
  await vault().refreshPaths(["Clone", "Area/Sub/Clone"]);
  expect(paths(vault().entries)).toContain("Area/Sub/Clone/src/deep/c.md");
  expect(paths(vault().entries)).toEqual(await whole());
  // The selection drops what is gone, as after a whole listing.
  expect([...vault().selected]).toEqual(["Area/a.md"]);

  await mockInvoke("delete_path", { path: "Area/Sub" });
  await vault().refreshPaths(["Area/Sub", "Area/Sub/Clone", "Area/Sub/b.md"]);
  expect(paths(vault().entries).some((p) => p.startsWith("Area/Sub"))).toBe(false);
  expect(paths(vault().entries)).toEqual(await whole());
  expect(list).not.toHaveBeenCalled();
});

test("paths that change while a patch is listing are patched right after it, none lost", async () => {
  const list = vi.spyOn(api, "list");
  const held = deferred<void>();
  const inTree = vi.spyOn(api, "listInTree").mockImplementationOnce(async (...args) => {
    const listed = await realInTree(...args);
    await held.promise;
    return listed;
  });
  await create("Area/First.md");
  const first = vault().refreshPaths(["Area/First.md"]);
  await vi.waitFor(() => expect(inTree).toHaveBeenCalledTimes(1));
  // These land after the first patch read its folder.
  await create("Area/Sub/Second.md");
  await create("Third.md");
  const second = vault().refreshPaths(["Area/Sub/Second.md"]);
  const third = vault().refreshPaths(["Third.md"]);
  expect(inTree).toHaveBeenCalledTimes(1);
  held.resolve();
  await Promise.all([first, second, third]);
  expect(paths(vault().entries)).toEqual(await whole());
  expect(paths(vault().entries)).toEqual(expect.arrayContaining(["Area/First.md", "Area/Sub/Second.md", "Third.md"]));
  // One patch for the first path, one for the two that waited.
  expect(inTree.mock.calls.map(([dir]) => dir)).toEqual(["Area", "Area/Sub", ""]);
  expect(list).not.toHaveBeenCalled();
});

test("the vault is listed in full when a patch can't be trusted", async () => {
  const list = vi.spyOn(api, "list");
  const inTree = vi.spyOn(api, "listInTree");

  // A folder vanished while it was being listed.
  await create("Area/Lost.md");
  inTree.mockRejectedValueOnce({ code: "not_found", message: "not found: Area" });
  await vault().refreshPaths(["Area/Lost.md"]);
  expect(list).toHaveBeenCalledTimes(1);
  expect(paths(vault().entries)).toEqual(await whole());
  list.mockClear();
  inTree.mockClear();

  // More folders than a patch lists.
  const many = Array.from({ length: 12 }, (_, i) => `Many${i}/n.md`);
  for (const path of many) await create(path);
  await vault().refresh();
  list.mockClear();
  for (const path of many) await mockInvoke("write_file", { path, content: "more", expectedHash: null });
  await vault().refreshPaths(many);
  expect(inTree).not.toHaveBeenCalled();
  expect(list).toHaveBeenCalledTimes(1);
  list.mockClear();

  // A whole listing starts while the patch is listing: what the patch read may be older.
  const held = deferred<void>();
  inTree.mockImplementationOnce(async (...args) => {
    const listed = await realInTree(...args);
    await held.promise;
    return listed;
  });
  await create("Area/Raced.md");
  const patch = vault().refreshPaths(["Area/Raced.md"]);
  await vi.waitFor(() => expect(inTree).toHaveBeenCalledTimes(1));
  await mockInvoke("delete_path", { path: "Area/Raced.md" });
  await vault().refresh();
  held.resolve();
  await patch;
  expect(paths(vault().entries)).not.toContain("Area/Raced.md");
  expect(paths(vault().entries)).toEqual(await whole());
  inTree.mockClear();
  list.mockClear();

  // A whole listing already running covers the paths: nothing else is listed.
  const listing = vault().refresh();
  await create("Area/During.md");
  await vault().refreshPaths(["Area/During.md"]);
  await listing;
  expect(inTree).not.toHaveBeenCalled();
  expect(paths(vault().entries)).toContain("Area/During.md");
  list.mockClear();

  // During a batch of moves, the one listing at its end covers them.
  await vault().batch(async () => {
    await create("Area/Batched.md");
    await vault().refreshPaths(["Area/Batched.md"]);
    expect(inTree).not.toHaveBeenCalled();
    expect(list).not.toHaveBeenCalled();
  });
  expect(list).toHaveBeenCalledTimes(1);
  expect(paths(vault().entries)).toContain("Area/Batched.md");
});

test("hidden entries follow the folders a patch lists", async () => {
  await showHidden(true);
  await vault().refresh();
  const list = vi.spyOn(api, "list");
  const shown = () => paths(vault().hiddenEntries).sort();
  const afterWholeListing = async () => {
    await vault().refresh();
    return [paths(vault().entries), shown()];
  };

  // A folder that appears brings its hidden entries; the hidden folder itself isn't walked into.
  await create("Repo/README.md");
  M.hiddenFiles.set("Repo/.github/ci.yml", "on: push");
  M.hiddenFiles.set("Repo/.env", "A=1");
  await vault().refreshPaths(["Repo"]);
  expect(shown()).toEqual(expect.arrayContaining(["Repo/.env", "Repo/.github"]));
  expect(shown()).not.toContain("Repo/.github/ci.yml");
  expect(paths(vault().entries).some((p) => p.includes("/."))).toBe(false);
  expect(list).not.toHaveBeenCalled();
  const patched = [paths(vault().entries), shown()];
  expect(patched).toEqual(await afterWholeListing());

  // A hidden folder that is open in the tree keeps its children through a patch of its parent.
  vault().toggle("Repo/.github", true);
  await vi.waitFor(() => expect(shown()).toContain("Repo/.github/ci.yml"));
  await create("Repo/Other.md");
  await vault().refreshPaths(["Repo/Other.md"]);
  expect(shown()).toContain("Repo/.github/ci.yml");

  // The folder goes: its hidden entries go with it.
  await mockInvoke("delete_path", { path: "Repo" });
  M.hiddenFiles.delete("Repo/.github/ci.yml");
  M.hiddenFiles.delete("Repo/.env");
  await vault().refreshPaths(["Repo"]);
  expect(shown().some((p) => p.startsWith("Repo"))).toBe(false);
  expect([paths(vault().entries), shown()]).toEqual(await afterWholeListing());
});

test("changes from outside patch the tree together; lost events list the vault again", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const refresh = vi.spyOn(vault(), "refresh").mockResolvedValue();
  const refreshPaths = vi.spyOn(vault(), "refreshPaths").mockResolvedValue();
  const stop = await startVaultSync();
  const emit = (detail: object) =>
    window.dispatchEvent(new CustomEvent("mock-vault-changed", { detail: { root_missing: false, ...detail } }));
  try {
    // Two reports inside the same moment: one patch names both.
    emit({ paths: ["Area/a.md"] });
    vi.advanceTimersByTime(20);
    emit({ paths: ["Area/Sub/b.md", "Area/a.md"] });
    vi.advanceTimersByTime(60);
    expect(refreshPaths.mock.calls).toEqual([[["Area/a.md", "Area/Sub/b.md"]]]);
    expect(refresh).not.toHaveBeenCalled();
    refreshPaths.mockClear();

    // The watcher lost events: no path can be trusted, and none may have come.
    const externalChange = vi.spyOn(useWorkspace.getState(), "externalChange").mockResolvedValue();
    useWorkspace.setState({ buffers: { "Area/a.md": {} as never, "mosaic:graph": {} as never } });
    emit({ paths: [], rescan: true });
    vi.advanceTimersByTime(60);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(refreshPaths).not.toHaveBeenCalled();
    // Any open note may have changed.
    expect(externalChange.mock.calls).toEqual([["Area/a.md"]]);

    // Paths that come with lost events don't turn the whole listing into a patch.
    emit({ paths: ["Area/a.md"] });
    emit({ paths: ["Area/Sub/b.md"], rescan: true });
    vi.advanceTimersByTime(60);
    expect(refresh).toHaveBeenCalledTimes(2);
    expect(refreshPaths).not.toHaveBeenCalled();
  } finally {
    stop();
  }
});
