// What a note's own window does that the main window doesn't: it takes the vault the main window
// opened instead of opening one, shows the one file the host gave it, and closes itself. The buffer,
// the saves and the Conflict bar are the workspace store's, unchanged (state/workspace.ts).

import { api } from "./ipc/api";
import type { VaultInfo } from "./ipc/types";
import { leaveWorkspace } from "./state/unsaved";
import { useVault } from "./state/vault";
import { loadVaultPreferences } from "./state/vaultPreferences";
import { useWorkspace } from "./state/workspace";

/** Takes `vault`'s activation: its preferences, its tree (links and embeds resolve against it) and
 *  its bookmarks. False: another activation replaced it meanwhile. */
async function adopt(vault: VaultInfo): Promise<boolean> {
  const current = () => useVault.getState().vault === vault;
  useVault.setState({ vault, error: null, offline: false });
  await loadVaultPreferences(vault.root);
  if (!current()) return false;
  const [, bookmarks] = await Promise.all([
    useVault.getState().refresh(),
    api.bookmarks().catch(() => useVault.getState().bookmarks),
  ]);
  if (!current()) return false;
  useVault.setState({ bookmarks });
  return true;
}

/**
 * Shows the file this window was opened for, in the vault that is open. Null: there is nothing to
 * show (no vault, or the file left the host's list while the page loaded).
 */
export async function openNoteWindowSession(): Promise<string | null> {
  const { path } = await api.noteWindowFile();
  const vault = path ? await api.currentVault() : null;
  if (!path || !vault) return null;
  if (!(await adopt(vault))) return null;
  await useWorkspace.getState().open(path);
  return path;
}

/**
 * The main window reconnected the vault (its folder was away): the same vault has a new activation,
 * which every save must name. The note is compared with the disk, and a save that failed while the
 * vault was away is tried again.
 */
export async function rejoinVault() {
  const previous = useVault.getState().vault;
  const vault = await api.currentVault();
  // Another vault: the host closes this window.
  if (!vault || !previous || vault.root !== previous.root || useVault.getState().vault !== previous) return;
  if (!(await adopt(vault))) return;
  const workspace = useWorkspace.getState();
  await Promise.all(Object.keys(workspace.buffers).map((path) => workspace.externalChange(path)));
  if (useVault.getState().vault === vault) await workspace.flushAll();
}

let closing = false;

/**
 * Closes this window as closing its tab would: the note is saved first, and what can't be saved is
 * asked about. `deleted`: the window closes because its file is gone, and the main window says so.
 */
export async function closeNoteWindow(deleted = false) {
  if (closing) return;
  closing = true;
  try {
    if (await leaveWorkspace("window")) await api.closeNoteWindow(deleted);
  } catch {
    // Stays open: nothing is lost.
  } finally {
    closing = false;
  }
}
