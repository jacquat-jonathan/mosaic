// What moving or renaming a file or folder does to other vault paths ("Notes/a.md"). Bookmarks, open
// tabs and the file actions follow a move through these, as crates/mosaic-core/src/paths.rs does on
// the Rust side; fixtures/path-moves.json holds the cases both check.

/** Whether `path` is inside the folder `dir` (not `dir` itself). */
export function isInside(path: string, dir: string): boolean {
  return path.startsWith(dir) && path.charAt(dir.length) === "/";
}

/** Whether `path` is the folder `dir` or inside it. */
export function isSameOrInside(path: string, dir: string): boolean {
  return path === dir || isInside(path, dir);
}

/** Where moving `from` to `to` puts `path`: `to` for `from` itself, the same place under `to` for what
 *  is inside it, and null for anything else. */
export function movedPath(path: string, from: string, to: string): string | null {
  if (path === from) return to;
  return isInside(path, from) ? `${to}/${path.slice(from.length + 1)}` : null;
}

/** `path` after moving `from` to `to` (unchanged when the move doesn't touch it). */
export function remapPath(path: string, from: string, to: string): string {
  return movedPath(path, from, to) ?? path;
}
