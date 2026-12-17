import { useEffect, useReducer, useRef } from "react";
import { errorMessage, type PlannerCalendarRange, type PlannerEvent } from "../../ipc/types";
import { resizeTimedRange, type ResizeEdge, type Resizing } from "./calendarModel";

/**
 * The calendar's resize queue: the resizes shown before the reload, and the writes behind them,
 * one at a time per item. A reload that shows a resize's last write ends it.
 */
export function useResizeQueue({
  data,
  events,
  current,
  load,
  setActionError,
}: {
  data: PlannerCalendarRange | null;
  events: PlannerEvent[];
  /** Whether the calendar is still showing the vault it loaded. */
  current: () => boolean;
  load: () => Promise<void>;
  setActionError: (message: string | null) => void;
}) {
  /** Resizes in progress, by item: the size they show and the revision their last write made. */
  const resizing = useRef(new Map<string, Resizing>()),
    resizeQueue = useRef(new Map<string, Promise<void>>()),
    [, redraw] = useReducer((count: number) => count + 1, 0);
  // A reload that shows a resize's last write ends it.
  useEffect(() => {
    for (const [key, entry] of resizing.current) {
      if (entry.pending) continue;
      const [kind, id] = key.split(":"),
        loaded =
          kind === "session"
            ? data?.work_sessions.find((item) => item.session.id === id)?.session.revision
            : events.find((item) => item.id === id)?.revision;
      if (loaded === undefined || loaded >= entry.revision) resizing.current.delete(key);
    }
  }, [data, events]);
  /**
   * Resizes an item from the size it shows now, including resizes still being written, and writes
   * one resize at a time, each expecting the revision the one before it made.
   */
  const queueResize = (
    key: string,
    item: { start_value: string; end_value: string },
    revision: number,
    delta: number,
    edge: ResizeEdge,
    write: (range: { start_value: string; end_value: string }, revision: number) => Promise<number>,
  ) => {
    const entry = resizing.current.get(key) ?? { ...item, revision, pending: 0, failed: false },
      range = resizeTimedRange(entry.start_value, entry.end_value, delta, edge);
    Object.assign(entry, range);
    entry.pending++;
    resizing.current.set(key, entry);
    setActionError(null);
    redraw();
    const step = async () => {
      try {
        if (entry.failed || !current()) return;
        entry.revision = await write(range, entry.revision);
      } catch (reason) {
        // Later steps built on this one: they are dropped, and the item shows what is stored.
        entry.failed = true;
        if (resizing.current.get(key) === entry) resizing.current.delete(key);
        if (current()) setActionError(errorMessage(reason));
      } finally {
        entry.pending--;
        if (!entry.pending && current()) {
          redraw();
          void load();
        }
      }
    };
    resizeQueue.current.set(key, (resizeQueue.current.get(key) ?? Promise.resolve()).then(step));
  };
  return { resizing, queueResize };
}
