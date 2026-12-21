// Loads a window's language before its first render (`main.tsx`). English loads nothing. A language
// that fails to load leaves the window in English, and says so once it has rendered.

import { install, type Translate } from "./index";
import { formattingLocale, resolveLanguage, type InterfaceLanguage, type ShownLanguage } from "./languages";

/** What a language module provides: its translations, and (pseudo only) a mark for formatted output. */
export interface LanguageModule {
  translate: Translate;
  mark?: (text: string) => string;
}

export type Loaders = Partial<Record<ShownLanguage, () => Promise<LanguageModule>>>;

/** One lazily loaded chunk per language. The pseudo-locale exists in development builds only. */
export const LOADERS: Loaders = {
  de: () => import("./de"),
  fr: () => import("./fr"),
  it: () => import("./it"),
  ...(import.meta.env.DEV ? { pseudo: () => import("./pseudo") } : {}),
};

export type LoadResult = { language: ShownLanguage; failed: null } | { language: "en"; failed: ShownLanguage };

/** Installs `choice`'s language and sets `<html lang>`. Never throws: a failure falls back to English. */
export async function loadLanguage(choice: InterfaceLanguage, loaders: Loaders = LOADERS): Promise<LoadResult> {
  const language = resolveLanguage(choice);
  let result: LoadResult = { language: "en", failed: null };
  const load = language === "en" ? undefined : loaders[language];
  if (language !== "en" && !load) result = { language: "en", failed: language };
  else if (load) {
    try {
      const module = await load();
      install({ language, locale: formattingLocale(language), translate: module.translate, mark: module.mark });
      result = { language, failed: null };
    } catch (error) {
      console.error(`Mosaic couldn't load the interface language “${language}”`, error);
      result = { language: "en", failed: language };
    }
  }
  if (result.language === "en") install({ language: "en" });
  if (typeof document !== "undefined")
    document.documentElement.lang = result.language === "pseudo" ? "en-XA" : result.language;
  return result;
}

/**
 * Loads the stored language, then starts the window with what loaded. The window starts even when
 * loading itself throws (a bad stored value, a broken `document`): in English, as if nothing failed
 * that the person could act on.
 */
export function startInLanguage(load: () => Promise<LoadResult>, start: (result: LoadResult) => void): Promise<void> {
  return load().then(start, (error: unknown) => {
    console.error("Mosaic couldn't set up the interface language; starting in English", error);
    try {
      install({ language: "en" });
    } catch {
      // English is the built-in text: t() shows it whatever install did.
    }
    start({ language: "en", failed: null });
  });
}
