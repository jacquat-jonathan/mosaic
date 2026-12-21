// What the window has open, for agents: the backend is told which files the tabs hold and which one
// is in front (an agent asks with `get_open_notes`), and a note an agent or `mosaic open` asks to see
// is opened in a tab (`open_in_app`). See crates/mosaic-core/src/open_notes.rs.

import { api, onNoteWindowClosed, onNoteWindowsChanged, onOpenInMain, onOpenNote } from "./ipc/api";
import { useNoteWindows } from "./noteWindow";
import { baseName } from "./paths";
import { useUi } from "./state/ui";
import { isHiddenPath } from "./hidden";
import type { Pane } from "./state/layout";
import { useVault } from "./state/vault";
import { sessionGeneration, vaultOperation } from "./state/vaultSession";
import { announceTrash } from "./trashUndo";
import { useWorkspace } from "./state/workspace";
import { isSpecialTab } from "./views/specialTabs";
import { t } from "./i18n";

/** How long the tabs must stay as they are before they are reported: flipping through tabs reports once. */
export const REPORT_OPEN_NOTES_MS = 500;

/**
 * The files in the window's tabs, each once, and the one in the focused pane's front tab. Views (the
 * Board, the graph) and hidden files aren't notes: with one of them in front, there is no active note.
 */
export function openNotesOf(panes: Pane[], focused: string): { active: string | null; open: string[] } {
  const isNote = (path: string) => !isSpecialTab(path) && !isHiddenPath(path);
  const front = panes.find((pane) => pane.id === focused)?.active ?? null;
  return {
    active: front && isNote(front) ? front : null,
    open: [...new Set(panes.flatMap((pane) => pane.tabs).filter(isNote))],
  };
}

/**
 * Shows `path` as asked from outside the window: opens it in a new tab, or brings the tab it already
 * has to the front, in whichever pane that is. A path the tree doesn't list (deleted or moved since it
 * was asked for) is ignored.
 *
 * The path is as the caller spelled it. On a disk that ignores case (the usual one on macOS) the
 * backend finds `home.md` for `Home.md`, so a path the tree doesn't list as spelled is shown when
 * exactly one file differs from it only by case or Unicode form.
 */
export async function showNote(asked: string): Promise<void> {
  const files = useVault.getState().entries.filter((entry) => !entry.is_dir);
  const fold = (p: string) => p.normalize("NFC").toLowerCase();
  const alike = files.filter((entry) => fold(entry.path) === fold(asked));
  const path = files.find((entry) => entry.path === asked)?.path ?? (alike.length === 1 ? alike[0].path : null);
  if (path === null) return;
  const workspace = useWorkspace.getState();
  const pane = workspace.panes.find((p) => p.tabs.includes(path));
  await workspace.open(path, { newTab: true, pane: pane?.id });
}

/** Reports the open notes when they change, and shows the notes asked for. */
export function startOpenNotesSync(): Promise<() => void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  /** What was last reported, with the vault activation it was reported to. */
  let reported = "";
  const reportSoon = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      if (!useVault.getState().vault) return;
      const { panes, focused } = useWorkspace.getState();
      const notes = openNotesOf(panes, focused);
      const generation = sessionGeneration();
      const report = JSON.stringify([useVault.getState().vault?.root, generation, notes]);
      if (report === reported) return;
      const current = vaultOperation();
      const before = reported;
      reported = report;
      // Not reported after all (the vault changed meanwhile, or the write failed): the next change
      // of tabs reports again.
      api.reportOpenNotes(notes.active, notes.open, generation).catch(() => {
        if (current() && reported === report) reported = before;
      });
    }, REPORT_OPEN_NOTES_MS);
  };
  const stopWorkspace = useWorkspace.subscribe((next, prev) => {
    if (next.panes !== prev.panes || next.focused !== prev.focused) reportSoon();
  });
  const stopVault = useVault.subscribe((next, prev) => {
    if (next.vault !== prev.vault) reportSoon();
  });
  reportSoon();
  return onOpenNote((path) => void showNote(path)).then((stop) => () => {
    stop();
    stopWorkspace();
    stopVault();
    clearTimeout(timer);
  });
}

/** Shows what a note window asked the main window for: a note (a link followed there, a note made
 *  there) or a view (the graph, Settings). */
async function showAsked(path: string) {
  if (isSpecialTab(path)) return useWorkspace.getState().open(path, { newTab: true });
  // Made a moment ago in the note window: the tree may not list it yet.
  if (!useVault.getState().entries.some((entry) => entry.path === path))
    await useVault
      .getState()
      .refreshPaths([path])
      .catch(() => {});
  await showNote(path);
}

/**
 * Main window: follows the notes in windows of their own (src-tauri/src/note_windows.rs). It knows
 * which files they show, so that opening one brings its window to the front; it shows what they ask
 * it to open; and it says so when one closed because its file was deleted.
 */
export async function startNoteWindowSync(): Promise<() => void> {
  const stops = await Promise.all([
    onNoteWindowsChanged((paths) => useNoteWindows.setState({ paths })),
    onOpenInMain((path) => void showAsked(path)),
    // The window that deleted its own note is gone with it, so the deletion is said here, with its
    // Undo (which brings the note back in a tab). A file that went some other way is only named.
    onNoteWindowClosed((path, trashed) =>
      trashed?.deleted.length
        ? announceTrash(trashed, [path])
        : useUi.getState().showMessage({
            tone: "info",
            text: t("“{name}” was deleted, so its window closed.", { name: baseName(path) }),
          }),
    ),
  ]);
  return () => stops.forEach((stop) => stop());
}
