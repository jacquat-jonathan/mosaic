// The interface languages Mosaic offers, and which one a window uses.

/**
 * Off: no "System" choice, English is the default, and a stored "system" reads as English. On: "System"
 * appears, becomes the default for people who never chose, and follows `navigator.languages` with an
 * English fallback. Languages ship as opt-in previews until a native speaker has reviewed them.
 */
export const SYSTEM_LANGUAGE_ENABLED = false;

/** Every value the setting can hold. `pseudo` (accented, bracketed English) exists in development only. */
export type InterfaceLanguage = "system" | "en" | "fr" | "de" | "it" | "pseudo";
/** A language a window can show: a choice with "System" resolved. */
export type ShownLanguage = Exclude<InterfaceLanguage, "system">;

/** The languages this build has text for, in Settings order, each named in its own language. */
export const LANGUAGES: readonly { id: ShownLanguage; name: string }[] = [
  { id: "en", name: "English" },
  { id: "de", name: "Deutsch (Vorschau)" },
  { id: "fr", name: "Français (aperçu)" },
  { id: "it", name: "Italiano (anteprima)" },
  ...(import.meta.env.DEV ? [{ id: "pseudo" as const, name: "Pseudo (development)" }] : []),
];

export const DEFAULT_LANGUAGE: InterfaceLanguage = SYSTEM_LANGUAGE_ENABLED ? "system" : "en";

/** Whether a stored value is a choice this build offers. */
export function isInterfaceLanguage(value: unknown): value is InterfaceLanguage {
  return (SYSTEM_LANGUAGE_ENABLED && value === "system") || LANGUAGES.some((l) => l.id === value);
}

/** The language a choice shows: "System" picks the first offered language of `preferred`, else English. */
export function resolveLanguage(
  choice: InterfaceLanguage,
  preferred: readonly string[] = typeof navigator === "undefined" ? [] : navigator.languages,
): ShownLanguage {
  if (choice !== "system") return LANGUAGES.some((l) => l.id === choice) ? choice : "en";
  if (!SYSTEM_LANGUAGE_ENABLED) return "en";
  for (const tag of preferred) {
    const base = tag.toLowerCase().split("-")[0];
    const found = LANGUAGES.find((l) => l.id === base);
    if (found) return found.id;
  }
  return "en";
}

/**
 * The locale for numbers and dates in a language: undefined for English (every call keeps the
 * arguments it had before languages existed, so English output is unchanged on any Mac), `en-US` for
 * the pseudo-locale, else the language with the Mac's region (`fr-CH`, `de-AT`).
 */
export function formattingLocale(
  language: ShownLanguage,
  system = typeof navigator === "undefined" ? "" : navigator.language,
): string | undefined {
  if (language === "en") return undefined;
  if (language === "pseudo") return "en-US";
  const region = /^[a-z]{2,3}-([A-Z]{2}|\d{3})\b/i.exec(system)?.[1];
  return region ? `${language}-${region.toUpperCase()}` : language;
}
