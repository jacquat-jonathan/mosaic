import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { mockInvoke } from "./ipc/mock";
import { MOCK_SPELLCHECK_LANGUAGES } from "./ipc/mock/commands/app";
import { useSettings } from "./state/settings";
import { spellcheckLanguageName, startSpellcheckLanguage, useSpellcheckLanguages } from "./spellcheckLanguage";

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
let stop = () => {};

beforeEach(() => {
  useSettings.getState().set("spellcheckLanguage", "");
  useSpellcheckLanguages.setState({ languages: null, notice: null });
});
afterEach(() => stop());

test("identifiers become names in the interface language, or stay as they are", () => {
  expect(spellcheckLanguageName("fr_CH", "en")).toBe("French (Switzerland)");
  expect(spellcheckLanguageName("de", "en")).toBe("German");
  expect(spellcheckLanguageName("pt_BR", "en")).toBe("Portuguese (Brazil)");
  expect(spellcheckLanguageName("de", "fr")).toBe("allemand");
  expect(spellcheckLanguageName("en_GB")).toBe("English (United Kingdom)");
  expect(spellcheckLanguageName("not a language", "en")).toBe("not a language");
});

test("the stored language is sent once the list is in, and again on every change", async () => {
  useSettings.getState().set("spellcheckLanguage", "en_GB");
  const apply = vi.fn().mockResolvedValue(null);
  stop = startSpellcheckLanguage({ list: async () => ["en", "en_GB", "fr"], apply });
  expect(apply).not.toHaveBeenCalled();
  await flush();
  expect(useSpellcheckLanguages.getState().languages).toEqual(["en", "en_GB", "fr"]);
  expect(apply).toHaveBeenCalledWith({ kind: "language", code: "en_GB" });
  useSettings.getState().set("noteSize", 18);
  expect(apply).toHaveBeenCalledTimes(1);
  useSettings.getState().set("spellcheckLanguage", "");
  expect(apply).toHaveBeenLastCalledWith({ kind: "automatic" });
  stop();
  useSettings.getState().set("spellcheckLanguage", "fr");
  expect(apply).toHaveBeenCalledTimes(2);
  useSettings.getState().set("noteSize", 16);
});

test("a language the Mac no longer offers falls back to Automatic with a notice", async () => {
  useSettings.getState().set("spellcheckLanguage", "de_CH");
  const apply = vi.fn().mockResolvedValue(null);
  stop = startSpellcheckLanguage({ list: async () => ["en", "fr"], apply });
  await flush();
  expect(useSettings.getState().spellcheckLanguage).toBe("");
  expect(apply).toHaveBeenCalledExactlyOnceWith({ kind: "automatic" });
  expect(useSpellcheckLanguages.getState().notice).toMatch(
    /no longer offers German \(Switzerland\).*language it detects/,
  );
});

test("a language the spell checker refuses falls back to Automatic with its reason", async () => {
  const apply = vi.fn((choice: { kind: string }) =>
    choice.kind === "language" ? Promise.reject(new Error("Not available")) : Promise.resolve(null),
  );
  stop = startSpellcheckLanguage({ list: async () => ["en", "fr"], apply });
  await flush();
  useSettings.getState().set("spellcheckLanguage", "fr");
  await flush();
  expect(useSettings.getState().spellcheckLanguage).toBe("");
  expect(useSpellcheckLanguages.getState().notice).toBe("Not available");
  // The host is already back on Automatic: nothing more is sent.
  expect(apply).toHaveBeenCalledTimes(2);
});

test("without a list the stored choice is still sent, and the reason is shown", async () => {
  useSettings.getState().set("spellcheckLanguage", "fr");
  const apply = vi.fn().mockResolvedValue(null);
  stop = startSpellcheckLanguage({ list: () => Promise.reject(new Error("No spell checker")), apply });
  await flush();
  expect(useSpellcheckLanguages.getState()).toEqual({ languages: [], notice: "No spell checker" });
  expect(apply).toHaveBeenCalledWith({ kind: "language", code: "fr" });
});

test("the mock offers a fixed list and refuses what isn't on it", async () => {
  const choose = (choice: unknown) => mockInvoke("set_spellcheck_language", { choice });
  expect(await mockInvoke("spellcheck_languages", {})).toEqual(MOCK_SPELLCHECK_LANGUAGES);
  await expect(choose({ kind: "automatic" })).resolves.toBeNull();
  await expect(choose({ kind: "language", code: "fr_CH" })).resolves.toBeNull();
  await expect(choose({ kind: "language", code: "xx" })).rejects.toMatchObject({ code: "invalid" });
});

test("the default host goes through the app's commands", async () => {
  stop = startSpellcheckLanguage();
  await flush();
  expect(useSpellcheckLanguages.getState().languages).toEqual(MOCK_SPELLCHECK_LANGUAGES);
});
