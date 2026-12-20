// Applying a new interface language: Settings stores it and asks the host to tell every window
// (`interface-language-changed`, sent by `set_interface_language`). Each window saves what it can,
// exactly as when the app quits, and reloads into the new language. A window that can't save keeps
// what it has and stays as it is; the next launch uses the stored language. Quick capture reloads
// when it is next hidden.
//
// Cross-window delivery can only be checked in the packaged app (the native smoke on macOS); the
// dev server's mock has one window.

// From "../i18n", as everywhere else, so the extractor reads these calls.
import { activeLanguage, msg, t } from "../i18n";
import { resolveLanguage, type InterfaceLanguage } from "./languages";

/** How long a window waits for its saves before it gives up reloading. */
export const FLUSH_TIMEOUT_MS = 5000;

export const RESTART_NOTICE = msg("Restart Mosaic to finish changing the language.");

export interface ApplyDeps {
  /** The stored choice, read from storage now. */
  stored(): InterfaceLanguage;
  /**
   * Saves what can be saved and asks about the rest; true when nothing would be lost. It calls
   * `mayAsk` before any question: false means the change gave up waiting, so it must ask nothing,
   * change nothing (the crash-recovery journal included) and resolve false.
   */
  leave(mayAsk: () => boolean): Promise<boolean>;
  /** Asked when saving failed outright: true to reload anyway, losing what wasn't saved. */
  discard(): Promise<boolean>;
  reload(): void;
  notify(text: string): void;
  timeoutMs?: number;
}

export type Applied = "stale" | "current" | "reloaded" | "kept" | "timeout";

/** One window's answer to `interface-language-changed` carrying `language`. */
export async function applyLanguageChange(language: string, deps: ApplyDeps): Promise<Applied> {
  // An event older than the stored choice (two quick changes) is ignored: the newer one follows.
  if (language !== deps.stored()) return "stale";
  if (resolveLanguage(language as InterfaceLanguage) === activeLanguage()) return "current";
  // Only the saving is timed. Once a question is open the person answers at their own pace; a
  // question that would come after the timeout is never asked.
  let gaveUp = false;
  let asking = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<"timeout">((done) => {
    timer = setTimeout(() => {
      if (asking) return;
      gaveUp = true;
      done("timeout");
    }, deps.timeoutMs ?? FLUSH_TIMEOUT_MS);
  });
  const mayAsk = () => {
    if (gaveUp) return false;
    asking = true;
    clearTimeout(timer);
    return true;
  };
  const outcome = await Promise.race([
    deps.leave(mayAsk).then(
      (saved) => (saved ? "saved" : "kept"),
      () => "failed",
    ),
    timeout,
  ]);
  clearTimeout(timer);
  if (outcome === "saved" || (outcome === "failed" && (await deps.discard()))) {
    deps.reload();
    return "reloaded";
  }
  deps.notify(t(RESTART_NOTICE));
  return outcome === "timeout" ? "timeout" : "kept";
}
