// Keys for state the app keeps per vault in its own storage (layouts, chats, Board views,
// notifications…). Keyed by the vault's id, so that state follows the vault when its folder is moved
// or renamed; vaults without an id (or before it is known) keep the older key by folder.

import { activeSession } from "./vaultSession";

/** Vault ids seen for each folder, so a late write for a vault just left still finds its key. */
const ids = new Map<string, string>();

/**
 * The storage key of `name` (such as "layout") for the vault at `root`. The first time a vault's id
 * is used, what was stored under its folder is copied to the id's key; the folder's entry is left
 * as it was.
 */
export function vaultStorageKey(name: string, root: string): string {
  const legacy = `mosaic:${name}:${root}`;
  const session = activeSession();
  if (session?.vault_id && session.root === root) ids.set(root, session.vault_id);
  const id = ids.get(root);
  if (!id) return legacy;
  const key = `mosaic:${name}:vault:${id}`;
  try {
    if (localStorage.getItem(key) === null) {
      const before = localStorage.getItem(legacy);
      if (before !== null) localStorage.setItem(key, before);
    }
  } catch {
    // Storage unavailable: nothing to copy.
  }
  return key;
}
