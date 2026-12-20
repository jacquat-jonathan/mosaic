// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../../ipc/api";
import type { PlannerTask, PlannerWorkSession } from "../../ipc/types";
import { useVault } from "../../state/vault";
import { localInstant } from "./calendarModel";
import { spokenSlot, spokenDay } from "./calendarKeys";

vi.mock("./zonedTime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./zonedTime")>()),
  viewerZone: () => "UTC",
}));
import { ScheduleTaskDialog } from "./ScheduleTaskDialog";

const task = (overrides: Partial<PlannerTask> = {}) => ({
  id: "task-1",
  title: "Write the guide",
  status: "new" as PlannerTask["status"],
  estimate_minutes: 90 as number | null,
  ...overrides,
});
const created = { id: "session-1" } as PlannerWorkSession;
const open = (overrides: Partial<PlannerTask> = {}, initialDay: string | null = "2026-11-05") => {
  const onClose = vi.fn(),
    onScheduled = vi.fn();
  render(
    <ScheduleTaskDialog
      task={task(overrides)}
      initialDay={initialDay ?? undefined}
      onClose={onClose}
      onScheduled={onScheduled}
    />,
  );
  return { onClose, onScheduled };
};
const schedule = () => screen.getByRole("button", { name: "Schedule" });

beforeEach(() => {
  useVault.setState({ vault: { root: "/vault", name: "Vault" } });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("Schedule… for a task", () => {
  it("asks for the day and the time, and adds a work session as long as the estimate", async () => {
    const create = vi.spyOn(api, "createPlannerWorkSession").mockResolvedValue(created);
    const { onScheduled, onClose } = open();
    const dialog = screen.getByRole("dialog", { name: "Schedule “Write the guide”" });
    expect(dialog.textContent).toContain("1.5 hours long like the task's estimate");
    expect(screen.getByLabelText("Day")).toHaveProperty("value", "2026-11-05");
    expect(screen.getByLabelText("Start time")).toHaveProperty("value", "09:00");
    fireEvent.change(screen.getByLabelText("Day"), { target: { value: "2026-11-06" } });
    fireEvent.change(screen.getByLabelText("Start time"), { target: { value: "14:30" } });
    await userEvent.click(schedule());
    expect(create).toHaveBeenCalledWith(
      {
        task_id: "task-1",
        all_day: false,
        start_value: localInstant("2026-11-06", 14.5),
        end_value: localInstant("2026-11-06", 16),
        timezone: "UTC",
      },
      expect.any(String),
    );
    await waitFor(() => expect(onScheduled).toHaveBeenCalledWith(spokenSlot("2026-11-06", 14.5, 16)));
    // Closing is the caller's: it says what was scheduled first.
    expect(onClose).not.toHaveBeenCalled();
  });

  it("schedules with Enter in a field", async () => {
    const create = vi.spyOn(api, "createPlannerWorkSession").mockResolvedValue(created);
    const { onScheduled } = open({ estimate_minutes: null });
    expect(screen.getByRole("dialog").textContent).toContain("Adds a one-hour work session");
    fireEvent.submit(screen.getByLabelText("Start time").closest("form")!);
    await waitFor(() => expect(onScheduled).toHaveBeenCalledWith(spokenSlot("2026-11-05", 9, 10)));
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("makes an all-day session, with no time to enter", async () => {
    const create = vi.spyOn(api, "createPlannerWorkSession").mockResolvedValue(created);
    const { onScheduled } = open({ estimate_minutes: 30 });
    expect(screen.getByRole("dialog").textContent).toContain("30 minutes long");
    await userEvent.click(screen.getByLabelText("All day"));
    expect(screen.queryByLabelText("Start time")).toBeNull();
    await userEvent.click(schedule());
    expect(create).toHaveBeenCalledWith(
      { task_id: "task-1", all_day: true, start_value: "2026-11-05", end_value: "2026-11-06", timezone: "UTC" },
      expect.any(String),
    );
    await waitFor(() => expect(onScheduled).toHaveBeenCalledWith(`${spokenDay("2026-11-05")}, all day`));
  });

  it("offers today when no day is given", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2026, 10, 4, 12));
    open({}, null);
    expect(screen.getByLabelText("Day")).toHaveProperty("value", "2026-11-04");
    expect(screen.getByRole("dialog").textContent).toContain("Times in UTC");
  });

  it("says what is missing and doesn't schedule without a day or a time", async () => {
    const create = vi.spyOn(api, "createPlannerWorkSession").mockResolvedValue(created);
    open({ estimate_minutes: 60 });
    expect(screen.getByRole("dialog").textContent).toContain("1 hour long");
    const day = screen.getByLabelText("Day"),
      time = screen.getByLabelText("Start time");
    const described = (field: HTMLElement) =>
      field
        .getAttribute("aria-describedby")!
        .split(" ")
        .map((id) => document.getElementById(id)?.textContent)
        .join(" ");
    fireEvent.change(time, { target: { value: "" } });
    expect(time.getAttribute("aria-invalid")).toBe("true");
    expect(described(time)).toBe("Enter a start time.");
    expect(schedule()).toHaveProperty("disabled", true);
    fireEvent.change(day, { target: { value: "" } });
    expect(day.getAttribute("aria-invalid")).toBe("true");
    expect(described(day)).toBe("Choose a day.");
    fireEvent.submit(day.closest("form")!);
    expect(create).not.toHaveBeenCalled();
  });

  it("refuses a task that is done", () => {
    const create = vi.spyOn(api, "createPlannerWorkSession").mockResolvedValue(created);
    open({ status: "done" });
    expect(screen.getByRole("alert").textContent).toBe("“Write the guide” is done, so it can't be scheduled.");
    expect(schedule()).toHaveProperty("disabled", true);
    fireEvent.submit(screen.getByLabelText("Day").closest("form")!);
    expect(create).not.toHaveBeenCalled();
  });

  it("keeps what was entered when the write fails, and can't be closed while it is being written", async () => {
    let fail!: (reason: unknown) => void;
    const create = vi.spyOn(api, "createPlannerWorkSession").mockImplementation(
      () =>
        new Promise((_resolve, reject) => {
          fail = reject;
        }),
    );
    const { onScheduled, onClose } = open();
    fireEvent.change(screen.getByLabelText("Start time"), { target: { value: "16:00" } });
    await userEvent.click(schedule());
    expect(screen.getByRole("button", { name: "Scheduling…" })).toHaveProperty("disabled", true);
    expect(screen.getByRole("button", { name: "Cancel" })).toHaveProperty("disabled", true);
    fireEvent.submit(screen.getByLabelText("Day").closest("form")!);
    expect(create).toHaveBeenCalledTimes(1);
    fail({ code: "conflict", message: "The planner changed" });
    expect((await screen.findByRole("alert")).textContent).toBe("The planner changed");
    expect(screen.getByLabelText("Start time")).toHaveProperty("value", "16:00");
    expect(onScheduled).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("says nothing once another vault is open", async () => {
    let finish!: () => void;
    vi.spyOn(api, "createPlannerWorkSession").mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = () => resolve(created);
        }),
    );
    const { onScheduled } = open();
    await userEvent.click(schedule());
    useVault.setState({ vault: { root: "/other", name: "Other" } });
    finish();
    await Promise.resolve();
    await Promise.resolve();
    expect(onScheduled).not.toHaveBeenCalled();
  });
});
