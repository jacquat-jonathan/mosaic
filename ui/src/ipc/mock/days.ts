// Daily notes: the day a note stands for, and the note of a day.

import { dailyDate } from "../../daily";
import { M } from "./state";
import { files, err } from "./files";

export const mockDay = (d: Date) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

/** Like `VaultPreferences::daily_date`: the day a note's file name stands for, if any. */
function dailyOf(p: string) {
  const format = M.vaultPreferences.get(M.mockRoot)?.daily_format;
  return dailyDate(p, typeof format === "string" ? format : undefined);
}

/** The day's daily note, like core: the one in the daily folder, else the shortest path. */
export function mockDailyNote(day: string): string | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || mockDay(new Date(`${day}T12:00`)) !== day)
    throw err("invalid", `${day} isn't a date like 2026-10-04`);
  const folder = String(M.vaultPreferences.get(M.mockRoot)?.daily_folder ?? "Daily").replace(/^\/+|\/+$/g, "");
  const rank = (p: string) => (p.slice(0, Math.max(p.lastIndexOf("/"), 0)) === folder ? 0 : 1);
  return (
    [...files.keys()]
      .filter((p) => dailyOf(p) === day)
      .sort((a, b) => rank(a) - rank(b) || a.length - b.length || (a < b ? -1 : a > b ? 1 : 0))[0] ?? null
  );
}
