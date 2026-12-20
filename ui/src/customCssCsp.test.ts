// The Content-Security-Policy is what really stops custom CSS (and anything else in the page) from
// loading remote files; customCss.ts only adds a filter on top. These directives must not be widened.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, test } from "vitest";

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

test.each(["default-src", "img-src", "font-src"])("%s names no remote origin", (name) => {
  const sources = directives.get(name);
  expect(sources, `${name} is missing`).toBeDefined();
  for (const source of sources ?? []) expect(LOCAL.has(source), `${name} allows ${source}`).toBe(true);
});

test("style-src stays exactly as it is", () => {
  // 'unsafe-inline' predates custom CSS (React and the editors set inline styles); custom CSS goes
  // through a constructed stylesheet and needs nothing more, so nothing may be added here.
  expect(directives.get("style-src")).toEqual(["'self'", "'unsafe-inline'"]);
});

test("audio and video come from the vault only", () => {
  // The one directive added since custom CSS: players (the media viewer, clips embedded in notes)
  // stream through the asset protocol. No 'self', no data: or blob:, no remote origin.
  expect(directives.get("media-src")).toEqual(["mosaic-asset:", "http://mosaic-asset.localhost"]);
});
