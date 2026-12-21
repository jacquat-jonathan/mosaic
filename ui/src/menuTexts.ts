// The macOS menu bar's texts (src-tauri/src/menu.rs), in the interface language. Only the main window
// sends them (App.tsx): a note window reloads into the same language, and may not set them.

import { api } from "./ipc/api";
import type { MENU_TEXTS } from "./ipc/bindings";
import { msgc, t, type MessageKey } from "./i18n";

/**
 * Every text of the menu bar, by id (`MENU_TEXTS`, from src-tauri/src/menu.rs, holds them in English):
 * the main window sends them in the interface language, and the host shows and keeps them. `{name}` is
 * the app's name, filled in by the host.
 */
export const MENU_TEXT_KEYS: Readonly<Record<(typeof MENU_TEXTS)[number][0], MessageKey>> = {
  "native-about": msgc("menu", "About {name}"),
  settings: msgc("menu", "Settings…"),
  "check-updates": msgc("menu", "Check for Updates…"),
  "native-services": msgc("menu", "Services"),
  "native-hide": msgc("menu", "Hide {name}"),
  "native-hide-others": msgc("menu", "Hide Others"),
  "native-show-all": msgc("menu", "Show All"),
  quit: msgc("menu", "Quit Mosaic"),
  "menu-file": msgc("menu", "File"),
  "new-note": msgc("menu", "New Note"),
  "new-folder": msgc("menu", "New Folder"),
  "daily-note": msgc("menu", "Open Today’s Daily Note"),
  "quick-capture": msgc("menu", "Quick Capture…"),
  switcher: msgc("menu", "Quick Open…"),
  "open-vault": msgc("menu", "Open Vault…"),
  "create-vault": msgc("menu", "Create Vault…"),
  save: msgc("menu", "Save"),
  "export-html": msgc("menu", "Export as HTML…"),
  "export-pdf": msgc("menu", "Export as PDF…"),
  "export-confluence": msgc("menu", "Export for Confluence…"),
  "open-in-new-window": msgc("menu", "Open in New Window"),
  "close-tab": msgc("menu", "Close Tab"),
  "close-window": msgc("menu", "Close Window"),
  "menu-edit": msgc("menu", "Edit"),
  "native-undo": msgc("menu", "Undo"),
  "native-redo": msgc("menu", "Redo"),
  "native-cut": msgc("menu", "Cut"),
  "native-copy": msgc("menu", "Copy"),
  "native-paste": msgc("menu", "Paste"),
  "native-select-all": msgc("menu", "Select All"),
  search: msgc("menu", "Search in All Files…"),
  "menu-view": msgc("menu", "View"),
  "destination-notes": msgc("menu", "Files"),
  "destination-find": msgc("menu", "Find"),
  "destination-ai": msgc("menu", "AI"),
  "open-board": msgc("menu", "Board"),
  "open-todo": msgc("menu", "To-do List"),
  calendar: msgc("menu", "Calendar"),
  graph: msgc("menu", "Graph View"),
  chat: msgc("menu", "Chat with Claude"),
  palette: msgc("menu", "Command Palette…"),
  "toggle-left": msgc("menu", "Toggle Sidebar"),
  "toggle-right": msgc("menu", "Toggle Context Panel"),
  "split-right": msgc("menu", "Split Right"),
  "split-down": msgc("menu", "Split Down"),
  "zoom-in": msgc("menu", "Zoom In"),
  "zoom-out": msgc("menu", "Zoom Out"),
  "zoom-reset": msgc("menu", "Actual Size"),
  "turn-off-custom-css": msgc("menu", "Turn Off Custom CSS"),
  "native-fullscreen": msgc("menu", "Enter Full Screen"),
  "menu-window": msgc("menu", "Window"),
  "native-minimize": msgc("menu", "Minimize"),
  "native-zoom": msgc("menu", "Zoom"),
  "native-bring-all-to-front": msgc("menu", "Bring All to Front"),
  "menu-help": msgc("menu", "Help"),
  feedback: msgc("menu", "Send Feedback…"),
  shortcuts: msgc("menu", "Keyboard Shortcuts"),
  "open-github": msgc("menu", "Mosaic on GitHub"),
};

/** The menu bar's texts in the interface language, by id. */
export const menuTexts = (): Record<string, string> =>
  Object.fromEntries(Object.entries(MENU_TEXT_KEYS).map(([id, key]) => [id, t(key)]));

/**
 * Gives the menu bar its texts (the main window, once it starts: a language change reloads it). A
 * refusal leaves the menu as it is, in the texts it already has.
 */
export function sendMenuTexts(send: (texts: Record<string, string>) => Promise<unknown> = api.setMenuTexts) {
  return send(menuTexts()).then(
    () => true,
    () => false,
  );
}
