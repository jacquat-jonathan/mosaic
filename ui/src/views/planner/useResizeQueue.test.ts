// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import type { PlannerCalendarRange, PlannerEvent, PlannerWorkSession } from "../../ipc/types";
import { useResizeQueue } from "./useResizeQueue";

afterEach(cleanup);

const start = "2026-10-28T09:00:00.000Z",
  end = "2026-10-28T10:00:00.000Z";
const session = (revision: number): PlannerWorkSession => ({
  id: "session-1",
  task_id: "task-1",
  all_day: false,
  start_value: start,
  end_value: end,
  timezone: "UTC",
  state: "planned",
  revision,
  created_at: start,
  updated_at: start,
});
const range = (revision: number): PlannerCalendarRange => ({
  from: "2026-10-26",
  to: "2026-11-01",
  events: [],
  work_sessions: [
    { session: session(revision), task_title: "Write tests", task_status: "new", epic_id: null, color: null },
  ],
  due_markers: [],
  unscheduled_tasks: [],
  workload: [],
});
const deferred = <T>() => {
  let resolve!: (value: T) => void, reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
};
const setup = (current = () => true) => {
  const load = vi.fn(async () => {}),
    setActionError = vi.fn();
  const hook = renderHook(
    ({ data, events }: { data: PlannerCalendarRange | null; events: PlannerEvent[] }) =>
      useResizeQueue({ data, events, current, load, setActionError }),
    { initialProps: { data: range(1), events: [] as PlannerEvent[] } },
  );
  return { ...hook, load, setActionError };
};

test("writes one resize at a time, each from the size and revision the one before it left", async () => {
  const { result, rerender, load, setActionError } = setup();
  const first = deferred<number>(),
    second = deferred<number>();
  const write = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
  act(() => result.current.queueResize("session:session-1", session(1), 1, 30, "end", write));
  act(() => result.current.queueResize("session:session-1", session(1), 1, 15, "end", write));
  // Both resizes show at once, before either write returns.
  expect(result.current.resizing.current.get("session:session-1")).toMatchObject({
    start_value: start,
    end_value: "2026-10-28T10:45:00.000Z",
    pending: 2,
    revision: 1,
  });
  expect(setActionError).toHaveBeenLastCalledWith(null);
  await act(async () => {});
  expect(write).toHaveBeenCalledTimes(1);
  expect(write).toHaveBeenLastCalledWith({ start_value: start, end_value: "2026-10-28T10:30:00.000Z" }, 1);
  await act(async () => first.resolve(2));
  expect(write).toHaveBeenCalledTimes(2);
  expect(write).toHaveBeenLastCalledWith({ start_value: start, end_value: "2026-10-28T10:45:00.000Z" }, 2);
  expect(load).not.toHaveBeenCalled();
  await act(async () => second.resolve(3));
  // The last write reloads once; the resize shows until a reload brings its revision.
  expect(load).toHaveBeenCalledTimes(1);
  expect(result.current.resizing.current.get("session:session-1")).toMatchObject({ pending: 0, revision: 3 });
  rerender({ data: range(2), events: [] });
  expect(result.current.resizing.current.has("session:session-1")).toBe(true);
  rerender({ data: range(3), events: [] });
  expect(result.current.resizing.current.has("session:session-1")).toBe(false);
});

test("a failed write drops the resizes built on it and reports the error", async () => {
  const { result, load, setActionError } = setup();
  const write = vi.fn().mockRejectedValueOnce(new Error("changed elsewhere"));
  act(() => result.current.queueResize("session:session-1", session(1), 1, 30, "end", write));
  act(() => result.current.queueResize("session:session-1", session(1), 1, 30, "end", write));
  await act(async () => {});
  expect(write).toHaveBeenCalledTimes(1);
  expect(setActionError).toHaveBeenLastCalledWith("changed elsewhere");
  expect(result.current.resizing.current.size).toBe(0);
  expect(load).toHaveBeenCalledTimes(1);
});

test("ends an event resize once its series reloads at the written revision, or is gone", async () => {
  const { result, rerender } = setup();
  const key = "event:series-1:2026-10-28",
    write = vi.fn().mockResolvedValue(4);
  act(() => result.current.queueResize(key, { start_value: start, end_value: end }, 3, 30, "end", write));
  await act(async () => {});
  const series = (revision: number) => ({ id: "series-1", revision }) as PlannerEvent;
  rerender({ data: range(1), events: [series(3)] });
  expect(result.current.resizing.current.has(key)).toBe(true);
  rerender({ data: range(1), events: [series(4)] });
  expect(result.current.resizing.current.has(key)).toBe(false);
  act(() => result.current.queueResize(key, { start_value: start, end_value: end }, 4, 30, "end", write));
  await act(async () => {});
  rerender({ data: range(1), events: [] });
  expect(result.current.resizing.current.has(key)).toBe(false);
});

test("writes nothing once the calendar has moved on", async () => {
  let live = true;
  const { result, load, setActionError } = setup(() => live);
  const write = vi.fn().mockResolvedValue(2);
  live = false;
  act(() => result.current.queueResize("session:session-1", session(1), 1, 30, "end", write));
  await act(async () => {});
  expect(write).not.toHaveBeenCalled();
  expect(load).not.toHaveBeenCalled();
  expect(setActionError).toHaveBeenCalledTimes(1);
});
