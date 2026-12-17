import type {
  CalendarOverlayOccurrence,
  CalendarWorkSession,
  EventOccurrence,
  PlannerCalendarRange,
  PlannerEvent,
} from "../../ipc/types";
import { fromZoned, fromZonedHour, toZoned, viewerZone } from "./zonedTime";

export type CalendarMode = "month" | "week" | "day";
export type ResizeEdge = "start" | "end";
export function resizeTimedRange(start: string, end: string, minutes: number, edge: ResizeEdge) {
  const startMs = Date.parse(start),
    endMs = Date.parse(end),
    delta = minutes * 60000;
  return {
    start_value: new Date(edge === "start" ? Math.min(endMs - 15 * 60000, startMs + delta) : startMs).toISOString(),
    end_value: new Date(edge === "end" ? Math.max(startMs + 15 * 60000, endMs + delta) : endMs).toISOString(),
  };
}
export const CALENDAR_START_HOUR = 5;
export const CALENDAR_END_HOUR = 23;
export const CALENDAR_MINUTES_PER_STEP = 15;
/** How long a work session scheduled for a task lasts, in hours: its estimate rounded to the
 *  calendar's 15-minute steps, or an hour when it has none. */
export const sessionHours = (estimateMinutes: number | null) =>
  estimateMinutes && estimateMinutes > 0
    ? Math.max(
        CALENDAR_MINUTES_PER_STEP,
        Math.round(estimateMinutes / CALENDAR_MINUTES_PER_STEP) * CALENDAR_MINUTES_PER_STEP,
      ) / 60
    : 1;
export const EXPANDED_CALENDAR_MIN_WIDTH = 840;
export const EVENT_DRAG = "application/x-mosaic-calendar-event";
export const SESSION_DRAG = "application/x-mosaic-work-session";
export const isCompactCalendarWidth = (width: number) => width < EXPANDED_CALENDAR_MIN_WIDTH;
export const visibleCalendarHours = () =>
  Array.from({ length: CALENDAR_END_HOUR - CALENDAR_START_HOUR }, (_, index) => CALENDAR_START_HOUR + index);
export const isoDay = (date: Date) =>
  `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
export const atNoon = (date: Date) => new Date(date.getFullYear(), date.getMonth(), date.getDate(), 12);
export const addDays = (date: Date, days: number) => {
  const next = atNoon(date);
  next.setDate(next.getDate() + days);
  return next;
};
export const startOfWeek = (date: Date, sunday = false) => addDays(date, -((date.getDay() + (sunday ? 0 : 6)) % 7));
/** True on Saturday and Sunday, which Week and Month view leave out. */
export const isWeekend = (date: Date) => date.getDay() === 0 || date.getDay() === 6;
export function visibleDays(anchor: Date, mode: CalendarMode, sunday = false): Date[] {
  if (mode === "day") return [atNoon(anchor)];
  void sunday;
  // The grid shows Monday to Friday: on a weekend, Week view shows the coming week.
  const weekAnchor = isWeekend(anchor) ? addDays(anchor, anchor.getDay() === 6 ? 2 : 1) : anchor;
  const start = startOfWeek(mode === "week" ? weekAnchor : new Date(anchor.getFullYear(), anchor.getMonth(), 1));
  const count = mode === "week" ? 5 : 30;
  return Array.from({ length: count }, (_, index) => addDays(start, Math.floor(index / 5) * 7 + (index % 5)));
}
/** The day an instant falls on in a zone (the viewer's, for anything drawn). */
export const localDate = (value: string, timezone: string) => toZoned(value, timezone).day;
/** Hours since midnight of an instant in a zone. */
export const localHour = (value: string, timezone: string) => toZoned(value, timezone).hour;
/** Whether a timed item touches `day` on the viewer's clock, including days it runs through. */
export const touchesDay = (startValue: string, endValue: string, day: string, zone: string = viewerZone()) =>
  daySpan(startValue, endValue, day, zone) !== null;
export type TimedCalendarItem = {
  id: string;
  start: number;
  end: number;
  kind: "event" | "session" | "overlay";
  event?: EventOccurrence;
  session?: CalendarWorkSession;
  overlay?: CalendarOverlayOccurrence;
  column: number;
  columns: number;
  /** This day shows a later part of an item that started on an earlier day. */
  continued: boolean;
  /** The item runs on past the end of this day. */
  continues: boolean;
};
/**
 * The part of an item on `day`, as hours since that day's midnight on the viewer's clock: an item
 * that started the day before starts at 0, one that runs into the next day ends at 24.
 */
const daySpan = (startValue: string, endValue: string, day: string, zone: string) => {
  const dayStart = Date.parse(fromZoned(day, "00:00", zone)),
    next = new Date(`${day}T12:00:00Z`);
  next.setUTCDate(next.getUTCDate() + 1);
  const dayEnd = Date.parse(fromZoned(next.toISOString().slice(0, 10), "00:00", zone)),
    start = Date.parse(startValue),
    end = Math.max(start, Date.parse(endValue));
  // The end is exclusive, but a zero-length item still belongs to its own day.
  const touches = start < dayEnd && (end > dayStart || (end === start && start >= dayStart));
  if (!touches) return null;
  return {
    start: start < dayStart ? 0 : localHour(startValue, zone),
    end: end >= dayEnd ? 24 : localHour(new Date(end).toISOString(), zone),
    // Parts of an item that started the day before or runs into the next day: moving or
    // resizing them by their own hours would move the item's real start or end.
    continued: start < dayStart,
    continues: end > dayEnd,
  };
};

export function timedLayout(
  events: EventOccurrence[],
  sessions: CalendarWorkSession[],
  day: string,
  overlays: CalendarOverlayOccurrence[] = [],
  /** Items are placed at their wall-clock time here, whatever zone they were created in. */
  displayZone: string = viewerZone(),
): TimedCalendarItem[] {
  const span = (start: string, end: string) => daySpan(start, end, day, displayZone);
  const raw: Omit<TimedCalendarItem, "column" | "columns">[] = [
    ...events.flatMap((event) => {
      const part = !event.all_day && span(event.start_value, event.end_value);
      return part
        ? [{ id: `event:${event.series_id}:${event.occurrence_key}`, ...part, kind: "event" as const, event }]
        : [];
    }),
    ...sessions.flatMap((session) => {
      const part = !session.session.all_day && span(session.session.start_value, session.session.end_value);
      return part ? [{ id: `session:${session.session.id}`, ...part, kind: "session" as const, session }] : [];
    }),
    ...overlays.flatMap((overlay) => {
      const part = !overlay.all_day && span(overlay.start_value, overlay.end_value);
      return part
        ? [
            {
              id: `overlay:${overlay.source_id}:${overlay.uid}:${overlay.occurrence_key}`,
              ...part,
              kind: "overlay" as const,
              overlay,
            },
          ]
        : [];
    }),
  ].sort((a, b) => a.start - b.start || b.end - a.end);
  const result: TimedCalendarItem[] = [];
  let group: typeof raw = [];
  const flush = () => {
    if (!group.length) return;
    const ends: number[] = [];
    const assigned = group.map((item) => {
      let column = ends.findIndex((end) => end <= item.start);
      if (column < 0) {
        column = ends.length;
        ends.push(item.end);
      } else ends[column] = item.end;
      return { ...item, column };
    });
    const columns = Math.max(1, ends.length);
    result.push(...assigned.map((item) => ({ ...item, columns })));
    group = [];
  };
  let groupEnd = -1;
  for (const item of raw) {
    if (group.length && item.start >= groupEnd) flush();
    group.push(item);
    groupEnd = Math.max(groupEnd, item.end);
  }
  flush();
  return result;
}
export const formatCalendarDate = (value: string) => {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  return match ? `${match[3]}/${match[2]}/${match[1]}` : value;
};
export const parseCalendarDate = (value: string) => {
  const match = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(value.trim());
  if (!match) return null;
  const [, day, month, year] = match,
    iso = `${year}-${month}-${day}`,
    date = new Date(`${iso}T12:00:00`);
  return isoDay(date) === iso ? iso : null;
};
/** How many items the calendar would show on `day`, with the same filters as the views. */
export function itemsOnDay(
  data: PlannerCalendarRange,
  overlays: CalendarOverlayOccurrence[],
  show: { events: boolean; sessions: boolean; due: boolean },
  day: string,
  zone: string = viewerZone(),
) {
  const on = (item: { all_day: boolean; start_value: string; end_value: string }) =>
    item.all_day
      ? item.start_value <= day && item.end_value > day
      : touchesDay(item.start_value, item.end_value, day, zone);
  return (
    (show.events ? data.events.filter(on).length : 0) +
    overlays.filter(on).length +
    (show.sessions ? data.work_sessions.filter((item) => on(item.session)).length : 0) +
    (show.due ? data.due_markers.filter((item) => item.date === day).length : 0)
  );
}
/** The calendar view stored for next time: Month or Day view when stored, otherwise Week view. */
export const parseCalendarMode = (value: string | null): CalendarMode =>
  value === "month" || value === "day" ? value : "week";
export const emptyRange = (from: string, to: string): PlannerCalendarRange => ({
  from,
  to,
  events: [],
  work_sessions: [],
  due_markers: [],
  unscheduled_tasks: [],
  workload: [],
});
/** Grid positions are hours on the viewer's clock. */
export const localInstant = (day: string, hour: number) => fromZonedHour(day, hour, viewerZone());
export const plusIsoDays = (day: string, count: number) => isoDay(addDays(new Date(`${day}T12:00:00`), count));

/** A resize shown before the reload: its size, the revision its last write made, and the writes still to go. */
export interface Resizing {
  start_value: string;
  end_value: string;
  revision: number;
  pending: number;
  failed: boolean;
}
/**
 * The loaded range with each resize still being written, or not reloaded yet, shown at its new size.
 * `resizing` is keyed `session:<id>` and `event:<series id>:<occurrence key>`; `events` gives each
 * series' loaded revision.
 */
export function withResizes(
  loadedData: PlannerCalendarRange,
  resizing: ReadonlyMap<string, Resizing>,
  events: PlannerEvent[],
): PlannerCalendarRange {
  /** A resize still being written, or not reloaded yet, if the item has one. */
  const resized = (key: string, loadedRevision: number) => {
      const entry = resizing.get(key);
      return entry && (entry.pending > 0 || loadedRevision < entry.revision) ? entry : null;
    },
    seriesRevision = (id: string) => events.find((item) => item.id === id)?.revision ?? 0;
  return resizing.size
    ? {
        ...loadedData,
        work_sessions: loadedData.work_sessions.map((item) => {
          const entry = resized(`session:${item.session.id}`, item.session.revision);
          return entry
            ? {
                ...item,
                session: {
                  ...item.session,
                  start_value: entry.start_value,
                  end_value: entry.end_value,
                  revision: Math.max(entry.revision, item.session.revision),
                },
              }
            : item;
        }),
        events: loadedData.events.map((item) => {
          const entry = resized(`event:${item.series_id}:${item.occurrence_key}`, seriesRevision(item.series_id));
          return entry ? { ...item, start_value: entry.start_value, end_value: entry.end_value } : item;
        }),
      }
    : loadedData;
}
