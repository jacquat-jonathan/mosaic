/** App-owned palettes, with paired schemes so System mode can follow macOS. */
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
    name: "Classic",
    description: "Clean neutrals and blue",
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
    name: "Paper",
    description: "Warm ivory and ochre",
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
    name: "Forest",
    description: "Soft sage and evergreen",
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
    name: "Ocean",
    description: "Cool mist and deep teal",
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
    name: "Dusk",
    description: "Pale lavender and plum",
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
    name: "Sepia",
    description: "Aged paper and espresso",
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
    name: "Rosé",
    description: "Blush pink and raspberry",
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
    name: "Glacier",
    description: "Frosted blue and ice grey",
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
    name: "Midnight",
    description: "Indigo, with true black in dark mode",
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
    name: "Sunset",
    description: "Peach glow and coral",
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
    name: "Mint",
    description: "Fresh mint and jade",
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
    name: "Sand",
    description: "Desert sand and terracotta",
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
    name: "Slate",
    description: "Cool graphite and cyan",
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
    name: "Ember",
    description: "Charcoal and glowing orange",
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
    name: "Meadow",
    description: "Spring green and olive",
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
    name: "Aurora",
    description: "Northern teal and violet",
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
    name: "Mono",
    description: "Pure greys, no tint",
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
    name: "High contrast",
    description: "Black and white, strong outlines",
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

export type ColorTheme = (typeof COLOR_THEMES)[number]["id"];
export type Accent = "theme" | "blue" | "green" | "violet" | "amber";
export const ACCENT_COLORS = {
  light: { blue: "#2563eb", green: "#15803d", violet: "#7c3aed", amber: "#b45309" },
  dark: { blue: "#8eb3ff", green: "#7fcea4", violet: "#c4acff", amber: "#f5bf72" },
} as const;

export const isColorTheme = (value: unknown): value is ColorTheme => COLOR_THEMES.some((theme) => theme.id === value);

/** The accent a palette shows for an Accent preference in one scheme. */
export function accentFor(palette: PaletteDefinition, dark: boolean, accent: Accent): string {
  const mode = dark ? "dark" : "light";
  if (accent === "theme") return palette[mode].accent;
  return (palette.accents ?? ACCENT_COLORS)[mode][accent];
}

/** Every CSS variable (without `--`) a palette sets on the root, in one scheme. */
export function paletteVariables(name: ColorTheme, dark: boolean, accent: Accent): Record<string, string> {
  const palette: PaletteDefinition = COLOR_THEMES.find((theme) => theme.id === name) ?? COLOR_THEMES[0];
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

export function applyColorTheme(root: HTMLElement, name: ColorTheme, dark: boolean, accent: Accent) {
  root.dataset.colorTheme = isColorTheme(name) ? name : COLOR_THEMES[0].id;
  for (const [key, value] of Object.entries(paletteVariables(name, dark, accent)))
    root.style.setProperty(`--${key}`, value);
}
