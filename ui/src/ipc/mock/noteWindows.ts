// The mock's note windows (src-tauri/src/note_windows.rs in the app). In a browser a note window is a
// popup of the same page, `?window=note&path=…`, and the page that opened it plays the main window.
// Every page has its own in-memory vault, so what one window saves doesn't reach another: only the
// app, where every window reads the same folder, shows that.

import type { commands } from "../bindings";
import { mockSession } from "./events";
import { checkGeneration, err, files } from "./files";
import { cmds } from "./registry";
import { DEFAULT_ROOT, M } from "./state";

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

/** This page as a note window: its file. Null in the main window. */
function ownPath(): string | null {
  const asked = new URLSearchParams(window.location.search);
  return asked.get("window") === "note" ? asked.get("path") : null;
}

/** The page that opened this note window, if it is still there. */
function mainWindow(): Window | null {
  const main = window.opener as Window | null;
  return main && !main.closed ? main : null;
}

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
    toMain("menu-command", command);
  },
  closeNoteWindow: async (deleted) => {
    const own = ownPath();
    if (own === null) return;
    if (deleted) toMain("note-window-closed", { session: mockSession(), path: own });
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
