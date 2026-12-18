// Refetches of vault-wide answers wait for the vault to go quiet and for the window to be visible.
import { useEffect, useState } from "react";
import { useVault } from "./vault";

/** How long the vault must stay unchanged before a vault-wide view refetches. */
export const SETTLE_MS = 250;

/**
 * The vault revision once it has stopped changing for `delay` ms while the window is visible.
 * Every save bumps the revision, so a view that asks the backend a vault-wide question (all tags,
 * the link graph) would ask again on each one; with this it asks once per burst, and not at all
 * behind a hidden window: it catches up when the window is shown. The first value is immediate.
 */
export function useSettledRevision(delay = SETTLE_MS): number {
  const revision = useVault((s) => s.revision);
  const [settled, setSettled] = useState(revision);
  useEffect(() => {
    if (revision === settled) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const arm = () => {
      clearTimeout(timer);
      if (!document.hidden) timer = setTimeout(() => setSettled(revision), delay);
    };
    arm();
    document.addEventListener("visibilitychange", arm);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", arm);
    };
  }, [revision, settled, delay]);
  return settled;
}
