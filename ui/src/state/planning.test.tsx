// @vitest-environment jsdom
import { renderHook } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { dayStamp } from "../daily";
import { useFollowToday, usePlanning } from "./planning";

afterEach(() => vi.useRealTimers());

test("the selected day moves on to today when the date changes while the app stays open", () => {
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
  vi.setSystemTime(new Date(2026, 11, 10, 23, 59, 30));
  usePlanning.getState().restore("/vault");
  expect(usePlanning.getState().selectedDay).toBe("2026-12-10");
  const view = renderHook(() => useFollowToday());
  vi.advanceTimersByTime(60_000);
  expect(usePlanning.getState().selectedDay).toBe(dayStamp(new Date(2026, 11, 11)));
  // Coming back to the window checks again.
  vi.setSystemTime(new Date(2026, 11, 12, 8, 0));
  window.dispatchEvent(new Event("focus"));
  expect(usePlanning.getState().selectedDay).toBe("2026-12-12");
  view.unmount();
});
