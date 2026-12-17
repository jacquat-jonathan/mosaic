import { useCallback, useEffect } from "react";
import { api } from "../../ipc/api";
import { errorMessage } from "../../ipc/types";

/**
 * Refreshes the subscribed calendars, then reloads: on mount, every five minutes and whenever the
 * window gets focus, while a vault is open. Returns the refresh, which the Refresh button calls
 * with `force` and the subscriptions dialog without it.
 */
export function useCalendarSubscriptions({
  root,
  current,
  load,
  setError,
}: {
  root: string;
  /** Whether the calendar is still showing the vault it loaded. */
  current: () => boolean;
  load: () => Promise<void>;
  setError: (message: string | null) => void;
}) {
  const refreshSubscriptions = useCallback(
    async (force = false) => {
      if (!current()) return;
      try {
        await api.refreshCalendarSubscriptions(force);
        if (current()) await load();
      } catch (reason) {
        if (current()) setError(errorMessage(reason));
      }
    },
    // setError is the view's state setter, so it never changes the callback.
    [load, current, setError],
  );
  useEffect(() => {
    if (!root) return;
    void refreshSubscriptions(false);
    const timer = window.setInterval(() => void refreshSubscriptions(false), 300000);
    const focus = () => void refreshSubscriptions(false);
    window.addEventListener("focus", focus);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", focus);
    };
  }, [root, refreshSubscriptions]);
  return refreshSubscriptions;
}
