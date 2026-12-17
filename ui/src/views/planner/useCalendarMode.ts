import { useState } from "react";
import { parseCalendarMode, type CalendarMode } from "./calendarModel";

/** Shared by every calendar, in every vault. */
const MODE_KEY = "mosaic:planner-calendar-mode";
function storedMode(): CalendarMode {
  try {
    return parseCalendarMode(localStorage.getItem(MODE_KEY));
  } catch {
    return "week";
  }
}

/**
 * The calendar's view: `initialMode` when given, otherwise the one stored last, read once on mount.
 * The setter shows the view and stores it for next time.
 */
export function useCalendarMode(initialMode?: CalendarMode) {
  const [mode, setModeState] = useState<CalendarMode>(initialMode ?? storedMode);
  const storeMode = (next: CalendarMode) => {
    setModeState(next);
    try {
      localStorage.setItem(MODE_KEY, next);
    } catch {
      /* convenience only */
    }
  };
  return [mode, storeMode] as const;
}
