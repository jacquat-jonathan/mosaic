// File history, like the core's (crates/mosaic-core/src/history.rs), much simplified.

import type { Version } from "../types";
import { M, type MockOperation, type MockVersion } from "./state";
import { files, err, hash, write } from "./files";

export function track(
  path: string,
  action: Version["action"],
  content: string | null,
  extra: Partial<MockVersion> = {},
) {
  M.versions.push({
    id: M.nextVersion++,
    path,
    time: Date.now(),
    source: "app",
    actor: null,
    action,
    hash: content === null ? "" : hash(content),
    size: content?.length ?? 0,
    from_path: null,
    content,
    // Like the core: a change made within an operation belongs to it; the text kept before it doesn't.
    ...(M.operation && action !== "before" ? { operation: { ...M.operation, changes: 0 } } : {}),
    ...extra,
  });
}
/** Like `History::keep_before`: before a file's first tracked change, or a change made outside
 *  history, its current text is kept so the change can be undone. */
export function keepBefore(path: string) {
  const current = files.get(path);
  if (!current) return;
  const last = M.versions.filter((v) => v.path === path).pop();
  if (!last || last.hash !== hash(current.content)) track(path, "before", current.content);
}

/** A version as a command returns it: without its text, and with how many changes its operation made. */
export function shownVersion({ content: _content, bytes: _bytes, ...version }: MockVersion): Version {
  if (!version.operation) return version;
  const changes = M.versions.filter((v) => v.operation?.id === version.operation?.id).length;
  return { ...version, operation: { ...version.operation, changes } };
}

/** Undoes the change version `id` recorded and returns its path, like `FileService::undo_change`:
 *  a file that changed again since is a conflict. */
export function undoVersion(id: unknown): string {
  const v = M.versions.find((x) => x.id === id);
  if (!v) throw err("not_found", "change not found");
  const cur = files.get(v.path);
  if (v.action === "created") files.delete(v.path);
  else if (v.action === "deleted") write(v.path, v.bytes ?? v.content ?? "");
  else {
    if (cur && hash(cur.content) !== v.hash)
      throw { code: "conflict", message: `${v.path} changed since`, current_hash: hash(cur.content) };
    const prev = M.versions.filter((x) => x.path === v.path && x.id < v.id && x.content !== null).pop();
    if (!prev) throw err("invalid", "no earlier version");
    write(v.path, prev.content ?? "");
    track(v.path, "restored", prev.content);
  }
  return v.path;
}

/** The undo's name for an operation: undoing an undo does it again. */
export function undoSummary(summary: string): string {
  if (summary.startsWith("Undid: ")) return `Redid: ${summary.slice(7)}`;
  return `Undid: ${summary.startsWith("Redid: ") ? summary.slice(7) : summary}`;
}

/** Starts an operation: `replace` marks one that later batches of the same replace may join. */
export function beginOperation(
  summary: string,
  bookmarks: [string, string][] = [],
  replace?: MockOperation["replace"],
): number {
  const id = M.nextOperation++;
  M.operations.set(id, { summary, bookmarks, ...(replace ? { replace } : {}) });
  return id;
}

/** Runs `work`; the versions it tracks belong to operation `id` (like the core's `within_operation`). */
export function withinOperation<T>(id: number, work: () => T): T {
  M.operation = { id, summary: M.operations.get(id)?.summary ?? "" };
  try {
    return work();
  } finally {
    M.operation = null;
  }
}
