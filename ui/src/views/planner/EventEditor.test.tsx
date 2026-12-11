// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, onTestFinished, test, vi } from "vitest";
import { api } from "../../ipc/api";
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
