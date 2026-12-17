// @vitest-environment jsdom
import { cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { useEpicAutoScroll } from "./useEpicAutoScroll";

let frames: Map<number, FrameRequestCallback>, nextFrame: number, board: HTMLDivElement, top: number, max: number;

beforeEach(() => {
  frames = new Map();
  nextFrame = 1;
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    frames.set(nextFrame, callback);
    return nextFrame++;
  });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => frames.delete(id));
  board = document.createElement("div");
  top = 100;
  max = 1000;
  // A 400px-tall scroller whose content can scroll from 0 to `max`.
  Object.defineProperty(board, "scrollTop", {
    get: () => top,
    set: (value: number) => {
      top = Math.max(0, Math.min(max, value));
    },
  });
  board.getBoundingClientRect = () => ({ top: 0, bottom: 400, height: 400 }) as DOMRect;
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const runFrame = () => {
  const [id, callback] = [...frames][0];
  frames.delete(id);
  callback(0);
};

test("scrolls while the pointer is near an edge and stops when asked", () => {
  const { result } = renderHook(() => useEpicAutoScroll({ current: board }));
  result.current.updateEpicAutoScroll(395);
  expect(frames.size).toBe(1);
  // Moving again near the edge doesn't queue a second frame.
  result.current.updateEpicAutoScroll(398);
  expect(frames.size).toBe(1);
  runFrame();
  expect(top).toBeGreaterThan(100);
  expect(frames.size).toBe(1);
  result.current.stopEpicAutoScroll();
  expect(frames.size).toBe(0);
});

test("scrolls up near the top, and the middle stops it", () => {
  const { result } = renderHook(() => useEpicAutoScroll({ current: board }));
  result.current.updateEpicAutoScroll(2);
  runFrame();
  expect(top).toBeLessThan(100);
  result.current.updateEpicAutoScroll(200);
  expect(frames.size).toBe(0);
});

test("stops at the end of the content", () => {
  top = max;
  const { result } = renderHook(() => useEpicAutoScroll({ current: board }));
  result.current.updateEpicAutoScroll(399);
  runFrame();
  expect(top).toBe(max);
  expect(frames.size).toBe(0);
});

test("does nothing without a scroller, and unmounting cancels a queued frame", () => {
  const { result: missing } = renderHook(() => useEpicAutoScroll({ current: null }));
  missing.current.updateEpicAutoScroll(399);
  expect(frames.size).toBe(0);
  const { result, unmount } = renderHook(() => useEpicAutoScroll({ current: board }));
  result.current.updateEpicAutoScroll(399);
  expect(frames.size).toBe(1);
  unmount();
  expect(frames.size).toBe(0);
});
