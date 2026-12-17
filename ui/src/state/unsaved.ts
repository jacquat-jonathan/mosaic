// Leaving the workspace (quitting, closing the window, switching vaults) saves open notes first and
// asks before anything unsaved is dropped: a conflict, a failed save, an offline vault.

import { api, onQuitRequested } from "../ipc/api";
import { leaveAllDrafts } from "./drafts";
import { forgetJournaled, journalNow } from "./journal";
import { useUi } from "./ui";
import { useWorkspace } from "./workspace";
import { FLUSH_MS, unsavedPaths } from "./buffers";

export type Leaving = "quit" | "switch";

/** Saves what can be saved (waiting at most `FLUSH_MS`), then asks about the rest. False: stay. */
export async function leaveWorkspace(leaving: Leaving): Promise<boolean> {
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
  const names = unsaved.map((path) => `“${path.split("/").pop()}”`);
  const listed = names.length > 3 ? `${names.slice(0, 3).join(", ")} and ${names.length - 3} more` : names.join(", ");
  const discard = await useUi.getState().ask({
    title: unsaved.length === 1 ? "A note couldn't be saved" : `${unsaved.length} notes couldn't be saved`,
    body: `${listed} ${unsaved.length === 1 ? "has" : "have"} changes that aren't saved (a conflict, an error or an unavailable vault). ${
      leaving === "quit" ? "If you quit now," : "If you switch vaults now,"
    } they will be lost.`,
    confirmLabel: leaving === "quit" ? "Quit anyway" : "Switch anyway",
    danger: true,
  });
  // Knowingly dropped: not offered back the next time the vault opens.
  if (discard) forgetJournaled(unsaved);
  return discard;
}

/** Answers the app's quit and close requests (see src-tauri/src/quit.rs). */
export async function startQuitGuard(): Promise<() => void> {
  let busy = false;
  return onQuitRequested(() => {
    if (busy) return;
    busy = true;
    void (async () => {
      let proceed = false;
      try {
        await api.holdQuit();
        proceed = await leaveWorkspace("quit");
      } catch {
        proceed = !unsavedPaths(useWorkspace.getState().buffers).length;
      } finally {
        busy = false;
        await api.finishQuit(proceed).catch(() => {});
      }
    })();
  });
}
