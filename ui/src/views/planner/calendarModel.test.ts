import { describe, expect, it, vi } from "vitest";
import {
  emptyRange,
  localDate,
  localInstant,
  parseCalendarMode,
  plusIsoDays,
  withResizes,
  type Resizing,
  localHour,
  sessionHours,
  CALENDAR_END_HOUR,
  CALENDAR_START_HOUR,
  EXPANDED_CALENDAR_MIN_WIDTH,
  formatCalendarDate,
  isCompactCalendarWidth,
  isoDay,
  itemsOnDay,
  parseCalendarDate,
  timedLayout,
  resizeTimedRange,
  visibleCalendarHours,
  visibleDays,
} from "./calendarModel";
import type { CalendarWorkSession, EventOccurrence, PlannerCalendarRange, PlannerEvent } from "../../ipc/types";
import { viewerZone } from "./zonedTime";

const event = (id: string, start: string, end: string): EventOccurrence => ({
  event_id: id,
  series_id: id,
  occurrence_key: start.slice(0, 10),
  title: id,
  description: "",
  location: "",
  meeting_url: null,
  participants: [],
  epic_id: null,
  color: null,
  all_day: false,
  start_value: start,
  end_value: end,
  timezone: "UTC",
  recurring: false,
});
describe("planner calendar presentation", () => {
  it("uses six Monday-Friday rows for a month and five weekdays for a week", () => {
    const month = visibleDays(new Date(2026, 9, 13), "month"),
      week = visibleDays(new Date(2026, 9, 13), "week");
    expect(month).toHaveLength(30);
    expect(week).toHaveLength(5);
    expect([...month, ...week].every((day) => day.getDay() !== 0 && day.getDay() !== 6)).toBe(true);
    expect(visibleDays(new Date(2026, 9, 13), "day")).toHaveLength(1);
  });
  it("pads the visible hours before 6am and after 10pm", () => {
    const hours = visibleCalendarHours();
    expect(hours[0]).toBe(5);
    expect(hours.at(-1)).toBe(22);
    expect(hours[0]).toBe(CALENDAR_START_HOUR);
    expect(hours.at(-1)).toBe(CALENDAR_END_HOUR - 1);
    expect(hours).toHaveLength(18);
  });
  it("collapses the task tray from the calendar pane width, not the window width", () => {
    expect(isCompactCalendarWidth(EXPANDED_CALENDAR_MIN_WIDTH - 1)).toBe(true);
    expect(isCompactCalendarWidth(EXPANDED_CALENDAR_MIN_WIDTH)).toBe(false);
  });
  it("formats and validates calendar editor dates as dd/mm/yyyy", () => {
    expect(formatCalendarDate("2026-10-14")).toBe("14/10/2026");
    expect(parseCalendarDate("14/10/2026")).toBe("2026-10-14");
    expect(parseCalendarDate("31/02/2026")).toBeNull();
    expect(parseCalendarDate("2026-10-14")).toBeNull();
  });
  it("places overlaps side by side and later items back in the first column", () => {
    const items = timedLayout(
      [
        event("a", "2026-10-13T09:00:00Z", "2026-10-13T11:00:00Z"),
        event("b", "2026-10-13T10:00:00Z", "2026-10-13T10:30:00Z"),
        event("c", "2026-10-13T11:00:00Z", "2026-10-13T12:00:00Z"),
      ],
      [] as CalendarWorkSession[],
      "2026-10-13",
      [],
      "UTC",
    );
    expect(items.map((item) => item.column)).toEqual([0, 1, 0]);
    expect(items.slice(0, 2).every((item) => item.columns === 2)).toBe(true);
  });
  it("shows an item that runs past midnight on both days", () => {
    const late = [event("late", "2026-10-13T22:00:00Z", "2026-10-14T01:30:00Z")],
      on = (day: string) =>
        timedLayout(late, [] as CalendarWorkSession[], day, [], "UTC").map((item) => [item.start, item.end]);
    expect(on("2026-10-13")).toEqual([[22, 24]]);
    expect(on("2026-10-14")).toEqual([[0, 1.5]]);
    expect(on("2026-10-15")).toEqual([]);
    const flags = (day: string) =>
      timedLayout(late, [] as CalendarWorkSession[], day, [], "UTC").map((item) => [item.continued, item.continues]);
    expect(flags("2026-10-13")).toEqual([[false, true]]);
    expect(flags("2026-10-14")).toEqual([[true, false]]);
  });
  it("draws a timed event over several days on each of them", () => {
    const conference = [event("conf", "2026-10-12T09:00:00Z", "2026-10-14T17:00:00Z")],
      on = (day: string) =>
        timedLayout(conference, [] as CalendarWorkSession[], day, [], "UTC").map((item) => [item.start, item.end]);
    expect(["2026-10-12", "2026-10-13", "2026-10-14"].map(on)).toEqual([[[9, 24]], [[0, 24]], [[0, 17]]]);
    // An item ending exactly at midnight stays on its own day; a zero-length one keeps its day.
    expect(on("2026-10-15")).toEqual([]);
    const instant = [event("ping", "2026-10-13T00:00:00Z", "2026-10-13T00:00:00Z")];
    expect(timedLayout(instant, [], "2026-10-13", [], "UTC")).toHaveLength(1);
    expect(timedLayout(instant, [], "2026-10-12", [], "UTC")).toHaveLength(0);
  });
  it("shows the coming week on a weekend and counts items on hidden days", () => {
    expect(isoDay(visibleDays(new Date(2026, 11, 12, 12), "week")[0])).toBe("2026-12-14");
    expect(isoDay(visibleDays(new Date(2026, 11, 13, 12), "week")[0])).toBe("2026-12-14");
    expect(isoDay(visibleDays(new Date(2026, 11, 11, 12), "week")[0])).toBe("2026-12-07");
    const range = {
      from: "2026-12-07",
      to: "2026-12-13",
      events: [event("sat", "2026-12-12T10:00:00Z", "2026-12-12T11:00:00Z")],
      work_sessions: [],
      due_markers: [],
      unscheduled_tasks: [],
      workload: [],
    };
    const shown = { events: true, sessions: true, due: true };
    expect(itemsOnDay(range, [], shown, "2026-12-12", "UTC")).toBe(1);
    expect(itemsOnDay(range, [], { ...shown, events: false }, "2026-12-12", "UTC")).toBe(0);
    expect(itemsOnDay(range, [], shown, "2026-12-13", "UTC")).toBe(0);
  });
  it("draws items at the viewer's clock, not the zone they were created in", () => {
    const standup = { ...event("ny", "2026-12-10T14:00:00Z", "2026-12-10T14:30:00Z"), timezone: "America/New_York" },
      evening = { ...event("late", "2026-12-11T01:00:00Z", "2026-12-11T02:00:00Z"), timezone: "America/New_York" };
    const thursday = timedLayout([standup, evening], [], "2026-12-10", [], "Europe/Zurich"),
      friday = timedLayout([standup, evening], [], "2026-12-11", [], "Europe/Zurich");
    expect(thursday.map((item) => [item.event?.series_id, item.start, item.end])).toEqual([["ny", 15, 15.5]]);
    expect(friday.map((item) => [item.event?.series_id, item.start, item.end])).toEqual([["late", 2, 3]]);
  });
});

it("resizes either endpoint while preserving the other and a 15 minute minimum", () => {
  const start = "2026-11-02T09:00:00.000Z",
    end = "2026-11-02T10:00:00.000Z";
  expect(resizeTimedRange(start, end, -30, "start")).toEqual({
    start_value: "2026-11-02T08:30:00.000Z",
    end_value: end,
  });
  expect(resizeTimedRange(start, end, 1000, "start")).toEqual({
    start_value: "2026-11-02T09:45:00.000Z",
    end_value: end,
  });
  expect(resizeTimedRange(start, end, -1000, "end")).toEqual({
    start_value: start,
    end_value: "2026-11-02T09:15:00.000Z",
  });
});

it("a scheduled session lasts the task's estimate in 15-minute steps, or an hour without one", () => {
  expect(sessionHours(null)).toBe(1);
  expect(sessionHours(0)).toBe(1);
  expect(sessionHours(180)).toBe(3);
  expect(sessionHours(50)).toBe(0.75);
  expect(sessionHours(5)).toBe(0.25);
});

it("keeps one date formatter per time zone", () => {
  const made = vi.spyOn(Intl, "DateTimeFormat");
  for (let index = 0; index < 50; index++) {
    localDate(`2026-03-${String((index % 28) + 1).padStart(2, "0")}T10:00:00Z`, "Pacific/Auckland");
    localHour("2026-03-10T10:00:00Z", "Pacific/Auckland");
  }
  expect(made.mock.calls.length).toBeLessThanOrEqual(2);
  expect(localDate("2026-03-10T20:00:00Z", "Pacific/Auckland")).toBe("2026-03-11");
  made.mockRestore();
});

it("reads a stored calendar view, falling back to Week view", () => {
  expect(parseCalendarMode("month")).toBe("month");
  expect(parseCalendarMode("day")).toBe("day");
  expect(parseCalendarMode("week")).toBe("week");
  expect(parseCalendarMode(null)).toBe("week");
  expect(parseCalendarMode("")).toBe("week");
  expect(parseCalendarMode("Month")).toBe("week");
});

it("starts a range with nothing in it", () => {
  expect(emptyRange("2026-10-26", "2026-11-01")).toEqual({
    from: "2026-10-26",
    to: "2026-11-01",
    events: [],
    work_sessions: [],
    due_markers: [],
    unscheduled_tasks: [],
    workload: [],
  });
  // Each range gets its own lists.
  expect(emptyRange("a", "b").events).not.toBe(emptyRange("a", "b").events);
});

it("places a grid hour on the viewer's clock and counts whole days across month ends", () => {
  const instant = localInstant("2026-10-28", 9.25);
  expect(localHour(instant, viewerZone())).toBe(9.25);
  expect(localDate(instant, viewerZone())).toBe("2026-10-28");
  expect(plusIsoDays("2026-10-28", 1)).toBe("2026-10-29");
  expect(plusIsoDays("2026-10-31", 1)).toBe("2026-11-01");
  expect(plusIsoDays("2026-12-31", 2)).toBe("2027-01-02");
  expect(plusIsoDays("2026-03-01", -1)).toBe("2026-02-28");
  expect(plusIsoDays("2026-10-28", 0)).toBe("2026-10-28");
});

describe("resizes shown over the loaded range", () => {
  const timed = event("series-1", "2026-10-28T09:00:00.000Z", "2026-10-28T10:00:00.000Z"),
    other = event("series-2", "2026-10-28T11:00:00.000Z", "2026-10-28T12:00:00.000Z"),
    work = (revision: number): CalendarWorkSession => ({
      session: {
        id: "session-1",
        task_id: "task-1",
        all_day: false,
        start_value: "2026-10-28T13:00:00.000Z",
        end_value: "2026-10-28T14:00:00.000Z",
        timezone: "UTC",
        state: "planned",
        revision,
        created_at: "2026-10-01T00:00:00.000Z",
        updated_at: "2026-10-01T00:00:00.000Z",
      },
      task_title: "Write tests",
      task_status: "new",
      epic_id: null,
      color: null,
    }),
    range = (sessionRevision = 1): PlannerCalendarRange => ({
      ...emptyRange("2026-10-26", "2026-11-01"),
      events: [timed, other],
      work_sessions: [work(sessionRevision)],
    }),
    series = (id: string, revision: number) => ({ id, revision }) as PlannerEvent,
    entry = (overrides: Partial<Resizing>): Resizing => ({
      start_value: "2026-10-28T13:00:00.000Z",
      end_value: "2026-10-28T15:00:00.000Z",
      revision: 2,
      pending: 0,
      failed: false,
      ...overrides,
    });

  it("returns the loaded range itself when nothing is being resized", () => {
    const loaded = range();
    expect(withResizes(loaded, new Map(), [series("series-1", 1)])).toBe(loaded);
  });

  it("shows a session resize still being written, at the newer of the two revisions", () => {
    const shown = withResizes(range(1), new Map([["session:session-1", entry({ pending: 1, revision: 1 })]]), []);
    expect(shown.work_sessions[0].session).toMatchObject({
      start_value: "2026-10-28T13:00:00.000Z",
      end_value: "2026-10-28T15:00:00.000Z",
      revision: 1,
    });
    // A reload that came back newer keeps its revision while the write is still pending.
    const newer = withResizes(range(5), new Map([["session:session-1", entry({ pending: 1, revision: 3 })]]), []);
    expect(newer.work_sessions[0].session).toMatchObject({ end_value: "2026-10-28T15:00:00.000Z", revision: 5 });
  });

  it("shows a written session resize until a reload brings its revision", () => {
    const resizing = new Map([["session:session-1", entry({ revision: 2 })]]);
    expect(withResizes(range(1), resizing, []).work_sessions[0].session).toMatchObject({
      end_value: "2026-10-28T15:00:00.000Z",
      revision: 2,
    });
    const reloaded = range(2);
    expect(withResizes(reloaded, resizing, []).work_sessions[0]).toBe(reloaded.work_sessions[0]);
  });

  it("shows an event resize by its series' loaded revision, and leaves other events alone", () => {
    const resizing = new Map([
      [
        "event:series-1:2026-10-28",
        entry({ start_value: timed.start_value, end_value: "2026-10-28T10:30:00.000Z", revision: 2 }),
      ],
    ]);
    const shown = withResizes(range(), resizing, [series("series-1", 1), series("series-2", 1)]);
    expect(shown.events[0]).toEqual({ ...timed, end_value: "2026-10-28T10:30:00.000Z" });
    expect(shown.events[1]).toBe(other);
    expect(shown.work_sessions[0]).toEqual(work(1));
    // The series reloaded at the written revision: the event shows as loaded.
    const reloaded = range();
    expect(withResizes(reloaded, resizing, [series("series-1", 2)]).events[0]).toBe(timed);
    // A series that isn't loaded counts as revision 0, so the resize still shows.
    expect(withResizes(reloaded, resizing, []).events[0].end_value).toBe("2026-10-28T10:30:00.000Z");
  });
});
