// How finely a PDF page is drawn: enough device pixels to stay sharp, within a memory budget.

/** Most pixels one drawn page may hold (4096 × 4096): a bigger page is drawn coarser. */
export const MAX_PAGE_PIXELS = 4096 * 4096;
/** The most zoom a page is drawn for (the canvas's own limit): at most 4× its pixels at 100%. */
export const MAX_PAGE_ZOOM = 4;

/**
 * The zoom a canvas PDF card draws for: `zoom` rounded up to a power of √2, so zooming redraws the
 * page at a few steps rather than every frame. Never below 1: zoomed out, the page stays as sharp as
 * at 100% and zooming back in needs no redraw.
 */
export function zoomStep(zoom: number): number {
  if (!(zoom > 1)) return 1;
  // 1e-9: a zoom that is already a step (2, √2…) isn't pushed to the next one by rounding error.
  return 2 ** (Math.ceil(Math.log2(zoom) * 2 - 1e-9) / 2);
}

/**
 * The zoom a canvas PDF card draws for: the zoom's step (`zoomStep`) while the card is in view, and
 * 1 while it isn't, so zooming in redraws only the cards on screen at the finer resolution, not every
 * PDF card on the canvas at up to `MAX_PAGE_PIXELS`.
 */
export function cardDrawZoom(zoom: number, inView: boolean): number {
  return inView ? zoomStep(zoom) : 1;
}

/**
 * Device pixels per CSS pixel to draw a `cssWidth` × `cssHeight` page at, on a screen with pixel
 * ratio `dpr` seen at `zoom`: `dpr × zoom`, with the zoom at most `MAX_PAGE_ZOOM`, and low enough
 * that the page holds at most `MAX_PAGE_PIXELS`.
 */
export function pageResolution(dpr: number, zoom: number, cssWidth: number, cssHeight: number): number {
  const ratio = dpr > 0 ? dpr : 1;
  const wanted = ratio * Math.min(zoom > 0 ? zoom : 1, MAX_PAGE_ZOOM);
  const area = cssWidth * cssHeight;
  return area > 0 ? Math.min(wanted, Math.sqrt(MAX_PAGE_PIXELS / area)) : wanted;
}
