// The macOS menu bar (src-tauri/src/menu.rs) is made of registry commands: choosing an item runs the
// command here, and the menu shows the shortcut that applies (Settings › Shortcuts can change it) and
// dims what can't run now.

import { commands, keysFor, TURN_OFF_CUSTOM_CSS, type Keys } from "./commands";
import { api, onMenuCommand } from "./ipc/api";
import { MENU_COMMANDS, type MENU_TEXTS, type MenuItemSync } from "./ipc/bindings";
import { msgc, t, type MessageKey } from "./i18n";
import { useSettings } from "./state/settings";
import { modalOpen } from "./state/ui";
import { useVault } from "./state/vault";
import { useVaultPreferences } from "./state/vaultPreferences";
import { useWorkspace } from "./state/workspace";
import type { Buffer } from "./state/buffers";

/** What the menu can run on the Welcome screen, before a vault is open. */
const WITHOUT_VAULT = new Set(["open-vault", "create-vault", "zoom-in", "zoom-out", "zoom-reset", TURN_OFF_CUSTOM_CSS]);

/**
 * The menu accelerator for a shortcut, e.g. "Alt+Shift+Cmd+KeyN". Only ⌘ shortcuts: the menu would take
 * any other key from what the user types.
 */
export function menuAccelerator(keys: Keys | undefined): string | null {
  if (!keys?.meta) return null;
  return [keys.alt && "Alt", keys.shift && "Shift", "Cmd", keys.code].filter(Boolean).join("+");
}

function runnable(id: string) {
  const command = commands().find((c) => c.id === id);
  if (!command) return null;
  if (!useVault.getState().vault && !WITHOUT_VAULT.has(id)) return null;
  return (command.when?.() ?? true) ? command : null;
}

/** Runs a chosen menu item's command, if it can run now (the same checks as its keyboard shortcut). */
export function runMenuCommand(id: string) {
  // A menu accelerator pressed under a dialog would act on the window behind it.
  const command = runnable(id);
  // Turning custom CSS off is the way out of a stylesheet that broke the page, dialogs included.
  if (command && !(modalOpen() && !command.global && id !== TURN_OFF_CUSTOM_CSS)) command.run();
}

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

/** Each menu command's shortcut and whether it can run now. */
export function menuItems(): MenuItemSync[] {
  return MENU_COMMANDS.map((id) => {
    const command = commands().find((c) => c.id === id);
    return {
      id,
      accelerator: menuAccelerator(command && keysFor(command)),
      enabled: runnable(id) !== null,
    };
  });
}

/**
 * Runs chosen menu items and keeps the menu in step with shortcuts and what can run. In the browser
 * there's no menu: the mock ignores the updates and `mock-menu-command` window events stand in for
 * choosing an item.
 */
/** A buffer's state as menu commands see it, without its text (cached per buffers object). */
const states = new WeakMap<object, string>();
function bufferStates(s: { buffers: Record<string, Buffer> }): string {
  let out = states.get(s.buffers);
  if (out === undefined) {
    out = JSON.stringify(
      Object.values(s.buffers).map((b) => [b.path, b.kind, b.dirty, !!b.conflict, b.deleted, !!b.error, !!b.readOnly]),
    );
    states.set(s.buffers, out);
  }
  return out;
}

export function startMenu(send: (items: MenuItemSync[]) => Promise<unknown> = api.syncMenu): Promise<() => void> {
  let sent = "";
  const sync = () => {
    const items = menuItems();
    const json = JSON.stringify(items);
    if (json === sent) return;
    sent = json;
    send(items).catch(() => {
      sent = ""; // try again on the next change
    });
  };
  sync();
  const stops = [
    useSettings.subscribe(sync),
    useVault.subscribe(sync),
    // Not on every keystroke: only what commands' availability can depend on (tabs, focus, a buffer's
    // state), never a buffer's text.
    useWorkspace.subscribe((next, prev) => {
      if (
        next.panes !== prev.panes ||
        next.focused !== prev.focused ||
        next.direction !== prev.direction ||
        bufferStates(next) !== bufferStates(prev)
      )
        sync();
    }),
    useVaultPreferences.subscribe(sync),
  ];
  return onMenuCommand(runMenuCommand).then((off) => () => {
    off();
    for (const stop of stops) stop();
  });
}
