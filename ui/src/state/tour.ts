import { create } from "zustand";
import { launchPromptsAllowed } from "../launchPrompts";

const KEY = "mosaic:tour";
/** Keys an earlier Mosaic has written; any of them means this isn't a new install. */
const EARLIER = ["mosaic:settings", "mosaic:ui"];

interface Tour {
  open: boolean;
  step: number;
}
export const useTour = create<Tour>(() => ({ open: false, step: 0 }));

function read(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}
function markSeen() {
  try {
    localStorage.setItem(KEY, "seen");
  } catch {
    /* Storage unavailable: the tour may show again next launch. */
  }
}

/** Read when this module loads, before the app writes any preferences of its own. */
const earlierInstall = EARLIER.some((key) => read(key) !== null);

/**
 * Opens the feature tour on a new install's first launch. Someone updating from a version without the
 * tour already knows Mosaic (they have stored preferences, or a vault Mosaic reopened), so they're
 * marked as having seen it instead.
 */
export function startTourOnFirstLaunch(restoredVault = false) {
  if (read(KEY)) return;
  if (earlierInstall || restoredVault) {
    markSeen();
    return;
  }
  if (!launchPromptsAllowed()) return;
  markSeen();
  useTour.setState({ open: true, step: 0 });
}
/** Opens the tour from the command palette or Settings. */
export function showTour() {
  useTour.setState({ open: true, step: 0 });
}
export function closeTour() {
  markSeen();
  useTour.setState({ open: false });
}
