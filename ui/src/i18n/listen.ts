// Every window answers `interface-language-changed` (see apply.ts). `main.tsx` listens from the first
// render and loads this module only when the event comes, or when the language failed to load: none
// of it is needed to start a window.

import { storedInterfaceLanguage } from "../state/settings";
import { useUi } from "../state/ui";
import { leaveWorkspace } from "../state/unsaved";
import { applyLanguageChange } from "./apply";
// From "../i18n", as everywhere else, so the extractor reads these calls.
import { t } from "../i18n";
import { LANGUAGES, type ShownLanguage } from "./languages";

/** Says that a language failed to load and the window shows English instead. */
export function reportLanguageFailure(language: ShownLanguage) {
  const name = LANGUAGES.find((l) => l.id === language)?.name ?? language;
  useUi.getState().showMessage({ text: t("Mosaic couldn't load {name}; showing English.", { name }), tone: "error" });
}

/** Quick capture reloads the next time it is hidden, never while someone types in it. */
function reloadWhenHidden(reload: () => void) {
  if (document.visibilityState === "hidden") return reload();
  const hidden = () => {
    if (document.visibilityState !== "hidden") return;
    document.removeEventListener("visibilitychange", hidden);
    reload();
  };
  document.addEventListener("visibilitychange", hidden);
}

/** One window's answer to the event (`capture`: the quick capture window). */
export function onLanguageChanged(language: string, capture: boolean, reload = () => location.reload()): void {
  if (capture) {
    if (language === storedInterfaceLanguage()) reloadWhenHidden(reload);
    return;
  }
  void applyLanguageChange(language, {
    stored: storedInterfaceLanguage,
    leave: (mayAsk) => leaveWorkspace("language", mayAsk),
    discard: () =>
      useUi.getState().ask({
        title: t("Your changes couldn't be saved"),
        body: t(
          "Mosaic couldn't save what you changed in this window. If you change the language now, those changes will be lost.",
        ),
        confirmLabel: t("Change anyway"),
        danger: true,
        cancelLabel: t("Keep editing"),
        cancelByDefault: true,
      }),
    reload,
    notify: (text) => useUi.getState().showMessage({ text, tone: "info" }),
  });
}
