import { expect, test } from "vitest";
import type { PlannerWorkSession } from "../../ipc/types";
import { workSessionDraft, workSessionError, workSessionUpdate } from "./workSessionModel";

const session = (overrides: Partial<PlannerWorkSession> = {}): PlannerWorkSession => ({
  id: "session-1",
  task_id: "task-1",
  all_day: false,
  start_value: "2026-10-27T08:07:00Z",
  end_value: "2026-10-27T09:43:00Z",
  timezone: "Europe/Zurich",
  state: "planned",
  revision: 3,
  created_at: "",
  updated_at: "",
  ...overrides,
});

test("work-session editing preserves exact non-quarter-hour values", () => {
  const original = session(),
    draft = workSessionDraft(original, "Europe/Zurich");
  expect(draft).toMatchObject({ day: "2026-10-27", startTime: "09:07", endTime: "10:43" });
  expect(workSessionError(draft, "Europe/Zurich")).toBeNull();
  expect(workSessionUpdate(original, draft, "Europe/Zurich")).toMatchObject({
    expected_revision: 3,
    start_value: "2026-10-27T08:07:00.000Z",
    end_value: "2026-10-27T09:43:00.000Z",
  });
});

test("all-day work sessions use an exclusive next-day end", () => {
  const original = session({ all_day: true, start_value: "2026-10-27", end_value: "2026-10-28" }),
    draft = workSessionDraft(original);
  expect(workSessionUpdate(original, draft)).toMatchObject({
    all_day: true,
    start_value: "2026-10-27",
    end_value: "2026-10-28",
  });
});

test("editing a multi-day all-day session keeps its length", () => {
  const original = session({ all_day: true, start_value: "2026-12-07", end_value: "2026-12-10" }),
    draft = { ...workSessionDraft(original), day: "2026-12-14" };
  expect(workSessionUpdate(original, draft)).toMatchObject({ start_value: "2026-12-14", end_value: "2026-12-17" });
  expect(workSessionUpdate(session(), { ...draft, allDay: true })).toMatchObject({ end_value: "2026-12-15" });
});

test("work sessions reject reversed exact times", () => {
  expect(workSessionError({ day: "2026-10-27", startTime: "10:01", endTime: "10:00", allDay: false }, "UTC")).toBe(
    "End time must be after start time.",
  );
});

test("work sessions are edited on the viewer's clock and keep their stored zone", () => {
  const original = session({ timezone: "America/New_York" }),
    draft = workSessionDraft(original, "Europe/Zurich");
  expect(draft).toMatchObject({ startTime: "09:07", endTime: "10:43" });
  expect(workSessionUpdate(original, { ...draft, startTime: "09:37" }, "Europe/Zurich")).toMatchObject({
    start_value: "2026-10-27T08:37:00.000Z",
    timezone: "America/New_York",
  });
});
