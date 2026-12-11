// Renderers shared by editor widgets and viewers: KaTeX and Mermaid, with caching.

import katex from "katex";
import "katex/dist/katex.min.css";
import { HIGH_CONTRAST, paletteVariables } from "../colorThemes";
import { isDark, visualTheme } from "../theme";
import { sanitizeMathHtml, sanitizeMermaidSvg } from "../sanitizeSvg";

/** How many rendered drawings a cache keeps; the oldest unused one goes first. */
export const RENDER_CACHE_SIZE = 50;

/** Stores `value` in an insertion-ordered map used as a small LRU cache. */
export function cacheSet<V>(cache: Map<string, V>, key: string, value: V, max = RENDER_CACHE_SIZE) {
  cache.delete(key);
  cache.set(key, value);
  while (cache.size > max) cache.delete(cache.keys().next().value!);
}

/** Reads an LRU entry, marking it as recently used. */
export function cacheGet<V>(cache: Map<string, V>, key: string): V | undefined {
  const hit = cache.get(key);
  if (hit !== undefined) cacheSet(cache, key, hit);
  return hit;
}

export function renderMath(src: string, display: boolean): string {
  return sanitizeMathHtml(
    katex.renderToString(src, { displayMode: display, throwOnError: false, output: "htmlAndMathml" }),
  );
}

let mermaidReady: Promise<typeof import("mermaid").default> | null = null;
let mermaidTheme = "";
const mermaidCache = new Map<string, string>();
let seq = 0;

/** Mermaid's built-in themes, or solid palette colours with full-strength lines for High contrast. */
function mermaidColors() {
  const dark = isDark();
  if (!visualTheme().startsWith("high-contrast")) return { theme: dark ? "dark" : "default" } as const;
  const c = paletteVariables(HIGH_CONTRAST, dark, "theme");
  return {
    theme: "base",
    themeVariables: {
      darkMode: dark,
      background: c.bg,
      fontSize: "16px",
      primaryColor: c.bg,
      primaryTextColor: c.fg,
      primaryBorderColor: c.fg,
      secondaryColor: c["bg-side"],
      secondaryTextColor: c.fg,
      secondaryBorderColor: c.fg,
      tertiaryColor: c["bg-side"],
      tertiaryTextColor: c.fg,
      tertiaryBorderColor: c.fg,
      lineColor: c.fg,
      textColor: c.fg,
      mainBkg: c.bg,
      nodeBorder: c.fg,
      clusterBkg: c["bg-side"],
      clusterBorder: c.fg,
      edgeLabelBackground: c.bg,
      titleColor: c.fg,
      noteBkgColor: c["bg-side"],
      noteTextColor: c.fg,
      noteBorderColor: c.fg,
      actorBkg: c.bg,
      actorBorder: c.fg,
      actorTextColor: c.fg,
      signalColor: c.fg,
      signalTextColor: c.fg,
      labelTextColor: c.fg,
    },
  } as const;
}

/** Renders a Mermaid diagram to SVG markup. Loaded lazily: Mermaid is large. */
export async function renderMermaid(src: string): Promise<string> {
  const visual = visualTheme();
  const key = `${visual}\n${src}`;
  const hit = cacheGet(mermaidCache, key);
  if (hit) return hit;
  mermaidReady ??= import("mermaid").then((m) => m.default);
  const mermaid = await mermaidReady;
  if (mermaidTheme !== visual) {
    mermaid.initialize({ startOnLoad: false, securityLevel: "strict", fontFamily: "inherit", ...mermaidColors() });
    mermaidTheme = visual;
  }
  // Mermaid's strict mode still lets labels carry links, form controls and styles: clean it like any
  // other rendered markup, since the same SVG goes into the editor and into exported HTML.
  const svg = sanitizeMermaidSvg((await mermaid.render(`mermaid-${++seq}`, src)).svg);
  cacheSet(mermaidCache, key, svg);
  return svg;
}
