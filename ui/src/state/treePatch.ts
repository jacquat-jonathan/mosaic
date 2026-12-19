// Brings the file tree's entries up to date after a change on disk by listing the folders the change
// touched, instead of listing the whole vault again (which a vault of 20,000 notes pays for on every
// note an agent writes). The functions here are pure; `useVault.refreshPaths` does the listing.
//
// `entries` is what the core's whole listing returns: every folder followed by what is inside it, each
// folder's children in the core's own order. Nothing is sorted here: children come from the core's
// listing of their folder, which has them in that same order, so a patched tree is the tree a whole
// listing would have given (crates/mosaic-core/src/api/tests.rs checks that of the core).

import type { Entry } from "../ipc/types";
import { parentOf } from "../paths";

/** More folders than this to list for one change: one listing of the vault is the cheaper way. */
export const MAX_PATCH_LISTINGS = 8;

const foldersOf = (entries: Entry[]) => new Set(entries.filter((e) => e.is_dir).map((e) => e.path));

/**
 * The folders whose children to list for these changed paths: for each path, the nearest folder above
 * it that the tree has (a path inside a folder that is new is found by listing where that folder
 * appeared). A folder of the tree that is itself among the paths was moved, replaced or deleted: what
 * is inside it is listed again as a whole (`foldersToWalk`) once its parent's listing shows it is still
 * there, so nothing inside it is listed here.
 * `null` when listing the vault once is the better way: too many folders, or the vault's root changed.
 */
export function planTreePatch(entries: Entry[], paths: string[]): string[] | null {
  const folders = foldersOf(entries);
  const changed = new Set(paths.filter((p) => folders.has(p)));
  const insideChanged = (dir: string) => {
    for (let d = dir; d; d = parentOf(d)) if (changed.has(d)) return true;
    return false;
  };
  const list = new Set<string>();
  for (const path of paths) {
    if (!path) return null;
    let dir = parentOf(path);
    while (dir && !folders.has(dir)) dir = parentOf(dir);
    if (insideChanged(dir)) continue;
    list.add(dir);
    if (list.size > MAX_PATCH_LISTINGS) return null;
  }
  return [...list];
}

/**
 * The folders, among those just listed, to list with everything inside them: one the tree doesn't have
 * yet, and one that is itself among the changed paths (it may be another folder under the same name).
 */
export function foldersToWalk(entries: Entry[], listings: [string, Entry[]][], paths: string[]): string[] {
  const folders = foldersOf(entries);
  const changed = new Set(paths);
  const out = new Set<string>();
  for (const [, children] of listings)
    for (const child of children)
      if (child.is_dir && (!folders.has(child.path) || changed.has(child.path))) out.add(child.path);
  return [...out];
}

/**
 * `entries` with each folder of `listings` given its listed children, and each folder of `subtrees`
 * given everything listed inside it. What can no longer be reached from the root (inside a folder that
 * is gone, or that is now a file) is dropped. Entries that didn't change stay the same objects.
 */
export function patchTree(entries: Entry[], listings: [string, Entry[]][], subtrees: [string, Entry[]][]): Entry[] {
  const children = new Map<string, Entry[]>();
  const add = (entry: Entry) => {
    const parent = parentOf(entry.path);
    const siblings = children.get(parent);
    if (siblings) siblings.push(entry);
    else children.set(parent, [entry]);
  };
  for (const entry of entries) add(entry);
  for (const [dir, listed] of listings) children.set(dir, listed);
  for (const [dir, inside] of subtrees) {
    for (const key of [...children.keys()]) if (key === dir || key.startsWith(`${dir}/`)) children.delete(key);
    for (const entry of inside) add(entry);
  }
  const out: Entry[] = [];
  const walk = (dir: string) => {
    for (const entry of children.get(dir) ?? []) {
      out.push(entry);
      if (entry.is_dir) walk(entry.path);
    }
  };
  walk("");
  return out;
}
