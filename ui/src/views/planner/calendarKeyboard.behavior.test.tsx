// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import type {
  CalendarOverlayOccurrence,
  CalendarWorkSession,
  EventOccurrence,
  PlannerCalendarRange,
  PlannerWorkSession,
} from "../../ipc/types";

// The fixtures are in UTC: draw them on a UTC clock wherever the tests run.
vi.mock("./zonedTime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./zonedTime")>()),
  viewerZone: () => "UTC",
}));
import { spokenDate, spokenDay, spokenSlot, spokenTime } from "./calendarKeys";
import { addDays, CALENDAR_END_HOUR, CALENDAR_START_HOUR, isoDay, plusIsoDays } from "./calendarModel";
import { MonthView } from "./MonthView";
import { PLANNER_ANNOUNCER_ID } from "./plannerAnnouncer";
import { WeekView } from "./WeekView";

// The week of Monday 26 to Friday 30 October 2026; today is Wednesday the 28th.
const MON = "2026-10-26",
  TUE = "2026-10-27",
  WED = "2026-10-28",
  THU = "2026-10-29",
  FRI = "2026-10-30";
const instant = (day: string, hour: number) =>
  `${day}T${String(Math.floor(hour)).padStart(2, "0")}:${String(Math.round((hour % 1) * 60)).padStart(2, "0")}:00.000Z`;

const event = (overrides: Partial<EventOccurrence> = {}): EventOccurrence => ({
  event_id: "event-1",
  series_id: "series-1",
  occurrence_key: WED,
  title: "Planning",
  description: "",
  location: "",
  meeting_url: null,
  participants: [],
  epic_id: null,
  color: null,
  all_day: false,
  start_value: instant(WED, 9),
  end_value: instant(WED, 10),
  timezone: "UTC",
  recurring: false,
  ...overrides,
});
const session = (overrides: Partial<PlannerWorkSession> = {}): PlannerWorkSession => ({
  id: "session-1",
  task_id: "task-1",
  all_day: false,
  start_value: instant(WED, 13),
  end_value: instant(WED, 14),
  timezone: "UTC",
  state: "planned",
  revision: 1,
  created_at: "2026-10-01T00:00:00.000Z",
  updated_at: "2026-10-01T00:00:00.000Z",
  ...overrides,
});
const work = (overrides: Partial<CalendarWorkSession> = {}): CalendarWorkSession => ({
  session: session(),
  task_title: "Write tests",
  task_status: "in-progress",
  epic_id: null,
  color: null,
  ...overrides,
});
const overlay = (overrides: Partial<CalendarOverlayOccurrence> = {}): CalendarOverlayOccurrence => ({
  source_id: "source-1",
  source_name: "Team calendar",
  uid: "uid-1",
  title: "Company update",
  description: "",
  location: "",
  meeting_url: null,
  all_day: false,
  start_value: instant(WED, 15),
  end_value: instant(WED, 16),
  timezone: "UTC",
  occurrence_key: WED,
  color: null,
  read_only: true,
  ...overrides,
});
const range = (overrides: Partial<PlannerCalendarRange> = {}): PlannerCalendarRange => ({
  from: MON,
  to: FRI,
  events: [event()],
  work_sessions: [],
  due_markers: [],
  unscheduled_tasks: [],
  workload: [],
  ...overrides,
});

const weekOf = (day: string) => {
  const date = new Date(`${day}T12:00:00`),
    monday = addDays(date, -((date.getDay() + 6) % 7));
  return Array.from({ length: 5 }, (_, index) => addDays(monday, index));
};
/** Monday to Friday of every week that touches the month of `day`. */
const monthOf = (day: string) => {
  const date = new Date(`${day}T12:00:00`),
    days: Date[] = [];
  for (
    let week = weekOf(isoDay(new Date(date.getFullYear(), date.getMonth(), 1, 12)));
    ;
    week = weekOf(isoDay(addDays(week[0], 7)))
  ) {
    if (week.every((item) => item.getMonth() !== date.getMonth())) {
      if (days.length) break;
      continue;
    }
    days.push(...week);
  }
  return days;
};

type Spy = Mock<(...args: unknown[]) => void>;
const SPIES = [
  "onEmptyRange",
  "onEvent",
  "onEventMove",
  "onSessionMove",
  "onEventResize",
  "onEventDelete",
  "onSessionCancel",
  "onDay",
  "onCreate",
  "onNavigate",
] as const;
type Spies = Record<(typeof SPIES)[number], Spy>;
const spies = () => Object.fromEntries(SPIES.map((name) => [name, vi.fn()])) as Spies;

/** What the calendar's container does with a move or a delete, kept in the harness's own data. */
function useCalendar(initial: PlannerCalendarRange, spy: Spies, fails: boolean) {
  const [data, setData] = useState(initial);
  const hourOf = (value: string) => new Date(value).getUTCHours() + new Date(value).getUTCMinutes() / 60;
  return {
    data,
    onEventMove: async (moved: EventOccurrence, day: string, hour?: number | null) => {
      spy.onEventMove(moved.series_id, day, hour ?? null);
      await Promise.resolve();
      if (fails) return false;
      setData((shown) => ({
        ...shown,
        events: shown.events.map((item) => {
          if (item.series_id !== moved.series_id || item.occurrence_key !== moved.occurrence_key) return item;
          if (item.all_day) {
            const length = Math.round((Date.parse(item.end_value) - Date.parse(item.start_value)) / 86400000);
            return { ...item, occurrence_key: day, start_value: day, end_value: plusIsoDays(day, length) };
          }
          const start = hour ?? hourOf(item.start_value),
            length = (Date.parse(item.end_value) - Date.parse(item.start_value)) / 3600000;
          return {
            ...item,
            // A single event is known by its day; an occurrence of a repeating one keeps its key.
            occurrence_key: item.recurring ? item.occurrence_key : day,
            start_value: instant(day, start),
            end_value: instant(day, start + length),
          };
        }),
      }));
      return true;
    },
    onSessionMove: async (moved: PlannerWorkSession, day: string, hour?: number | null) => {
      spy.onSessionMove(moved.id, day, hour ?? null);
      await Promise.resolve();
      if (fails) return false;
      setData((shown) => ({
        ...shown,
        work_sessions: shown.work_sessions.map((item) => {
          if (item.session.id !== moved.id) return item;
          const start = hour ?? hourOf(item.session.start_value),
            length = (Date.parse(item.session.end_value) - Date.parse(item.session.start_value)) / 3600000;
          return {
            ...item,
            session: {
              ...item.session,
              start_value: instant(day, start),
              end_value: instant(day, start + length),
              revision: item.session.revision + 1,
            },
          };
        }),
      }));
      return true;
    },
    onEventDelete: async (deleted: EventOccurrence) => {
      spy.onEventDelete(deleted.series_id);
      await Promise.resolve();
      if (fails) return false;
      setData((shown) => ({
        ...shown,
        events: shown.events.filter((item) => item.series_id !== deleted.series_id),
      }));
      return true;
    },
    onSessionDelete: async (deleted: PlannerWorkSession) => {
      spy.onSessionCancel(deleted.id);
      await Promise.resolve();
      if (fails) return false;
      setData((shown) => ({
        ...shown,
        work_sessions: shown.work_sessions.filter((item) => item.session.id !== deleted.id),
      }));
      return true;
    },
  };
}

function Week({
  initial,
  overlays = [],
  spy,
  day = WED,
  single = false,
  fails = false,
}: {
  initial: PlannerCalendarRange;
  overlays?: CalendarOverlayOccurrence[];
  spy: Spies;
  day?: string;
  /** Day view: one day, weekends too. */
  single?: boolean;
  fails?: boolean;
}) {
  const calendar = useCalendar(initial, spy, fails),
    [shown, setShown] = useState(day),
    days = single ? [new Date(`${shown}T12:00:00`)] : weekOf(shown);
  return (
    <>
      <button type="button">Before the grid</button>
      <WeekView
        days={days}
        data={calendar.data}
        overlays={overlays}
        show={{ events: true, sessions: true, due: true }}
        selectedRange={null}
        weekdaysOnly={!single}
        onNavigate={(next) => {
          spy.onNavigate(next);
          setShown(next);
        }}
        onEvent={spy.onEvent}
        onSession={vi.fn()}
        onOverlay={vi.fn()}
        onEmptyRange={spy.onEmptyRange}
        onTaskDrop={vi.fn()}
        onSessionMove={calendar.onSessionMove}
        onEventMove={calendar.onEventMove}
        onEventResize={spy.onEventResize}
        onSessionResize={vi.fn()}
        onEventDelete={calendar.onEventDelete}
        onSessionCancel={calendar.onSessionDelete}
      />
    </>
  );
}

function Month({
  initial,
  overlays = [],
  spy,
  day = WED,
}: {
  initial: PlannerCalendarRange;
  overlays?: CalendarOverlayOccurrence[];
  spy: Spies;
  day?: string;
}) {
  const calendar = useCalendar(initial, spy, false),
    [shown, setShown] = useState(day);
  return (
    <MonthView
      days={monthOf(shown)}
      anchor={new Date(`${shown}T12:00:00`)}
      data={calendar.data}
      overlays={overlays}
      today={WED}
      show={{ events: true, sessions: true, due: true }}
      onDay={spy.onDay}
      onCreate={spy.onCreate}
      onNavigate={(next) => {
        spy.onNavigate(next);
        setShown(next);
      }}
      onEvent={spy.onEvent}
      onSession={vi.fn()}
      onOverlay={vi.fn()}
      onEventMove={calendar.onEventMove}
      onSessionMove={calendar.onSessionMove}
      onEventDelete={calendar.onEventDelete}
      onSessionDelete={calendar.onSessionDelete}
    />
  );
}

const said = () => document.getElementById(PLANNER_ANNOUNCER_ID)?.textContent?.trim() ?? "";
const focused = () => document.activeElement as HTMLElement;
/** Presses a key on whatever has the focus. False when it was used. */
const press = (key: string, mods: { altKey?: boolean; shiftKey?: boolean; metaKey?: boolean } = {}) =>
  fireEvent.keyDown(focused(), { key, ...mods });
const alt = { altKey: true },
  altShift = { altKey: true, shiftKey: true };
/** Lets a queued move write, redraw and settle. */
const settled = async () => {
  for (let turn = 0; turn < 4; turn++) await act(async () => void (await Promise.resolve()));
};
const cell = (day: string, hour: number | null) =>
  document.querySelector<HTMLElement>(`[data-cell="${day}|${hour ?? "all-day"}"]`)!;
const monthCell = (day: string) => document.querySelector<HTMLElement>(`[data-cell="${day}"]`)!;
const tabStops = (selector: string) =>
  [...document.querySelectorAll<HTMLElement>(selector)].filter((element) => element.tabIndex === 0);
const item = (name: RegExp) => screen.getByRole("button", { name });
/** An item that runs over several days is drawn on each: the first of them. */
const firstItem = (name: RegExp) => screen.getAllByRole("button", { name })[0];

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(2026, 9, 28, 12));
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("the time grid from the keyboard", () => {
  it("is a labelled grid with one cell for Tab, today's at nine", () => {
    render(<Week initial={range()} spy={spies()} />);
    const grid = screen.getByRole("grid", { name: `Calendar, ${spokenDay(MON)} to ${spokenDate(FRI)}` });
    expect(
      within(grid)
        .getAllByRole("columnheader")
        .map((header) => header.getAttribute("aria-label")),
    ).toEqual([
      "Time",
      spokenDate(MON),
      spokenDate(TUE),
      `Today, ${spokenDate(WED)}`,
      spokenDate(THU),
      spokenDate(FRI),
    ]);
    expect(within(grid).getAllByRole("row").length).toBeGreaterThanOrEqual(3);
    expect(tabStops("[data-cell]")).toEqual([cell(WED, 9)]);
    expect(cell(WED, 9).getAttribute("aria-label")).toMatch(new RegExp(`^Create event ${spokenDate(WED)} `));
    expect(cell(WED, null).getAttribute("aria-label")).toBe(`All day, ${spokenDate(WED)}`);
    // Day view names its one day.
    cleanup();
    render(<Week initial={range()} spy={spies()} single />);
    expect(screen.getByRole("grid", { name: `Calendar, ${spokenDate(WED)}` })).toBeTruthy();
  });

  it("moves the cell with the arrows, Page Up and Down, Home and End, and reaches the all-day row", () => {
    render(<Week initial={range()} spy={spies()} />);
    act(() => cell(WED, 9).focus());
    expect(press("ArrowDown")).toBe(false);
    expect(focused()).toBe(cell(WED, 10));
    press("ArrowRight");
    expect(focused()).toBe(cell(THU, 10));
    press("ArrowLeft");
    press("ArrowLeft");
    expect(focused()).toBe(cell(TUE, 10));
    press("PageDown");
    expect(focused()).toBe(cell(TUE, 14));
    press("PageUp");
    expect(focused()).toBe(cell(TUE, 10));
    press("End");
    expect(focused()).toBe(cell(TUE, CALENDAR_END_HOUR - 1));
    // The last hour: the key is used, so the page doesn't scroll, and the focus stays.
    expect(press("ArrowDown")).toBe(false);
    expect(focused()).toBe(cell(TUE, CALENDAR_END_HOUR - 1));
    press("Home");
    expect(focused()).toBe(cell(TUE, CALENDAR_START_HOUR));
    press("ArrowUp");
    expect(focused()).toBe(cell(TUE, null));
    expect(cell(TUE, null).getAttribute("aria-selected")).toBe("true");
    press("ArrowRight");
    expect(focused()).toBe(cell(WED, null));
    press("ArrowDown");
    expect(focused()).toBe(cell(WED, CALENDAR_START_HOUR));
    // Still one stop for Tab: the cell the focus is on.
    expect(tabStops("[data-cell]")).toEqual([cell(WED, CALENDAR_START_HOUR)]);
    // Keys with a command's modifier, and keys that mean nothing here, are left alone.
    expect(press("ArrowDown", { metaKey: true })).toBe(true);
    expect(press("ArrowDown", alt)).toBe(true);
    expect(press("x")).toBe(true);
  });

  it("follows the focus into the next and the previous week, skipping the weekend", () => {
    const spy = spies();
    render(<Week initial={range()} spy={spy} />);
    act(() => cell(FRI, 9).focus());
    press("ArrowRight");
    expect(spy.onNavigate).toHaveBeenLastCalledWith("2026-11-02");
    expect(focused()).toBe(cell("2026-11-02", 9));
    press("ArrowLeft");
    expect(spy.onNavigate).toHaveBeenLastCalledWith(FRI);
    expect(focused()).toBe(cell(FRI, 9));
    press("ArrowLeft");
    // T comes back to today from anywhere.
    press("ArrowRight");
    press("ArrowRight");
    press("t");
    expect(focused()).toBe(cell(WED, 9));
  });

  it("goes through the weekend in Day view, and T lands on a weekend day there", () => {
    const spy = spies();
    render(<Week initial={range()} spy={spy} single day={FRI} />);
    act(() => cell(FRI, 9).focus());
    press("ArrowRight");
    expect(focused()).toBe(cell("2026-10-31", 9));
    vi.setSystemTime(new Date(2026, 10, 1, 12));
    press("T", { shiftKey: true });
    expect(focused()).toBe(cell("2026-11-01", 9));
  });

  it("starts an event at the focused hour with Enter or N, and an all-day one from the all-day row", () => {
    const spy = spies();
    render(<Week initial={range()} spy={spy} />);
    act(() => cell(THU, 11).focus());
    // Enter and Space click the cell, as the browser does for a button.
    fireEvent.click(focused(), { detail: 0 });
    expect(spy.onEmptyRange).toHaveBeenLastCalledWith(THU, 11, 12);
    press("n");
    expect(spy.onEmptyRange).toHaveBeenLastCalledWith(THU, 11, 12);
    // A click made with the pointer selects by pressing and releasing instead.
    fireEvent.click(focused(), { detail: 1 });
    expect(spy.onEmptyRange).toHaveBeenCalledTimes(2);
    press("Home");
    press("ArrowUp");
    press("Enter");
    expect(spy.onEmptyRange).toHaveBeenLastCalledWith(THU, 9, 10, true);
    press(" ");
    press("N", { shiftKey: true });
    expect(spy.onEmptyRange).toHaveBeenCalledTimes(5);
  });

  it("stretches a selection with Shift and the arrows before Enter, and says what is selected", () => {
    const spy = spies();
    render(<Week initial={range()} spy={spy} />);
    act(() => cell(THU, 10).focus());
    press("ArrowDown", { shiftKey: true });
    expect(said()).toBe(`Selected ${spokenSlot(THU, 10, 12)}.`);
    press("ArrowDown", { shiftKey: true });
    expect(said()).toBe(`Selected ${spokenSlot(THU, 10, 13)}.`);
    expect(focused()).toBe(cell(THU, 12));
    expect([10, 11, 12, 13].map((hour) => cell(THU, hour).dataset.selecting)).toEqual([
      "true",
      "true",
      "true",
      undefined,
    ]);
    press("ArrowUp", { shiftKey: true });
    expect(said()).toBe(`Selected ${spokenSlot(THU, 10, 12)}.`);
    fireEvent.click(focused(), { detail: 0 });
    expect(spy.onEmptyRange).toHaveBeenLastCalledWith(THU, 10, 12);

    // Upwards from the hour it started at.
    act(() => cell(TUE, 15).focus());
    press("ArrowUp", { shiftKey: true });
    press("ArrowUp", { shiftKey: true });
    expect(said()).toBe(`Selected ${spokenSlot(TUE, 13, 16)}.`);
    press("n");
    expect(spy.onEmptyRange).toHaveBeenLastCalledWith(TUE, 13, 16);

    // Escape and a plain arrow both drop the selection.
    press("ArrowDown", { shiftKey: true });
    expect(press("Escape")).toBe(false);
    expect(said()).toBe("Selection cleared.");
    expect(press("Escape")).toBe(true);
    press("ArrowDown", { shiftKey: true });
    press("ArrowDown");
    fireEvent.click(focused(), { detail: 0 });
    expect(spy.onEmptyRange).toHaveBeenLastCalledWith(TUE, 16, 17);
    // The all-day row has no hours to select.
    act(() => cell(TUE, CALENDAR_START_HOUR).focus());
    press("ArrowUp", { shiftKey: true });
    expect(focused()).toBe(cell(TUE, CALENDAR_START_HOUR));
  });

  it("lets Tab reach the items of the focused day only", () => {
    render(
      <Week
        initial={range({
          events: [
            event(),
            event({
              series_id: "series-2",
              event_id: "event-2",
              title: "Review",
              occurrence_key: THU,
              start_value: instant(THU, 9),
              end_value: instant(THU, 10),
            }),
          ],
        })}
        spy={spies()}
      />,
    );
    expect(item(/^Planning, /).tabIndex).toBe(0);
    expect(item(/^Review, /).tabIndex).toBe(-1);
    act(() => cell(THU, 9).focus());
    expect(item(/^Planning, /).tabIndex).toBe(-1);
    expect(item(/^Review, /).tabIndex).toBe(0);
    expect(screen.getByRole("button", { name: "Resize Review end in 15 minute steps" }).tabIndex).toBe(0);
    expect(screen.getByRole("button", { name: "Resize Planning end in 15 minute steps" }).tabIndex).toBe(-1);
  });
});

describe("a focused item in the time grid", () => {
  const planning = () => item(/^Planning, /);

  it("is named with its title and time", () => {
    render(
      <Week
        initial={range({
          events: [
            event(),
            event({
              series_id: "all",
              event_id: "all",
              title: "Offsite",
              all_day: true,
              start_value: WED,
              end_value: plusIsoDays(WED, 2),
            }),
          ],
          work_sessions: [work()],
        })}
        overlays={[overlay()]}
        spy={spies()}
      />,
    );
    expect(planning().getAttribute("aria-label")).toBe(`Planning, ${spokenSlot(WED, 9, 10)}`);
    expect(firstItem(/^Offsite, /).getAttribute("aria-label")).toBe(
      `Offsite, ${spokenDay(WED)} to ${spokenDay(THU)}, all day`,
    );
    expect(item(/^Work session: Write tests, /).getAttribute("aria-label")).toBe(
      `Work session: Write tests, ${spokenSlot(WED, 13, 14)}`,
    );
    expect(item(/^Company update, /).getAttribute("aria-label")).toBe(
      `Company update, ${spokenSlot(WED, 15, 16)}, read-only, from Team calendar`,
    );
  });

  it("moves by 15 minutes with Alt and the up or down arrow, keeps the focus and says where it went", async () => {
    const spy = spies();
    render(<Week initial={range()} spy={spy} />);
    act(() => planning().focus());
    expect(press("ArrowDown", alt)).toBe(false);
    await settled();
    expect(spy.onEventMove).toHaveBeenLastCalledWith("series-1", WED, 9.25);
    expect(said()).toBe(`Planning moved to ${spokenSlot(WED, 9.25, 10.25)}.`);
    expect(focused()).toBe(planning());
    press("ArrowUp", alt);
    press("ArrowUp", alt);
    await settled();
    await settled();
    // Each press starts from where the one before it left the event.
    expect(spy.onEventMove.mock.calls.slice(-2)).toEqual([
      ["series-1", WED, 9],
      ["series-1", WED, 8.75],
    ]);
    expect(said()).toBe(`Planning moved to ${spokenSlot(WED, 8.75, 9.75)}.`);
    expect(focused()).toBe(planning());
  });

  it("moves by a day with Alt and the left or right arrow, into the next week too", async () => {
    const spy = spies();
    render(<Week initial={range()} spy={spy} />);
    act(() => planning().focus());
    press("ArrowRight", alt);
    await settled();
    expect(spy.onEventMove).toHaveBeenLastCalledWith("series-1", THU, 9);
    expect(said()).toBe(`Planning moved to ${spokenSlot(THU, 9, 10)}.`);
    expect(focused()).toBe(planning());
    press("ArrowRight", alt);
    await settled();
    press("ArrowRight", alt);
    await settled();
    // Friday, then Monday: the view follows and the focus is still on the event.
    expect(spy.onEventMove).toHaveBeenLastCalledWith("series-1", "2026-11-02", 9);
    expect(spy.onNavigate).toHaveBeenLastCalledWith("2026-11-02");
    expect(said()).toBe(`Planning moved to ${spokenSlot("2026-11-02", 9, 10)}.`);
    expect(focused()).toBe(planning());
    press("ArrowLeft", alt);
    await settled();
    expect(spy.onEventMove).toHaveBeenLastCalledWith("series-1", FRI, 9);
    expect(focused()).toBe(planning());
  });

  it("stops at the first and the last hour the calendar shows", async () => {
    const spy = spies();
    render(
      <Week
        initial={range({
          events: [
            event({ start_value: instant(WED, CALENDAR_START_HOUR), end_value: instant(WED, CALENDAR_START_HOUR + 1) }),
          ],
          work_sessions: [
            work({
              session: session({
                start_value: instant(WED, CALENDAR_END_HOUR - 1),
                end_value: instant(WED, CALENDAR_END_HOUR),
              }),
            }),
          ],
        })}
        spy={spy}
      />,
    );
    const shows = `the calendar shows ${spokenTime(CALENDAR_START_HOUR)} to ${spokenTime(CALENDAR_END_HOUR)}.`;
    act(() => planning().focus());
    press("ArrowUp", alt);
    await settled();
    expect(said()).toBe(`Can't move Planning earlier: ${shows}`);
    act(() => item(/^Work session: Write tests, /).focus());
    press("ArrowDown", alt);
    await settled();
    expect(said()).toBe(`Can't move Write tests later: ${shows}`);
    expect(spy.onEventMove).not.toHaveBeenCalled();
    expect(spy.onSessionMove).not.toHaveBeenCalled();
  });

  it("moves a work session and an all-day event the same way", async () => {
    const spy = spies();
    render(
      <Week
        initial={range({
          events: [
            event({
              series_id: "all",
              event_id: "all",
              title: "Offsite",
              all_day: true,
              start_value: WED,
              end_value: plusIsoDays(WED, 2),
            }),
          ],
          work_sessions: [work()],
        })}
        spy={spy}
      />,
    );
    const work_ = () => item(/^Work session: Write tests, /),
      offsite = () => firstItem(/^Offsite, /);
    act(() => work_().focus());
    press("ArrowLeft", alt);
    await settled();
    expect(spy.onSessionMove).toHaveBeenLastCalledWith("session-1", TUE, 13);
    expect(said()).toBe(`Write tests moved to ${spokenSlot(TUE, 13, 14)}.`);
    expect(focused()).toBe(work_());

    act(() => offsite().focus());
    press("ArrowRight", alt);
    await settled();
    // All day: it has no hour to keep.
    expect(spy.onEventMove).toHaveBeenLastCalledWith("all", THU, null);
    expect(said()).toBe(`Offsite moved to ${spokenDay(THU)} to ${spokenDay(FRI)}, all day.`);
    expect(focused()).toBe(offsite());
    press("ArrowDown", alt);
    await settled();
    expect(said()).toBe("Offsite lasts all day. Move it by day with Alt and the left or right arrow.");
    expect(spy.onEventMove).toHaveBeenCalledTimes(1);
  });

  it("moves only this occurrence of a repeating event, and says so", async () => {
    const spy = spies();
    render(<Week initial={range({ events: [event({ recurring: true })] })} spy={spy} />);
    act(() => planning().focus());
    press("ArrowRight", alt);
    await settled();
    expect(spy.onEventMove).toHaveBeenLastCalledWith("series-1", THU, 9);
    expect(said()).toBe(`Planning moved to ${spokenSlot(THU, 9, 10)}. Only this occurrence moved.`);
    expect(focused()).toBe(planning());
  });

  it("can't move, resize or delete a subscribed event, and says why", async () => {
    const spy = spies();
    render(<Week initial={range({ events: [] })} overlays={[overlay()]} spy={spy} />);
    const update = item(/^Company update, /);
    act(() => update.focus());
    for (const key of ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"]) {
      expect(press(key, alt)).toBe(false);
      await settled();
      expect(said()).toBe("Can't move Company update: Team calendar is a read-only calendar.");
    }
    press("ArrowDown", altShift);
    expect(said()).toBe("Can't resize Company update: Team calendar is a read-only calendar.");
    press("Delete");
    expect(said()).toBe("Can't delete Company update: Team calendar is a read-only calendar.");
    expect(screen.queryByRole("menu")).toBeNull();
    expect(focused()).toBe(update);
    expect(spy.onEventMove).not.toHaveBeenCalled();
  });

  it("says nothing and keeps the focus when the move failed", async () => {
    const spy = spies();
    render(<Week initial={range()} spy={spy} fails />);
    act(() => planning().focus());
    press("ArrowRight", alt);
    await settled();
    expect(spy.onEventMove).toHaveBeenCalledTimes(1);
    expect(said()).toBe("");
    expect(spy.onNavigate).not.toHaveBeenCalled();
    expect(focused()).toBe(planning());
  });

  it("changes its end with Shift, Alt and the up or down arrow, and with the keys of its handles", () => {
    const spy = spies();
    render(<Week initial={range()} spy={spy} />);
    act(() => planning().focus());
    expect(press("ArrowDown", altShift)).toBe(false);
    expect(spy.onEventResize).toHaveBeenLastCalledWith(expect.objectContaining({ series_id: "series-1" }), 15, "end");
    expect(said()).toBe(`Planning now ends at ${spokenTime(10.25)}.`);
    press("ArrowUp", altShift);
    expect(spy.onEventResize).toHaveBeenLastCalledWith(expect.anything(), -15, "end");
    expect(said()).toBe(`Planning now ends at ${spokenTime(9.75)}.`);

    const start = screen.getByRole("button", { name: "Resize Planning start in 15 minute steps" });
    fireEvent.keyDown(start, { key: "ArrowUp" });
    expect(spy.onEventResize).toHaveBeenLastCalledWith(expect.anything(), -15, "start");
    expect(said()).toBe(`Planning now starts at ${spokenTime(8.75)}.`);
    fireEvent.keyDown(screen.getByRole("button", { name: "Resize Planning end in 15 minute steps" }), {
      key: "ArrowDown",
    });
    expect(said()).toBe(`Planning now ends at ${spokenTime(10.25)}.`);
    // Any other key on a handle is left alone.
    expect(fireEvent.keyDown(start, { key: "ArrowLeft" })).toBe(true);
  });

  it("can't be made shorter than 15 minutes or end after the last hour", () => {
    const spy = spies();
    render(
      <Week
        initial={range({
          events: [
            event({ end_value: instant(WED, 9.25) }),
            event({
              series_id: "late",
              event_id: "late",
              title: "Late",
              start_value: instant(WED, CALENDAR_END_HOUR - 1),
              end_value: instant(WED, CALENDAR_END_HOUR),
            }),
          ],
        })}
        spy={spy}
      />,
    );
    act(() => item(/^Planning, /).focus());
    press("ArrowUp", altShift);
    expect(said()).toBe("Can't make Planning shorter than 15 minutes.");
    act(() => item(/^Late, /).focus());
    press("ArrowDown", altShift);
    expect(said()).toBe("Can't make Late end any later here.");
    fireEvent.keyDown(screen.getByRole("button", { name: "Resize Late end in 15 minute steps" }), { key: "ArrowDown" });
    expect(said()).toBe("Can't move the end of Late any further.");
    expect(spy.onEventResize).not.toHaveBeenCalled();
  });

  it("asks before deleting with Delete or Backspace, and leaves the focus in the event's cell", async () => {
    const spy = spies();
    render(<Week initial={range()} spy={spy} />);
    act(() => planning().focus());
    expect(press("Delete")).toBe(false);
    const menu = screen.getByRole("menu", { name: "Delete Planning?" });
    expect(focused()).toBe(within(menu).getByRole("menuitem", { name: "Delete" }));
    expect(spy.onEventDelete).not.toHaveBeenCalled();
    // Tab closes the question and goes back to the event.
    press("Tab");
    expect(screen.queryByRole("menu")).toBeNull();
    expect(focused()).toBe(planning());

    press("Backspace");
    fireEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name: "Delete" }));
    await settled();
    expect(spy.onEventDelete).toHaveBeenCalledWith("series-1");
    expect(screen.queryByRole("button", { name: /^Planning, / })).toBeNull();
    expect(focused()).toBe(cell(WED, 9));
    expect(said()).toBe("Planning deleted.");
  });

  it("deletes one occurrence of a repeating event and cancels a work session, saying which", async () => {
    const spy = spies();
    render(
      <Week
        initial={range({
          events: [
            event({ recurring: true }),
            event({
              series_id: "all",
              event_id: "all",
              title: "Offsite",
              all_day: true,
              start_value: WED,
              end_value: THU,
            }),
          ],
          work_sessions: [work()],
        })}
        spy={spy}
      />,
    );
    act(() => planning().focus());
    press("Delete");
    fireEvent.click(screen.getByRole("menuitem", { name: "Delete" }));
    await settled();
    expect(said()).toBe("Planning deleted. Only this occurrence was deleted.");

    act(() => item(/^Work session: Write tests, /).focus());
    press("Delete");
    fireEvent.click(screen.getByRole("menuitem", { name: "Delete" }));
    await settled();
    expect(spy.onSessionCancel).toHaveBeenCalledWith("session-1");
    expect(said()).toBe("Write tests deleted.");
    expect(focused()).toBe(cell(WED, 13));

    // An all-day item leaves the focus in the all-day row.
    act(() => item(/^Offsite, /).focus());
    press("Delete");
    fireEvent.click(screen.getByRole("menuitem", { name: "Delete" }));
    await settled();
    expect(focused()).toBe(cell(WED, null));
  });

  it("says nothing when the delete failed", async () => {
    const spy = spies();
    render(<Week initial={range()} spy={spy} fails />);
    act(() => planning().focus());
    press("Delete");
    fireEvent.click(screen.getByRole("menuitem", { name: "Delete" }));
    await settled();
    expect(spy.onEventDelete).toHaveBeenCalledTimes(1);
    expect(said()).toBe("");
  });

  it("goes back to its cell with Escape, and opens with Enter", () => {
    const spy = spies();
    render(
      <Week
        initial={range({
          events: [
            event(),
            event({
              series_id: "all",
              event_id: "all",
              title: "Offsite",
              all_day: true,
              start_value: WED,
              end_value: THU,
            }),
          ],
        })}
        spy={spy}
      />,
    );
    act(() => planning().focus());
    press("Enter");
    expect(spy.onEvent).toHaveBeenCalledWith("series-1", WED);
    expect(press("Escape")).toBe(false);
    expect(focused()).toBe(cell(WED, 9));
    act(() => item(/^Offsite, /).focus());
    press("Escape");
    expect(focused()).toBe(cell(WED, null));
    // Keys the item doesn't use, and keys pressed on something inside it, are left alone.
    act(() => planning().focus());
    expect(press("ArrowDown")).toBe(true);
    expect(press("ArrowDown", { shiftKey: true })).toBe(true);
    expect(press("ArrowDown", { altKey: true, metaKey: true })).toBe(true);
  });
});

describe("Month view from the keyboard", () => {
  const planning = () => item(/^Planning, /);

  it("is a grid of weeks with every day named in full and one day for Tab", () => {
    render(<Month initial={range()} spy={spies()} />);
    const grid = screen.getByRole("grid", { name: /^Calendar, .*2026$/ });
    const rows = within(grid).getAllByRole("row");
    // The weekday names, then the five weeks that touch October 2026.
    expect(rows).toHaveLength(6);
    expect(
      within(rows[0])
        .getAllByRole("columnheader")
        .map((header) => header.getAttribute("aria-label")),
    ).toEqual(weekOf(WED).map((day) => day.toLocaleDateString(undefined, { weekday: "long" })));
    expect(within(rows[1]).getAllByRole("gridcell")).toHaveLength(5);
    expect(tabStops("[role=gridcell]")).toEqual([monthCell(WED)]);
    expect(monthCell(WED).getAttribute("aria-label")).toBe(spokenDate(WED));
    expect(monthCell(WED).getAttribute("aria-current")).toBe("date");
    expect(monthCell(WED).getAttribute("aria-selected")).toBe("true");
    expect(monthCell(THU).getAttribute("aria-current")).toBeNull();
    expect(monthCell(THU).getAttribute("aria-selected")).toBe("false");
    // A day with items says how many; an empty one says nothing more.
    expect(document.getElementById(monthCell(WED).getAttribute("aria-describedby")!)?.textContent).toBe("1 item");
    expect(monthCell(THU).getAttribute("aria-describedby")).toBeNull();
  });

  it("moves the day with the arrows, Home and End", () => {
    render(<Month initial={range()} spy={spies()} />);
    act(() => monthCell(WED).focus());
    expect(press("ArrowRight")).toBe(false);
    expect(focused()).toBe(monthCell(THU));
    press("ArrowDown");
    expect(focused()).toBe(monthCell("2026-11-05"));
    press("ArrowUp");
    press("ArrowUp");
    expect(focused()).toBe(monthCell("2026-10-22"));
    press("Home");
    expect(focused()).toBe(monthCell("2026-10-19"));
    press("End");
    expect(focused()).toBe(monthCell("2026-10-23"));
    press("ArrowRight");
    expect(focused()).toBe(monthCell(MON));
    expect(tabStops("[role=gridcell]")).toEqual([monthCell(MON)]);
    expect(press("x")).toBe(true);
    expect(press("ArrowRight", alt)).toBe(true);
  });

  it("turns the page with Page Up and Page Down, follows the arrows off the grid, and comes back with T", () => {
    const spy = spies();
    render(<Month initial={range()} spy={spy} />);
    act(() => monthCell(WED).focus());
    press("PageDown");
    // 28 November 2026 is a Saturday: the Monday after it.
    expect(spy.onNavigate).toHaveBeenLastCalledWith("2026-11-30");
    expect(screen.getByRole("grid").getAttribute("aria-label")).toBe(
      `Calendar, ${new Date(2026, 10, 1).toLocaleDateString(undefined, { month: "long", year: "numeric" })}`,
    );
    expect(focused()).toBe(monthCell("2026-11-30"));
    press("PageUp");
    press("PageUp");
    expect(spy.onNavigate).toHaveBeenLastCalledWith("2026-09-30");
    expect(focused()).toBe(monthCell("2026-09-30"));
    // Up from the first week of the grid: the month before is shown.
    press("ArrowUp");
    press("ArrowUp");
    press("ArrowUp");
    press("ArrowUp");
    press("ArrowUp");
    expect(focused()).toBe(monthCell("2026-08-26"));
    press("t");
    expect(spy.onNavigate).toHaveBeenLastCalledWith(WED);
    expect(focused()).toBe(monthCell(WED));
  });

  it("opens the day with Enter or Space and starts an event on it with N", () => {
    const spy = spies();
    render(<Month initial={range()} spy={spy} />);
    act(() => monthCell(THU).focus());
    press("Enter");
    press(" ");
    expect(spy.onDay).toHaveBeenCalledTimes(2);
    expect(spy.onDay).toHaveBeenLastCalledWith(THU);
    press("n");
    press("N", { shiftKey: true });
    expect(spy.onCreate).toHaveBeenCalledTimes(2);
    expect(spy.onCreate).toHaveBeenLastCalledWith(THU);
  });

  it("lets Tab into the focused day's items, and Escape back to the day", () => {
    render(
      <Month
        initial={range({
          events: [
            event(),
            event({
              series_id: "series-2",
              event_id: "event-2",
              title: "Review",
              occurrence_key: THU,
              start_value: instant(THU, 9),
              end_value: instant(THU, 10),
            }),
          ],
        })}
        spy={spies()}
      />,
    );
    expect(planning().tabIndex).toBe(0);
    expect(item(/^Review, /).tabIndex).toBe(-1);
    expect(planning().getAttribute("aria-label")).toBe(`Planning, ${spokenSlot(WED, 9, 10)}`);
    act(() => monthCell(THU).focus());
    expect(planning().tabIndex).toBe(-1);
    expect(item(/^Review, /).tabIndex).toBe(0);
    act(() => item(/^Review, /).focus());
    expect(press("Escape")).toBe(false);
    expect(focused()).toBe(monthCell(THU));
  });

  it("moves an item by a day or a week with Alt and the arrows, keeping its time", async () => {
    const spy = spies();
    render(<Month initial={range()} spy={spy} />);
    act(() => planning().focus());
    press("ArrowRight", alt);
    await settled();
    expect(spy.onEventMove).toHaveBeenLastCalledWith("series-1", THU, null);
    expect(said()).toBe(`Planning moved to ${spokenSlot(THU, 9, 10)}.`);
    expect(focused()).toBe(planning());
    press("ArrowDown", alt);
    await settled();
    expect(spy.onEventMove).toHaveBeenLastCalledWith("series-1", "2026-11-05", null);
    expect(focused()).toBe(planning());
    press("ArrowUp", alt);
    await settled();
    press("ArrowLeft", alt);
    await settled();
    expect(spy.onEventMove).toHaveBeenLastCalledWith("series-1", WED, null);
    expect(said()).toBe(`Planning moved to ${spokenSlot(WED, 9, 10)}.`);
    expect(focused()).toBe(planning());
  });

  it("follows an item moved out of the month shown", async () => {
    const spy = spies();
    render(
      <Month
        initial={range({
          events: [event({ occurrence_key: MON, start_value: instant(MON, 9), end_value: instant(MON, 10) })],
        })}
        spy={spy}
      />,
    );
    act(() => planning().focus());
    // Up five weeks from 26 October: 21 September, which October's grid doesn't show.
    for (let week = 0; week < 5; week++) {
      press("ArrowUp", alt);
      await settled();
    }
    expect(spy.onEventMove).toHaveBeenLastCalledWith("series-1", "2026-09-21", null);
    expect(spy.onNavigate).toHaveBeenLastCalledWith("2026-09-21");
    expect(focused()).toBe(planning());
  });

  it("moves a work session too, and refuses a subscribed event", async () => {
    const spy = spies();
    render(<Month initial={range({ events: [], work_sessions: [work()] })} overlays={[overlay()]} spy={spy} />);
    act(() => item(/^Work session: Write tests, /).focus());
    press("ArrowLeft", alt);
    await settled();
    expect(spy.onSessionMove).toHaveBeenLastCalledWith("session-1", TUE, null);
    expect(said()).toBe(`Write tests moved to ${spokenSlot(TUE, 13, 14)}.`);
    expect(focused()).toBe(item(/^Work session: Write tests, /));

    act(() => item(/^Company update, /).focus());
    press("ArrowLeft", alt);
    await settled();
    expect(said()).toBe("Can't move Company update: Team calendar is a read-only calendar.");
    press("Backspace");
    expect(said()).toBe("Can't delete Company update: Team calendar is a read-only calendar.");
    expect(spy.onSessionMove).toHaveBeenCalledTimes(1);
  });

  it("says to open the item to change how long it lasts", () => {
    const spy = spies();
    render(<Month initial={range()} spy={spy} />);
    act(() => planning().focus());
    expect(press("ArrowDown", altShift)).toBe(false);
    expect(said()).toBe("Open Planning to change how long it lasts.");
    expect(spy.onEventMove).not.toHaveBeenCalled();
  });

  it("asks before deleting, then leaves the focus on the item's day", async () => {
    const spy = spies();
    render(<Month initial={range({ work_sessions: [work()] })} spy={spy} />);
    act(() => planning().focus());
    press("Delete");
    const menu = screen.getByRole("menu", { name: "Delete Planning?" });
    expect(focused()).toBe(within(menu).getByRole("menuitem", { name: "Delete" }));
    press("Tab");
    expect(screen.queryByRole("menu")).toBeNull();
    expect(focused()).toBe(planning());
    press("Backspace");
    fireEvent.click(screen.getByRole("menuitem", { name: "Delete" }));
    await settled();
    expect(spy.onEventDelete).toHaveBeenCalledWith("series-1");
    expect(focused()).toBe(monthCell(WED));
    expect(said()).toBe("Planning deleted.");

    act(() => item(/^Work session: Write tests, /).focus());
    press("Delete");
    fireEvent.click(screen.getByRole("menuitem", { name: "Delete" }));
    await settled();
    expect(spy.onSessionCancel).toHaveBeenCalledWith("session-1");
    expect(said()).toBe("Write tests deleted.");
  });
});
