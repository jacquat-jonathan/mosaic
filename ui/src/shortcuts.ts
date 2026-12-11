import { useEffect } from "react";
import { useVault } from "./state/vault";
import { modalOpen } from "./state/ui";
import { commands, keysFor, matches } from "./commands";

/**
 * Whether a key event would make WebKit go back (Backspace) or forward (Shift+Backspace) in the
 * window's history: Backspace outside anything that edits text. The app is one page, so that
 * would leave it; handlers that use Backspace there (the canvas deleting a card) still run.
 */
export function navigatesHistory(e: KeyboardEvent): boolean {
  if (e.key !== "Backspace" || e.metaKey || e.ctrlKey || e.altKey) return false;
  const target = e.target instanceof Element ? e.target : null;
  return !target?.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"])');
}

/** App-wide keyboard shortcuts, taken from the command registry. */
export function useShortcuts() {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (navigatesHistory(e)) e.preventDefault();
      if (e.key === "F6") {
        const regions = [...document.querySelectorAll<HTMLElement>("[data-focus-region]")].filter(
          (el) => el.getClientRects().length,
        );
        const at = regions.findIndex((el) => el.contains(document.activeElement));
        if (regions.length) {
          e.preventDefault();
          const next = regions[(at + (e.shiftKey ? -1 : 1) + regions.length) % regions.length];
          (next.querySelector<HTMLElement>('button, input, [tabindex="0"]') ?? next).focus();
        }
        return;
      }
      if (!e.metaKey || !useVault.getState().vault) return;
      // Under a dialog, ⌘W, ⌘O and the rest would act on the window behind it.
      if (modalOpen()) return;
      const cmd = commands().find((c) => {
        const k = keysFor(c);
        // A global shortcut never reaches the window; if one did, the system would run it too.
        return !c.global && k && matches(k, e);
      });
      if (!cmd || !(cmd.when?.() ?? true)) return;
      e.preventDefault();
      cmd.run();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
}
