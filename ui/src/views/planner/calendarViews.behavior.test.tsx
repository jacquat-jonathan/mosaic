// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  CalendarOverlayOccurrence,
  CalendarWorkSession,
  EventOccurrence,
  PlannerCalendarRange,
  PlannerWorkSession,
} from "../../ipc/types";
import { EVENT_DRAG, SESSION_DRAG } from "./calendarModel";
import { type EventMark, EventMarks } from "./eventMarks";
import { spokenDate } from "./calendarKeys";

// The fixtures are in UTC: draw them on a UTC clock wherever the tests run.
vi.mock("./zonedTime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./zonedTime")>()),
  viewerZone: () => "UTC",
}));
import { MonthView } from "./MonthView";
import { BOARD_TASK_DRAG, setBoardTaskDrag } from "./taskDrag";
import { TASK_DRAG } from "./UnscheduledTray";
import { WeekView } from "./WeekView";

const event = (overrides: Partial<EventOccurrence> = {}): EventOccurrence => ({
  event_id: "event-1",
  series_id: "series-1",
  occurrence_key: "2026-10-28",
  title: "Planning",
  description: "",
  location: "",
  meeting_url: null,
  participants: [],
  epic_id: null,
  color: null,
  all_day: false,
  start_value: "2026-10-28T09:00:00.000Z",
  end_value: "2026-10-28T10:00:00.000Z",
  timezone: "UTC",
  recurring: true,
  ...overrides,
});

const session = (overrides: Partial<PlannerWorkSession> = {}): PlannerWorkSession => ({
  id: "session-1",
  task_id: "task-1",
  all_day: false,
  start_value: "2026-10-28T09:30:00.000Z",
  end_value: "2026-10-28T11:00:00.000Z",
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
  source_name: "External",
  uid: "uid-1",
  title: "Read only",
  description: "",
  location: "",
  meeting_url: null,
  all_day: false,
  start_value: "2026-10-28T12:00:00.000Z",
  end_value: "2026-10-28T13:00:00.000Z",
  timezone: "UTC",
  occurrence_key: "2026-10-28",
  color: null,
  read_only: true,
  ...overrides,
});

const range = (): PlannerCalendarRange => ({
  from: "2026-10-27",
  to: "2026-10-29",
  events: [
    event(),
    event({ event_id: "event-2", series_id: "series-2", title: "Second", color: "#f00" }),
    event({
      event_id: "all-event",
      series_id: "all-series",
      occurrence_key: "2026-10-28",
      title: "All day",
      all_day: true,
      start_value: "2026-10-28",
      end_value: "2026-10-30",
    }),
  ],
  work_sessions: [
    work(),
    work({
      session: session({ id: "all-session", all_day: true, start_value: "2026-10-28", end_value: "2026-10-29" }),
      task_title: "All day work",
      task_status: "new",
      color: "#0a0",
    }),
  ],
  due_markers: [{ task_id: "due-1", title: "Due", date: "2026-10-28", status: "new", epic_id: null, color: null }],
  unscheduled_tasks: [],
  workload: [{ date: "2026-10-28", minutes: 90 }],
});

const transfer = () => ({
  values: new Map<string, string>(),
  effectAllowed: "",
  setData(type: string, value: string) {
    this.values.set(type, value);
  },
  getData(type: string) {
    return this.values.get(type) ?? "";
  },
});

beforeEach(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  Element.prototype.setPointerCapture = vi.fn();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("month calendar", () => {
  const props = () => ({
    days: [new Date("2026-09-30T12:00:00"), new Date("2026-10-28T12:00:00"), new Date("2026-10-29T12:00:00")],
    anchor: new Date("2026-10-01T12:00:00"),
    data: range(),
    overlays: [
      overlay(),
      overlay({
        uid: "all-overlay",
        title: "External all day",
        all_day: true,
        start_value: "2026-10-28",
        end_value: "2026-10-29",
      }),
    ],
    today: "2026-10-28",
    show: { events: true, sessions: true, due: true },
    onDay: vi.fn(),
    onEvent: vi.fn(),
    onSession: vi.fn(),
    onOverlay: vi.fn(),
    onEventMove: vi.fn(),
    onSessionMove: vi.fn(),
    onEventDelete: vi.fn(),
    onSessionDelete: vi.fn(),
  });

  it("draws subscribed events in their color with a feed mark", () => {
    const p = props();
    p.data = { ...range(), events: [], work_sessions: [], due_markers: [] };
    p.overlays = [overlay({ color: "#ff2968" })];
    render(<MonthView {...p} />);
    const item = screen.getByRole("button", { name: /^Read only, / });
    expect(item.className).toContain("read-only");
    expect(item.style.borderColor).toBe("rgb(255, 41, 104)");
    expect(item.querySelector("svg.planner-overlay-mark")?.getAttribute("aria-hidden")).toBe("true");
  });

  it("moves a timed item over several days only from its first day", () => {
    const p = props();
    p.data = {
      ...range(),
      events: [
        event({ title: "Conference", start_value: "2026-10-28T09:00:00.000Z", end_value: "2026-10-29T17:00:00.000Z" }),
      ],
      work_sessions: [],
      due_markers: [],
    };
    p.overlays = [];
    render(<MonthView {...p} />);
    const [first, later] = screen.getAllByRole("button", { name: /^Conference, / });
    expect(first.getAttribute("draggable")).toBe("true");
    expect(later.getAttribute("draggable")).toBe("false");
  });

  it("renders mixed entries, workload, overflow and all activation paths", () => {
    const p = props();
    render(<MonthView {...p} />);
    expect(screen.getByTitle("90 planned minutes").textContent).toBe("1.5h");
    expect(screen.getByText(/Due/)).toBeTruthy();
    expect(screen.getByText(/more/)).toBeTruthy();
    cleanup();
    p.data = { ...range(), events: [event()], work_sessions: [work()] };
    p.overlays = [overlay()];
    render(<MonthView {...p} />);
    const cells = screen.getAllByRole("gridcell");
    expect(cells[0].className).toContain("other-month");
    expect(cells[1].className).toContain("today");
    fireEvent.click(cells[1]);
    fireEvent.keyDown(cells[1], { key: "Enter" });
    fireEvent.keyDown(cells[1], { key: " " });
    fireEvent.keyDown(cells[1], { key: "Escape" });
    expect(p.onDay).toHaveBeenCalledTimes(3);

    fireEvent.click(screen.getByRole("button", { name: /^Planning, / }));
    fireEvent.click(screen.getByRole("button", { name: /^Read only, / }));
    const sessionChip = screen.getByRole("button", { name: /Write tests/ });
    fireEvent.click(sessionChip);
    fireEvent.keyDown(sessionChip, { key: "Enter" });
    fireEvent.keyDown(sessionChip, { key: " " });
    fireEvent.keyDown(sessionChip, { key: "Escape" });
    expect(p.onEvent).toHaveBeenCalledWith("series-1", "2026-10-28");
    expect(p.onOverlay).toHaveBeenCalled();
    expect(p.onSession).toHaveBeenCalledTimes(3);
  });

  it("drags events and sessions, ignores malformed drops and deletes from context menus", async () => {
    const p = props();
    p.data = { ...range(), events: [event()], work_sessions: [work()] };
    p.overlays = [overlay()];
    render(<MonthView {...p} />);
    const cells = screen.getAllByRole("gridcell");
    const eventButton = screen.getByRole("button", { name: /^Planning, / });
    const eventTransfer = transfer();
    fireEvent.dragStart(eventButton, { dataTransfer: eventTransfer });
    fireEvent.dragOver(cells[2], { dataTransfer: eventTransfer });
    expect(document.querySelector(".planner-month-drop-preview")).toBeTruthy();
    fireEvent.drop(cells[2], { dataTransfer: eventTransfer });
    expect(p.onEventMove).toHaveBeenCalledWith(expect.objectContaining({ series_id: "series-1" }), "2026-10-29");
    fireEvent.dragEnd(eventButton, { dataTransfer: eventTransfer });

    const sessionChip = screen.getByRole("button", { name: /Write tests/ });
    const sessionTransfer = transfer();
    fireEvent.dragStart(sessionChip, { dataTransfer: sessionTransfer });
    fireEvent.drop(cells[2], { dataTransfer: sessionTransfer });
    expect(p.onSessionMove).toHaveBeenCalledWith(expect.objectContaining({ id: "session-1" }), "2026-10-29");
    fireEvent.dragEnd(sessionChip, { dataTransfer: sessionTransfer });

    const bad = transfer();
    bad.setData(EVENT_DRAG, "not json");
    fireEvent.drop(cells[2], { dataTransfer: bad });
    bad.values.set(EVENT_DRAG, JSON.stringify({ seriesId: "missing", occurrenceKey: "missing" }));
    fireEvent.drop(cells[2], { dataTransfer: bad });

    fireEvent.contextMenu(eventButton, { clientX: 10, clientY: 20 });
    fireEvent.click(screen.getByRole("menuitem", { name: "Delete" }));
    expect(p.onEventDelete).toHaveBeenCalled();
    fireEvent.contextMenu(sessionChip, { clientX: 10, clientY: 20 });
    fireEvent.click(screen.getByRole("menuitem", { name: "Delete" }));
    expect(p.onSessionDelete).toHaveBeenCalled();
    fireEvent.contextMenu(sessionChip);
    fireEvent.click(screen.getByRole("menu"));
    window.dispatchEvent(new Event("blur"));
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
  });

  it("hides optional internal event, session and due layers", () => {
    const p = props();
    const { rerender } = render(<MonthView {...p} show={{ events: false, sessions: false, due: false }} />);
    expect(screen.queryByText("Planning")).toBeNull();
    expect(screen.queryByText(/Write tests/)).toBeNull();
    expect(screen.queryByText("Due")).toBeNull();
    rerender(<MonthView {...p} overlays={[]} data={{ ...range(), workload: [] }} />);
  });
});

describe("week calendar", () => {
  const props = () => ({
    days: [new Date("2026-10-28T12:00:00"), new Date("2026-10-29T12:00:00")],
    data: range(),
    overlays: [
      overlay(),
      overlay({
        uid: "all-overlay",
        title: "External all day",
        all_day: true,
        start_value: "2026-10-28",
        end_value: "2026-10-29",
      }),
    ],
    today: "2026-10-28",
    show: { events: true, sessions: true, due: true },
    selectedRange: { day: "2026-10-28", startHour: 8, endHour: 10 },
    onEvent: vi.fn(),
    onSession: vi.fn(),
    onOverlay: vi.fn(),
    onEmptyRange: vi.fn(),
    onTaskDrop: vi.fn(),
    onSessionMove: vi.fn(),
    onEventMove: vi.fn(),
    onEventResize: vi.fn(),
    onSessionResize: vi.fn(),
    onEventDelete: vi.fn(),
    onSessionCancel: vi.fn(),
  });

  it("draws subscribed events in their color with a feed mark", () => {
    const p = props();
    p.data = { ...range(), events: [], work_sessions: [], due_markers: [] };
    p.overlays = [
      overlay({ color: "#40e0d0" }),
      overlay({
        uid: "all-overlay",
        title: "External all day",
        all_day: true,
        start_value: "2026-10-28",
        end_value: "2026-10-29",
        color: "#ff2968",
      }),
    ];
    render(<WeekView {...p} />);
    const timed = screen.getByRole("button", { name: /^Read only, / });
    expect(timed.className).toContain("overlay");
    expect(timed.style.getPropertyValue("--item-color")).toBe("#40e0d0");
    expect(timed.querySelector("svg.planner-overlay-mark")).toBeTruthy();
    const allDay = screen.getByRole("button", { name: /^External all day, / });
    expect(allDay.style.borderColor).toBe("rgb(255, 41, 104)");
    expect(allDay.querySelector("svg.planner-overlay-mark")).toBeTruthy();
  });

  it("points at items outside the visible hours instead of dropping them", () => {
    const p = props();
    p.data = {
      ...range(),
      events: [
        event({
          series_id: "flight",
          title: "Flight",
          start_value: "2026-10-28T04:00:00.000Z",
          end_value: "2026-10-28T04:45:00.000Z",
        }),
        event({
          series_id: "late",
          title: "Late call",
          start_value: "2026-10-28T23:15:00.000Z",
          end_value: "2026-10-28T23:45:00.000Z",
        }),
      ],
      work_sessions: [],
      due_markers: [],
    };
    p.overlays = [];
    render(<WeekView {...p} />);
    fireEvent.click(screen.getByRole("button", { name: /^Flight at .*outside the visible hours$/ }));
    expect(p.onEvent).toHaveBeenCalledWith("flight", "2026-10-28");
    fireEvent.click(screen.getByRole("button", { name: /^Late call at .*outside the visible hours$/ }));
    expect(p.onEvent).toHaveBeenCalledWith("late", "2026-10-28");
  });

  it("only moves or resizes a midnight-crossing item from its real start and end", () => {
    const p = props();
    p.data = {
      ...range(),
      events: [
        event({
          series_id: "night",
          title: "Night shift",
          start_value: "2026-10-28T20:00:00.000Z",
          end_value: "2026-10-29T07:00:00.000Z",
        }),
      ],
      work_sessions: [],
      due_markers: [],
    };
    p.overlays = [];
    render(<WeekView {...p} />);
    const [first, second] = screen.getAllByRole("button", { name: /^Night shift, / });
    expect(first.getAttribute("draggable")).toBe("true");
    expect(second.getAttribute("draggable")).toBe("false");
    const handles = (item: HTMLElement) =>
      [...item.querySelectorAll(".planner-resize-handle")].map((handle) =>
        handle.className.replace("planner-resize-handle ", ""),
      );
    expect(handles(first)).toEqual(["resize-start"]);
    expect(handles(second)).toEqual(["resize-end"]);
  });

  it("places the current-time line across the visible week and advances it on the minute", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-10-28T09:07:30"));
      const { container, unmount } = render(<WeekView {...props()} />);
      const line = () => container.querySelector<HTMLElement>(".planner-now-line")!;
      expect(container.querySelectorAll(".planner-now-line")).toHaveLength(1);
      expect(line().parentElement).toBe(container.querySelector(".planner-time-scroll"));
      expect(parseFloat(line().style.top)).toBeCloseTo((4 + 7 / 60) * 40);
      const firstLabel = screen.getByLabelText(/^Current time/).textContent;
      act(() => vi.advanceTimersByTime(30000));
      expect(parseFloat(line().style.top)).toBeCloseTo((4 + 8 / 60) * 40);
      expect(screen.getByLabelText(/^Current time/).textContent).not.toBe(firstLabel);
      unmount();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("refreshes on focus and hides the line outside the visible dates or hours", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-10-28T22:59:00"));
      const { container } = render(<WeekView {...props()} />);
      expect(container.querySelector(".planner-now-line")).toBeTruthy();
      act(() => vi.advanceTimersByTime(60000));
      expect(container.querySelector(".planner-now-line")).toBeNull();
      expect(screen.queryByLabelText(/^Current time/)).toBeNull();
      act(() => {
        vi.setSystemTime(new Date("2026-10-29T10:00:00"));
        window.dispatchEvent(new Event("focus"));
      });
      expect(container.querySelector(".planner-now-line")).toBeTruthy();
      act(() => {
        vi.setSystemTime(new Date("2026-10-30T10:00:00"));
        window.dispatchEvent(new Event("focus"));
      });
      expect(container.querySelector(".planner-now-line")).toBeNull();
    } finally {
      cleanup();
      vi.useRealTimers();
    }
  });

  it("renders all-day and timed kinds and activates cards with mouse and keyboard", () => {
    const p = props();
    render(<WeekView {...p} />);
    expect(screen.getByText(/Due/)).toBeTruthy();
    expect(screen.getAllByText("All day").length).toBeGreaterThan(0);
    const planning = screen.getByText("Planning").closest("[role=button]")!;
    fireEvent.click(planning);
    fireEvent.keyDown(planning, { key: "Enter" });
    fireEvent.keyDown(planning, { key: " " });
    fireEvent.keyDown(planning, { key: "Escape" });
    const external = screen.getByText("Read only").closest("button")!;
    fireEvent.click(external);
    const timedSession = screen.getByText(/90 min/).closest("[role=button]")!;
    fireEvent.click(timedSession);
    fireEvent.keyDown(timedSession, { key: "Enter" });
    fireEvent.keyDown(timedSession, { key: " " });
    expect(p.onEvent).toHaveBeenCalledTimes(3);
    expect(p.onOverlay).toHaveBeenCalled();
    expect(p.onSession).toHaveBeenCalledTimes(3);
  });

  it("selects empty ranges, handles all drop formats and displays previews", () => {
    const p = props();
    render(<WeekView {...p} />);
    const hours = screen.getAllByLabelText(new RegExp(`^Create event ${spokenDate("2026-10-28")} `));
    const first = hours[0];
    const second = hours[1];
    fireEvent.mouseDown(first, { button: 0 });
    fireEvent.mouseEnter(second, { buttons: 1 });
    fireEvent.mouseUp(second);
    expect(p.onEmptyRange).toHaveBeenCalled();
    fireEvent.mouseDown(first, { button: 1 });
    fireEvent.mouseUp(first);

    const allDayCells = document.querySelectorAll(".planner-all-day-cell");
    const taskTransfer = transfer();
    taskTransfer.setData(TASK_DRAG, "task-1");
    fireEvent.dragOver(allDayCells[1], { dataTransfer: taskTransfer });
    expect(document.querySelector(".planner-all-day-drop-preview")).toBeTruthy();
    fireEvent.drop(allDayCells[1], { dataTransfer: taskTransfer });
    expect(p.onTaskDrop).toHaveBeenCalledWith("task-1", "2026-10-29", null);

    const timeDay = document.querySelectorAll(".planner-time-day")[1];
    Object.defineProperty(timeDay, "getBoundingClientRect", { value: () => new DOMRect(0, 0, 100, 600) });
    const sessionTransfer = transfer();
    sessionTransfer.setData(SESSION_DRAG, "session-1");
    fireEvent.dragOver(timeDay, { dataTransfer: sessionTransfer, clientY: 40 });
    fireEvent.drop(timeDay, { dataTransfer: sessionTransfer, clientY: 40 });
    expect(p.onSessionMove).toHaveBeenCalled();
    const eventTransfer = transfer();
    eventTransfer.setData(EVENT_DRAG, JSON.stringify({ seriesId: "series-1", occurrenceKey: "2026-10-28" }));
    fireEvent.drop(timeDay, { dataTransfer: eventTransfer, clientY: 900 });
    expect(p.onEventMove).toHaveBeenCalled();
    eventTransfer.values.set(EVENT_DRAG, "bad");
    fireEvent.drop(timeDay, { dataTransfer: eventTransfer, clientY: -100 });
    window.dispatchEvent(new Event("dragend"));
  });

  it("drags cards, opens context menus and resizes events and sessions in keyboard steps", () => {
    const p = props();
    render(<WeekView {...p} />);
    const planning = screen.getByText("Planning").closest("[role=button]")!;
    const eventTransfer = transfer();
    fireEvent.dragStart(planning, { dataTransfer: eventTransfer });
    expect(eventTransfer.values.get(EVENT_DRAG)).toContain("series-1");
    fireEvent.contextMenu(planning, { clientX: 4, clientY: 5 });
    fireEvent.click(screen.getByRole("menuitem", { name: "Delete" }));
    expect(p.onEventDelete).toHaveBeenCalled();

    const eventResize = screen.getByLabelText(/Resize Planning end/);
    fireEvent.keyDown(eventResize, { key: "ArrowUp" });
    fireEvent.keyDown(eventResize, { key: "ArrowDown" });
    fireEvent.keyDown(eventResize, { key: "Enter" });
    expect(p.onEvent).not.toHaveBeenCalled();
    expect(p.onEventResize).toHaveBeenCalledWith(expect.anything(), -15, "end");
    expect(p.onEventResize).toHaveBeenCalledWith(expect.anything(), 15, "end");

    const timedSession = screen.getByText(/90 min/).closest("[role=button]")!;
    const sessionTransfer = transfer();
    fireEvent.dragStart(timedSession, { dataTransfer: sessionTransfer });
    expect(sessionTransfer.values.get(SESSION_DRAG)).toBe("session-1");
    fireEvent.contextMenu(timedSession);
    fireEvent.click(screen.getByRole("menuitem", { name: "Delete" }));
    expect(p.onSessionCancel).toHaveBeenCalled();
    const sessionResize = screen.getByLabelText(/Resize Write tests end/);
    fireEvent.keyDown(sessionResize, { key: "ArrowDown" });
    fireEvent.keyDown(sessionResize, { key: "Enter" });
    expect(p.onSession).not.toHaveBeenCalled();
    expect(p.onSessionResize).toHaveBeenCalledWith(expect.anything(), 15, "end");
    window.dispatchEvent(new Event("click"));
    window.dispatchEvent(new Event("blur"));
  });

  it("never shrinks a session past the visible hours, and a press on a resize handle never moves it", () => {
    const p = props();
    p.data = {
      ...range(),
      events: [],
      due_markers: [],
      work_sessions: [
        work({ session: session({ start_value: "2026-10-28T22:00:00.000Z", end_value: "2026-10-28T23:30:00.000Z" }) }),
      ],
    };
    render(<WeekView {...p} />);
    const endHandle = screen.getByLabelText(/Resize Write tests end/),
      block = endHandle.closest<HTMLElement>(".planner-timed-item")!;
    fireEvent.keyDown(endHandle, { key: "ArrowDown" });
    expect(p.onSessionResize).not.toHaveBeenCalled();
    fireEvent.keyDown(endHandle, { key: "ArrowUp" });
    expect(p.onSessionResize).toHaveBeenCalledWith(expect.anything(), -15, "end");

    // Browsers cancel the pointer when a native drag begins, before dragstart reaches the block.
    fireEvent.pointerDown(endHandle, { button: 0, clientY: 10 });
    fireEvent.pointerCancel(endHandle);
    const fromHandle = transfer();
    expect(fireEvent.dragStart(block, { dataTransfer: fromHandle })).toBe(false);
    expect(fromHandle.values.get(SESSION_DRAG)).toBeUndefined();

    fireEvent.pointerDown(block, { button: 0 });
    const fromBody = transfer();
    fireEvent.dragStart(block, { dataTransfer: fromBody });
    expect(fromBody.values.get(SESSION_DRAG)).toBe("session-1");
  });

  it("covers disabled layers and selected-range clearing", () => {
    const p = props();
    const { rerender } = render(
      <WeekView {...p} show={{ events: false, sessions: false, due: false }} selectedRange={null} />,
    );
    expect(screen.queryByText("Planning")).toBeNull();
    expect(screen.queryByText(/Write tests/)).toBeNull();
    rerender(<WeekView {...p} selectedRange={{ day: "2026-10-28", startHour: 9, endHour: 10 }} />);
    fireEvent.mouseDown(document.body);
    window.dispatchEvent(new Event("mouseup"));
  });
  it("creates an event from a keyboard-activated empty time slot", () => {
    const p = props();
    render(<WeekView {...p} />);
    fireEvent.click(screen.getAllByRole("button", { name: /^Create event/ })[0], { detail: 0 });
    expect(p.onEmptyRange).toHaveBeenCalledTimes(1);
  });
});

describe("events whose change the calendar service can't take", () => {
  const marks = (seriesId: string): EventMark | null =>
    seriesId === "series-1" || seriesId === "all-series"
      ? { unsent: "it has too many participants", fixed: null }
      : null;
  const handlers = {
    onEvent: vi.fn(),
    onSession: vi.fn(),
    onOverlay: vi.fn(),
    onEventMove: vi.fn(),
    onSessionMove: vi.fn(),
    onEventDelete: vi.fn(),
  };
  const notSent = ". Not sent: the calendar service can't take this change";

  it("carry a mark and say so in their names in Week and Month view, and no other event does", () => {
    render(
      <EventMarks.Provider value={marks}>
        <WeekView
          {...handlers}
          days={[new Date("2026-10-28T12:00:00")]}
          data={range()}
          overlays={[]}
          show={{ events: true, sessions: true, due: true }}
          selectedRange={null}
          onEmptyRange={vi.fn()}
          onTaskDrop={vi.fn()}
          onEventResize={vi.fn()}
          onSessionResize={vi.fn()}
          onSessionCancel={vi.fn()}
        />
      </EventMarks.Provider>,
    );
    const marked = screen.getAllByRole("button", { name: new RegExp(`${notSent}$`) });
    expect(marked.map((item) => item.getAttribute("aria-label")?.split(",")[0])).toEqual(["All day", "Planning"]);
    for (const item of marked) expect(item.querySelector("svg.planner-unsent-mark")).toBeTruthy();
    const second = screen.getByRole("button", { name: /^Second, / });
    expect(second.querySelector("svg.planner-unsent-mark")).toBeNull();
    cleanup();

    render(
      <EventMarks.Provider value={marks}>
        <MonthView
          {...handlers}
          days={[new Date("2026-10-28T12:00:00")]}
          anchor={new Date("2026-10-01T12:00:00")}
          data={range()}
          overlays={[]}
          today="2026-10-28"
          show={{ events: true, sessions: true, due: true }}
          onDay={vi.fn()}
          onTaskDrop={vi.fn()}
          onSessionDelete={vi.fn()}
        />
      </EventMarks.Provider>,
    );
    const inMonth = screen.getAllByRole("button", { name: new RegExp(`${notSent}$`) });
    expect(inMonth.length).toBe(2);
    expect(inMonth[0].querySelector("svg.planner-unsent-mark")?.getAttribute("aria-hidden")).toBe("true");
    // Outside the calendar view nothing is marked.
    cleanup();
    render(
      <MonthView
        {...handlers}
        days={[new Date("2026-10-28T12:00:00")]}
        anchor={new Date("2026-10-01T12:00:00")}
        data={range()}
        overlays={[]}
        today="2026-10-28"
        show={{ events: true, sessions: true, due: true }}
        onDay={vi.fn()}
        onTaskDrop={vi.fn()}
        onSessionDelete={vi.fn()}
      />,
    );
    expect(screen.queryAllByRole("button", { name: new RegExp(`${notSent}$`) })).toEqual([]);
  });
});

describe("read-only synced events in Week view", () => {
  const week = (marks: (seriesId: string) => EventMark | null, events: EventOccurrence[]) =>
    render(
      <EventMarks.Provider value={marks}>
        <WeekView
          days={[new Date("2026-10-28T12:00:00")]}
          data={{ ...range(), events, work_sessions: [], due_markers: [] }}
          overlays={[]}
          show={{ events: true, sessions: true, due: true }}
          selectedRange={null}
          onEvent={vi.fn()}
          onSession={vi.fn()}
          onOverlay={vi.fn()}
          onEmptyRange={vi.fn()}
          onTaskDrop={vi.fn()}
          onSessionMove={vi.fn()}
          onEventMove={vi.fn()}
          onEventResize={vi.fn()}
          onSessionResize={vi.fn()}
          onEventDelete={vi.fn()}
          onSessionCancel={vi.fn()}
        />
      </EventMarks.Provider>,
    );
  const handles = (title: string) =>
    screen.queryAllByRole("button", { name: new RegExp(`^Resize ${title} (start|end) in 15 minute steps$`) });

  it("offer no resize handle where the planner would refuse the change, and keep them elsewhere", () => {
    const fixed: Record<string, EventMark["fixed"]> = {
      locked: "all",
      "times-single": "series",
      "times-series": "series",
    };
    week(
      (seriesId) => (fixed[seriesId] ? { unsent: null, fixed: fixed[seriesId] } : null),
      [
        event({ event_id: "e1", series_id: "locked", title: "Locked" }),
        // A series whose times are fixed: one of its occurrences moves, the event itself doesn't.
        event({
          event_id: "e2",
          series_id: "times-series",
          title: "Occurrence",
          start_value: "2026-10-28T11:00:00.000Z",
          end_value: "2026-10-28T12:00:00.000Z",
        }),
        event({
          event_id: "e3",
          series_id: "times-single",
          title: "Single",
          recurring: false,
          start_value: "2026-10-28T13:00:00.000Z",
          end_value: "2026-10-28T14:00:00.000Z",
        }),
        event({
          event_id: "e4",
          series_id: "free",
          title: "Free",
          start_value: "2026-10-28T15:00:00.000Z",
          end_value: "2026-10-28T16:00:00.000Z",
        }),
      ],
    );
    expect(handles("Locked")).toEqual([]);
    expect(handles("Single")).toEqual([]);
    expect(handles("Occurrence")).toHaveLength(2);
    expect(handles("Free")).toHaveLength(2);
    // The event itself is still there to open, and says nothing it isn't.
    expect(screen.getByRole("button", { name: /^Locked, / }).getAttribute("aria-label")).not.toMatch(/Not sent/);
  });
});

describe("a Board card dragged into the calendar", () => {
  const boardTransfer = () => {
    const data = transfer();
    data.setData(BOARD_TASK_DRAG, "task-1");
    return Object.assign(data, { types: [BOARD_TASK_DRAG], dropEffect: "" });
  };
  afterEach(() => setBoardTaskDrag(null));

  it("becomes an all-day session on the month day it is dropped on", () => {
    const onTaskDrop = vi.fn();
    setBoardTaskDrag({ label: "Write tests", color: "#123456", grabOffsetPx: 0, durationHours: 2 });
    render(
      <MonthView
        days={[new Date("2026-10-28T12:00:00"), new Date("2026-10-29T12:00:00")]}
        anchor={new Date("2026-10-01T12:00:00")}
        data={range()}
        overlays={[]}
        today="2026-10-28"
        show={{ events: true, sessions: true, due: true }}
        onDay={vi.fn()}
        onEvent={vi.fn()}
        onSession={vi.fn()}
        onOverlay={vi.fn()}
        onEventMove={vi.fn()}
        onSessionMove={vi.fn()}
        onEventDelete={vi.fn()}
        onSessionDelete={vi.fn()}
        onTaskDrop={onTaskDrop}
      />,
    );
    const cell = screen.getAllByRole("gridcell")[1],
      data = boardTransfer();
    fireEvent.dragOver(cell, { dataTransfer: data });
    expect(data.dropEffect).toBe("copy");
    expect(document.querySelector(".planner-month-drop-preview")?.textContent).toContain("◷ Write tests");
    // Only the task's title is the person's text; the pseudo-locale check reads the rest.
    expect(document.querySelector(".planner-month-drop-preview [data-user-content]")?.textContent).toBe("Write tests");
    fireEvent.drop(cell, { dataTransfer: data });
    expect(onTaskDrop).toHaveBeenCalledWith("task-1", "2026-10-29");
    window.dispatchEvent(new Event("dragend"));
    expect(document.querySelector(".planner-month-drop-preview")).toBeNull();
  });

  it("is a work session in the month's preview when its title isn't known, as interface text", () => {
    render(
      <MonthView
        days={[new Date("2026-10-28T12:00:00"), new Date("2026-10-29T12:00:00")]}
        anchor={new Date("2026-10-01T12:00:00")}
        data={range()}
        overlays={[]}
        today="2026-10-28"
        show={{ events: true, sessions: true, due: true }}
        onDay={vi.fn()}
        onEvent={vi.fn()}
        onSession={vi.fn()}
        onOverlay={vi.fn()}
        onEventMove={vi.fn()}
        onSessionMove={vi.fn()}
        onEventDelete={vi.fn()}
        onSessionDelete={vi.fn()}
        onTaskDrop={vi.fn()}
      />,
    );
    fireEvent.dragOver(screen.getAllByRole("gridcell")[1], { dataTransfer: boardTransfer() });
    const preview = document.querySelector(".planner-month-drop-preview");
    expect(preview?.textContent).toBe("↳ ◷ Work session");
    expect(preview?.querySelector("[data-user-content]")).toBeNull();
  });

  it("becomes a session at the hour it is dropped on in Week view, drawn as long as its estimate", () => {
    const onTaskDrop = vi.fn();
    setBoardTaskDrag({ label: "Write tests", color: "#123456", grabOffsetPx: 0, durationHours: 2 });
    render(
      <WeekView
        days={[new Date("2026-10-28T12:00:00"), new Date("2026-10-29T12:00:00")]}
        data={range()}
        overlays={[]}
        show={{ events: true, sessions: true, due: true }}
        selectedRange={null}
        onEvent={vi.fn()}
        onSession={vi.fn()}
        onOverlay={vi.fn()}
        onEmptyRange={vi.fn()}
        onTaskDrop={onTaskDrop}
        onSessionMove={vi.fn()}
        onEventMove={vi.fn()}
        onEventResize={vi.fn()}
        onSessionResize={vi.fn()}
        onEventDelete={vi.fn()}
        onSessionCancel={vi.fn()}
      />,
    );
    const timeDay = document.querySelectorAll(".planner-time-day")[1];
    Object.defineProperty(timeDay, "getBoundingClientRect", { value: () => new DOMRect(0, 0, 100, 600) });
    const data = boardTransfer();
    fireEvent.dragOver(timeDay, { dataTransfer: data, clientY: 0 });
    expect(data.dropEffect).toBe("copy");
    expect(document.body.textContent).toContain("Write tests");
    fireEvent.drop(timeDay, { dataTransfer: data, clientY: 0 });
    expect(onTaskDrop).toHaveBeenCalledWith("task-1", "2026-10-29", expect.any(Number));
  });
});
