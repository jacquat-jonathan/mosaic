import { expect, test } from "vitest";
import {
  DEFAULT_LANGUAGE,
  formattingLocale,
  isInterfaceLanguage,
  LANGUAGES,
  resolveLanguage,
  SYSTEM_LANGUAGE_ENABLED,
} from "./languages";
import { sanitize } from "../state/settings";

test("English is the default, German, French and Italian ship as previews; System stays off", () => {
  expect(SYSTEM_LANGUAGE_ENABLED).toBe(false);
  expect(DEFAULT_LANGUAGE).toBe("en");
  // The pseudo-locale is a development build's (tests run as one).
  expect(LANGUAGES.map((l) => l.id)).toEqual(["en", "de", "fr", "it", "pseudo"]);
  expect(LANGUAGES.find((l) => l.id === "de")?.name).toBe("Deutsch (Vorschau)");
  expect(LANGUAGES.find((l) => l.id === "fr")?.name).toBe("Français (aperçu)");
  expect(LANGUAGES.find((l) => l.id === "it")?.name).toBe("Italiano (anteprima)");
  expect(isInterfaceLanguage("en")).toBe(true);
  expect(isInterfaceLanguage("de")).toBe(true);
  expect(isInterfaceLanguage("fr")).toBe(true);
  expect(isInterfaceLanguage("it")).toBe(true);
  expect(isInterfaceLanguage("system")).toBe(false);
  expect(isInterfaceLanguage("es")).toBe(false);
  expect(resolveLanguage("system", ["fr-CH", "en"])).toBe("en");
  expect(resolveLanguage("fr")).toBe("fr");
  expect(resolveLanguage("de")).toBe("de");
  expect(resolveLanguage("it")).toBe("it");
  expect(resolveLanguage("pseudo")).toBe("pseudo");
});

test("a stored choice this build doesn't offer reads as English", () => {
  expect(sanitize({}).interfaceLanguage).toBe("en");
  expect(sanitize({ interfaceLanguage: "system" }).interfaceLanguage).toBe("en");
  expect(sanitize({ interfaceLanguage: "es" }).interfaceLanguage).toBe("en");
  expect(sanitize({ interfaceLanguage: "de" }).interfaceLanguage).toBe("de");
  expect(sanitize({ interfaceLanguage: "it" }).interfaceLanguage).toBe("it");
  expect(sanitize({ interfaceLanguage: 3 }).interfaceLanguage).toBe("en");
  expect(sanitize({ interfaceLanguage: "pseudo" }).interfaceLanguage).toBe("pseudo");
});

test("English keeps each call's own locale; other languages take the Mac's region", () => {
  expect(formattingLocale("en", "it-IT")).toBeUndefined();
  expect(formattingLocale("pseudo", "fr-FR")).toBe("en-US");
  expect(formattingLocale("fr", "de-CH")).toBe("fr-CH");
  expect(formattingLocale("de", "de-at")).toBe("de-AT");
  expect(formattingLocale("it", "it")).toBe("it");
  expect(formattingLocale("fr", "es-419")).toBe("fr-419");
});
