// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, onTestFinished, test, vi } from "vitest";
import { api } from "../../ipc/api";
import { calendarSync, type SyncEventView } from "../../ipc/calendarSync";
import { resetMock } from "../../ipc/mock";
import { useVault } from "../../state/vault";
import { EventEditor, type EventDraft, recurrence, repeatFrom } from "./EventEditor";
import type { EventOccurrence, PlannerEvent } from "../../ipc/types";
import { useUi } from "../../state/ui";

// Fields show the viewer's clock: pin it, so the tests mean the same everywhere.
const clock = vi.hoisted(() => ({ zone: "UTC" }));
vi.mock("./zonedTime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./zonedTime")>()),
  viewerZone: () => clock.zone,
}));
const props = {
  occurrence: null,
  series: null,
  epics: [],
  initialStart: "2026-11-12T09:00:00Z",
  initialEnd: "2026-11-12T10:00:00Z",
  onClose: vi.fn(),
};
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  clock.zone = "UTC";
});
test("editing an imported series title preserves its month-day recurrence rule", async () => {
  const series: PlannerEvent = {
    id: "monthly",
    series_id: null,
    title: "Month end",
    description: "",
    location: "",
    meeting_url: null,
    participants: [],
    epic_id: null,
    color: null,
    all_day: false,
    start_value: "2026-01-31T08:00:00Z",
    end_value: "2026-01-31T09:00:00Z",
    timezone: "Europe/Zurich",
    recurrence_rule: "FREQ=MONTHLY;BYMONTHDAY=-1",
    revision: 1,
    created_at: "",
    updated_at: "",
    archived_at: null,
    trashed_at: null,
  };
  const update = vi.spyOn(api, "updatePlannerEvent").mockResolvedValue(series);
  render(<EventEditor {...props} series={series} onDone={vi.fn()} />);
  await userEvent.type(screen.getByLabelText("Title"), " review");
  await userEvent.click(screen.getByRole("button", { name: "Save" }));
  expect(update).toHaveBeenCalledWith(
    "monthly",
    expect.objectContaining({
      expected_revision: 1,
      title: "Month end review",
      recurrence_rule: "FREQ=MONTHLY;BYMONTHDAY=-1",
    }),
    "",
  );
});
test("event fields retain recurrence and date parsing while failed saves keep the draft", async () => {
  let reject!: (reason: Error) => void;
  const create = vi.spyOn(api, "createPlannerEvent").mockImplementation(
    () =>
      new Promise((_resolve, fail) => {
        reject = fail;
      }),
  );
  const done = vi.fn();
  render(<EventEditor {...props} onDone={done} />);
  await userEvent.type(screen.getByLabelText("Title"), "Release planning");
  fireEvent.change(screen.getByLabelText("Start day"), { target: { value: "12/11/2026" } });
  await userEvent.selectOptions(screen.getByLabelText("Repeat"), "daily");
  fireEvent.change(screen.getByLabelText("Every"), { target: { value: "2" } });
  await userEvent.click(screen.getByRole("button", { name: "Save" }));
  expect(screen.getByLabelText("Title").matches(":disabled")).toBe(true);
  await userEvent.click(screen.getByRole("button", { name: "Saving…" }));
  expect(create).toHaveBeenCalledTimes(1);
  expect(create).toHaveBeenCalledWith(
    expect.objectContaining({ title: "Release planning", recurrence_rule: "FREQ=DAILY;INTERVAL=2" }),
    "",
  );
  reject(new Error("save failed"));
  expect(await screen.findByText("save failed")).toBeTruthy();
  expect(screen.getByLabelText("Title")).toHaveProperty("value", "Release planning");
  expect(done).not.toHaveBeenCalled();
});
test("late event acknowledgements cannot close a different vault's editor", async () => {
  let finish!: () => void;
  vi.spyOn(api, "createPlannerEvent").mockImplementation(
    () =>
      new Promise((resolve) => {
        finish = () => resolve({} as Awaited<ReturnType<typeof api.createPlannerEvent>>);
      }),
  );
  const done = vi.fn();
  render(<EventEditor {...props} onDone={done} />);
  await userEvent.type(screen.getByLabelText("Title"), "Release");
  await userEvent.click(screen.getByRole("button", { name: "Save" }));
  useVault.setState({ vault: { root: "/other", name: "Other" } });
  finish();
  await waitFor(() => expect(done).not.toHaveBeenCalled());
});

describe("Entire series opened from a later occurrence", () => {
  const weekly: PlannerEvent = {
    id: "standup",
    series_id: null,
    title: "Standup",
    description: "Daily sync",
    location: "",
    meeting_url: null,
    participants: [],
    epic_id: null,
    color: null,
    all_day: false,
    start_value: "2026-01-05T08:00:00Z",
    end_value: "2026-01-05T08:30:00Z",
    timezone: "Europe/Zurich",
    recurrence_rule: "FREQ=WEEKLY;COUNT=20",
    revision: 2,
    created_at: "",
    updated_at: "",
    archived_at: null,
    trashed_at: null,
  };
  const occurrenceOf = (overrides: Partial<EventOccurrence> = {}): EventOccurrence => ({
    event_id: "standup",
    series_id: "standup",
    occurrence_key: "2026-03-02T08:00:00Z",
    title: weekly.title,
    description: weekly.description,
    location: "",
    meeting_url: null,
    participants: [],
    epic_id: null,
    color: null,
    all_day: false,
    start_value: "2026-03-02T08:00:00Z",
    end_value: "2026-03-02T08:30:00Z",
    timezone: weekly.timezone,
    recurring: true,
    ...overrides,
  });
  const iso = (value: string) => new Date(value).toISOString();

  test("keeps the series' own start and end", async () => {
    const update = vi.spyOn(api, "updatePlannerEvent").mockResolvedValue(weekly);
    render(<EventEditor {...props} occurrence={occurrenceOf()} series={weekly} onDone={vi.fn()} />);
    await userEvent.click(screen.getByLabelText("Entire series"));
    await userEvent.clear(screen.getByLabelText("Title"));
    await userEvent.type(screen.getByLabelText("Title"), "Stand-up");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(update).toHaveBeenCalledWith(
      "standup",
      expect.objectContaining({
        expected_revision: 2,
        title: "Stand-up",
        start_value: iso(weekly.start_value),
        end_value: iso(weekly.end_value),
        recurrence_rule: "FREQ=WEEKLY;COUNT=20",
      }),
      "",
    );
  });

  test("from a replaced occurrence, shows the series' details and dates and keeps what was typed", async () => {
    const update = vi.spyOn(api, "updatePlannerEvent").mockResolvedValue(weekly);
    const replace = vi.spyOn(api, "replacePlannerEventOccurrence").mockResolvedValue(weekly);
    const moved = occurrenceOf({
      title: "Standup (moved)",
      description: "Moved to Wednesday",
      location: "Room 2",
      start_value: "2026-03-04T10:00:00Z",
      end_value: "2026-03-04T11:00:00Z",
    });
    render(<EventEditor {...props} occurrence={moved} series={weekly} onDone={vi.fn()} />);
    expect(screen.getByLabelText("Title")).toHaveProperty("value", "Standup (moved)");
    await userEvent.type(screen.getByLabelText("Location"), " east");
    await userEvent.click(screen.getByLabelText("Entire series"));
    expect(screen.getByLabelText("Title")).toHaveProperty("value", "Standup");
    expect(screen.getByLabelText("Description")).toHaveProperty("value", "Daily sync");
    expect(screen.getByLabelText("Location")).toHaveProperty("value", "Room 2 east");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(replace).not.toHaveBeenCalled();
    expect(update).toHaveBeenCalledWith(
      "standup",
      expect.objectContaining({
        title: "Standup",
        description: "Daily sync",
        location: "Room 2 east",
        start_value: iso(weekly.start_value),
        end_value: iso(weekly.end_value),
      }),
      "",
    );

    // Back to the occurrence: its own dates and details again.
    await userEvent.click(screen.getByLabelText("This occurrence"));
    expect(screen.getByLabelText("Title")).toHaveProperty("value", "Standup (moved)");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(replace).toHaveBeenCalledWith(
      "standup",
      2,
      moved.occurrence_key,
      expect.objectContaining({
        title: "Standup (moved)",
        location: "Room 2 east",
        start_value: iso(moved.start_value),
        end_value: iso(moved.end_value),
        recurrence_rule: null,
      }),
      "",
    );
  });
});

describe("This and following events", () => {
  const weekly: PlannerEvent = {
    id: "standup",
    series_id: null,
    title: "Standup",
    description: "Daily sync",
    location: "",
    meeting_url: null,
    participants: [],
    epic_id: null,
    color: null,
    all_day: false,
    start_value: "2026-01-05T08:00:00Z",
    end_value: "2026-01-05T08:30:00Z",
    timezone: "Europe/Zurich",
    recurrence_rule: "FREQ=WEEKLY;COUNT=20",
    revision: 2,
    created_at: "",
    updated_at: "",
    archived_at: null,
    trashed_at: null,
  };
  const third: EventOccurrence = {
    event_id: "standup",
    series_id: "standup",
    occurrence_key: "2026-01-19",
    title: weekly.title,
    description: weekly.description,
    location: "",
    meeting_url: null,
    participants: [],
    epic_id: null,
    color: null,
    all_day: false,
    start_value: "2026-01-19T08:00:00Z",
    end_value: "2026-01-19T08:30:00Z",
    timezone: weekly.timezone,
    recurring: true,
  };

  test("sits between the two other choices and is reached with the arrow keys", async () => {
    render(<EventEditor {...props} occurrence={third} series={weekly} onDone={vi.fn()} />);
    const choices = screen.getAllByRole("radio");
    expect(choices.map((choice) => choice.closest("label")?.textContent?.trim())).toEqual([
      "This occurrence",
      "This and following events",
      "Entire series",
    ]);
    expect(screen.getByRole("group", { name: "Edit" })).toBeTruthy();
    expect(screen.queryByLabelText("Repeat")).toBeNull();
    choices[0].focus();
    await userEvent.keyboard("{ArrowDown}");
    expect(screen.getByLabelText("This and following events")).toHaveProperty("checked", true);
    expect(document.activeElement).toBe(screen.getByLabelText("This and following events"));
    // The occurrence's own dates stay, and how the events repeat from here on can be changed.
    expect((screen.getByLabelText("Start day") as HTMLInputElement).value).toBe("19/01/2026");
    // A rule with a count is one the menu keeps as written.
    expect(screen.getByLabelText("Repeat")).toHaveProperty("value", "custom");
    expect(screen.getByRole("button", { name: "Delete this and following" })).toBeTruthy();
    await userEvent.keyboard("{ArrowDown}");
    expect(screen.getByLabelText("Entire series")).toHaveProperty("checked", true);
    expect(screen.getByRole("button", { name: "Archive" })).toBeTruthy();
  });

  test("saves the occurrence's new time with the series' rule, for it and the later ones", async () => {
    const replace = vi.spyOn(api, "replacePlannerEventOccurrence").mockResolvedValue(weekly);
    const update = vi.spyOn(api, "updatePlannerEvent").mockResolvedValue(weekly);
    const done = vi.fn();
    render(<EventEditor {...props} occurrence={third} series={weekly} onDone={done} />);
    await userEvent.click(screen.getByLabelText("This and following events"));
    fireEvent.change(screen.getByLabelText("Start time"), { target: { value: "14:00" } });
    fireEvent.change(screen.getByLabelText("End time"), { target: { value: "14:30" } });
    await userEvent.type(screen.getByLabelText("Location"), "Room 2");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(replace).toHaveBeenCalledWith(
      "standup",
      2,
      "2026-01-19",
      expect.objectContaining({
        title: "Standup",
        location: "Room 2",
        start_value: "2026-01-19T14:00:00.000Z",
        end_value: "2026-01-19T14:30:00.000Z",
        timezone: "Europe/Zurich",
        // Unchanged, so the planner continues the series' own count from here.
        recurrence_rule: "FREQ=WEEKLY;COUNT=20",
      }),
      "",
      "following",
    );
    expect(update).not.toHaveBeenCalled();
    await waitFor(() => expect(done).toHaveBeenCalled());
  });

  test("a new repeat applies from the occurrence on", async () => {
    const replace = vi.spyOn(api, "replacePlannerEventOccurrence").mockResolvedValue(weekly);
    render(<EventEditor {...props} occurrence={third} series={weekly} onDone={vi.fn()} />);
    await userEvent.click(screen.getByLabelText("This and following events"));
    fireEvent.change(screen.getByLabelText("Every"), { target: { value: "2" } });
    fireEvent.change(screen.getByLabelText("Repeat until"), { target: { value: "2026-06-30" } });
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(replace).toHaveBeenCalledWith(
      "standup",
      2,
      "2026-01-19",
      expect.objectContaining({ recurrence_rule: "FREQ=WEEKLY;INTERVAL=2;UNTIL=20260630" }),
      "",
      "following",
    );
  });

  test("deletes the occurrence and the later ones, not the series", async () => {
    const cancel = vi.spyOn(api, "cancelPlannerEventOccurrence").mockResolvedValue(weekly);
    const archive = vi.spyOn(api, "archivePlannerEvent").mockResolvedValue(weekly);
    const done = vi.fn();
    render(<EventEditor {...props} occurrence={third} series={weekly} onDone={done} />);
    await userEvent.click(screen.getByLabelText("This and following events"));
    await userEvent.click(screen.getByRole("button", { name: "Delete this and following" }));
    expect(cancel).toHaveBeenCalledWith("standup", 2, "2026-01-19", "", "following");
    expect(archive).not.toHaveBeenCalled();
    await waitFor(() => expect(done).toHaveBeenCalled());

    // One occurrence alone is still cancelled on its own.
    cleanup();
    cancel.mockClear();
    render(<EventEditor {...props} occurrence={third} series={weekly} onDone={done} />);
    await userEvent.click(screen.getByRole("button", { name: "Delete occurrence" }));
    expect(cancel).toHaveBeenCalledWith("standup", 2, "2026-01-19", "");
  });

  test("an event that doesn't repeat has no such choice", () => {
    const once = { ...weekly, recurrence_rule: null };
    render(
      <EventEditor
        {...props}
        occurrence={{ ...third, occurrence_key: "2026-01-05", recurring: false }}
        series={once}
        onDone={vi.fn()}
      />,
    );
    expect(screen.queryByRole("radio")).toBeNull();
    expect(screen.queryByText("This and following events")).toBeNull();
    expect(screen.getByRole("button", { name: "Archive" })).toBeTruthy();
  });
});

const seriesOf = (overrides: Partial<PlannerEvent> = {}): PlannerEvent => ({
  id: "series",
  series_id: null,
  title: "Sync",
  description: "",
  location: "",
  meeting_url: null,
  participants: [],
  epic_id: null,
  color: null,
  all_day: false,
  start_value: "2026-11-12T09:00:00Z",
  end_value: "2026-11-12T10:00:00Z",
  timezone: "UTC",
  recurrence_rule: null,
  revision: 1,
  created_at: "",
  updated_at: "",
  archived_at: null,
  trashed_at: null,
  ...overrides,
});
const value = (label: string) => (screen.getByLabelText(label) as HTMLInputElement).value;

describe("All day", () => {
  test("ticking it on a new timed event saves a range the planner accepts", async () => {
    const create = vi.spyOn(api, "createPlannerEvent").mockResolvedValue(seriesOf());
    render(<EventEditor {...props} onDone={vi.fn()} />);
    await userEvent.type(screen.getByLabelText("Title"), "Offsite");
    await userEvent.click(screen.getByLabelText("All day"));
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({ all_day: true, start_value: "2026-11-12", end_value: "2026-11-13" }),
      "",
    );
  });
  test("keeps the local day of an event shortly after midnight", async () => {
    clock.zone = "Europe/Zurich";
    render(
      <EventEditor
        {...props}
        series={seriesOf({ start_value: "2026-11-12T23:30:00Z", end_value: "2026-11-13T00:30:00Z" })}
        onDone={vi.fn()}
      />,
    );
    expect(value("Start day")).toBe("13/11/2026");
    await userEvent.click(screen.getByLabelText("All day"));
    expect(value("Start day")).toBe("13/11/2026");
    expect(value("End day")).toBe("14/11/2026");
  });
  test("unticking it keeps days you edited and uses 09:00 to 10:00", async () => {
    render(
      <EventEditor
        {...props}
        series={seriesOf({ all_day: true, start_value: "2026-11-12", end_value: "2026-11-13" })}
        onDone={vi.fn()}
      />,
    );
    fireEvent.change(screen.getByLabelText("Start day"), { target: { value: "20/11/2026" } });
    await userEvent.click(screen.getByLabelText("All day"));
    expect(value("Start day")).toBe("20/11/2026");
    expect(value("End day")).toBe("20/11/2026");
    expect(value("Start time")).toBe("09:00");
    expect(value("End time")).toBe("10:00");
  });
});

describe("validation", () => {
  test("an end before the start or a fractional interval can't be saved", async () => {
    render(<EventEditor {...props} onDone={vi.fn()} />);
    await userEvent.type(screen.getByLabelText("Title"), "Review");
    fireEvent.change(screen.getByLabelText("End time"), { target: { value: "08:00" } });
    expect(screen.getByText("End must be after start.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Save" }).matches(":disabled")).toBe(true);
    fireEvent.change(screen.getByLabelText("End time"), { target: { value: "11:00" } });
    await userEvent.selectOptions(screen.getByLabelText("Repeat"), "daily");
    fireEvent.change(screen.getByLabelText("Every"), { target: { value: "1.5" } });
    expect(screen.getByText("Repeat every 1 to 366 periods.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Save" }).matches(":disabled")).toBe(true);
  });
});

describe("repeat rules", () => {
  test("rules the menu can't build stay as written apart from the part edited", () => {
    expect(repeatFrom("FREQ=YEARLY")).toBe("yearly");
    expect(repeatFrom("FREQ=WEEKLY;BYDAY=MO,WE,FR")).toBe("custom");
    expect(repeatFrom("FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR")).toBe("weekdays");
    expect(recurrence("yearly", 1, "2030-01-01", "FREQ=YEARLY", { until: true })).toBe("FREQ=YEARLY;UNTIL=20300101");
    expect(recurrence("custom", 1, "2026-12-31", "FREQ=WEEKLY;BYDAY=MO,WE,FR;WKST=SU", { until: true })).toBe(
      "FREQ=WEEKLY;BYDAY=MO,WE,FR;WKST=SU;UNTIL=20261231",
    );
    expect(recurrence("custom", 2, "", "FREQ=MONTHLY;BYMONTHDAY=-1;COUNT=6", { interval: true })).toBe(
      "FREQ=MONTHLY;BYMONTHDAY=-1;COUNT=6;INTERVAL=2",
    );
    expect(recurrence("custom", 1, "2027-01-01", "FREQ=DAILY;COUNT=6", { until: true })).toBe(
      "FREQ=DAILY;UNTIL=20270101",
    );
  });
  test("setting an end date on a yearly birthday keeps it yearly", async () => {
    const update = vi.spyOn(api, "updatePlannerEvent").mockResolvedValue(seriesOf());
    render(
      <EventEditor
        {...props}
        series={seriesOf({
          all_day: true,
          start_value: "2026-11-12",
          end_value: "2026-11-13",
          recurrence_rule: "FREQ=YEARLY",
        })}
        onDone={vi.fn()}
      />,
    );
    expect(value("Repeat")).toBe("yearly");
    fireEvent.change(screen.getByLabelText("Repeat until"), { target: { value: "2040-01-01" } });
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(update).toHaveBeenCalledWith(
      "series",
      expect.objectContaining({ recurrence_rule: "FREQ=YEARLY;UNTIL=20400101" }),
      "",
    );
  });
});

describe("unsaved changes", () => {
  test("the draft is dirty after an edit and asks before it is dropped", async () => {
    let draft: EventDraft | null = null;
    const ask = vi.fn().mockResolvedValue(false),
      original = useUi.getState().ask;
    useUi.setState({ ask });
    onTestFinished(() => useUi.setState({ ask: original }));
    render(<EventEditor {...props} series={seriesOf()} onDone={vi.fn()} onDraft={(next) => (draft = next)} />);
    expect(draft!.dirty()).toBe(false);
    expect(await draft!.leave()).toBe(true);
    await userEvent.type(screen.getByLabelText("Description"), "Agenda");
    expect(draft!.dirty()).toBe(true);
    expect(await draft!.leave()).toBe(false);
    expect(ask).toHaveBeenCalledWith(expect.objectContaining({ title: "Discard event changes?" }));
  });
  test("a series changed elsewhere offers to reload instead of overwriting it", async () => {
    const reload = vi.fn();
    const update = vi.spyOn(api, "updatePlannerEvent").mockResolvedValue(seriesOf());
    render(
      <EventEditor
        {...props}
        series={seriesOf()}
        latest={seriesOf({ revision: 2, end_value: "2026-11-12T11:00:00Z" })}
        onDone={vi.fn()}
        onReload={reload}
      />,
    );
    expect(screen.getByText(/This event changed elsewhere/)).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(update).toHaveBeenCalledWith("series", expect.objectContaining({ expected_revision: 1 }), "");
    await userEvent.click(screen.getByRole("button", { name: "Reload latest" }));
    expect(reload).toHaveBeenCalled();
  });
});

describe("synced calendars", () => {
  const calendars = [
    { id: "cal-personal", label: "Personal (iCloud)", writable: true },
    { id: "cal-holidays", label: "Holidays (iCloud)", writable: false },
  ];
  const local: PlannerEvent = {
    id: "local",
    series_id: null,
    title: "Lunch",
    description: "",
    location: "",
    meeting_url: null,
    participants: [],
    epic_id: null,
    color: null,
    all_day: false,
    start_value: "2026-11-12T12:00:00Z",
    end_value: "2026-11-12T13:00:00Z",
    timezone: "UTC",
    recurrence_rule: null,
    revision: 4,
    created_at: "",
    updated_at: "",
    archived_at: null,
    trashed_at: null,
  };
  const synced = (over: Partial<SyncEventView> = {}): SyncEventView => ({
    event_id: "local",
    calendar_id: "cal-personal",
    account_id: "account",
    state: "synced",
    read_only: null,
    read_only_explanation: null,
    times_only: false,
    pending: false,
    create_refused: false,
    unsendable: null,
    ...over,
  });

  test("without a calendar account there is no calendar to choose", () => {
    render(<EventEditor {...props} onDone={vi.fn()} />);
    expect(screen.queryByLabelText("Calendar")).toBeNull();
  });

  test("a new event is kept in Mosaic only unless a synced calendar is chosen", async () => {
    const create = vi.spyOn(api, "createPlannerEvent").mockResolvedValue(local),
      inCalendar = vi.spyOn(calendarSync, "createEvent").mockResolvedValue(local);
    const done = vi.fn();
    render(<EventEditor {...props} calendars={calendars} onDone={done} />);
    const picker = screen.getByLabelText("Calendar") as HTMLSelectElement;
    // Calendars that can't take events from Mosaic are not offered.
    expect([...picker.options].map((option) => option.textContent)).toEqual([
      "Mosaic only (not synced)",
      "Personal (iCloud)",
    ]);
    expect(screen.getByText("Kept in this vault only.")).toBeTruthy();
    await userEvent.type(screen.getByLabelText("Title"), "Walk");
    await userEvent.selectOptions(picker, "cal-personal");
    expect(screen.getByText("Saved here first, then sent to the calendar account at the next sync.")).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(done).toHaveBeenCalled());
    expect(inCalendar).toHaveBeenCalledWith(expect.objectContaining({ title: "Walk" }), "cal-personal", "");
    expect(create).not.toHaveBeenCalled();
  });

  test("a local event moves into a synced calendar, with its other edits, in one request", async () => {
    const update = vi.spyOn(api, "updatePlannerEvent").mockResolvedValue({ ...local, revision: 5 }),
      move = vi.spyOn(calendarSync, "moveEvent").mockResolvedValue(synced({ state: "pending_create", pending: true }));
    const done = vi.fn();
    let draft: EventDraft | null = null;
    render(
      <EventEditor
        {...props}
        series={local}
        calendars={calendars}
        onDone={done}
        onDraft={(next) => {
          draft = next;
        }}
      />,
    );
    await userEvent.selectOptions(screen.getByLabelText("Calendar"), "cal-personal");
    // The choice alone is an unsaved edit.
    expect(draft!.dirty()).toBe(true);
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(done).toHaveBeenCalled());
    expect(move).toHaveBeenCalledWith("local", "cal-personal", null, "");

    cleanup();
    move.mockClear();
    render(<EventEditor {...props} series={local} calendars={calendars} onDone={done} />);
    await userEvent.type(screen.getByLabelText("Title"), " out");
    await userEvent.selectOptions(screen.getByLabelText("Calendar"), "cal-personal");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(move).toHaveBeenCalledTimes(1));
    expect(move).toHaveBeenCalledWith(
      "local",
      "cal-personal",
      expect.objectContaining({ title: "Lunch out", expected_revision: 4 }),
      "",
    );
    // Never saved on their own first: a refused move would leave them saved and the editor a revision behind.
    expect(update).not.toHaveBeenCalled();
  });

  test("a move the planner refuses is said in its words, and the editor stays open", async () => {
    vi.spyOn(calendarSync, "moveEvent").mockRejectedValue({
      code: "invalid",
      message: "events can only be added to a calendar that is being synced",
    });
    const done = vi.fn();
    render(<EventEditor {...props} series={local} calendars={calendars} onDone={done} />);
    await userEvent.selectOptions(screen.getByLabelText("Calendar"), "cal-personal");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    expect((await screen.findByRole("alert")).textContent).toBe(
      "events can only be added to a calendar that is being synced",
    );
    expect(done).not.toHaveBeenCalled();
  });

  test("a refused move saves none of the other edits, and the next Save is no conflict", async () => {
    resetMock();
    const account = await calendarSync.connectCaldav({
      name: "",
      server: "https://caldav.icloud.com",
      username: "ada@example.com",
      password: "app-password-for-the-test",
      timezone: "UTC",
    });
    const [personal, work] = account.calendars;
    // Only "Personal" is synced: a move into "Work" is refused by the planner.
    await calendarSync.setCalendar(personal.id, { enabled: true });
    const { revision: _revision, created_at: _made, updated_at: _changed, id: _id, ...fields } = local;
    const lunch = (await api.createPlannerEvent({
      title: fields.title,
      description: "",
      location: "",
      meeting_url: null,
      participants: [],
      epic_id: null,
      color: null,
      all_day: false,
      start_value: fields.start_value,
      end_value: fields.end_value,
      timezone: "UTC",
      recurrence_rule: null,
    })) as PlannerEvent;
    const stored = async () =>
      ((await api.plannerEvents(false, true)) as PlannerEvent[]).find((event) => event.id === lunch.id)!;
    const offered = [
      { id: personal.id, label: "Personal", writable: true },
      { id: work.id, label: "Work", writable: true },
    ];
    const update = vi.spyOn(api, "updatePlannerEvent"),
      done = vi.fn();
    render(<EventEditor {...props} series={lunch} calendars={offered} onDone={done} />);
    await userEvent.type(screen.getByLabelText("Title"), " out");
    await userEvent.selectOptions(screen.getByLabelText("Calendar"), work.id);
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    expect((await screen.findByRole("alert")).textContent).toBe(
      "events can only be added to a calendar that is being synced",
    );
    expect(done).not.toHaveBeenCalled();
    // Nothing was saved: the event is as it was, at the revision the editor holds.
    expect(await stored()).toMatchObject({ title: "Lunch", revision: lunch.revision });
    expect(update).not.toHaveBeenCalled();

    // The same editor, a calendar that takes it: saved and moved, with no "changed elsewhere".
    await userEvent.selectOptions(screen.getByLabelText("Calendar"), personal.id);
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(done).toHaveBeenCalled());
    expect(await stored()).toMatchObject({ title: "Lunch out", revision: lunch.revision + 1 });
    expect((await calendarSync.eventInfos()).find((info) => info.event_id === lunch.id)).toMatchObject({
      calendar_id: personal.id,
      state: "pending_create",
    });
  });

  test("only a whole repeating event can be put into a synced calendar", async () => {
    const series = { ...local, recurrence_rule: "FREQ=WEEKLY" };
    const occurrence: EventOccurrence = {
      ...series,
      event_id: "local",
      series_id: "local",
      occurrence_key: "2026-11-19T12:00:00Z",
      start_value: "2026-11-19T12:00:00Z",
      end_value: "2026-11-19T13:00:00Z",
      recurring: true,
    };
    const move = vi.spyOn(calendarSync, "moveEvent").mockResolvedValue(synced()),
      replace = vi.spyOn(api, "replacePlannerEventOccurrence").mockResolvedValue(series);
    const done = vi.fn();
    render(<EventEditor {...props} series={series} occurrence={occurrence} calendars={calendars} onDone={done} />);
    const picker = screen.getByLabelText("Calendar") as HTMLSelectElement;
    expect(picker.disabled).toBe(true);
    expect(screen.getByText("Choose “Entire series” to put a repeating event into a synced calendar.")).toBeTruthy();
    await userEvent.click(screen.getByRole("radio", { name: "Entire series" }));
    expect(picker.disabled).toBe(false);
    await userEvent.selectOptions(picker, "cal-personal");
    // Back to one occurrence: the choice is dropped, and saving changes that occurrence only.
    await userEvent.click(screen.getByRole("radio", { name: "This occurrence" }));
    expect(picker.value).toBe("");
    await userEvent.type(screen.getByLabelText("Title"), "!");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(done).toHaveBeenCalled());
    expect(replace).toHaveBeenCalledTimes(1);
    expect(move).not.toHaveBeenCalled();
  });

  test("a synced event shows its calendar and stays in it", () => {
    render(<EventEditor {...props} series={local} calendars={calendars} sync={synced()} onDone={vi.fn()} />);
    const picker = screen.getByLabelText("Calendar") as HTMLSelectElement;
    expect(picker.disabled).toBe(true);
    expect(picker.selectedOptions[0].textContent).toBe("Personal (iCloud)");
    expect(screen.getByText("Synced. An event stays in the calendar it is in.")).toBeTruthy();
    expect((screen.getByRole("button", { name: "Save" }) as HTMLButtonElement).disabled).toBe(false);
    cleanup();

    render(
      <EventEditor
        {...props}
        series={local}
        calendars={calendars}
        sync={synced({ pending: true, calendar_id: "cal-gone" })}
        onDone={vi.fn()}
      />,
    );
    // Its calendar is no longer among the synced ones: it is still named as one.
    expect((screen.getByLabelText("Calendar") as HTMLSelectElement).selectedOptions[0].textContent).toBe(
      "A synced calendar",
    );
    expect(screen.getByText("Synced. A change made in Mosaic is waiting to be sent.")).toBeTruthy();
  });

  test("sync state that arrives after the editor opened is no unsaved edit", () => {
    let draft: EventDraft | null = null;
    const editor = (sync: SyncEventView | null) => (
      <EventEditor
        {...props}
        series={local}
        calendars={calendars}
        sync={sync}
        onDone={vi.fn()}
        onDraft={(next) => {
          draft = next;
        }}
      />
    );
    const { rerender } = render(editor(null));
    expect((screen.getByLabelText("Calendar") as HTMLSelectElement).value).toBe("");
    rerender(editor(synced({ pending: true })));
    const picker = screen.getByLabelText("Calendar") as HTMLSelectElement;
    expect(picker.value).toBe("cal-personal");
    expect(picker.disabled).toBe(true);
    expect(draft!.dirty()).toBe(false);
  });

  test("an event the account refused says so", () => {
    render(
      <EventEditor
        {...props}
        series={local}
        calendars={calendars}
        sync={synced({ state: "pending_create", create_refused: true })}
        onDone={vi.fn()}
      />,
    );
    expect(
      screen.getByText("The calendar account refused this event, so it is in Mosaic only. Changing it sends it again."),
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: "Save" })).toBeTruthy();
  });

  test("a read-only event opens read-only with the reason, and offers no change", async () => {
    const update = vi.spyOn(api, "updatePlannerEvent"),
      archive = vi.spyOn(api, "archivePlannerEvent");
    const close = vi.fn();
    render(
      <EventEditor
        {...props}
        series={local}
        calendars={calendars}
        sync={synced({
          read_only: "has_attendees",
          read_only_explanation: "it has attendees, and changing it could send them e-mail",
        })}
        onClose={close}
        onDone={vi.fn()}
      />,
    );
    expect(
      screen.getByText(
        "This event can't be changed here because it has attendees, and changing it could send them e-mail.",
      ),
    ).toBeTruthy();
    expect(screen.getByLabelText("Title").matches(":disabled")).toBe(true);
    expect(screen.getByLabelText("Calendar").matches(":disabled")).toBe(true);
    expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Archive" })).toBeNull();
    // The only buttons close the editor: its history is there to read (nothing in it restores an
    // older version), and no key saves what the fields show.
    await screen.findByText(/^Activity/);
    expect(
      screen.getAllByRole("button").map((button) => button.getAttribute("aria-label") ?? button.textContent),
    ).toEqual(["Close event editor", "Close"]);
    fireEvent.keyDown(screen.getByLabelText("Title"), { key: "Enter" });
    fireEvent.keyDown(screen.getByLabelText("Title"), { key: "s", metaKey: true });
    fireEvent.keyDown(document.body, { key: "s", metaKey: true });
    await userEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(close).toHaveBeenCalledTimes(1);
    expect(update).not.toHaveBeenCalled();
    expect(archive).not.toHaveBeenCalled();
    cleanup();

    // A reason this version has no sentence for is still a reason.
    render(
      <EventEditor
        {...props}
        series={local}
        sync={synced({ read_only: "unreadable", read_only_explanation: null })}
        onDone={vi.fn()}
      />,
    );
    expect(screen.getByText("This event can't be changed here because it is read-only in Mosaic.")).toBeTruthy();
  });

  test("a series whose times are fixed keeps only its times locked, and saves them as stored", async () => {
    const daily: PlannerEvent = { ...local, recurrence_rule: "FREQ=DAILY;COUNT=5" };
    const update = vi.spyOn(api, "updatePlannerEvent").mockResolvedValue({ ...daily, revision: 5 });
    const second: EventOccurrence = {
      event_id: "local",
      series_id: "local",
      occurrence_key: "2026-11-13T12:00:00Z",
      title: daily.title,
      description: daily.description,
      location: "",
      meeting_url: null,
      participants: [],
      epic_id: null,
      color: null,
      all_day: false,
      start_value: "2026-11-13T12:00:00Z",
      end_value: "2026-11-13T13:00:00Z",
      timezone: "UTC",
      recurring: true,
    };
    render(
      <EventEditor
        {...props}
        occurrence={second}
        series={daily}
        calendars={calendars}
        sync={synced({
          read_only: "series_times_fixed",
          read_only_explanation: "it has changed or skipped occurrences",
          times_only: true,
        })}
        onDone={vi.fn()}
      />,
    );
    // One occurrence can change in full; "this and following" would change the series' times.
    expect(screen.getByLabelText("This and following events").matches(":disabled")).toBe(true);
    expect(screen.getByLabelText("Start time").matches(":disabled")).toBe(false);
    await userEvent.click(screen.getByLabelText("Entire series"));
    expect(
      screen.getByText(
        "The times and repetition of this series can't be changed here because it has changed or skipped occurrences. Its other details, and single occurrences, can.",
      ),
    ).toBeTruthy();
    for (const name of ["All day", "Start day", "Start time", "End day", "End time", "Repeat"]) {
      expect(screen.getByLabelText(name).matches(":disabled"), name).toBe(true);
    }
    expect(screen.getByLabelText("Title").matches(":disabled")).toBe(false);
    await userEvent.clear(screen.getByLabelText("Title"));
    await userEvent.type(screen.getByLabelText("Title"), "Long lunch");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(update).toHaveBeenCalledWith(
      "local",
      expect.objectContaining({
        title: "Long lunch",
        all_day: false,
        start_value: daily.start_value,
        end_value: daily.end_value,
        timezone: "UTC",
        recurrence_rule: "FREQ=DAILY;COUNT=5",
      }),
      "",
    );
  });

  test("a change the calendar service can't take says so until the event changes", () => {
    const editor = (sync: SyncEventView) => (
      <EventEditor {...props} series={local} calendars={calendars} sync={sync} onDone={vi.fn()} />
    );
    const notice =
      "The calendar service can't take this change, so none of it was sent: it has too many participants. Change the event again to retry.";
    const { rerender } = render(editor(synced({ pending: true, unsendable: "it has too many participants" })));
    expect(screen.getByText(notice)).toBeTruthy();
    expect(screen.getByLabelText("Title").matches(":disabled")).toBe(false);
    rerender(editor(synced()));
    expect(screen.queryByText(notice)).toBeNull();
  });
});
