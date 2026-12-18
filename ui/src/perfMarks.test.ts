// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { launchMark, markOnce } from "./perfMarks";

/** A stand-in for the webview's timeline: jsdom has a clock but keeps no marks. */
function timeline() {
  const marks: { name: string; startTime: number }[] = [];
  let now = 100;
  return {
    advance: (ms: number) => (now += ms),
    mark: vi.fn((name: string) => void marks.push({ name, startTime: now })),
    getEntriesByName: (name: string, type: string) => (type === "mark" ? marks.filter((m) => m.name === name) : []),
  };
}

describe("launch marks", () => {
  let clock: ReturnType<typeof timeline>;
  beforeEach(() => {
    clock = timeline();
    vi.stubGlobal("performance", clock);
  });
  afterEach(() => vi.unstubAllGlobals());

  it("keeps the first time a moment was reached", () => {
    expect(launchMark("mosaic:tree-ready")).toBeNull();
    markOnce("mosaic:tree-ready");
    clock.advance(50);
    markOnce("mosaic:tree-ready");
    markOnce("mosaic:boot-done");
    expect(clock.mark).toHaveBeenCalledTimes(2);
    expect(launchMark("mosaic:tree-ready")).toBe(100);
    expect(launchMark("mosaic:boot-done")).toBe(150);
    expect(launchMark("mosaic:ui-start")).toBeNull();
  });

  it("never throws where the timeline is missing or refuses", () => {
    vi.stubGlobal("performance", {});
    expect(() => markOnce("mosaic:ui-start")).not.toThrow();
    expect(launchMark("mosaic:ui-start")).toBeNull();
    vi.stubGlobal("performance", {
      getEntriesByName: () => [],
      mark: () => {
        throw new Error("refused");
      },
    });
    expect(() => markOnce("mosaic:ui-start")).not.toThrow();
  });
});
