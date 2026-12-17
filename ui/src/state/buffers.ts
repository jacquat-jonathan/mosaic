// The save pipeline of the open files: the text buffer type, each file's pending autosave or retry and
// write in flight, the app's own writes and renames that the watcher will report, and the timings.
// useWorkspace (workspace.ts) drives it; nothing here reads a store.

import type { FileKind } from "../ipc/types";
import { isSameOrInside } from "../paths";

export interface Buffer {
  path: string;
  kind: FileKind;
  /** `null` for binary files (images, PDF). */
  content: string | null;
  /** Hash of the content on disk that this buffer is based on. */
  baseHash: string;
  dirty: boolean;
  /** Set when disk and buffer diverged; the UI asks the user what to do. */
  conflict: { diskHash: string | null } | null;
  deleted: boolean;
  error: string | null;
  /** Bumped when content is replaced from disk, so editors know to reload. */
  version: number;
  /** A hidden file shown with "Show hidden files and folders": view-only, never saved. */
  readOnly?: boolean;
  /** The file's line break when it isn't "\n". Editors work in "\n"; edits are stored with this. */
  eol?: "\r\n" | "\r";
  /** The editor that made the last edit; other editors showing this buffer (a split) apply it. */
  editedBy?: unknown;
}

/** The line break a text uses, when it isn't "\n" (the first one found decides). */
export function eolOf(content: string | null): Buffer["eol"] {
  const found = content ? /\r\n?|\n/.exec(content)?.[0] : undefined;
  return found === "\r\n" || found === "\r" ? found : undefined;
}

/**
 * The save pipeline of one open file. Keyed by the file's current path and re-keyed when it is renamed
 * or moved, so a pending autosave or retry follows the file instead of firing at its old path.
 */
export interface SaveState {
  /** The file's current path (updated by `renamed`). */
  path: string;
  /** The pending autosave or retry. */
  timer?: ReturnType<typeof setTimeout>;
  /** The save in flight, including the follow-up asked for while it ran. */
  running: Promise<void> | null;
  /** A save was asked for while one was in flight: write again when it returns. */
  again: boolean;
  /** The file changed on disk while a save was in flight: check it again when the save returns. */
  recheck: boolean;
  /** Failed saves in a row: the next retry waits RETRY_MS doubled that many times, at most RETRY_MAX_MS. */
  failures: number;
}
export const pipelines = new Map<string, SaveState>();
export const pipelineFor = (path: string): SaveState => {
  let p = pipelines.get(path);
  if (!p) {
    p = { path, running: null, again: false, recheck: false, failures: 0 };
    pipelines.set(path, p);
  }
  return p;
};
/** Drops a file's pending autosave (its changes are being discarded or replaced from disk). */
export function cancelSave(path: string) {
  const p = pipelines.get(path);
  if (!p) return;
  clearTimeout(p.timer);
  p.timer = undefined;
  p.again = false;
}

/**
 * Sources of in-app renames and moves in flight. The watcher reports the old path as gone before the
 * rename command returns; that is not a deletion, and the tab is remapped when the command resolves.
 */
const renameSources = new Map<string, number>();
export const underRename = (path: string) => {
  for (const from of renameSources.keys()) if (isSameOrInside(path, from)) return true;
  return false;
};
/** The app's own writes, by path and when they returned: the watcher's report of one is its echo. */
export const ownWrites = new Map<string, number>();
/** How long after a save the watcher's report of that path is taken for its echo. */
export const OWN_WRITE_ECHO_MS = 2000;
/** Whether a change reported at `path` is the echo of a save the app just made. */
export function isOwnWriteEcho(path: string, now = Date.now()): boolean {
  const at = ownWrites.get(path);
  if (at === undefined) return false;
  if (now - at < OWN_WRITE_ECHO_MS) return true;
  ownWrites.delete(path);
  return false;
}

/** Resolves once no save of `path`, or of a file inside it, is on its way to disk. */
export async function savesSettled(path: string): Promise<void> {
  const running = [...pipelines.values()]
    .filter((p) => p.running && isSameOrInside(p.path, path))
    .map((p) => p.running);
  await Promise.all(running.map((r) => r?.catch(() => {})));
}

/** Marks `from` as being renamed or moved by the app until the returned function is called. */
export function holdRenameSource(from: string): () => void {
  renameSources.set(from, (renameSources.get(from) ?? 0) + 1);
  let done = false;
  return () => {
    if (done) return;
    done = true;
    const left = (renameSources.get(from) ?? 1) - 1;
    if (left > 0) renameSources.set(from, left);
    else renameSources.delete(from);
  };
}
export const AUTOSAVE_MS = 400;
export const RETRY_MS = 1000;
export const RETRY_MAX_MS = 30_000;
/** How long quitting or switching vaults waits for saves before asking about what is still unsaved. */
export const FLUSH_MS = 5000;

/** Buffers whose changes would be lost if they went now. */
export const unsavedPaths = (buffers: Record<string, Buffer>) =>
  Object.values(buffers)
    .filter((b) => b.dirty && !b.readOnly)
    .map((b) => b.path);

export function clearTimers() {
  for (const p of pipelines.values()) clearTimeout(p.timer);
  pipelines.clear();
}

/**
 * Puts this module's state back for the next test. Tests only.
 * By kind of value: a counter that guards against stale work (an epoch or generation) is bumped,
 * never rewound, so work still in flight from an earlier test finds itself stale; a held promise goes
 * back to its initial value; a timer is cleared; a subscription is unlistened through its stored
 * function, then its flag or handle is reset; anything else goes back to its declared initial value.
 * The saves in flight that `pipelines` holds are dropped with it.
 */
export function resetBuffersForTests() {
  // Timers: cleared, then the maps go back to empty.
  for (const p of pipelines.values()) clearTimeout(p.timer);
  pipelines.clear();
  ownWrites.clear();
  renameSources.clear();
}
