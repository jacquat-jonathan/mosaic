/** Which day a moment falls on, relative to now: today, yesterday, or another date. */
export type DayKind = { kind: "today" | "yesterday" | "date"; date: Date };

/** Sorts a moment into today, yesterday or another day, so callers compare the kind and never a label. */
export function dayKind(ms: number, now = Date.now()): DayKind {
  const day = (t: number) => new Date(t).toDateString();
  const date = new Date(ms);
  if (day(ms) === day(now)) return { kind: "today", date };
  if (day(ms) === day(now - 86_400_000)) return { kind: "yesterday", date };
  return { kind: "date", date };
}

/** "just now", "5 min ago", "3 h ago", "yesterday 14:03", or a date. */
export function ago(ms: number, now = Date.now()): string {
  const s = Math.round((now - ms) / 1000);
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  const d = new Date(ms);
  const time = d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  if (s < 6 * 3600) return `${Math.floor(s / 3600)} h ago`;
  const { kind } = dayKind(ms, now);
  if (kind === "today") return `today ${time}`;
  if (kind === "yesterday") return `yesterday ${time}`;
  return `${d.toLocaleDateString()} ${time}`;
}

/** "Today", "Yesterday" or a short date with the year, followed by the time: "Today, 14:03". */
export function dayAndTime(ms: number, now = Date.now()): string {
  const { kind, date } = dayKind(ms, now);
  const day =
    kind === "today"
      ? "Today"
      : kind === "yesterday"
        ? "Yesterday"
        : date.toLocaleDateString([], { day: "numeric", month: "short", year: "numeric" });
  return `${day}, ${date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`;
}
