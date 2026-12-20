import { describe, expect, it } from "vitest";
import { DEFAULT_PREFS, NOTE_SIZE_MAX, RECENT_COLORS_MAX, rememberColor, sanitize, useSettings } from "./settings";

describe("settings", () => {
  it("falls back to defaults for missing or malformed storage", () => {
    expect(sanitize(null)).toEqual(DEFAULT_PREFS);
    expect(sanitize("nope")).toEqual(DEFAULT_PREFS);
    expect(sanitize({ theme: "purple", spellcheck: "yes", newNoteLocation: 3 })).toEqual(DEFAULT_PREFS);
  });

  it("keeps valid values and clamps the text size", () => {
    const p = sanitize({
      theme: "dark",
      noteSize: 99,
      noteWidth: "wide",
      confirmTrash: false,
      newNoteLocation: "root",
      chatModel: "opus",
    });
    expect(p).toMatchObject({
      theme: "dark",
      noteSize: NOTE_SIZE_MAX,
      noteWidth: "wide",
      confirmTrash: false,
      newNoteLocation: "root",
      chatModel: "opus",
    });
    expect(sanitize({ chatModel: "unknown" }).chatModel).toBe("");
  });

  it("keeps a spell checker language that looks like one, else Automatic", () => {
    expect(DEFAULT_PREFS.spellcheckLanguage).toBe("");
    for (const code of ["en", "en_GB", "de_CH", "pt-BR", "zh_Hans", "haw"])
      expect(sanitize({ spellcheckLanguage: code }).spellcheckLanguage).toBe(code);
    for (const code of [3, null, "e", "english language", "en_GB;x", "x".repeat(40), "fr_<b>"])
      expect(sanitize({ spellcheckLanguage: code }).spellcheckLanguage).toBe("");
  });

  it("keeps the canvas minimap and grid choices, on and off by default", () => {
    expect(DEFAULT_PREFS).toMatchObject({ canvasMinimap: true, canvasSnapToGrid: false });
    expect(sanitize({ canvasMinimap: false, canvasSnapToGrid: true })).toMatchObject({
      canvasMinimap: false,
      canvasSnapToGrid: true,
    });
    expect(sanitize({ canvasMinimap: "no", canvasSnapToGrid: 1 })).toMatchObject({
      canvasMinimap: true,
      canvasSnapToGrid: false,
    });
  });

  it("turns the old on/off readable width into a note width", () => {
    expect(sanitize({ readableWidth: false }).noteWidth).toBe("full");
    expect(sanitize({ readableWidth: true }).noteWidth).toBe("medium");
    expect(sanitize({ noteWidth: "huge" }).noteWidth).toBe("medium");
  });

  it("keeps existing accent overrides and falls back safely for unknown palettes", () => {
    expect(sanitize({ theme: "dark", accent: "green" })).toMatchObject({
      theme: "dark",
      colorTheme: "classic",
      accent: "green",
    });
    expect(sanitize({ colorTheme: "forest", accent: "theme" }).colorTheme).toBe("forest");
    expect(sanitize({ colorTheme: "high-contrast", accent: "amber" })).toMatchObject({
      colorTheme: "high-contrast",
      accent: "amber",
    });
    expect(sanitize({ colorTheme: "High contrast" }).colorTheme).toBe("classic");
    expect(sanitize({ colorTheme: "unknown", accent: "unknown" })).toMatchObject({
      colorTheme: "classic",
      accent: "theme",
    });
  });

  it("keeps recent canvas colours that are colours, newest first and without repeats", () => {
    expect(sanitize({ recentColors: ["#ABC", "4", "red", 7, "#abc", "#12345"] }).recentColors).toEqual(["#abc", "4"]);
    expect(sanitize({ recentColors: "4" }).recentColors).toEqual([]);
    useSettings.getState().set("recentColors", []);
    for (const c of ["1", "2", "3", "4", "5", "6", "#000"]) rememberColor(c);
    rememberColor("3");
    rememberColor("not a colour");
    const recent = useSettings.getState().recentColors;
    expect(recent).toHaveLength(RECENT_COLORS_MAX);
    expect(recent.slice(0, 3)).toEqual(["3", "#000", "6"]);
    useSettings.getState().set("recentColors", []);
  });
});
