import { afterEach, expect, test, vi } from "vitest";

// Which window a page is, read once when the module loads (from the host's marks, or `?window=` in
// a browser). Each case loads the module afresh under its own `window`.
const load = async () => (await import("./noteWindow")).windowKind();

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

test("a page reads which window it is from the host's marks, or from ?window= in a browser", async () => {
  vi.stubGlobal("window", { location: { search: "" } });
  expect(await load()).toBe("main");
  vi.resetModules();
  vi.stubGlobal("window", { location: { search: "?window=note" } });
  expect(await load()).toBe("note");
  vi.resetModules();
  vi.stubGlobal("window", { location: { search: "" }, __MOSAIC_CAPTURE__: true });
  expect(await load()).toBe("capture");
});

test("without a window, or with a window that has no location, the page is the main window", async () => {
  // No window: Node, where unit tests load the mock.
  expect(await load()).toBe("main");
  vi.resetModules();
  // A test's stand-in for window, as board.test.ts installs before the mock loads.
  vi.stubGlobal("window", { dispatchEvent: () => true });
  expect(await load()).toBe("main");
  vi.resetModules();
  // The host's mark still counts there.
  vi.stubGlobal("window", { __MOSAIC_NOTE__: true });
  expect(await load()).toBe("note");
});
