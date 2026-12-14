// Alignment guides while dragging a card: its left / centre / right (and top / middle / bottom) snap
// to the same lines of other cards when they're within a few pixels, and the line is shown.

export interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface Aligned {
  x: number;
  y: number;
  /** Guide lines to draw, in canvas coordinates. */
  guideX?: number;
  guideY?: number;
}

const lines = (start: number, size: number) => [start, start + size / 2, start + size];

/** The closest line within `snap` pixels: how far to move, and where the guide is. */
function nearest(mine: number[], theirs: number[], snap: number): { shift: number; at: number } | null {
  let best: { shift: number; at: number } | null = null;
  for (const a of mine)
    for (const b of theirs) {
      const shift = b - a;
      if (Math.abs(shift) <= snap && (!best || Math.abs(shift) < Math.abs(best.shift))) best = { shift, at: b };
    }
  return best;
}

export function align(moving: Box, others: Box[], snap = 6): Aligned {
  const xs = others.flatMap((o) => lines(o.x, o.width));
  const ys = others.flatMap((o) => lines(o.y, o.height));
  const dx = nearest(lines(moving.x, moving.width), xs, snap);
  const dy = nearest(lines(moving.y, moving.height), ys, snap);
  return { x: moving.x + (dx?.shift ?? 0), y: moving.y + (dy?.shift ?? 0), guideX: dx?.at, guideY: dy?.at };
}

// Align and distribute selected cards (the card menu and the Layout menu).

export type AlignEdge = "left" | "center" | "right" | "top" | "middle" | "bottom";
export type Axis = "horizontal" | "vertical";
export interface IdBox extends Box {
  id: string;
}

/**
 * Where each box goes to line up its `edge` with the others': the left or right edge of the whole
 * selection, or its centre. Only positions change; boxes already in place are left out.
 */
export function alignBoxes(boxes: IdBox[], edge: AlignEdge): Map<string, { x: number; y: number }> {
  const out = new Map<string, { x: number; y: number }>();
  if (boxes.length < 2) return out;
  const left = Math.min(...boxes.map((b) => b.x));
  const right = Math.max(...boxes.map((b) => b.x + b.width));
  const top = Math.min(...boxes.map((b) => b.y));
  const bottom = Math.max(...boxes.map((b) => b.y + b.height));
  for (const b of boxes) {
    let { x, y } = b;
    if (edge === "left") x = left;
    else if (edge === "right") x = right - b.width;
    else if (edge === "center") x = (left + right) / 2 - b.width / 2;
    else if (edge === "top") y = top;
    else if (edge === "bottom") y = bottom - b.height;
    else y = (top + bottom) / 2 - b.height / 2;
    x = Math.round(x);
    y = Math.round(y);
    if (x !== b.x || y !== b.y) out.set(b.id, { x, y });
  }
  return out;
}

/**
 * Equal gaps between the boxes along `axis`: the first and last (by their centres) stay, the ones in
 * between move. Needs three boxes or more.
 */
export function distributeBoxes(boxes: IdBox[], axis: Axis): Map<string, { x: number; y: number }> {
  const out = new Map<string, { x: number; y: number }>();
  if (boxes.length < 3) return out;
  const pos = (b: Box) => (axis === "horizontal" ? b.x : b.y);
  const size = (b: Box) => (axis === "horizontal" ? b.width : b.height);
  const sorted = [...boxes].sort((a, b) => pos(a) + size(a) / 2 - (pos(b) + size(b) / 2) || a.id.localeCompare(b.id));
  const first = sorted[0];
  const last = sorted[sorted.length - 1];
  const span = pos(last) + size(last) - pos(first);
  const gap = (span - sorted.reduce((sum, b) => sum + size(b), 0)) / (sorted.length - 1);
  let at = pos(first) + size(first) + gap;
  for (const b of sorted.slice(1, -1)) {
    const next = Math.round(at);
    if (next !== pos(b)) out.set(b.id, axis === "horizontal" ? { x: next, y: b.y } : { x: b.x, y: next });
    at += size(b) + gap;
  }
  return out;
}

/**
 * Give the boxes the reference box's width and/or height. Only the boxes whose size changes are
 * returned, never the reference itself; an unknown reference changes nothing.
 */
export function matchSize(
  boxes: IdBox[],
  refId: string,
  what: "width" | "height" | "both",
): { id: string; width: number; height: number }[] {
  const ref = boxes.find((b) => b.id === refId);
  if (!ref) return [];
  const out: { id: string; width: number; height: number }[] = [];
  for (const b of boxes) {
    if (b.id === refId) continue;
    const width = what === "height" ? b.width : ref.width;
    const height = what === "width" ? b.height : ref.height;
    if (width !== b.width || height !== b.height) out.push({ id: b.id, width, height });
  }
  return out;
}
