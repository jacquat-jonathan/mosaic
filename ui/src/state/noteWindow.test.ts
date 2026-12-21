// @vitest-environment jsdom
// The stores in a note's own window (one file, its own buffer), and what the main window does for
// the notes that have one.
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api } from "../ipc/api";
import type { VaultInfo } from "../ipc/types";
import { setWindowCloser, setWindowKindForTests, useNoteWindows } from "../noteWindow";
import { type Buffer, RETRY_MS, resetBuffersForTests } from "./buffers";
import {
  JOURNAL_DELAY_MS,
  journalNow,
  NOTE_WINDOW_KEY_PREFIX,
  readJournal,
  recoverUnsavedEdits,
  resetJournalWindowForTests,
} from "./journal";
import { resetLayoutForTests } from "./layout";
import { resetUiForTests, useUi } from "./ui";
import { closeNoteWindows, leaveWorkspace, NOTE_WINDOWS_POLL_MS, startQuitGuard } from "./unsaved";
import { resetVaultForTests, useVault } from "./vault";
import { useWorkspace } from "./workspace";

type Read = Awaited<ReturnType<typeof api.read>>;
type Written = Awaited<ReturnType<typeof api.write>>;
const ws = () => useWorkspace.getState();
const vault: VaultInfo = { root: "/a", name: "A", session: { root: "/a", generation: "1", vault_id: "a" } };
const note = (path: string, patch: Partial<Buffer> = {}): Buffer => ({
  path,
  kind: "markdown",
  content: "saved",
  baseHash: "base",
  dirty: false,
  conflict: null,
  deleted: false,
  error: null,
  version: 1,
  ...patch,
});
function show(...buffers: Buffer[]) {
  useWorkspace.setState({
    panes: [{ id: "p", tabs: buffers.map((b) => b.path), active: buffers[0]?.path ?? null }],
    focused: "p",
    buffers: Object.fromEntries(buffers.map((b) => [b.path, b])),
  });
}
const onDisk = (path: string, content = "on disk"): Read =>
  ({ path, kind: "markdown", content, hash: `hash of ${content}`, size: content.length, mtime: 1 }) as Read;

const entry = (path: string, content: string, time: number) => ({
  vault: "a",
  root: "/a",
  path,
  kind: "markdown",
  baseHash: "hash of on disk",
  content,
  time,
});

let closed: boolean[];

beforeEach(() => {
  resetVaultForTests();
  resetUiForTests();
  resetLayoutForTests();
  resetBuffersForTests();
  localStorage.clear();
  resetJournalWindowForTests();
  useNoteWindows.setState({ paths: [] });
  useVault.setState({ vault, offline: false });
  ws().detach();
  closed = [];
  setWindowCloser((deleted) => closed.push(deleted));
  vi.spyOn(api, "read").mockImplementation(async (path) => onDisk(path));
});
afterEach(() => {
  setWindowKindForTests("main");
  setWindowCloser(null);
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("a note in a window of its own", () => {
  beforeEach(() => setWindowKindForTests("note"));

  test("shows its file, and hands anything else that is opened to the host", async () => {
    const elsewhere = vi.spyOn(api, "showNote").mockResolvedValue(true);
    await ws().open("Notes/Plan.md");
    expect(ws().panes).toMatchObject([{ tabs: ["Notes/Plan.md"], active: "Notes/Plan.md" }]);
    expect(ws().buffers["Notes/Plan.md"].content).toBe("on disk");
    expect(elsewhere).not.toHaveBeenCalled();
    // A link followed, a note made, a view asked for: none of them replaces the note.
    await ws().open("Notes/Other.md");
    await ws().open("mosaic:graph", { newTab: true });
    expect(elsewhere.mock.calls.map(([path]) => path)).toEqual(["Notes/Other.md", "mosaic:graph"]);
    expect(ws().panes).toMatchObject([{ tabs: ["Notes/Plan.md"], active: "Notes/Plan.md" }]);
    expect(Object.keys(ws().buffers)).toEqual(["Notes/Plan.md"]);
    // Opening its own file again changes nothing and asks nobody.
    await ws().open("Notes/Plan.md");
    expect(elsewhere).toHaveBeenCalledTimes(2);
  });

  test("says why when the host can't show what was opened", async () => {
    vi.spyOn(api, "showNote").mockRejectedValue({ code: "stale_session", message: "The vault changed. Try again." });
    await ws().open("Notes/Plan.md");
    await ws().open("Notes/Other.md");
    expect(useVault.getState().error).toBe("The vault changed. Try again.");
    expect(ws().panes[0].tabs).toEqual(["Notes/Plan.md"]);
  });

  test("closes the window when its tab is closed, and never splits", () => {
    show(note("Notes/Plan.md"));
    ws().closeTab("p", "Notes/Plan.md");
    expect(closed).toEqual([false]);
    expect(ws().panes[0].tabs).toEqual(["Notes/Plan.md"]);
    ws().split("row");
    ws().splitWith("Notes/Plan.md", "p", "p", "column");
    expect(ws().panes).toHaveLength(1);
  });

  test("closes with its file when the file is deleted and nothing is unsaved", async () => {
    show(note("Notes/Plan.md"));
    vi.mocked(api.read).mockRejectedValue({ code: "not_found", message: "not found" });
    await ws().externalChange("Notes/Plan.md");
    expect(closed).toEqual([true]);
  });

  test("keeps unsaved changes of a deleted file until the person decides", async () => {
    show(note("Notes/Plan.md", { content: "mine", dirty: true }));
    vi.mocked(api.read).mockRejectedValue({ code: "not_found", message: "not found" });
    await ws().externalChange("Notes/Plan.md");
    expect(closed).toEqual([]);
    expect(ws().buffers["Notes/Plan.md"]).toMatchObject({ deleted: true, dirty: true, content: "mine" });
    ws().discardDeleted("Notes/Plan.md");
    expect(closed).toEqual([true]);
  });

  test("reloads a clean buffer when the file changes, and shows a conflict over unsaved changes", async () => {
    show(note("Notes/Plan.md"));
    vi.mocked(api.read).mockResolvedValue(onDisk("Notes/Plan.md", "changed elsewhere"));
    await ws().externalChange("Notes/Plan.md");
    expect(ws().buffers["Notes/Plan.md"]).toMatchObject({ content: "changed elsewhere", dirty: false, conflict: null });
    ws().edit("Notes/Plan.md", "mine");
    vi.mocked(api.read).mockResolvedValue(onDisk("Notes/Plan.md", "changed again"));
    await ws().externalChange("Notes/Plan.md");
    expect(ws().buffers["Notes/Plan.md"]).toMatchObject({
      content: "mine",
      dirty: true,
      conflict: { diskHash: "hash of changed again" },
    });
  });

  test("follows its file when it is renamed or moved", () => {
    show(note("Notes/Plan.md", { content: "mine", dirty: true }));
    ws().renamed("Notes", "Archive/Notes");
    expect(ws().panes[0]).toMatchObject({ tabs: ["Archive/Notes/Plan.md"], active: "Archive/Notes/Plan.md" });
    expect(ws().buffers["Archive/Notes/Plan.md"]).toMatchObject({ content: "mine", dirty: true });
  });

  // Another window renames the file: this one hears of it twice, from the watcher (the old path is
  // gone) and from the host (`note-window-moved`), in either order. Neither order may close the
  // window as "deleted" or flag its unsaved changes as a deleted file's.
  const gone = { code: "not_found", message: "not found" };
  const diskAfterMove = (from: string, to: string) =>
    vi.mocked(api.read).mockImplementation(async (path) => {
      if (path === from) throw gone;
      return onDisk(to, "saved");
    });

  test("a rename the watcher reports before the host does never closes the window", async () => {
    show(note("Notes/Plan.md", { baseHash: "hash of saved" }));
    diskAfterMove("Notes/Plan.md", "Notes/Roadmap.md");
    // The app is still carrying the rename out (rewriting links): the host says so.
    const host = vi.spyOn(api, "noteWindowFile").mockResolvedValue({ path: "Notes/Plan.md", moving: true });
    await ws().externalChange("Notes/Plan.md");
    expect(closed).toEqual([]);
    expect(ws().buffers["Notes/Plan.md"]).toMatchObject({ deleted: false, content: "saved" });
    // Then the move's own event.
    host.mockResolvedValue({ path: "Notes/Roadmap.md", moving: false });
    ws().renamed("Notes/Plan.md", "Notes/Roadmap.md");
    await ws().externalChange("Notes/Roadmap.md");
    expect(closed).toEqual([]);
    expect(ws().panes[0]).toMatchObject({ tabs: ["Notes/Roadmap.md"], active: "Notes/Roadmap.md" });
    expect(ws().buffers["Notes/Roadmap.md"]).toMatchObject({ deleted: false, dirty: false, content: "saved" });
  });

  test("a rename the watcher reports first never flags unsaved changes as a deleted file's", async () => {
    show(note("Notes/Plan.md", { content: "mine", dirty: true }));
    diskAfterMove("Notes/Plan.md", "Notes/Roadmap.md");
    vi.spyOn(api, "noteWindowFile").mockResolvedValue({ path: "Notes/Plan.md", moving: true });
    await ws().externalChange("Notes/Plan.md");
    expect(closed).toEqual([]);
    expect(ws().buffers["Notes/Plan.md"]).toMatchObject({ deleted: false, dirty: true, content: "mine" });
  });

  test("a rename the host already followed moves the buffer, before its event arrives", async () => {
    show(note("Notes/Plan.md", { content: "mine", dirty: true }));
    diskAfterMove("Notes/Plan.md", "Notes/Roadmap.md");
    // The watcher's report was slow: the rename is done and followed, its event still on its way.
    vi.spyOn(api, "noteWindowFile").mockResolvedValue({ path: "Notes/Roadmap.md", moving: false });
    await ws().externalChange("Notes/Plan.md");
    expect(closed).toEqual([]);
    expect(Object.keys(ws().buffers)).toEqual(["Notes/Roadmap.md"]);
    expect(ws().buffers["Notes/Roadmap.md"]).toMatchObject({ deleted: false, dirty: true, content: "mine" });
    // The event, late: nothing left to move.
    ws().renamed("Notes/Plan.md", "Notes/Roadmap.md");
    expect(ws().panes[0].tabs).toEqual(["Notes/Roadmap.md"]);
  });

  test("a rename the host reports before the watcher does never closes the window", async () => {
    show(note("Notes/Plan.md", { content: "mine", dirty: true }));
    diskAfterMove("Notes/Plan.md", "Notes/Roadmap.md");
    const host = vi.spyOn(api, "noteWindowFile").mockResolvedValue({ path: "Notes/Roadmap.md", moving: false });
    ws().renamed("Notes/Plan.md", "Notes/Roadmap.md");
    // The watcher's report of the old path, afterwards: no buffer is there any more.
    await ws().externalChange("Notes/Plan.md");
    await ws().externalChange("Notes/Roadmap.md");
    expect(closed).toEqual([]);
    expect(host).not.toHaveBeenCalled();
    expect(ws().buffers["Notes/Roadmap.md"]).toMatchObject({ deleted: false, dirty: true, content: "mine" });
  });

  test("a save that finds the file moving waits for the move, then saves where the file went", async () => {
    vi.useFakeTimers();
    show(note("Notes/Plan.md", { content: "mine", dirty: true }));
    const write = vi
      .spyOn(api, "write")
      .mockRejectedValueOnce(gone)
      .mockResolvedValue({ path: "Notes/Roadmap.md", hash: "written", review: null } as unknown as Written);
    const host = vi.spyOn(api, "noteWindowFile").mockResolvedValue({ path: "Notes/Plan.md", moving: true });
    await ws().save("Notes/Plan.md");
    expect(ws().buffers["Notes/Plan.md"]).toMatchObject({ deleted: false, dirty: true });
    // The move's event; the save that waited is made at the new path.
    host.mockResolvedValue({ path: "Notes/Roadmap.md", moving: false });
    ws().renamed("Notes/Plan.md", "Notes/Roadmap.md");
    await vi.advanceTimersByTimeAsync(RETRY_MS);
    expect(write.mock.calls.map(([path]) => path)).toEqual(["Notes/Plan.md", "Notes/Roadmap.md"]);
    expect(ws().buffers["Notes/Roadmap.md"]).toMatchObject({ deleted: false, dirty: false, baseHash: "written" });
    expect(closed).toEqual([]);
  });

  test("a save that finds the file already moved follows it at once", async () => {
    show(note("Notes/Plan.md", { content: "mine", dirty: true }));
    const write = vi
      .spyOn(api, "write")
      .mockRejectedValueOnce(gone)
      .mockResolvedValue({ path: "Notes/Roadmap.md", hash: "written", review: null } as unknown as Written);
    vi.spyOn(api, "noteWindowFile").mockResolvedValue({ path: "Notes/Roadmap.md", moving: false });
    await ws().save("Notes/Plan.md");
    expect(write.mock.calls.map(([path]) => path)).toEqual(["Notes/Plan.md", "Notes/Roadmap.md"]);
    expect(ws().buffers["Notes/Roadmap.md"]).toMatchObject({ deleted: false, dirty: false });
  });

  test("a file that is gone and not moving is still a deleted file", async () => {
    show(note("Notes/Plan.md", { content: "mine", dirty: true }));
    vi.mocked(api.read).mockRejectedValue(gone);
    vi.spyOn(api, "write").mockRejectedValue(gone);
    vi.spyOn(api, "noteWindowFile").mockResolvedValue({ path: "Notes/Plan.md", moving: false });
    await ws().save("Notes/Plan.md");
    expect(ws().buffers["Notes/Plan.md"]).toMatchObject({ deleted: true, dirty: true, content: "mine" });
  });

  // The host answers for the window's one note. A buffer for any other file (none is made today)
  // must not be told that it went where the window's note is.
  const besides = (other: Buffer) => useWorkspace.setState((s) => ({ buffers: { ...s.buffers, [other.path]: other } }));

  /** A write that finds the file missing. A save loop that retries without a pause never lets a
   *  timer run, so the test would hang rather than fail: after a few tries it gets another error. */
  const missingUnlessSpinning = () => {
    let writes = 0;
    return async (): Promise<Written> => {
      if (++writes > 5) throw new Error("the save loop is spinning");
      throw gone;
    };
  };

  test("another file that is missing is a deleted file, not this window's note under an old name", async () => {
    show(note("Notes/Plan.md"));
    besides(note("Notes/Other.md", { content: "mine", dirty: true }));
    vi.mocked(api.read).mockImplementation(async (path) => {
      if (path === "Notes/Other.md") throw gone;
      return onDisk(path, "saved");
    });
    const host = vi.spyOn(api, "noteWindowFile").mockResolvedValue({ path: "Notes/Plan.md", moving: false });
    await ws().externalChange("Notes/Other.md");
    expect(host).not.toHaveBeenCalled();
    expect(ws().buffers["Notes/Other.md"]).toMatchObject({ deleted: true, dirty: true, content: "mine" });
    expect(ws().buffers["Notes/Plan.md"]).toMatchObject({ deleted: false, content: "saved" });
    expect(closed).toEqual([]);
  });

  test("a save of another file that is missing flags it deleted and is not tried again", async () => {
    show(note("Notes/Plan.md"));
    besides(note("Notes/Other.md", { content: "mine", dirty: true }));
    const write = vi.spyOn(api, "write").mockImplementation(missingUnlessSpinning());
    const host = vi.spyOn(api, "noteWindowFile").mockResolvedValue({ path: "Notes/Plan.md", moving: false });
    await ws().save("Notes/Other.md");
    expect(write).toHaveBeenCalledTimes(1);
    expect(host).not.toHaveBeenCalled();
    expect(ws().buffers["Notes/Other.md"]).toMatchObject({ deleted: true, dirty: true, content: "mine" });
  });

  test("a note that went where another file is already open is flagged deleted, and its save doesn't spin", async () => {
    // The host followed the window's note to a path this window already holds a buffer for: the
    // rename is refused, and writing at the old path again would find it missing again for ever.
    show(note("Notes/Plan.md", { content: "mine", dirty: true }));
    besides(note("Notes/Roadmap.md", { content: "another file" }));
    const write = vi.spyOn(api, "write").mockImplementation(missingUnlessSpinning());
    vi.spyOn(api, "noteWindowFile").mockResolvedValue({ path: "Notes/Roadmap.md", moving: false });
    await ws().save("Notes/Plan.md");
    expect(write).toHaveBeenCalledTimes(1);
    expect(ws().buffers["Notes/Plan.md"]).toMatchObject({ deleted: true, dirty: true, content: "mine" });
    expect(ws().buffers["Notes/Roadmap.md"]).toMatchObject({ deleted: false, content: "another file" });
    // The watcher's report of the old path finds the same: gone, and kept until the person decides.
    vi.mocked(api.read).mockImplementation(async (path) => {
      if (path === "Notes/Plan.md") throw gone;
      return onDisk(path, "another file");
    });
    useWorkspace.setState((s) => ({
      buffers: { ...s.buffers, "Notes/Plan.md": { ...s.buffers["Notes/Plan.md"], deleted: false } },
    }));
    await ws().externalChange("Notes/Plan.md");
    expect(ws().buffers["Notes/Plan.md"]).toMatchObject({ deleted: true, dirty: true, content: "mine" });
    expect(closed).toEqual([]);
  });

  test("never opens, switches or reconnects a vault itself", async () => {
    const open = vi.spyOn(api, "openVault");
    await useVault.getState().openVault("/b");
    await useVault.getState().openVault("/a", { preserveWorkspace: true });
    expect(open).not.toHaveBeenCalled();
    expect(useVault.getState().vault).toBe(vault);
  });

  test("saves before it closes, and asks before unsaved changes are lost", async () => {
    const write = vi.spyOn(api, "write").mockResolvedValue({ path: "Notes/Plan.md", hash: "new" } as Written);
    const raise = vi.spyOn(api, "raiseWindow").mockResolvedValue(undefined);
    show(note("Notes/Plan.md"));
    ws().edit("Notes/Plan.md", "the last words");
    expect(await leaveWorkspace("window")).toBe(true);
    expect(write).toHaveBeenCalledWith("Notes/Plan.md", "the last words", "base", "1");
    expect(raise).not.toHaveBeenCalled();

    show(note("Notes/Plan.md", { content: "mine", dirty: true, conflict: { diskHash: "theirs" } }));
    const ask = vi.spyOn(useUi.getState(), "ask").mockResolvedValue(false);
    expect(await leaveWorkspace("window")).toBe(false);
    expect(ask.mock.calls[0][0]).toMatchObject({
      title: "A note couldn't be saved",
      confirmLabel: "Close anyway",
      body: expect.stringContaining("If you close this window now, they will be lost."),
    });
    // The question is in this window, which may be behind the others.
    expect(raise).toHaveBeenCalled();
    expect(ws().buffers["Notes/Plan.md"].content).toBe("mine");
  });

  test("answers its own close and the app's quit, each in its own words", async () => {
    vi.spyOn(api, "raiseWindow").mockResolvedValue(undefined);
    vi.spyOn(api, "holdQuit").mockResolvedValue();
    const finish = vi.spyOn(api, "finishQuit").mockResolvedValue();
    const ask = vi.spyOn(useUi.getState(), "ask").mockResolvedValue(true);
    show(note("Notes/Plan.md", { content: "mine", dirty: true, conflict: { diskHash: "theirs" } }));
    const off = await startQuitGuard();
    window.dispatchEvent(new CustomEvent("mock-quit-requested", { detail: "window" }));
    await vi.waitFor(() => expect(finish).toHaveBeenCalledWith(true));
    expect(ask.mock.calls[0][0].confirmLabel).toBe("Close anyway");
    window.dispatchEvent(new CustomEvent("mock-quit-requested", { detail: "quit" }));
    await vi.waitFor(() => expect(finish).toHaveBeenCalledTimes(2));
    expect(ask.mock.calls[1][0].confirmLabel).toBe("Quit anyway");
    off();
  });

  test("tells a second request to wait while it is still answering the first", async () => {
    vi.spyOn(api, "raiseWindow").mockResolvedValue(undefined);
    const hold = vi.spyOn(api, "holdQuit").mockResolvedValue();
    const finish = vi.spyOn(api, "finishQuit").mockResolvedValue();
    let decide!: (discard: boolean) => void;
    vi.spyOn(useUi.getState(), "ask").mockReturnValue(new Promise<boolean>((done) => (decide = done)));
    show(note("Notes/Plan.md", { content: "mine", dirty: true, conflict: { diskHash: "theirs" } }));
    const off = await startQuitGuard();
    // The window's own close, then ⌘Q while its question is still open.
    window.dispatchEvent(new CustomEvent("mock-quit-requested", { detail: "window" }));
    await vi.waitFor(() => expect(hold).toHaveBeenCalledTimes(1));
    window.dispatchEvent(new CustomEvent("mock-quit-requested", { detail: "quit" }));
    await vi.waitFor(() => expect(hold).toHaveBeenCalledTimes(2));
    expect(finish).not.toHaveBeenCalled();
    decide(false);
    // One answer, which the host gives to both requests.
    await vi.waitFor(() => expect(finish).toHaveBeenCalledWith(false));
    expect(finish).toHaveBeenCalledTimes(1);
    off();
  });

  test("journals its unsaved edits under a key no other window writes", () => {
    vi.useFakeTimers();
    const other = `${NOTE_WINDOW_KEY_PREFIX}another-window`;
    const theirs = JSON.stringify({ "a\u0000Other.md": entry("Other.md", "x", 1) });
    localStorage.setItem(other, theirs);
    show(note("Notes/Plan.md", { content: "mine", dirty: true }));
    journalNow();
    expect(localStorage.getItem("mosaic:unsaved-journal")).toBeNull();
    expect(Object.values(readJournal()).map((e) => e.path)).toEqual(["Notes/Plan.md"]);
    expect(localStorage.getItem(other)).toBe(theirs);
    // Saved: its own entry goes, and its key with it; the other note window's journal is that window's.
    show(note("Notes/Plan.md"));
    journalNow();
    expect(Object.keys(localStorage)).toEqual([other]);
    expect(localStorage.getItem(other)).toBe(theirs);
    expect(JOURNAL_DELAY_MS).toBeGreaterThan(0);
  });

  test("never offers a journal back itself", async () => {
    const ask = vi.spyOn(useUi.getState(), "ask");
    const other = `${NOTE_WINDOW_KEY_PREFIX}another-window`;
    localStorage.setItem(other, JSON.stringify({ "a\u0000Other.md": entry("Other.md", "x", 1) }));
    await recoverUnsavedEdits();
    expect(ask).not.toHaveBeenCalled();
    expect(localStorage.getItem(other)).not.toBeNull();
  });
});

describe("the main window, for the notes in windows of their own", () => {
  test("brings a note's window to the front instead of opening a tab", async () => {
    const elsewhere = vi.spyOn(api, "showNote").mockResolvedValue(true);
    // No note has a window: nothing is asked.
    await ws().open("Notes/Other.md");
    expect(elsewhere).not.toHaveBeenCalled();
    expect(ws().panes[0].tabs).toEqual(["Notes/Other.md"]);

    useNoteWindows.setState({ paths: ["Notes/Plan.md"] });
    await ws().open("Notes/Plan.md", { newTab: true });
    expect(elsewhere).toHaveBeenCalledWith("Notes/Plan.md");
    expect(ws().panes[0].tabs).toEqual(["Notes/Other.md"]);
    // The host decides (it knows the vault's case rules): a file without a window opens in a tab.
    elsewhere.mockResolvedValue(false);
    await ws().open("Notes/Third.md", { newTab: true });
    expect(ws().panes[0].tabs).toEqual(["Notes/Other.md", "Notes/Third.md"]);
    // A view is never a note window's.
    elsewhere.mockClear();
    await ws().open("mosaic:graph", { newTab: true });
    expect(elsewhere).not.toHaveBeenCalled();
    // The host can't be asked: the note opens here rather than nowhere.
    elsewhere.mockRejectedValue(new Error("no host"));
    await ws().open("Notes/Fourth.md", { newTab: true });
    expect(ws().panes[0].tabs).toContain("Notes/Fourth.md");
  });

  test("has every note window save and close before it leaves the vault", async () => {
    vi.useFakeTimers();
    const closing = vi
      .spyOn(api, "closeNoteWindows")
      .mockResolvedValueOnce({ open: 2, kept: false })
      .mockResolvedValueOnce({ open: 1, kept: false })
      .mockResolvedValueOnce({ open: 0, kept: false });
    useNoteWindows.setState({ paths: ["A.md", "B.md"] });
    const done = closeNoteWindows();
    await vi.advanceTimersByTimeAsync(NOTE_WINDOWS_POLL_MS * 2);
    expect(await done).toBe(true);
    // Asked once, then only watched.
    expect(closing.mock.calls).toEqual([[true], [false], [false]]);
    expect(useNoteWindows.getState().paths).toEqual([]);
  });

  test("asks the host even when its own list shows no note window", async () => {
    vi.useFakeTimers();
    // The list follows the host's events and is a moment behind: a window opened just now is the
    // host's to know, and it is asked to save like any other.
    const closing = vi
      .spyOn(api, "closeNoteWindows")
      .mockResolvedValueOnce({ open: 1, kept: false })
      .mockResolvedValueOnce({ open: 1, kept: true });
    const open = vi.spyOn(api, "openVault");
    expect(useNoteWindows.getState().paths).toEqual([]);
    const switching = useVault.getState().openVault("/b");
    await vi.advanceTimersByTimeAsync(NOTE_WINDOWS_POLL_MS * 2);
    await switching;
    expect(closing.mock.calls).toEqual([[true], [false]]);
    expect(open).not.toHaveBeenCalled();
    expect(useVault.getState().vault).toBe(vault);
  });

  test("stays in the vault, and says why, when the host won't leave a note window behind", async () => {
    // Should a window be open all the same when the switch reaches the host, the host refuses it
    // rather than close a note nobody asked to save: the vault and its tabs stay.
    vi.spyOn(api, "closeNoteWindows").mockResolvedValue({ open: 0, kept: false });
    vi.spyOn(api, "openVault").mockRejectedValue({
      code: "invalid",
      message: "A note is still open in a window of its own. Close it, then switch vaults.",
    });
    await useVault.getState().openVault("/b");
    expect(useVault.getState().vault).toBe(vault);
    expect(useVault.getState().error).toBe(
      "A note is still open in a window of its own. Close it, then switch vaults.",
    );
  });

  test("stays in the vault when a note window keeps its unsaved changes", async () => {
    vi.useFakeTimers();
    vi.spyOn(api, "closeNoteWindows")
      .mockResolvedValueOnce({ open: 1, kept: false })
      .mockResolvedValueOnce({ open: 1, kept: true });
    const open = vi.spyOn(api, "openVault");
    useNoteWindows.setState({ paths: ["A.md"] });
    const switching = useVault.getState().openVault("/b");
    await vi.advanceTimersByTimeAsync(NOTE_WINDOWS_POLL_MS * 2);
    await switching;
    expect(open).not.toHaveBeenCalled();
    expect(useVault.getState().vault).toBe(vault);
    expect(useNoteWindows.getState().paths).toEqual(["A.md"]);
  });

  test("offers back what note windows left unsaved when the app last closed", async () => {
    localStorage.setItem(
      `${NOTE_WINDOW_KEY_PREFIX}one`,
      JSON.stringify({ "a\u0000Win.md": entry("Win.md", "typed in its window", 5) }),
    );
    localStorage.setItem(
      `${NOTE_WINDOW_KEY_PREFIX}two`,
      JSON.stringify({ "a\u0000Both.md": entry("Both.md", "newer, from the window", 9) }),
    );
    localStorage.setItem(
      "mosaic:unsaved-journal",
      JSON.stringify({ "a\u0000Both.md": entry("Both.md", "older, from the tab", 3) }),
    );
    const ask = vi.spyOn(useUi.getState(), "ask").mockResolvedValue(true);
    await recoverUnsavedEdits();
    expect(ask.mock.calls.map(([q]) => q.title)).toEqual([
      "Recover unsaved changes to “Win.md”?",
      "Recover unsaved changes to “Both.md”?",
    ]);
    expect(Object.keys(localStorage).filter((k) => k.startsWith(NOTE_WINDOW_KEY_PREFIX))).toEqual([]);
    expect(ws().buffers["Win.md"]).toMatchObject({ content: "typed in its window", dirty: true });
    expect(ws().buffers["Both.md"]).toMatchObject({ content: "newer, from the window", dirty: true });
  });

  test("leaves the journal of a note whose window is still open to that window", async () => {
    // Whatever makes the main window look for journals while note windows are open (a reconnect that
    // would offer them, say): a note being edited in its window is not a note to recover.
    const open = `${NOTE_WINDOW_KEY_PREFIX}open`;
    const theirs = JSON.stringify({ "a\u0000Open.md": entry("Open.md", "being typed", 5) });
    localStorage.setItem(open, theirs);
    localStorage.setItem(
      `${NOTE_WINDOW_KEY_PREFIX}gone`,
      JSON.stringify({ "a\u0000Gone.md": entry("Gone.md", "left behind", 4) }),
    );
    useNoteWindows.setState({ paths: ["Open.md"] });
    const ask = vi.spyOn(useUi.getState(), "ask").mockResolvedValue(true);
    await recoverUnsavedEdits();
    expect(ask.mock.calls.map(([q]) => q.title)).toEqual(["Recover unsaved changes to “Gone.md”?"]);
    expect(localStorage.getItem(open)).toBe(theirs);
    expect(ws().buffers["Open.md"]).toBeUndefined();
    // And the main journal never took the open window's entry over.
    journalNow();
    expect(Object.keys(readJournal())).toEqual(["a\u0000Gone.md"]);
  });
});
