/** Small colour helpers for palettes: WCAG contrast, HSL conversion and nudging a colour until it reads. */

export const HEX_COLOR = /^#[0-9a-f]{6}$/;

export const isHexColor = (value: unknown): value is string => typeof value === "string" && HEX_COLOR.test(value);

/** Lower-cases `#abc` / `#AABBCC` into `#aabbcc`; anything else is returned as null. */
export function normalizeHex(value: string): string | null {
  const text = value.trim().toLowerCase();
  const short = /^#?([0-9a-f])([0-9a-f])([0-9a-f])$/.exec(text);
  if (short) return `#${short[1]}${short[1]}${short[2]}${short[2]}${short[3]}${short[3]}`;
  const long = /^#?([0-9a-f]{6})$/.exec(text);
  return long ? `#${long[1]}` : null;
}

function channels(hex: string): [number, number, number] {
  return [1, 3, 5].map((offset) => Number.parseInt(hex.slice(offset, offset + 2), 16) / 255) as [
    number,
    number,
    number,
  ];
}

export function luminance(hex: string): number {
  const [r, g, b] = channels(hex).map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return r * 0.2126 + g * 0.7152 + b * 0.0722;
}

/** WCAG 2 contrast ratio, from 1 to 21. */
export function contrast(a: string, b: string): number {
  const [high, low] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (high + 0.05) / (low + 0.05);
}

export interface Hsl {
  h: number;
  s: number;
  l: number;
}

export function hexToHsl(hex: string): Hsl {
  const [r, g, b] = channels(hex);
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  if (max === min) return { h: 0, s: 0, l };
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  const h = max === r ? (g - b) / d + (g < b ? 6 : 0) : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return { h: h * 60, s, l };
}

export function hslToHex({ h, s, l }: Hsl): string {
  const clamp = (v: number) => Math.min(1, Math.max(0, v));
  const sat = clamp(s);
  const light = clamp(l);
  const k = (n: number) => (n + (((h % 360) + 360) % 360) / 30) % 12;
  const a = sat * Math.min(light, 1 - light);
  const f = (n: number) => light - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
  return `#${[f(0), f(8), f(4)]
    .map((v) =>
      Math.round(clamp(v) * 255)
        .toString(16)
        .padStart(2, "0"),
    )
    .join("")}`;
}

/**
 * Moves `color`'s lightness away from every background until it reaches `ratio` against each,
 * keeping its hue and saturation. Returns the colour unchanged when it already reads.
 */
export function ensureContrast(color: string, backgrounds: string[], ratio: number): string {
  const ok = (candidate: string) => backgrounds.every((bg) => contrast(candidate, bg) >= ratio);
  if (ok(color)) return color;
  const darkBackground = backgrounds.every((bg) => luminance(bg) < 0.18);
  const hsl = hexToHsl(color);
  for (let step = 1; step <= 100; step++) {
    const l = darkBackground ? hsl.l + step / 100 : hsl.l - step / 100;
    const candidate = hslToHex({ ...hsl, l });
    if (ok(candidate)) return candidate;
    if (l <= 0 || l >= 1) break;
  }
  return darkBackground ? "#ffffff" : "#000000";
}
