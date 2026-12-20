// The spell checker's language (Settings › Editor & files › Language). The main window hands the
// choice to the host (src-tauri/src/spellcheck.rs), whose spell checker serves every window of the
// app, quick capture included.

import { create } from "zustand";
import { api } from "./ipc/api";
import type { SpellcheckLanguage } from "./ipc/bindings";
import { errorMessage } from "./ipc/types";
import { useSettings } from "./state/settings";
import { t } from "./i18n";

interface SpellcheckLanguages {
  /** What the Mac's spell checker offers, preferred first; null until it has answered. */
  languages: string[] | null;
  /** Why the chosen language isn't in use: the Mac no longer offers it, or the spell checker refused it. */
  notice: string | null;
}

export const useSpellcheckLanguages = create<SpellcheckLanguages>(() => ({ languages: null, notice: null }));

/** "fr_CH" → "French (Switzerland)" in the interface language; the identifier itself if Intl can't name it. */
export function spellcheckLanguageName(code: string, locale?: string): string {
  try {
    const names = new Intl.DisplayNames(locale ?? navigator.language, {
      type: "language",
      languageDisplay: "standard",
    });
    return names.of(code.replace(/_/g, "-")) ?? code;
  } catch {
    return code;
  }
}

interface Host {
  list(): Promise<string[]>;
  apply(choice: SpellcheckLanguage): Promise<unknown>;
}

const DEFAULT_HOST: Host = { list: () => api.spellcheckLanguages(), apply: (c) => api.setSpellcheckLanguage(c) };

/** Applies the stored language now and whenever it changes. A language the Mac no longer offers, or one
 *  the spell checker refuses, falls back to Automatic with a notice that Settings shows. */
export function startSpellcheckLanguage(host: Host = DEFAULT_HOST): () => void {
  let stopped = false;
  let listed = false;
  /** The choice the host has now ("" = Automatic); undefined until the first one is sent. */
  let sent: string | undefined;
  const fallBack = (notice: string) => {
    useSpellcheckLanguages.setState({ notice });
    useSettings.getState().set("spellcheckLanguage", "");
  };
  const sync = () => {
    const { languages } = useSpellcheckLanguages.getState();
    if (stopped || languages === null) return;
    const code = useSettings.getState().spellcheckLanguage;
    if (code === sent) return;
    if (code && listed && !languages.includes(code)) {
      fallBack(
        t(
          "This Mac's spell checker no longer offers {spellcheckLanguageName}, so spelling is checked in the language it detects.",
          { spellcheckLanguageName: spellcheckLanguageName(code) },
        ),
      );
      return;
    }
    sent = code;
    host.apply(code ? { kind: "language", code } : { kind: "automatic" }).catch((e: unknown) => {
      // The host is back on Automatic whatever it was asked for.
      sent = "";
      if (!stopped && code) fallBack(errorMessage(e));
    });
  };
  host.list().then(
    (languages) => {
      listed = true;
      useSpellcheckLanguages.setState({ languages });
      sync();
    },
    (e: unknown) => {
      useSpellcheckLanguages.setState({ languages: [], notice: errorMessage(e) });
      sync();
    },
  );
  const off = useSettings.subscribe(sync);
  return () => {
    stopped = true;
    off();
  };
}
