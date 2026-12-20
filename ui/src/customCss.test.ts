// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  applyCustomCss,
  CUSTOM_CSS_MAX_BYTES,
  filterSheet,
  fitsCustomCssCap,
  requestsResource,
  resetCustomCss,
  useCustomCssStatus,
} from "./customCss";
import { DEFAULT_PREFS, sanitize, syncPrefsFromStorage, useSettings } from "./state/settings";

const sheetOf = (text: string) => {
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(text);
  return sheet;
};
const cssOf = (sheet: CSSStyleSheet) => Array.from(sheet.cssRules, (r) => r.cssText).join("\n");
const ours = () => document.adoptedStyleSheets.at(-1);

beforeEach(() => {
  resetCustomCss();
  document.adoptedStyleSheets = [];
});

describe("requestsResource", () => {
  it.each([
    ["url(https://example.com/a.png)", true],
    ['url("http://example.com/a.png")', true],
    ["url( '//example.com/a.png' )", true],
    ["url(a.png)", true],
    ["URL(https://example.com)", true],
    ["\\75 rl(https://example.com)", true],
    ['src("https://example.com/font.woff")', true],
    ['image-set("https://example.com/a.png" 1x)', true],
    ['-webkit-image-set("data:image/png;base64,AAAA" 1x, "https://e.com/b.png" 2x)', true],
    ['url("data:image/png;base64,AAAA")', false],
    ["url(data:image/svg+xml,%3Csvg%3E)", false],
    ['image-set("data:image/png;base64,AAAA" 1x)', false],
    ["red", false],
    ['"https://example.com"', false],
    ["var(--x)", false],
  ])("%s → %s", (value, expected) => {
    expect(requestsResource(value)).toBe(expected);
  });
});

describe("filterSheet", () => {
  it.each([
    ["background", "a { background: red url(https://e.com/x.png); }"],
    ["background-image", "a { background-image: url('https://e.com/x.png'); }"],
    ["@font-face src", '@font-face { font-family: F; src: url(https://e.com/f.woff) format("woff"); }'],
    ["cursor", "a { cursor: url(https://e.com/c.cur), auto; }"],
    ["list-style-image", "li { list-style-image: url(https://e.com/l.png); }"],
    ["content", "a::before { content: url(https://e.com/q.png); }"],
    ["mask", "a { mask: url(https://e.com/m.svg); }"],
    ["custom property", "a { --pic: url(https://e.com/p.png); background-image: var(--pic); }"],
    ["shorthand hiding url behind var()", "a { background: var(--x), url(https://e.com/y.png); }"],
    ["escaped url", "a { background-image: \\75 rl(https://e.com/z.png); }"],
    ["@media", "@media (min-width: 1px) { a { background: url(https://e.com/m.png); } }"],
    ["@supports + @layer", "@supports (display: grid) { @layer x { a { background: url(https://e.com/s.png); } } }"],
    ["@container", "@container (min-width: 1px) { a { background: url(https://e.com/c.png); } }"],
    ["nesting", "a { & b { background: url(https://e.com/n.png); } }"],
    ["@keyframes", "@keyframes k { from { background: url(https://e.com/k.png); } }"],
    ["@property", '@property --p { syntax: "<url>"; inherits: false; initial-value: url(https://e.com/p.png); }'],
  ])("%s: leaves nothing that could make a request", (_, text) => {
    const sheet = sheetOf(text);
    expect(requestsResource(cssOf(sheet))).toBe(true);
    expect(filterSheet(sheet)).toBeGreaterThan(0);
    expect(requestsResource(cssOf(sheet))).toBe(false);
  });

  it("keeps everything else, data: URLs included", () => {
    const sheet = sheetOf(
      "a { color: red; background: url(https://e.com/x.png) blue; } b { background-image: url(data:image/png;base64,AAAA); }",
    );
    expect(filterSheet(sheet)).toBe(1);
    const css = cssOf(sheet);
    expect(css).toContain("color: red");
    expect(css).toContain("blue");
    expect(css).toContain("data:image/png;base64,AAAA");
    expect(css).not.toContain("e.com");
  });

  it("never sees @import: replaceSync drops it", () => {
    const sheet = sheetOf("@import url(https://e.com/remote.css); a { color: red; }");
    expect(sheet.cssRules).toHaveLength(1);
    expect(cssOf(sheet)).not.toContain("e.com");
  });
});

describe("applyCustomCss", () => {
  it("adopts a constructed sheet last, so it wins over the theme", () => {
    const theme = new CSSStyleSheet();
    document.adoptedStyleSheets = [theme];
    const status = applyCustomCss("a { color: red; }");
    expect(status).toEqual({ removed: 0, error: null });
    expect(document.adoptedStyleSheets).toHaveLength(2);
    expect(document.adoptedStyleSheets[0]).toBe(theme);
    expect(cssOf(ours()!)).toContain("color: red");
    expect(document.querySelectorAll("style, link")).toHaveLength(0);
  });

  it("replaces its sheet on change, stays last, and removes it when empty", () => {
    applyCustomCss("a { color: red; }");
    const other = new CSSStyleSheet();
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, other];
    applyCustomCss("a { color: blue; }");
    expect(document.adoptedStyleSheets).toHaveLength(2);
    expect(document.adoptedStyleSheets[0]).toBe(other);
    expect(cssOf(ours()!)).toContain("color: blue");
    applyCustomCss("");
    expect(document.adoptedStyleSheets).toEqual([other]);
  });

  it("reports what the filter removed and drops @import", () => {
    const status = applyCustomCss(
      "@import url(https://e.com/r.css); a { color: red; background: url(https://e.com/x.png); }",
    );
    expect(status.removed).toBe(1);
    expect(useCustomCssStatus.getState().removed).toBe(1);
    const css = cssOf(ours()!);
    expect(css).toContain("color: red");
    expect(css).not.toContain("e.com");
  });

  it("leaves the sheet off and reports the error when it can't be applied", () => {
    const spy = vi.spyOn(CSSStyleSheet.prototype, "replaceSync").mockImplementation(() => {
      throw new Error("parser exploded");
    });
    const status = applyCustomCss("a { color: red; }");
    spy.mockRestore();
    expect(status.error).toContain("parser exploded");
    expect(useCustomCssStatus.getState().error).toContain("parser exploded");
    expect(document.adoptedStyleSheets).toHaveLength(0);
  });

  it("fails closed when something requesting a file survives the filter", () => {
    // A selector isn't a declaration: the walk can't remove it, so the whole sheet stays off.
    const status = applyCustomCss('a[title="url(https://e.com)"] { color: red; }');
    expect(status.error).toContain("remote file");
    expect(document.adoptedStyleSheets).toHaveLength(0);
  });

  it("explains when the system has no constructed stylesheets", () => {
    const original = window.CSSStyleSheet;
    Object.defineProperty(window, "CSSStyleSheet", { value: undefined, configurable: true });
    try {
      expect(applyCustomCss("a { color: red; }").error).toContain("macOS");
    } finally {
      Object.defineProperty(window, "CSSStyleSheet", { value: original, configurable: true });
    }
  });

  it("refuses a sheet over the size cap", () => {
    const big = `a { color: red; }\n${"/* x */".repeat(CUSTOM_CSS_MAX_BYTES / 7 + 1)}`;
    expect(fitsCustomCssCap(big)).toBe(false);
    expect(applyCustomCss(big).error).toContain("200 KB");
    expect(document.adoptedStyleSheets).toHaveLength(0);
  });
});

describe("custom CSS settings", () => {
  afterEach(() => {
    useSettings.getState().set("customCss", "");
    useSettings.getState().set("customCssEnabled", true);
  });

  it("round-trips through storage and keeps the size bounded", () => {
    expect(DEFAULT_PREFS).toMatchObject({ customCss: "", customCssEnabled: true });
    expect(sanitize({ customCss: "a { color: red; }", customCssEnabled: false })).toMatchObject({
      customCss: "a { color: red; }",
      customCssEnabled: false,
    });
    expect(sanitize({ customCss: 4, customCssEnabled: "yes" })).toMatchObject({
      customCss: "",
      customCssEnabled: true,
    });
    expect(sanitize({ customCss: "x".repeat(CUSTOM_CSS_MAX_BYTES + 1) }).customCss).toBe("");
    expect(sanitize({ customCss: "é".repeat(CUSTOM_CSS_MAX_BYTES / 2) }).customCss).toHaveLength(
      CUSTOM_CSS_MAX_BYTES / 2,
    );

    useSettings.getState().set("customCss", "a { color: red; }");
    const stored = JSON.parse(localStorage.getItem("mosaic:settings") ?? "{}");
    expect(stored.customCss).toBe("a { color: red; }");
  });

  it("applies live, and the switch turns it off without losing the text", () => {
    useSettings.getState().set("customCss", "a { color: red; }");
    expect(cssOf(ours()!)).toContain("color: red");
    useSettings.getState().set("customCssEnabled", false);
    expect(document.adoptedStyleSheets).toHaveLength(0);
    expect(useSettings.getState().customCss).toBe("a { color: red; }");
    useSettings.getState().set("customCssEnabled", true);
    expect(cssOf(ours()!)).toContain("color: red");
  });

  it("follows a change another window stored", () => {
    useSettings.getState().set("customCss", "a { color: red; }");
    const stored = JSON.parse(localStorage.getItem("mosaic:settings") ?? "{}");
    localStorage.setItem("mosaic:settings", JSON.stringify({ ...stored, customCssEnabled: false }));
    window.dispatchEvent(new StorageEvent("storage", { key: "mosaic:settings" }));
    expect(useSettings.getState().customCssEnabled).toBe(false);
    expect(document.adoptedStyleSheets).toHaveLength(0);

    localStorage.setItem("mosaic:settings", JSON.stringify({ ...stored, customCss: "b { color: blue; }" }));
    window.dispatchEvent(new Event("focus"));
    expect(useSettings.getState()).toMatchObject({ customCss: "b { color: blue; }", customCssEnabled: true });
    expect(cssOf(ours()!)).toContain("color: blue");
    syncPrefsFromStorage(); // nothing changed: no-op
    expect(useSettings.getState().customCss).toBe("b { color: blue; }");
  });
});

// The Content-Security-Policy is what really stops custom CSS (and anything else in the page) from
// loading remote files; the filter above only adds a layer on top. These directives must not be widened.
describe("the Content-Security-Policy", () => {
  const config = JSON.parse(readFileSync(resolve(import.meta.dirname, "../../src-tauri/tauri.conf.json"), "utf8"));
  const csp: string = config.app.security.csp;
  const directives = new Map(
    csp
      .split(";")
      .map((part) => part.trim().split(/\s+/))
      .filter((words) => words[0])
      .map(([name, ...sources]) => [name, sources]),
  );

  /** Local sources only: the app, its own schemes and inline data. Anything else would reach out. */
  const LOCAL = new Set(["'self'", "data:", "blob:", "mosaic-asset:", "http://mosaic-asset.localhost"]);

  it.each(["default-src", "img-src", "font-src"])("%s names no remote origin", (name) => {
    const sources = directives.get(name);
    expect(sources, `${name} is missing`).toBeDefined();
    for (const source of sources ?? []) expect(LOCAL.has(source), `${name} allows ${source}`).toBe(true);
  });

  it("style-src stays exactly as it is", () => {
    // 'unsafe-inline' predates custom CSS (React and the editors set inline styles); custom CSS goes
    // through a constructed stylesheet and needs nothing more, so nothing may be added here.
    expect(directives.get("style-src")).toEqual(["'self'", "'unsafe-inline'"]);
  });

  it("audio and video come from the vault only", () => {
    // The one directive added since custom CSS: players (the media viewer, clips embedded in notes)
    // stream through the asset protocol. No 'self', no data: or blob:, no remote origin.
    expect(directives.get("media-src")).toEqual(["mosaic-asset:", "http://mosaic-asset.localhost"]);
  });
});
