// Every app command in one place: the command palette lists them, keyboard shortcuts run them and menus
// show their shortcuts from here.

import { showBoard } from "./state/boardViews";
import { useUi } from "./state/ui";
import { addProperty, noteSelection, noteView } from "./editor/noteViews";
import { moveSelectionToNewNote } from "./editor/selectionToolbar";
import { addAiNote } from "./editor/aiNotes";
import { useVault } from "./state/vault";
import { parentOf } from "./paths";
import { useWorkspace } from "./state/workspace";
import {
  canOpenInNewWindow,
  createVault,
  deletePath,
  moveToNewWindow,
  pickFolderAndMove,
  NEW_KINDS,
  newNote,
  newNoteDir,
  newOfKind,
  openCalendar,
  openDailyNote,
  openVaultFolder,
  revealInTree,
} from "./actions";
import { kindOf } from "./ipc/kinds";
import { pickWorkflow } from "./state/runOn";
import { pickEpicForCanvas } from "./state/epicCanvas";
import { openWorkflowGallery } from "./workflows/galleryPicker";
import { graphTab, isSpecialTab } from "./views/specialTabs";
import { DEFAULT_PREFS, prefs, useSettings } from "./state/settings";
import { useFeedback } from "./feedback/store";
import { vaultPrefs } from "./state/vaultPreferences";
import { api } from "./ipc/api";
import { showReleaseHistory } from "./state/releaseHistory";
import { showTour } from "./state/tour";
import { copyNoteForConfluence, exportNoteForConfluence } from "./export/confluenceNote";
import { requestSimilarNotes } from "./views/SimilarNotes";
import { requestTagRename } from "./state/tagRename";
import { showReplace } from "./state/replace";
import { isNoteWindow } from "./noteWindow";
import { forNoteWindow } from "./noteWindowCommands";
import { msg, msgc, t, tc, type MessageKey } from "./i18n";

/** Turns custom CSS off without deleting it; runs from the menu even on the Welcome screen or under a dialog. */
export const TURN_OFF_CUSTOM_CSS = "turn-off-custom-css";

/** A shortcut: `code` is `KeyboardEvent.code` (layout- and ⌥-independent), e.g. "KeyP" or "Backslash". */
export interface Keys {
  code: string;
  meta?: boolean;
  shift?: boolean;
  alt?: boolean;
  /** What the key types on the keyboard layout it was recorded with (a Swiss "ö" where a US
   *  layout has ";"), so its label shows the key the person pressed. */
  key?: string;
}

export interface Command {
  id: string;
  /** English; shown through `t` (the palette also matches the English). */
  label: MessageKey;
  /** The default shortcut; what applies is `keysFor(command)` (Settings › Shortcuts can change it). */
  keys?: Keys;
  run(): void;
  /** Hidden from the palette (and shortcut ignored) when this returns false. */
  when?(): boolean;
  /**
   * The shortcut works from any app (the system takes it, see captureShortcut.ts), so the window's
   * own keyboard handling leaves it alone.
   */
  global?: boolean;
}

const KEY_LABELS: Record<string, string> = {
  Semicolon: ";",
  Backslash: "\\",
  Backspace: "⌫",
  Comma: ",",
  Enter: "↵",
  BracketLeft: "[",
  BracketRight: "]",
  Equal: "=",
  Minus: "-",
  Space: "Space",
};

const keyLabel = (k: Keys) =>
  k.key ?? KEY_LABELS[k.code] ?? (k.code.startsWith("Key") || k.code.startsWith("Digit") ? k.code.slice(-1) : k.code);

/** "⌥⇧⌘P"-style label, in the order macOS menus use. */
export function formatKeys(k: Keys): string {
  const key = keyLabel(k);
  return `${k.alt ? "⌥" : ""}${k.shift ? "⇧" : ""}${k.meta ? "⌘" : ""}${key}`;
}

/**
 * Shortcuts macOS and every text field rely on: taking one would break copy, paste or quitting. Each
 * names the Mac's menu command, which the sentence quotes, or says what the shortcut does.
 */
const RESERVED: ({ key: string; shift?: boolean; alt?: boolean } & (
  | { command: MessageKey }
  | { does: "switch windows" }
))[] = [
  { key: "C", command: msg("Copy") },
  { key: "V", command: msg("Paste") },
  { key: "V", shift: true, command: msg("Paste and Match Style") },
  { key: "V", shift: true, alt: true, command: msg("Paste and Match Style") },
  { key: "X", command: msg("Cut") },
  { key: "A", command: msg("Select All") },
  { key: "Z", command: msg("Undo") },
  { key: "Z", shift: true, command: msg("Redo") },
  { key: "Q", command: msg("Quit") },
  { key: "H", command: msg("Hide Mosaic") },
  { key: "H", alt: true, command: msg("Hide Others") },
  { key: "M", command: msg("Minimize") },
  { key: "`", does: "switch windows" },
];

/**
 * Why `keys` can't be a shortcut, as the sentence Settings shows, when macOS uses it for something
 * every app relies on; otherwise null.
 */
export function reservedBy(keys: Keys): string | null {
  if (!keys.meta) return null;
  // By the character typed, and by the key's place: macOS still pastes with ⌘ and the V key on a
  // layout where it types another letter (a Russian "М").
  const typed = keyLabel(keys).toUpperCase();
  const placed = keyLabel({ code: keys.code }).toUpperCase();
  const latin = /^[A-Z`]$/.test(typed);
  const hit = RESERVED.find(
    (r) => (r.key === typed || (!latin && r.key === placed)) && !!r.shift === !!keys.shift && !!r.alt === !!keys.alt,
  );
  if (!hit) return null;
  const shown = formatKeys(keys);
  return "command" in hit
    ? t("{keys} is used for “{command}” everywhere on the Mac, so it can't be a shortcut here. Try another.", {
        keys: shown,
        command: t(hit.command),
      })
    : t("{keys} is used for switching windows everywhere on the Mac, so it can't be a shortcut here. Try another.", {
        keys: shown,
      });
}

export function matches(
  k: Keys,
  e: Pick<KeyboardEvent, "code" | "metaKey" | "shiftKey" | "altKey" | "ctrlKey">,
): boolean {
  return e.code === k.code && e.metaKey === !!k.meta && e.shiftKey === !!k.shift && e.altKey === !!k.alt && !e.ctrlKey;
}

// The active file (not a view such as the calendar).
const active = () => {
  const p = useWorkspace.getState().activePath();
  return p && !isSpecialTab(p) ? p : null;
};
const activeDir = () => {
  const a = active();
  return a ? parentOf(a) : "";
};
const hasActive = () => active() !== null;
const activeSelection = () => {
  const a = active();
  return a ? noteSelection(a) : null;
};

/** Settings › Appearance › Interface scale bounds (see `sanitize`). */
const ZOOM_MIN = 0.85;
const ZOOM_MAX = 1.3;

/** Zooms the interface one notch in (1) or out (-1), or back to actual size (0). */
export function zoom(direction: 1 | -1 | 0) {
  const scale =
    direction === 0
      ? DEFAULT_PREFS.uiScale
      : // Whole 5% steps: float drift (0.8999…) would fall outside the bounds and reset the scale.
        Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, Math.round((prefs().uiScale + direction * 0.05) * 20) / 20));
  useSettings.getState().set("uiScale", scale);
}

let registry: Command[] | null = null;

/** Built on first use, so modules that import each other can all load before the list is made. A
 *  note in a window of its own runs the list as noteWindowCommands.ts places it. */
export function commands(): Command[] {
  return (registry ??= isNoteWindow() ? forNoteWindow(buildCommands()) : buildCommands());
}

/** Builds the list again on next use (tests that play another kind of window). */
export function resetCommandsForTests() {
  registry = null;
}

const buildCommands = (): Command[] => [
  { id: "palette", label: msg("Open command palette"), keys: { code: "KeyP", meta: true }, run: () => openPalette() },
  {
    id: "switcher",
    label: msg("Quick switcher: open a file"),
    keys: { code: "KeyO", meta: true },
    run: () => useUi.getState().setSwitcher(true),
  },
  {
    id: "search",
    label: msg("Search in all files"),
    keys: { code: "KeyF", meta: true, shift: true },
    run: () => useUi.getState().showSearch(),
  },
  {
    id: "replace-in-vault",
    label: msg("Replace in vault…"),
    keys: { code: "KeyH", meta: true, shift: true },
    run: () => showReplace(),
  },
  { id: "new-note", label: msg("New note"), keys: { code: "KeyN", meta: true }, run: () => void newNote(newNoteDir()) },
  ...NEW_KINDS.filter((k) => k.ext !== "md").map<Command>((k) => ({
    id: `new-${k.ext}`,
    label: k.label,
    run: () => void newOfKind(activeDir(), k),
  })),
  {
    id: "new-folder",
    label: msg("New folder"),
    keys: { code: "KeyN", meta: true, shift: true },
    run: () => void useVault.getState().newFolder(activeDir()),
  },
  { id: "calendar", label: msg("Open calendar"), run: () => openCalendar() },
  {
    id: "graph",
    label: msg("Open graph view"),
    run: () => void useWorkspace.getState().open(graphTab(), { newTab: true }),
  },
  {
    id: "local-graph",
    label: msg("Open local graph of this note"),
    when: hasActive,
    run: () => void useWorkspace.getState().open(graphTab(active()!), { newTab: true }),
  },
  {
    id: "chat",
    label: msg("Chat with Claude"),
    keys: { code: "KeyL", meta: true, shift: true },
    run: () => useUi.getState().showChat(),
  },
  {
    id: "add-property",
    label: msg("Add a property to this note"),
    keys: { code: "Semicolon", meta: true },
    when: () => !!active()?.toLowerCase().endsWith(".md"),
    run: () => {
      useUi.setState({ rightPanel: true });
      void addProperty(active()!);
    },
  },
  {
    id: "similar-notes",
    label: msg("Find similar notes"),
    when: () => !!active()?.toLowerCase().endsWith(".md"),
    run: () => {
      useUi.setState({ rightPanel: true });
      requestSimilarNotes();
    },
  },
  {
    id: "daily-note",
    label: msg("Open today's daily note"),
    when: () => vaultPrefs().daily_notes_enabled,
    keys: { code: "KeyD", meta: true, shift: true },
    run: () => void openDailyNote(),
  },
  {
    id: "quick-capture",
    label: msg("Quick capture: add a thought or a task"),
    keys: { code: "Space", meta: true, shift: true },
    global: true,
    when: () => !!useVault.getState().vault,
    run: () => void api.showCapture(),
  },
  {
    id: "export-html",
    label: msg("Export current note as HTML"),
    when: () => active()?.toLowerCase().endsWith(".md") ?? false,
    run: () => void import("./export/note").then((m) => m.exportNoteHtml(active()!)),
  },
  {
    id: "export-pdf",
    label: msg("Export current note as PDF (print)…"),
    keys: { code: "KeyP", meta: true, shift: true },
    when: () => active()?.toLowerCase().endsWith(".md") ?? false,
    run: () => void import("./export/note").then((m) => m.printNote(active()!)),
  },
  {
    id: "copy-confluence",
    label: msg("Copy current note for Confluence"),
    when: () => active()?.toLowerCase().endsWith(".md") ?? false,
    // Not imported on demand: the clipboard write must start during the click or key press.
    run: () => void copyNoteForConfluence(active()!),
  },
  {
    id: "export-confluence",
    label: msg("Export current note for Confluence…"),
    when: () => active()?.toLowerCase().endsWith(".md") ?? false,
    run: () => void exportNoteForConfluence(active()!),
  },
  {
    id: "run-workflow-note",
    label: msg("Run workflow on current note…"),
    when: () => {
      const path = active();
      return !!path && !isSpecialTab(path) && kindOf(path) === "markdown";
    },
    run: () => void pickWorkflow({ kind: "note", path: active()! }),
  },
  {
    id: "run-workflow-selection",
    label: msg("Run workflow on selected text…"),
    when: () => !!activeSelection(),
    run: () => {
      const selection = activeSelection();
      if (selection) void pickWorkflow({ kind: "selection", path: selection.path, text: selection.text });
    },
  },
  {
    id: "move-to-new-note",
    label: msg("Move selection to new note"),
    when: () => kindOf(active() ?? "") === "markdown" && !!activeSelection(),
    run: () => {
      const view = noteView(active()!);
      if (view) moveSelectionToNewNote(view);
    },
  },
  {
    id: "add-ai-note",
    label: msg("Add note for the AI"),
    when: () => {
      const path = active();
      const view = path && kindOf(path) === "markdown" ? noteView(path) : null;
      return !!view && !view.state.readOnly;
    },
    run: () => {
      const view = noteView(active()!);
      if (view) addAiNote(view);
    },
  },
  {
    id: "file-history",
    label: msg("Show file history"),
    when: hasActive,
    run: () => useUi.getState().openHistory(active()!),
  },
  {
    id: "save",
    label: msg("Save current file"),
    keys: { code: "KeyS", meta: true },
    when: hasActive,
    run: () => void useWorkspace.getState().save(active()!),
  },
  {
    id: "close-tab",
    label: msg("Close current tab"),
    keys: { code: "KeyW", meta: true },
    when: () => !!useWorkspace.getState().activePath(),
    run: () => useWorkspace.getState().closeTab(useWorkspace.getState().focused, useWorkspace.getState().activePath()!),
  },
  {
    id: "open-in-new-window",
    label: msg("Open current file in a new window"),
    keys: { code: "KeyO", meta: true, shift: true },
    when: () => canOpenInNewWindow(useWorkspace.getState().activePath()),
    run: () => void moveToNewWindow(useWorkspace.getState().activePath()!),
  },
  {
    id: "pin-tab",
    label: msg("Pin / unpin current tab"),
    when: () => !!useWorkspace.getState().activePath(),
    run: () =>
      useWorkspace.getState().togglePin(useWorkspace.getState().focused, useWorkspace.getState().activePath()!),
  },
  {
    id: "split-right",
    label: msg("Split right"),
    keys: { code: "Backslash", meta: true },
    run: () => useWorkspace.getState().split("row"),
  },
  {
    id: "split-down",
    label: msg("Split down"),
    keys: { code: "Backslash", meta: true, shift: true },
    run: () => useWorkspace.getState().split("column"),
  },
  {
    id: "toggle-left",
    label: msg("Toggle left sidebar"),
    keys: { code: "KeyL", meta: true, alt: true },
    run: () => useUi.getState().toggleLeftSidebar(),
  },
  {
    id: "toggle-right",
    label: msg("Toggle right context panel"),
    keys: { code: "KeyB", meta: true, alt: true },
    run: () => useUi.getState().toggleRightPanel(),
  },
  // ⌘3 belonged to Plan, which became the Board's own button: it opens the Board, so ⌘4 stays AI.
  ...(
    [
      ["notes", msg("Go to Files"), 1],
      ["find", msg("Go to Find"), 2],
      ["ai", msg("Go to AI"), 4],
    ] as const
  ).map(([destination, label, digit]) => ({
    id: `destination-${destination}`,
    label,
    keys: { code: `Digit${digit}`, meta: true },
    run: () => useUi.getState().selectDestination(destination),
  })),
  ...(
    [
      ["chats", msg("Open chats")],
      ["agents", msg("Open agents")],
      ["workflows", msg("Open workflows")],
      ["runs", msg("Open runs")],
      ["activity", msg("Open activity")],
      ["notifications", msg("Open notifications")],
      ["connections", msg("Open connections")],
      ["board", msg("Open task board")],
      ["todo", msg("Open to-do list")],
      ["tasks", msgc("command that opens the Tasks view", "Open tasks")],
      ["today", msg("Open today")],
      ["week", msg("Open week")],
      ["overdue", msg("Open overdue")],
    ] as const
  ).map(([kind, label]) => ({
    id: `open-${kind}`,
    label,
    ...(kind === "board" ? { keys: { code: "Digit3", meta: true } } : {}),
    run: () => (kind === "board" ? showBoard() : useUi.getState().openView(kind)),
  })),
  { id: "epic-canvas", label: msg("Open epic as canvas…"), run: () => void pickEpicForCanvas() },
  { id: "create-workflow", label: msg("Create workflow"), run: () => useUi.getState().openView("new-workflow") },
  { id: "workflow-gallery", label: msg("Start from a ready-made workflow…"), run: openWorkflowGallery },
  { id: "move-file", label: msg("Move current file…"), when: hasActive, run: () => pickFolderAndMove([active()!]) },
  { id: "show-files", label: msg("Show files"), run: () => useUi.getState().setSidebarTab("files") },
  { id: "show-bookmarks", label: msg("Show bookmarks"), run: () => useUi.getState().setSidebarTab("bookmarks") },
  { id: "show-tags", label: msg("Show tags"), run: () => useUi.getState().setSidebarTab("tags") },
  { id: "rename-tag", label: msg("Rename tag…"), run: () => requestTagRename() },
  {
    id: "bookmark",
    label: msg("Bookmark current file / remove bookmark"),
    when: hasActive,
    run: () => void useVault.getState().toggleBookmark(active()!),
  },
  {
    id: "reveal",
    label: msg("Reveal current file in the file tree"),
    when: hasActive,
    run: () => revealInTree(active()!),
  },
  {
    id: "rename",
    label: msg("Rename current file"),
    when: hasActive,
    run: () => {
      revealInTree(active()!);
      useVault.getState().setRenaming(active()!);
    },
  },
  {
    id: "delete",
    label: msg("Move current file to the Trash"),
    when: hasActive,
    run: () => void deletePath(active()!, false),
  },
  { id: "open-vault", label: msg("Open another vault…"), run: () => void openVaultFolder() },
  { id: "create-vault", label: msg("Create new vault…"), run: () => void createVault() },
  {
    id: "settings",
    label: msg("Open settings"),
    keys: { code: "Comma", meta: true },
    run: () => useUi.getState().openSettings(),
  },
  { id: "zoom-in", label: msg("Zoom in"), keys: { code: "Equal", meta: true }, run: () => zoom(1) },
  { id: "zoom-out", label: msg("Zoom out"), keys: { code: "Minus", meta: true }, run: () => zoom(-1) },
  {
    id: "zoom-reset",
    label: msg("Actual size (reset zoom)"),
    keys: { code: "Digit0", meta: true },
    run: () => zoom(0),
  },
  {
    // Also in the View menu, which works however a stylesheet has broken the page (README: Personalize Mosaic).
    id: TURN_OFF_CUSTOM_CSS,
    label: msg("Turn off custom CSS"),
    when: () => prefs().customCssEnabled && prefs().customCss.trim() !== "",
    run: () => useSettings.getState().set("customCssEnabled", false),
  },
  { id: "feature-tour", label: msg("Show feature tour"), run: () => showTour() },
  { id: "feedback", label: msg("Send feedback…"), run: () => useFeedback.getState().show() },
  { id: "check-updates", label: msg("Check for updates"), run: () => useUi.getState().openSettings("about") },
  { id: "release-notes", label: msg("Show release notes"), run: () => showReleaseHistory() },
  { id: "shortcuts", label: msg("Show keyboard shortcuts"), run: () => useUi.getState().openSettings("shortcuts") },
  { id: "connect-ai", label: msg("Connect AI (MCP / CLI)"), run: () => useUi.getState().openSettings("ai") },
];

/** The shortcut that applies to a command: the user's choice in Settings › Shortcuts, or the default. */
export function keysFor(c: Command): Keys | undefined {
  const custom = prefs().shortcuts[c.id];
  return custom === undefined ? c.keys : (custom ?? undefined);
}

export const sameKeys = (a: Keys, b: Keys) =>
  a.code === b.code && !!a.meta === !!b.meta && !!a.shift === !!b.shift && !!a.alt === !!b.alt;

/**
 * Gives `id` the shortcut `keys` (null = none). A command that had the same keys loses them; its
 * label is returned so Settings can say so.
 */
export function rebind(id: string, keys: Keys | null): { shortcuts: Record<string, Keys | null>; tookFrom?: string } {
  const shortcuts = { ...prefs().shortcuts };
  let tookFrom: string | undefined;
  if (keys) {
    for (const other of commands()) {
      const k = keysFor(other);
      if (other.id !== id && k && sameKeys(k, keys)) {
        shortcuts[other.id] = null;
        tookFrom = t(other.label);
      }
    }
  }
  const def = commands().find((c) => c.id === id)?.keys;
  // Back to the default: drop the override, so later default changes apply.
  if ((keys && def && sameKeys(keys, def)) || (!keys && !def)) delete shortcuts[id];
  else shortcuts[id] = keys;
  return { shortcuts, tookFrom };
}

export function shortcutOf(id: string): string | undefined {
  const c = commands().find((x) => x.id === id);
  const k = c && keysFor(c);
  return k && formatKeys(k);
}

export function openPalette() {
  const ui = useUi.getState();
  if (ui.picker) return ui.closePicker();
  const available = commands().filter((c) => c.id !== "palette" && (c.when?.() ?? true));
  ui.openPicker({
    placeholder: t("Type a command…"),
    items: available.map((c) => {
      const k = keysFor(c);
      return { id: c.id, label: t(c.label), english: c.label, shortcut: k && formatKeys(k) };
    }),
    hint: tc("keyboard hint", "↵ run · esc close"),
    onPick: (item) =>
      commands()
        .find((c) => c.id === item.id)
        ?.run(),
  });
}
