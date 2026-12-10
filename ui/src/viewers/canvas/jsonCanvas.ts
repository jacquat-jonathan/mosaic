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
  const problem = diagramProblem(data as Record<string, unknown>, nodes, edges as CanvasEdge[]);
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
 * What the write validator (crates/mosaic-core/src/validate.rs) refuses in a canvas that the editor
 * would otherwise draw wrongly or silently change: repeated ids, connections to missing cards, and
 * diagram fields with values Mosaic doesn't know. Same checks, order and messages (see
 * canvas_checks.json). Missing positions and card text are left to the lenient handling above.
 */
function diagramProblem(doc: Record<string, unknown>, nodes: CanvasNode[], edges: CanvasEdge[]): string | null {
  if (Object.hasOwn(doc, "hover") && doc.hover !== "neighbours" && doc.hover !== "arrows")
    return `"hover" must be one of neighbours, arrows, not ${shown(doc.hover)}`;
  const ids = new Set<string>();
  for (const n of nodes) {
    const at = `node ${shown(n.id)}`;
    if (ids.has(n.id)) return `${at}: the id is used twice`;
    ids.add(n.id);
    const problem =
      oneOf(n, "shape", "shapes", at) ?? oneOf(n, "border", "borders", at) ?? oneOf(n, "icon", "icons", at);
    if (problem) return problem;
  }
  for (const e of edges) {
    const at = `edge ${shown(e.id)}`;
    for (const key of ["fromNode", "toNode"] as const)
      if (!ids.has(e[key])) return `${at}: "${key}" points to ${shown(e[key])}, which isn't a node`;
    const problem =
      oneOf(e, "fromSide", "sides", at) ??
      oneOf(e, "toSide", "sides", at) ??
      oneOf(e, "line", "lines", at) ??
      oneOf(e, "route", "routes", at) ??
      oneOf(e, "fromEnd", "ends", at) ??
      oneOf(e, "toEnd", "ends", at) ??
      numberIn(e, "fromOffset", 0, 1, at) ??
      numberIn(e, "toOffset", 0, 1, at) ??
      numberIn(e, "thickness", 0.5, 20, at);
    if (problem) return problem;
    if (
      Object.hasOwn(e, "flows") &&
      !(Array.isArray(e.flows) && e.flows.every((f) => typeof f === "string" && f.trim() !== ""))
    )
      return `${at}: "flows" must be a list of flow names, not ${shown(e.flows)}`;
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

/** Preset colours "1"–"6" (red, orange, yellow, green, cyan, purple) or any hex value. */
export const PRESET_COLORS: Record<string, string> = {
  "1": "#e5484d",
  "2": "#f76b15",
  "3": "#e2b400",
  "4": "#30a46c",
  "5": "#05a2c2",
  "6": "#8e4ec6",
};

/** Only real hex colours reach SVG/CSS attributes; anything else falls back to the theme colour. */
const HEX_COLOR = /^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;

export function colorOf(c: string | undefined): string | undefined {
  if (!c) return undefined;
  return PRESET_COLORS[c] ?? (HEX_COLOR.test(c) ? c : undefined);
}

export function newId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}
