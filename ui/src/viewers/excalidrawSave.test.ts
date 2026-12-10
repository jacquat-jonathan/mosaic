import { afterEach, expect, test, vi } from "vitest";
import { saveQueue } from "./excalidrawSave";

afterEach(() => vi.useRealTimers());

test("a stroke is written once, when the pointer comes up", () => {
  vi.useFakeTimers();
  const written: number[] = [];
  const q = saveQueue((n: number) => written.push(n));
  q.pointerDown();
  for (let i = 1; i <= 50; i++) {
    q.change(i);
    vi.advanceTimersByTime(10);
  }
  expect(written).toEqual([]);
  q.pointerUp();
  expect(written).toEqual([50]);
  q.pointerUp();
  expect(written).toEqual([50]);
});

test("a pointer-up that never comes holds changes for at most a moment", () => {
  vi.useFakeTimers();
  const written: string[] = [];
  const q = saveQueue((s: string) => written.push(s), { holdMs: 2000 });
  q.pointerDown();
  q.change("stroke");
  vi.advanceTimersByTime(1999);
  expect(written).toEqual([]);
  vi.advanceTimersByTime(1);
  expect(written).toEqual(["stroke"]);
  // Still "pressed": a later key edit is written within the hold time too, not held for ever.
  q.change("typed");
  vi.advanceTimersByTime(2000);
  expect(written).toEqual(["stroke", "typed"]);
});

test("other changes are batched, flush writes what is waiting, and waiting is reported", () => {
  vi.useFakeTimers();
  const written: string[] = [];
  const waiting: boolean[] = [];
  const q = saveQueue((s: string) => written.push(s), { delayMs: 300, onWaiting: (w) => waiting.push(w) });
  q.change("a");
  q.change("ab");
  vi.advanceTimersByTime(299);
  expect(written).toEqual([]);
  vi.advanceTimersByTime(1);
  expect(written).toEqual(["ab"]);
  q.change("abc");
  q.flush();
  q.flush();
  expect(written).toEqual(["ab", "abc"]);
  expect(waiting).toEqual([true, false, true, false]);
});
