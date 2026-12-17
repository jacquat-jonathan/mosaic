// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { useCalendarMode } from "./useCalendarMode";

const KEY = "mosaic:planner-calendar-mode";

beforeEach(() => localStorage.clear());
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

test("starts in the given view, else the stored one, else Week view", () => {
  expect(renderHook(() => useCalendarMode()).result.current[0]).toBe("week");
  localStorage.setItem(KEY, "month");
  expect(renderHook(() => useCalendarMode()).result.current[0]).toBe("month");
  expect(renderHook(() => useCalendarMode("day")).result.current[0]).toBe("day");
  localStorage.setItem(KEY, "agenda");
  expect(renderHook(() => useCalendarMode()).result.current[0]).toBe("week");
});

test("reads the stored view once, and stores each view it is given", () => {
  const read = vi.spyOn(Storage.prototype, "getItem");
  const { result, rerender } = renderHook(() => useCalendarMode());
  rerender();
  expect(read).toHaveBeenCalledTimes(1);
  act(() => result.current[1]("day"));
  expect(result.current[0]).toBe("day");
  expect(localStorage.getItem(KEY)).toBe("day");
  act(() => result.current[1]("month"));
  expect(result.current[0]).toBe("month");
  expect(localStorage.getItem(KEY)).toBe("month");
});

test("still works when storage can't be used", () => {
  vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
    throw new Error("denied");
  });
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
    throw new Error("denied");
  });
  const { result } = renderHook(() => useCalendarMode());
  expect(result.current[0]).toBe("week");
  act(() => result.current[1]("month"));
  expect(result.current[0]).toBe("month");
});
