import { bindVaultSession, sessionGeneration, vaultOperation } from "./vaultSession";
import { create } from "zustand";
import { usePlanning } from "./planning";
import { useChat, listenToChat } from "./chat";
import { api } from "../ipc/api";
import { errorMessage, type Entry, type UnfinishedRename, type VaultInfo } from "../ipc/types";
import { holdRenameSource, savesSettled, useWorkspace } from "./workspace";
import { loadVaultPreferences, vaultPrefs } from "./vaultPreferences";
import { prefs } from "./settings";
import { useUi } from "./ui";
import { leaveWorkspace } from "./unsaved";
import { recoverUnsavedEdits } from "./journal";
import { isHiddenPath } from "../hidden";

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

/** Maps a path through a move of `from` to `to` (also for paths inside a moved folder). */
export function remapPath(p: string, from: string, to: string): string {
  return p === from ? to : p.startsWith(`${from}/`) ? to + p.slice(from.length) : p;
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

const showHidden = () => !!vaultPrefs().show_hidden_files;

/** `hidden` with `dir`'s hidden children replaced by `children`: what was inside a replaced child goes too. */
export function withHiddenChildren(hidden: Entry[], dir: string, children: Entry[]): Entry[] {
  const replaced = (path: string) => {
    const rest = dir ? (path.startsWith(`${dir}/`) ? path.slice(dir.length + 1) : null) : path;
    return rest !== null && isHiddenPath(joinPath(dir, rest.split("/")[0]));
  };
  return [...hidden.filter((e) => !replaced(e.path)), ...children.filter((e) => isHiddenPath(e.path))];
}

/**
 * Lists the hidden children of each folder in `dirs`, then of every expanded hidden folder found, level
 * by level. The core never walks inside a hidden folder, so this is what bounds the cost of a large
 * `.venv/`: one listing per hidden folder that is open in the tree.
 */
async function listHidden(dirs: string[], expanded: Set<string>): Promise<[string, Entry[]][]> {
  const queue = [...dirs];
  const seen = new Set<string>();
  const listings: [string, Entry[]][] = [];
  while (queue.length) {
    const dir = queue.shift()!;
    if (seen.has(dir)) continue;
    seen.add(dir);
    // A folder that is gone (or can't be read now) has no children to show.
    const children = await api.list(dir, false, true).catch(() => [] as Entry[]);
    listings.push([dir, children]);
    for (const child of children)
      if (child.is_dir && isHiddenPath(child.path) && expanded.has(child.path)) queue.push(child.path);
  }
  return listings;
}

/** `hidden` with each listing of `listHidden` applied in order. */
const withListings = (hidden: Entry[], listings: [string, Entry[]][]) =>
  listings.reduce((out, [dir, children]) => withHiddenChildren(out, dir, children), hidden);

interface VaultState {
  vault: VaultInfo | null;
  entries: Entry[];
  /**
   * Hidden files and folders the tree shows while "Show hidden files and folders" is on (see hidden.ts).
   * Kept out of `entries`, so links, search, the quick switcher and the rest of the app never see them.
   */
  hiddenEntries: Entry[];
  expanded: Set<string>;
  /** Path currently being renamed inline in the tree. */
  renaming: string | null;
  error: string | null;
  /** Bumped on every change to vault content, so derived views (backlinks, tags) refetch. */
  revision: number;
  indexing: { done: number; total: number } | null;
  /** Frontmatter aliases: [alias, path]. */
  aliases: [string, string][];
  /** The vault folder disappeared (unmounted disk, moved folder). */
  offline: boolean;
  /** Tree selection (multi-select with ⌘ / ⇧ click). */
  selected: Set<string>;
  /** Where a ⇧-click (or ⇧-arrow) range starts. */
  anchor: string | null;
  /** The keyboard cursor: where arrow keys move from, the moving end of a ⇧ range. */
  cursor: string | null;
  /** Bookmarked vault-relative paths, in the user's order. */
  bookmarks: string[];
  /** Moves whose links didn't all follow; each gets a banner with Fix links. */
  unfinishedRenames: UnfinishedRename[];

  openVault(path: string, options?: { preserveWorkspace?: boolean }): Promise<void>;
  refresh(): Promise<void>;
  /** Runs `fn` (several moves or deletions) with one listing of the tree at the end, not one per item. */
  batch<T>(fn: () => Promise<T>): Promise<T>;
  /** Re-lists the hidden children of these folders (see `startVaultSync`). */
  refreshHidden(dirs: string[]): Promise<void>;
  toggle(dir: string, open?: boolean): void;
  revealParents(path: string): void;
  setRenaming(path: string | null): void;
  newFile(dir: string, stem: string, ext: string, content?: string): Promise<string | null>;
  newFolder(dir: string): Promise<string | null>;
  rename(from: string, to: string): Promise<string | null>;
  /** Rewrites the links an unfinished move left behind; false if some still failed. */
  fixLinks(id: number): Promise<boolean>;
  remove(path: string): Promise<boolean>;
  setError(msg: string | null): void;
  touched(): void;
  /** The app saved `path` (`size` bytes): its entry's size and time change, and derived views refetch.
   *  Whether the tree lists it (and was patched). */
  wrote(path: string, size: number): boolean;
  /** `order` is the visible tree order, needed for ⇧-click ranges. */
  select(path: string, mode: "single" | "toggle" | "range", order?: string[]): void;
  /** Arrow keys: moves the cursor one row; with `extend` (⇧), selects from the anchor to it. */
  step(delta: 1 | -1, extend: boolean, order: string[]): string | null;
  setSelection(paths: string[]): void;
  clearSelection(): void;
  setBookmarks(paths: string[]): Promise<void>;
  toggleBookmark(path: string): Promise<void>;
  toggleBookmarks(paths: string[]): Promise<void>;
}

let activationRequest = 0;

/** The listing of the tree in flight, for the vault it lists; a refresh asked for meanwhile lists once more after it. */
let refreshRun: { vault: VaultInfo | null; promise: Promise<void>; again: boolean } | null = null;
/** Numbers listings in the order they start: an older one that returns later is never applied. */
let refreshTicket = 0;
/** A batch of moves or deletions running for this vault: their refreshes wait for its end. */
let batching: { vault: VaultInfo | null; depth: number; pending: boolean } | null = null;
let activationQueue: Promise<void> = Promise.resolve();

export const useVault = create<VaultState>((set, get) => {
  const fail = (e: unknown) => {
    set({ error: errorMessage(e) });
    return null;
  };
  const existing = () => new Set(get().entries.map((e) => e.path.toLowerCase()));

  /** Lists the tree once (see `refresh`). */
  const listTree = async () => {
    const current = vaultOperation();
    const ticket = ++refreshTicket;
    const latest = () => current() && ticket === refreshTicket;
    try {
      const show = showHidden();
      const [listed, aliases, unfinishedRenames] = await Promise.all([
        api.list("", true, show),
        api.aliases().catch(() => []),
        api.unfinishedRenames().catch(() => get().unfinishedRenames),
      ]);
      if (!latest()) return;
      const entries = show ? listed.filter((e) => !isHiddenPath(e.path)) : listed;
      let hiddenEntries: Entry[] = [];
      if (show) {
        const expanded = get().expanded;
        hiddenEntries = listed.filter((e) => isHiddenPath(e.path));
        const open = hiddenEntries.filter((e) => e.is_dir && expanded.has(e.path)).map((e) => e.path);
        hiddenEntries = withListings(hiddenEntries, await listHidden(open, expanded));
        if (!latest()) return;
      }
      const paths = new Set([...entries, ...hiddenEntries].map((e) => e.path));
      set((s) => {
        const selected = [...s.selected].every((p) => paths.has(p))
          ? s.selected
          : new Set([...s.selected].filter((p) => paths.has(p)));
        return { entries, hiddenEntries, aliases, unfinishedRenames, revision: s.revision + 1, selected };
      });
    } catch (e) {
      if (latest()) fail(e);
    }
  };

  return {
    vault: null,
    entries: [],
    hiddenEntries: [],
    expanded: new Set(),
    renaming: null,
    error: null,
    revision: 0,
    indexing: null,
    aliases: [],
    offline: false,
    selected: new Set(),
    anchor: null,
    cursor: null,
    bookmarks: [],
    unfinishedRenames: [],

    async openVault(path, options) {
      // Serialize the whole transition, including draft handling and UI restoration. If a
      // later native open fails, the UI must still represent the last successful activation.
      const reconnectFrom = options?.preserveWorkspace ? get().vault : undefined;
      const pending = activationQueue
        .catch(() => {})
        .then(async () => {
          if (reconnectFrom !== undefined && get().vault !== reconnectFrom) return;
          const previous = get().vault;
          const preserve = !!options?.preserveWorkspace;
          if (preserve && previous?.root !== path) return;
          const request = ++activationRequest;
          const requested = () => request === activationRequest;
          let detached = false;
          try {
            if (!preserve) {
              if (!(await leaveWorkspace("switch"))) return;
              if (!requested()) return;
              // Everything is saved (or knowingly discarded): the old tabs go before the host
              // switches, so no autosave can reach the new vault with an old note's path.
              useWorkspace.getState().detach();
              detached = true;
            }
            const vault = await api.openVault(path);
            if (!requested()) return;
            if (preserve) {
              if (!requested() || get().vault !== previous) return;
              if (vault.root !== path) throw new Error("The vault root changed while reconnecting.");
              set({ vault, error: null, offline: false });
              await loadVaultPreferences(vault.root);
              if (!requested() || get().vault !== vault) return;
              await get().refresh();
              if (!requested() || get().vault !== vault) return;
              const bookmarks = await api.bookmarks().catch(() => get().bookmarks);
              if (!requested() || get().vault !== vault) return;
              set({ bookmarks });
              await Promise.all(
                Object.keys(useWorkspace.getState().buffers)
                  .filter((p) => !p.startsWith("mosaic:"))
                  .map((p) => useWorkspace.getState().externalChange(p)),
              );
              // Retries saves that failed while the vault was away.
              if (requested() && get().vault === vault) await useWorkspace.getState().flushAll();
              return;
            }
            // Anything opened from the old tree while the host was switching is dropped too.
            useWorkspace.getState().detach();
            set({
              vault,
              entries: [],
              hiddenEntries: [],
              indexing: null,
              aliases: [],
              expanded: new Set(),
              renaming: null,
              error: null,
              offline: false,
              selected: new Set(),
              anchor: null,
              bookmarks: [],
              unfinishedRenames: [],
            });
            await loadVaultPreferences(vault.root);
            if (!requested() || get().vault !== vault) return;
            await get().refresh();
            if (!requested() || get().vault !== vault) return;
            const bookmarks = await api.bookmarks().catch(() => []);
            if (!requested() || get().vault !== vault) return;
            set({ bookmarks });
            void api.mirrorAgents().catch(() => {});
            useChat.getState().restore(vault.root);
            usePlanning.getState().restore(vault.root);
            listenToChat();
            await useWorkspace.getState().restoreLayout(vault.root);
            if (!requested() || get().vault !== vault) return;
            if (prefs().startup === "today") useUi.getState().openView("today");
            if (
              prefs().startup === "note" &&
              vaultPrefs().startup_note &&
              get().entries.some((e) => e.path === vaultPrefs().startup_note && !e.is_dir)
            ) {
              await useWorkspace.getState().open(vaultPrefs().startup_note, { newTab: true });
            }
            // Edits a crash or a force-quit left unsaved in this vault are offered back.
            if (requested() && get().vault === vault) void recoverUnsavedEdits();
          } catch (e) {
            if (!requested()) return;
            const message = errorMessage(e);
            if (requested()) set({ error: message });
            // The open failed: the host stayed on the last vault, so its tabs come back.
            const last = get().vault;
            if (detached && last) {
              useWorkspace.getState().detach();
              await useWorkspace.getState().restoreLayout(last.root);
            }
          }
        });
      activationQueue = pending;
      await pending;
    },

    refresh() {
      const vault = get().vault;
      if (batching && batching.vault === vault) {
        batching.pending = true;
        return Promise.resolve();
      }
      // One listing at a time: a refresh asked for while one runs joins it, and the tree is listed
      // once more after it, so what the caller changed is in the tree when its refresh resolves.
      if (refreshRun && refreshRun.vault === vault) {
        refreshRun.again = true;
        return refreshRun.promise;
      }
      const run: { vault: VaultInfo | null; promise: Promise<void>; again: boolean } = {
        vault,
        promise: Promise.resolve(),
        again: false,
      };
      run.promise = (async () => {
        try {
          do {
            run.again = false;
            await listTree();
          } while (run.again && get().vault === vault);
        } finally {
          if (refreshRun === run) refreshRun = null;
        }
      })();
      refreshRun = run;
      return run.promise;
    },

    async batch(fn) {
      const vault = get().vault;
      const own = !batching || batching.vault !== vault;
      if (own) batching = { vault, depth: 0, pending: false };
      const state = batching!;
      state.depth++;
      try {
        return await fn();
      } finally {
        state.depth--;
        if (state.depth === 0) {
          if (batching === state) batching = null;
          if (state.pending && get().vault === vault) await get().refresh();
        }
      }
    },

    async refreshHidden(dirs) {
      const current = vaultOperation();
      if (!showHidden() || !dirs.length) return;
      const listings = await listHidden(dirs, get().expanded);
      // Applied to the entries as they are now: a refresh may have finished meanwhile.
      if (current() && showHidden()) set((s) => ({ hiddenEntries: withListings(s.hiddenEntries, listings) }));
    },

    toggle(dir, open) {
      const expanded = new Set(get().expanded);
      const shouldOpen = open ?? !expanded.has(dir);
      if (shouldOpen) expanded.add(dir);
      else expanded.delete(dir);
      set({ expanded });
      // Hidden folders are listed when opened, never in advance (see `listHidden`).
      if (shouldOpen && isHiddenPath(dir)) void get().refreshHidden([dir]);
    },

    revealParents(path) {
      const expanded = new Set(get().expanded);
      for (let p = parentOf(path); p; p = parentOf(p)) expanded.add(p);
      set({ expanded });
    },

    setRenaming: (renaming) => set({ renaming }),

    async newFile(dir, stem, ext, content = "") {
      const current = vaultOperation();
      const path = uniquePath(existing(), dir, stem, ext);
      try {
        await api.create(path, content);
        if (!current()) return null;
        if (dir) get().toggle(dir, true);
        await get().refresh();
        if (!current()) return null;
        return path;
      } catch (e) {
        if (!current()) return null;
        return fail(e);
      }
    },

    async newFolder(dir) {
      const current = vaultOperation();
      const path = uniquePath(existing(), dir, "New folder", "");
      try {
        await api.mkdir(path);
        if (!current()) return null;
        if (dir) get().toggle(dir, true);
        await get().refresh();
        if (!current()) return null;
        set({ renaming: path });
        return path;
      } catch (e) {
        if (!current()) return null;
        return fail(e);
      }
    },

    async rename(from, to) {
      const current = vaultOperation();
      const generation = sessionGeneration();
      if (from === to) return from;
      // The watcher reports `from` as gone while the move runs: open tabs there aren't deleted.
      const release = holdRenameSource(from);
      try {
        // A save already on its way to `from` lands before the move, not at the old path after it.
        await savesSettled(from);
        if (!current()) return null;
        const { path: out, updated_links_in } = await api.rename(from, to, generation);
        if (!current()) return null;
        // Tabs, buffers and pending saves follow at once, not after the tree is listed again.
        useWorkspace.getState().renamed(from, out);
        release();
        // Reload open notes whose links were rewritten (unsaved ones get the conflict prompt).
        for (const p of updated_links_in) {
          const b = useWorkspace.getState().buffers[p];
          if (b && !b.dirty) void useWorkspace.getState().reload(p);
        }
        const expanded = new Set([...get().expanded].map((p) => remapPath(p, from, out)));
        const selected = new Set([...get().selected].map((p) => remapPath(p, from, out)));
        const anchor = get().anchor === null ? null : remapPath(get().anchor!, from, out);
        set({ expanded, selected, anchor });
        const bookmarks = get().bookmarks.map((p) => remapPath(p, from, out));
        if (bookmarks.some((p, i) => p !== get().bookmarks[i])) void get().setBookmarks(bookmarks);
        get().revealParents(out);
        await get().refresh();
        if (!current()) return null;
        return out;
      } catch (e) {
        if (!current()) return null;
        return fail(e);
      } finally {
        release();
      }
    },

    async fixLinks(id) {
      const current = vaultOperation();
      const generation = sessionGeneration();
      try {
        const { updated_links_in, failed_links_in } = await api.fixLinks(id, generation);
        if (!current()) return false;
        for (const p of updated_links_in) {
          const b = useWorkspace.getState().buffers[p];
          if (b && !b.dirty) void useWorkspace.getState().reload(p);
        }
        await get().refresh();
        if (!current()) return false;
        if (failed_links_in?.length) {
          set({
            error: `Some links still couldn't be fixed: ${failed_links_in.map((f) => `${f.path} (${f.error})`).join(", ")}`,
          });
          return false;
        }
        return true;
      } catch (e) {
        if (!current()) return false;
        fail(e);
        return false;
      }
    },

    async remove(path) {
      const current = vaultOperation();
      const generation = sessionGeneration();
      try {
        await api.remove(path, generation);
        if (!current()) return false;
        await get().refresh();
        if (!current()) return false;
        return true;
      } catch (e) {
        if (!current()) return false;
        fail(e);
        return false;
      }
    },

    setError: (error) => set({ error }),
    touched: () => set((s) => ({ revision: s.revision + 1 })),
    wrote(path, size) {
      const at = get().entries.findIndex((e) => e.path === path);
      set((s) => {
        if (at < 0 || s.entries[at]?.path !== path) return { revision: s.revision + 1 };
        const entries = [...s.entries];
        entries[at] = { ...entries[at], size, mtime: Date.now() };
        return { entries, revision: s.revision + 1 };
      });
      return at >= 0;
    },

    select(path, mode, order = []) {
      const s = get();
      if (mode === "single") set({ selected: new Set([path]), anchor: path, cursor: path });
      else if (mode === "toggle") {
        const selected = new Set(s.selected);
        if (selected.has(path)) selected.delete(path);
        else selected.add(path);
        set({ selected, anchor: path, cursor: path });
      } else set({ selected: new Set(rangeBetween(order, s.anchor, path)), cursor: path });
    },
    step(delta, extend, order) {
      const s = get();
      const from = s.cursor ?? s.anchor;
      const i = from ? order.indexOf(from) : -1;
      const next = order[Math.max(0, Math.min(order.length - 1, i < 0 ? 0 : i + delta))];
      if (!next) return null;
      if (extend && s.anchor && order.includes(s.anchor))
        set({ selected: new Set(rangeBetween(order, s.anchor, next)), cursor: next });
      else get().select(next, "single");
      return next;
    },
    setSelection: (paths) =>
      set({
        selected: new Set(paths),
        anchor: paths[paths.length - 1] ?? null,
        cursor: paths[paths.length - 1] ?? null,
      }),
    clearSelection: () => set({ selected: new Set(), anchor: null, cursor: null }),

    async setBookmarks(paths) {
      const current = vaultOperation();
      const generation = sessionGeneration();
      const prev = get().bookmarks;
      set({ bookmarks: paths });
      try {
        await api.setBookmarks(paths, generation);
        if (!current()) return undefined;
      } catch (e) {
        if (!current()) return undefined;
        set({ bookmarks: prev });
        fail(e);
      }
    },
    async toggleBookmark(path) {
      await get().toggleBookmarks([path]);
    },
    /** Bookmarks all of `paths`, or removes them all when every one is already bookmarked. The core
     *  changes the stored list, so a bookmark an agent added meanwhile is kept. */
    async toggleBookmarks(paths) {
      const current = vaultOperation();
      try {
        const bookmarks = await api.toggleBookmarks(paths, sessionGeneration());
        if (current()) set({ bookmarks });
      } catch (e) {
        if (current()) fail(e);
      }
    },
  };
});

// Register lazily to avoid an IPC → vault → settings initialization cycle.
bindVaultSession(() => useVault.getState().vault);
