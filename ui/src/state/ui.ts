// Transient UI: context menu, confirm dialog, toasts. In-app dialogs only — native alert/confirm block
// the webview.

import type { ReactNode } from "react";
import { create } from "zustand";
import { useWorkspace } from "./workspace";
import { useChat } from "./chat";
import { noteSelection } from "../editor/noteViews";
import { isSpecialTab, viewPath } from "../views/specialTabs";
import { vaultOperation } from "./vaultSession";
import { errorMessage } from "../ipc/types";
import { prefs as appPrefs } from "./settings";
import { isNoteWindow } from "../noteWindow";

export interface MenuItem {
  label: string;
  action?: () => void;
  danger?: boolean;
  separator?: boolean;
  shortcut?: string;
  /** Shows a submenu on hover instead of running an action. */
  children?: MenuItem[];
  checked?: boolean;
  disabled?: boolean;
  /** Small grey text under the label (e.g. a folder path). */
  detail?: string;
  /** A picture before the label: an icon, or a colour swatch. Decorative; the label names the item. */
  icon?: ReactNode;
}

export interface PickerItem {
  id: string;
  label: string;
  /** The label in English, when it is shown in another language: typing the English finds it too. */
  english?: string;
  detail?: string;
  shortcut?: string;
  /** Items of the same group are listed together under this heading while nothing is typed. */
  group?: string;
  /** The picker's `remove` applies to it. */
  removable?: boolean;
}

/** A fuzzy-filtered list in a modal: the command palette, "Move to…" and similar. */
export interface Picker {
  /** The dialog's title (and the search field's label); the placeholder when absent. */
  title?: string;
  placeholder: string;
  items: PickerItem[];
  onPick(item: PickerItem): void;
  /** Hint line at the bottom. */
  hint?: string;
  /** Removes a `removable` item: a button on its row, and ⌘⌫ on the selected one. The picker closes first. */
  remove?: { label(item: PickerItem): string; run(item: PickerItem): void };
}

interface Prompt {
  title: string;
  value: string;
  placeholder?: string;
  resolve(value: string | null): void;
}

interface Confirm {
  title: string;
  body: string;
  confirmLabel: string;
  danger?: boolean;
  /** The label of the button that answers no ("Cancel" when unset). */
  cancelLabel?: string;
  /** Focus starts on the no button, so Return keeps what the person has. */
  cancelByDefault?: boolean;
  resolve(ok: boolean): void;
}

/** A short message with at most one action. It closes by itself and never takes focus. */
/** Whether a modal layer (a confirmation, a question, any modal dialog) is open over the window. */
export function modalOpen(): boolean {
  const { confirm, prompt } = useUi.getState();
  return !!confirm || !!prompt || (typeof document !== "undefined" && !!document.querySelector('[aria-modal="true"]'));
}

export interface StatusMessage {
  text: string;
  tone: "info" | "error";
  action?: { label: string; run(): void };
}

export type SettingsSection =
  | "appearance"
  | "editor"
  | "vault"
  | "templates"
  | "calendar"
  | "accounts"
  | "workspace"
  | "ai"
  | "shortcuts"
  | "about";

export type SidebarTab = "files" | "search" | "tags" | "bookmarks" | "activity";

/** The left bar's sidebars, and the Board's list of saved views, which its rail button shows. (Plan, which
 *  only listed the Board, To-do list and Calendar, became those views' own buttons in 1.1.) */
export type Destination = "notes" | "find" | "ai" | "board";

export const SIDEBAR_DEFAULT = 260;
export const RIGHT_DEFAULT = 280;
export const PANEL_MIN = 180;
export const PANEL_MAX = 560;
const PREFS_KEY = "mosaic:ui";

interface Prefs {
  destination: Destination;
  aiSection: "chats" | "automations";
  sidebarWidth: number;
  rightWidth: number;
  leftSidebar: boolean;
  rightPanel: boolean;
}

export const clampPanel = (w: number) => Math.round(Math.max(PANEL_MIN, Math.min(PANEL_MAX, w)));

function loadPrefs(): Prefs {
  const defaults = appPrefs();
  const d: Prefs = {
    destination: "notes",
    aiSection: "chats",
    sidebarWidth: defaults.sidebarWidth,
    rightWidth: defaults.contextWidth,
    leftSidebar: defaults.sidebarVisible,
    rightPanel: defaults.contextVisible,
  };
  try {
    const saved = JSON.parse(localStorage.getItem(PREFS_KEY) ?? "null") as Partial<Prefs> | null;
    if (!saved) return d;
    return {
      destination: ["notes", "find", "ai", "board"].includes(saved.destination ?? "")
        ? saved.destination!
        : d.destination,
      aiSection: saved.aiSection === "automations" ? "automations" : "chats",
      sidebarWidth: typeof saved.sidebarWidth === "number" ? clampPanel(saved.sidebarWidth) : d.sidebarWidth,
      rightWidth: typeof saved.rightWidth === "number" ? clampPanel(saved.rightWidth) : d.rightWidth,
      leftSidebar: saved.leftSidebar ?? d.leftSidebar,
      rightPanel: saved.rightPanel ?? d.rightPanel,
    };
  } catch {
    return d;
  }
}

interface UiState {
  newNote: { dir: string; root: string; name: string; newTab: boolean } | null;
  destination: Destination;
  selectDestination(destination: Destination): void;
  openView(kind: string, id?: string): void;
  aiSection: "chats" | "automations";
  setAiSection(section: "chats" | "automations"): void;
  sidebarTab: SidebarTab;
  searchQuery: string;
  /** Bumped to focus the search box. */
  searchFocus: number;
  switcher: boolean;
  /** Open Settings section, or null when Settings is closed. */
  settings: SettingsSection | null;
  openSettings(section?: SettingsSection): void;
  closeSettings(): void;
  /** The file whose history is shown (and the version to select), or null. */
  history: { path: string; focus?: number } | null;
  openHistory(path: string, focus?: number): void;
  closeHistory(): void;
  showChat(): void;
  rightPanel: boolean;
  leftSidebar: boolean;
  sidebarWidth: number;
  rightWidth: number;
  setSidebarWidth(w: number): void;
  setRightWidth(w: number): void;
  toggleLeftSidebar(): void;
  picker: Picker | null;
  openPicker(p: Picker): void;
  closePicker(): void;
  setSidebarTab(tab: SidebarTab): void;
  setSearchQuery(q: string): void;
  showSearch(q?: string): void;
  setSwitcher(open: boolean): void;
  toggleRightPanel(): void;
  menu: { x: number; y: number; items: MenuItem[]; trigger?: Element } | null;
  confirm: Confirm | null;
  prompt: Prompt | null;
  askText(opts: Omit<Prompt, "resolve">): Promise<string | null>;
  answerText(value: string | null): void;
  /** Opens the menu. With the button that opened it as `trigger`, the same button closes it again. */
  showMenu(x: number, y: number, items: MenuItem[], trigger?: Element): void;
  hideMenu(): void;
  ask(opts: Omit<Confirm, "resolve">): Promise<boolean>;
  answer(ok: boolean): void;
  message: StatusMessage | null;
  /** Bumped for each message, so the same text twice is announced twice. */
  messageCount: number;
  /** Shows a message in place of the current one. */
  showMessage(message: StatusMessage): void;
  hideMessage(): void;
}

const prefs = loadPrefs();

export const useUi = create<UiState>((set, get) => ({
  newNote: null,
  destination: prefs.destination,
  selectDestination: (destination) =>
    set((s) => ({ destination, leftSidebar: s.destination === destination ? !s.leftSidebar : true })),
  aiSection: prefs.aiSection,
  setAiSection: (aiSection) => set({ aiSection }),
  openView: (kind, id) => {
    if (kind === "connections") return get().openSettings("ai");
    if (["chat", "chats"].includes(kind)) set({ aiSection: "chats" });
    else if (
      ["agents", "workflows", "workflow", "new-workflow", "runs", "run", "activity", "connections"].includes(kind)
    )
      set({ aiSection: "automations" });
    void useWorkspace.getState().open(viewPath(kind, id), { newTab: true });
  },
  sidebarTab: "files",
  searchQuery: "",
  searchFocus: 0,
  switcher: false,
  settings: null,
  openSettings: (section = "appearance") => {
    set({
      settings: section,
      menu: null,
      picker: null,
    });
    get().openView("settings");
  },
  closeSettings: () => set({ settings: null }),
  history: null,
  openHistory: (path, focus) => set({ history: { path, focus }, menu: null, picker: null }),
  closeHistory: () => set({ history: null }),
  rightPanel: prefs.rightPanel,
  showChat: () => {
    set({ destination: "ai", leftSidebar: true, aiSection: "chats" });
    const active = useWorkspace.getState().activePath();
    const note = active && !isSpecialTab(active) ? active : null;
    const id = useChat.getState().create(note ? [note] : []);
    const selected = note ? noteSelection(note) : null;
    if (selected && selected.text.length <= 20000)
      useChat.getState().update(id, { selection: { path: selected.path, text: selected.text } });
    get().openView("chat", id);
  },
  leftSidebar: prefs.leftSidebar,
  sidebarWidth: prefs.sidebarWidth,
  rightWidth: prefs.rightWidth,
  setSidebarWidth: (w) => set({ sidebarWidth: clampPanel(w) }),
  setRightWidth: (w) => set({ rightWidth: clampPanel(w) }),
  toggleLeftSidebar: () => set((s) => ({ leftSidebar: !s.leftSidebar })),
  picker: null,
  openPicker: (picker) => set({ picker, menu: null }),
  closePicker: () => set({ picker: null }),
  setSidebarTab: (sidebarTab) => {
    set({
      sidebarTab,
      destination: sidebarTab === "files" ? "notes" : sidebarTab === "activity" ? "ai" : "find",
      leftSidebar: true,
    });
    if (sidebarTab === "activity") get().openView("activity");
  },
  setSearchQuery: (searchQuery) => set({ searchQuery }),
  showSearch: (q) =>
    set((s) => ({
      destination: "find",
      sidebarTab: "search",
      leftSidebar: true,
      searchQuery: q ?? s.searchQuery,
      searchFocus: s.searchFocus + 1,
    })),
  setSwitcher: (switcher) => set({ switcher }),
  toggleRightPanel: () => set((s) => ({ rightPanel: !s.rightPanel })),
  menu: null,
  confirm: null,
  prompt: null,
  askText: (opts) =>
    new Promise<string | null>((resolve) => {
      // A question asked over another one answers the first "cancel", so nothing waits on it forever.
      get().prompt?.resolve(null);
      set({ prompt: { ...opts, resolve } });
    }),
  answerText(value) {
    get().prompt?.resolve(value);
    set({ prompt: null });
  },
  showMenu: (x, y, items, trigger) =>
    set({ menu: trigger && get().menu?.trigger === trigger ? null : { x, y, items, trigger } }),
  hideMenu: () => set({ menu: null }),
  ask: (opts) =>
    new Promise<boolean>((resolve) => {
      get().confirm?.resolve(false);
      set({ confirm: { ...opts, resolve } });
    }),
  answer(ok) {
    get().confirm?.resolve(ok);
    set({ confirm: null });
  },
  message: null,
  messageCount: 0,
  showMessage: (message) => set((s) => ({ message, messageCount: s.messageCount + 1 })),
  hideMessage: () => set({ message: null }),
}));

// Panel sizes and visibility are app preferences (the app's own storage, never the vault).
useUi.subscribe((s, prev) => {
  // The sidebars are the main window's: a note in a window of its own has none to remember.
  if (isNoteWindow()) return;
  if (
    s.destination === prev.destination &&
    s.aiSection === prev.aiSection &&
    s.sidebarWidth === prev.sidebarWidth &&
    s.rightWidth === prev.rightWidth &&
    s.leftSidebar === prev.leftSidebar &&
    s.rightPanel === prev.rightPanel
  )
    return;
  try {
    const p: Prefs = {
      destination: s.destination,
      aiSection: s.aiSection,
      sidebarWidth: s.sidebarWidth,
      rightWidth: s.rightWidth,
      leftSidebar: s.leftSidebar,
      rightPanel: s.rightPanel,
    };
    localStorage.setItem(PREFS_KEY, JSON.stringify(p));
  } catch {
    // Storage unavailable: sizes just aren't remembered.
  }
});

let cancelPending: (() => void) | null = null;
let latestRequest = 0;

/**
 * Puts this module's state back for the next test. Tests only.
 * By kind of value: a counter that guards against stale work (an epoch or generation) is bumped,
 * never rewound, so work still in flight from an earlier test finds itself stale; a held promise goes
 * back to its initial value; a timer is cleared; a subscription is unlistened through its stored
 * function, then its flag or handle is reset; anything else goes back to its declared initial value.
 */
export function resetUiForTests() {
  // The pending menu's listeners: removed through its stored function, then the handle reset.
  cancelPending?.();
  cancelPending = null;
  // Request counter: bumped.
  latestRequest++;
}

// Any other menu, picker or dialog taking the place of the overlays makes a pending request stale.
useUi.subscribe((state, prev) => {
  if (state.menu !== prev.menu || state.picker !== prev.picker) cancelPending?.();
});

/**
 * Opens a menu whose items take time to build, at the pointer position given now. The latest request
 * wins: a menu still open is closed at once, and the request is dropped if anything else opens, the
 * person presses Escape or the pointer elsewhere, or the vault changes while it builds. With the button
 * that opened it as `trigger`, the same button closes it again, and it doesn't open once the button is gone.
 */
export async function showMenuWhenReady(
  x: number,
  y: number,
  build: () => Promise<MenuItem[]>,
  trigger?: Element,
): Promise<void> {
  const toggled = !!trigger && useUi.getState().menu?.trigger === trigger;
  useUi.setState({ menu: null });
  if (toggled) return;
  cancelPending?.();
  const id = ++latestRequest;
  const current = vaultOperation();
  const stop = () => {
    document.removeEventListener("keydown", onKey, true);
    document.removeEventListener("pointerdown", cancel, true);
    if (cancelPending === cancel) cancelPending = null;
  };
  const cancel = () => {
    stop();
    latestRequest++;
  };
  const onKey = (ev: KeyboardEvent) => ev.key === "Escape" && cancel();
  cancelPending = cancel;
  document.addEventListener("keydown", onKey, true);
  document.addEventListener("pointerdown", cancel, true);
  let items: MenuItem[] = [];
  let failure: unknown;
  let failed = false;
  try {
    items = await build();
  } catch (e) {
    failed = true;
    failure = e;
  }
  stop();
  if (id !== latestRequest || !current() || trigger?.isConnected === false) return;
  if (failed) useUi.getState().showMessage({ text: errorMessage(failure), tone: "error" });
  else useUi.getState().showMenu(x, y, items, trigger);
}
