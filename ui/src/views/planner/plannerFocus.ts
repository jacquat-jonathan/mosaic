import { useEffect, useLayoutEffect, useReducer, useRef, type RefObject } from "react";

/**
 * Keeps the keyboard focus on an item while a keyboard move redraws it somewhere else: another
 * column, another day, another week. React draws the moved item as a new element, so the focus
 * would fall back to the page.
 *
 * `keep(id)` before the move starts and `settle()` once it is over. After every render in between,
 * and until the item shows up again, a focus that was lost goes to the element `find(id)` returns,
 * or to `fallback()` (the cell the item left) while the item isn't drawn. Focus the person moved
 * somewhere else is left alone.
 */
export function useKeptFocus(
  root: RefObject<HTMLElement | null>,
  find: (id: string) => HTMLElement | null,
  fallback?: () => HTMLElement | null,
) {
  const kept = useRef<{ id: string; settled: boolean; stood: HTMLElement | null } | null>(null),
    latest = useRef({ find, fallback }),
    [, redraw] = useReducer((count: number) => count + 1, 0);
  latest.current = { find, fallback };
  useLayoutEffect(() => {
    const want = kept.current;
    if (!want) return;
    const active = document.activeElement,
      lost = !active || active === document.body || !active.isConnected || active === want.stood,
      target = latest.current.find(want.id);
    if (target) {
      if (lost && active !== target) {
        target.focus();
        // Not smooth: the item follows the key at once, whatever the motion setting.
        target.scrollIntoView?.({ block: "nearest", inline: "nearest" });
      }
      if (want.settled) kept.current = null;
      else want.stood = null;
    } else if (lost) {
      const stand = latest.current.fallback?.() ?? null;
      if (stand && active !== stand) {
        want.stood = stand;
        stand.focus();
      }
    }
  });
  // Once the move is over, the next key or press here means the person has moved on, even if the
  // item never showed up again (it left the days on screen).
  useEffect(() => {
    const element = root.current;
    if (!element) return;
    const forget = () => {
      if (kept.current?.settled) kept.current = null;
    };
    element.addEventListener("keydown", forget, true);
    element.addEventListener("pointerdown", forget, true);
    return () => {
      element.removeEventListener("keydown", forget, true);
      element.removeEventListener("pointerdown", forget, true);
    };
  }, [root]);
  return {
    keep(id: string) {
      kept.current = { id, settled: false, stood: null };
    },
    settle() {
      if (!kept.current) return;
      kept.current.settled = true;
      redraw();
    },
  };
}

/** How many moves may wait for the one being written: a held key repeats faster than writes finish. */
const MAX_WAITING = 8;

/**
 * Runs keyboard moves one after the other. Each step starts after a render that follows the step
 * before it, so it reads the item where that move left it (and at its new revision) instead of
 * where it was when the key was pressed.
 */
export function useSerialQueue() {
  const steps = useRef<(() => Promise<void>)[]>([]),
    running = useRef(false),
    live = useRef(true),
    [, redraw] = useReducer((count: number) => count + 1, 0);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);
  useEffect(() => {
    if (running.current) return;
    const step = steps.current.shift();
    if (!step) return;
    running.current = true;
    const done = () => {
      running.current = false;
      if (live.current) redraw();
    };
    step().then(done, done);
  });
  return (step: () => Promise<void>) => {
    if (steps.current.length >= MAX_WAITING) return;
    steps.current.push(step);
    redraw();
  };
}
