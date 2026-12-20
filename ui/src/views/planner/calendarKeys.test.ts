import { describe, expect, it } from "vitest";
import {
  gridKeyTarget,
  monthKeyTarget,
  movedHour,
  nearestWeekday,
  shiftDay,
  shiftMonth,
  spokenDate,
  spokenDay,
  spokenSlot,
  spokenTime,
  spokenWhen,
  taskSessionInput,
  unschedulable,
} from "./calendarKeys";
import { CALENDAR_END_HOUR, CALENDAR_START_HOUR, localInstant } from "./calendarModel";

// Wednesday 4 November 2026.
const WED = "2026-11-04";

describe("moving by days", () => {
  it("skips the weekend where the view shows Monday to Friday", () => {
    expect(shiftDay("2026-11-06", 1, true)).toBe("2026-11-09");
    expect(shiftDay("2026-11-09", -1, true)).toBe("2026-11-06");
    expect(shiftDay("2026-11-06", 1, false)).toBe("2026-11-07");
    expect(shiftDay(WED, 5, true)).toBe("2026-11-11");
    expect(shiftDay(WED, -5, true)).toBe("2026-10-28");
    expect(shiftDay(WED, 0, true)).toBe(WED);
  });

  it("takes a weekend day to the Monday after it", () => {
    expect(nearestWeekday("2026-11-07")).toBe("2026-11-09");
    expect(nearestWeekday("2026-11-08")).toBe("2026-11-09");
    expect(nearestWeekday(WED)).toBe(WED);
  });

  it("keeps the day of the month across months, or the last day of a shorter one", () => {
    expect(shiftMonth(WED, 1)).toBe("2026-12-04");
    expect(shiftMonth(WED, -1)).toBe("2026-10-04");
    expect(shiftMonth("2026-01-31", 1)).toBe("2026-02-28");
    expect(shiftMonth("2026-12-15", 1)).toBe("2027-01-15");
  });
});

describe("the keys of Month view", () => {
  const to = (day: string, key: string) => monthKeyTarget(day, { key });

  it("move by day and by week", () => {
    expect(to(WED, "ArrowLeft")).toBe("2026-11-03");
    expect(to(WED, "ArrowRight")).toBe("2026-11-05");
    expect(to("2026-11-06", "ArrowRight")).toBe("2026-11-09");
    expect(to("2026-11-02", "ArrowLeft")).toBe("2026-10-30");
    expect(to(WED, "ArrowUp")).toBe("2026-10-28");
    expect(to(WED, "ArrowDown")).toBe("2026-11-11");
  });

  it("go to the week's Monday and Friday with Home and End", () => {
    expect(to(WED, "Home")).toBe("2026-11-02");
    expect(to(WED, "End")).toBe("2026-11-06");
    expect(to("2026-11-02", "Home")).toBe("2026-11-02");
  });

  it("go a month back or on with Page Up and Page Down, landing on a weekday of that month", () => {
    expect(to(WED, "PageDown")).toBe("2026-12-04");
    // 4 October 2026 is a Sunday: the Monday after it.
    expect(to(WED, "PageUp")).toBe("2026-10-05");
    // 31 October 2026 is a Saturday and the month's last day: the Friday before it.
    expect(to("2026-12-31", "PageUp")).toBe("2026-11-30");
    expect(to("2026-09-30", "PageDown")).toBe("2026-10-30");
    expect(to("2026-07-31", "PageDown")).toBe("2026-08-31");
  });

  it("leave every other key alone", () => {
    expect(to(WED, "Enter")).toBeNull();
    expect(to(WED, "a")).toBeNull();
  });
});

describe("the keys of the time grid", () => {
  const to = (hour: number | null, key: string, weekdaysOnly = true, day = WED) =>
    gridKeyTarget({ day, hour }, { key }, weekdaysOnly);
  const last = CALENDAR_END_HOUR - 1;

  it("move by an hour and by a day, keeping the hour", () => {
    expect(to(9, "ArrowDown")).toEqual({ day: WED, hour: 10 });
    expect(to(9, "ArrowUp")).toEqual({ day: WED, hour: 8 });
    expect(to(9, "ArrowRight")).toEqual({ day: "2026-11-05", hour: 9 });
    expect(to(9, "ArrowLeft")).toEqual({ day: "2026-11-03", hour: 9 });
    expect(to(9, "ArrowRight", true, "2026-11-06")).toEqual({ day: "2026-11-09", hour: 9 });
    expect(to(9, "ArrowRight", false, "2026-11-06")).toEqual({ day: "2026-11-07", hour: 9 });
  });

  it("reach the all-day row above the first hour, and stop at the last", () => {
    expect(to(CALENDAR_START_HOUR, "ArrowUp")).toEqual({ day: WED, hour: null });
    expect(to(null, "ArrowUp")).toBeNull();
    expect(to(null, "ArrowDown")).toEqual({ day: WED, hour: CALENDAR_START_HOUR });
    expect(to(null, "ArrowRight")).toEqual({ day: "2026-11-05", hour: null });
    expect(to(last, "ArrowDown")).toBeNull();
  });

  it("go four hours with Page Up and Page Down, and to the day's ends with Home and End", () => {
    expect(to(9, "PageDown")).toEqual({ day: WED, hour: 13 });
    expect(to(9, "PageUp")).toEqual({ day: WED, hour: CALENDAR_START_HOUR });
    expect(to(last - 1, "PageDown")).toEqual({ day: WED, hour: last });
    expect(to(null, "PageDown")).toEqual({ day: WED, hour: CALENDAR_START_HOUR });
    expect(to(null, "PageUp")).toBeNull();
    expect(to(12, "Home")).toEqual({ day: WED, hour: CALENDAR_START_HOUR });
    expect(to(12, "End")).toEqual({ day: WED, hour: last });
    expect(to(12, "Enter")).toBeNull();
  });
});

describe("a timed item moved by 15-minute steps", () => {
  it("starts a step earlier or later", () => {
    expect(movedHour(9, 10, 1)).toBe(9.25);
    expect(movedHour(9, 10, -1)).toBe(8.75);
    expect(movedHour(9.5, 11, 2)).toBe(10);
  });

  it("stays within the hours a drop can reach", () => {
    expect(movedHour(CALENDAR_START_HOUR, CALENDAR_START_HOUR + 1, -1)).toBeNull();
    expect(movedHour(CALENDAR_END_HOUR - 1, CALENDAR_END_HOUR, 1)).toBeNull();
    expect(movedHour(CALENDAR_END_HOUR - 1.25, CALENDAR_END_HOUR - 0.25, 1)).toBe(CALENDAR_END_HOUR - 1);
    // Something longer than the hours on screen still moves back to the first one.
    expect(movedHour(CALENDAR_START_HOUR + 0.25, CALENDAR_START_HOUR + 30, -1)).toBe(CALENDAR_START_HOUR);
  });
});

describe("days and times in words", () => {
  const day = (iso: string, year = false) =>
    new Date(`${iso}T12:00:00`).toLocaleDateString(undefined, {
      weekday: "long",
      day: "numeric",
      month: "long",
      ...(year ? { year: "numeric" } : {}),
    });
  const time = (hour: number, minute = 0) =>
    new Date(2020, 0, 1, hour, minute).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });

  it("says a day in full with its weekday, and with the year for a cell", () => {
    expect(spokenDate(WED)).toBe(day(WED, true));
    expect(spokenDate(WED)).toMatch(/Wednesday/);
    expect(spokenDate(WED)).toMatch(/2026/);
    expect(spokenDay(WED)).toBe(day(WED));
    expect(spokenDay(WED)).not.toMatch(/2026/);
  });

  it("says a time and a stretch of a day", () => {
    expect(spokenTime(10)).toBe(time(10));
    expect(spokenTime(10.25)).toBe(time(10, 15));
    expect(spokenSlot(WED, 10, 11.5)).toBe(`${day(WED)}, ${time(10)} to ${time(11, 30)}`);
  });

  it("says when an item is: all day, over several days, within a day or across midnight", () => {
    const item = (start_value: string, end_value: string, all_day = false) => ({ all_day, start_value, end_value });
    expect(spokenWhen(item(WED, "2026-11-05", true))).toBe(`${day(WED)}, all day`);
    expect(spokenWhen(item(WED, "2026-11-07", true))).toBe(`${day(WED)} to ${day("2026-11-06")}, all day`);
    expect(spokenWhen(item("2026-11-04T10:00:00Z", "2026-11-04T11:00:00Z"), "UTC")).toBe(
      `${day(WED)}, ${time(10)} to ${time(11)}`,
    );
    // Ending at midnight belongs to the day it closes.
    expect(spokenWhen(item("2026-11-04T22:00:00Z", "2026-11-05T00:00:00Z"), "UTC")).toBe(
      `${day(WED)}, ${time(22)} to ${time(0)}`,
    );
    expect(spokenWhen(item("2026-11-04T22:00:00Z", "2026-11-05T02:00:00Z"), "UTC")).toBe(
      `${day(WED)} ${time(22)} to ${day("2026-11-05")} ${time(2)}`,
    );
    // On the viewer's clock: 23:00 UTC is the next morning in Tokyo.
    expect(spokenWhen(item("2026-11-04T23:00:00Z", "2026-11-05T00:00:00Z"), "Asia/Tokyo")).toBe(
      `${day("2026-11-05")}, ${time(8)} to ${time(9)}`,
    );
  });
});

describe("the work session a scheduled task gets", () => {
  const task = (estimate_minutes: number | null) => ({ id: "task-1", estimate_minutes });

  it("lasts as long as the estimate, or an hour without one", () => {
    expect(taskSessionInput(task(90), WED, 10, "UTC")).toEqual({
      task_id: "task-1",
      all_day: false,
      start_value: localInstant(WED, 10),
      end_value: localInstant(WED, 11.5),
      timezone: "UTC",
    });
    expect(taskSessionInput(task(null), WED, 10, "UTC").end_value).toBe(localInstant(WED, 11));
  });

  it("ends by the last hour the calendar shows, and is never shorter than a step", () => {
    expect(taskSessionInput(task(600), WED, 20, "UTC").end_value).toBe(localInstant(WED, CALENDAR_END_HOUR));
    expect(taskSessionInput(task(60), WED, CALENDAR_END_HOUR, "UTC").end_value).toBe(
      localInstant(WED, CALENDAR_END_HOUR + 0.25),
    );
  });

  it("is all day when no hour is given", () => {
    expect(taskSessionInput(task(90), WED, null, "Europe/Berlin")).toEqual({
      task_id: "task-1",
      all_day: true,
      start_value: WED,
      end_value: "2026-11-05",
      timezone: "Europe/Berlin",
    });
  });

  it("is refused for a done task and for one that is gone", () => {
    expect(unschedulable({ title: "Ship", status: "new" })).toBeNull();
    expect(unschedulable({ title: "Ship", status: "done" })).toBe("“Ship” is done, so it can't be scheduled.");
    expect(unschedulable(undefined)).toBe("This task is archived or deleted, so it can't be scheduled.");
  });
});
