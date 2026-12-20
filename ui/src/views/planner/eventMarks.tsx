import { CloudOff } from "lucide-react";
import { createContext } from "react";
import type { EventOccurrence } from "../../ipc/types";
import { t } from "../../i18n";

/** What the grid marks on a synced event, from what calendar sync knows of it. */
export interface EventMark {
  /** The calendar service can't take the change made in Mosaic, so none of it was sent: why. */
  unsent: string | null;
  /** Read-only in Mosaic: `all` for every change, `series` for the times of a series only (its
   *  occurrences still move). `null`: free. */
  fixed: "all" | "series" | null;
}

/** Whether the planner would refuse to move or resize this occurrence: the grid offers no handle. */
export function timesFixed(mark: EventMark | null, event: EventOccurrence): boolean {
  return mark?.fixed === "all" || (mark?.fixed === "series" && !event.recurring);
}

/** The marks of the events in view, by series id; none outside the calendar view. */
export const EventMarks = createContext<(seriesId: string) => EventMark | null>(() => null);

/** An item's spoken name with what its mark says. */
export function markedLabel(label: string, mark: EventMark | null): string {
  return mark?.unsent ? t("{label}. Not sent: the calendar service can't take this change", { label }) : label;
}

/** A small mark on an event whose change the calendar service can't take. */
export function UnsentMark({ mark }: { mark: EventMark | null }) {
  if (!mark?.unsent) return null;
  return <CloudOff className="planner-unsent-mark" size={10} strokeWidth={2.5} aria-hidden="true" />;
}
