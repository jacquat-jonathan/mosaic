import { CloudOff } from "lucide-react";
import { createContext } from "react";

/** What the grid marks on a synced event, from what calendar sync knows of it. */
export interface EventMark {
  /** The calendar service can't take the change made in Mosaic, so none of it was sent: why. */
  unsent: string | null;
}

/** The marks of the events in view, by series id; none outside the calendar view. */
export const EventMarks = createContext<(seriesId: string) => EventMark | null>(() => null);

/** An item's spoken name with what its mark says. */
export function markedLabel(label: string, mark: EventMark | null): string {
  return mark?.unsent ? `${label}. Not sent: the calendar service can't take this change` : label;
}

/** A small mark on an event whose change the calendar service can't take. */
export function UnsentMark({ mark }: { mark: EventMark | null }) {
  if (!mark?.unsent) return null;
  return <CloudOff className="planner-unsent-mark" size={10} strokeWidth={2.5} aria-hidden="true" />;
}
