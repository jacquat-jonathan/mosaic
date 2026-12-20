// Moving files and folders to the Trash, and undoing that, like the core's
// (crates/mosaic-core/src/api/trash.rs): one deletion is one operation, kept only when every file in
// it can be, and its undo brings everything back or, when a name is taken again, nothing.

import type { FailedLink, OperationUndone, Trashed } from "../bindings";
import { M, type MockOperation, type MockVersion } from "./state";
import { isTextKind, kindOf } from "../kinds";
import { dirs, err, exists, files, hash, norm, storedPath, write } from "./files";
import { beginOperation, track, undoSummary, withinOperation } from "./history";

/** Like `TRASH_UNDO_MAX_FILES`, `TRASH_UNDO_MAX_BYTES` and `history::MAX_BYTES`. */
const MAX_FILES = 500;
const MAX_TOTAL = 50 * 1024 * 1024;
const MAX_FILE = 2 * 1024 * 1024;

const under = (p: string, dir: string) => p === dir || p.startsWith(`${dir}/`);
const name = (p: string) => p.split("/").pop() ?? p;

/** Like `FileService::trash`: `summary` names a redo. */
export function mockTrash(paths: string[], summary?: string): Trashed {
  const spelled = [...new Set(paths.map((p) => storedPath(norm(p))))];
  if (spelled.some((p) => !p)) throw err("invalid_path", "cannot delete the vault root");
  const top = spelled.filter((p) => !spelled.some((q) => q !== p && under(p, q)));
  if (!top.length) throw err("invalid", "nothing to move to the Trash");
  // What bringing it back needs, or null when it can't all be kept.
  let kept: { files: [string, string][]; folders: string[] } | null = { files: [], folders: [] };
  let total = 0;
  for (const p of top) {
    if (!kept) break;
    if ([...M.hiddenFiles.keys()].some((h) => under(h, p))) kept = null;
    for (const [path, file] of [...files].filter(([k]) => under(k, p))) {
      total += file.content.length;
      if (!kept || file.content.length > MAX_FILE || kept.files.length >= MAX_FILES || total > MAX_TOTAL) {
        kept = null;
        break;
      }
      kept.files.push([path, file.content]);
    }
    kept?.folders.push(...[...dirs].filter((d) => under(d, p)).sort());
  }
  const deleted: string[] = [];
  let failure: unknown = null;
  for (const p of top) {
    if (!exists(p)) {
      failure = err("not_found", `not found: ${p}`);
      break;
    }
    for (const h of [...M.hiddenFiles.keys()]) if (under(h, p)) M.hiddenFiles.delete(h);
    for (const k of [...files.keys()]) if (under(k, p)) files.delete(k);
    for (const d of [...dirs]) if (under(d, p)) dirs.delete(d);
    deleted.push(p);
  }
  const gone = (p: string) => deleted.some((d) => under(p, d));
  let operation: number | null = null;
  if (kept && deleted.length && !M.operation) {
    operation = beginOperation(
      summary ??
        (deleted.length === 1
          ? `Moved “${name(deleted[0])}” to the Trash`
          : `Moved ${deleted.length} items to the Trash`),
    );
    M.operations.get(operation)!.trash = { paths: deleted, folders: kept.folders.filter(gone) };
  }
  const record = () => {
    for (const [path, content] of kept?.files ?? [])
      if (gone(path)) track(path, "deleted", ...binaryAware(path, content, true));
  };
  if (operation === null) record();
  else withinOperation(operation, record);
  if (failure) throw failure;
  return { deleted, proposed: [], operation };
}

/** What history keeps of a file's content, like core: a note's text, or a binary file's hash and
 *  size only, with its bytes when it goes to the Trash (`record_deleted_bytes`). */
function binaryAware(path: string, content: string, keep = false): [string | null, Partial<MockVersion>] {
  if (isTextKind(kindOf(path))) return [content, {}];
  return [null, { hash: hash(content), size: content.length, ...(keep ? { bytes: content } : {}) }];
}

/** Like `FileService::undo_trash`. */
export function undoTrash(
  id: number,
  operation: MockOperation,
  trash: NonNullable<MockOperation["trash"]>,
): OperationUndone {
  const versions = M.versions.filter((v) => v.operation?.id === id && v.action === "deleted");
  for (const p of [...trash.paths, ...versions.map((v) => v.path)])
    if (exists(p)) throw err("already_exists", `already exists: ${storedPath(p)}`);
  const undo = beginOperation(undoSummary(operation.summary));
  M.operations.get(undo)!.untrash = trash.paths;
  const restored: string[] = [];
  withinOperation(undo, () => {
    for (const folder of trash.folders) {
      dirs.add(folder);
    }
    for (const v of versions) {
      const content = v.bytes ?? v.content ?? "";
      write(v.path, content);
      track(v.path, "restored", ...binaryAware(v.path, content));
      restored.push(v.path);
    }
  });
  const kept = restored.length > 0 || trash.folders.length > 0;
  if (!kept) M.operations.delete(undo);
  return {
    summary: operation.summary,
    restored,
    skipped: [],
    proposed: [],
    bookmarks: 0,
    operation: kept ? undo : null,
  };
}

/** Like `FileService::redo_trash`: what the undo brought back goes to the Trash again. */
export function redoTrash(id: number, operation: MockOperation, paths: string[]): OperationUndone {
  const skipped: FailedLink[] = paths.filter((p) => !exists(p)).map((path) => ({ path, error: "it is gone" }));
  const present = paths.filter(exists);
  if (!present.length) throw err("not_found", `operation ${id}`);
  const trashed = mockTrash(present, undoSummary(operation.summary));
  return {
    summary: operation.summary,
    restored: trashed.deleted,
    skipped,
    proposed: [],
    bookmarks: 0,
    operation: trashed.operation,
  };
}
