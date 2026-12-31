// Renderers shared by editor widgets and viewers: KaTeX and Mermaid, with caching.

import katex from "katex";
import "katex/dist/katex.min.css";
import { HIGH_CONTRAST, paletteVariables } from "../colorThemes";
import { isDark, visualTheme } from "../theme";
import { sanitizeMathHtml, sanitizeMermaidSvg } from "../sanitizeSvg";

import { cacheGet, cacheSet } from "../renderCache";

export { RENDER_CACHE_SIZE, cacheGet, cacheSet } from "../renderCache";

export function renderMath(src: string, display: boolean): string {
  return sanitizeMathHtml(
    katex.renderToString(src, { displayMode: display, throwOnError: false, output: "htmlAndMathml" }),
  );
}

/** Mermaid with its math plugin, which draws `$$…$$` in labels and loads its typesetter only for those. */
async function loadMermaid() {
  const [{ default: mermaid }, { math }] = await Promise.all([import("mermaid"), import("@mermaid-js/plugin-math")]);
  await mermaid.registerPlugins([math]);
  return mermaid;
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
  mermaidReady ??= loadMermaid();
  const mermaid = await mermaidReady;
  if (mermaidTheme !== visual) {
    // Mermaid sizes boxes by measuring text in this font: "inherit" can't be measured, and labels then
    // run out of their boxes.
    const fontFamily = getComputedStyle(document.documentElement).fontFamily || "sans-serif";
    mermaid.initialize({
      startOnLoad: false,
      securityLevel: "strict",
      fontFamily,
      // Plain colours: with variables, Mermaid derives label colours in CSS that needs Safari 16.4, and on
      // macOS 12 they turned black in dark mode.
      output: { cssVariables: false },
      ...mermaidColors(),
    });
    mermaidTheme = visual;
  }
  // Mermaid's strict mode still lets labels carry links, form controls and styles: clean it like any
  // other rendered markup, since the same SVG goes into the editor and into exported HTML.
  const svg = sanitizeMermaidSvg((await mermaid.render(`mermaid-${++seq}`, src)).svg);
  cacheSet(mermaidCache, key, svg);
  return svg;
}
