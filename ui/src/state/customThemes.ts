// Creating, editing and removing the user's own palettes. They are stored with the other app
// preferences (`customThemes`), never in the vault.

import {
  CUSTOM_THEME_NAME_MAX,
  type CustomTheme,
  type CustomThemeId,
  findPalette,
  MAX_CUSTOM_THEMES,
  newCustomThemeId,
  paletteName,
  type ThemeColors,
} from "../colorThemes";
import { DEFAULT_PREFS, useSettings } from "./settings";
import { t } from "../i18n";

const copyColors = (colors: ThemeColors): ThemeColors => ({ ...colors });

/** A name not yet used by another custom theme: "Ocean copy", "Ocean copy 2"… */
export function uniqueThemeName(base: string, themes: readonly CustomTheme[]): string {
  const trimmed = base.trim().slice(0, CUSTOM_THEME_NAME_MAX - 3) || t("My theme");
  const taken = new Set(themes.map((theme) => theme.name.toLowerCase()));
  if (!taken.has(trimmed.toLowerCase())) return trimmed;
  for (let n = 2; ; n++) {
    const candidate = `${trimmed} ${n}`;
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
}

export const canAddCustomTheme = () => useSettings.getState().customThemes.length < MAX_CUSTOM_THEMES;

/** Saves a new custom theme, selects it, and returns it; null once the limit is reached. */
export function addCustomTheme(theme: Omit<CustomTheme, "id">): CustomTheme | null {
  const { customThemes, set } = useSettings.getState();
  if (customThemes.length >= MAX_CUSTOM_THEMES) return null;
  const created: CustomTheme = {
    id: newCustomThemeId(),
    name: uniqueThemeName(theme.name, customThemes),
    light: copyColors(theme.light),
    dark: copyColors(theme.dark),
  };
  set("customThemes", [...customThemes, created]);
  set("colorTheme", created.id);
  return created;
}

/** Starts a custom theme from any palette (a preset or another custom theme). */
export function duplicateTheme(sourceId: string, name?: string): CustomTheme | null {
  const { customThemes } = useSettings.getState();
  const source = findPalette(sourceId, customThemes);
  return addCustomTheme({
    name: name ?? t("{name} copy", { name: paletteName(source) }),
    light: source.light,
    dark: source.dark,
  });
}

export function updateCustomTheme(id: CustomThemeId, patch: Partial<Omit<CustomTheme, "id">>) {
  const { customThemes, set } = useSettings.getState();
  set(
    "customThemes",
    customThemes.map((theme) =>
      theme.id === id
        ? {
            ...theme,
            ...patch,
            name: patch.name === undefined ? theme.name : patch.name.slice(0, CUSTOM_THEME_NAME_MAX),
          }
        : theme,
    ),
  );
}

export function setCustomThemeColor(id: CustomThemeId, mode: "light" | "dark", key: keyof ThemeColors, value: string) {
  const theme = useSettings.getState().customThemes.find((item) => item.id === id);
  if (!theme) return;
  updateCustomTheme(id, { [mode]: { ...theme[mode], [key]: value } });
}

/** Removes a custom theme; if it was in use, the default palette takes over. */
export function deleteCustomTheme(id: CustomThemeId) {
  const { customThemes, colorTheme, set } = useSettings.getState();
  if (colorTheme === id) set("colorTheme", DEFAULT_PREFS.colorTheme);
  set(
    "customThemes",
    customThemes.filter((theme) => theme.id !== id),
  );
}
