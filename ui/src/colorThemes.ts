/** App-owned palettes, with paired schemes so System mode can follow macOS. */
import { contrast, ensureContrast, hexToHsl, hslToHex, isHexColor } from "./colorMath";
import { msg, t, type MessageKey } from "./i18n";

export interface ThemeColors {
  bg: string;
  side: string;
  text: string;
  muted: string;
  faint: string;
  border: string;
  accent: string;
}

/** Variables every palette sets beyond `ThemeColors`; `extras` may replace the derived defaults. */
export type DerivedColor =
  | "on-accent"
  | "bg-hover"
  | "bg-active"
  | "selection"
  | "danger"
  | "warn-bg"
  | "err-bg"
  | "success"
  | "review"
  | "overlay"
  | "diff-add"
  | "diff-remove"
  | "shadow";
type AccentPreset = Exclude<Accent, "theme">;
export interface PaletteDefinition {
  id: string;
  name: string;
  description: string;
  light: ThemeColors;
  dark: ThemeColors;
  /** Replaces derived colors (status, hover, selection…) for palettes that need stronger values. */
  extras?: { light: Partial<Record<DerivedColor, string>>; dark: Partial<Record<DerivedColor, string>> };
  /** Replaces the accent presets so Blue, Green, Violet and Amber keep this palette's contrast. */
  accents?: { light: Record<AccentPreset, string>; dark: Record<AccentPreset, string> };
}

export const COLOR_THEMES = [
  {
    id: "classic",
    name: msg("Classic"),
    description: msg("Clean neutrals and blue"),
    light: {
      bg: "#ffffff",
      side: "#f6f6f8",
      text: "#1d1f26",
      muted: "#6b7080",
      faint: "#a0a4b0",
      border: "#e4e5ea",
      accent: "#2563eb",
    },
    dark: {
      bg: "#1e1f24",
      side: "#18191d",
      text: "#e4e5ea",
      muted: "#9a9fad",
      faint: "#6b7080",
      border: "#2d2f36",
      accent: "#8eb3ff",
    },
  },
  {
    id: "paper",
    name: msg("Paper"),
    description: msg("Warm ivory and ochre"),
    light: {
      bg: "#fffaf0",
      side: "#f3ebdc",
      text: "#362f27",
      muted: "#75634e",
      faint: "#8a7965",
      border: "#ded2bd",
      accent: "#9b521e",
    },
    dark: {
      bg: "#26221b",
      side: "#1e1b16",
      text: "#ede5d5",
      muted: "#c2b39b",
      faint: "#93846b",
      border: "#443c2e",
      accent: "#edbd83",
    },
  },
  {
    id: "forest",
    name: msg("Forest"),
    description: msg("Soft sage and evergreen"),
    light: {
      bg: "#f5faf5",
      side: "#e8f1e8",
      text: "#203b2a",
      muted: "#526b59",
      faint: "#708274",
      border: "#cddfce",
      accent: "#256440",
    },
    dark: {
      bg: "#18251e",
      side: "#121d17",
      text: "#dfede2",
      muted: "#a2bca9",
      faint: "#718a79",
      border: "#344d3d",
      accent: "#8cd5a3",
    },
  },
  {
    id: "ocean",
    name: msg("Ocean"),
    description: msg("Cool mist and deep teal"),
    light: {
      bg: "#f4f9fc",
      side: "#e6eff6",
      text: "#18394e",
      muted: "#506b7e",
      faint: "#728b9d",
      border: "#ccdce7",
      accent: "#176482",
    },
    dark: {
      bg: "#16232f",
      side: "#101b25",
      text: "#dfeef7",
      muted: "#9cb8cb",
      faint: "#6e8d9f",
      border: "#304a5e",
      accent: "#85cbed",
    },
  },
  {
    id: "dusk",
    name: msg("Dusk"),
    description: msg("Pale lavender and plum"),
    light: {
      bg: "#faf6fc",
      side: "#f0e9f5",
      text: "#3a2d47",
      muted: "#72607f",
      faint: "#8a7898",
      border: "#dfd2e8",
      accent: "#7a4a91",
    },
    dark: {
      bg: "#261f30",
      side: "#1e1826",
      text: "#eee4f6",
      muted: "#c3aecf",
      faint: "#927e9e",
      border: "#493954",
      accent: "#d9b0ed",
    },
  },
  {
    id: "sepia",
    name: msg("Sepia"),
    description: msg("Aged paper and espresso"),
    light: {
      bg: "#f8f1e3",
      side: "#efe4cf",
      text: "#3b2f22",
      muted: "#6e5a44",
      faint: "#8f7a62",
      border: "#ddcdb0",
      accent: "#8a4b17",
    },
    dark: {
      bg: "#221c15",
      side: "#1b1611",
      text: "#eadfcb",
      muted: "#bba78a",
      faint: "#8c7a62",
      border: "#3f3426",
      accent: "#e2b27a",
    },
  },
  {
    id: "rose",
    name: msg("Rosé"),
    description: msg("Blush pink and raspberry"),
    light: {
      bg: "#fff7f8",
      side: "#fbeaee",
      text: "#3d2430",
      muted: "#7a5263",
      faint: "#9a7584",
      border: "#f0d3db",
      accent: "#b0285a",
    },
    dark: {
      bg: "#2a1c22",
      side: "#22161b",
      text: "#f6e4ea",
      muted: "#d4a9b8",
      faint: "#9c7584",
      border: "#4a3039",
      accent: "#f59ab9",
    },
  },
  {
    id: "glacier",
    name: msg("Glacier"),
    description: msg("Frosted blue and ice grey"),
    light: {
      bg: "#f7fafc",
      side: "#eaf0f5",
      text: "#1f2a36",
      muted: "#56657a",
      faint: "#7a889a",
      border: "#d5dfe8",
      accent: "#2f5fa0",
    },
    dark: {
      bg: "#1c222b",
      side: "#161b22",
      text: "#e1e8f0",
      muted: "#a3b1c2",
      faint: "#728096",
      border: "#323c4a",
      accent: "#93c1e8",
    },
  },
  {
    id: "midnight",
    name: msg("Midnight"),
    description: msg("Indigo, with true black in dark mode"),
    light: {
      bg: "#f7f7fb",
      side: "#ececf4",
      text: "#1b1b2b",
      muted: "#59597a",
      faint: "#7b7b98",
      border: "#d9d9e8",
      accent: "#4b3fd1",
    },
    dark: {
      bg: "#000000",
      side: "#0a0a10",
      text: "#e6e6f0",
      muted: "#a2a2bb",
      faint: "#6c6c85",
      border: "#23232f",
      accent: "#a59cff",
    },
  },
  {
    id: "sunset",
    name: msg("Sunset"),
    description: msg("Peach glow and coral"),
    light: {
      bg: "#fff8f2",
      side: "#fdeadb",
      text: "#3c261c",
      muted: "#7c5544",
      faint: "#9b7564",
      border: "#f3d4c0",
      accent: "#b23c1c",
    },
    dark: {
      bg: "#2a1d18",
      side: "#221712",
      text: "#f8e6dc",
      muted: "#d9ae98",
      faint: "#a07b69",
      border: "#4b3329",
      accent: "#ff9e7a",
    },
  },
  {
    id: "mint",
    name: msg("Mint"),
    description: msg("Fresh mint and jade"),
    light: {
      bg: "#f4fbf8",
      side: "#e3f4ec",
      text: "#173a2f",
      muted: "#4b6c61",
      faint: "#6c8c80",
      border: "#c7e6d8",
      accent: "#0d7058",
    },
    dark: {
      bg: "#14241f",
      side: "#0f1d18",
      text: "#daf2e8",
      muted: "#97c2b2",
      faint: "#6a9283",
      border: "#2b4a3f",
      accent: "#6fe0bd",
    },
  },
  {
    id: "sand",
    name: msg("Sand"),
    description: msg("Desert sand and terracotta"),
    light: {
      bg: "#fbf6ee",
      side: "#f2e8d8",
      text: "#3a2d20",
      muted: "#735f48",
      faint: "#937e66",
      border: "#e2d3bc",
      accent: "#a04a2a",
    },
    dark: {
      bg: "#272019",
      side: "#1f1913",
      text: "#f0e4d3",
      muted: "#c8b296",
      faint: "#968167",
      border: "#463a2c",
      accent: "#f0a37f",
    },
  },
  {
    id: "slate",
    name: msg("Slate"),
    description: msg("Cool graphite and cyan"),
    light: {
      bg: "#f8f9fa",
      side: "#eceff2",
      text: "#1e252c",
      muted: "#55606b",
      faint: "#78838e",
      border: "#d7dce1",
      accent: "#0e6e8c",
    },
    dark: {
      bg: "#1b1f24",
      side: "#15181c",
      text: "#e3e7eb",
      muted: "#a2acb6",
      faint: "#6f7a85",
      border: "#2f353c",
      accent: "#6ccfec",
    },
  },
  {
    id: "ember",
    name: msg("Ember"),
    description: msg("Charcoal and glowing orange"),
    light: {
      bg: "#fcfaf8",
      side: "#f3eeea",
      text: "#2a2420",
      muted: "#665a52",
      faint: "#877a71",
      border: "#e3dbd4",
      accent: "#b84a00",
    },
    dark: {
      bg: "#1d1a18",
      side: "#171412",
      text: "#efe7e1",
      muted: "#b8aaa0",
      faint: "#85776d",
      border: "#36302c",
      accent: "#ff9a4d",
    },
  },
  {
    id: "meadow",
    name: msg("Meadow"),
    description: msg("Spring green and olive"),
    light: {
      bg: "#f9fbf2",
      side: "#eef3e0",
      text: "#2b331a",
      muted: "#5d6a45",
      faint: "#7d8964",
      border: "#dbe4c4",
      accent: "#4f6b12",
    },
    dark: {
      bg: "#1e2216",
      side: "#181b11",
      text: "#e8eed6",
      muted: "#b3c08f",
      faint: "#838f66",
      border: "#39402a",
      accent: "#bede6a",
    },
  },
  {
    id: "aurora",
    name: msg("Aurora"),
    description: msg("Northern teal and violet"),
    light: {
      bg: "#f6f8fb",
      side: "#e9eef6",
      text: "#1d2440",
      muted: "#545f80",
      faint: "#7681a0",
      border: "#d4dbea",
      accent: "#6a3fc4",
    },
    dark: {
      bg: "#141a2a",
      side: "#0f1421",
      text: "#e2e8f6",
      muted: "#a2aed0",
      faint: "#6f7a9c",
      border: "#2a3450",
      accent: "#5fe3c9",
    },
  },
  {
    id: "mono",
    name: msg("Mono"),
    description: msg("Pure greys, no tint"),
    light: {
      bg: "#fafafa",
      side: "#efefef",
      text: "#1a1a1a",
      muted: "#5c5c5c",
      faint: "#7e7e7e",
      border: "#dddddd",
      accent: "#333333",
    },
    dark: {
      bg: "#1a1a1a",
      side: "#141414",
      text: "#ececec",
      muted: "#a8a8a8",
      faint: "#767676",
      border: "#333333",
      accent: "#d6d6d6",
    },
  },
  {
    // Body text reaches WCAG AAA (7:1) on every surface; ui/src/colorThemes.test.ts checks each pair.
    id: "high-contrast",
    name: msg("High contrast"),
    description: msg("Black and white, strong outlines"),
    light: {
      bg: "#ffffff",
      side: "#f0f0f0",
      text: "#000000",
      muted: "#3d3d3d",
      faint: "#595959",
      border: "#6b6b6b",
      accent: "#0035a8",
    },
    dark: {
      bg: "#000000",
      side: "#121212",
      text: "#ffffff",
      muted: "#d6d6d6",
      faint: "#a8a8a8",
      border: "#8f8f8f",
      accent: "#9cd0ff",
    },
    extras: {
      light: {
        "on-accent": "#ffffff",
        "bg-hover": "#e3e3e3",
        "bg-active": "#dbe4f7",
        selection: "#c2d2f5",
        danger: "#9c1c14",
        "warn-bg": "#fff1c2",
        "err-bg": "#fde0dd",
        success: "#0a5226",
        review: "#6b4500",
        overlay: "rgba(0, 0, 0, 0.6)",
        "diff-add": "rgba(10, 82, 38, 0.22)",
        "diff-remove": "rgba(156, 28, 20, 0.2)",
        shadow: "0 8px 28px rgba(0, 0, 0, 0.2), 0 0 0 2px #000000",
      },
      dark: {
        "on-accent": "#000000",
        "bg-hover": "#2b2b2b",
        "bg-active": "#1f2a33",
        selection: "#2c3d4d",
        danger: "#ff8a80",
        "warn-bg": "#3a2e00",
        "err-bg": "#4a1410",
        success: "#7ee2a8",
        review: "#ffcf70",
        overlay: "rgba(0, 0, 0, 0.75)",
        "diff-add": "rgba(126, 226, 168, 0.28)",
        "diff-remove": "rgba(255, 138, 128, 0.28)",
        shadow: "0 8px 28px rgba(0, 0, 0, 0.6), 0 0 0 2px #ffffff",
      },
    },
    accents: {
      light: { blue: "#0035a8", green: "#0a5226", violet: "#4c1d95", amber: "#6b4500" },
      dark: { blue: "#9cd0ff", green: "#7ee2a8", violet: "#d4c2ff", amber: "#ffcf70" },
    },
  },
] as const satisfies readonly PaletteDefinition[];

export const HIGH_CONTRAST: ColorTheme = "high-contrast";

export type PresetColorTheme = (typeof COLOR_THEMES)[number]["id"];
/** A palette the user made; its id is stored in settings next to the preset ids. */
export type CustomThemeId = `custom-${string}`;
export type ColorTheme = PresetColorTheme | CustomThemeId;
export const THEME_COLOR_KEYS = ["bg", "side", "text", "muted", "faint", "border", "accent"] as const;
export const MAX_CUSTOM_THEMES = 50;
export const CUSTOM_THEME_NAME_MAX = 60;

export interface CustomTheme {
  id: CustomThemeId;
  name: string;
  light: ThemeColors;
  dark: ThemeColors;
}
export type Accent = "theme" | "blue" | "green" | "violet" | "amber";
export const ACCENT_COLORS = {
  light: { blue: "#2563eb", green: "#15803d", violet: "#7c3aed", amber: "#b45309" },
  dark: { blue: "#8eb3ff", green: "#7fcea4", violet: "#c4acff", amber: "#f5bf72" },
} as const;

export const isPresetColorTheme = (value: unknown): value is PresetColorTheme =>
  COLOR_THEMES.some((theme) => theme.id === value);

/** A preset id, or the id of one of `customs`. */
export const isColorTheme = (value: unknown, customs: readonly CustomTheme[] = []): value is ColorTheme =>
  isPresetColorTheme(value) || customs.some((theme) => theme.id === value);

export const isCustomThemeId = (value: unknown): value is CustomThemeId =>
  typeof value === "string" && /^custom-[a-z0-9-]{1,64}$/.test(value);

const isThemeColors = (value: unknown): value is ThemeColors =>
  !!value &&
  typeof value === "object" &&
  THEME_COLOR_KEYS.every((key) => isHexColor((value as Record<string, unknown>)[key]));

/** Keeps the well-formed custom themes from stored JSON: unique ids, a name, and every colour in both schemes. */
export function sanitizeCustomThemes(raw: unknown): CustomTheme[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const themes: CustomTheme[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const { id, name, light, dark } = item as Record<string, unknown>;
    if (!isCustomThemeId(id) || seen.has(id) || typeof name !== "string") continue;
    if (!isThemeColors(light) || !isThemeColors(dark)) continue;
    seen.add(id);
    const pickColors = (colors: ThemeColors) =>
      Object.fromEntries(THEME_COLOR_KEYS.map((key) => [key, colors[key]])) as unknown as ThemeColors;
    themes.push({
      id,
      // A name cleared while editing must not lose the theme.
      name: name.trim().slice(0, CUSTOM_THEME_NAME_MAX) || t("My theme"),
      light: pickColors(light),
      dark: pickColors(dark),
    });
    if (themes.length === MAX_CUSTOM_THEMES) break;
  }
  return themes;
}

export function newCustomThemeId(): CustomThemeId {
  const random =
    typeof crypto !== "undefined" && "randomUUID" in crypto
      ? crypto.randomUUID()
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  return `custom-${random.toLowerCase()}`;
}

/** A palette's name as the interface shows it: a preset's is translated, a custom theme's is its own. */
export const paletteName = (palette: Pick<PaletteDefinition, "id" | "name">) =>
  isPresetColorTheme(palette.id) ? t(palette.name as MessageKey) : palette.name;
/** A palette's one line as the interface shows it (a custom theme's is already "Custom theme"). */
export const paletteDescription = (palette: Pick<PaletteDefinition, "id" | "description">) =>
  isPresetColorTheme(palette.id) ? t(palette.description as MessageKey) : palette.description;

/** The palette for an id: a preset, one of `customs`, or Classic when neither matches. */
export function findPalette(name: string, customs: readonly CustomTheme[] = []): PaletteDefinition {
  const preset: PaletteDefinition | undefined = COLOR_THEMES.find((theme) => theme.id === name);
  if (preset) return preset;
  const custom = customs.find((theme) => theme.id === name);
  return custom ? { ...custom, description: t("Custom theme") } : COLOR_THEMES[0];
}

/** The lightness each colour takes in the opposite scheme; hue and most of the saturation carry over. */
const COUNTERPART_LIGHTNESS: Record<"light" | "dark", Record<(typeof THEME_COLOR_KEYS)[number], number>> = {
  dark: { bg: 0.12, side: 0.09, border: 0.24, text: 0.91, muted: 0.72, faint: 0.52, accent: 0.74 },
  light: { bg: 0.98, side: 0.94, border: 0.86, text: 0.14, muted: 0.4, faint: 0.56, accent: 0.38 },
};

/**
 * Suggests the other scheme for a set of colours: a light palette gets a matching dark one and the
 * reverse. Text, secondary text and the accent are then nudged until they read on both surfaces.
 */
export function deriveCounterpart(colors: ThemeColors, target: "light" | "dark"): ThemeColors {
  const lightness = COUNTERPART_LIGHTNESS[target];
  const next = {} as ThemeColors;
  for (const key of THEME_COLOR_KEYS) {
    const hsl = hexToHsl(colors[key]);
    const surface = key === "bg" || key === "side" || key === "border";
    const saturation = surface ? hsl.s * (target === "dark" ? 0.45 : 0.6) : hsl.s * (target === "dark" ? 0.85 : 1);
    next[key] = hslToHex({ h: hsl.h, s: saturation, l: lightness[key] });
  }
  const surfaces = [next.bg, next.side];
  next.text = ensureContrast(next.text, surfaces, 7);
  next.muted = ensureContrast(next.muted, surfaces, 4.5);
  next.accent = ensureContrast(next.accent, surfaces, 4.5);
  next.faint = ensureContrast(next.faint, surfaces, 2.5);
  return next;
}

export interface ContrastIssue {
  mode: "light" | "dark";
  color: (typeof THEME_COLOR_KEYS)[number];
  on: "bg" | "side";
  ratio: number;
  minimum: number;
}

/** Text, secondary text and accent pairs that fall below WCAG AA (4.5:1) on the page or sidebar. */
export function contrastIssues(theme: Pick<CustomTheme, "light" | "dark">): ContrastIssue[] {
  const issues: ContrastIssue[] = [];
  for (const mode of ["light", "dark"] as const)
    for (const color of ["text", "muted", "accent"] as const)
      for (const on of ["bg", "side"] as const) {
        const ratio = contrast(theme[mode][color], theme[mode][on]);
        if (ratio < 4.5) issues.push({ mode, color, on, ratio, minimum: 4.5 });
      }
  return issues;
}

/** The accent a palette shows for an Accent preference in one scheme. */
export function accentFor(palette: PaletteDefinition, dark: boolean, accent: Accent): string {
  const mode = dark ? "dark" : "light";
  if (accent === "theme") return palette[mode].accent;
  return (palette.accents ?? ACCENT_COLORS)[mode][accent];
}

/** Every CSS variable (without `--`) a palette sets on the root, in one scheme. */
export function paletteVariables(
  name: ColorTheme,
  dark: boolean,
  accent: Accent,
  customs: readonly CustomTheme[] = [],
): Record<string, string> {
  const palette = findPalette(name, customs);
  const colors = dark ? palette.dark : palette.light;
  const accentColor = accentFor(palette, dark, accent);
  const derived: Record<DerivedColor, string> = {
    "on-accent": dark ? colors.bg : "#ffffff",
    "bg-hover": dark ? "rgba(255, 255, 255, 0.06)" : "rgba(0, 0, 0, 0.05)",
    "bg-active": `color-mix(in srgb, ${accentColor} ${dark ? 20 : 12}%, transparent)`,
    selection: "rgba(64, 120, 242, 0.22)",
    danger: dark ? "#ff6b61" : "#d6453d",
    "warn-bg": dark ? "#3d3420" : "#fff4d6",
    "err-bg": dark ? "#43231f" : "#fde4e2",
    success: dark ? "#8bd5ad" : "#23754e",
    review: dark ? "#edbd70" : "#956114",
    shadow: dark
      ? "0 8px 28px rgba(0, 0, 0, 0.5), 0 0 0 1px rgba(255, 255, 255, 0.08)"
      : "0 8px 28px rgba(0, 0, 0, 0.14), 0 0 0 1px rgba(0, 0, 0, 0.06)",
    overlay: "rgba(0, 0, 0, 0.25)",
    "diff-add": "rgba(76, 201, 140, 0.18)",
    "diff-remove": "rgba(214, 69, 61, 0.16)",
  };
  return {
    bg: colors.bg,
    "bg-side": colors.side,
    fg: colors.text,
    muted: colors.muted,
    faint: colors.faint,
    border: colors.border,
    accent: accentColor,
    ...derived,
    ...palette.extras?.[dark ? "dark" : "light"],
  };
}

export function applyColorTheme(
  root: HTMLElement,
  name: ColorTheme,
  dark: boolean,
  accent: Accent,
  customs: readonly CustomTheme[] = [],
) {
  root.dataset.colorTheme = isColorTheme(name, customs) ? name : COLOR_THEMES[0].id;
  for (const [key, value] of Object.entries(paletteVariables(name, dark, accent, customs)))
    root.style.setProperty(`--${key}`, value);
}

/**
 * Builds a full palette from one colour: the colour becomes the accent (made readable), and its hue
 * tints the surfaces and text. Returns the light scheme and a suggested dark one.
 */
export function paletteFromColor(seed: string): { light: ThemeColors; dark: ThemeColors } {
  const { h, s } = hexToHsl(seed);
  const tint = (saturation: number, l: number) => hslToHex({ h, s: Math.min(s, 1) * saturation, l });
  const light: ThemeColors = {
    bg: tint(0.35, 0.985),
    side: tint(0.35, 0.955),
    text: tint(0.35, 0.14),
    muted: tint(0.2, 0.4),
    faint: tint(0.15, 0.56),
    border: tint(0.3, 0.88),
    accent: seed,
  };
  const surfaces = [light.bg, light.side];
  light.text = ensureContrast(light.text, surfaces, 7);
  light.muted = ensureContrast(light.muted, surfaces, 4.5);
  light.accent = ensureContrast(light.accent, [...surfaces, "#ffffff"], 4.5);
  light.faint = ensureContrast(light.faint, surfaces, 2.5);
  return { light, dark: deriveCounterpart(light, "dark") };
}

const THEME_CODE_VERSION = 1;

/** A shareable text form of a theme: JSON with a version marker, the name and both schemes. */
export function themeCode(theme: Pick<CustomTheme, "name" | "light" | "dark">): string {
  return JSON.stringify(
    { mosaicTheme: THEME_CODE_VERSION, name: theme.name, light: theme.light, dark: theme.dark },
    null,
    2,
  );
}

/** Reads text from `themeCode` (or any object with a name and both schemes); null when it is not one. */
export function parseThemeCode(text: string): Pick<CustomTheme, "name" | "light" | "dark"> | null {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (!raw || typeof raw !== "object") return null;
  const { name, light, dark } = raw as Record<string, unknown>;
  const lower = (colors: unknown) =>
    colors && typeof colors === "object"
      ? Object.fromEntries(
          Object.entries(colors as Record<string, unknown>).map(([key, value]) => [
            key,
            typeof value === "string" ? value.trim().toLowerCase() : value,
          ]),
        )
      : colors;
  const [theme] = sanitizeCustomThemes([
    { id: "custom-import", name: typeof name === "string" ? name : "", light: lower(light), dark: lower(dark) },
  ]);
  return theme ? { name: theme.name, light: theme.light, dark: theme.dark } : null;
}
