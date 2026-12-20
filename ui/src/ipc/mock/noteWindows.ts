// The mock's note windows (src-tauri/src/note_windows.rs in the app). In a browser a note window is a
// popup of the same page, `?window=note&path=…`, and the page that opened it plays the main window.
// Every page has its own in-memory vault, so what one window saves doesn't reach another: only the
// app, where every window reads the same folder, shows that.

import {
  type commands,
  type Trashed,
  NOTE_WINDOW_MAIN_COMMANDS,
  NOTE_WINDOW_MAIN_EXCEPT,
  NOTE_WINDOW_MAIN_FAMILIES,
} from "../bindings";
import { mockSession } from "./events";
import { checkGeneration, err, files } from "./files";
import { cmds } from "./registry";
import { DEFAULT_ROOT, M } from "./state";
import { mockTrash } from "./trash";

interface NoteWindow {
  readonly closed: boolean;
  focus(): void;
  close(): void;
  /** A real popup takes events; what a test puts in its place may not. */
  dispatchEvent?(event: Event): boolean;
}

/** This page as the main window: each file in a window of its own, as the vault spells it. */
const opened = new Map<string, NoteWindow>();
let watching: ReturnType<typeof setInterval> | undefined;
let made = 0;

/** How often the main page looks for popups the person closed. */
export const NOTE_WINDOW_WATCH_MS = 250;
/** How long a popup asked to save and close has to say that it is saving, before it is closed
 *  anyway (the host's deadline, `ANSWER_WITHIN` in quit.rs). */
export const NOTE_WINDOW_CLOSE_MS = 3000;

/** This page as the main window, closing every note window for a vault switch: the popups that
 *  were asked and have until their deadline to answer, and whether one kept its changes. */
const asked = new Map<NoteWindow, ReturnType<typeof setTimeout> | null>();
let kept = false;
/** This page as a note window: the host closed it, so it sends nothing more. */
let closedOwn = false;

function forgetAsked() {
  for (const deadline of asked.values()) if (deadline) clearTimeout(deadline);
  asked.clear();
}

/** The popup that shows `path`, if this page opened one. */
function popupOf(path: string): NoteWindow | undefined {
  return opened.get(files.storedKey(path) ?? path);
}

/** The page this mock runs in, to listen to what its popups and tests send. None in Node, and none
 *  under a test's stand-in for `window` that takes no listeners (board.test.ts installs one before
 *  the mock has loaded): nothing can send these events there. Every web view takes listeners, so
 *  this changes nothing in a browser. */
const page = typeof window !== "undefined" && typeof window.addEventListener === "function" ? window : null;

// What a popup's page tells the host when it is asked to save and close (`hold_quit`,
// `finish_quit`): here it tells the page that opened it, which plays the host.
if (page) {
  // It is saving: no deadline closes it under the question it may be showing.
  page.addEventListener("mock-host-note-window-holding", (event) => {
    const popup = popupOf((event as CustomEvent<string>).detail);
    const deadline = popup && asked.get(popup);
    if (popup && deadline) {
      clearTimeout(deadline);
      asked.set(popup, null);
    }
  });
  // The person kept its unsaved changes: it stays open, and so does the vault.
  page.addEventListener("mock-host-note-window-kept", (event) => {
    const popup = popupOf((event as CustomEvent<string>).detail);
    if (!popup || !asked.has(popup)) return;
    kept = true;
    forgetAsked();
  });
}

/** Where this page's note went, if its own window moved it: the address still names the old path. */
let moved: { address: string; path: string } | null = null;

/** This page as a note window: its file. Null in the main window. */
function ownPath(): string | null {
  // Outside a browser (a test of the mock alone) there is no window of any kind.
  if (typeof window === "undefined") return null;
  const asked = new URLSearchParams(window.location.search);
  if (asked.get("window") !== "note") return null;
  return moved?.address === window.location.search ? moved.path : asked.get("path");
}

/** The note this page's window shows, which is the one file it may change (./surface.ts). */
export const ownedNote = ownPath;

/** This note window renamed or moved `from` to `to`: if that was its note, it shows `to` now. */
export function noteWindowMoved(from: string, to: string) {
  const own = ownPath();
  if (own === null) return;
  const stored = (path: string) => files.storedKey(path) ?? path;
  if (stored(own) === stored(from) || own === from) moved = { address: window.location.search, path: to };
  else if (own.startsWith(`${from}/`))
    moved = { address: window.location.search, path: `${to}${own.slice(from.length)}` };
}

/** What this note window's own deletion of its note did (the host's `Registry::trashed`). */
let trashedOwn: Trashed | null = null;

/** This page moved something to the Trash: kept when it is a note window and that was its note. */
export function noteWindowTrashed(trashed: Trashed) {
  const own = ownPath();
  if (own !== null && trashed.deleted.includes(files.storedKey(own) ?? own)) trashedOwn = trashed;
}

// In the app the host's registry has followed a move before it tells the window
// (`note-window-moved`). Here whoever plays the host sends that event to the page (a test, or
// this mock): the mock's idea of the window's note follows it.
if (page)
  page.addEventListener("mock-note-window-moved", (event) => {
    const [from, to] = (event as CustomEvent<[string, string]>).detail;
    noteWindowMoved(from, to);
  });

/** The page that opened this note window, if it is still there. */
function mainWindow(): Window | null {
  const main = window.opener as Window | null;
  return main && !main.closed ? main : null;
}

// In the app every window deletes in the one vault. Here the popup deleted in its own copy, so
// the page that plays the main window deletes the note in its copy too when the popup says it
// closed for that, and hands its interface what its own deletion did: the Undo offered there
// then has something to bring back.
if (page)
  page.addEventListener("mock-host-note-window-closed", (event) => {
    const { path, trashed } = (event as CustomEvent<{ path: string; trashed: Trashed | null }>).detail;
    let here: Trashed | null = null;
    if (trashed && M.opened && files.storedKey(path) !== undefined) {
      try {
        here = mockTrash([path]);
      } catch {
        // Not there to delete in this page's copy: said without an Undo.
      }
    }
    window.dispatchEvent(
      new CustomEvent("mock-note-window-closed", { detail: { session: mockSession(), path, trashed: here } }),
    );
  });

/** Sends the main window an event the host would send it. Opened on its own (a test, a pasted
 *  address), a note page has no main window: the event is dispatched here as `mock-to-main`. */
function toMain(name: string, detail: unknown) {
  const main = mainWindow();
  if (main) {
    main.dispatchEvent(new CustomEvent(`mock-${name}`, { detail }));
    main.focus();
  } else window.dispatchEvent(new CustomEvent("mock-to-main", { detail: { name, detail } }));
}

function changed() {
  window.dispatchEvent(
    new CustomEvent("mock-note-windows-changed", { detail: { session: mockSession(), paths: [...opened.keys()] } }),
  );
}

function stopWatching() {
  clearInterval(watching);
  watching = undefined;
}

/** A popup closed with the browser's own button leaves the registry, as a destroyed window does. */
function watch() {
  if (watching) return;
  watching = setInterval(() => {
    let gone = false;
    for (const [path, popup] of opened) {
      if (!popup.closed) continue;
      opened.delete(path);
      gone = true;
    }
    if (!opened.size) stopWatching();
    if (gone) changed();
  }, NOTE_WINDOW_WATCH_MS);
}

/** Forgets every note window (a new mock vault). */
export function resetNoteWindows() {
  stopWatching();
  opened.clear();
  moved = null;
  trashedOwn = null;
  forgetAsked();
  kept = false;
  closedOwn = false;
}

/** As the host's quit gate, for the one request the mock knows: a note window asked to save and
 *  close before the vault is left. A main page has nobody to answer. */
export const noteWindowQuitCommands = {
  holdQuit: async () => {
    const own = ownPath();
    if (own !== null && !closedOwn)
      mainWindow()?.dispatchEvent(new CustomEvent("mock-host-note-window-holding", { detail: own }));
  },
  finishQuit: async (proceed) => {
    const own = ownPath();
    if (own === null || closedOwn) return;
    if (!proceed) {
      mainWindow()?.dispatchEvent(new CustomEvent("mock-host-note-window-kept", { detail: own }));
      return;
    }
    // Saved, or its changes knowingly dropped: the host closes the window.
    closedOwn = true;
    window.close();
  },
} satisfies Partial<typeof commands>;

export const noteWindowCommands = {
  openNoteWindow: async (path, generation) => {
    checkGeneration(generation);
    const stored = files.storedKey(path);
    if (stored === undefined) throw err("not_found", `not found: ${path}`);
    const existing = opened.get(stored);
    if (existing) existing.focus();
    else {
      const address = `${window.location.pathname}?window=note&path=${encodeURIComponent(stored)}`;
      const popup = window.open(address, `mosaic-note-${++made}`, "popup,width=820,height=720");
      if (!popup) throw err("invalid", "The window couldn't be opened: the browser blocked it.");
      opened.set(stored, popup);
      watch();
      changed();
    }
    return [...opened.keys()];
  },
  noteWindowPath: async () => {
    const own = ownPath();
    // In the app the main window opened the vault before this window existed. A page has its own
    // mock, so it opens the vault itself.
    if (own !== null && !M.opened) await cmds().openVault(DEFAULT_ROOT);
    // Every page has its own vault: no other window can be moving this one's file.
    return { path: own, moving: false };
  },
  showNote: async (path, generation) => {
    checkGeneration(generation);
    const stored = files.storedKey(path) ?? path;
    const own = ownPath();
    if (own !== null) {
      if (stored === (files.storedKey(own) ?? own)) return false;
      toMain("open-in-main", { session: mockSession(), path });
      return true;
    }
    const popup = opened.get(stored);
    if (!popup || popup.closed) return false;
    popup.focus();
    return true;
  },
  runInMainWindow: async (command) => {
    // As the host: only a note window asks, and only for the commands placed in the main window.
    if (ownPath() === null) throw err("denied", "not allowed: only a note window hands a command to the main window");
    const plain = (rest: string) => rest.length > 0 && rest.length <= 64 && /^[a-z0-9._-]+$/.test(rest);
    const allowed =
      !(NOTE_WINDOW_MAIN_EXCEPT as readonly string[]).includes(command) &&
      ((NOTE_WINDOW_MAIN_COMMANDS as readonly string[]).includes(command) ||
        NOTE_WINDOW_MAIN_FAMILIES.some((family) => command.startsWith(family) && plain(command.slice(family.length))));
    if (!allowed) throw err("denied", `not allowed: ${command} is not a command a note window runs in the main window`);
    toMain("menu-command", command);
    return null;
  },
  closeNoteWindow: async (deleted) => {
    const own = ownPath();
    // Once: in the app the window is gone after this. A page the browser won't close (one that
    // was opened by its address, not by another page) stays on screen and must not report its
    // deleted file again when the watcher's echo finds it missing.
    if (own === null || closedOwn) return;
    closedOwn = true;
    if (deleted) {
      const closed = { session: mockSession(), path: own, trashed: trashedOwn };
      trashedOwn = null;
      // With a main page behind it, that page plays the host for its own copy of the vault.
      toMain(mainWindow() ? "host-note-window-closed" : "note-window-closed", closed);
    }
    window.close();
  },
  // As the host's `close_note_windows`: with `start`, every note window is asked to save and
  // close (the `quit-requested` its page answers like the app's does), and each call says how many
  // are still open and whether one kept its unsaved changes. A popup that can't be asked (it
  // isn't a page of this app) is closed at once; one that doesn't say it is saving is closed at
  // the deadline.
  closeNoteWindows: async (start) => {
    const had = opened.size;
    const told = new Set<NoteWindow>();
    if (start) {
      forgetAsked();
      kept = false;
      for (const popup of opened.values()) {
        if (popup.closed) continue;
        if (typeof popup.dispatchEvent !== "function") {
          popup.close();
          told.add(popup);
          continue;
        }
        asked.set(
          popup,
          setTimeout(() => popup.close(), NOTE_WINDOW_CLOSE_MS),
        );
        popup.dispatchEvent(new CustomEvent("mock-quit-requested", { detail: "window" }));
      }
    }
    // What has closed leaves the list; a popup that is still deciding, or was kept, stays in it.
    for (const [path, popup] of opened) {
      if (!popup.closed && !told.has(popup)) continue;
      opened.delete(path);
      const deadline = asked.get(popup);
      if (deadline) clearTimeout(deadline);
      asked.delete(popup);
    }
    if (!opened.size) stopWatching();
    if (had !== opened.size) changed();
    return { open: opened.size, kept };
  },
  raiseWindow: async () => {
    window.focus();
  },
} satisfies Partial<typeof commands>;
