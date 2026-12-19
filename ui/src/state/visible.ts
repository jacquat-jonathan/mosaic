// Clock ticks that only matter while someone is looking stop behind a hidden window.
import { useEffect, useRef } from "react";

/**
 * Calls `callback` every `ms` while the window is visible, and once when it becomes visible again
 * (whatever it shows may be stale by then). Nothing runs behind a hidden window.
 */
export function useVisibleInterval(callback: () => void, ms: number) {
  const latest = useRef(callback);
  useEffect(() => {
    latest.current = callback;
  }, [callback]);
  useEffect(() => {
    let timer: ReturnType<typeof setInterval> | undefined;
    const start = () => {
      clearInterval(timer);
      timer = document.hidden ? undefined : setInterval(() => latest.current(), ms);
    };
    const changed = () => {
      if (!document.hidden) latest.current();
      start();
    };
    start();
    document.addEventListener("visibilitychange", changed);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", changed);
    };
  }, [ms]);
}
