// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { api } from "../../ipc/api";
import type { PlannerCalendarRange, PlannerWorkSession } from "../../ipc/types";
import { useSettings } from "../../state/settings";
import { useVault } from "../../state/vault";
import { CalendarView } from "./CalendarView";
import { isoDay } from "./calendarModel";

// The real calendar and week grid, against a store that checks revisions like the core does.
const today = new Date();
today.setHours(9, 0, 0, 0);
const start = today.toISOString(),
  minutes = (value: number) => new Date(today.getTime() + value * 60000).toISOString();
let stored: PlannerWorkSession;
/** Reloads wait for this, like the app's several reloads after each write. */
let reloadGate: Promise<void>;

const range = (): PlannerCalendarRange => ({
  from: isoDay(today),
  to: isoDay(today),
  events: [],
  work_sessions: [{ session: stored, task_title: "Write tests", task_status: "new", epic_id: null, color: null }],
  due_markers: [],
  unscheduled_tasks: [],
  workload: [],
});

beforeEach(() => {
  localStorage.clear();
  useVault.setState({ vault: { root: "/vault", name: "Vault" } });
  useSettings.setState({ weekStart: "monday" });
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  Element.prototype.setPointerCapture = vi.fn();
  stored = {
    id: "session-1",
    task_id: "task-1",
    all_day: false,
    start_value: start,
    end_value: minutes(60),
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    state: "planned",
    revision: 1,
    created_at: start,
    updated_at: start,
  };
  reloadGate = Promise.resolve();
  vi.spyOn(api, "plannerCalendarRange").mockImplementation(async () => {
    const snapshot = range();
    await reloadGate;
    return snapshot;
  });
  vi.spyOn(api, "calendarOverlayRange").mockResolvedValue({ subscriptions: [], occurrences: [] });
  vi.spyOn(api, "plannerEpics").mockResolvedValue([]);
  vi.spyOn(api, "plannerEvents").mockResolvedValue([]);
  vi.spyOn(api, "updatePlannerWorkSession").mockImplementation(async (_id, input) => {
    if (input.expected_revision !== stored.revision)
      throw { code: "conflict", message: "The work session changed elsewhere.", current_hash: null };
    stored = {
      ...stored,
      start_value: input.start_value,
      end_value: input.end_value,
      revision: stored.revision + 1,
    };
    return stored;
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const endHandle = () => screen.findByLabelText("Resize Write tests end in 15 minute steps");

test("three ArrowDown presses on a session's end add 45 minutes", async () => {
  render(<CalendarView initialMode="day" />);
  const handle = await endHandle();
  fireEvent.keyDown(handle, { key: "ArrowDown" });
  fireEvent.keyDown(handle, { key: "ArrowDown" });
  fireEvent.keyDown(handle, { key: "ArrowDown" });
  await waitFor(() => expect(stored.revision).toBe(4));
  expect(stored.end_value).toBe(minutes(105));
  expect(screen.queryByText(/changed elsewhere/)).toBeNull();
});

test("a second drag right after the first one builds on it, while the reload is still under way", async () => {
  render(<CalendarView initialMode="day" />);
  const handle = await endHandle();
  let release!: () => void;
  reloadGate = new Promise((resolve) => {
    release = resolve;
  });
  // 40 pixels an hour: 20 pixels are 30 minutes.
  fireEvent.pointerDown(handle, { button: 0, clientY: 100 });
  fireEvent.pointerMove(handle, { clientY: 120 });
  fireEvent.pointerUp(handle, { clientY: 120 });
  await waitFor(() => expect(stored.revision).toBe(2));
  const again = await endHandle();
  fireEvent.pointerDown(again, { button: 0, clientY: 100 });
  fireEvent.pointerUp(again, { clientY: 120 });
  await waitFor(() => expect(stored.revision).toBe(3));
  expect(stored.end_value).toBe(minutes(120));
  await act(async () => release());
  expect(screen.queryByText(/changed elsewhere/)).toBeNull();
});

test("a failed resize stays reported after a successful reload, until dismissed", async () => {
  render(<CalendarView initialMode="day" />);
  const handle = await endHandle();
  // Someone else changed the session.
  stored = { ...stored, revision: 7 };
  const loads = vi.mocked(api.plannerCalendarRange).mock.calls.length;
  fireEvent.keyDown(handle, { key: "ArrowDown" });
  expect(await screen.findByText(/The work session changed elsewhere\./)).toBeTruthy();
  await waitFor(() => expect(vi.mocked(api.plannerCalendarRange).mock.calls.length).toBeGreaterThan(loads));
  await act(async () => {
    await reloadGate;
  });
  expect(screen.getByText(/The work session changed elsewhere\./)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
  expect(screen.queryByText(/The work session changed elsewhere\./)).toBeNull();
  // The next resize starts from the reloaded revision.
  fireEvent.keyDown(await endHandle(), { key: "ArrowDown" });
  await waitFor(() => expect(stored.revision).toBe(8));
  expect(stored.end_value).toBe(minutes(75));
});
