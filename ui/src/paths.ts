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
