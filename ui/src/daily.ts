// Daily notes: one note per day in a folder (Settings › Editor & files), created from an optional
// template the first time it's opened.

import { api } from "./ipc/api";
import { errorMessage, type Entry } from "./ipc/types";
import { resolveLink } from "./links";
import type { VaultPreferences } from "./state/vaultPreferences";

/** Local date as YYYY-MM-DD (the daily note's name). */
export function dayStamp(d = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** Fills {{date}}, {{title}}, {{weekday}} and {{time}} in a template. */
export function fillTemplate(template: string, d = new Date()): string {
  const values: Record<string, string> = {
    date: dayStamp(d),
    title: dayStamp(d),
    weekday: d.toLocaleDateString("en-US", { weekday: "long" }),
    time: `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`,
  };
  return template.replace(/\{\{\s*(date|title|weekday|time)\s*\}\}/g, (_m, k: string) => values[k]);
}

/** The vault path of a day's note. */
export function dailyPath(folder: string, d = new Date(), format = "YYYY-MM-DD"): string {
  const f = folder.replace(/^\/+|\/+$/g, "");
  const iso = dayStamp(d);
  const name =
    format === "DD-MM-YYYY"
      ? iso.split("-").reverse().join("-")
      : format === "YYYYMMDD"
        ? iso.replaceAll("-", "")
        : iso;
  return f ? `${f}/${name}.md` : `${name}.md`;
}

/**
 * Makes sure a day's daily note (default today) exists, creating it from the template if needed, and
 * returns its path. For today, the unfinished tasks of the last daily note move into it first
 * (carry-over, crates/mosaic-core/src/days.rs). `warn` hears about what didn't work but didn't stop it.
 */
export async function ensureDailyNote(
  d: Date,
  {
    prefs,
    entries,
    warn,
  }: {
    prefs: Pick<VaultPreferences, "daily_folder" | "daily_template" | "daily_format">;
    entries: Entry[];
    warn: (message: string) => void;
  },
): Promise<string> {
  const existing = (await api.days(dayStamp(d), dayStamp(d), dayStamp())).days[0]?.note;
  const path = existing ?? dailyPath(prefs.daily_folder, d, prefs.daily_format);
  let content: string | null = null;
  if (!entries.some((e) => e.path === path)) {
    let template = "";
    if (prefs.daily_template) {
      const t = resolveLink(prefs.daily_template, entries, null);
      template = t ? ((await api.read(t)).content ?? "") : "";
      if (!t) warn(`The daily note template “${prefs.daily_template}” wasn't found; the note starts empty.`);
    }
    content = fillTemplate(template || "# {{title}}\n\n", d);
  }
  let created = false;
  if (dayStamp(d) === dayStamp()) {
    try {
      created = (await api.carryOver(dayStamp(d), path, content)).created;
    } catch (e) {
      warn(`Unfinished tasks weren't carried over: ${errorMessage(e)}`);
    }
  }
  if (!created && content !== null) {
    try {
      await api.create(path, content);
    } catch (e) {
      // Created meanwhile (another window or an agent): it's there, which is all that matters.
      if ((e as { code?: string }).code !== "already_exists") throw e;
    }
  }
  return path;
}
