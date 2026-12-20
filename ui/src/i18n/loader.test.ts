// @vitest-environment jsdom
import { afterEach, expect, test, vi } from "vitest";
import { activeLanguage, install, t } from "./index";
import { LOADERS, loadLanguage } from "./loader";

afterEach(() => {
  install({ language: "en" });
  vi.restoreAllMocks();
});

test("English loads nothing and never calls import()", async () => {
  const pseudo = vi.fn();
  expect(await loadLanguage("en", { pseudo })).toEqual({ language: "en", failed: null });
  expect(await loadLanguage("system", { pseudo })).toEqual({ language: "en", failed: null });
  expect(pseudo).not.toHaveBeenCalled();
  expect(document.documentElement.lang).toBe("en");
});

test("the pseudo-locale loads through the lazy loader and marks <html lang>", async () => {
  expect(await loadLanguage("pseudo", LOADERS)).toEqual({ language: "pseudo", failed: null });
  expect(activeLanguage()).toBe("pseudo");
  expect(t("Close tab")).toMatch(/^⟦/);
  expect(document.documentElement.lang).toBe("en-XA");
});

test("a language that fails to load leaves the window in English and says which one failed", async () => {
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  install({ language: "pseudo", translate: () => "x" });
  const failing = () => Promise.reject(new Error("chunk missing"));
  expect(await loadLanguage("pseudo", { pseudo: failing })).toEqual({ language: "en", failed: "pseudo" });
  expect(error).toHaveBeenCalledOnce();
  expect(activeLanguage()).toBe("en");
  expect(t("Close tab")).toBe("Close tab");
  expect(document.documentElement.lang).toBe("en");
  expect(await loadLanguage("pseudo", {})).toEqual({ language: "en", failed: "pseudo" });
});
