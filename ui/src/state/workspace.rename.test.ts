// @vitest-environment jsdom
// Renames and moves of open files, and the per-file save pipeline (one write at a time, follows renames).
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { useWorkspace } from "./workspace";
import { AUTOSAVE_MS, resetBuffersForTests } from "./buffers";
import { useVault, resetVaultForTests } from "./vault";
import { api } from "../ipc/api";
import { startVaultSync } from "../sync";
import { resetLayoutForTests } from "./layout";

const ws = () => useWorkspace.getState();
type Read = Awaited<ReturnType<typeof api.read>>;
type Write = Awaited<ReturnType<typeof api.write>>;

function deferred<T>() {
  let resolve!: (v: T) => void, reject!: (e: unknown) => void;
  const promise = new Promise<T>((ok, fail) => {
    resolve = ok;
    reject = fail;
  });
  return { promise, resolve, reject };
}
const notFound = { code: "not_found", message: "not found" };
const file = (path: string, content: string, hash: string) =>
  ({ path, kind: "markdown", content, hash, size: content.length, mtime: 1 }) as unknown as Read;

beforeEach(async () => {
  resetVaultForTests();
  resetLayoutForTests();
  resetBuffersForTests();
  useVault.setState({ vault: { root: "/v", name: "v" } as never });
  await ws().restoreLayout("/v");
  useWorkspace.setState({ panes: [{ id: "p", tabs: [], active: null }], focused: "p", buffers: {}, direction: "row" });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function openWith(path: string, content: string, hash = "h0") {
  vi.spyOn(api, "read").mockResolvedValueOnce(file(path, content, hash));
  await ws().open(path);
}

test("a watcher event during an in-app rename neither closes the tab nor marks it deleted", async () => {
  for (const dirty of [false, true]) {
    useWorkspace.setState({ panes: [{ id: "p", tabs: [], active: null }], buffers: {} });
    await openWith("Old.md", "text");
    if (dirty) ws().edit("Old.md", "unsaved");
    const rename = deferred<Awaited<ReturnType<typeof api.rename>>>();
    vi.spyOn(api, "rename").mockReturnValueOnce(rename.promise);
    const list = deferred<Awaited<ReturnType<typeof api.list>>>();
    vi.spyOn(api, "list").mockReturnValueOnce(list.promise);
    vi.spyOn(api, "read").mockRejectedValue(notFound);
    vi.spyOn(api, "write").mockImplementation(async (path) => ({ path, hash: "h1" }) as Write);
    const pending = useVault.getState().rename("Old.md", "New.md");
    await vi.waitFor(() => expect(api.rename).toHaveBeenCalled());
    // The move happened; the watcher reports the old path before the command returns.
    await ws().externalChange("Old.md");
    expect(ws().panes[0].tabs).toEqual(["Old.md"]);
    expect(ws().buffers["Old.md"].deleted).toBe(false);
    rename.resolve({ path: "New.md", updated_links_in: [] } as never);
    // Remapped as soon as the move returns, before the tree is listed again.
    await vi.waitFor(() => expect(ws().panes[0].tabs).toEqual(["New.md"]));
    expect(api.list).toHaveBeenCalled();
    list.resolve([]);
    expect(await pending).toBe("New.md");
    expect(ws().buffers["New.md"]).toMatchObject({ deleted: false, dirty });
    vi.restoreAllMocks();
  }
});

test("an autosave pending at a rename saves the file at its new path", async () => {
  vi.useFakeTimers();
  await openWith("Old.md", "text");
  const write = vi.spyOn(api, "write").mockImplementation(async (path) => ({ path, hash: "h1" }) as Write);
  ws().edit("Old.md", "typed just before the rename");
  ws().renamed("Old.md", "Moved/Old.md");
  await vi.advanceTimersByTimeAsync(AUTOSAVE_MS + 10);
  expect(write).toHaveBeenCalledTimes(1);
  expect(write.mock.calls[0].slice(0, 3)).toEqual(["Moved/Old.md", "typed just before the rename", "h0"]);
  expect(ws().buffers["Moved/Old.md"]).toMatchObject({ dirty: false, baseHash: "h1" });
});

test("a failed save's retry follows a rename", async () => {
  vi.useFakeTimers();
  await openWith("Old.md", "text");
  const write = vi
    .spyOn(api, "write")
    .mockRejectedValueOnce({ code: "io", message: "disk offline" })
    .mockImplementation(async (path) => ({ path, hash: "h1" }) as Write);
  ws().edit("Old.md", "mine");
  await vi.advanceTimersByTimeAsync(AUTOSAVE_MS + 10);
  expect(ws().buffers["Old.md"].error).toBe("disk offline");
  ws().renamed("Old.md", "New.md");
  await vi.advanceTimersByTimeAsync(5000);
  expect(write.mock.calls.map((c) => c[0])).toEqual(["Old.md", "New.md"]);
  expect(ws().buffers["New.md"]).toMatchObject({ dirty: false, error: null });
});

test("overlapping saves of one file write one after the other, without a conflict", async () => {
  await openWith("Note.md", "base");
  const first = deferred<Write>();
  const write = vi
    .spyOn(api, "write")
    .mockReturnValueOnce(first.promise)
    .mockImplementation(async (path) => ({ path, hash: "h2" }) as Write);
  ws().edit("Note.md", "base + typing");
  const autosave = ws().save("Note.md");
  const manual = ws().save("Note.md"); // ⌘S while the autosave is in flight
  expect(write).toHaveBeenCalledTimes(1);
  first.resolve({ path: "Note.md", hash: "h1" } as Write);
  await Promise.all([autosave, manual]);
  // The buffer equals what was written: no second write, no conflict.
  expect(write).toHaveBeenCalledTimes(1);
  expect(ws().buffers["Note.md"]).toMatchObject({ dirty: false, conflict: null, baseHash: "h1" });

  // Typing during the write: written once more, with the new hash.
  const second = deferred<Write>();
  write
    .mockReset()
    .mockReturnValueOnce(second.promise)
    .mockImplementation(async (path) => ({ path, hash: "h3" }) as Write);
  ws().edit("Note.md", "v2");
  const a = ws().save("Note.md");
  ws().edit("Note.md", "v3");
  const b = ws().save("Note.md");
  second.resolve({ path: "Note.md", hash: "h2" } as Write);
  await Promise.all([a, b]);
  expect(write.mock.calls.map((c) => [c[1], c[2]])).toEqual([
    ["v2", "h1"],
    ["v3", "h2"],
  ]);
  expect(ws().buffers["Note.md"]).toMatchObject({ dirty: false, conflict: null, baseHash: "h3" });
});

test("a save that finds the file gone marks it deleted; one renamed meanwhile writes at the new path", async () => {
  await openWith("Gone.md", "text");
  vi.spyOn(api, "write").mockRejectedValueOnce(notFound);
  ws().edit("Gone.md", "mine");
  await ws().save("Gone.md");
  expect(ws().buffers["Gone.md"]).toMatchObject({ deleted: true, dirty: true, error: null });
  vi.restoreAllMocks();

  await openWith("Old.md", "text");
  const first = deferred<Write>();
  const write = vi
    .spyOn(api, "write")
    .mockReturnValueOnce(first.promise)
    .mockImplementation(async (path) => ({ path, hash: "h1" }) as Write);
  ws().edit("Old.md", "mine");
  const saving = ws().save("Old.md");
  ws().renamed("Old.md", "New.md");
  first.reject(notFound);
  await saving;
  expect(write.mock.calls.map((c) => c[0])).toEqual(["Old.md", "New.md"]);
  expect(ws().buffers["New.md"]).toMatchObject({ deleted: false, dirty: false });
});

test("a disk change reported while a save is in flight is checked when the save returns", async () => {
  await openWith("Note.md", "base");
  const first = deferred<Write>();
  vi.spyOn(api, "write").mockReturnValueOnce(first.promise);
  ws().edit("Note.md", "mine");
  const saving = ws().save("Note.md");
  const read = vi.spyOn(api, "read").mockResolvedValue(file("Note.md", "agent's version", "agent"));
  read.mockClear();
  await ws().externalChange("Note.md");
  expect(read).not.toHaveBeenCalled();
  first.resolve({ path: "Note.md", hash: "h1" } as Write);
  await saving;
  expect(read).toHaveBeenCalledTimes(1);
  expect(ws().buffers["Note.md"]).toMatchObject({ content: "agent's version", baseHash: "agent", dirty: false });
});

test("a move made by an agent remaps the open tab and keeps its unsaved edit", async () => {
  vi.useFakeTimers();
  await openWith("Draft.md", "text");
  const write = vi.spyOn(api, "write").mockImplementation(async (path) => ({ path, hash: "h1" }) as Write);
  ws().edit("Draft.md", "unsaved");
  const read = vi.spyOn(api, "read").mockImplementation(async (path) => {
    if (path === "Draft.md") throw notFound;
    return file(path, "text", "h0");
  });
  read.mockClear();
  const stop = await startVaultSync();
  try {
    window.dispatchEvent(
      new CustomEvent("mock-vault-changed", {
        detail: {
          paths: ["Draft.md", "Archive/Draft.md"],
          root_missing: false,
          renames: [["Draft.md", "Archive/Draft.md"]],
        },
      }),
    );
    expect(ws().panes[0].tabs).toEqual(["Archive/Draft.md"]);
    await vi.advanceTimersByTimeAsync(AUTOSAVE_MS + 10);
    expect(read).not.toHaveBeenCalledWith("Draft.md");
    expect(write.mock.calls.map((c) => c[0])).toEqual(["Archive/Draft.md"]);
    expect(ws().buffers["Archive/Draft.md"]).toMatchObject({ deleted: false, dirty: false });
  } finally {
    stop();
  }
});

test("a move is never applied onto a file that is open itself", async () => {
  await openWith("Untitled.md", "new note");
  vi.spyOn(api, "read").mockResolvedValueOnce(file("Meeting.md", "renamed earlier", "h0"));
  await ws().open("Meeting.md", { newTab: true });
  ws().edit("Meeting.md", "unsaved typing");
  ws().renamed("Untitled.md", "Meeting.md"); // a stale report of an earlier move
  expect(ws().panes[0].tabs).toEqual(["Untitled.md", "Meeting.md"]);
  expect(ws().buffers["Meeting.md"]).toMatchObject({ content: "unsaved typing", dirty: true });
  expect(ws().buffers["Untitled.md"].content).toBe("new note");
});

test("restoring a vault's tabs drops those whose files are gone, keeping views and listed files", async () => {
  localStorage.setItem(
    "mosaic:layout:/v",
    JSON.stringify({
      version: 2,
      panes: [
        { id: "a", tabs: ["Kept.md", "Gone.md", "mosaic:board"], active: "Gone.md", pinned: ["Gone.md"] },
        { id: "b", tabs: ["AlsoGone.md"], active: "AlsoGone.md" },
      ],
      focused: "b",
      direction: "row",
    }),
  );
  useVault.setState({ entries: [{ path: "Kept.md", name: "Kept.md", is_dir: false } as never] });
  vi.spyOn(api, "read").mockImplementation(async (path) => file(path, "text", "h0"));
  await ws().restoreLayout("/v");
  expect(ws().panes).toHaveLength(1);
  expect(ws().panes[0]).toMatchObject({ tabs: ["Kept.md", "mosaic:board"], active: "Kept.md", size: 1 });
  expect(ws().panes[0].pinned).toBeUndefined();
  useVault.setState({ entries: [] });
});
