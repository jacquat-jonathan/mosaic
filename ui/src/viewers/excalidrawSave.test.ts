import { afterEach, expect, test, vi } from "vitest";
import { saveQueue } from "./excalidrawSave";

afterEach(() => vi.useRealTimers());

test("a stroke is written once, when the pointer comes up", () => {
  vi.useFakeTimers();
  const written: number[] = [];
  const q = saveQueue((n: number) => written.push(n));
  q.pointerDown();
  for (let i = 1; i <= 50; i++) q.change(i);
  vi.advanceTimersByTime(5000);
  expect(written).toEqual([]);
  q.pointerUp();
  expect(written).toEqual([50]);
  q.pointerUp();
  expect(written).toEqual([50]);
});

test("other changes are batched, and flush writes what is waiting", () => {
  vi.useFakeTimers();
  const written: string[] = [];
  const q = saveQueue((s: string) => written.push(s), 300);
  q.change("a");
  q.change("ab");
  vi.advanceTimersByTime(299);
  expect(written).toEqual([]);
  vi.advanceTimersByTime(1);
  expect(written).toEqual(["ab"]);
  q.change("abc");
  q.flush();
  expect(written).toEqual(["ab", "abc"]);
  vi.advanceTimersByTime(1000);
  expect(written).toEqual(["ab", "abc"]);
});
