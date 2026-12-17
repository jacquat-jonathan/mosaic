import { vaultOperation } from "./vaultSession";
import { create } from "zustand";
import { api, inTauri, onTesseraChanged, onVaultChanged } from "../ipc/api";
import { vaultPrefs } from "./vaultPreferences";
import { type Agent, type AgentRun, type TesseraStatus, errorMessage } from "../ipc/types";
import { vaultStorageKey } from "./vaultStorage";
import { isSameOrInside } from "../paths";

interface Attention {
  disconnected: boolean;
  status: TesseraStatus | null;
  agents: Agent[];
  error: string | null;
  root: string | null;
  unseenFailureIds: number[];
  /** Finished runs with a result the person hasn't marked read or opened (All runs › Latest results). */
  unreadResultIds: number[];
  refresh(): Promise<void>;
  markFailuresSeen(ids: number[]): void;
  markResultsRead(ids: number[]): void;
}
const FINISHED = ["done", "failed", "stopped", "interrupted"];
/** A run that ended with something to show: a reply or error, notes it wrote, or changes for review. */
export function isRunResult(run: AgentRun): boolean {
  return (
    FINISHED.includes(run.status) &&
    !!(run.answer.trim() || run.error || run.changed_paths?.length || run.proposal_ids?.length)
  );
}
let generation = 0;
/** The refresh in progress, and one asked for during it: a burst of changes costs two, not one each. */
let loading: Promise<void> | null = null;
let followUp: Promise<void> | null = null;
let initialized = false;
let knownFailures = new Set<number>();
let seenFailures = new Set<number>();
const seenKey = (root: string) => vaultStorageKey("seen-failed-runs", root);
/** Results read; `null` until the vault's first load, which marks every earlier result read so an
 * update doesn't greet the person with their whole history as unread. */
let readResults: Set<number> | null = null;
const readKey = (root: string) => vaultStorageKey("read-run-results", root);

/**
 * Puts this module's state back for the next test. Tests only.
 * By kind of value: a counter that guards against stale work (an epoch or generation) is bumped,
 * never rewound, so work still in flight from an earlier test finds itself stale; a held promise goes
 * back to its initial value; a timer is cleared; a subscription is unlistened through its stored
 * function, then its flag or handle is reset; anything else goes back to its declared initial value.
 */
export function resetAttentionForTests() {
  // Generation guard: bumped.
  generation++;
  // Held promises: dropped.
  loading = null;
  followUp = null;
  // The rest: their initial values.
  initialized = false;
  knownFailures = new Set();
  seenFailures = new Set();
  readResults = null;
}

function loadRead(root: string): Set<number> | null {
  try {
    const raw = localStorage.getItem(readKey(root));
    if (raw === null) return null;
    const saved: unknown = JSON.parse(raw);
    return new Set(Array.isArray(saved) ? saved.filter((id): id is number => Number.isSafeInteger(id) && id > 0) : []);
  } catch {
    return null;
  }
}

/** Stores the read results that are still in the run history (older ones can't come back). */
function saveRead(root: string, runs: AgentRun[]) {
  if (!readResults) return;
  const known = new Set(runs.map((run) => run.id));
  for (const id of readResults) if (!known.has(id)) readResults.delete(id);
  try {
    localStorage.setItem(readKey(root), JSON.stringify([...readResults]));
  } catch {
    // Read for this session only when app storage is unavailable.
  }
}
function loadSeen(root: string): Set<number> {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(seenKey(root)) ?? "[]");
    return new Set(Array.isArray(saved) ? saved.filter((id): id is number => Number.isSafeInteger(id) && id > 0) : []);
  } catch {
    return new Set();
  }
}
export const useAttention = create<Attention>((set) => ({
  disconnected: false,
  status: null,
  agents: [],
  error: null,
  root: null,
  unseenFailureIds: [],
  unreadResultIds: [],
  refresh(): Promise<void> {
    if (loading) {
      followUp ??= loading.then((): Promise<void> => {
        followUp = null;
        return useAttention.getState().refresh();
      });
      return followUp;
    }
    loading = load(set).finally(() => {
      loading = null;
    });
    return loading;
  },
  markFailuresSeen(ids) {
    const state = useAttention.getState();
    if (!state.root || !state.status) return;
    const failed = new Set(state.status.runs.filter((run) => run.status === "failed").map((run) => run.id));
    const newlySeen = ids.filter((id) => failed.has(id) && !seenFailures.has(id));
    if (!newlySeen.length) return;
    for (const id of newlySeen) seenFailures.add(id);
    try {
      localStorage.setItem(seenKey(state.root), JSON.stringify([...seenFailures]));
    } catch {
      // The badge still clears for this session when app storage is unavailable.
    }
    set({ unseenFailureIds: state.unseenFailureIds.filter((id) => !seenFailures.has(id)) });
  },
  markResultsRead(ids) {
    const state = useAttention.getState();
    if (!state.root || !state.status || !readResults) return;
    const unread = new Set(state.unreadResultIds);
    const newlyRead = ids.filter((id) => unread.has(id));
    if (!newlyRead.length) return;
    for (const id of newlyRead) readResults.add(id);
    saveRead(state.root, state.status.runs);
    set({ unreadResultIds: state.unreadResultIds.filter((id) => !readResults?.has(id)) });
  },
}));
/** Whether Claude Code is there: asked when watching starts and when Mosaic comes to the front, not on
 * every run change, since each check starts `claude --version`. */
async function checkClaude() {
  const current = generation;
  const sameVault = vaultOperation();
  try {
    const claude = await api.chatCheck();
    if (generation === current && sameVault()) useAttention.setState({ disconnected: !claude.path });
  } catch {
    // Unknown: what is shown stays.
  }
}
async function load(set: (partial: Partial<Attention>) => void) {
  const current = generation;
  const sameVault = vaultOperation();
  try {
    const [status, agents] = await Promise.all([api.tesseraStatus(), api.agents()]);
    if (generation !== current || !sameVault()) return;
    const failures = status.runs.filter((r) => r.status === "failed").map((r) => r.id);
    const arrived = initialized && failures.some((id) => !knownFailures.has(id));
    knownFailures = new Set(failures);
    initialized = true;
    if (arrived && inTauri)
      void import("@tauri-apps/api/window")
        .then(async ({ getCurrentWindow, UserAttentionType }) => {
          const win = getCurrentWindow();
          if (!(await win.isFocused())) await win.requestUserAttention(UserAttentionType.Informational);
        })
        .catch(() => {});
    const results = status.runs.filter(isRunResult).map((r) => r.id);
    const root = useAttention.getState().root;
    if (!readResults && root) {
      readResults = new Set(results);
      saveRead(root, status.runs);
    }
    set({
      status,
      agents,
      error: null,
      unseenFailureIds: failures.filter((id) => !seenFailures.has(id)),
      unreadResultIds: results.filter((id) => !readResults?.has(id)),
    });
  } catch (e) {
    if (generation === current && sameVault()) set({ error: errorMessage(e) });
  }
}
export function startAttention(root: string) {
  generation++;
  initialized = false;
  knownFailures = new Set();
  seenFailures = loadSeen(root);
  readResults = loadRead(root);
  useAttention.setState({
    root,
    status: null,
    agents: [],
    unseenFailureIds: [],
    unreadResultIds: [],
    error: null,
  });
  const refresh = () => void useAttention.getState().refresh();
  const refreshAll = () => {
    refresh();
    void checkClaude();
  };
  refreshAll();
  let live = true;
  const offs: (() => void)[] = [];
  const keep = (f: () => void) => (live ? offs.push(f) : f());
  // Runs change the scheduler state; agent files change in the agents folder; Claude Code may have
  // been installed or signed in while Mosaic was in the background.
  void onTesseraChanged(refresh).then(keep);
  void onVaultChanged((c) => {
    const folder = vaultPrefs().agents_folder;
    if (c.paths.some((p) => isSameOrInside(p, folder))) refresh();
  }).then(keep);
  window.addEventListener("focus", refreshAll);
  return () => {
    live = false;
    generation++;
    window.removeEventListener("focus", refreshAll);
    for (const off of offs) off();
  };
}
