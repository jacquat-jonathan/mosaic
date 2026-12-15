// A canvas drawn as one standalone SVG: for diagrams embedded in notes and for SVG / PNG export.
// It draws the same shapes, connections and arrowheads as the editor, with labels as plain text
// (Markdown emphasis removed), so the file opens anywhere without fonts or scripts.

import {
  colorOf,
  rgbOf,
  TEXT_PADDING,
  textAlignOf,
  textSizeOf,
  tintOf,
  verticalAlignOf,
  type TextAlign,
  type VerticalAlign,
  type CanvasDoc,
  type CanvasEdge,
  type CanvasNode,
  type Side,
} from "../viewers/canvas/jsonCanvas";
import {
  ACTOR_BODY,
  ACTOR_HEAD,
  CSS_SHAPES,
  OUTLINES,
  borderOf,
  drawOf,
  SOLID,
  dashArray,
  isEnd,
  isShape,
  LABELLESS,
  type EndName,
  type ShapeName,
} from "./shapes";
import { HIGH_CONTRAST, paletteVariables } from "../colorThemes";
import { iconMarkup } from "./icons";
import { midpoint, roundedPath, routeAround } from "./route";
import { timingSvg } from "./timing";

/**
 * A card's 34×34 icon, centred across the card, its top `max(10, iconTop × height)` below the card's
 * top (`iconTop`: the shape's `iconTop`, 0 for plain cards), and the height it takes (that offset +
 * 38), after which the text starts. Same as `icon_svg` in crates/mosaic-core/src/render.rs.
 */
function iconSvg(n: CanvasNode, color: string, iconTop = 0): { svg: string; height: number } {
  const markup = n.icon ? iconMarkup(n.icon, color, 34) : null;
  if (!markup) return { svg: "", height: 0 };
  const top = Math.max(10, iconTop * n.height);
  return { svg: markup.replace("<svg ", `<svg x="${n.x + n.width / 2 - 17}" y="${n.y + top}" `), height: top + 38 };
}

interface Theme {
  bg: string;
  fg: string;
  muted: string;
  stroke: string;
  card: string;
}

const LIGHT: Theme = { bg: "#ffffff", fg: "#1f2328", muted: "#6b7080", stroke: "#8a8f9c", card: "#d0d4dc" };
const DARK: Theme = { bg: "#1e1f24", fg: "#e6e7ea", muted: "#9a9fad", stroke: "#8a8f9c", card: "#3a3d45" };
/** The High contrast palette's own colours (colorThemes.ts): solid text and full-strength outlines. */
function highContrastTheme(dark: boolean): Theme {
  const c = paletteVariables(HIGH_CONTRAST, dark, "theme");
  return { bg: c.bg, fg: c.fg, muted: c.muted, stroke: c.fg, card: c.border };
}

const FONT = 14;
const LINE = 19;
const PAD = 40;

// XML can't hold control characters (other than tab and line breaks) at all: leave them out, or the
// exported SVG won't open. Same as `esc` in crates/mosaic-core/src/render.rs.
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching control characters is the point
const NOT_XML = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g;
const esc = (s: string) =>
  s.replace(NOT_XML, "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** Markdown → plain lines: headings, emphasis, links and list markers removed. */
export function plainLines(text: string): string[] {
  return text
    .replace(/```[\s\S]*?```/g, "[diagram]")
    .split("\n")
    .map((l) =>
      l
        .replace(/^#{1,6}\s+/, "")
        .replace(/^\s*[-*+]\s+/, "• ")
        .replace(/!?\[\[([^\]|]+)(\|([^\]]+))?\]\]/g, (_m, t: string, _a, alias?: string) => alias ?? t)
        .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
        .replace(/<\/?(a|b|br|code|div|em|font|i|kbd|mark|p|s|small|span|strong|sub|sup|u)\b[^<>]*>/gi, "")
        .replace(/~~/g, "")
        .replace(/[*_`]/g, "")
        .trim(),
    );
}

/** Word-wraps to roughly `width` pixels (about 7.2 px per character at 14 px). */
function wrap(lines: string[], width: number, size = FONT): string[] {
  const max = Math.max(4, Math.floor(width / ((7.2 * size) / FONT)));
  const out: string[] = [];
  for (const line of lines) {
    if (line.length <= max) {
      out.push(line);
      continue;
    }
    let cur = "";
    for (const word of line.split(" ")) {
      if (cur && `${cur} ${word}`.length > max) {
        out.push(cur);
        cur = word;
      } else cur = cur ? `${cur} ${word}` : word;
    }
    if (cur) out.push(cur);
  }
  return out;
}

/**
 * The lines of a label in the box `x, y, w, h`, `pad` (`[top/bottom, left/right]`) inside its edges:
 * wrapped to `w - 2 × left/right`, cut to the lines that start above the bottom padding, and placed at
 * the top, middle or bottom (`style.valign`; by default middle when `centred`, else top), never higher
 * than the top padding. Same as `text_block` in crates/mosaic-core/src/render.rs, checked against
 * canvas_render_cases.json.
 */
function textBlock(
  lines: string[],
  x: number,
  y: number,
  w: number,
  h: number,
  t: Theme,
  centred: boolean,
  bold: boolean,
  style: TextStyle,
  pad: readonly [number, number],
): string {
  // Only known sizes and alignments get here (textSizeOf / textAlignOf / verticalAlignOf), never a raw value.
  const size = style.size ?? FONT;
  const line = (LINE * size) / FONT;
  const [pv, ph] = pad;
  const fit = Math.max(1, Math.floor((h - pv) / line));
  const shown = wrap(lines, w - 2 * ph, size)
    .filter((l, i, all) => l !== "" || (i > 0 && i < all.length - 1))
    .slice(0, fit);
  const used = shown.length * line;
  const valign = style.valign ?? (centred ? "middle" : "top");
  const start = valign === "middle" ? (h - used) / 2 : valign === "bottom" ? h - pv - used : pv;
  const top = y + Math.max(pv, start) + line * 0.72;
  const align = style.align ?? (centred ? "center" : "left");
  const anchor = align === "center" ? ` text-anchor="middle"` : align === "right" ? ` text-anchor="end"` : "";
  const tx = align === "center" ? x + w / 2 : align === "right" ? x + w - ph : x + ph;
  return shown
    .map(
      (l, i) =>
        `<text x="${tx.toFixed(1)}" y="${(top + i * line).toFixed(1)}"${anchor} font-size="${size}" fill="${t.fg}"${bold && i === 0 ? ' font-weight="600"' : ""}>${esc(l)}</text>`,
    )
    .join("");
}

/** A card's `textSize`, `textAlign` and `verticalAlign`, each only from the known values. */
interface TextStyle {
  size?: number;
  align?: TextAlign;
  valign?: VerticalAlign;
}
const styleOf = (n: CanvasNode): TextStyle => ({
  size: textSizeOf(n),
  align: textAlignOf(n),
  valign: verticalAlignOf(n),
});
/** The space kept around a card's text, `[top/bottom, left/right]`: plain cards ("card") or shapes ("shape"). */
const padding = (kind: "card" | "shape"): readonly [number, number] => TEXT_PADDING[kind];

function shapeSvg(n: CanvasNode, shape: ShapeName, theme: Theme): string {
  const { x, y, width: w, height: h } = n;
  const color = colorOf(n.color);
  const d = drawOf(shape);
  // Text on paper (a sticky note) is the paper's ink, in both themes.
  const t = d.ink ? { ...theme, fg: d.ink } : theme;
  const border = borderOf(shape, n.border);
  const stroke = border === "none" ? "transparent" : (color ?? t.stroke);
  // Paper (a sticky note): its own colour, or the card's colour mixed 40 % into white (over a white sheet).
  const fill = d.paper ? (tintOf(n.color, "66") ?? d.paper) : (tintOf(n.color, "24") ?? t.bg);
  const dash = dashArray(border);
  const da = dash ? ` stroke-dasharray="${dash}"` : "";
  const sw = `stroke="${stroke}" stroke-width="2" stroke-linejoin="round"${da}`;
  let body = "";
  if (d.shadow) body += `<rect x="${x + 1.5}" y="${y + 4}" width="${w}" height="${h}" rx="4" fill="#0000001f"/>`;
  if (d.paper)
    body += `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${typeof d.rect === "number" ? d.rect : 0}" fill="#ffffff"/>`;
  const radius = CSS_SHAPES[shape];
  if (shape === "final") {
    const r = Math.min(w, h) / 2;
    body = `<circle cx="${x + w / 2}" cy="${y + h / 2}" r="${r - 1}" fill="${t.bg}" ${sw}/><circle cx="${x + w / 2}" cy="${y + h / 2}" r="${r * 0.58}" fill="${stroke}"/>`;
  } else if (shape === "actor") {
    const s = Math.min(w / 40, (h * 0.72) / 64);
    const ox = x + w / 2 - 20 * s;
    const head = ACTOR_HEAD;
    body = `<g transform="translate(${ox},${y}) scale(${s})" fill="${fill}" stroke="${stroke}" stroke-width="${2 / s}" stroke-linejoin="round"><circle cx="${head.cx}" cy="${head.cy}" r="${head.r}"/><path d="${ACTOR_BODY}"/></g>`;
  } else if (d.special === "sticker") {
    // The card's text (usually an emoji) drawn large, with no outline.
    const text = plainLines(n.text ?? "").find((l) => l.trim()) ?? "";
    return `<text x="${x + w / 2}" y="${y + h / 2}" text-anchor="middle" dominant-baseline="central" font-size="${Math.round(Math.min(w, h) * 0.7)}" fill="${color ?? t.fg}">${esc(text.trim())}</text>`;
  } else if (shape === "timing") {
    body = `<rect x="${x}" y="${y}" width="${w}" height="${h}" fill="${fill}" ${sw}/>`;
  } else if (shape === "lifeline") {
    body = `<rect x="${x}" y="${y}" width="${w}" height="44" fill="${fill}" ${sw}/><line x1="${x + w / 2}" y1="${y + 44}" x2="${x + w / 2}" y2="${y + h}" stroke="${stroke}" stroke-width="1.5" stroke-dasharray="6 5"/>`;
  } else if (radius !== undefined) {
    const solid = SOLID.has(shape);
    const f = solid ? stroke : d.hollow ? "none" : fill;
    if (radius === "50%")
      body = `<ellipse cx="${x + w / 2}" cy="${y + h / 2}" rx="${w / 2}" ry="${h / 2}" fill="${f}" ${sw}/>`;
    else {
      const r = radius === "9999px" ? h / 2 : parseFloat(radius) || 0;
      body = `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${r}" fill="${f}" ${sw}/>`;
    }
  } else {
    const o = OUTLINES[shape];
    if (o) {
      const tr = `transform="translate(${x},${y}) scale(${w / 100},${h / 100})"`;
      body = `<g ${tr}><path d="${o.body}" fill="${fill}" ${sw} vector-effect="non-scaling-stroke"/>${o.extra ? `<path d="${o.extra}" fill="none" ${sw} vector-effect="non-scaling-stroke"/>` : ""}</g>`;
    }
  }
  if (LABELLESS.has(shape)) return body;
  if (shape === "timing")
    return (
      body + timingSvg(n.text ?? "", x, y, w, h, { stroke: color ?? t.fg, fg: t.fg, muted: t.muted, grid: t.card })
    );
  const lines = plainLines(n.text ?? "");
  const style = styleOf(n);
  // A sticky note's text starts at the top, like a plain card's; other shapes centre it.
  if (shape === "sticky" && !style.valign) style.valign = "top";
  const pad = padding("shape");
  const icon = iconSvg(n, color ?? t.fg, d.iconTop ?? 0);
  if (icon.svg)
    return body + icon.svg + textBlock(lines, x, y + icon.height, w, h - icon.height, t, true, false, style, pad);
  // Labels with a place of their own (class compartments, a lifeline's head, an actor's name) don't
  // move with `verticalAlign`.
  const fixed: TextStyle = { ...style, valign: undefined };
  if (shape === "class") {
    // Compartments: name (centred, bold), then members, divided by lines.
    const parts = (n.text ?? "").split(/^[ \t]*-{3,}[ \t]*$/m).map((p) => plainLines(p.trim()));
    let cy = y;
    const out: string[] = [body];
    const line = (LINE * (style.size ?? FONT)) / FONT;
    parts.forEach((p, i) => {
      const ph =
        i === 0
          ? Math.max(34, p.length * line + 12)
          : i === parts.length - 1
            ? y + h - cy
            : Math.max(line + 10, p.length * line + 10);
      if (i > 0) out.push(`<line x1="${x}" y1="${cy}" x2="${x + w}" y2="${cy}" stroke="${stroke}" stroke-width="2"/>`);
      out.push(textBlock(p, x, cy, w, ph, t, i === 0, i === 0, fixed, pad));
      cy += ph;
    });
    return out.join("");
  }
  if (shape === "frame") {
    const label = lines.filter(Boolean).join(" ");
    const tw = Math.min(w * 0.8, label.length * 7.4 + 28);
    return `${body}<path d="M${x},${y} H${x + tw} V${y + 16} L${x + tw - 10},${y + 26} H${x} Z" fill="${t.bg}" stroke="${stroke}" stroke-width="2"/><text x="${x + 8}" y="${y + 18}" font-size="13" font-weight="600" fill="${t.fg}">${esc(label)}</text>`;
  }
  if (shape === "lifeline") return body + textBlock(lines, x, y, w, 44, t, true, false, fixed, pad);
  if (shape === "actor") return body + textBlock(lines, x, y + h * 0.72, w, h * 0.28, t, true, false, fixed, pad);
  // Keep the label inside the narrower part of pointed shapes, and above a speech bubble's tail.
  const inset = d.inset ?? 0;
  return (
    body +
    textBlock(lines, x + w * inset, y, w * (1 - 2 * inset), h * (1 - (d.labelBottom ?? 0)), t, true, false, style, pad)
  );
}

function cardSvg(n: CanvasNode, t: Theme): string {
  const { x, y, width: w, height: h } = n;
  const color = colorOf(n.color);
  const frame = `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="10" fill="${tintOf(n.color, "14") ?? t.bg}" stroke="${color ?? t.card}" stroke-width="2"/>`;
  if (n.type === "file") {
    const name = (n.file ?? "").split("/").pop()!.replace(/\.md$/, "");
    // A PDF card showing another page than the first says which (like render.rs).
    const page =
      typeof n.page === "number" && Number.isInteger(n.page) && n.page >= 1 && /\.pdf$/i.test(n.file ?? "")
        ? `<text x="${x + 10}" y="${y + 62}" font-size="12" fill="${t.muted}">Page ${n.page}</text>`
        : "";
    return (
      frame +
      `<text x="${x + 10}" y="${y + 22}" font-size="13" font-weight="600" fill="${t.fg}">${esc(name)}</text><text x="${x + 10}" y="${y + 42}" font-size="12" fill="${t.muted}">${esc(n.file ?? "")}</text>${page}`
    );
  }
  if (n.type === "link")
    return frame + textBlock([n.url ?? ""], x, y, w, h, { ...t, fg: t.muted }, true, false, {}, padding("card"));
  const text = n.text ?? "";
  const heading = /^#{1,6}\s/.test(text.trim());
  const icon = iconSvg(n, color ?? t.fg);
  return (
    frame +
    icon.svg +
    textBlock(plainLines(text), x, y + icon.height, w, h - icon.height, t, false, heading, styleOf(n), padding("card"))
  );
}

function groupSvg(n: CanvasNode, t: Theme): string {
  const color = colorOf(n.color);
  const stroke = color ?? t.stroke;
  return `<rect x="${n.x}" y="${n.y}" width="${n.width}" height="${n.height}" rx="12" fill="${tintOf(n.color, "14") ?? "none"}" stroke="${stroke}" stroke-width="2" stroke-dasharray="6 4"/>${n.label ? `<text x="${n.x + 4}" y="${n.y - 8}" font-size="14" font-weight="600" fill="${stroke}">${esc(n.label)}</text>` : ""}`;
}

/** Where a connection attaches: a point on a side (lifelines: on their line), and the side's outward direction. */
function anchor(n: CanvasNode, side: Side, offset: number): { x: number; y: number; dx: number; dy: number } {
  const lifeline = n.shape === "lifeline";
  switch (side) {
    case "top":
      return { x: n.x + n.width * offset, y: n.y, dx: 0, dy: -1 };
    case "bottom":
      return { x: n.x + n.width * offset, y: n.y + n.height, dx: 0, dy: 1 };
    case "left":
      return { x: lifeline ? n.x + n.width / 2 : n.x, y: n.y + n.height * offset, dx: -1, dy: 0 };
    default:
      return { x: lifeline ? n.x + n.width / 2 : n.x + n.width, y: n.y + n.height * offset, dx: 1, dy: 0 };
  }
}

function bestSides(a: CanvasNode, b: CanvasNode): [Side, Side] {
  const dx = b.x + b.width / 2 - (a.x + a.width / 2);
  const dy = b.y + b.height / 2 - (a.y + a.height / 2);
  if (Math.abs(dx) > Math.abs(dy)) return dx > 0 ? ["right", "left"] : ["left", "right"];
  return dy > 0 ? ["bottom", "top"] : ["top", "bottom"];
}

function markerDef(end: EndName, color: string, id: string, bg: string): string {
  const shapes: Record<string, string> = {
    arrow: `<path d="M2,3 L18,10 L2,17 Z" fill="${color}"/>`,
    triangle: `<path d="M2,3 L18,10 L2,17 Z" fill="${bg}" stroke="${color}" stroke-width="1.6" stroke-linejoin="round"/>`,
    open: `<path d="M3,3 L18,10 L3,17" fill="none" stroke="${color}" stroke-width="1.8" stroke-linejoin="round"/>`,
    diamond: `<path d="M1,10 L10,4 L19,10 L10,16 Z" fill="${color}"/>`,
    "diamond-open": `<path d="M1,10 L10,4 L19,10 L10,16 Z" fill="${bg}" stroke="${color}" stroke-width="1.6" stroke-linejoin="round"/>`,
    circle: `<circle cx="11" cy="10" r="6" fill="${bg}" stroke="${color}" stroke-width="1.6"/>`,
  };
  const refX = end === "diamond" || end === "diamond-open" ? 19 : end === "circle" ? 17 : 18;
  return `<marker id="${id}" viewBox="0 0 20 20" refX="${refX}" refY="10" markerWidth="16" markerHeight="16" markerUnits="userSpaceOnUse" orient="auto-start-reverse">${shapes[end] ?? ""}</marker>`;
}

function edgeSvg(
  e: CanvasEdge,
  byId: Map<string, CanvasNode>,
  t: Theme,
  markers: Map<string, string>,
  obstacles: CanvasNode[] = [],
): string {
  const a = byId.get(e.fromNode);
  const b = byId.get(e.toNode);
  if (!a || !b) return "";
  const [fs, ts] = bestSides(a, b);
  const p = anchor(a, (e.fromSide as Side) ?? fs, typeof e.fromOffset === "number" ? e.fromOffset : 0.5);
  const q = anchor(b, (e.toSide as Side) ?? ts, typeof e.toOffset === "number" ? e.toOffset : 0.5);
  const d = Math.max(24, Math.hypot(q.x - p.x, q.y - p.y) * 0.3);
  const c1 = { x: p.x + p.dx * d, y: p.y + p.dy * d };
  const c2 = { x: q.x + q.dx * d, y: q.y + q.dy * d };
  const color = colorOf(e.color) ?? t.stroke;
  const width = typeof e.thickness === "number" ? e.thickness : 2;
  const marker = (end: EndName) => {
    if (end === "none") return "";
    const id = `m-${end}-${color.replace(/[^a-z0-9]/gi, "")}`;
    markers.set(id, markerDef(end, color, id, t.bg));
    return `url(#${id})`;
  };
  const toEnd = isEnd(e.toEnd) ? e.toEnd : "arrow";
  const fromEnd = isEnd(e.fromEnd) ? e.fromEnd : "none";
  const ms = marker(fromEnd);
  const me = marker(toEnd);
  const dash = dashArray(e.line as string | undefined, width);
  // Curved (default), straight, or around the other cards.
  let pathD = `M${p.x},${p.y} C${c1.x},${c1.y} ${c2.x},${c2.y} ${q.x},${q.y}`;
  let mid = { x: (p.x + 3 * c1.x + 3 * c2.x + q.x) / 8, y: (p.y + 3 * c1.y + 3 * c2.y + q.y) / 8 };
  if (e.route === "straight") {
    pathD = `M${p.x},${p.y} L${q.x},${q.y}`;
    mid = { x: (p.x + q.x) / 2, y: (p.y + q.y) / 2 };
  } else if (e.route === "orthogonal") {
    const pts = routeAround(p, { x: p.dx, y: p.dy }, q, { x: q.dx, y: q.dy }, obstacles);
    pathD = roundedPath(pts);
    mid = midpoint(pts);
  }
  let out = `<path d="${pathD}" fill="none" stroke="${color}" stroke-width="${width}"${dash ? ` stroke-dasharray="${dash}"` : ""}${ms ? ` marker-start="${ms}"` : ""}${me ? ` marker-end="${me}"` : ""}/>`;
  // A label colour (Mosaic's `labelColor`) tints the label's chip and outlines it.
  const labelRgb = rgbOf(typeof e.labelColor === "string" ? e.labelColor : undefined);
  const chip = (x: number, y: number, w: number, h: number) =>
    `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="4" fill="${t.bg}"/>` +
    (labelRgb
      ? `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="4" fill="${labelRgb}24" stroke="${labelRgb}"/>`
      : "");
  const label = (text: string, x: number, y: number, size: number, fill: string) => {
    const w = text.length * size * 0.56 + 10;
    return `${chip(x - w / 2, y - size * 0.8, w, size * 1.5)}<text x="${x}" y="${y + size * 0.35}" text-anchor="middle" font-size="${size}" fill="${fill}">${esc(text)}</text>`;
  };
  if (e.label) out += label(e.label, mid.x, mid.y, 13, t.fg);
  const near = (pt: typeof p, beside: number) =>
    pt.dx !== 0 ? { x: pt.x + pt.dx * 20, y: pt.y + beside } : { x: pt.x + beside * 1.6, y: pt.y + pt.dy * 20 };
  if (typeof e.fromLabel === "string" && e.fromLabel) {
    const at = near(p, -12);
    out += label(e.fromLabel, at.x, at.y, 12, t.muted);
  }
  if (typeof e.toLabel === "string" && e.toLabel) {
    const at = near(q, 12);
    out += label(e.toLabel, at.x, at.y, 12, t.muted);
  }
  return out;
}

export function canvasToSvg(doc: CanvasDoc, dark = false, highContrast = false): string {
  const t = highContrast ? highContrastTheme(dark) : dark ? DARK : LIGHT;
  const nodes = doc.nodes;
  if (!nodes.length) {
    return `<svg xmlns="http://www.w3.org/2000/svg" width="200" height="60" viewBox="0 0 200 60"><rect width="200" height="60" fill="${t.bg}"/><text x="100" y="35" text-anchor="middle" font-size="13" fill="${t.muted}" font-family="-apple-system, system-ui, sans-serif">Empty diagram</text></svg>`;
  }
  const minX = Math.min(...nodes.map((n) => n.x)) - PAD;
  const minY = Math.min(...nodes.map((n) => n.y)) - PAD;
  const maxX = Math.max(...nodes.map((n) => n.x + n.width)) + PAD;
  const maxY = Math.max(...nodes.map((n) => n.y + n.height)) + PAD;
  const w = maxX - minX;
  const h = maxY - minY;
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const behind = (n: CanvasNode) => n.type === "group" || n.shape === "frame";
  const markers = new Map<string, string>();
  const parts = [
    ...nodes.filter(behind).map((n) => (n.type === "group" ? groupSvg(n, t) : shapeSvg(n, "frame", t))),
    ...doc.edges.map((e) =>
      edgeSvg(
        e,
        byId,
        t,
        markers,
        nodes.filter((n) => !behind(n)),
      ),
    ),
    ...nodes
      .filter((n) => !behind(n))
      .map((n) => (n.type === "text" && isShape(n.shape) ? shapeSvg(n, n.shape, t) : cardSvg(n, t))),
  ];
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="${minX} ${minY} ${w} ${h}" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif">`,
    `<defs>${[...markers.values()].join("")}</defs>`,
    `<rect x="${minX}" y="${minY}" width="${w}" height="${h}" fill="${t.bg}"/>`,
    ...parts,
    "</svg>",
  ].join("");
}
