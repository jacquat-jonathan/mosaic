// What moving or renaming a file or folder does to other vault paths ("Notes/a.md"). Bookmarks, open
// tabs, template folders and the file actions follow a move through these, as
// crates/mosaic-core/src/paths.rs does on the Rust side; fixtures/path-moves.json holds the cases both
// check. Folder names compare as APFS's default does, ignoring letter case and Unicode composition:
// on a Mac "notes/a.md" is the file in "Notes". What follows the folder keeps its own spelling.

/** How the core compares paths (`settings::path_key`): composed, then lower case. */
const key = (path: string) => path.normalize("NFC").toLowerCase().normalize("NFC");

/** The rest of `path` below the folder `dir` when `path` is `dir` or inside it: "" for `dir` itself,
 *  "a/b" for `dir/a/b`, null otherwise. The vault root ("") holds no other path here. */
export function restBelow(path: string, dir: string): string | null {
  if (!dir) return path ? null : "";
  const n = dir.split("/").length;
  const parts = path.split("/");
  if (parts.length < n || key(parts.slice(0, n).join("/")) !== key(dir)) return null;
  return parts.slice(n).join("/");
}

/** Whether `path` is inside the folder `dir` (not `dir` itself). */
export function isInside(path: string, dir: string): boolean {
  return !!restBelow(path, dir);
}

/** Whether `path` is the folder `dir` or inside it. */
export function isSameOrInside(path: string, dir: string): boolean {
  return restBelow(path, dir) !== null;
}

/** Where moving `from` to `to` puts `path`: `to` for `from` itself, the same place under `to` for what
 *  is inside it, and null for anything else. */
export function movedPath(path: string, from: string, to: string): string | null {
  const rest = restBelow(path, from);
  if (rest === null) return null;
  return rest ? `${to}/${rest}` : to;
}

/** `path` after moving `from` to `to` (unchanged when the move doesn't touch it). */
export function remapPath(path: string, from: string, to: string): string {
  return movedPath(path, from, to) ?? path;
}

export function parentOf(path: string): string {
  const i = path.lastIndexOf("/");
  return i < 0 ? "" : path.slice(0, i);
}

export function baseName(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

export function joinPath(dir: string, name: string): string {
  return dir ? `${dir}/${name}` : name;
}

/** First free "<stem>.<ext>", "<stem> 1.<ext>", … among existing paths. */
export function uniquePath(existing: Set<string>, dir: string, stem: string, ext: string): string {
  const dot = ext ? `.${ext}` : "";
  for (let i = 0; ; i++) {
    const p = joinPath(dir, `${i === 0 ? stem : `${stem} ${i}`}${dot}`);
    if (!existing.has(p.toLowerCase())) return p;
  }
}

/** Paths from `a` to `b` (inclusive, either order) in the visible `order`; just `[b]` if `a` isn't visible. */
export function rangeBetween(order: string[], a: string | null, b: string): string[] {
  const j = order.indexOf(b);
  const i = a === null ? -1 : order.indexOf(a);
  if (i < 0 || j < 0) return [b];
  return order.slice(Math.min(i, j), Math.max(i, j) + 1);
}

/** Drops paths that sit inside another path of the list, so a folder and its contents move once. */
export function topLevel(paths: string[]): string[] {
  const set = new Set(paths);
  return paths.filter((p) => {
    for (let d = parentOf(p); d; d = parentOf(d)) if (set.has(d)) return false;
    return true;
  });
}
