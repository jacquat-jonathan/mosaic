// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type {
  CalendarOverlayOccurrence,
  EventOccurrence,
  IcalImportPreview,
  PlannerCalendarRange,
  PlannerEvent,
  PlannerTask,
  PlannerWorkSession,
} from "../../ipc/types";
import { api } from "../../ipc/api";
import { calendarSync, type SyncCalendarView, type SyncEventView, type SyncOverview } from "../../ipc/calendarSync";
import { useUi } from "../../state/ui";
import { useSettings } from "../../state/settings";
import { useVault } from "../../state/vault";

const childProps = vi.hoisted(() => ({
  month: null as object | null,
  week: null as object | null,
  eventEditor: null as object | null,
  sessionEditor: null as object | null,
  overlay: null as object | null,
  importWizard: null as object | null,
  sources: null as object | null,
  archives: null as object | null,
  tray: null as object | null,
}));

vi.mock("./MonthView", () => ({
  MonthView: (props: object) => {
    childProps.month = props;
    return <div data-testid="month-view" />;
  },
}));
vi.mock("./WeekView", () => ({
  WeekView: (props: object) => {
    childProps.week = props;
    return <div data-testid="week-view" />;
  },
}));
vi.mock("./EventEditor", () => ({
  EventEditor: (props: object) => {
    childProps.eventEditor = props;
    return <div data-testid="event-editor" />;
  },
}));
vi.mock("./WorkSessionEditor", () => ({
  WorkSessionEditor: (props: object) => {
    childProps.sessionEditor = props;
    return <div data-testid="session-editor" />;
  },
}));
vi.mock("./OverlayDetails", () => ({
  OverlayDetails: (props: object) => {
    childProps.overlay = props;
    return <div data-testid="overlay-details" />;
  },
}));
vi.mock("./IcalImportWizard", () => ({
  IcalImportWizard: (props: object) => {
    childProps.importWizard = props;
    return <div data-testid="import-wizard" />;
  },
}));
vi.mock("./CalendarSourcesDialog", () => ({
  CalendarSourcesDialog: (props: object) => {
    childProps.sources = props;
    return <div data-testid="sources-dialog" />;
  },
}));
vi.mock("./EventArchiveDialog", () => ({
  EventArchiveDialog: (props: object) => {
    childProps.archives = props;
    return <div data-testid="archives-dialog" />;
  },
}));
vi.mock("./UnscheduledTray", () => ({
  UnscheduledTray: (props: object) => {
    childProps.tray = props;
    return <div data-testid="unscheduled-tray" />;
  },
}));

import { CalendarView } from "./CalendarView";
import { PLANNER_ANNOUNCER_ID } from "./plannerAnnouncer";

const invoke = (props: object | null, name: string, ...args: unknown[]) => {
  const callback = (props as Record<string, (...values: unknown[]) => unknown>)[name];
  return callback(...args);
};

const event = (overrides: Partial<EventOccurrence> = {}): EventOccurrence => ({
  event_id: "event-1",
  series_id: "series-1",
  occurrence_key: "2026-10-28",
  title: "Planning",
  description: "Discuss",
  location: "Room",
  meeting_url: null,
  participants: ["Sam"],
  epic_id: null,
  color: "#123456",
  all_day: false,
  start_value: "2026-10-28T09:00:00.000Z",
  end_value: "2026-10-28T10:00:00.000Z",
  timezone: "UTC",
  recurring: false,
  ...overrides,
});

const series = (id = "series-1", overrides: Partial<PlannerEvent> = {}): PlannerEvent => ({
  id,
  series_id: null,
  title: "Planning",
  description: "Discuss",
  location: "Room",
  meeting_url: null,
  participants: ["Sam"],
  epic_id: null,
  color: "#123456",
  all_day: false,
  start_value: "2026-10-28T09:00:00.000Z",
  end_value: "2026-10-28T10:00:00.000Z",
  timezone: "UTC",
  recurrence_rule: null,
  revision: 1,
  created_at: "2026-10-01T00:00:00.000Z",
  updated_at: "2026-10-01T00:00:00.000Z",
  archived_at: null,
  trashed_at: null,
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

const task: PlannerTask = {
  id: "task-1",
  epic_id: null,
  parent_id: null,
  title: "Write tests",
  description: "",
  status: "new",
  due_date: null,
  estimate_minutes: 60,
  position: 1024,
  revision: 1,
  created_at: "2026-10-01T00:00:00.000Z",
  updated_at: "2026-10-01T00:00:00.000Z",
  completed_at: null,
  archived_at: null,
  trashed_at: null,
  remind_at: null,
  blocked_by: [],
  recurrence_rule: null,
  repeated_as: null,
};

const external: CalendarOverlayOccurrence = {
  source_id: "source-1",
  source_name: "External",
  uid: "uid-1",
  title: "External meeting",
  description: "Imported",
  location: "Elsewhere",
  meeting_url: null,
  all_day: false,
  start_value: "2026-10-28T12:00:00.000Z",
  end_value: "2026-10-28T13:00:00.000Z",
  timezone: "UTC",
  occurrence_key: "2026-10-28",
  color: "#abcdef",
  read_only: true,
};

const calendarRange: PlannerCalendarRange = {
  from: "2026-10-01",
  to: "2026-10-31",
  events: [
    event(),
    event({ event_id: "recurring", series_id: "series-recurring", recurring: true }),
    event({
      event_id: "all-day",
      series_id: "series-all-day",
      all_day: true,
      start_value: "2026-10-28",
      end_value: "2026-10-30",
    }),
  ],
  work_sessions: [
    { session: session(), task_title: task.title, task_status: task.status, epic_id: null, color: null },
    {
      session: session({ id: "all-session", all_day: true, start_value: "2026-10-28", end_value: "2026-10-30" }),
      task_title: "All day",
      task_status: "new",
      epic_id: null,
      color: null,
    },
  ],
  due_markers: [],
  unscheduled_tasks: [task],
  workload: [],
};

const icalPreview: IcalImportPreview = {
  planner_revision: 1,
  source_kind: "ics-file",
  candidates: [],
  duplicates: 0,
};

beforeEach(() => {
  localStorage.clear();
  childProps.month = null;
  childProps.week = null;
  useVault.setState({ vault: { root: "/vault", name: "Vault" } });
  useSettings.setState({ weekStart: "monday" });
  vi.stubGlobal("URL", { createObjectURL: vi.fn(() => "blob:calendar"), revokeObjectURL: vi.fn() });
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
  vi.spyOn(api, "plannerCalendarRange").mockResolvedValue(calendarRange);
  vi.spyOn(api, "calendarOverlayRange").mockResolvedValue({
    subscriptions: [
      {
        id: "sub-1",
        name: "Team",
        color: "#f00",
        source_color: null,
        visible: true,
        refresh_minutes: 15,
        last_success: null,
        last_error: null,
        has_cache: true,
      },
    ],
    occurrences: [external],
  });
  vi.spyOn(api, "plannerEpics").mockResolvedValue([]);
  vi.spyOn(api, "plannerEvents").mockResolvedValue([
    series(),
    series("series-recurring", { recurrence_rule: "FREQ=DAILY" }),
    series("series-all-day", { all_day: true, start_value: "2026-10-28", end_value: "2026-10-30" }),
  ]);
  vi.spyOn(api, "refreshCalendarSubscriptions").mockResolvedValue([]);
  vi.spyOn(api, "updateCalendarSubscription").mockResolvedValue({
    id: "sub-1",
    name: "Team",
    color: "#f00",
    source_color: null,
    visible: false,
    refresh_minutes: 15,
    last_success: null,
    last_error: null,
    has_cache: true,
  });
  vi.spyOn(api, "createPlannerWorkSession").mockResolvedValue(session());
  vi.spyOn(api, "updatePlannerWorkSession").mockResolvedValue(session({ revision: 2 }));
  vi.spyOn(api, "cancelPlannerWorkSession").mockResolvedValue(session({ state: "cancelled", revision: 2 }));
  vi.spyOn(api, "updatePlannerEvent").mockResolvedValue(series("series-1", { revision: 2 }));
  vi.spyOn(api, "replacePlannerEventOccurrence").mockResolvedValue(series("series-recurring", { revision: 2 }));
  vi.spyOn(api, "cancelPlannerEventOccurrence").mockResolvedValue(series("series-recurring", { revision: 2 }));
  vi.spyOn(api, "archivePlannerEvent").mockResolvedValue(series("series-1", { archived_at: "now", revision: 2 }));
  vi.spyOn(api, "trashPlannerEvent").mockResolvedValue(
    series("series-1", { archived_at: "now", trashed_at: "now", revision: 3 }),
  );
  vi.spyOn(api, "createPlannerEvent").mockResolvedValue(series("imported"));
  vi.spyOn(api, "previewPlannerIcal").mockResolvedValue(icalPreview);
  vi.spyOn(api, "exportPlannerIcal").mockResolvedValue("BEGIN:VCALENDAR\nEND:VCALENDAR");
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("planner calendar container", () => {
  it("loads, navigates, filters and opens each calendar panel", async () => {
    render(<CalendarView initialMode="month" />);
    await screen.findByTestId("month-view");
    await waitFor(() => expect(api.plannerCalendarRange).toHaveBeenCalled());

    fireEvent.click(screen.getByRole("button", { name: "Previous period" }));
    fireEvent.click(screen.getByRole("button", { name: "Next period" }));
    fireEvent.click(screen.getByRole("button", { name: "Today" }));
    fireEvent.click(screen.getByLabelText("Local events"));
    fireEvent.click(screen.getByLabelText("Work sessions"));
    fireEvent.click(screen.getByLabelText("Due dates"));
    fireEvent.click(screen.getByLabelText("Team 🔒"));
    await waitFor(() =>
      expect(api.updateCalendarSubscription).toHaveBeenCalledWith("sub-1", "Team", "#f00", false, 15),
    );

    fireEvent.click(screen.getByRole("button", { name: "Archived local events…" }));
    expect(screen.getByTestId("archives-dialog")).toBeTruthy();
    await act(async () => invoke(childProps.archives, "onChange"));
    act(() => invoke(childProps.archives, "onClose"));
    fireEvent.click(screen.getByRole("button", { name: "Manage subscriptions…" }));
    await act(async () => invoke(childProps.sources, "onChange"));
    act(() => invoke(childProps.sources, "onClose"));

    fireEvent.click(screen.getByRole("button", { name: "New event" }));
    expect(await screen.findByTestId("event-editor")).toBeTruthy();
    act(() => invoke(childProps.eventEditor, "onClose"));
    fireEvent.click(screen.getByRole("button", { name: "New event" }));
    act(() => invoke(childProps.eventEditor, "onDone"));

    act(() => invoke(childProps.month, "onDay", "2026-10-28"));
    expect(await screen.findByTestId("week-view")).toBeTruthy();
    expect(localStorage.getItem("mosaic:planner-calendar-mode")).toBe("day");
  });

  it("closes the Calendars dropdown outside and on Escape, not while toggling calendars", async () => {
    render(<CalendarView initialMode="month" />);
    await screen.findByTestId("month-view");
    const details = document.querySelector<HTMLDetailsElement>("details.calendar-chooser")!;
    const summary = details.querySelector("summary")!;
    const open = () => {
      details.open = true;
      fireEvent(details, new Event("toggle"));
      expect(details.open).toBe(true);
    };
    open();
    fireEvent.pointerDown(screen.getByLabelText("Local events"));
    fireEvent.click(screen.getByLabelText("Local events"));
    expect(details.open).toBe(true);

    fireEvent.pointerDown(screen.getByRole("button", { name: "Today" }));
    expect(details.open).toBe(false);

    open();
    fireEvent.keyDown(screen.getByLabelText("Work sessions"), { key: "Escape" });
    expect(details.open).toBe(false);
    expect(document.activeElement).toBe(summary);

    // Its dialogs open over it and return focus to the button that opened them.
    open();
    const archived = screen.getByRole("button", { name: "Archived local events…" });
    fireEvent.click(archived);
    expect(details.open).toBe(true);
    expect((childProps.archives as { returnFocusRef: { current: unknown } }).returnFocusRef.current).toBe(archived);
  });

  it("executes week event, session, task and overlay interactions", async () => {
    render(<CalendarView initialMode="week" />);
    await screen.findByTestId("week-view");
    const timed = calendarRange.events[0],
      recurring = calendarRange.events[1],
      allDay = calendarRange.events[2],
      timedSession = calendarRange.work_sessions[0].session,
      allDaySession = calendarRange.work_sessions[1].session;

    act(() => invoke(childProps.week, "onEvent", timed.series_id, timed.occurrence_key));
    expect(await screen.findByTestId("event-editor")).toBeTruthy();
    act(() => invoke(childProps.week, "onEmptyRange", "2026-10-29", 8.5, 10));
    await act(async () => invoke(childProps.week, "onEventResize", timed, 30));
    await waitFor(() => expect(api.updatePlannerEvent).toHaveBeenCalled());
    await act(async () => invoke(childProps.week, "onEventResize", recurring, -30));
    await waitFor(() => expect(api.replacePlannerEventOccurrence).toHaveBeenCalled());
    act(() => invoke(childProps.week, "onEventResize", timed, 0));
    await act(async () => invoke(childProps.week, "onEventResize", timed, -30, "start"));
    // The reload still shows revision 1: the resize builds on the one written before it.
    await waitFor(() =>
      expect(api.updatePlannerEvent).toHaveBeenLastCalledWith(
        timed.series_id,
        expect.objectContaining({
          expected_revision: 2,
          start_value: new Date(Date.parse(timed.start_value) - 30 * 60000).toISOString(),
          end_value: new Date(Date.parse(timed.end_value) + 30 * 60000).toISOString(),
        }),
      ),
    );

    await act(async () => invoke(childProps.week, "onEventMove", timed, "2026-10-30", 14));
    await act(async () => invoke(childProps.week, "onEventMove", recurring, "2026-10-30", null));
    await act(async () => invoke(childProps.week, "onEventMove", allDay, "2026-10-30"));
    await waitFor(() => expect(api.updatePlannerEvent).toHaveBeenCalled());

    act(() => invoke(childProps.week, "onSession", timedSession));
    expect(await screen.findByTestId("session-editor")).toBeTruthy();
    act(() => invoke(childProps.sessionEditor, "onReload"));
    act(() => invoke(childProps.sessionEditor, "onClose"));
    act(() => invoke(childProps.week, "onSession", timedSession));
    act(() => invoke(childProps.sessionEditor, "onDone"));
    act(() => invoke(childProps.week, "onSessionResize", timedSession, -1000));
    act(() => invoke(childProps.week, "onSessionResize", timedSession, -30, "start"));
    // The first resize kept 15 minutes, and the second one builds on it.
    await waitFor(() =>
      expect(api.updatePlannerWorkSession).toHaveBeenLastCalledWith(
        timedSession.id,
        expect.objectContaining({
          expected_revision: 2,
          start_value: new Date(Date.parse(timedSession.start_value) - 30 * 60000).toISOString(),
          end_value: new Date(Date.parse(timedSession.start_value) + 15 * 60000).toISOString(),
        }),
      ),
    );

    act(() => invoke(childProps.week, "onSessionResize", allDaySession, 30));
    act(() => void invoke(childProps.week, "onSessionMove", timedSession, "2026-10-30", 11));
    act(() => void invoke(childProps.week, "onSessionMove", allDaySession, "2026-10-30", null));
    act(() => void invoke(childProps.week, "onSessionCancel", timedSession));
    await waitFor(() => expect(api.cancelPlannerWorkSession).toHaveBeenCalled());

    act(() => invoke(childProps.week, "onTaskDrop", task.id, "2026-10-30", null));
    act(() => invoke(childProps.week, "onTaskDrop", task.id, "2026-10-30", 13));
    act(() => invoke(childProps.week, "onTaskDrop", "missing", "2026-10-30", 13));
    act(() => invoke(childProps.tray, "onSchedule", task));
    await waitFor(() => expect(api.createPlannerWorkSession).toHaveBeenCalled());
    // A task estimated at three hours gets a three-hour session.
    act(() => invoke(childProps.tray, "onSchedule", { ...task, estimate_minutes: 180 }));
    await waitFor(() => {
      const input = vi.mocked(api.createPlannerWorkSession).mock.lastCall![0];
      expect(Date.parse(input.end_value) - Date.parse(input.start_value)).toBe(3 * 3_600_000);
    });

    act(() => invoke(childProps.week, "onOverlay", external));
    expect(screen.getByTestId("overlay-details")).toBeTruthy();
    act(() => invoke(childProps.overlay, "onClose"));
    act(() => invoke(childProps.week, "onOverlay", external));
    await act(async () => invoke(childProps.overlay, "onImport"));
    await waitFor(() => expect(api.createPlannerEvent).toHaveBeenCalled());

    act(() => void invoke(childProps.week, "onEventDelete", recurring));
    await waitFor(() => expect(api.cancelPlannerEventOccurrence).toHaveBeenCalled());
    act(() => void invoke(childProps.week, "onEventDelete", timed));
    await waitFor(() => expect(api.trashPlannerEvent).toHaveBeenCalled());
  });

  it("shows a moved session at its new time with its new revision before the reload comes back", async () => {
    render(<CalendarView initialMode="week" />);
    await screen.findByTestId("week-view");
    await waitFor(() => expect(api.plannerCalendarRange).toHaveBeenCalled());
    const moved = calendarRange.work_sessions[0].session,
      written = { ...moved, start_value: "2026-10-30T09:00:00Z", end_value: "2026-10-30T10:00:00Z", revision: 9 };
    vi.mocked(api.updatePlannerWorkSession).mockResolvedValue(written);
    // The reload after the write never finishes here.
    vi.mocked(api.plannerCalendarRange).mockReturnValue(new Promise(() => {}));
    act(() => void invoke(childProps.week, "onSessionMove", moved, "2026-10-30", 9));
    await waitFor(() => {
      const shown = (childProps.week as { data: PlannerCalendarRange }).data.work_sessions.find(
        (item) => item.session.id === moved.id,
      );
      expect(shown?.session).toMatchObject({ start_value: written.start_value, revision: 9 });
    });
  });

  it("schedules a Board task dropped on the calendar, but not one that's done, archived or deleted", async () => {
    const boardTask = { ...task, id: "board-task", title: "Ship it", status: "in-progress" as const };
    const doneTask = { ...task, id: "done-task", title: "Write tests", status: "done" as const };
    vi.spyOn(api, "plannerTasks").mockResolvedValue([boardTask, doneTask]);
    render(<CalendarView initialMode="month" />);
    await screen.findByTestId("month-view");

    await act(async () => invoke(childProps.month, "onTaskDrop", "done-task", "2026-10-30"));
    expect(await screen.findByText("“Write tests” is done, so it can't be scheduled.")).toBeTruthy();
    await act(async () => invoke(childProps.month, "onTaskDrop", "missing", "2026-10-30"));
    expect(await screen.findByText("This task is archived or deleted, so it can't be scheduled.")).toBeTruthy();
    expect(api.createPlannerWorkSession).not.toHaveBeenCalled();

    await act(async () => invoke(childProps.month, "onTaskDrop", "board-task", "2026-10-30"));
    await waitFor(() =>
      expect(api.createPlannerWorkSession).toHaveBeenCalledWith(
        expect.objectContaining({ task_id: "board-task", all_day: true, start_value: "2026-10-30" }),
      ),
    );
  });

  it("imports, exports and reports calendar operation failures", async () => {
    render(<CalendarView initialMode="week" />);
    await screen.findByTestId("week-view");
    const input = document.querySelector<HTMLInputElement>('input[type="file"]')!;
    const file = new File(["BEGIN:VCALENDAR"], "plan.ics", { type: "text/calendar" });
    Object.defineProperty(file, "text", { value: vi.fn().mockResolvedValue("BEGIN:VCALENDAR") });
    fireEvent.change(input, { target: { files: [file] } });
    expect(await screen.findByTestId("import-wizard")).toBeTruthy();
    act(() => invoke(childProps.importWizard, "onCancel"));
    fireEvent.change(input, { target: { files: [file] } });
    await screen.findByTestId("import-wizard");
    act(() => invoke(childProps.importWizard, "onDone"));

    fireEvent.click(screen.getByRole("button", { name: "Export iCalendar file" }));
    await waitFor(() => expect(api.exportPlannerIcal).toHaveBeenCalled());
    expect(URL.createObjectURL).toHaveBeenCalled();

    const tooLarge = new File(["x"], "huge.ics");
    Object.defineProperty(tooLarge, "size", { value: 11 * 1024 * 1024 });
    fireEvent.change(input, { target: { files: [tooLarge] } });
    expect(await screen.findByText("iCalendar files must be 10 MB or smaller")).toBeTruthy();

    vi.mocked(api.refreshCalendarSubscriptions).mockRejectedValueOnce(new Error("refresh failed"));
    fireEvent.click(screen.getByRole("button", { name: "Refresh calendar" }));
    expect(await screen.findByText("refresh failed")).toBeTruthy();
  });
  it("loads the weekend after the visible week and points at what it holds", async () => {
    vi.mocked(api.plannerCalendarRange).mockImplementation(async (from, to) => {
      const saturday = new Date(`${to}T12:00:00`);
      saturday.setDate(saturday.getDate() - 1);
      const day = saturday.toISOString().slice(0, 10);
      return {
        ...calendarRange,
        from,
        to,
        events: [event({ all_day: true, occurrence_key: day, start_value: day, end_value: to })],
      };
    });
    render(<CalendarView initialMode="week" />);
    const chip = await screen.findByRole("button", { name: /· 1 item$/ });
    const [from, to] = vi.mocked(api.plannerCalendarRange).mock.calls[0];
    expect(new Date(`${from}T12:00:00`).getDay()).toBe(1);
    expect(new Date(`${to}T12:00:00`).getDay()).toBe(0);
    fireEvent.click(chip);
    expect(screen.getByRole("heading", { level: 2 }).textContent).toMatch(/^(Saturday|Sat)/);
  });

  it("keeps an editor with unsaved changes open when the person chooses to stay", async () => {
    render(<CalendarView initialMode="week" />);
    await screen.findByTestId("week-view");
    await act(async () => invoke(childProps.week, "onEvent", "series-1", "2026-10-28"));
    expect(await screen.findByTestId("event-editor")).toBeTruthy();
    const opened = childProps.eventEditor as { series: { id: string } | null };
    const leave = vi.fn().mockResolvedValue(false);
    act(() => invoke(childProps.eventEditor, "onDraft", { dirty: () => true, leave }));
    await act(async () => invoke(childProps.week, "onEvent", "series-recurring", "2026-10-28"));
    expect(leave).toHaveBeenCalled();
    expect((childProps.eventEditor as { series: { id: string } | null }).series?.id).toBe(opened.series?.id);
    await act(async () => invoke(childProps.eventEditor, "onClose"));
    expect(screen.getByTestId("event-editor")).toBeTruthy();
  });

  it("says which events can't be shown instead of hiding them silently", async () => {
    vi.mocked(api.plannerCalendarRange).mockResolvedValue({
      ...calendarRange,
      skipped: [{ event_id: "busy", title: "Busy", reason: "calendar recurrence is too costly to expand" }],
    });
    render(<CalendarView initialMode="week" />);
    expect(
      await screen.findByText(/1 event can't be shown here: Busy \(calendar recurrence is too costly to expand\)/),
    ).toBeTruthy();
  });

  it("day failures remain explicit and can be retried", async () => {
    vi.mocked(api.plannerCalendarRange).mockRejectedValue(new Error("calendar offline"));
    render(<CalendarView initialMode="day" />);
    expect(await screen.findByText("calendar offline")).toBeTruthy();
    vi.mocked(api.plannerCalendarRange).mockResolvedValue(calendarRange);
    fireEvent.click(screen.getByRole("button", { name: "Retry calendar" }));
    await waitFor(() => expect(screen.queryByText("calendar offline")).toBeNull());
  });
  it("an overlay error keeps working events and the subscription list, then recovers on retry", async () => {
    const subscriptions = [
      {
        id: "source-1",
        name: "Working calendar",
        color: "#6477d4",
        source_color: null,
        visible: true,
        refresh_minutes: 30,
        last_success: null,
        last_error: null,
        has_cache: true,
      },
      {
        id: "broken",
        name: "Broken calendar",
        color: "#6477d4",
        source_color: null,
        visible: true,
        refresh_minutes: 30,
        last_success: null,
        last_error: "unsupported recurrence",
        has_cache: true,
      },
    ];
    vi.mocked(api.calendarOverlayRange).mockResolvedValue({ subscriptions, occurrences: [external] });
    vi.spyOn(api, "calendarSubscriptions").mockResolvedValue(subscriptions);
    render(<CalendarView initialMode="day" />);
    await waitFor(() => expect((childProps.week as { overlays: unknown[] })?.overlays).toEqual([external]));
    vi.mocked(api.calendarOverlayRange).mockRejectedValue(new Error("overlay unavailable"));
    fireEvent.click(screen.getByRole("button", { name: "Refresh calendar" }));
    expect(await screen.findByText("overlay unavailable")).toBeTruthy();
    expect((childProps.week as { data: PlannerCalendarRange }).data.events).toEqual(calendarRange.events);
    expect((childProps.week as { overlays: unknown[] }).overlays).toEqual([external]);
    fireEvent.click(screen.getByRole("button", { name: "Manage subscriptions…" }));
    expect((childProps.sources as { subscriptions: unknown[] }).subscriptions).toEqual(subscriptions);
    vi.mocked(api.calendarOverlayRange).mockResolvedValue({ subscriptions, occurrences: [external] });
    fireEvent.click(screen.getByRole("button", { name: "Retry calendar" }));
    await waitFor(() => expect(screen.queryByText("overlay unavailable")).toBeNull());
  });
  it("a first-load overlay error still loads calendar metadata and local events", async () => {
    vi.mocked(api.calendarOverlayRange).mockRejectedValue(new Error("invalid imported calendar"));
    const subscriptions = [
      {
        id: "source-1",
        name: "Existing calendar",
        color: "#6477d4",
        source_color: null,
        visible: true,
        refresh_minutes: 30,
        last_success: null,
        last_error: null,
        has_cache: true,
      },
    ];
    vi.spyOn(api, "calendarSubscriptions").mockResolvedValue(subscriptions);
    render(<CalendarView initialMode="day" />);
    expect(await screen.findByText("invalid imported calendar")).toBeTruthy();
    expect((childProps.week as { data: PlannerCalendarRange }).data.events).toEqual(calendarRange.events);
    fireEvent.click(screen.getByRole("button", { name: "Manage subscriptions…" }));
    expect((childProps.sources as { subscriptions: unknown[] }).subscriptions).toEqual(subscriptions);
  });
  it("keeps the last working overlay when both rendering and metadata are unavailable", async () => {
    render(<CalendarView initialMode="day" />);
    await waitFor(() => expect((childProps.week as { overlays: unknown[] })?.overlays).toEqual([external]));
    vi.mocked(api.calendarOverlayRange).mockRejectedValue(new Error("cache unavailable"));
    vi.spyOn(api, "calendarSubscriptions").mockRejectedValue(new Error("metadata unavailable"));
    fireEvent.click(screen.getByRole("button", { name: "Refresh calendar" }));
    expect(await screen.findByText("cache unavailable")).toBeTruthy();
    expect((childProps.week as { overlays: unknown[] }).overlays).toEqual([external]);
    fireEvent.click(screen.getByRole("button", { name: "Manage subscriptions…" }));
    expect((childProps.sources as { subscriptions: { name: string }[] }).subscriptions[0].name).toBe("Team");
  });
  it("never retains another vault's cached calendar data after a failed load", async () => {
    render(<CalendarView initialMode="day" />);
    await waitFor(() => expect((childProps.week as { overlays: unknown[] })?.overlays).toEqual([external]));
    vi.mocked(api.plannerCalendarRange).mockRejectedValue(new Error("new vault unavailable"));
    vi.mocked(api.calendarOverlayRange).mockRejectedValue(new Error("new overlay unavailable"));
    vi.spyOn(api, "calendarSubscriptions").mockRejectedValue(new Error("metadata unavailable"));
    act(() => useVault.setState({ vault: { root: "/other-vault", name: "Other vault" } }));
    await screen.findByText(/new vault unavailable/);
    expect((childProps.week as { overlays: unknown[] }).overlays).toEqual([]);
    expect((childProps.week as { data: PlannerCalendarRange }).data.events).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: "Manage subscriptions…" }));
    expect((childProps.sources as { subscriptions: unknown[] }).subscriptions).toEqual([]);
  });
  it("a late iCalendar preview cannot replace the newer selected file", async () => {
    let finish!: (value: IcalImportPreview) => void;
    vi.mocked(api.previewPlannerIcal)
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      )
      .mockResolvedValue(icalPreview);
    render(<CalendarView initialMode="day" />);
    await screen.findByTestId("week-view");
    const input = document.querySelector<HTMLInputElement>('input[type="file"]')!;
    const a = new File(["A"], "A.ics"),
      b = new File(["B"], "B.ics");
    Object.defineProperty(a, "text", { value: async () => "A" });
    Object.defineProperty(b, "text", { value: async () => "B" });
    fireEvent.change(input, { target: { files: [a] } });
    await waitFor(() => expect(api.previewPlannerIcal).toHaveBeenCalledTimes(1));
    fireEvent.change(input, { target: { files: [b] } });
    await screen.findByTestId("import-wizard");
    expect((childProps.importWizard as { fileName: string }).fileName).toBe("B.ics");
    await act(async () => finish(icalPreview));
    expect((childProps.importWizard as { fileName: string }).fileName).toBe("B.ics");
  });
  it("opens in the stored view when none is given, and in Week view for an unknown one", async () => {
    localStorage.setItem("mosaic:planner-calendar-mode", "month");
    render(<CalendarView />);
    expect(await screen.findByTestId("month-view")).toBeTruthy();
    cleanup();
    localStorage.setItem("mosaic:planner-calendar-mode", "day");
    render(<CalendarView />);
    await screen.findByTestId("week-view");
    expect((childProps.week as { days: Date[] }).days).toHaveLength(1);
    cleanup();
    localStorage.setItem("mosaic:planner-calendar-mode", "year");
    render(<CalendarView />);
    await screen.findByTestId("week-view");
    expect((childProps.week as { days: Date[] }).days).toHaveLength(5);
    cleanup();
    // A view given by the caller wins over the stored one.
    localStorage.setItem("mosaic:planner-calendar-mode", "month");
    render(<CalendarView initialMode="day" />);
    await screen.findByTestId("week-view");
    expect((childProps.week as { days: Date[] }).days).toHaveLength(1);
    expect(screen.queryByTestId("month-view")).toBeNull();
  });
  it("shows an event resize at its new size while it is still being written", async () => {
    render(<CalendarView initialMode="week" />);
    await screen.findByTestId("week-view");
    await waitFor(() => expect((childProps.week as { data: PlannerCalendarRange }).data.events).toHaveLength(3));
    const timed = calendarRange.events[0];
    // The write never finishes here.
    vi.mocked(api.updatePlannerEvent).mockReturnValue(new Promise(() => {}));
    act(() => invoke(childProps.week, "onEventResize", timed, 30));
    await waitFor(() => expect(api.updatePlannerEvent).toHaveBeenCalled());
    const shown = (childProps.week as { data: PlannerCalendarRange }).data.events;
    expect(shown[0]).toMatchObject({
      start_value: new Date(Date.parse(timed.start_value)).toISOString(),
      end_value: new Date(Date.parse(timed.end_value) + 30 * 60000).toISOString(),
    });
    // The other occurrences are shown as loaded.
    expect(shown[1]).toBe(calendarRange.events[1]);
    expect(shown[2]).toBe(calendarRange.events[2]);
  });
  it("refreshes subscriptions on mount, on focus and every five minutes, until it is closed", async () => {
    const { unmount } = render(<CalendarView initialMode="week" />);
    await screen.findByTestId("week-view");
    await waitFor(() => expect(api.refreshCalendarSubscriptions).toHaveBeenCalledTimes(1));
    expect(api.refreshCalendarSubscriptions).toHaveBeenLastCalledWith(false);
    // Each refresh reloads the range.
    await waitFor(() => expect(api.plannerCalendarRange).toHaveBeenCalledTimes(2));
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await waitFor(() => expect(api.refreshCalendarSubscriptions).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(api.plannerCalendarRange).toHaveBeenCalledTimes(3));
    // Only the interval is faked, so the refresh and reload promises still settle.
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      unmount();
      render(<CalendarView initialMode="week" />);
      await act(async () => {});
      const mounted = vi.mocked(api.refreshCalendarSubscriptions).mock.calls.length;
      act(() => vi.advanceTimersByTime(299_999));
      expect(api.refreshCalendarSubscriptions).toHaveBeenCalledTimes(mounted);
      act(() => vi.advanceTimersByTime(1));
      expect(api.refreshCalendarSubscriptions).toHaveBeenCalledTimes(mounted + 1);
      expect(api.refreshCalendarSubscriptions).toHaveBeenLastCalledWith(false);
      cleanup();
      act(() => {
        window.dispatchEvent(new Event("focus"));
        vi.advanceTimersByTime(300_000);
      });
      expect(api.refreshCalendarSubscriptions).toHaveBeenCalledTimes(mounted + 1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("the calendar from the keyboard", () => {
  const week = async () => {
    render(<CalendarView initialMode="week" />);
    await screen.findByTestId("week-view");
    await waitFor(() => expect(api.plannerEvents).toHaveBeenCalled());
    await waitFor(() => expect((childProps.week as { data: PlannerCalendarRange }).data.events).toHaveLength(3));
  };
  const said = () => document.getElementById(PLANNER_ANNOUNCER_ID)?.textContent ?? "";

  it("tells a keyboard move whether the event or the session was written, as a drop writes it", async () => {
    await week();
    const timed = calendarRange.events[0],
      recurring = calendarRange.events[1],
      timedSession = calendarRange.work_sessions[0].session;
    let written: unknown;
    await act(async () => {
      written = await invoke(childProps.week, "onEventMove", timed, "2026-10-30", 14);
    });
    expect(written).toBe(true);
    expect(api.updatePlannerEvent).toHaveBeenCalledTimes(1);
    // An occurrence of a repeating event moves alone, as a drop moves it.
    await act(async () => {
      written = await invoke(childProps.week, "onEventMove", recurring, "2026-10-30", 14);
    });
    expect(written).toBe(true);
    expect(api.replacePlannerEventOccurrence).toHaveBeenCalledWith(
      "series-recurring",
      1,
      recurring.occurrence_key,
      expect.objectContaining({ recurrence_rule: null }),
    );
    await act(async () => {
      written = await invoke(childProps.week, "onSessionMove", timedSession, "2026-10-30", 11);
    });
    expect(written).toBe(true);

    vi.mocked(api.updatePlannerEvent).mockRejectedValueOnce({ code: "conflict", message: "The event changed" });
    await act(async () => {
      written = await invoke(childProps.week, "onEventMove", timed, "2026-10-29", 14);
    });
    expect(written).toBe(false);
    expect(await screen.findByText("The event changed")).toBeTruthy();
    vi.mocked(api.updatePlannerWorkSession).mockRejectedValueOnce({ code: "conflict", message: "The session changed" });
    await act(async () => {
      written = await invoke(childProps.week, "onSessionMove", timedSession, "2026-10-29", 11);
    });
    expect(written).toBe(false);
    // An event whose series isn't loaded can't be moved.
    await act(async () => {
      written = await invoke(childProps.week, "onEventMove", { ...timed, series_id: "gone" }, "2026-10-29", 14);
    });
    expect(written).toBe(false);
    await act(async () => {
      written = await invoke(childProps.week, "onEventDelete", timed);
    });
    expect(written).not.toBe(false);
    expect(api.trashPlannerEvent).toHaveBeenCalled();
  });

  it("follows the focus to another week, and starts a new event on a day, at an hour or all day", async () => {
    await week();
    act(() => invoke(childProps.week, "onNavigate", "2027-03-10"));
    expect(screen.getByRole("heading", { level: 2 }).textContent).toContain("2027");
    expect((childProps.week as { days: Date[] }).days.map((date) => date.getDate())).toEqual([8, 9, 10, 11, 12]);
    expect((childProps.week as { weekdaysOnly: boolean }).weekdaysOnly).toBe(true);

    await act(async () => invoke(childProps.week, "onEmptyRange", "2027-03-10", 9, 10, true));
    expect(childProps.eventEditor).toMatchObject({
      initialStart: "2027-03-10",
      initialEnd: "2027-03-11",
      initialAllDay: true,
    });
    await act(async () => invoke(childProps.week, "onEmptyRange", "2027-03-10", 13, 15));
    expect(childProps.eventEditor).toMatchObject({ initialAllDay: false });
    expect(
      Date.parse((childProps.eventEditor as { initialEnd: string }).initialEnd) -
        Date.parse((childProps.eventEditor as { initialStart: string }).initialStart),
    ).toBe(2 * 3_600_000);

    cleanup();
    render(<CalendarView initialMode="month" />);
    await screen.findByTestId("month-view");
    act(() => invoke(childProps.month, "onNavigate", "2027-05-03"));
    expect(screen.getByRole("heading", { level: 2 }).textContent).toContain("2027");
    await act(async () => invoke(childProps.month, "onCreate", "2027-05-04"));
    expect(Date.parse((childProps.eventEditor as { initialStart: string }).initialStart)).toBe(
      new Date(2027, 4, 4, 9).getTime(),
    );
    cleanup();
    render(<CalendarView initialMode="day" />);
    await screen.findByTestId("week-view");
    // Day view shows weekends too.
    expect((childProps.week as { weekdaysOnly: boolean }).weekdaysOnly).toBe(false);
  });

  it("schedules a task from Open tasks on a chosen day and time, and says so", async () => {
    await week();
    const opener = document.createElement("button");
    document.body.append(opener);
    act(() => invoke(childProps.tray, "onChooseTime", task, opener));
    const dialog = screen.getByRole("dialog", { name: "Schedule “Write tests”" });
    fireEvent.change(within(dialog).getByLabelText("Day"), { target: { value: "2026-11-05" } });
    fireEvent.change(within(dialog).getByLabelText("Start time"), { target: { value: "13:00" } });
    fireEvent.submit(dialog.querySelector("form")!);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    const input = vi.mocked(api.createPlannerWorkSession).mock.lastCall![0];
    expect(input).toMatchObject({ task_id: task.id, all_day: false });
    expect(new Date(input.start_value).getHours()).toBe(13);
    expect(Date.parse(input.end_value) - Date.parse(input.start_value)).toBe(3_600_000);
    await waitFor(() => expect(said()).toMatch(/^Scheduled “Write tests” for .*\.$/));
    opener.remove();

    // Cancel leaves everything as it was.
    vi.mocked(api.createPlannerWorkSession).mockClear();
    act(() => invoke(childProps.tray, "onChooseTime", task, document.body));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(api.createPlannerWorkSession).not.toHaveBeenCalled();
  });
});

it("disables planning controls when activation reports an unavailable planner", () => {
  useVault.setState({
    vault: {
      root: "/vault",
      name: "Vault",
      planner_unavailable: {
        code: "planner_corrupt",
        message: "Database damaged",
        can_restore: false,
      },
    },
  });
  render(<CalendarView />);
  expect(screen.getByText(/Your notes remain available/)).toBeTruthy();
  expect(screen.queryByRole("button", { name: /New task|New event|New epic/ })).toBeNull();
});

describe("calendar accounts in the calendar", () => {
  const syncedCalendar = (over: Partial<SyncCalendarView> = {}): SyncCalendarView => ({
    id: "cal-1",
    account_id: "account-1",
    name: "Personal",
    color: null,
    enabled: true,
    server_read_only: false,
    user_read_only: false,
    missing: false,
    last_sync_at: "2026-10-28T08:00:00Z",
    last_error: null,
    needs_confirmation: null,
    events: 2,
    cannot_read_changes: false,
    ...over,
  });
  const overview = (calendars: SyncCalendarView[], over: Partial<SyncOverview> = {}): SyncOverview => ({
    kinds: [],
    accounts: [
      {
        id: "account-1",
        kind: "caldav",
        name: "iCloud",
        user: "ada@example.com",
        status: "active",
        status_detail: null,
        last_sync_at: null,
        last_error: null,
        retry_at: null,
        retry_asked_by_server: false,
        person_retry_at: null,
        running: false,
        needs_client: false,
        unsendable: 0,
        calendars,
      },
    ],
    vault_copy: false,
    vault_copy_message: "",
    google_client: { client_id: null, ready: false },
    microsoft_client: { client_id: null, tenant: null, ready: false },
    open_conflicts: 0,
    signing_in: false,
    ...over,
  });
  const info = (eventId: string, over: Partial<SyncEventView> = {}): SyncEventView => ({
    event_id: eventId,
    calendar_id: "cal-1",
    account_id: "account-1",
    state: "synced",
    read_only: null,
    read_only_explanation: null,
    times_only: false,
    pending: false,
    create_refused: false,
    unsendable: null,
    ...over,
  });

  it("says what waits for the person, and opens Settings at the accounts", async () => {
    vi.spyOn(calendarSync, "overview").mockResolvedValue(
      overview(
        [
          syncedCalendar({
            needs_confirmation: { direction: "pull", deletions: 12, total: 14, at: "", titles: [] },
          }),
        ],
        { open_conflicts: 1 },
      ),
    );
    vi.spyOn(calendarSync, "eventInfos").mockResolvedValue([]);
    const openSettings = vi.fn(),
      original = useUi.getState().openSettings;
    onTestFinished(() => useUi.setState({ openSettings: original }));
    useUi.setState({ openSettings });
    render(<CalendarView initialMode="week" />);
    await screen.findByTestId("week-view");
    expect(
      await screen.findByText(
        /Sync of “Personal” stopped before deleting 12 events\. Nothing is deleted until you decide\./,
      ),
    ).toBeTruthy();
    expect(screen.getByText(/Sync replaced 1 change you made in Mosaic/)).toBeTruthy();
    fireEvent.click(screen.getAllByRole("button", { name: "Open Calendar accounts" })[0]);
    expect(openSettings).toHaveBeenLastCalledWith("accounts");
    openSettings.mockClear();
    fireEvent.click(screen.getByText("Calendars"));
    fireEvent.click(screen.getByRole("button", { name: "Calendar accounts…" }));
    expect(openSettings).toHaveBeenCalledWith("accounts");
  });

  it("does not archive a read-only synced event deleted before the view has read what syncs", async () => {
    vi.spyOn(calendarSync, "overview").mockResolvedValue(overview([syncedCalendar()]));
    const readOnly = [
      info("series-1", { read_only: "organizer_is_someone_else", read_only_explanation: "someone else organizes it" }),
    ];
    let answer: (value: SyncEventView[]) => void = () => {};
    // The view's own first read is slow; the one the deletion asks for answers.
    const infos = vi
      .spyOn(calendarSync, "eventInfos")
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            answer = resolve;
          }),
      )
      .mockResolvedValue(readOnly);
    render(<CalendarView initialMode="week" />);
    await screen.findByTestId("week-view");
    await waitFor(() => expect(infos).toHaveBeenCalledTimes(1));
    const timed = calendarRange.events[0];
    await act(async () => invoke(childProps.week, "onEventDelete", timed));
    expect(await screen.findByText("“Planning” can't be changed here because someone else organizes it.")).toBeTruthy();
    expect(api.archivePlannerEvent).not.toHaveBeenCalled();
    expect(api.trashPlannerEvent).not.toHaveBeenCalled();
    await act(async () => answer(readOnly));
  });

  it("deletes no event while what syncs can't be read, and deletes it once it can", async () => {
    vi.spyOn(calendarSync, "overview").mockResolvedValue(overview([syncedCalendar()]));
    const infos = vi.spyOn(calendarSync, "eventInfos").mockRejectedValue(new Error("planner busy"));
    render(<CalendarView initialMode="week" />);
    await screen.findByTestId("week-view");
    await waitFor(() => expect(infos).toHaveBeenCalled());
    const timed = calendarRange.events[0];
    await act(async () => invoke(childProps.week, "onEventDelete", timed));
    expect(
      await screen.findByText(
        "“Planning” wasn't deleted: Mosaic couldn't read whether it can be changed here. Try again.",
      ),
    ).toBeTruthy();
    expect(api.archivePlannerEvent).not.toHaveBeenCalled();
    expect(api.trashPlannerEvent).not.toHaveBeenCalled();
    // Readable again, and the event is an ordinary one of the calendar: it goes.
    infos.mockResolvedValue([info("series-1")]);
    await act(async () => invoke(childProps.week, "onEventDelete", timed));
    await waitFor(() => expect(api.trashPlannerEvent).toHaveBeenCalled());
  });

  it("deletes an event of a vault with no calendar account even when sync can't be read", async () => {
    // The view's first read and every read of the events' sync state fail; the accounts, asked
    // again, are none.
    vi.spyOn(calendarSync, "overview")
      .mockRejectedValueOnce(new Error("planner busy"))
      .mockResolvedValue({ ...overview([]), accounts: [] });
    const infos = vi.spyOn(calendarSync, "eventInfos").mockRejectedValue(new Error("planner busy"));
    render(<CalendarView initialMode="week" />);
    await screen.findByTestId("week-view");
    const timed = calendarRange.events[0];
    await act(async () => invoke(childProps.week, "onEventDelete", timed));
    await waitFor(() => expect(api.trashPlannerEvent).toHaveBeenCalled());
    expect(infos).toHaveBeenCalled();
    expect(screen.queryByText(/wasn't deleted/)).toBeNull();
  });

  it("deletes no event while neither the accounts nor what syncs can be read", async () => {
    vi.spyOn(calendarSync, "overview").mockRejectedValue(new Error("planner busy"));
    vi.spyOn(calendarSync, "eventInfos").mockRejectedValue(new Error("planner busy"));
    render(<CalendarView initialMode="week" />);
    await screen.findByTestId("week-view");
    const timed = calendarRange.events[0];
    await act(async () => invoke(childProps.week, "onEventDelete", timed));
    expect(
      await screen.findByText(
        "“Planning” wasn't deleted: Mosaic couldn't read whether it can be changed here. Try again.",
      ),
    ).toBeTruthy();
    expect(api.archivePlannerEvent).not.toHaveBeenCalled();
    expect(api.trashPlannerEvent).not.toHaveBeenCalled();
  });

  it("gives the editor the synced calendars and the event's state, and leaves a read-only event where it is", async () => {
    vi.spyOn(calendarSync, "overview").mockResolvedValue(
      overview([syncedCalendar(), syncedCalendar({ id: "cal-2", name: "Holidays", server_read_only: true })]),
    );
    const infos = vi.spyOn(calendarSync, "eventInfos").mockResolvedValue([
      info("series-1", {
        read_only: "organizer_is_someone_else",
        read_only_explanation: "someone else organizes it",
      }),
      info("series-recurring", { pending: true }),
    ]);
    render(<CalendarView initialMode="week" />);
    await screen.findByTestId("week-view");
    await waitFor(() => expect(infos).toHaveBeenCalled());
    const timed = calendarRange.events[0],
      recurring = calendarRange.events[1];

    act(() => invoke(childProps.week, "onEvent", timed.series_id, timed.occurrence_key));
    await screen.findByTestId("event-editor");
    await waitFor(() =>
      expect(childProps.eventEditor).toMatchObject({
        calendars: [
          { id: "cal-1", label: "Personal (iCloud)", writable: true },
          { id: "cal-2", label: "Holidays (iCloud)", writable: false },
        ],
        sync: { event_id: "series-1", read_only: "organizer_is_someone_else" },
      }),
    );

    // Dragging or resizing it writes nothing and says why.
    await act(async () => invoke(childProps.week, "onEventMove", timed, "2026-10-29", 11));
    expect(await screen.findByText("“Planning” can't be changed here because someone else organizes it.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    await act(async () => invoke(childProps.week, "onEventResize", timed, 30));
    expect(screen.getByText("“Planning” can't be changed here because someone else organizes it.")).toBeTruthy();
    expect(api.updatePlannerEvent).not.toHaveBeenCalled();
    // Delete from its context menu: nothing is archived on the way to a Trash that would refuse it.
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    await act(async () => invoke(childProps.week, "onEventDelete", timed));
    expect(screen.getByText("“Planning” can't be changed here because someone else organizes it.")).toBeTruthy();
    expect(api.archivePlannerEvent).not.toHaveBeenCalled();
    expect(api.trashPlannerEvent).not.toHaveBeenCalled();
    expect(api.cancelPlannerEventOccurrence).not.toHaveBeenCalled();
    // The archive is told which events are read-only, in the event's own words.
    fireEvent.click(screen.getByText("Calendars"));
    fireEvent.click(screen.getByRole("button", { name: "Archived local events…" }));
    const readOnly = (
      childProps.archives as { readOnly(event: { id: string; series_id: string | null }): string | null }
    ).readOnly;
    expect(readOnly({ id: "series-1", series_id: null })).toBe("someone else organizes it");
    expect(readOnly({ id: "replacement", series_id: "series-1" })).toBe("someone else organizes it");
    expect(readOnly({ id: "series-recurring", series_id: null })).toBeNull();
    act(() => invoke(childProps.archives, "onClose"));

    // An event that syncs and can be changed moves as any other.
    await act(async () => invoke(childProps.week, "onEventMove", recurring, "2026-10-29", 11));
    await waitFor(() => expect(api.replacePlannerEventOccurrence).toHaveBeenCalled());
  });

  it("moves an occurrence, and deletes, of a series whose times are fixed, but never moves the series", async () => {
    vi.spyOn(calendarSync, "overview").mockResolvedValue(overview([syncedCalendar()]));
    const fixed: Partial<SyncEventView> = {
      read_only: "series_times_fixed",
      read_only_explanation: "its occurrences would be lost",
      times_only: true,
    };
    const infos = vi
      .spyOn(calendarSync, "eventInfos")
      .mockResolvedValue([info("series-1", fixed), info("series-recurring", fixed)]);
    render(<CalendarView initialMode="week" />);
    await screen.findByTestId("week-view");
    await waitFor(() => expect(infos).toHaveBeenCalled());
    const timed = calendarRange.events[0],
      recurring = calendarRange.events[1];
    // Moving the event itself would change the series' times.
    await act(async () => invoke(childProps.week, "onEventMove", timed, "2026-10-29", 11));
    expect(
      await screen.findByText("“Planning” can't be moved here because its occurrences would be lost."),
    ).toBeTruthy();
    expect(api.updatePlannerEvent).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    // One occurrence moves on its own.
    await act(async () => invoke(childProps.week, "onEventMove", recurring, "2026-10-29", 11));
    await waitFor(() => expect(api.replacePlannerEventOccurrence).toHaveBeenCalled());
    // The archive treats it as any other event.
    fireEvent.click(screen.getByText("Calendars"));
    fireEvent.click(screen.getByRole("button", { name: "Archived local events…" }));
    const readOnly = (
      childProps.archives as { readOnly(event: { id: string; series_id: string | null }): string | null }
    ).readOnly;
    expect(readOnly({ id: "series-1", series_id: null })).toBeNull();
    act(() => invoke(childProps.archives, "onClose"));
    // And it can go to the Trash.
    await act(async () => invoke(childProps.week, "onEventDelete", timed));
    await waitFor(() => expect(api.trashPlannerEvent).toHaveBeenCalled());
    expect(screen.queryByText(/can't be (moved|changed) here/)).toBeNull();
  });
});
