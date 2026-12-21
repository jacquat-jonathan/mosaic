// What each command of the registry (commands.ts) does in a note's own window, which shows one file
// and has no tabs, sidebars or views of its own. Every command is placed here deliberately
// (noteWindowCommands.test.ts fails for one that isn't): the palette, the keyboard shortcuts and the
// menu bar of a note window all follow this table.

import type { Command } from "./commands";
import { api } from "./ipc/api";

/**
 * - `here`: runs in the note window, on its note.
 * - `main`: needs the whole workspace (tabs, sidebars, dialogs of the main window): the main window
 *   comes to the front and runs it.
 * - `off`: has nothing to act on in a note window; not listed, its shortcut ignored, its menu item
 *   dimmed.
 */
export type Place = "here" | "main" | "off";

const PLACES: Record<string, Place> = {
  // The palette lists what this table leaves available.
  palette: "here",
  // Finding and making notes happen in the main window, where they open.
  switcher: "main",
  search: "main",
  // Replace is part of the search panel, in the main window's sidebar.
  "replace-in-vault": "main",
  "new-note": "main",
  "new-folder": "main",
  calendar: "main",
  graph: "main",
  // About this note; the graph itself is a view, so it opens in the main window.
  "local-graph": "here",
  chat: "main",
  // Properties and similar notes are edited and listed in the context panel, which this window
  // doesn't have.
  "add-property": "off",
  "similar-notes": "off",
  "daily-note": "main",
  // The quick capture window is its own window, from anywhere.
  "quick-capture": "here",
  "export-html": "here",
  "export-pdf": "here",
  "copy-confluence": "here",
  "export-confluence": "here",
  // Workflows are started, watched and reported on in the main window.
  "run-workflow-note": "off",
  "run-workflow-selection": "off",
  // The new note opens in the main window; the selection leaves this one.
  "move-to-new-note": "here",
  "add-ai-note": "here",
  "file-history": "here",
  save: "here",
  // The window's one tab: it saves, then the window closes.
  "close-tab": "here",
  "open-in-new-window": "off",
  "pin-tab": "off",
  "split-right": "off",
  "split-down": "off",
  "toggle-left": "off",
  "toggle-right": "off",
  "epic-canvas": "main",
  "create-workflow": "main",
  "workflow-gallery": "main",
  // The window follows its file to the new folder.
  "move-file": "here",
  "show-files": "main",
  "show-bookmarks": "main",
  "show-tags": "main",
  // The rename dialog belongs to the main window, like the tag list it comes from.
  "rename-tag": "main",
  bookmark: "here",
  // Both work in the file tree; renaming or revealing this file is done from the main window.
  reveal: "off",
  rename: "off",
  // The window closes with its file.
  delete: "here",
  "open-vault": "main",
  "create-vault": "main",
  settings: "main",
  // Preferences are shared: every window follows.
  "zoom-in": "here",
  "zoom-out": "here",
  "zoom-reset": "here",
  "turn-off-custom-css": "here",
  "feature-tour": "main",
  feedback: "main",
  "check-updates": "main",
  "release-notes": "main",
  shortcuts: "main",
  "connect-ai": "main",
};

/** Commands made from a list (a kind of file, a destination, a view): all open in the main window. */
const MAIN_FAMILIES = ["new-", "destination-", "open-"];

/** The ids `PLACES` names, for the test that none is stale. */
export const placedCommands = () => Object.keys(PLACES);

/** Where a command runs in a note window; undefined for one nobody has placed. */
export function placeOf(id: string): Place | undefined {
  return PLACES[id] ?? (MAIN_FAMILIES.some((family) => id.startsWith(family)) ? "main" : undefined);
}

/** The registry as a note window runs it. A command nobody placed is off. */
export function forNoteWindow(all: Command[]): Command[] {
  return all.map((command) => {
    const place = placeOf(command.id);
    if (place === "here") return command;
    if (place === "main") return { ...command, run: () => void api.runInMainWindow(command.id).catch(() => {}) };
    return { ...command, when: () => false };
  });
}
