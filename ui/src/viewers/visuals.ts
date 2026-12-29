// Chart (Vega-Lite) and graph (Graphviz) rendering. Both libraries are bundled and run fully offline;
// chart data referenced by URL is loaded from the vault, never from the network.

import Papa from "papaparse";
import { api } from "../ipc/api";
import { parentOf } from "../paths";
import { HIGH_CONTRAST, paletteVariables } from "../colorThemes";
import { isDark, isHighContrast } from "../theme";
import { sanitizeSvg } from "../sanitizeSvg";
import { decodeLinkUrl } from "../markdownSource";
import { cacheGet, cacheSet } from "../renderCache";
import { t } from "../i18n";
import "./chartStyles.css";

function resolveRelative(fromFile: string, rel: string): string {
  const parts = parentOf(fromFile).split("/").filter(Boolean);
  for (const seg of rel.replace(/^\//, "").split("/")) {
    if (seg === "..") parts.pop();
    else if (seg && seg !== ".") parts.push(seg);
  }
  return parts.join("/");
}

/** Replaces every `data: { url }` in a spec with inline values read from the vault. */
async function inlineData(spec: unknown, fromFile: string): Promise<void> {
  if (!spec || typeof spec !== "object") return;
  const obj = spec as Record<string, unknown>;
  const data = obj.data as Record<string, unknown> | undefined;
  if (data && typeof data.url === "string") {
    const url = data.url;
    if (/^[a-z][a-z0-9+.-]*:|^\/\//i.test(url))
      throw new Error(t("Remote data isn't loaded (Mosaic works offline): {url}", { url }));
    // A stray `%` (`50%.csv`) must not throw, and `%26` or `%2C` name `&` and `,` like in note links.
    const path = resolveRelative(fromFile, decodeLinkUrl(url));
    const text = (await api.read(path)).content ?? "";
    const type = (data.format as { type?: string } | undefined)?.type ?? (/\.(csv|tsv)$/i.test(path) ? "csv" : "json");
    const values =
      type === "csv" || type === "tsv"
        ? Papa.parse(text, {
            header: true,
            dynamicTyping: true,
            skipEmptyLines: true,
            delimiter: type === "tsv" ? "\t" : "",
          }).data
        : JSON.parse(text);
    const property = (data.format as { property?: string } | undefined)?.property;
    obj.data = {
      ...Object.fromEntries(Object.entries(data).filter(([k]) => k !== "url" && k !== "format")),
      values: property ? values[property] : values,
    };
  }
  for (const v of Object.values(obj)) {
    if (Array.isArray(v)) for (const item of v) await inlineData(item, fromFile);
    else if (v && typeof v === "object") await inlineData(v, fromFile);
  }
}

const offlineLoader = {
  load: async (uri: string) => {
    throw new Error(t("Network access is disabled: {uri}", { uri }));
  },
  sanitize: async (uri: string) => {
    throw new Error(t("Network access is disabled: {uri}", { uri }));
  },
  http: async (uri: string) => {
    throw new Error(t("Network access is disabled: {uri}", { uri }));
  },
  file: async (uri: string) => {
    throw new Error(t("Network access is disabled: {uri}", { uri }));
  },
};

/**
 * Takes out what would let a spec reach outside its chart: `usermeta.embedOptions` (vega-embed merges
 * it over Mosaic's options: the action menu, the code-generating expression engine, the loader) and
 * every `bind.element` (Vega empties the element a CSS selector names, such as the app's root).
 * Bindings without an element are drawn under the chart as usual.
 */
export function confineSpec(spec: unknown): void {
  if (!spec || typeof spec !== "object") return;
  if (Array.isArray(spec)) {
    for (const item of spec) confineSpec(item);
    return;
  }
  const obj = spec as Record<string, unknown>;
  const meta = obj.usermeta;
  if (meta && typeof meta === "object" && !Array.isArray(meta)) delete (meta as Record<string, unknown>).embedOptions;
  const bind = obj.bind;
  if (bind && typeof bind === "object" && !Array.isArray(bind)) delete (bind as Record<string, unknown>).element;
  for (const v of Object.values(obj)) confineSpec(v);
}

/** The chart drawn in each element, finalized when the element is drawn again or has left the page. */
const views = new Map<HTMLElement, { finalize(): void }>();

function releaseViews(el: HTMLElement) {
  for (const [host, view] of views)
    if (host === el || !host.isConnected) {
      view.finalize();
      views.delete(host);
    }
}

export async function renderChart(source: string, el: HTMLElement, fromFile: string): Promise<void> {
  let spec: Record<string, unknown>;
  try {
    spec = JSON.parse(source);
  } catch (e) {
    throw new Error(t("Chart spec is not valid JSON: {error}", { error: (e as Error).message }));
  }
  await inlineData(spec, fromFile);
  confineSpec(spec);
  const { default: embed } = await import("vega-embed");
  releaseViews(el);
  el.innerHTML = "";
  const target = document.createElement("div");
  el.appendChild(target);
  const result = await embed(target, spec as never, {
    actions: false,
    // Both libraries' own stylesheets need Safari 16.4; chartStyles.css has the rules charts use.
    defaultStyle: false,
    tooltip: { disableDefaultStyle: true },
    // Use Vega's expression interpreter instead of generated functions. Tauri's CSP deliberately
    // disallows `unsafe-eval`, so the default code-generation path cannot run in the app webview.
    ast: true,
    renderer: "svg",
    theme: isDark() ? "dark" : undefined,
    config: { background: "transparent", view: { continuousWidth: 520, continuousHeight: 300, step: 44 } },
    loader: offlineLoader as never,
  });
  // Drawn again meanwhile (or gone): this chart is already off the page.
  if (!result) return;
  if (!el.contains(target)) result.finalize();
  else views.set(el, result);
}

let vizInstance: Promise<import("@viz-js/viz").Viz> | null = null;
/** Drawn graphs by ink colour and source: a graph that scrolls back into view isn't laid out again. */
const graphvizCache = new Map<string, string>();

export async function renderGraphviz(source: string, el: HTMLElement): Promise<void> {
  const fg = isHighContrast()
    ? paletteVariables(HIGH_CONTRAST, isDark(), "theme").fg
    : isDark()
      ? "#e4e5ea"
      : "#1d1f26";
  // The colour is the only thing besides the source that the drawing depends on.
  const key = `${fg}\n${source}`;
  const drawn = cacheGet(graphvizCache, key);
  if (drawn !== undefined) {
    el.innerHTML = drawn;
    return;
  }
  vizInstance ??= import("@viz-js/viz").then((m) => m.instance());
  const viz = await vizInstance;
  const result = viz.render(source, {
    format: "svg",
    graphAttributes: { bgcolor: "transparent", color: fg, fontcolor: fg, fontname: "Helvetica" },
    nodeAttributes: { color: fg, fontcolor: fg, fontname: "Helvetica" },
    edgeAttributes: { color: fg, fontcolor: fg, fontname: "Helvetica" },
  });
  if (result.status !== "success") {
    throw new Error(result.errors.map((e) => e.message).join("\n") || t("Graphviz couldn't render this graph."));
  }
  // DOT `URL`/`href` attributes are copied into the SVG as links.
  const svg = sanitizeSvg(result.output);
  cacheSet(graphvizCache, key, svg);
  el.innerHTML = svg;
}
