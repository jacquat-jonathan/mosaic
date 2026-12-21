import type { CreatePlannerWorkSession, PlannerTask } from "../../ipc/types";
import {
  addDays,
  CALENDAR_END_HOUR,
  CALENDAR_MINUTES_PER_STEP,
  CALENDAR_START_HOUR,
  isoDay,
  isWeekend,
  localInstant,
  plusIsoDays,
  sessionHours,
} from "./calendarModel";
import { toZoned, viewerZone } from "./zonedTime";
import { t } from "../../i18n";
import { date as formatDate, time as formatTime } from "../../i18n/format";

/**
 * The calendar from the keyboard: where the arrow keys take the focused cell, where they take a
 * moved item, and how days, times and items are spoken. No DOM in here: the views ask, then act.
 */

/** A cell of the time grid: a day and the hour its slot starts at, or `null` for the all-day row. */
export type GridCell = { day: string; hour: number | null };

/** The hour a new event starts at when nothing says otherwise, as with the New event button. */
export const DEFAULT_HOUR = 9;
/** How far Page Up and Page Down go in the time grid, in hours. */
const PAGE_HOURS = 4;
const LAST_HOUR = CALENDAR_END_HOUR - 1;
const STEP_HOURS = CALENDAR_MINUTES_PER_STEP / 60;

const dateOf = (day: string) => new Date(`${day}T12:00:00`);

/** `day` moved by `amount` days. Week and Month view show Monday to Friday, so they skip the weekend. */
export function shiftDay(day: string, amount: number, weekdaysOnly: boolean): string {
  let date = dateOf(day);
  const step = Math.sign(amount);
  for (let left = Math.abs(amount); left > 0; left--) {
    date = addDays(date, step);
    while (weekdaysOnly && isWeekend(date)) date = addDays(date, step);
  }
  return isoDay(date);
}

/** The weekday nearest to `day`: itself, or the Monday after a weekend. */
export function nearestWeekday(day: string): string {
  const date = dateOf(day);
  return isWeekend(date) ? isoDay(addDays(date, date.getDay() === 6 ? 2 : 1)) : day;
}

/** The same day of the month `amount` months on, or that month's last day when it is shorter. */
export function shiftMonth(day: string, amount: number): string {
  const date = dateOf(day),
    first = new Date(date.getFullYear(), date.getMonth() + amount, 1, 12),
    last = new Date(first.getFullYear(), first.getMonth() + 1, 0, 12).getDate();
  return isoDay(new Date(first.getFullYear(), first.getMonth(), Math.min(date.getDate(), last), 12));
}

/** Like `shiftMonth`, but on a weekday of that month: the Monday after a weekend, or the Friday before. */
function shiftMonthToWeekday(day: string, amount: number): string {
  const target = shiftMonth(day, amount),
    date = dateOf(target);
  if (!isWeekend(date)) return target;
  const monday = addDays(date, date.getDay() === 6 ? 2 : 1);
  return isoDay(monday.getMonth() === date.getMonth() ? monday : addDays(date, date.getDay() === 6 ? -1 : -2));
}

type Key = { key: string; shiftKey?: boolean };

/**
 * Where a key takes the focused day of Month view: arrows by day and week, Home and End to the
 * week's Monday and Friday, Page Up and Page Down by a month. `null` for any other key.
 */
export function monthKeyTarget(day: string, { key }: Key): string | null {
  const weekday = (dateOf(day).getDay() + 6) % 7;
  switch (key) {
    case "ArrowLeft":
      return shiftDay(day, -1, true);
    case "ArrowRight":
      return shiftDay(day, 1, true);
    case "ArrowUp":
      return plusIsoDays(day, -7);
    case "ArrowDown":
      return plusIsoDays(day, 7);
    case "Home":
      return plusIsoDays(day, -weekday);
    case "End":
      return plusIsoDays(day, 4 - weekday);
    case "PageUp":
      return shiftMonthToWeekday(day, -1);
    case "PageDown":
      return shiftMonthToWeekday(day, 1);
    default:
      return null;
  }
}

/**
 * Where a key takes the focused cell of Week and Day view: left and right by day, up and down by
 * an hour (up from the first hour reaches the all-day row), Page Up and Page Down by four hours,
 * Home and End to the first and last hour. `null` for any other key, or when there is nowhere to go.
 */
export function gridKeyTarget(cell: GridCell, { key }: Key, weekdaysOnly: boolean): GridCell | null {
  const { day, hour } = cell;
  switch (key) {
    case "ArrowLeft":
      return { day: shiftDay(day, -1, weekdaysOnly), hour };
    case "ArrowRight":
      return { day: shiftDay(day, 1, weekdaysOnly), hour };
    case "ArrowUp":
      return hour === null ? null : { day, hour: hour <= CALENDAR_START_HOUR ? null : hour - 1 };
    case "ArrowDown":
      return hour === null ? { day, hour: CALENDAR_START_HOUR } : hour >= LAST_HOUR ? null : { day, hour: hour + 1 };
    case "PageUp":
      return hour === null ? null : { day, hour: Math.max(CALENDAR_START_HOUR, hour - PAGE_HOURS) };
    case "PageDown":
      return { day, hour: hour === null ? CALENDAR_START_HOUR : Math.min(LAST_HOUR, hour + PAGE_HOURS) };
    case "Home":
      return { day, hour: CALENDAR_START_HOUR };
    case "End":
      return { day, hour: LAST_HOUR };
    default:
      return null;
  }
}

/**
 * The hour a timed item starts at once moved by `steps` 15-minute steps, within the hours a
 * pointer drop can reach: it starts no earlier than the first visible hour and ends no later than
 * the last. `null` when that edge is in the way.
 */
export function movedHour(start: number, end: number, steps: number): number | null {
  const duration = Math.max(STEP_HOURS, end - start),
    target = Math.round((start + steps * STEP_HOURS) / STEP_HOURS) * STEP_HOURS,
    latest = CALENDAR_END_HOUR - Math.min(duration, CALENDAR_END_HOUR - CALENDAR_START_HOUR);
  if (steps < 0 ? target < CALENDAR_START_HOUR : target > latest) return null;
  return target;
}

const DAY_FORMAT = { weekday: "long", day: "numeric", month: "long" } as const;

/** A day in full, for a cell's name: "Thursday 14 May 2026". */
export const spokenDate = (day: string) => formatDate(dateOf(day), { ...DAY_FORMAT, year: "numeric" });
/** A day without its year, for an item's name and for announcements: "Thursday 14 May". */
export const spokenDay = (day: string) => formatDate(dateOf(day), DAY_FORMAT);
/** A time of day from hours since midnight: "10:00". */
export const spokenTime = (hour: number) => {
  const minutes = Math.round(hour * 60);
  return formatTime(new Date(2020, 0, 1, Math.floor(minutes / 60), minutes % 60), {
    hour: "numeric",
    minute: "2-digit",
  });
};
/** A stretch of one day: "Thursday 14 May, 10:00 to 11:00". */
export const spokenSlot = (day: string, start: number, end: number) =>
  t("{day}, {start} to {end}", { day: spokenDay(day), start: spokenTime(start), end: spokenTime(end) });

/** When an event, work session or subscribed event is, on the viewer's clock. */
export function spokenWhen(
  item: { all_day: boolean; start_value: string; end_value: string },
  zone: string = viewerZone(),
): string {
  if (item.all_day) {
    const last = plusIsoDays(item.end_value, -1);
    return last > item.start_value
      ? t("{start} to {end}, all day", { start: spokenDay(item.start_value), end: spokenDay(last) })
      : t("{day}, all day", { day: spokenDay(item.start_value) });
  }
  const start = toZoned(item.start_value, zone),
    end = toZoned(item.end_value, zone);
  // An end at midnight belongs to the day it closes.
  return start.day === end.day || (end.hour === 0 && plusIsoDays(start.day, 1) === end.day)
    ? spokenSlot(start.day, start.hour, end.hour)
    : t("{startDay} {startTime} to {endDay} {endTime}", {
        startDay: spokenDay(start.day),
        startTime: spokenTime(start.hour),
        endDay: spokenDay(end.day),
        endTime: spokenTime(end.hour),
      });
}

/**
 * The work session a task gets on `day`: at `hour` for as long as its estimate, ending by the last
 * hour the calendar shows, or all day when `hour` is `null`. A card dropped on the calendar and
 * "Schedule…" both make this one.
 */
export function taskSessionInput(
  task: Pick<PlannerTask, "id" | "estimate_minutes">,
  day: string,
  hour: number | null,
  timezone: string,
): CreatePlannerWorkSession {
  return {
    task_id: task.id,
    all_day: hour === null,
    start_value: hour === null ? day : localInstant(day, hour),
    end_value:
      hour === null
        ? plusIsoDays(day, 1)
        : localInstant(
            day,
            Math.max(hour + STEP_HOURS, Math.min(hour + sessionHours(task.estimate_minutes), CALENDAR_END_HOUR)),
          ),
    timezone,
  };
}

/** Why a task can't get a work session, or `null` when it can. */
export function unschedulable(task: Pick<PlannerTask, "title" | "status"> | undefined): string | null {
  if (!task) return t("This task is archived or deleted, so it can't be scheduled.");
  if (task.status === "done") return t("“{title}” is done, so it can't be scheduled.", { title: task.title });
  return null;
}
