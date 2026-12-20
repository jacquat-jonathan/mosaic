// Unsaved edits are journaled to the app's own storage (never the vault) shortly after each change, so
// a crash, a force-quit or a shutdown doesn't lose them. An entry goes when its note is saved or its
// changes are discarded; the next time the vault opens, what is left is offered back.
//
// A note in a window of its own (../noteWindow.ts) keeps its entries under a key of its own, which no
// other page writes: every window is a page of its own, and two pages reading, changing and writing
// one shared key would drop each other's entries (a lost entry is unsaved text lost after a crash).
// What note windows leave behind is moved to the main journal when a vault opens, and offered back
// with the rest; the journal of a window that is still open is left alone.

import { api } from "../ipc/api";
import { isCoreError, type FileKind } from "../ipc/types";
import { useUi } from "./ui";
import { useVault } from "./vault";
import { vaultOperation } from "./vaultSession";
import { useWorkspace } from "./workspace";
import { isNoteWindow, useNoteWindows } from "../noteWindow";
import { t } from "../i18n";

export interface JournalEntry {
  /** The vault's id, or its folder when it has no id: entries are only offered back in that vault. */
  vault: string;
  root: string;
  path: string;
  kind: FileKind;
  /** Hash of the file on disk the edits were made on. */
  baseHash: string;
  content: string;
  /** When the entry was written (ms since the epoch). */
  time: number;
}

const MAIN_KEY = "mosaic:unsaved-journal";
/** Every note window's journal key starts with this; the rest names one window, for its life. */
export const NOTE_WINDOW_KEY_PREFIX = "mosaic:unsaved-journal:window:";
let windowKey: string | null = null;
/** This note window's own key: made once per page, so no two windows ever write the same key. */
const ownWindowKey = () =>
  (windowKey ??= `${NOTE_WINDOW_KEY_PREFIX}${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`);
const journalKey = () => (isNoteWindow() ? ownWindowKey() : MAIN_KEY);

/** Tests play another window: the next journal written from a note window gets a new key. */
export function resetJournalWindowForTests() {
  windowKey = null;
}
/** How long after a change the journal is written. */
export const JOURNAL_DELAY_MS = 1000;
/** Larger buffers aren't journaled (local storage is small). */
export const JOURNAL_MAX_ENTRY = 1_000_000;
/** The whole journal stays under this many characters: the oldest entries go first. */
export const JOURNAL_MAX_TOTAL = 3_000_000;

const entryKey = (e: Pick<JournalEntry, "vault" | "path">) => `${e.vault}\u0000${e.path}`;

/** This window's journal. */
export function readJournal(key = journalKey()): Record<string, JournalEntry> {
  try {
    const saved = JSON.parse(localStorage.getItem(key) ?? "{}");
    return saved && typeof saved === "object" ? saved : {};
  } catch {
    return {};
  }
}

function writeJournal(entries: Record<string, JournalEntry>, key = journalKey()) {
  try {
    if (Object.keys(entries).length) localStorage.setItem(key, JSON.stringify(entries));
    else localStorage.removeItem(key);
  } catch {
    // Storage full or unavailable: the edits are still in memory and saved as usual.
  }
}

/** The keys of the journals note windows wrote, the open ones' included. */
function noteWindowKeys(): string[] {
  const keys: string[] = [];
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key?.startsWith(NOTE_WINDOW_KEY_PREFIX)) keys.push(key);
    }
  } catch {
    // Storage unavailable: nothing was journaled either.
  }
  return keys;
}

/**
 * Main window: takes over what note windows left unsaved when they went without saving (the app
 * closed or crashed; the newer entry wins when both journals hold a note). The journal of a window
 * that is still open in `vault` is not touched: its note isn't lost, it is being edited, and its key
 * is that page's to write.
 */
function adoptNoteWindowJournals(vault: string) {
  const open = new Set(useNoteWindows.getState().paths);
  const entries = readJournal(MAIN_KEY);
  const adopted: string[] = [];
  for (const key of noteWindowKeys()) {
    const left = readJournal(key);
    if (Object.values(left).some((e) => e.vault === vault && open.has(e.path))) continue;
    for (const [k, e] of Object.entries(left)) if (!entries[k] || entries[k].time < e.time) entries[k] = e;
    adopted.push(key);
  }
  if (!adopted.length) return;
  // The main journal first: a crash between the two writes leaves an entry twice, never nowhere.
  writeJournal(entries, MAIN_KEY);
  for (const key of adopted) writeJournal({}, key);
}

/** The journal's name for the open vault. */
function vaultKey(): { vault: string; root: string } | null {
  const v = useVault.getState().vault;
  if (!v) return null;
  return { vault: v.session?.vault_id || v.root, root: v.root };
}

/** Vaults whose journal was offered back this session: only then do their entries go with their buffers. */
const offered = new Set<string>();
/** Entries the person chose to be asked about again next time: kept although no buffer holds them. */
const deferred = new Set<string>();

/** Writes the open vault's unsaved buffers to the journal now, and drops the entries no longer unsaved. */
export function journalNow() {
  const at = vaultKey();
  if (!at) return;
  const entries = readJournal();
  const { buffers } = useWorkspace.getState();
  const now = Date.now();
  // A note window's journal holds its own entries only (a rename leaves one behind under the old
  // path); the main window's holds what it has offered back.
  const mine = isNoteWindow() || offered.has(at.vault);
  for (const [k, e] of Object.entries(entries)) {
    const b = buffers[e.path];
    if (mine && e.vault === at.vault && !deferred.has(k) && !(b?.dirty && !b.readOnly)) delete entries[k];
  }
  for (const b of Object.values(buffers)) {
    if (!b.dirty || b.readOnly || b.content === null) continue;
    const k = entryKey({ vault: at.vault, path: b.path });
    if (b.content.length > JOURNAL_MAX_ENTRY) {
      delete entries[k];
      continue;
    }
    if (entries[k]?.content === b.content && entries[k].baseHash === b.baseHash) continue;
    entries[k] = { ...at, path: b.path, kind: b.kind, baseHash: b.baseHash, content: b.content, time: now };
  }
  let total = Object.values(entries).reduce((n, e) => n + e.content.length, 0);
  for (const e of Object.values(entries).sort((a, b) => a.time - b.time)) {
    if (total <= JOURNAL_MAX_TOTAL) break;
    total -= e.content.length;
    delete entries[entryKey(e)];
  }
  writeJournal(entries);
}

/** Whether the open vault's journal holds `path`. */
function journaled(path: string): boolean {
  const at = vaultKey();
  return !!at && entryKey({ vault: at.vault, path }) in readJournal();
}

/** Forgets the open vault's entries for `paths` (their changes were knowingly discarded). */
export function forgetJournaled(paths: string[]) {
  const at = vaultKey();
  if (!at || !paths.length) return;
  const entries = readJournal();
  for (const path of paths) {
    const k = entryKey({ vault: at.vault, path });
    deferred.delete(k);
    delete entries[k];
  }
  writeJournal(entries);
}

/** Keeps the journal in step with the open buffers. */
export function startUnsavedJournal(): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stop = useWorkspace.subscribe((s, prev) => {
    if (s.buffers === prev.buffers) return;
    // Saved (or discarded) now: its entry goes at once, whichever vault is open a second later.
    const done = Object.values(prev.buffers)
      .filter((b) => b.dirty && s.buffers[b.path] && !s.buffers[b.path].dirty)
      .map((b) => b.path);
    if (done.length && done.some((path) => journaled(path))) forgetJournaled(done);
    clearTimeout(timer);
    timer = setTimeout(journalNow, JOURNAL_DELAY_MS);
  });
  return () => {
    clearTimeout(timer);
    stop();
  };
}

const fileName = (path: string) => path.split("/").pop() ?? path;

/**
 * Offers back the edits journaled for the open vault that were never saved: restored as unsaved
 * changes when the file is as they left it, as a conflict when it changed since, or as a deleted
 * file's draft when it is gone. Declined twice (restore, then discard), an entry is offered again
 * next time.
 */
export async function recoverUnsavedEdits() {
  const at = vaultKey();
  if (!at || isNoteWindow()) return;
  const current = vaultOperation();
  adoptNoteWindowJournals(at.vault);
  const mine = Object.values(readJournal())
    .filter((e) => e.vault === at.vault)
    .sort((a, b) => a.time - b.time);
  for (const e of mine) {
    let disk: Awaited<ReturnType<typeof api.read>> | null = null;
    try {
      disk = await api.read(e.path);
    } catch (err) {
      // Unreadable for now (an offline disk): offered again next time.
      if (!(isCoreError(err) && err.code === "not_found")) continue;
    }
    if (!current()) return;
    if (disk && disk.content === e.content) {
      // Saved after all.
      forgetJournaled([e.path]);
      continue;
    }
    const name = fileName(e.path);
    const why = !disk
      ? t("The note isn't on disk any more. Restore them to save it again.")
      : disk.hash === e.baseHash
        ? t("Restore them, or discard them to keep the note as it is on disk.")
        : t("The note changed on disk since. Restore them to compare with what is on disk.");
    const restore = await useUi.getState().ask({
      title: t("Recover unsaved changes to “{name}”?", { name }),
      body: t("Mosaic closed before your last changes to “{name}” were saved. {why}", { name, why }),
      confirmLabel: t("Restore changes"),
    });
    if (!current()) return;
    if (!restore) {
      const discard = await useUi.getState().ask({
        title: t("Discard the unsaved changes to “{name}”?", { name }),
        body: t("They can't be recovered afterwards. Cancel to be asked again the next time this vault opens."),
        confirmLabel: t("Discard changes"),
        danger: true,
      });
      if (!current()) return;
      if (discard) forgetJournaled([e.path]);
      else deferred.add(entryKey(e));
      continue;
    }
    deferred.delete(entryKey(e));
    await useWorkspace.getState().open(e.path, { newTab: true });
    if (!current()) return;
    if (!useWorkspace.getState().buffers[e.path]) {
      // Not opened (the person stayed on a draft): kept, and offered again next time.
      deferred.add(entryKey(e));
      continue;
    }
    if (disk && disk.hash === e.baseHash) {
      // As they left it: the changes are unsaved edits again, and save as usual.
      useWorkspace.getState().replaceContent(e.path, e.content);
      continue;
    }
    useWorkspace.setState((s) => {
      const b = s.buffers[e.path];
      if (!b) return s;
      const restored = {
        ...b,
        kind: disk ? b.kind : e.kind,
        content: e.content,
        baseHash: e.baseHash,
        dirty: true,
        error: null,
        version: b.version + 1,
        // Changed since: the conflict bar compares and lets the person choose. Gone: the deleted bar.
        ...(disk ? { conflict: { diskHash: disk.hash }, deleted: false } : { conflict: null, deleted: true }),
      };
      return { buffers: { ...s.buffers, [e.path]: restored } };
    });
  }
  offered.add(at.vault);
  journalNow();
}
