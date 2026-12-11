import { vaultStorageKey } from "../../state/vaultStorage";

/** Which board lanes (epic ids, or "__unassigned") are collapsed, remembered per vault. */
const storageKey = (root: string) => vaultStorageKey("board-collapsed", root);

export function loadCollapsedLanes(root: string): Set<string> {
  if (!root) return new Set();
  try {
    const value: unknown = JSON.parse(localStorage.getItem(storageKey(root)) ?? "[]");
    return new Set(Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : []);
  } catch {
    /* Everything expanded on invalid or unavailable storage. */
    return new Set();
  }
}

export function saveCollapsedLanes(root: string, lanes: ReadonlySet<string>) {
  if (!root) return;
  try {
    if (lanes.size) localStorage.setItem(storageKey(root), JSON.stringify([...lanes]));
    else localStorage.removeItem(storageKey(root));
  } catch {
    /* Keep the state for this session only. */
  }
}
