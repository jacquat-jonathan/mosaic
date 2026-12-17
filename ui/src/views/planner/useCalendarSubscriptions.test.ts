// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { api } from "../../ipc/api";
import { useCalendarSubscriptions } from "./useCalendarSubscriptions";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  vi.spyOn(api, "refreshCalendarSubscriptions").mockResolvedValue([]);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const setup = (root = "/vault", current = () => true) => {
  const load = vi.fn(async () => {}),
    setError = vi.fn();
  const hook = renderHook(({ root }: { root: string }) => useCalendarSubscriptions({ root, current, load, setError }), {
    initialProps: { root },
  });
  return { ...hook, load, setError };
};

test("refreshes then reloads on mount, every five minutes and on focus, until unmounted", async () => {
  const { unmount, load } = setup();
  await act(async () => {});
  expect(api.refreshCalendarSubscriptions).toHaveBeenCalledTimes(1);
  expect(api.refreshCalendarSubscriptions).toHaveBeenLastCalledWith(false);
  expect(load).toHaveBeenCalledTimes(1);
  await act(async () => vi.advanceTimersByTime(300_000));
  expect(api.refreshCalendarSubscriptions).toHaveBeenCalledTimes(2);
  await act(async () => {
    window.dispatchEvent(new Event("focus"));
  });
  expect(api.refreshCalendarSubscriptions).toHaveBeenCalledTimes(3);
  expect(load).toHaveBeenCalledTimes(3);
  unmount();
  window.dispatchEvent(new Event("focus"));
  vi.advanceTimersByTime(300_000);
  expect(api.refreshCalendarSubscriptions).toHaveBeenCalledTimes(3);
});

test("does nothing on its own without a vault", async () => {
  setup("");
  await act(async () => {
    window.dispatchEvent(new Event("focus"));
    vi.advanceTimersByTime(300_000);
  });
  expect(api.refreshCalendarSubscriptions).not.toHaveBeenCalled();
});

test("returns the refresh, which reports a failure and skips the reload", async () => {
  const { result, load, setError } = setup();
  await act(async () => {});
  vi.mocked(api.refreshCalendarSubscriptions).mockRejectedValueOnce(new Error("refresh failed"));
  await act(() => result.current(true));
  expect(api.refreshCalendarSubscriptions).toHaveBeenLastCalledWith(true);
  expect(setError).toHaveBeenCalledWith("refresh failed");
  expect(load).toHaveBeenCalledTimes(1);
});

test("leaves a calendar that has moved on alone", async () => {
  let live = true;
  const { result, load } = setup("/vault", () => live);
  await act(async () => {});
  live = false;
  await act(() => result.current(true));
  expect(api.refreshCalendarSubscriptions).toHaveBeenCalledTimes(1);
  expect(load).toHaveBeenCalledTimes(1);
});
