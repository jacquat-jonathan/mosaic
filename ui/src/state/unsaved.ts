// Leaving the workspace (quitting, closing the window, switching vaults) saves open notes first and
// asks before anything unsaved is dropped: a conflict, a failed save, an offline vault. A note in a
// window of its own does the same for its one note when the window closes.

import { api, onQuitRequested } from "../ipc/api";
import { hasDrafts, leaveAllDrafts } from "./drafts";
import { forgetJournaled, journalNow } from "./journal";
import { useUi } from "./ui";
import { useWorkspace } from "./workspace";
import { FLUSH_MS, unsavedPaths } from "./buffers";
import { isNoteWindow, useNoteWindows } from "../noteWindow";
import { msg, t, tc, tn, type MessageKey } from "../i18n";

/** Quitting the app, switching vaults, closing a note's own window, or reloading for a new language. */
export type Leaving = "quit" | "switch" | "window" | "language";

const LEAVING: Record<Leaving, { lost: MessageKey; confirm: MessageKey; keep?: MessageKey }> = {
  quit: { lost: msg("If you quit now, they will be lost."), confirm: msg("Quit anyway") },
  switch: { lost: msg("If you switch vaults now, they will be lost."), confirm: msg("Switch anyway") },
  window: { lost: msg("If you close this window now, they will be lost."), confirm: msg("Close anyway") },
  language: {
    lost: msg("If you change the language now, they will be lost."),
    confirm: msg("Change anyway"),
    keep: msg("Keep editing"),
  },
};

/** Saves what can be saved (waiting at most `FLUSH_MS`), then asks about the rest. False: stay. */
export async function leaveWorkspace(leaving: Leaving, mayAsk: () => boolean = () => true): Promise<boolean> {
  // `mayAsk` is told before any question; false (a language change that gave up waiting) leaves
  // everything as it is, journal included, and asks nothing.
  if (hasDrafts() && !mayAsk()) return false;
  if (!(await leaveAllDrafts())) return false;
  const workspace = useWorkspace.getState();
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    workspace.flushAll().catch(() => []),
    new Promise((done) => {
      timer = setTimeout(done, FLUSH_MS);
    }),
  ]);
  clearTimeout(timer);
  const unsaved = unsavedPaths(useWorkspace.getState().buffers);
  // What saved meanwhile leaves the journal now, before the vault is left.
  journalNow();
  if (!unsaved.length) return true;
  if (!mayAsk()) return false;
  // The question is in this window: a note window behind the others comes forward with it.
  if (isNoteWindow()) void api.raiseWindow().catch(() => {});
  // Quoted by a phrase of its own, so a translation can use its own quotation marks.
  const names = unsaved.map((path) => tc("a file name in a list", "“{name}”", { name: path.split("/").pop() }));
  const listed =
    names.length > 3
      ? tn(names.length - 3, "{list} and {count} more", "{list} and {count} more", {
          list: names.slice(0, 3).join(", "),
        })
      : names.join(", ");
  const { lost, confirm, keep } = LEAVING[leaving];
  const discard = await useUi.getState().ask({
    title: tn(unsaved.length, "A note couldn't be saved", "{count} notes couldn't be saved"),
    body: `${tn(
      unsaved.length,
      "{list} has changes that aren't saved (a conflict, an error or an unavailable vault).",
      "{list} have changes that aren't saved (a conflict, an error or an unavailable vault).",
      { list: listed },
    )} ${t(lost)}`,
    confirmLabel: t(confirm),
    danger: true,
    ...(keep && { cancelLabel: t(keep), cancelByDefault: true }),
  });
  // Knowingly dropped: not offered back the next time the vault opens.
  if (discard) forgetJournaled(unsaved);
  return discard;
}

/** How often the main window asks whether the note windows have closed. */
export const NOTE_WINDOWS_POLL_MS = 100;

/**
 * Main window, before it switches vaults: every note window saves its note and closes, so none
 * outlives the vault it belongs to. False: one stays open, because the person kept its unsaved
 * changes, and so does the vault.
 *
 * The host is asked even when this window's list shows no note window: the list follows the host's
 * events and can be a moment behind, and a window nobody asked would keep the host from switching
 * (it never closes one that wasn't asked to save).
 */
export async function closeNoteWindows(): Promise<boolean> {
  if (isNoteWindow()) return true;
  for (let start = true; ; start = false) {
    const { open, kept } = await api.closeNoteWindows(start);
    if (kept) return false;
    if (open === 0) {
      useNoteWindows.setState({ paths: [] });
      return true;
    }
    await new Promise((again) => setTimeout(again, NOTE_WINDOWS_POLL_MS));
  }
}

/** Answers the app's quit and close requests (see src-tauri/src/quit.rs). */
export async function startQuitGuard(): Promise<() => void> {
  let busy = false;
  return onQuitRequested((scope) => {
    if (busy) {
      // Asked again while saving (the app quits while this note window was closing, or the other
      // way round): the new request is told to wait too, and gets the same answer.
      void api.holdQuit().catch(() => {});
      return;
    }
    busy = true;
    void (async () => {
      let proceed = false;
      try {
        await api.holdQuit();
        proceed = await leaveWorkspace(scope);
      } catch {
        proceed = !unsavedPaths(useWorkspace.getState().buffers).length;
      } finally {
        busy = false;
        await api.finishQuit(proceed).catch(() => {});
      }
    })();
  });
}
