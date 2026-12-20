// @vitest-environment jsdom
// The stores in a note's own window (one file, its own buffer), and what the main window does for
// the notes that have one.
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api } from "../ipc/api";
import type { VaultInfo } from "../ipc/types";
import { setWindowCloser, setWindowKindForTests, useNoteWindows } from "../noteWindow";
import { type Buffer, resetBuffersForTests } from "./buffers";
import { JOURNAL_DELAY_MS, journalNow, NOTE_WINDOWS_KEY, readJournal, recoverUnsavedEdits } from "./journal";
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

let closed: boolean[];

beforeEach(() => {
  resetVaultForTests();
  resetUiForTests();
  resetLayoutForTests();
  resetBuffersForTests();
  localStorage.clear();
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

  test("journals its unsaved edits apart from the main window's", () => {
    vi.useFakeTimers();
    localStorage.setItem(
      NOTE_WINDOWS_KEY,
      JSON.stringify({
        "a\u0000Other.md": {
          vault: "a",
          root: "/a",
          path: "Other.md",
          kind: "markdown",
          baseHash: "b",
          content: "x",
          time: 1,
        },
      }),
    );
    show(note("Notes/Plan.md", { content: "mine", dirty: true }));
    journalNow();
    expect(localStorage.getItem("mosaic:unsaved-journal")).toBeNull();
    expect(
      Object.values(readJournal())
        .map((e) => e.path)
        .sort(),
    ).toEqual(["Notes/Plan.md", "Other.md"]);
    // Saved: its own entry goes; the other note window's entry is that window's.
    show(note("Notes/Plan.md"));
    journalNow();
    expect(Object.values(readJournal()).map((e) => e.path)).toEqual(["Other.md"]);
    expect(JOURNAL_DELAY_MS).toBeGreaterThan(0);
  });

  test("never offers a journal back itself", async () => {
    const ask = vi.spyOn(useUi.getState(), "ask");
    localStorage.setItem(
      NOTE_WINDOWS_KEY,
      JSON.stringify({
        "a\u0000Other.md": {
          vault: "a",
          root: "/a",
          path: "Other.md",
          kind: "markdown",
          baseHash: "b",
          content: "x",
          time: 1,
        },
      }),
    );
    await recoverUnsavedEdits();
    expect(ask).not.toHaveBeenCalled();
    expect(localStorage.getItem(NOTE_WINDOWS_KEY)).not.toBeNull();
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
    // None open: the host isn't asked.
    expect(await closeNoteWindows()).toBe(true);
    expect(closing).not.toHaveBeenCalled();

    useNoteWindows.setState({ paths: ["A.md", "B.md"] });
    const done = closeNoteWindows();
    await vi.advanceTimersByTimeAsync(NOTE_WINDOWS_POLL_MS * 2);
    expect(await done).toBe(true);
    // Asked once, then only watched.
    expect(closing.mock.calls).toEqual([[true], [false], [false]]);
    expect(useNoteWindows.getState().paths).toEqual([]);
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
    const entry = (path: string, content: string, time: number) => ({
      vault: "a",
      root: "/a",
      path,
      kind: "markdown",
      baseHash: "hash of on disk",
      content,
      time,
    });
    localStorage.setItem(
      NOTE_WINDOWS_KEY,
      JSON.stringify({
        "a\u0000Win.md": entry("Win.md", "typed in its window", 5),
        "a\u0000Both.md": entry("Both.md", "newer, from the window", 9),
      }),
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
    expect(localStorage.getItem(NOTE_WINDOWS_KEY)).toBeNull();
    expect(ws().buffers["Win.md"]).toMatchObject({ content: "typed in its window", dirty: true });
    expect(ws().buffers["Both.md"]).toMatchObject({ content: "newer, from the window", dirty: true });
  });
});
