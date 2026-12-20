// @vitest-environment jsdom
import { afterEach, expect, test, vi } from "vitest";
import { useSettings } from "../state/settings";
import { useUi } from "../state/ui";
import { install } from "./index";
import { onLanguageChanged, reportLanguageFailure } from "./listen";

afterEach(() => {
  useSettings.getState().set("interfaceLanguage", "en");
  install({ language: "en" });
});

test("a window with nothing unsaved reloads into the stored language; a stale event is ignored", async () => {
  const reload = vi.fn();
  useSettings.getState().set("interfaceLanguage", "pseudo");
  onLanguageChanged("en", false, reload);
  onLanguageChanged("pseudo", false, reload);
  await vi.waitFor(() => expect(reload).toHaveBeenCalledOnce());
});

test("quick capture waits until it is hidden", async () => {
  const reload = vi.fn();
  useSettings.getState().set("interfaceLanguage", "pseudo");
  onLanguageChanged("en", true, reload);
  onLanguageChanged("pseudo", true, reload);
  expect(reload).not.toHaveBeenCalled();
  const state = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
  document.dispatchEvent(new Event("visibilitychange"));
  expect(reload).toHaveBeenCalledOnce();
  onLanguageChanged("pseudo", true, reload);
  expect(reload).toHaveBeenCalledTimes(2);
  state.mockRestore();
});

test("a language that failed to load is named in the message", () => {
  reportLanguageFailure("pseudo");
  expect(useUi.getState().message?.text).toBe("Mosaic couldn't load Pseudo (development); showing English.");
});
