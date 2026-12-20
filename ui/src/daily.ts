// Daily notes: one note per day in a folder (Settings › Editor & files), created from an optional
// template the first time it's opened.

import { t } from "./i18n";
import { date as formatDate } from "./i18n/format";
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
    weekday: formatDate(d, { weekday: "long" }, "en-US"),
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
 * The day (YYYY-MM-DD) a note's path stands for as a daily note, or null: an ISO name always, a
 * name in `format` when it is a real day. Like core's `VaultPreferences::daily_date`.
 */
export function dailyDate(path: string, format = "YYYY-MM-DD"): string | null {
  const stem = /(?:^|\/)([^/]*)\.md$/.exec(path)?.[1] ?? "";
  const iso = /^(\d{4})-(\d{2})-(\d{2})$/.exec(stem);
  const parts =
    iso ??
    (format === "DD-MM-YYYY"
      ? /^(?<d>\d{2})-(?<m>\d{2})-(?<y>\d{4})$/.exec(stem)
      : format === "YYYYMMDD"
        ? /^(?<y>\d{4})(?<m>\d{2})(?<d>\d{2})$/.exec(stem)
        : null);
  if (!parts) return null;
  const [y, m, d] = iso ? [iso[1], iso[2], iso[3]] : [parts.groups?.y, parts.groups?.m, parts.groups?.d];
  const date = new Date(Number(y), Number(m) - 1, Number(d), 12);
  return dayStamp(date) === `${y}-${m}-${d}` ? dayStamp(date) : null;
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
      const found = resolveLink(prefs.daily_template, entries, null);
      template = found ? ((await api.read(found)).content ?? "") : "";
      if (!found)
        warn(
          t("The daily note template “{name}” wasn't found; the note starts empty.", { name: prefs.daily_template }),
        );
    }
    content = fillTemplate(template || "# {{title}}\n\n", d);
  }
  let created = false;
  if (dayStamp(d) === dayStamp()) {
    try {
      created = (await api.carryOver(dayStamp(d), path, content)).created;
    } catch (e) {
      warn(t("Unfinished tasks weren't carried over: {error}", { error: errorMessage(e) }));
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
