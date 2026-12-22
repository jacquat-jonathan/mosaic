// Date ranges for the calendar view (views/CalendarView.tsx). Weeks start on Monday.

import { addDays, startOfWeek } from "./planner/calendarModel";

/** The 6 weeks shown for `d`'s month: from the Monday on or before the 1st. */
export function monthGrid(d: Date, sunday = false): { from: Date; to: Date } {
  const from = startOfWeek(new Date(d.getFullYear(), d.getMonth(), 1, 12), sunday);
  return { from, to: addDays(from, 41) };
}

export function weekRange(d: Date, sunday = false): { from: Date; to: Date } {
  const from = startOfWeek(d, sunday);
  return { from, to: addDays(from, 6) };
}
