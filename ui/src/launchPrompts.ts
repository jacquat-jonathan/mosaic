import { inTauri } from "./ipc/api";

/**
 * Whether dialogs that open by themselves at launch (the update prompt, the feature tour) may open.
 * Always in the app. In the browser mock they stay closed under automation, so they don't cover the UI
 * that end-to-end tests drive, unless a test opts in with `localStorage["mosaic:launch-prompts"] = "on"`.
 */
export function launchPromptsAllowed(): boolean {
  if (inTauri) return true;
  try {
    if (localStorage.getItem("mosaic:launch-prompts") === "on") return true;
  } catch {
    /* Storage unavailable. */
  }
  return !(typeof navigator !== "undefined" && navigator.webdriver);
}
