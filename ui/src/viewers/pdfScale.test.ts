import { describe, expect, test } from "vitest";
import { cardDrawZoom, MAX_PAGE_PIXELS, MAX_PAGE_ZOOM, pageResolution, zoomStep } from "./pdfScale";

describe("zoomStep", () => {
  test("is 1 at or below 100%, and for zooms that aren't numbers", () => {
    for (const zoom of [1, 0.5, 0.1, 0, -1, Number.NaN]) expect(zoomStep(zoom)).toBe(1);
  });

  test("rounds a zoom up to a power of √2", () => {
    expect(zoomStep(1.01)).toBeCloseTo(Math.SQRT2);
    expect(zoomStep(Math.SQRT2)).toBeCloseTo(Math.SQRT2);
    expect(zoomStep(1.5)).toBe(2);
    expect(zoomStep(2)).toBe(2);
    expect(zoomStep(2.1)).toBeCloseTo(2 * Math.SQRT2);
    expect(zoomStep(3.5)).toBe(4);
  });

  test("changes only a few times while zooming from 100% to 400%", () => {
    const steps = new Set<number>();
    for (let zoom = 1; zoom <= 4; zoom += 0.01) steps.add(zoomStep(zoom));
    expect(steps.size).toBeLessThanOrEqual(5);
  });
});

describe("pageResolution", () => {
  test("is the screen's pixel ratio times the zoom", () => {
    expect(pageResolution(1, 1, 300, 400)).toBe(1);
    expect(pageResolution(2, 1, 300, 400)).toBe(2);
    expect(pageResolution(2, 1.5, 300, 400)).toBe(3);
  });

  test("stops growing past the most zoom a page is drawn for", () => {
    expect(pageResolution(2, 4, 300, 400)).toBe(8);
    expect(pageResolution(2, 16, 300, 400)).toBe(2 * MAX_PAGE_ZOOM);
  });

  test("keeps a huge page within the pixel budget", () => {
    const resolution = pageResolution(2, 4, 2000, 3000);
    expect(2000 * 3000 * resolution ** 2).toBeLessThanOrEqual(MAX_PAGE_PIXELS * 1.000001);
    expect(resolution).toBeLessThan(2);
  });

  test("falls back to the screen's ratio for a missing ratio or zoom", () => {
    expect(pageResolution(0, 1, 300, 400)).toBe(1);
    expect(pageResolution(2, Number.NaN, 300, 400)).toBe(2);
    expect(pageResolution(2, 1, 0, 0)).toBe(2);
  });
});

describe("cardDrawZoom", () => {
  test("is the zoom's step for a card in view", () => {
    expect(cardDrawZoom(1.5, true)).toBe(2);
    expect(cardDrawZoom(3.5, true)).toBe(4);
    expect(cardDrawZoom(0.5, true)).toBe(1);
  });

  test("is 1 for a card out of view, however far the canvas is zoomed in", () => {
    for (const zoom of [0.5, 1, 1.5, 2, 4]) expect(cardDrawZoom(zoom, false)).toBe(1);
  });
});
