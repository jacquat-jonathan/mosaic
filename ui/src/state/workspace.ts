// Open files: panes (split views) holding tabs, plus one text buffer per open path shared by every tab
// showing it. Buffers autosave with the hash they were read at, so a file changed on disk is never
// silently overwritten.
//
// A note in a window of its own (../noteWindow.ts) runs this same store in its own page: one pane,
// one tab, its own buffer, saved in the same way. There, opening anything else is handed to the
// host, and closing the tab closes the window.

import { create } from "zustand";
import { mirrorAgentsSoon } from "../sync";
import { currentTab, isSpecialTab } from "../views/specialTabs";
import { api } from "../ipc/api";
import { errorMessage, isCoreError } from "../ipc/types";
import { useVault } from "./vault";
import { sessionGeneration } from "./vaultSession";
import { vaultPrefs } from "./vaultPreferences";
import { hasDraft, leaveDraft } from "./drafts";
import { flushPendingEdits } from "./pendingEdits";
import { prefs } from "./settings";
import { useUi } from "./ui";
import { HIDDEN_FILES_OFF, isHiddenPath } from "../hidden";
import { vaultStorageKey } from "./vaultStorage";
import { isSameOrInside, remapPath } from "../paths";
import { closeThisWindow, isNoteWindow, useNoteWindows } from "../noteWindow";
import {
  AUTOSAVE_MS,
  type Buffer,
  cancelSave,
  clearTimers,
  eolOf,
  ownWrites,
  pipelineFor,
  pipelines,
  RETRY_MAX_MS,
  RETRY_MS,
  type SaveState,
  underRename,
  unsavedPaths,
} from "./buffers";
import {
  getLayoutRoot,
  migrateLayout,
  newPaneId,
  normalizePaneSizes,
  type Pane,
  setLayoutRoot,
  type SplitDirection,
  withPins,
} from "./layout";
import { t } from "../i18n";

/** Reads a file for a tab: hidden files through the view-only command (see hidden.ts). */
const readFor = (path: string) => (isHiddenPath(path) ? api.readHidden(path) : api.read(path));

interface WorkspaceState {
  panes: Pane[];
  direction: SplitDirection;
  focused: string;
  buffers: Record<string, Buffer>;

  open(path: string, opts?: { newTab?: boolean; pane?: string }): Promise<void>;
  closeTab(paneId: string, path: string): void;
  focus(paneId: string): void;
  activate(paneId: string, path: string): void;
  split(direction: SplitDirection): void;
  /** Opens `path` (a tab dragged from pane `from`) in a new pane next to `beside`; the tab leaves
   *  `from` unless it's that pane's only tab. */
  splitWith(path: string, from: string, beside: string, direction: SplitDirection): void;
  closePane(paneId: string): void;
  moveTab(path: string, from: string, to: string, index?: number): void;
  /** Pins or unpins a tab of a pane. */
  togglePin(paneId: string, path: string): void;
  /** `origin` is the editor the edit comes from, so the file's other editors show it too. */
  edit(path: string, content: string, origin?: unknown): void;
  replaceContent(path: string, content: string): void;
  save(path: string): Promise<void>;
  reload(path: string): Promise<void>;
  /** Loads a file's buffer if it isn't loaded yet (a restored tab shown for the first time). */
  ensure(path: string): Promise<void>;
  keepMine(path: string): Promise<void>;
  /** Reconciles an open buffer with a change on disk made outside the app. */
  externalChange(path: string): Promise<void>;
  renamed(from: string, to: string): void;
  deleted(path: string): void;
  /** Explicitly discard the in-memory draft of a file already deleted on disk. */
  discardDeleted(path: string): void;
  activePath(): string | null;
  resize(index: number, delta: number): void;
  /** Restores the tabs and splits last used with this vault. */
  restoreLayout(root: string): Promise<void>;
  /** Saves every buffer with unsaved changes now; resolves to the paths still unsaved. */
  flushAll(): Promise<string[]>;
  /** Leaves this vault's tabs (switching vaults): nothing loaded or saved for it applies any more. */
  detach(): void;
}

const remap = remapPath;

export const useWorkspace = create<WorkspaceState>((set, get) => {
  let epoch = 0;
  const operationKey = (path: string) =>
    JSON.stringify([epoch, useVault.getState().vault?.session, useVault.getState().vault?.root, path]);
  const operation = () => {
    const started = epoch,
      vault = useVault.getState().vault;
    return () => started === epoch && vault === useVault.getState().vault;
  };
  const updateBuffer = (path: string, patch: Partial<Buffer>) =>
    set((s) => (s.buffers[path] ? { buffers: { ...s.buffers, [path]: { ...s.buffers[path], ...patch } } } : s));

  /** (Re)starts a file's autosave or retry timer; it saves the file wherever it has moved to by then. */
  const schedule = (p: SaveState, ms: number) => {
    clearTimeout(p.timer);
    p.timer = setTimeout(() => {
      p.timer = undefined;
      if (pipelines.get(p.path) === p) void get().save(p.path);
    }, ms);
  };

  /** Note window: the one file it shows for its whole life (its only tab). */
  const ownNote = () => get().panes[0]?.tabs[0];

  /**
   * Note window: its file is missing under `path`. Another window renames and moves files, so only
   * the host knows whether this is a rename or move the app is carrying out: the watcher's report and
   * a save can both find the file gone before the move's own event (`note-window-moved`) arrives.
   * `moving`: on its way, the event follows. `to`: the host followed it there already. Null: gone.
   */
  const whereItWent = async (path: string): Promise<{ moving: true } | { moving: false; to: string } | null> => {
    // The host speaks of this window's one note only: any other file that is missing is just gone.
    if (ownNote() !== path) return null;
    const host = await api.noteWindowFile().catch(() => null);
    if (host?.moving) return { moving: true };
    return host?.path && host.path !== path ? { moving: false, to: host.path } : null;
  };

  /** One write of a file's buffer; the outcome applies to the buffer wherever it is when it returns. */
  const writeOnce = async (p: SaveState) => {
    const path = p.path;
    const current = operation(),
      generation = sessionGeneration();
    const b = get().buffers[path];
    if (!b?.dirty || b.readOnly || b.content === null || b.conflict || b.deleted) return;
    const content = b.content;
    try {
      const w = await api.write(path, content, b.baseHash || null, generation);
      if (!current()) return;
      const now = get().buffers[p.path];
      p.failures = 0;
      if (now) updateBuffer(p.path, { baseHash: w.hash, dirty: now.content !== content, error: null });
      if (w.review == null) {
        // Written, not proposed: the tree's entry is patched here, and the watcher's echo of this
        // write doesn't list the whole vault again (see sync.ts).
        // A path the tree doesn't list (a note saved again after it was deleted) is left to the
        // watcher's report, which lists the tree again.
        if (useVault.getState().wrote(w.path, new TextEncoder().encode(content).length))
          ownWrites.set(w.path, Date.now());
      }
      if (path.startsWith(`${vaultPrefs().agents_folder}/`)) {
        mirrorAgentsSoon();
        // The person's own edit of a workflow: what they saved may run on its own. Only a save that
        // changed the file, with the hash of what was written; the app refuses it if the file moved on.
        if (w.hash !== b.baseHash)
          void api.tesseraApprove([{ path: w.path, hash: w.hash }], generation).catch(() => {});
      }
      if (w.review != null) useVault.getState().touched();
    } catch (e) {
      if (!current()) return;
      if (isCoreError(e) && e.code === "conflict") updateBuffer(p.path, { conflict: { diskHash: e.current_hash } });
      else if (isCoreError(e) && e.code === "not_found") {
        // Moved while the write was on its way: write it at its new path. Otherwise it was deleted
        // on disk, and a retry cannot succeed: the deleted bar offers to save it again or discard it.
        const move = p.path === path && isNoteWindow() ? await whereItWent(path) : null;
        if (!current()) return;
        if (p.path !== path) p.again = true;
        // Being moved by the app: saved where it went once this window hears, never flagged deleted.
        else if (move?.moving) schedule(p, RETRY_MS);
        else if (move) {
          get().renamed(path, move.to);
          // Followed: written again there. Not followed (another file is open at that path): writing
          // here again would find it missing again, at once and for ever, so it is a deleted file's.
          if (p.path !== path) p.again = true;
          else updateBuffer(path, { deleted: true });
        } else updateBuffer(path, { deleted: true });
      } else {
        updateBuffer(p.path, { error: errorMessage(e) });
        // Keep trying (an offline disk, a full disk) until it saves; never in another activation.
        if (!(isCoreError(e) && e.code === "stale_session")) {
          const failed = p.failures;
          p.failures = failed + 1;
          schedule(p, Math.min(RETRY_MAX_MS, RETRY_MS * 2 ** failed));
        }
      }
    }
  };

  const load = async (path: string) => {
    const current = operation();
    // A view, not a file: an empty buffer so the tab shows (FileView draws the view).
    if (isSpecialTab(path)) {
      set((s) => ({
        buffers: {
          ...s.buffers,
          [path]: {
            path,
            kind: "other",
            content: null,
            baseHash: "",
            dirty: false,
            conflict: null,
            deleted: false,
            error: null,
            version: 1,
          },
        },
      }));
      return;
    }
    try {
      const f = await readFor(path);
      if (!current()) return;
      const prev = get().buffers[path];
      set((s) => ({
        buffers: {
          ...s.buffers,
          [path]: {
            path,
            kind: f.kind,
            content: f.content,
            baseHash: f.hash,
            dirty: false,
            conflict: null,
            deleted: false,
            error: null,
            version: (prev?.version ?? 0) + 1,
            ...(isHiddenPath(path) ? { readOnly: true } : {}),
            ...(eolOf(f.content) ? { eol: eolOf(f.content) } : {}),
          },
        },
      }));
    } catch (e) {
      if (!current()) return;
      set((s) => ({
        buffers: {
          ...s.buffers,
          [path]: {
            path,
            kind: "other",
            content: null,
            baseHash: "",
            dirty: false,
            conflict: null,
            deleted: isCoreError(e) && e.code === "not_found",
            error: isHiddenPath(path) && isCoreError(e) && e.code === "denied" ? t(HIDDEN_FILES_OFF) : errorMessage(e),
            version: 1,
            ...(isHiddenPath(path) ? { readOnly: true } : {}),
          },
        },
      }));
    }
  };

  /** Paths being loaded by `ensure`, so a re-render doesn't start a second read. */
  const loading = new Set<string>();

  const dropUnusedBuffers = () =>
    set((s) => {
      const open = new Set(s.panes.flatMap((p) => p.tabs));
      const buffers = Object.fromEntries(Object.entries(s.buffers).filter(([p, b]) => open.has(p) || b.dirty));
      return { buffers };
    });

  const first = newPaneId();
  return {
    panes: [{ id: first, tabs: [], active: null }],
    direction: "row",
    focused: first,
    buffers: {},

    async open(path, opts = {}) {
      const current = operation();
      if (isNoteWindow()) {
        // A note window shows one file for its whole life: anything else opens in the main window,
        // or comes to the front in the window it has.
        const own = ownNote();
        if (own !== undefined && own !== path) {
          await api.showNote(path).catch((e) => {
            if (current()) useVault.getState().setError(errorMessage(e));
          });
          return;
        }
      } else if (!isSpecialTab(path) && useNoteWindows.getState().paths.length) {
        // One window per file: a note that has a window of its own comes to the front there.
        if (await api.showNote(path).catch(() => false)) return;
        if (!current()) return;
      }
      const paneId = opts.pane ?? get().focused;
      const previous = get().panes.find((p) => p.id === paneId)?.active ?? null;
      if (previous !== path && !(await leaveDraft(previous))) return;
      if (!current()) return;
      set((s) => ({
        focused: paneId,
        panes: s.panes.map((p) => {
          if (p.id !== paneId) return p;
          if (p.tabs.includes(path)) return { ...p, active: path };
          const tabs = [...p.tabs];
          const at = p.active ? tabs.indexOf(p.active) : -1;
          const activeBuf = p.active ? s.buffers[p.active] : undefined;
          // Like Obsidian: without "new tab", replace the current tab, unless it has unsaved
          // edits, is pinned, or is a view such as the Board or Calendar rather than a file.
          const keep = !!activeBuf?.dirty || (!!p.active && (isSpecialTab(p.active) || !!p.pinned?.includes(p.active)));
          if (!opts.newTab && at >= 0 && !keep) tabs[at] = path;
          else tabs.splice(at + 1, 0, path);
          return withPins({ ...p, tabs, active: path });
        }),
      }));
      if (!get().buffers[path]) await load(path);
      if (current()) dropUnusedBuffers();
    },

    closeTab(paneId, path) {
      if (isNoteWindow()) {
        // Its one tab: the window closes instead, saving first (see views/NoteWindow.tsx).
        closeThisWindow();
        return;
      }
      if (hasDraft(path)) {
        void leaveDraft(path).then((ok) => {
          if (ok) get().closeTab(paneId, path);
        });
        return;
      }
      const b = get().buffers[path];
      const lastTab = get().panes.every((p) => p.id === paneId || !p.tabs.includes(path));
      if (b?.dirty && !b.readOnly && lastTab) {
        if (b.conflict || b.error || b.deleted) {
          // Nothing would show or save it any more: closing it means discarding it.
          void useUi
            .getState()
            .ask({
              title: t("Discard unsaved changes to “{name}”?", { name: path.split("/").pop() }),
              body: b.conflict
                ? t("It changed on disk too, and the conflict isn't resolved. Your changes will be lost.")
                : b.deleted
                  ? t("It was deleted on disk. Your changes will be lost.")
                  : t("It couldn't be saved ({error}). Your changes will be lost.", { error: b.error }),
              confirmLabel: t("Discard changes"),
              danger: true,
            })
            .then((ok) => {
              if (!ok || get().buffers[path] !== b) return;
              cancelSave(path);
              updateBuffer(path, { dirty: false });
              get().closeTab(paneId, path);
            });
          return;
        }
        // Saved now rather than when the autosave timer fires.
        void get().save(path);
      }
      set((s) => ({
        panes: s.panes.map((p) => {
          if (p.id !== paneId) return p;
          const i = p.tabs.indexOf(path);
          const tabs = p.tabs.filter((t) => t !== path);
          const active = p.active === path ? (tabs[Math.min(i, tabs.length - 1)] ?? null) : p.active;
          return withPins({ ...p, tabs, active });
        }),
      }));
      const pane = get().panes.find((p) => p.id === paneId);
      if (pane && pane.tabs.length === 0 && get().panes.length > 1) get().closePane(paneId);
      dropUnusedBuffers();
    },

    focus: (focused) => set({ focused }),

    activate(paneId, path) {
      const previous = get().panes.find((p) => p.id === paneId)?.active ?? null;
      if (previous !== path && previous && hasDraft(previous)) {
        void leaveDraft(previous).then((ok) => {
          if (ok)
            set((s) => ({
              focused: paneId,
              panes: s.panes.map((p) => (p.id === paneId ? { ...p, active: path } : p)),
            }));
        });
        return;
      }
      set((s) => ({ focused: paneId, panes: s.panes.map((p) => (p.id === paneId ? { ...p, active: path } : p)) }));
    },

    split(direction) {
      if (isNoteWindow()) return;
      const src = get().panes.find((p) => p.id === get().focused);
      const id = newPaneId();
      const tabs = src?.active ? [src.active] : [];
      set((s) => {
        const at = s.panes.findIndex((p) => p.id === s.focused);
        const panes = [...s.panes];
        panes.splice(at + 1, 0, { id, tabs, active: tabs[0] ?? null });
        return { panes, direction, focused: id };
      });
    },

    splitWith(path, from, beside, direction) {
      if (isNoteWindow()) return;
      const id = newPaneId();
      set((s) => {
        const panes = s.panes.map((p) => {
          if (p.id !== from || p.tabs.length < 2) return p;
          const tabs = p.tabs.filter((t) => t !== path);
          return withPins({
            ...p,
            tabs,
            active: p.active === path ? tabs[Math.max(0, p.tabs.indexOf(path) - 1)] : p.active,
          });
        });
        const at = panes.findIndex((p) => p.id === beside);
        panes.splice(at + 1, 0, { id, tabs: [path], active: path });
        return { panes, direction, focused: id };
      });
    },

    closePane(paneId) {
      const drafts =
        get()
          .panes.find((p) => p.id === paneId)
          ?.tabs.filter(hasDraft) ?? [];
      if (drafts.length) {
        void (async () => {
          for (const path of drafts) if (!(await leaveDraft(path))) return;
          get().closePane(paneId);
        })();
        return;
      }
      set((s) => {
        if (s.panes.length === 1) return s;
        const panes = normalizePaneSizes(s.panes.filter((p) => p.id !== paneId));
        return { panes, focused: s.focused === paneId ? panes[0].id : s.focused };
      });
      dropUnusedBuffers();
    },

    moveTab(path, from, to, index) {
      set((s) => {
        // A pinned tab stays pinned in its new pane; withPins keeps pins in front of the others.
        const pinned = !!s.panes.find((p) => p.id === from)?.pinned?.includes(path);
        return {
          focused: to,
          panes: s.panes.map((p) => {
            if (p.id === from && from !== to) {
              const tabs = p.tabs.filter((t) => t !== path);
              return withPins({ ...p, tabs, active: p.active === path ? (tabs[0] ?? null) : p.active });
            }
            if (p.id === to) {
              const tabs = p.tabs.filter((t) => t !== path);
              tabs.splice(index ?? tabs.length, 0, path);
              const pins = (p.pinned ?? []).filter((t) => t !== path);
              return withPins({ ...p, tabs, active: path, pinned: pinned ? [...pins, path] : pins });
            }
            return p;
          }),
        };
      });
      const src = get().panes.find((p) => p.id === from);
      if (src && src.tabs.length === 0 && get().panes.length > 1) get().closePane(from);
    },

    togglePin(paneId, path) {
      set((s) => ({
        panes: s.panes.map((p) => {
          if (p.id !== paneId || !p.tabs.includes(path)) return p;
          const pins = p.pinned ?? [];
          if (pins.includes(path)) {
            // Unpinned, it goes right after the remaining pins.
            const rest = pins.filter((t) => t !== path);
            const others = p.tabs.filter((t) => t !== path && !rest.includes(t));
            return withPins({ ...p, pinned: rest, tabs: [...rest, path, ...others] });
          }
          return withPins({ ...p, pinned: [...pins, path] });
        }),
      }));
    },

    edit(path, content, origin) {
      const b = get().buffers[path];
      if (!b || b.readOnly) return;
      // Keep the file's own line breaks (a CRLF file stays CRLF).
      // Text editors work in "\n": the file's own line break is put back. The CSV table writes its own
      // bytes (rows kept as they were, the file's row break for changed rows), where a "\n" inside a
      // quoted cell is data and must stay as it is.
      const ownBytes = b.kind === "csv" && origin === undefined;
      if (b.eol && !ownBytes) content = content.replace(/\r\n?|\n/g, b.eol);
      if (b.content === content) return;
      updateBuffer(path, { content, dirty: true, editedBy: origin });
      schedule(pipelineFor(path), AUTOSAVE_MS);
    },

    replaceContent(path, content) {
      get().edit(path, content);
      const b = get().buffers[path];
      if (b) updateBuffer(path, { version: b.version + 1 });
    },

    save(path) {
      const p = pipelineFor(path);
      clearTimeout(p.timer);
      p.timer = undefined;
      // One write per file at a time: a second one would carry the stale base hash and conflict with
      // the first. Asked again meanwhile, it writes once more when the first returns.
      if (p.running) {
        p.again = true;
        return p.running;
      }
      const run = (async () => {
        try {
          do {
            p.again = false;
            await writeOnce(p);
          } while (p.again && pipelines.get(p.path) === p);
        } finally {
          p.running = null;
        }
        if (p.recheck && pipelines.get(p.path) === p) {
          p.recheck = false;
          await get().externalChange(p.path);
        }
      })();
      p.running = run;
      return run;
    },

    async externalChange(path) {
      const current = operation();
      const b = get().buffers[path];
      // The app is renaming it: the tab follows when the rename returns.
      if (!b || underRename(path)) return;
      const p = pipelines.get(path);
      if (p?.running) {
        // Our own write is in flight: look again once it returns rather than drop the event.
        p.recheck = true;
        return;
      }
      let disk: Awaited<ReturnType<typeof api.read>> | null = null;
      try {
        disk = await readFor(path);
      } catch (e) {
        if (!(isCoreError(e) && e.code === "not_found")) return;
      }
      if (!current() || underRename(path)) return;
      if (!disk && isNoteWindow()) {
        // Missing, and it is the note window's own note: a rename is not a deletion, whichever of the
        // watcher's report and the move's own event comes first. The buffer follows the file;
        // nothing closes.
        const move = await whereItWent(path);
        if (!current()) return;
        if (move?.moving) return;
        if (move) {
          get().renamed(path, move.to);
          // Not followed (another file is open at that path): this one is gone, as below.
          if (!get().buffers[path]) return get().externalChange(move.to);
        }
      }
      // Typing an editor hasn't reported yet is an unsaved edit: the disk's version mustn't replace it.
      flushPendingEdits();
      const now = get().buffers[path];
      if (!now) return;
      if (!disk) {
        // Deleted on disk: close clean tabs; keep dirty ones and ask.
        if (now.dirty) updateBuffer(path, { deleted: true });
        else get().deleted(path);
        return;
      }
      if (disk.hash === now.baseHash) return; // our own save, or no real change
      if (!now.dirty) {
        const prev = now.version;
        set((s) => ({
          buffers: {
            ...s.buffers,
            [path]: {
              ...now,
              content: disk.content,
              kind: disk.kind,
              eol: eolOf(disk.content),
              baseHash: disk.hash,
              conflict: null,
              deleted: false,
              error: null,
              version: prev + 1,
            },
          },
        }));
      } else {
        updateBuffer(path, { conflict: { diskHash: disk.hash } });
      }
    },

    async ensure(path) {
      const key = operationKey(path);
      if (!get().buffers[path] && !loading.has(key)) {
        loading.add(key);
        try {
          await load(path);
        } finally {
          loading.delete(key);
        }
      }
    },

    async reload(path) {
      cancelSave(path);
      await load(path);
    },

    async keepMine(path) {
      const b = get().buffers[path];
      if (!b) return;
      updateBuffer(path, { conflict: null, deleted: false, baseHash: b.conflict?.diskHash ?? "", dirty: true });
      await get().save(path);
    },

    renamed(from, to) {
      const under = (p: string) => isSameOrInside(p, from);
      const s0 = get();
      // Nothing open there (the watcher reporting a move the app already followed): nothing changes.
      if (
        from === to ||
        (!Object.keys(s0.buffers).some(under) &&
          !s0.panes.some((p) => p.tabs.some(under)) &&
          ![...pipelines.keys()].some(under))
      )
        return;
      // Never onto a file that is open itself: that is another file now, not this one moved.
      const taken = new Set([...Object.keys(s0.buffers), ...s0.panes.flatMap((p) => p.tabs)].filter((p) => !under(p)));
      if (
        [...Object.keys(s0.buffers), ...s0.panes.flatMap((p) => p.tabs)].some(
          (p) => under(p) && taken.has(remap(p, from, to)),
        )
      )
        return;
      set((s) => {
        const buffers: Record<string, Buffer> = {};
        for (const [p, b] of Object.entries(s.buffers)) {
          const np = remap(p, from, to);
          buffers[np] = np === p ? b : { ...b, path: np };
        }
        // Pending autosaves and retries follow the file.
        for (const [p, pipeline] of [...pipelines]) {
          const np = remap(p, from, to);
          if (np === p) continue;
          pipelines.delete(p);
          pipeline.path = np;
          pipelines.set(np, pipeline);
        }
        const panes = s.panes.map((p) => ({
          ...p,
          tabs: p.tabs.map((t) => remap(t, from, to)),
          active: p.active ? remap(p.active, from, to) : null,
          ...(p.pinned ? { pinned: p.pinned.map((t) => remap(t, from, to)) } : {}),
        }));
        return { buffers, panes };
      });
    },

    deleted(path) {
      const under = (p: string) => isSameOrInside(p, path);
      for (const pane of get().panes) {
        for (const t of pane.tabs) {
          if (!under(t)) continue;
          if (get().buffers[t]?.dirty) updateBuffer(t, { deleted: true });
          // A note window closes with its file; the main window says why.
          else if (isNoteWindow()) closeThisWindow(true);
          else get().closeTab(pane.id, t);
        }
      }
    },

    discardDeleted(path) {
      if (!get().buffers[path]?.deleted) return;
      cancelSave(path);
      updateBuffer(path, { dirty: false, conflict: null, error: null });
      get().deleted(path);
      dropUnusedBuffers();
    },

    resize(index, delta) {
      // Moves `delta` (a fraction of the total) from pane index+1 to pane index.
      set((s) => {
        const panes = s.panes.map((p) => ({ ...p, size: p.size ?? 1 }));
        const total = panes.reduce((n, p) => n + (p.size ?? 1), 0);
        const d = delta * total;
        const a = panes[index];
        const b = panes[index + 1];
        if (!a || !b) return s;
        const min = total * 0.1;
        const next = Math.max(min, Math.min(a.size! + b.size! - min, a.size! + d));
        b.size = a.size! + b.size! - next;
        a.size = next;
        return { panes };
      });
    },

    async restoreLayout(root) {
      epoch++;
      const current = operation();
      clearTimers();
      setLayoutRoot(root);
      let saved: Pick<WorkspaceState, "panes" | "direction" | "focused"> | null = null;
      try {
        saved = migrateLayout(JSON.parse(localStorage.getItem(vaultStorageKey("layout", root)) ?? "null"));
      } catch {
        saved = null;
      }
      const id = newPaneId();
      if (!saved?.panes?.length) {
        if (!localStorage.getItem("mosaic:ui")) {
          const defaults = prefs();
          useUi.setState({
            sidebarWidth: defaults.sidebarWidth,
            rightWidth: defaults.contextWidth,
            leftSidebar: defaults.sidebarVisible,
            rightPanel: defaults.contextVisible,
          });
        }
        set({ panes: [{ id, tabs: [], active: null }], focused: id, buffers: {}, direction: "row" });
        return;
      }
      // A tab of a view this version no longer has opens the one that replaced it, once per pane.
      saved.panes = saved.panes.map((p) =>
        withPins({
          ...p,
          tabs: [...new Set(p.tabs.map(currentTab))],
          active: p.active && currentTab(p.active),
          pinned: p.pinned?.map(currentTab),
        }),
      );
      // Tabs of files gone since the vault was last open are dropped, not shown as empty tabs. The
      // tree was listed just before; hidden files and views (Board, Calendar) aren't in it.
      const vault = useVault.getState();
      if (vault.vault?.root === root && vault.entries.length) {
        const listed = new Set(vault.entries.filter((e) => !e.is_dir).map((e) => e.path));
        const kept = (tab: string) => listed.has(tab) || isSpecialTab(tab) || isHiddenPath(tab);
        const before = saved.panes.length;
        saved.panes = saved.panes
          .map((p) => {
            const tabs = p.tabs.filter(kept);
            return withPins({ ...p, tabs, active: p.active && kept(p.active) ? p.active : (tabs[0] ?? null) });
          })
          .filter((p, i, all) => p.tabs.length || (i === 0 && all.every((q) => !q.tabs.length)));
        if (saved.panes.length !== before) saved.panes = normalizePaneSizes(saved.panes);
      }
      const panes = saved.panes.map((p) => ({ ...p, id: newPaneId() }));
      const focusedIndex = Math.max(
        0,
        saved.panes.findIndex((p) => p.id === saved!.focused),
      );
      set({ panes, direction: saved.direction ?? "row", focused: panes[focusedIndex].id, buffers: {} });
      await Promise.all([...new Set(panes.map((p) => p.active).filter((a): a is string => !!a))].map(load));
      if (!current()) return;
      // Drop tabs whose files are gone.
      for (const p of get().panes) for (const t of p.tabs) if (get().buffers[t]?.deleted) get().closeTab(p.id, t);
    },

    async flushAll() {
      const paths = unsavedPaths(get().buffers);
      for (const path of paths) {
        const p = pipelines.get(path);
        if (p) p.failures = 0;
      }
      await Promise.all(paths.map((path) => get().save(path)));
      return unsavedPaths(get().buffers);
    },

    detach() {
      epoch++;
      clearTimers();
      // Not remembered as the left vault's layout: that was saved as it was.
      setLayoutRoot(null);
      const id = newPaneId();
      set({ panes: [{ id, tabs: [], active: null }], focused: id, buffers: {}, direction: "row" });
    },

    activePath() {
      const s = get();
      return s.panes.find((p) => p.id === s.focused)?.active ?? null;
    },
  };
});

// Persist the layout per vault (in the app's own storage, never in the vault).
useWorkspace.subscribe((s, prev) => {
  const layoutRoot = getLayoutRoot();
  if (!layoutRoot || (s.panes === prev.panes && s.direction === prev.direction && s.focused === prev.focused)) return;
  try {
    localStorage.setItem(
      vaultStorageKey("layout", layoutRoot),
      JSON.stringify({ version: 2, panes: s.panes, direction: s.direction, focused: s.focused }),
    );
  } catch {
    // Storage unavailable: layout just isn't remembered.
  }
});
