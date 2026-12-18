// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { useVault } from "./vault";
import { SETTLE_MS, useSettledRevision } from "./settledRevision";
import { useVisibleInterval } from "./visible";

let hidden = false;
function show(visible: boolean) {
  hidden = !visible;
  act(() => {
    document.dispatchEvent(new Event("visibilitychange"));
  });
}
const bump = () => act(() => useVault.getState().touched());

beforeEach(() => {
  hidden = false;
  Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });
  vi.useFakeTimers();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  Reflect.deleteProperty(document, "hidden");
});

test("a burst of saves settles into one new revision, after the vault goes quiet", () => {
  const { result } = renderHook(() => useSettledRevision());
  const start = result.current;
  expect(start).toBe(useVault.getState().revision);
  for (let i = 0; i < 5; i++) {
    bump();
    act(() => void vi.advanceTimersByTime(SETTLE_MS - 1));
    expect(result.current).toBe(start);
  }
  act(() => void vi.advanceTimersByTime(1));
  expect(result.current).toBe(start + 5);
});

test("nothing settles behind a hidden window; it catches up when the window is shown", () => {
  const { result } = renderHook(() => useSettledRevision());
  const start = result.current;
  show(false);
  bump();
  bump();
  act(() => void vi.advanceTimersByTime(60_000));
  expect(result.current).toBe(start);
  show(true);
  expect(result.current).toBe(start);
  act(() => void vi.advanceTimersByTime(SETTLE_MS));
  expect(result.current).toBe(start + 2);
});

test("a change that arrives while visible is dropped from the wait when the window hides", () => {
  const { result } = renderHook(() => useSettledRevision());
  const start = result.current;
  bump();
  show(false);
  act(() => void vi.advanceTimersByTime(60_000));
  expect(result.current).toBe(start);
  show(true);
  act(() => void vi.advanceTimersByTime(SETTLE_MS));
  expect(result.current).toBe(start + 1);
});

test("a clock ticks only while the window is visible, and once when it comes back", () => {
  const tick = vi.fn();
  renderHook(() => useVisibleInterval(tick, 1000));
  expect(tick).not.toHaveBeenCalled();
  act(() => void vi.advanceTimersByTime(3000));
  expect(tick).toHaveBeenCalledTimes(3);
  show(false);
  act(() => void vi.advanceTimersByTime(60_000));
  expect(tick).toHaveBeenCalledTimes(3);
  show(true);
  expect(tick).toHaveBeenCalledTimes(4);
  act(() => void vi.advanceTimersByTime(1000));
  expect(tick).toHaveBeenCalledTimes(5);
});

test("the clock calls the latest callback and stops when its owner goes away", () => {
  const first = vi.fn();
  const second = vi.fn();
  const { rerender, unmount } = renderHook(({ callback }) => useVisibleInterval(callback, 1000), {
    initialProps: { callback: first },
  });
  rerender({ callback: second });
  act(() => void vi.advanceTimersByTime(1000));
  expect(first).not.toHaveBeenCalled();
  expect(second).toHaveBeenCalledTimes(1);
  unmount();
  act(() => void vi.advanceTimersByTime(5000));
  show(true);
  expect(second).toHaveBeenCalledTimes(1);
});
