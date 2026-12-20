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
}

/** This page as the main window: each file in a window of its own, as the vault spells it. */
const opened = new Map<string, NoteWindow>();
let watching: ReturnType<typeof setInterval> | undefined;
let made = 0;

/** How often the main page looks for popups the person closed. */
export const NOTE_WINDOW_WATCH_MS = 250;

/** Where this page's note went, if its own window moved it: the address still names the old path. */
let moved: { address: string; path: string } | null = null;

/** This page as a note window: its file. Null in the main window. */
function ownPath(): string | null {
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
if (typeof window !== "undefined")
  window.addEventListener("mock-note-window-moved", (event) => {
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
if (typeof window !== "undefined")
  window.addEventListener("mock-host-note-window-closed", (event) => {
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
}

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
    if (own === null) return;
    if (deleted) {
      const closed = { session: mockSession(), path: own, trashed: trashedOwn };
      trashedOwn = null;
      // With a main page behind it, that page plays the host for its own copy of the vault.
      toMain(mainWindow() ? "host-note-window-closed" : "note-window-closed", closed);
    }
    window.close();
  },
  // The app asks each window to save first and waits for its answer. Here every popup has its own
  // vault, so there is nothing of this page's vault to save: they just close.
  closeNoteWindows: async () => {
    const had = opened.size;
    for (const popup of opened.values()) popup.close();
    resetNoteWindows();
    if (had) changed();
    return { open: 0, kept: false };
  },
  raiseWindow: async () => {
    window.focus();
  },
} satisfies Partial<typeof commands>;
