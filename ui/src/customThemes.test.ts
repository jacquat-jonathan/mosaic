// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from "vitest";
import { contrast, ensureContrast, hexToHsl, hslToHex, normalizeHex } from "./colorMath";
import {
  COLOR_THEMES,
  contrastIssues,
  type CustomTheme,
  deriveCounterpart,
  paletteFromColor,
  paletteVariables,
  parseThemeCode,
  sanitizeCustomThemes,
  themeCode,
} from "./colorThemes";
import {
  addCustomTheme,
  deleteCustomTheme,
  duplicateTheme,
  setCustomThemeColor,
  uniqueThemeName,
} from "./state/customThemes";
import { DEFAULT_PREFS, sanitize, useSettings } from "./state/settings";

const sample: CustomTheme = {
  id: "custom-sample",
  name: "Sample",
  light: COLOR_THEMES[0].light,
  dark: COLOR_THEMES[0].dark,
};

describe("color math", () => {
  it("normalizes hex input and round-trips through HSL", () => {
    expect(normalizeHex("#ABC")).toBe("#aabbcc");
    expect(normalizeHex("12ab9F")).toBe("#12ab9f");
    expect(normalizeHex("blue")).toBeNull();
    for (const hex of ["#000000", "#ffffff", "#2563eb", "#9b521e", "#8cd5a3"])
      expect(hslToHex(hexToHsl(hex))).toBe(hex);
  });

  it("nudges a colour until it reads on every background", () => {
    const fixed = ensureContrast("#bbbbbb", ["#ffffff", "#f6f6f8"], 4.5);
    expect(contrast(fixed, "#ffffff")).toBeGreaterThanOrEqual(4.5);
    expect(contrast(fixed, "#f6f6f8")).toBeGreaterThanOrEqual(4.5);
    const light = ensureContrast("#333344", ["#000000"], 7);
    expect(contrast(light, "#000000")).toBeGreaterThanOrEqual(7);
    expect(ensureContrast("#000000", ["#ffffff"], 4.5)).toBe("#000000");
  });
});

describe("suggested light and dark counterparts", () => {
  for (const palette of COLOR_THEMES)
    for (const target of ["light", "dark"] as const) {
      it(`derives a readable ${target} scheme from ${palette.name}`, () => {
        const source = palette[target === "dark" ? "light" : "dark"];
        const derived = deriveCounterpart(source, target);
        const isDark = (hex: string) => hexToHsl(hex).l < 0.5;
        expect(isDark(derived.bg)).toBe(target === "dark");
        for (const surface of [derived.bg, derived.side]) {
          expect(contrast(derived.text, surface)).toBeGreaterThanOrEqual(7);
          for (const color of [derived.muted, derived.accent])
            expect(contrast(color, surface)).toBeGreaterThanOrEqual(4.5);
        }
        expect(
          contrastIssues({ light: target === "light" ? derived : source, dark: target === "dark" ? derived : source }),
        ).toEqual([]);
      });
    }

  it("keeps the hue of a tinted palette", () => {
    const derived = deriveCounterpart(COLOR_THEMES.find((p) => p.id === "forest")!.light, "dark");
    expect(Math.abs(hexToHsl(derived.accent).h - hexToHsl("#256440").h)).toBeLessThan(6);
  });
});

describe("stored custom themes", () => {
  it("keeps only well-formed, unique custom themes", () => {
    const themes = sanitizeCustomThemes([
      sample,
      { ...sample },
      { ...sample, id: "classic" },
      { ...sample, id: "custom-two", name: "  " },
      { ...sample, id: "custom-two", name: "Duplicate id" },
      { ...sample, id: "custom-three", light: { ...sample.light, bg: "red" } },
      { ...sample, id: "custom-four", name: "Four", extra: true },
      "nope",
    ]);
    expect(themes.map((theme) => theme.id)).toEqual(["custom-sample", "custom-two", "custom-four"]);
    expect(themes[1].name).toBe("My theme");
    expect(themes[2]).not.toHaveProperty("extra");
    expect(sanitizeCustomThemes("nope")).toEqual([]);
  });

  it("accepts a custom theme as the color theme only when it exists", () => {
    expect(sanitize({ customThemes: [sample], colorTheme: "custom-sample" }).colorTheme).toBe("custom-sample");
    expect(sanitize({ colorTheme: "custom-sample" }).colorTheme).toBe("classic");
    expect(sanitize({}).customThemes).toEqual([]);
  });

  it("applies a custom palette's colours", () => {
    const light = { ...sample.light, bg: "#fafaf0" };
    expect(paletteVariables("custom-sample", false, "theme", [{ ...sample, light }]).bg).toBe("#fafaf0");
    expect(paletteVariables("custom-missing", false, "theme", [sample]).bg).toBe(COLOR_THEMES[0].light.bg);
  });
});

describe("custom theme actions", () => {
  beforeEach(() => {
    localStorage.clear();
    useSettings.setState({ ...DEFAULT_PREFS });
  });

  it("duplicates a preset, edits it and deletes it", () => {
    const created = duplicateTheme("ocean");
    expect(created?.name).toBe("Ocean copy");
    expect(useSettings.getState().colorTheme).toBe(created?.id);
    expect(duplicateTheme("ocean")?.name).toBe("Ocean copy 2");
    if (!created) throw new Error("not created");
    setCustomThemeColor(created.id, "dark", "accent", "#ff00aa");
    expect(useSettings.getState().customThemes[0].dark.accent).toBe("#ff00aa");
    useSettings.getState().set("colorTheme", created.id);
    deleteCustomTheme(created.id);
    expect(useSettings.getState().colorTheme).toBe("classic");
    expect(useSettings.getState().customThemes.map((theme) => theme.name)).toEqual(["Ocean copy 2"]);
    expect(JSON.parse(localStorage.getItem("mosaic:settings") ?? "{}").customThemes).toHaveLength(1);
  });

  it("names new themes uniquely and stops at the limit", () => {
    expect(uniqueThemeName("Mine", [{ ...sample, name: "mine" }])).toBe("Mine 2");
    useSettings.setState({
      customThemes: Array.from({ length: 50 }, (_, i) => ({ ...sample, id: `custom-${i}` as const })),
    });
    expect(addCustomTheme({ name: "One more", light: sample.light, dark: sample.dark })).toBeNull();
  });
});

describe("theme builder helpers", () => {
  for (const seed of ["#0f8b8d", "#ffd400", "#ff0000", "#222222", "#ffffff", "#7c3aed"])
    it(`builds a readable palette from ${seed}`, () => {
      const palette = paletteFromColor(seed);
      expect(contrastIssues(palette)).toEqual([]);
      expect(hexToHsl(palette.light.bg).l).toBeGreaterThan(0.9);
      expect(hexToHsl(palette.dark.bg).l).toBeLessThan(0.2);
    });

  it("round-trips theme code and rejects anything else", () => {
    const code = themeCode(sample);
    expect(parseThemeCode(code)).toEqual({ name: "Sample", light: sample.light, dark: sample.dark });
    const shouting = code.replace(sample.light.accent, sample.light.accent.toUpperCase());
    expect(parseThemeCode(shouting)?.light.accent).toBe(sample.light.accent);
    expect(parseThemeCode("{nope")).toBeNull();
    expect(parseThemeCode(JSON.stringify({ name: "x", light: sample.light }))).toBeNull();
    expect(parseThemeCode(JSON.stringify({ light: sample.light, dark: sample.dark }))?.name).toBe("My theme");
  });
});
