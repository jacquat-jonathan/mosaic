// @vitest-environment jsdom
// Unreported typing on a disk change, and one listing of the tree at a time.
import { EditorView } from "@codemirror/view";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { codeExtensions } from "../editor/setup";
import { api } from "../ipc/api";
import type { Entry } from "../ipc/types";
import { flushPendingEdits, pendingEditorReports } from "./pendingEdits";
import { useVault } from "./vault";
import { useWorkspace } from "./workspace";

const ws = () => useWorkspace.getState();
type Read = Awaited<ReturnType<typeof api.read>>;
type Listed = Awaited<ReturnType<typeof api.list>>;
const file = (path: string, content: string, hash: string) =>
  ({ path, kind: "markdown", content, hash, size: content.length, mtime: 1 }) as unknown as Read;
const entry = (path: string): Entry => ({ path, name: path, is_dir: false }) as Entry;
function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((ok) => {
    resolve = ok;
  });
  return { promise, resolve };
}

beforeEach(async () => {
  useVault.setState({ vault: { root: "/v", name: "v" } as never, entries: [] });
  await ws().restoreLayout("/v");
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  pendingEditorReports.clear();
});

test("a large note's editor reports pending typing when asked, before its pause ends", () => {
  vi.useFakeTimers();
  const onChange = vi.fn();
  const view = new EditorView({ doc: "x".repeat(60_000), extensions: codeExtensions(null, onChange, false) });
  view.dispatch({ changes: { from: 0, insert: "typed " } });
  expect(onChange).not.toHaveBeenCalled();
  expect(pendingEditorReports.size).toBe(1);
  flushPendingEdits();
  expect(onChange).toHaveBeenCalledTimes(1);
  expect(onChange.mock.calls[0][0].startsWith("typed ")).toBe(true);
  expect(pendingEditorReports.size).toBe(0);
  vi.advanceTimersByTime(200);
  expect(onChange).toHaveBeenCalledTimes(1);
  view.destroy();
});

test("a disk change during unreported typing raises a conflict instead of erasing the typing", async () => {
  vi.spyOn(api, "read").mockResolvedValueOnce(file("Big.md", "base", "h0"));
  await ws().open("Big.md");
  // The editor holds typing it hasn't reported yet; the store still thinks the buffer is clean.
  const report = () => {
    pendingEditorReports.delete(report);
    ws().edit("Big.md", "base + typing");
  };
  pendingEditorReports.add(report);
  vi.spyOn(api, "read").mockResolvedValue(file("Big.md", "agent's version", "agent"));
  await ws().externalChange("Big.md");
  expect(ws().buffers["Big.md"]).toMatchObject({
    content: "base + typing",
    dirty: true,
    conflict: { diskHash: "agent" },
  });
});

test("refreshes asked for while the tree is listed join it and list once more after it", async () => {
  const first = deferred<Listed>();
  const list = vi
    .spyOn(api, "list")
    .mockReturnValueOnce(first.promise)
    .mockResolvedValueOnce([entry("A.md"), entry("B.md")]);
  const a = useVault.getState().refresh();
  const b = useVault.getState().refresh();
  const c = useVault.getState().refresh();
  expect(list).toHaveBeenCalledTimes(1);
  let joinedDone = false;
  void b.then(() => {
    joinedDone = true;
  });
  first.resolve([entry("A.md")]);
  await a;
  await Promise.all([b, c]);
  expect(joinedDone).toBe(true);
  // Two listings for three calls: the joined ones see what changed after the first started.
  expect(list).toHaveBeenCalledTimes(2);
  expect(useVault.getState().entries.map((e) => e.path)).toEqual(["A.md", "B.md"]);
});

test("an older listing that returns last never replaces a newer one", async () => {
  const old = deferred<Listed>();
  const fresh = deferred<Listed>();
  vi.spyOn(api, "list").mockReturnValueOnce(old.promise).mockReturnValueOnce(fresh.promise);
  const before = useVault.getState().refresh();
  // Reconnected: the same vault comes back as a new object, and its refresh doesn't wait for the old one.
  useVault.setState({ vault: { root: "/v", name: "v" } as never });
  const after = useVault.getState().refresh();
  fresh.resolve([entry("New.md")]);
  await after;
  old.resolve([entry("Stale.md")]);
  await before;
  expect(useVault.getState().entries.map((e) => e.path)).toEqual(["New.md"]);
});

test("a batch of moves or deletions lists the tree once, at the end", async () => {
  const list = vi.spyOn(api, "list").mockResolvedValue([entry("Done.md")]);
  const result = await useVault.getState().batch(async () => {
    await useVault.getState().refresh();
    await useVault.getState().batch(async () => useVault.getState().refresh());
    await useVault.getState().refresh();
    expect(list).not.toHaveBeenCalled();
    return 7;
  });
  expect(result).toBe(7);
  expect(list).toHaveBeenCalledTimes(1);
  expect(useVault.getState().entries.map((e) => e.path)).toEqual(["Done.md"]);
  // Nothing refreshed inside: nothing listed after.
  list.mockClear();
  await useVault.getState().batch(async () => {});
  expect(list).not.toHaveBeenCalled();
});
