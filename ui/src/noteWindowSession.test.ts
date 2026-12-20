// @vitest-environment jsdom
// Moving a note to a window of its own, over the mock vault: what the main window does ("Open in
// New Window"), what the note window's page does when it starts, reconnects and closes, and the
// mock's stand-in for the host's list of note windows.
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { canOpenInNewWindow, deletePath, moveToNewWindow } from "./actions";
import { api } from "./ipc/api";
import type { Trashed } from "./ipc/types";
import { mockInvoke, resetMock } from "./ipc/mock";
import { mockSession } from "./ipc/mock/events";
import { NOTE_WINDOW_CLOSE_MS, NOTE_WINDOW_WATCH_MS } from "./ipc/mock/noteWindows";
import { setWindowCloser, setWindowKindForTests, useNoteWindows } from "./noteWindow";
import { closeNoteWindow, openNoteWindowSession, rejoinVault } from "./noteWindowSession";
import { startNoteWindowSync } from "./openNotes";
import { resetBuffersForTests } from "./state/buffers";
import { startQuitGuard } from "./state/unsaved";
import { resetLayoutForTests } from "./state/layout";
import { resetUiForTests, useUi } from "./state/ui";
import { resetVaultForTests, useVault } from "./state/vault";
import { useWorkspace } from "./state/workspace";

const ws = () => useWorkspace.getState();
const create = (path: string, content = `# ${path}`) => mockInvoke("create_file", { path, content, root: null });
const tabs = () => ws().panes.flatMap((pane) => pane.tabs);
const onDisk = async (path: string) => (await api.read(path)).content;

/** A browser window as the mock opens one. */
function popup() {
  return { closed: false, focus: vi.fn(), close: vi.fn() };
}
let popups: ReturnType<typeof popup>[];
let addresses: string[];

/** What the main window does meanwhile: another page, which may call what a note window may not. */
async function inMainWindow<T>(act: () => Promise<T>): Promise<T> {
  setWindowKindForTests("main");
  try {
    return await act();
  } finally {
    setWindowKindForTests("note");
  }
}

/** Plays the page at `address` (what `?window=note&path=…` gives a note window). */
function at(address: string) {
  window.history.replaceState(null, "", address);
}

beforeEach(async () => {
  resetMock();
  resetVaultForTests();
  resetUiForTests();
  resetLayoutForTests();
  resetBuffersForTests();
  localStorage.clear();
  at("/");
  useNoteWindows.setState({ paths: [] });
  await api.openVault("/mock/vault");
  useVault.setState({
    vault: { root: "/mock/vault", name: "vault", session: mockSession() } as never,
    entries: [],
    hiddenEntries: [],
  });
  useWorkspace.setState({ panes: [{ id: "p", tabs: [], active: null }], focused: "p", buffers: {}, direction: "row" });
  for (const path of ["Plan.md", "Other.md", "Notes/Deep.md"]) await create(path);
  await useVault.getState().refresh();
  popups = [];
  addresses = [];
  vi.spyOn(window, "open").mockImplementation((address) => {
    addresses.push(String(address));
    popups.push(popup());
    return popups.at(-1) as unknown as Window;
  });
});
afterEach(() => {
  setWindowKindForTests("main");
  setWindowCloser(null);
  at("/");
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("Open in New Window, in the main window", () => {
  test("moves the tab: the note is saved, its window opens, its tab closes", async () => {
    await ws().open("Plan.md");
    await ws().open("Other.md", { newTab: true });
    ws().edit("Plan.md", "typed just before");
    await moveToNewWindow("Plan.md");
    // Saved first: the new window has its own buffer and reads the file from disk.
    expect(await onDisk("Plan.md")).toBe("typed just before");
    expect(addresses).toEqual(["/?window=note&path=Plan.md"]);
    expect(tabs()).toEqual(["Other.md"]);
    expect(ws().buffers["Plan.md"]).toBeUndefined();
    expect(useNoteWindows.getState().paths).toEqual(["Plan.md"]);
  });

  test("leaves every pane that shows the note", async () => {
    await ws().open("Plan.md");
    ws().split("row");
    expect(ws().panes.map((pane) => pane.tabs)).toEqual([["Plan.md"], ["Plan.md"]]);
    await moveToNewWindow("Plan.md");
    expect(tabs()).toEqual([]);
  });

  test("opens a window for a file that has no tab (from the file tree)", async () => {
    await moveToNewWindow("Notes/Deep.md");
    expect(addresses).toEqual(["/?window=note&path=Notes%2FDeep.md"]);
    expect(useNoteWindows.getState().paths).toEqual(["Notes/Deep.md"]);
  });

  test("one window per file: asked again, the window it has comes to the front", async () => {
    await moveToNewWindow("Plan.md");
    await moveToNewWindow("Plan.md");
    expect(popups).toHaveLength(1);
    expect(popups[0].focus).toHaveBeenCalledTimes(1);
    // Opening the note from the tree, a link or the quick switcher does the same, and opens no tab.
    await ws().open("Plan.md", { newTab: true });
    expect(popups[0].focus).toHaveBeenCalledTimes(2);
    expect(tabs()).toEqual([]);
    // However the path is spelled, on a vault that ignores case.
    await ws().open("plan.md", { newTab: true });
    expect(popups[0].focus).toHaveBeenCalledTimes(3);
    expect(tabs()).toEqual([]);
    // Another note still opens in a tab.
    await ws().open("Other.md", { newTab: true });
    expect(tabs()).toEqual(["Other.md"]);
  });

  test("keeps a note that can't be saved in its tab", async () => {
    await ws().open("Plan.md");
    ws().edit("Plan.md", "mine");
    // Changed by another program since it was read: the save conflicts.
    await mockInvoke("write_file", { path: "Plan.md", content: "theirs", expectedHash: null });
    await moveToNewWindow("Plan.md");
    expect(addresses).toEqual([]);
    expect(tabs()).toEqual(["Plan.md"]);
    expect(ws().buffers["Plan.md"]).toMatchObject({ content: "mine", dirty: true });
    expect(ws().buffers["Plan.md"].conflict).not.toBeNull();
    expect(useUi.getState().message).toMatchObject({
      tone: "error",
      text: "“Plan.md” has changes that aren't saved yet, so it stays in its tab.",
    });
    expect(await onDisk("Plan.md")).toBe("theirs");
  });

  test("keeps the tab when the window can't be opened", async () => {
    await ws().open("Plan.md");
    vi.mocked(window.open).mockReturnValue(null);
    await moveToNewWindow("Plan.md");
    expect(tabs()).toEqual(["Plan.md"]);
    expect(useVault.getState().error).toBe("The window couldn't be opened: the browser blocked it.");
    expect(useNoteWindows.getState().paths).toEqual([]);
  });

  test("offers no window for a view, a hidden file or a file that is gone", async () => {
    expect(canOpenInNewWindow("Plan.md")).toBe(true);
    expect(canOpenInNewWindow("mosaic:board")).toBe(false);
    expect(canOpenInNewWindow(".claude/settings.json")).toBe(false);
    expect(canOpenInNewWindow(null)).toBe(false);
    await moveToNewWindow("mosaic:board");
    await moveToNewWindow("Gone.md");
    expect(addresses).toEqual([]);
    expect(useVault.getState().error).toBe("not found: Gone.md");
  });

  test("forgets a window the person closed, so its note opens in a tab again", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const stop = await startNoteWindowSync();
    await moveToNewWindow("Plan.md");
    await moveToNewWindow("Other.md");
    popups[0].closed = true;
    vi.advanceTimersByTime(NOTE_WINDOW_WATCH_MS);
    expect(useNoteWindows.getState().paths).toEqual(["Other.md"]);
    await ws().open("Plan.md", { newTab: true });
    expect(tabs()).toEqual(["Plan.md"]);
    stop();
  });

  describe("with note windows that answer, as a real popup's page does", () => {
    /** A popup whose page hears what it is sent; a test plays that page's answers. */
    function page() {
      const heard: [string, unknown][] = [];
      const popup = {
        closed: false,
        focus: vi.fn(),
        close: vi.fn(() => {
          popup.closed = true;
        }),
        dispatchEvent: (event: Event) => heard.push([event.type, (event as CustomEvent).detail]) > 0,
        heard,
      };
      return popup;
    }
    const answer = (name: string, path: string) =>
      window.dispatchEvent(new CustomEvent(`mock-host-note-window-${name}`, { detail: path }));
    let pages: ReturnType<typeof page>[];

    beforeEach(async () => {
      pages = [];
      vi.mocked(window.open).mockImplementation(() => {
        pages.push(page());
        return pages.at(-1) as unknown as Window;
      });
      await moveToNewWindow("Plan.md");
      await moveToNewWindow("Other.md");
    });

    test("asks each to save and close, and waits for them", async () => {
      expect(await api.closeNoteWindows(true)).toEqual({ open: 2, kept: false });
      expect(pages.map((p) => p.heard)).toEqual([
        [["mock-quit-requested", "window"]],
        [["mock-quit-requested", "window"]],
      ]);
      expect(pages.map((p) => p.close.mock.calls.length)).toEqual([0, 0]);
      // Asking how far it got asks nobody again.
      expect(await api.closeNoteWindows(false)).toEqual({ open: 2, kept: false });
      expect(pages[0].heard).toHaveLength(1);
      // Each page saves and closes itself (the host's `finish_quit`).
      pages[0].closed = true;
      expect(await api.closeNoteWindows(false)).toEqual({ open: 1, kept: false });
      pages[1].closed = true;
      expect(await api.closeNoteWindows(false)).toEqual({ open: 0, kept: false });
    });

    test("keeps the vault when one keeps its unsaved changes, and says so", async () => {
      const stop = await startNoteWindowSync();
      const switching = useVault.getState().openVault("/mock/other");
      await vi.waitFor(() => expect(pages[1].heard).toHaveLength(1));
      // The first saved and closed; the second asked its person, who kept the changes.
      pages[0].closed = true;
      answer("holding", "Other.md");
      answer("kept", "Other.md");
      await switching;
      expect(useVault.getState().vault?.root).toBe("/mock/vault");
      expect(await api.closeNoteWindows(false)).toEqual({ open: 1, kept: true });
      expect(pages[1].close).not.toHaveBeenCalled();
      // Its note still has its window: the main window opens no second copy of it.
      expect(useNoteWindows.getState().paths).toEqual(["Other.md"]);
      // Asked again later, it has saved: the vault can be left.
      const again = useVault.getState().openVault("/mock/other");
      await vi.waitFor(() => expect(pages[1].heard).toHaveLength(2));
      pages[1].closed = true;
      await again;
      expect(useVault.getState().vault?.root).toBe("/mock/other");
      stop();
    });

    test("closes a window that never answers at the deadline, but not one that is saving", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      expect(await api.closeNoteWindows(true)).toEqual({ open: 2, kept: false });
      // The second says it is saving (and may be showing its person a question).
      answer("holding", "Other.md");
      vi.advanceTimersByTime(NOTE_WINDOW_CLOSE_MS);
      expect(pages.map((p) => p.close.mock.calls.length)).toEqual([1, 0]);
      expect(await api.closeNoteWindows(false)).toEqual({ open: 1, kept: false });
      // An answer from a window nobody asked changes nothing.
      answer("kept", "Plan.md");
      answer("kept", "Nowhere.md");
      expect(await api.closeNoteWindows(false)).toEqual({ open: 1, kept: false });
    });
  });

  test("closes the note windows before another vault opens", async () => {
    await moveToNewWindow("Plan.md");
    await moveToNewWindow("Other.md");
    await useVault.getState().openVault("/mock/other");
    expect(popups.map((p) => p.close.mock.calls.length)).toEqual([1, 1]);
    expect(useNoteWindows.getState().paths).toEqual([]);
    expect(useVault.getState().vault?.root).toBe("/mock/other");
  });

  test("shows what a note window asks for, and says when one closed with its file", async () => {
    const stop = await startNoteWindowSync();
    const send = (name: string, detail: unknown) => window.dispatchEvent(new CustomEvent(`mock-${name}`, { detail }));
    // A link followed in a note window.
    send("open-in-main", { session: mockSession(), path: "Other.md" });
    await vi.waitFor(() => expect(tabs()).toEqual(["Other.md"]));
    // A view asked for there (the local graph).
    send("open-in-main", { session: mockSession(), path: "mosaic:graph" });
    await vi.waitFor(() => expect(tabs()).toEqual(["Other.md", "mosaic:graph"]));
    // A note made there a moment ago, which the tree doesn't list yet.
    await create("Made.md");
    send("open-in-main", { session: mockSession(), path: "Made.md" });
    await vi.waitFor(() => expect(tabs()).toContain("Made.md"));
    // Asked for another activation of the vault: ignored.
    send("open-in-main", { session: { ...mockSession(), generation: "0" }, path: "Plan.md" });
    send("note-windows-changed", { session: mockSession(), paths: ["Notes/Deep.md"] });
    expect(useNoteWindows.getState().paths).toEqual(["Notes/Deep.md"]);
    send("note-window-closed", { session: mockSession(), path: "Notes/Deep.md" });
    expect(useUi.getState().message).toEqual({
      tone: "info",
      text: "“Deep.md” was deleted, so its window closed.",
    });
    expect(tabs()).not.toContain("Plan.md");
    stop();
  });

  test("offers the Undo of a deletion a note window made, and brings the note back in a tab", async () => {
    const stop = await startNoteWindowSync();
    // What the host kept when the window deleted its note, handed over as the window closed.
    const trashed = (await mockInvoke("delete_path", { path: "Notes/Deep.md" })) as Trashed;
    expect(trashed.operation).not.toBeNull();
    await useVault.getState().refresh();
    window.dispatchEvent(
      new CustomEvent("mock-note-window-closed", {
        detail: { session: mockSession(), path: "Notes/Deep.md", trashed },
      }),
    );
    const said = useUi.getState().message;
    expect(said).toMatchObject({ tone: "info", text: "Moved “Deep” to the Trash.", action: { label: "Undo" } });
    const undo = vi.spyOn(api, "undoOperation");
    said?.action?.run();
    await vi.waitFor(() => expect(tabs()).toEqual(["Notes/Deep.md"]));
    expect(undo).toHaveBeenCalledWith(trashed.operation);
    expect(await onDisk("Notes/Deep.md")).toBe("# Notes/Deep.md");
    expect(useUi.getState().message?.text).toMatch(/^Brought back “Deep”\./);
    stop();
  });

  test("says without an Undo what a note window deleted that can't be brought back here", async () => {
    const stop = await startNoteWindowSync();
    const trashed: Trashed = { deleted: ["Notes/Deep.md"], proposed: [], operation: null, failed: null };
    window.dispatchEvent(
      new CustomEvent("mock-note-window-closed", {
        detail: { session: mockSession(), path: "Notes/Deep.md", trashed },
      }),
    );
    const said = useUi.getState().message;
    expect(said?.text).toMatch(/^Moved “Deep” to the Trash\. It's too large to undo here/);
    expect(said?.action).toBeUndefined();
    stop();
  });

  test("as the mock's host, deletes its own copy of what a popup deleted, so the Undo works here", async () => {
    const stop = await startNoteWindowSync();
    // The popup's page deleted the note in its own in-memory vault and says it closed for that.
    const theirs: Trashed = { deleted: ["Other.md"], proposed: [], operation: 41, failed: null };
    window.dispatchEvent(
      new CustomEvent("mock-host-note-window-closed", { detail: { path: "Other.md", trashed: theirs } }),
    );
    await expect(api.read("Other.md")).rejects.toMatchObject({ code: "not_found" });
    const said = useUi.getState().message;
    expect(said).toMatchObject({ text: "Moved “Other” to the Trash.", action: { label: "Undo" } });
    said?.action?.run();
    await vi.waitFor(() => expect(tabs()).toEqual(["Other.md"]));
    expect(await onDisk("Other.md")).toBe("# Other.md");
    // A window that closed for a file deleted elsewhere: nothing to delete here, nothing to undo.
    window.dispatchEvent(
      new CustomEvent("mock-host-note-window-closed", { detail: { path: "Plan.md", trashed: null } }),
    );
    expect(useUi.getState().message).toEqual({ tone: "info", text: "“Plan.md” was deleted, so its window closed." });
    expect(await onDisk("Plan.md")).toBe("# Plan.md");
    stop();
  });
});

describe("the page of a note window", () => {
  /** The events the page sends the main window, which a page opened alone has not. */
  let toMain: { name: string; detail: unknown }[];
  const heard = (event: Event) => toMain.push((event as CustomEvent).detail);

  beforeEach(() => {
    setWindowKindForTests("note");
    useVault.setState({ vault: null });
    at("/?window=note&path=Plan.md");
    toMain = [];
    window.addEventListener("mock-to-main", heard);
  });
  afterEach(() => window.removeEventListener("mock-to-main", heard));

  test("takes the open vault and shows its file", async () => {
    expect(await openNoteWindowSession()).toBe("Plan.md");
    expect(useVault.getState().vault).toMatchObject({ root: "/mock/vault", session: mockSession() });
    // The tree is listed: links and embeds in the note resolve against it.
    expect(useVault.getState().entries.map((e) => e.path)).toContain("Other.md");
    expect(tabs()).toEqual(["Plan.md"]);
    expect(ws().buffers["Plan.md"]).toMatchObject({ content: "# Plan.md", dirty: false });
  });

  test("has nothing to show without a file", async () => {
    at("/?window=note");
    expect(await openNoteWindowSession()).toBeNull();
    expect(tabs()).toEqual([]);
  });

  test("saves with the hash it read, like a tab", async () => {
    await openNoteWindowSession();
    const write = vi.spyOn(api, "write");
    const read = ws().buffers["Plan.md"].baseHash;
    ws().edit("Plan.md", "typed in the window");
    await ws().save("Plan.md");
    expect(write).toHaveBeenCalledWith("Plan.md", "typed in the window", read, mockSession().generation);
    expect(await onDisk("Plan.md")).toBe("typed in the window");
  });

  test("asks the main window for whatever else is opened, and for the commands it can't run", async () => {
    await openNoteWindowSession();
    await ws().open("Other.md");
    await api.runInMainWindow("switcher");
    expect(toMain).toEqual([
      { name: "open-in-main", detail: { session: mockSession(), path: "Other.md" } },
      { name: "menu-command", detail: "switcher" },
    ]);
    expect(tabs()).toEqual(["Plan.md"]);
    // Its own file, however it is spelled, is already here.
    expect(await api.showNote("plan.md")).toBe(false);
  });

  test("takes the vault's new activation when the main window reconnects it", async () => {
    await openNoteWindowSession();
    ws().edit("Plan.md", "typed while the disk was away");
    const before = mockSession().generation;
    // The main window opened the vault again: the same folder, a new activation.
    await inMainWindow(() => api.openVault("/mock/vault"));
    expect(mockSession().generation).not.toBe(before);
    await rejoinVault();
    expect(useVault.getState().vault?.session).toEqual(mockSession());
    // The unsaved change is saved under the new activation, which the old one could not name.
    expect(await onDisk("Plan.md")).toBe("typed while the disk was away");
    expect(ws().buffers["Plan.md"].dirty).toBe(false);
  });

  test("leaves another vault alone: the host closes the window", async () => {
    await openNoteWindowSession();
    const vault = useVault.getState().vault;
    await inMainWindow(() => api.openVault("/mock/other"));
    await rejoinVault();
    expect(useVault.getState().vault).toBe(vault);
  });

  test("closes after saving, with nothing to tell the main window", async () => {
    await openNoteWindowSession();
    const close = vi.spyOn(window, "close").mockImplementation(() => {});
    ws().edit("Plan.md", "the last words");
    await closeNoteWindow();
    expect(await onDisk("Plan.md")).toBe("the last words");
    expect(close).toHaveBeenCalledTimes(1);
    expect(toMain).toEqual([]);
  });

  test("tells the main window once that it closed with its file, though the page stays on screen", async () => {
    await openNoteWindowSession();
    // A page opened by its address is one the browser won't close: it stays, and goes on finding
    // its file missing (the watcher's echo, a save that fails).
    const close = vi.spyOn(window, "close").mockImplementation(() => {});
    await closeNoteWindow(true);
    await closeNoteWindow(true);
    await closeNoteWindow();
    expect(toMain).toEqual([
      { name: "note-window-closed", detail: { session: mockSession(), path: "Plan.md", trashed: null } },
    ]);
    expect(close).toHaveBeenCalledTimes(1);
  });

  test("deleting its note offers no Undo here: the window closes, and the main window gets the deletion", async () => {
    await openNoteWindowSession();
    const close = vi.spyOn(window, "close").mockImplementation(() => {});
    setWindowCloser((deleted) => void closeNoteWindow(deleted));
    vi.spyOn(useUi.getState(), "ask").mockResolvedValue(true);
    useUi.setState({ message: null });
    await deletePath("Plan.md", false);
    await vi.waitFor(() => expect(close).toHaveBeenCalledTimes(1));
    // The Undo belongs to the main window (`undo_operation` is refused here), so none is shown.
    expect(useUi.getState().message).toBeNull();
    expect(toMain).toEqual([
      {
        name: "note-window-closed",
        detail: {
          session: mockSession(),
          path: "Plan.md",
          trashed: { deleted: ["Plan.md"], proposed: [], operation: expect.any(Number), failed: null },
        },
      },
    ]);
    await expect(api.undoOperation(0)).rejects.toMatchObject({ code: "denied" });
  });

  test("stays open when the person keeps changes that can't be saved", async () => {
    await openNoteWindowSession();
    const close = vi.spyOn(window, "close").mockImplementation(() => {});
    vi.spyOn(api, "raiseWindow").mockResolvedValue(undefined);
    ws().edit("Plan.md", "mine");
    await mockInvoke("write_file", { path: "Plan.md", content: "theirs", expectedHash: null });
    const ask = vi.spyOn(useUi.getState(), "ask").mockResolvedValue(false);
    await closeNoteWindow();
    expect(ask).toHaveBeenCalledTimes(1);
    expect(close).not.toHaveBeenCalled();
    expect(await onDisk("Plan.md")).toBe("theirs");
    expect(ws().buffers["Plan.md"]).toMatchObject({ content: "mine", dirty: true });
  });

  describe("asked by the main window to save and close before the vault is left", () => {
    /** The page that opened this one: what it is sent, as the mock's host. */
    let main: { closed: boolean; focus(): void; dispatchEvent: ReturnType<typeof vi.fn> };
    const told = () =>
      main.dispatchEvent.mock.calls.map(([event]) => [(event as CustomEvent).type, (event as CustomEvent).detail]);
    const ask = () => window.dispatchEvent(new CustomEvent("mock-quit-requested", { detail: "window" }));
    let stop: () => void;

    beforeEach(async () => {
      main = { closed: false, focus: vi.fn(), dispatchEvent: vi.fn(() => true) };
      Object.defineProperty(window, "opener", { value: main, configurable: true });
      await openNoteWindowSession();
      stop = await startQuitGuard();
    });
    afterEach(() => {
      stop();
      Object.defineProperty(window, "opener", { value: null, configurable: true });
    });

    test("saves its note, says it is saving, and closes", async () => {
      const close = vi.spyOn(window, "close").mockImplementation(() => {});
      ws().edit("Plan.md", "saved on the way out");
      ask();
      await vi.waitFor(() => expect(close).toHaveBeenCalledTimes(1));
      expect(await onDisk("Plan.md")).toBe("saved on the way out");
      // No deadline closes it while it saves; nothing says it stayed.
      expect(told()).toEqual([["mock-host-note-window-holding", "Plan.md"]]);
    });

    test("stays open, and says so, when the person keeps changes that can't be saved", async () => {
      const close = vi.spyOn(window, "close").mockImplementation(() => {});
      vi.spyOn(window, "focus").mockImplementation(() => {});
      ws().edit("Plan.md", "mine");
      await mockInvoke("write_file", { path: "Plan.md", content: "theirs", expectedHash: null });
      const question = vi.spyOn(useUi.getState(), "ask").mockResolvedValue(false);
      ask();
      await vi.waitFor(() =>
        expect(told()).toEqual([
          ["mock-host-note-window-holding", "Plan.md"],
          ["mock-host-note-window-kept", "Plan.md"],
        ]),
      );
      expect(question).toHaveBeenCalledTimes(1);
      expect(close).not.toHaveBeenCalled();
      expect(ws().buffers["Plan.md"]).toMatchObject({ content: "mine", dirty: true });
    });

    test("closes when the person gives those changes up", async () => {
      const close = vi.spyOn(window, "close").mockImplementation(() => {});
      vi.spyOn(window, "focus").mockImplementation(() => {});
      ws().edit("Plan.md", "mine");
      await mockInvoke("write_file", { path: "Plan.md", content: "theirs", expectedHash: null });
      vi.spyOn(useUi.getState(), "ask").mockResolvedValue(true);
      ask();
      await vi.waitFor(() => expect(close).toHaveBeenCalledTimes(1));
      expect(told()).toEqual([["mock-host-note-window-holding", "Plan.md"]]);
      expect(await onDisk("Plan.md")).toBe("theirs");
    });
  });

  test("is not a main window: it opens no note window and closes none", async () => {
    expect(await api.noteWindowFile()).toEqual({ path: "Plan.md", moving: false });
    const focus = vi.spyOn(window, "focus").mockImplementation(() => {});
    await api.raiseWindow();
    expect(focus).toHaveBeenCalledTimes(1);
    // Opening a note window, closing them all and switching vaults are the main window's.
    await expect(api.closeNoteWindows(true)).rejects.toMatchObject({ code: "denied" });
    await expect(api.openNoteWindow("Other.md")).rejects.toMatchObject({ code: "denied" });
    await expect(api.openVault("/mock/other")).rejects.toMatchObject({ code: "denied" });
  });
});
