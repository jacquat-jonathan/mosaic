import type { Notification } from "./registry";
import { tn } from "../i18n";

/** Kinds worth a macOS notification, and whether one is shown while Mosaic is in front. */
const NATIVE: Record<string, { whileFocused: boolean; freshOnly: boolean }> = {
  "workflow-finished": { whileFocused: false, freshOnly: true },
  "workflow-failed": { whileFocused: false, freshOnly: true },
  "review-needed": { whileFocused: false, freshOnly: true },
  "task-due-soon": { whileFocused: false, freshOnly: false },
  // A reminder is only useful before the event, wherever the person is looking.
  "starting-soon": { whileFocused: true, freshOnly: false },
  // The person asked to be reminded: always shown, and an overdue one once Mosaic opens again.
  reminder: { whileFocused: true, freshOnly: false },
};
/** Runs and reviews older than this when first seen happened while Mosaic was closed: no banner. */
export const FRESH_MS = 15 * 60_000;
/** More new items than this at once become one summary instead of a burst of banners. */
export const MAX_BANNERS = 3;

export interface Banner {
  title: string;
  body?: string;
}

/**
 * Picks what to show natively from newly derived notifications. Every candidate is marked handled
 * (returned in `handled`) whether or not it is shown, so nothing is announced twice.
 */
export function pickBanners(
  all: Notification[],
  handled: ReadonlySet<string>,
  seen: ReadonlySet<string>,
  { now, focused }: { now: number; focused: boolean },
): { banners: Banner[]; handled: string[] } {
  const fresh = all.filter((n) => NATIVE[n.kind] && !handled.has(n.id) && !seen.has(n.id));
  const show = fresh.filter((n) => {
    const rule = NATIVE[n.kind];
    if (focused && !rule.whileFocused) return false;
    return !rule.freshOnly || now - n.at <= FRESH_MS;
  });
  const banners: Banner[] =
    show.length > MAX_BANNERS
      ? [
          {
            title: tn(show.length, "{count} new notifications in Mosaic", "{count} new notifications in Mosaic"),
            body: show
              .map((n) => n.title)
              .slice(0, 3)
              .join(" · "),
          },
        ]
      : show.map((n) => ({ title: n.title, body: n.detail }));
  return { banners, handled: fresh.map((n) => n.id) };
}
