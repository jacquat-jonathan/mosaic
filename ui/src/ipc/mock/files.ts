// The mock vault's files and folders (case-insensitive like APFS), its hidden files, and the path
// and generation checks the commands share.

import type { CoreError, Entry } from "../types";
import { kindOf } from "../kinds";
import { M } from "./state";
import { echo } from "./events";

interface MockFile {
  content: string;
  mtime: number;
  unreadable?: boolean;
}

/** Like APFS: a path is found whatever the case it's asked in, and keeps the case it was made with. */
const fold = (p: string) => p.normalize("NFC").toLowerCase();

/** The vault's files by path, case-insensitive like APFS; every change is echoed like the watcher. */
class PathMap<V> extends Map<string, V> {
  private stored = new Map<string, string>();
  /** The path as it is stored, in the case it was created with. */
  storedKey(key: string) {
    return this.stored.get(fold(key));
  }
  override get(key: string) {
    const at = this.stored.get(fold(key));
    return at === undefined ? undefined : super.get(at);
  }
  override has(key: string) {
    return this.stored.has(fold(key));
  }
  override set(key: string, value: V) {
    // `stored` is unset while Map's constructor runs; nothing is added then.
    if (!this.stored) return super.set(key, value);
    const at = this.stored.get(fold(key)) ?? key;
    this.stored.set(fold(key), at);
    echo(at);
    return super.set(at, value);
  }
  override delete(key: string) {
    const at = this.stored.get(fold(key));
    if (at === undefined) return false;
    this.stored.delete(fold(key));
    echo(at);
    return super.delete(at);
  }
  override clear() {
    this.stored.clear();
    super.clear();
  }
}
/** The vault's folders, case-insensitive like `PathMap`. */
class PathSet extends Set<string> {
  private stored = new Map<string, string>();
  storedKey(key: string) {
    return this.stored.get(fold(key));
  }
  override has(key: string) {
    return this.stored.has(fold(key));
  }
  override add(key: string) {
    if (!this.stored) return super.add(key);
    if (this.stored.has(fold(key))) return this;
    this.stored.set(fold(key), key);
    echo(key);
    return super.add(key);
  }
  override delete(key: string) {
    const at = this.stored.get(fold(key));
    if (at === undefined) return false;
    this.stored.delete(fold(key));
    echo(at);
    return super.delete(at);
  }
  override clear() {
    this.stored.clear();
    super.clear();
  }
}

export const files = new PathMap<MockFile>();

/** A file's text as the mock holds it now, read without waiting: browser tests read it while the page
 *  unloads (a language change reloads the page, and the mock vault with it). */
export const mockFileText = (path: string): string | null => files.get(norm(path))?.content ?? null;
export const dirs = new PathSet();
/** A path in the case the vault stores it, if it exists. */
export const storedPath = (p: string) => files.storedKey(p) ?? dirs.storedKey(p) ?? p;

/** Adds a hidden file to the mock vault (tests). */
export function mockHiddenFile(path: string, content: string) {
  M.hiddenFiles.set(path, content);
}

const isHiddenName = (name: string) => name.startsWith(".");
/** Mirrors `vault::is_internal`: never shown, even with hidden files on. */
const isInternalName = (name: string) =>
  name === ".git" ||
  name === ".mosaic" ||
  name.startsWith(".mosaic-") ||
  name === ".DS_Store" ||
  (isHiddenName(name) && name.endsWith(".icloud"));
export const isHiddenMockPath = (p: string) => p.split("/").some(isHiddenName);

export function showHiddenOn() {
  return !!M.vaultPreferences.get(M.mockRoot)?.show_hidden_files;
}

/** `norm` that allows hidden segments except internal ones (`normalize_shown`). */
export function normShown(p: unknown): string {
  const s = String(p ?? "").replace(/\\/g, "/");
  const parts = s.split("/").filter((x) => x && x !== ".");
  if (s.startsWith("/") || parts.includes("..") || parts.some(isInternalName))
    throw err("invalid_path", `${s} (hidden)`);
  return parts.join("/");
}

function hiddenEntry(path: string, isDir: boolean): Entry {
  return {
    path,
    name: path.split("/").pop() ?? path,
    is_dir: isDir,
    kind: isDir ? null : kindOf(path),
    size: isDir ? 0 : (M.hiddenFiles.get(path)?.length ?? 0),
    mtime: 0,
  };
}

/** `list_shown`: hidden entries too, never walking inside a hidden folder. */
export function listShown(dir: string, recursive: boolean): Entry[] {
  const shown = new Map<string, boolean>();
  for (const file of M.hiddenFiles.keys()) {
    const parts = file.split("/");
    if (parts.some(isInternalName)) continue;
    for (let i = 1; i <= parts.length; i++) {
      const p = parts.slice(0, i).join("/");
      if (isHiddenMockPath(p)) shown.set(p, shown.get(p) || i < parts.length);
    }
  }
  const parentOf = (p: string) => p.slice(0, Math.max(0, p.lastIndexOf("/")));
  const childOf = (p: string) => parentOf(p) === dir;
  if (isHiddenMockPath(dir)) {
    if (!shown.get(dir)) throw err("not_found", `not found: ${dir}`);
    return [...shown].filter(([p]) => childOf(p)).map(([p, isDir]) => hiddenEntry(p, isDir));
  }
  // Like core's list_into: each folder's entries, hidden ones among them, folders first and then by
  // lowercase name, each folder followed by its contents; hidden folders aren't walked.
  const byName = (a: Entry, b: Entry) => {
    const [x, y] = [a.name.toLowerCase(), b.name.toLowerCase()];
    return Number(b.is_dir) - Number(a.is_dir) || (x < y ? -1 : x > y ? 1 : 0);
  };
  const walk = (folder: string): Entry[] =>
    [
      ...list(folder, false),
      ...[...shown].filter(([p]) => parentOf(p) === folder).map(([p, isDir]) => hiddenEntry(p, isDir)),
    ]
      .sort(byName)
      .flatMap((e) => (recursive && e.is_dir && !isHiddenMockPath(e.path) ? [e, ...walk(e.path)] : [e]));
  return walk(dir);
}

/** An external replacement after indexing: keep the indexed backlink, but reads now fail. */
export function mockExternalDirectory(path: string) {
  const file = files.get(norm(path));
  if (!file) throw err("not_found", path);
  file.unreadable = true;
}

/** Another program deletes the file, and the watcher reports it: nothing is kept to bring it back. */
export function mockExternalDelete(path: string) {
  if (!files.delete(norm(path))) throw err("not_found", path);
}

export function addParents(p: string) {
  const parts = p.split("/");
  for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join("/"));
}

export function err(code: CoreError["code"], message: string): CoreError {
  return { code, message, current_hash: null };
}

export function norm(p: unknown): string {
  const s = String(p ?? "").replace(/\\/g, "/");
  if (s.startsWith("/")) throw err("invalid_path", `${s} (must be relative to the vault)`);
  const parts = s.split("/").filter((x) => x && x !== ".");
  if (parts.some((x) => x === "..")) throw err("invalid_path", `${s} (.. is not allowed)`);
  if (parts.some((x) => x.startsWith("."))) throw err("invalid_path", `${s} (hidden)`);
  return parts.join("/");
}

export function hash(s: string): string {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
  return (h >>> 0).toString(16);
}

function entry(path: string): Entry {
  const isDir = dirs.has(path);
  const f = files.get(path);
  return {
    path,
    name: path.split("/").pop() ?? path,
    is_dir: isDir,
    kind: isDir ? null : kindOf(path),
    size: f?.content.length ?? 0,
    mtime: f?.mtime ?? 0,
  };
}

export function list(dir: string, recursive: boolean): Entry[] {
  const prefix = dir ? `${dir}/` : "";
  const children = [...dirs, ...files.keys()].filter(
    (p) => p.startsWith(prefix) && !p.slice(prefix.length).includes("/") && p !== dir,
  );
  const sorted = [...new Set(children)]
    .map(entry)
    .sort((a, b) => Number(b.is_dir) - Number(a.is_dir) || a.name.toLowerCase().localeCompare(b.name.toLowerCase()));
  return sorted.flatMap((e) => (recursive && e.is_dir ? [e, ...list(e.path, true)] : [e]));
}

export function exists(p: string) {
  return files.has(p) || dirs.has(p);
}

export function write(p: string, content: string) {
  files.set(p, { content, mtime: Date.now() });
  addParents(p);
  return { path: p, hash: hash(content) };
}
/** Like `AppState::get_for`: a change meant for another activation is refused. An empty generation
 *  comes only from test fixtures without a session (see `sessionGeneration`). */
export function checkGeneration(generation: unknown) {
  if (typeof generation === "string" && generation !== "" && generation !== String(M.mockGeneration))
    throw err("stale_session", "The vault changed. Try again.");
}

/**
 * Like `get_for` for the workflow commands: once a vault is open, a generation from another activation,
 * or an empty one, is refused. Fixtures that call the mock directly without one are served.
 */
export function checkWorkflowGeneration(generation: unknown) {
  if (M.opened && typeof generation === "string" && generation !== String(M.mockGeneration))
    throw err("stale_session", "The vault changed. Try again.");
}

/** The mock vault's files as tree entries (enough for link resolution). */
export function fileEntries(): Entry[] {
  return [...files.keys()].map((path) => ({ path, is_dir: false }) as Entry);
}

export function notInMock(cmd: string): never {
  throw err("invalid", `mock: ${cmd} is only available in the app`);
}
