// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, test, vi } from "vitest";
import { api } from "../../ipc/api";
import { useVault } from "../../state/vault";
import { EventEditor } from "./EventEditor";
import type { EventOccurrence, PlannerEvent } from "../../ipc/types";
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
