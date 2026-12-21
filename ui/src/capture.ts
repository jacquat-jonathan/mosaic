// Quick capture (src-tauri/src/capture.rs opens its window): a thought goes to the end of today's daily
// note or of the inbox note, or becomes a new task on the Board.

import { ensureDailyNote } from "./daily";
import { api } from "./ipc/api";
import { type MessageKey, msg, t } from "./i18n";

export type CaptureTarget = "daily" | "inbox" | "task";

export const CAPTURE_TARGETS: readonly { value: CaptureTarget; label: MessageKey }[] = [
  { value: "daily", label: msg("Daily note") },
  { value: "inbox", label: msg("Inbox") },
  { value: "task", label: msg("Board task") },
];

/** The inbox note, at the top of the vault. */
export const INBOX_PATH = "Inbox.md";

const TARGET_KEY = "mosaic.capture.target";

/** The target used last (its own key: the capture window never writes the main window's preferences). */
export function lastTarget(): CaptureTarget {
  try {
    const saved = localStorage.getItem(TARGET_KEY);
    if (CAPTURE_TARGETS.some((t) => t.value === saved)) return saved as CaptureTarget;
  } catch {
    // Storage unavailable: the default will do.
  }
  return "daily";
}

export function rememberTarget(target: CaptureTarget) {
  try {
    localStorage.setItem(TARGET_KEY, target);
  } catch {
    // Not remembered, that's all.
  }
}

const hhmm = (d: Date) => `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;

/** A list item for a note: "- text", further lines indented under it, with the time first if given. */
export function captureItem(text: string, time?: Date): string {
  const [first, ...rest] = text.trim().split(/\r?\n/);
  const head = `- ${time ? `${hhmm(time)} ` : ""}${first}`;
  return `${[head, ...rest.map((line) => (line.trim() ? `  ${line}` : ""))].join("\n")}\n`;
}

/** A Board task from the text: the first line is its title, the rest its description. */
export function taskOf(text: string): { title: string; description: string } {
  const [first, ...rest] = text.trim().split(/\r?\n/);
  return { title: first.trim(), description: rest.join("\n").trim() };
}

/**
 * Saves `text` to `target`; returns what to tell the user. Throws (with a message to show) when it
 * can't: no vault open, or daily notes turned off.
 */
export async function capture(
  target: CaptureTarget,
  text: string,
  now = new Date(),
  warn: (message: string) => void = () => {},
): Promise<string> {
  if (!text.trim()) throw new Error(t("Type something to capture."));
  if (!(await api.currentVault())) throw new Error(t("Open a vault in Mosaic first."));
  if (target === "task") {
    const task = await api.createPlannerTask({ ...taskOf(text), status: "new" });
    return t("Added “{title}” to the Board.", { title: task.title });
  }
  if (target === "inbox") {
    await api.append(INBOX_PATH, captureItem(text));
    return t("Added to {path}.", { path: INBOX_PATH });
  }
  const prefs = await api.vaultPreferences();
  if (!prefs.daily_notes_enabled) throw new Error(t("Daily notes are turned off in Settings."));
  const entries = await api.list("", true);
  const path = await ensureDailyNote(now, { prefs, entries, warn });
  await api.append(path, captureItem(text, now));
  return t("Added to {path}.", { path });
}
