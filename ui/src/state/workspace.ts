// Open files: panes (split views) holding tabs, plus one text buffer per open path shared by every tab
// showing it. Buffers autosave with the hash they were read at, so a file changed on disk is never
// silently overwritten.

import { create } from "zustand";
import { mirrorAgentsSoon } from "../sync";
import { isSpecialTab } from "../views/specialTabs";
import { api } from "../ipc/api";
import { errorMessage, isCoreError, type FileKind } from "../ipc/types";
import { useVault } from "./vault";
import { sessionGeneration } from "./vaultSession";
import { vaultPrefs } from "./vaultPreferences";
import { hasDraft, leaveDraft } from "./drafts";
import { flushPendingEdits } from "./pendingEdits";
import { prefs } from "./settings";
import { useUi } from "./ui";
import { HIDDEN_FILES_OFF, isHiddenPath } from "../hidden";
import { vaultStorageKey } from "./vaultStorage";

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
function eolOf(content: string | null): Buffer["eol"] {
  const found = content ? /\r\n?|\n/.exec(content)?.[0] : undefined;
  return found === "\r\n" || found === "\r" ? found : undefined;
}

/** Reads a file for a tab: hidden files through the view-only command (see hidden.ts). */
const readFor = (path: string) => (isHiddenPath(path) ? api.readHidden(path) : api.read(path));

export interface Pane {
  id: string;
  tabs: string[];
  active: string | null;
  /** Relative size (flex-grow) within the split. */
  size?: number;
  /** Pinned tabs: kept at the start of the strip, never replaced by opening another file. */
  pinned?: string[];
}

/** Keeps a pane's pinned tabs real and in front of the others, in their own order. */
export function withPins(pane: Pane): Pane {
  const pinned = pane.tabs.filter((tab) => pane.pinned?.includes(tab));
  if (!pinned.length) {
    if (!pane.pinned) return pane;
    const { pinned: _, ...rest } = pane;
    return rest;
  }
  return { ...pane, pinned, tabs: [...pinned, ...pane.tabs.filter((tab) => !pinned.includes(tab))] };
}

export type SplitDirection = "row" | "column";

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

/** Accept the original string-tab layout and sanitize it before using it as workspace state. */
export function migrateLayout(value: unknown): { panes: Pane[]; direction: SplitDirection; focused: string } | null {
  if (!value || typeof value !== "object") return null;
  const saved = value as { panes?: unknown; direction?: unknown; focused?: unknown };
  if (!Array.isArray(saved.panes)) return null;
  const panes: Pane[] = saved.panes
    .filter((p) => p && Array.isArray(p.tabs))
    .map((p, i) => {
      const tabs: string[] = [
        ...new Set<string>(p.tabs.filter((t: unknown): t is string => typeof t === "string" && !!t)),
      ];
      return withPins({
        id: typeof p.id === "string" ? p.id : `restored-${i}`,
        tabs,
        active: tabs.includes(p.active) ? p.active : (tabs[0] ?? null),
        size: typeof p.size === "number" && Number.isFinite(p.size) && p.size > 0 ? p.size : 1,
        pinned: Array.isArray(p.pinned) ? p.pinned.filter((t: unknown): t is string => typeof t === "string") : [],
      });
    });
  if (!panes.length) return null;
  return {
    panes,
    direction: saved.direction === "column" ? "column" : "row",
    focused: panes.some((p) => p.id === saved.focused) ? (saved.focused as string) : panes[0].id,
  };
}

let paneSeq = 1;
const newPaneId = () => `pane-${paneSeq++}`;
/**
 * The save pipeline of one open file. Keyed by the file's current path and re-keyed when it is renamed
 * or moved, so a pending autosave or retry follows the file instead of firing at its old path.
 */
interface SaveState {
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
const pipelines = new Map<string, SaveState>();
const pipelineFor = (path: string): SaveState => {
  let p = pipelines.get(path);
  if (!p) {
    p = { path, running: null, again: false, recheck: false, failures: 0 };
    pipelines.set(path, p);
  }
  return p;
};
/** Drops a file's pending autosave (its changes are being discarded or replaced from disk). */
function cancelSave(path: string) {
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
const underRename = (path: string) => {
  for (const from of renameSources.keys()) if (path === from || path.startsWith(`${from}/`)) return true;
  return false;
};
/** The app's own writes, by path and when they returned: the watcher's report of one is its echo. */
const ownWrites = new Map<string, number>();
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
    .filter((p) => p.running && (p.path === path || p.path.startsWith(`${path}/`)))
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
let layoutRoot: string | null = null;
export const AUTOSAVE_MS = 400;
export const RETRY_MS = 1000;
const RETRY_MAX_MS = 30_000;
/** How long quitting or switching vaults waits for saves before asking about what is still unsaved. */
export const FLUSH_MS = 5000;

/** Buffers whose changes would be lost if they went now. */
export const unsavedPaths = (buffers: Record<string, Buffer>) =>
  Object.values(buffers)
    .filter((b) => b.dirty && !b.readOnly)
    .map((b) => b.path);

function clearTimers() {
  for (const p of pipelines.values()) clearTimeout(p.timer);
  pipelines.clear();
}

function remap(p: string, from: string, to: string): string {
  return p === from ? to : p.startsWith(`${from}/`) ? to + p.slice(from.length) : p;
}

/** Keep pane weights well-conditioned after removing a split; a lone pane always owns the workspace. */
function normalizePaneSizes(panes: Pane[]): Pane[] {
  if (panes.length === 1) return [{ ...panes[0], size: 1 }];
  const total = panes.reduce((sum, pane) => sum + (pane.size ?? 1), 0);
  return panes.map((pane) => ({ ...pane, size: ((pane.size ?? 1) * panes.length) / total }));
}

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
        if (p.path !== path) p.again = true;
        else updateBuffer(path, { deleted: true });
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
            error: isHiddenPath(path) && isCoreError(e) && e.code === "denied" ? HIDDEN_FILES_OFF : errorMessage(e),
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
              title: `Discard unsaved changes to “${path.split("/").pop()}”?`,
              body: b.conflict
                ? "It changed on disk too, and the conflict isn't resolved. Your changes will be lost."
                : b.deleted
                  ? "It was deleted on disk. Your changes will be lost."
                  : `It couldn't be saved (${b.error}). Your changes will be lost.`,
              confirmLabel: "Discard changes",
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
      const under = (p: string) => p === from || p.startsWith(`${from}/`);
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
      const under = (p: string) => p === path || p.startsWith(`${path}/`);
      for (const pane of get().panes) {
        for (const t of pane.tabs) {
          if (!under(t)) continue;
          if (get().buffers[t]?.dirty) updateBuffer(t, { deleted: true });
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
      layoutRoot = root;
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
      layoutRoot = null;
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
