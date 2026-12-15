// JSON Canvas 1.0 (https://jsoncanvas.org) — the format Obsidian uses for .canvas files.
// Unknown fields are preserved on save so files written by other tools survive a round trip.

import format from "../../../../crates/mosaic-core/src/diagram_format.json";

export type Side = "top" | "right" | "bottom" | "left";

export interface CanvasNode {
  id: string;
  /** "text" | "file" | "link" | "group", or a type from a newer tool, which is kept as is. */
  type: string;
  x: number;
  y: number;
  width: number;
  height: number;
  color?: string;
  text?: string;
  file?: string;
  subpath?: string;
  url?: string;
  label?: string;
  /** Mosaic diagrams: a shape for a text card, and its border (see ui/src/diagrams/shapes.tsx). */
  shape?: string;
  border?: string;
  /** Mosaic diagrams: a network / cloud icon drawn above the label (see ui/src/diagrams/icons.tsx). */
  icon?: string;
  /** Mosaic: the text's size ("small", "medium", "large", "x-large") and alignment ("left", "center", "right"). */
  textSize?: string;
  textAlign?: string;
  /** "top" | "middle" | "bottom" (diagram_format.json `verticalAligns`). */
  verticalAlign?: string;
  /** Mosaic: a locked card can't be moved, resized, edited or deleted until it is unlocked. */
  locked?: boolean;
  /** Mosaic: the id of a Board task the card shows, live; `text` keeps its title for other apps. */
  task?: string;
  /** A note the person left for the AI: act on it, then remove the field. */
  aiNote?: string;
  /** Mosaic: the page a PDF file card shows (from 1; the first when absent). */
  page?: number;
  [extra: string]: unknown;
}

export interface CanvasEdge {
  id: string;
  fromNode: string;
  toNode: string;
  fromSide?: Side;
  toSide?: Side;
  /** "none" | "arrow" in JSON Canvas; Mosaic adds UML arrowheads (triangle, open, diamond…). */
  fromEnd?: string;
  toEnd?: string;
  color?: string;
  label?: string;
  /** Mosaic diagrams: "dashed" | "dotted" (solid when absent), and labels near each end. */
  line?: string;
  fromLabel?: string;
  toLabel?: string;
  /** Mosaic diagrams: where along `fromSide` / `toSide` the connection attaches (0–1, middle when absent). */
  fromOffset?: number;
  toOffset?: number;
  /** Mosaic diagrams: line width in pixels (2 when absent). */
  thickness?: number;
  /** Mosaic diagrams: "curved" (default), "straight", or "orthogonal" (around other cards). */
  route?: string;
  /** Mosaic diagrams: a colour (preset or hex) that tints and outlines the connection's labels. */
  labelColor?: string;
  [extra: string]: unknown;
}

export interface CanvasDoc {
  nodes: CanvasNode[];
  edges: CanvasEdge[];
  [extra: string]: unknown;
}

export class CanvasParseError extends Error {}

export function parseCanvas(text: string): CanvasDoc {
  if (!text.trim()) return { nodes: [], edges: [] };
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch (e) {
    throw new CanvasParseError(`Not valid JSON: ${(e as Error).message}`);
  }
  if (!data || typeof data !== "object" || Array.isArray(data))
    throw new CanvasParseError("A canvas must be a JSON object.");
  const doc = data as Partial<CanvasDoc>;
  const nodes = Array.isArray(doc.nodes) ? doc.nodes : [];
  const edges = Array.isArray(doc.edges) ? doc.edges : [];
  for (const n of nodes) {
    if (typeof n?.id !== "string" || typeof n.type !== "string") {
      throw new CanvasParseError(`Invalid node: ${JSON.stringify(n).slice(0, 120)}`);
    }
    // Geometry is interpolated into SVG attributes: anything but a finite number becomes 0.
    for (const key of ["x", "y", "width", "height"] as const) {
      if (key in n && !Number.isFinite(n[key])) n[key] = Number.isFinite(Number(n[key])) ? Number(n[key]) : 0;
    }
    // Card text, paths and labels are rendered as strings: anything else would throw while drawing.
    for (const key of ["text", "file", "subpath", "url", "label"] as const) {
      if (n[key] !== undefined && typeof n[key] !== "string")
        throw new CanvasParseError(`Invalid node "${n.id}": "${key}" must be text.`);
    }
  }
  for (const e of edges as unknown[]) {
    const edge = e as Partial<CanvasEdge> | null;
    if (
      !edge ||
      typeof edge !== "object" ||
      Array.isArray(edge) ||
      typeof edge.id !== "string" ||
      typeof edge.fromNode !== "string" ||
      typeof edge.toNode !== "string" ||
      (edge.label !== undefined && typeof edge.label !== "string")
    ) {
      throw new CanvasParseError(`Invalid edge: ${String(JSON.stringify(e)).slice(0, 120)}`);
    }
  }
  const problem = diagramProblem(nodes, edges as CanvasEdge[]);
  if (problem) throw new CanvasParseError(problem);
  return { ...doc, nodes, edges } as CanvasDoc;
}

/** Shows a value in a message as JSON, like the Rust validator does. */
const shown = (v: unknown) => JSON.stringify(v);

/** An optional field must hold one of the names in diagram_format.json (an object's keys, or a list). */
function oneOf(item: Record<string, unknown>, key: string, allowed: string, at: string): string | null {
  if (!Object.hasOwn(item, key)) return null;
  const list = (format as Record<string, unknown>)[allowed];
  // Object keys sorted like serde_json's map, so the messages match the validator's.
  const names = Array.isArray(list) ? (list as string[]) : Object.keys(list ?? {}).sort();
  const v = item[key];
  if (typeof v === "string" && names.includes(v)) return null;
  return `${at}: "${key}" must be one of ${names.join(", ")}, not ${shown(v)}`;
}

function numberIn(item: Record<string, unknown>, key: string, min: number, max: number, at: string): string | null {
  if (!Object.hasOwn(item, key)) return null;
  const v = item[key];
  if (typeof v === "number" && v >= min && v <= max) return null;
  return `${at}: "${key}" must be a number from ${min} to ${max}, not ${shown(v)}`;
}

/**
 * What the write validator (crates/mosaic-core/src/validate.rs) refuses and the editor can't draw
 * faithfully: repeated ids, connections to missing cards (dropped on the next save), and sides or
 * attachment points that have no handle (an invisible connection). Same order and messages as the
 * validator (see canvas_checks.json). Unknown shapes, icons, line styles and the like are refused on
 * write but still drawn here with a fallback, and missing positions and card text stay lenient.
 */
function diagramProblem(nodes: CanvasNode[], edges: CanvasEdge[]): string | null {
  const ids = new Set<string>();
  for (const n of nodes) {
    if (ids.has(n.id)) return `node ${shown(n.id)}: the id is used twice`;
    ids.add(n.id);
  }
  for (const e of edges) {
    const at = `edge ${shown(e.id)}`;
    for (const key of ["fromNode", "toNode"] as const)
      if (!ids.has(e[key])) return `${at}: "${key}" points to ${shown(e[key])}, which isn't a node`;
    const problem =
      oneOf(e, "fromSide", "sides", at) ??
      oneOf(e, "toSide", "sides", at) ??
      numberIn(e, "fromOffset", 0, 1, at) ??
      numberIn(e, "toOffset", 0, 1, at);
    if (problem) return problem;
  }
  return null;
}

export const KNOWN_NODE_TYPES = ["text", "file", "link", "group"];

/**
 * How a canvas file was written, so saving it keeps its layout and a diff shows only what changed:
 * Obsidian puts each card and connection on one line (`compact`), other tools indent every field,
 * minified files have no indent at all.
 */
export interface CanvasFormat {
  indent: string;
  compact: boolean;
  trailingNewline: boolean;
  crlf: boolean;
}

/** New canvases: Obsidian's tab indentation. */
export const DEFAULT_CANVAS_FORMAT: CanvasFormat = {
  indent: "\t",
  compact: false,
  trailingNewline: false,
  crlf: false,
};

export function detectCanvasFormat(text: string): CanvasFormat {
  if (!text.trim()) return DEFAULT_CANVAS_FORMAT;
  const indent = /\n([ \t]+)"/.exec(text)?.[1] ?? (/\n/.test(text.trim()) ? "\t" : "");
  return {
    indent,
    // An item written whole on its own line inside "nodes" or "edges".
    compact: /^[ \t]+\{".*\},?\r?$/m.test(text),
    trailingNewline: /\n$/.test(text),
    crlf: text.includes("\r\n"),
  };
}

export function serializeCanvas(doc: CanvasDoc, format: CanvasFormat = DEFAULT_CANVAS_FORMAT): string {
  let out: string;
  if (format.compact) {
    const i = format.indent || "\t";
    const fields = Object.entries(doc)
      .filter(([, value]) => value !== undefined)
      .map(([key, value]) =>
        Array.isArray(value) && (key === "nodes" || key === "edges") && value.length
          ? `${i}${JSON.stringify(key)}:[\n${value.map((item) => `${i}${i}${JSON.stringify(item)}`).join(",\n")}\n${i}]`
          : `${i}${JSON.stringify(key)}:${JSON.stringify(value)}`,
      );
    out = `{\n${fields.join(",\n")}\n}`;
  } else out = JSON.stringify(doc, null, format.indent);
  if (format.trailingNewline) out += "\n";
  return format.crlf ? out.replace(/\n/g, "\r\n") : out;
}

/** Preset colours "1"–"6" (red, orange, yellow, green, cyan, purple), shared with the Rust renderer. */
export const PRESET_COLORS: Record<string, string> = Object.fromEntries(
  Object.entries(format.colors).map(([key, c]) => [key, c.hex]),
);
/** Every colour the editor offers: the presets (stored as their key) and more swatches (stored as hex). */
export const COLOR_SWATCHES: { value: string; name: string; hex: string }[] = [
  ...Object.entries(format.colors).map(([key, c]) => ({ value: key, name: c.name, hex: c.hex })),
  ...format.palette.map((c) => ({ value: c.hex, name: c.name, hex: c.hex })),
];

/** Only real hex colours reach SVG/CSS attributes; anything else falls back to the theme colour. */
const HEX_COLOR = /^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;

/** The colour lines and text use: a preset resolved, a hex value as written, otherwise undefined. */
export function colorOf(c: string | undefined): string | undefined {
  if (!c) return undefined;
  // Own keys only: "constructor" must not find a property of every object.
  if (Object.hasOwn(PRESET_COLORS, c)) return PRESET_COLORS[c];
  return HEX_COLOR.test(c) ? c : undefined;
}

/** The colour as #rrggbb (short forms expanded, alpha dropped), to append a fill's own alpha to. */
export function rgbOf(c: string | undefined): string | undefined {
  const color = colorOf(c);
  if (!color) return undefined;
  const hex = color.slice(1);
  if (hex.length <= 4) return `#${[...hex.slice(0, 3)].map((d) => d + d).join("")}`;
  return `#${hex.slice(0, 6)}`;
}

/** A translucent fill of the colour: `alpha` is a two-digit hex byte ("14" ≈ 8 %). */
export function tintOf(c: string | undefined, alpha: string): string | undefined {
  const rgb = rgbOf(c);
  return rgb && `${rgb}${alpha}`;
}

export function newId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Text sizes in pixels, by name (diagram_format.json `textSizes`). */
export const TEXT_SIZES: Record<string, number> = format.textSizes;
export const TEXT_ALIGNS = format.textAligns as TextAlign[];
export type TextAlign = "left" | "center" | "right";
/** The card's text size in pixels: 14 unless `textSize` is one of the sizes. */
export const textSizeOf = (n: { textSize?: unknown }): number =>
  typeof n.textSize === "string" && Object.hasOwn(TEXT_SIZES, n.textSize) ? TEXT_SIZES[n.textSize] : 14;
/** The card's text alignment, or undefined (the default: left on cards, centred in shapes). */
export const textAlignOf = (n: { textAlign?: unknown }): TextAlign | undefined =>
  TEXT_ALIGNS.find((a) => a === n.textAlign);
export type VerticalAlign = "top" | "middle" | "bottom";
export const VERTICAL_ALIGNS = format.verticalAligns as VerticalAlign[];
/** The card's vertical alignment, or undefined (the default: top on cards, middle in shapes). */
export const verticalAlignOf = (n: { verticalAlign?: unknown }): VerticalAlign | undefined =>
  VERTICAL_ALIGNS.find((a) => a === n.verticalAlign);
/** Space around a card's text in px, [top and bottom, left and right] (diagram_format.json). */
export const TEXT_PADDING = format.textPadding as { card: [number, number]; shape: [number, number] };
/** A note the person left for the AI on a card, or undefined. */
export const aiNoteOf = (n: { aiNote?: unknown }): string | undefined =>
  typeof n.aiNote === "string" && n.aiNote.trim() ? n.aiNote : undefined;
/** Only `true` locks a card. */
export const isLocked = (n: { locked?: unknown }): boolean => n.locked === true;
/** The page a PDF card shows: `page` when it is a whole number from 1, else the first. */
export const pageOf = (n: { page?: unknown }): number =>
  typeof n.page === "number" && Number.isInteger(n.page) && n.page >= 1 ? n.page : 1;
