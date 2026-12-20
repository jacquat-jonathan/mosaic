// A note in a window of its own (src-tauri/src/note_windows.rs). The same page is loaded in every
// window of the app; this says which one it is, and holds the little the stores need to know about
// note windows without importing the views.
//
// In the main window: the files that have a window of their own, as the host reports them, so that
// opening one of them brings its window to the front instead of opening a tab.
//
// In a note window: how the window closes (the view installs it: save, then ask the host).

import { create } from "zustand";

export type WindowKind = "main" | "capture" | "note";

function detect(): WindowKind {
  if (typeof window === "undefined") return "main";
  const marks = window as { __MOSAIC_CAPTURE__?: boolean; __MOSAIC_NOTE__?: boolean };
  // The host marks its windows; in a browser (the mock), `?window=` chooses. A `window` without a
  // location is no browser page either (a test's stand-in for `window`, under which the mock can
  // load): like no `window` at all, it is the main window. Every web view has a location, so this
  // changes nothing in the app.
  const location = (window as { location?: Location }).location;
  const asked = new URLSearchParams(location?.search ?? "").get("window");
  if (marks.__MOSAIC_CAPTURE__ || asked === "capture") return "capture";
  if (marks.__MOSAIC_NOTE__ || asked === "note") return "note";
  return "main";
}

let kind: WindowKind = detect();

/** Which window this page is. */
export const windowKind = () => kind;
/** Whether this page is a note in a window of its own: one file, no tabs, no sidebars. */
export const isNoteWindow = () => kind === "note";

/** Tests play a window of another kind without loading the page again. */
export function setWindowKindForTests(next: WindowKind) {
  kind = next;
}

/** Main window: the files shown in windows of their own. */
export const useNoteWindows = create<{ paths: string[] }>(() => ({ paths: [] }));

let closer: ((deleted: boolean) => void) | null = null;

/** Note window: installs what closing the window does. */
export function setWindowCloser(close: ((deleted: boolean) => void) | null) {
  closer = close;
}

/** Note window: closes it, as closing its tab would. `deleted`: because its file is gone. */
export function closeThisWindow(deleted = false) {
  closer?.(deleted);
}
