/**
 * Moments of a launch, recorded on the webview's performance timeline so a harness (the packaged
 * smoke run, see docs/PERFORMANCE.md) or the Web Inspector can read how long the window took:
 *
 * - `mosaic:ui-start`: the interface's script has loaded and is about to render.
 * - `mosaic:boot-done`: the last vault is open again (or there is none to open).
 * - `mosaic:tree-ready`: the file tree has its first rows in the page.
 *
 * Each is the time since the page started loading (`performance.timeOrigin`).
 */
export type LaunchMark = "mosaic:ui-start" | "mosaic:boot-done" | "mosaic:tree-ready";

/** Records `name` the first time it is reached; later calls keep the first time. Never throws. */
export function markOnce(name: LaunchMark): void {
  try {
    if (performance.getEntriesByName(name, "mark").length === 0) performance.mark(name);
  } catch {
    // Measuring must never get in the way of the app.
  }
}

/** Milliseconds from the start of the page load to `name`, or null when it wasn't reached. */
export function launchMark(name: LaunchMark): number | null {
  try {
    return performance.getEntriesByName(name, "mark")[0]?.startTime ?? null;
  } catch {
    return null;
  }
}
