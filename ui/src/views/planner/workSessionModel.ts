import type { PlannerWorkSession, UpdatePlannerWorkSession } from "../../ipc/types";
import { addDays, isoDay } from "./calendarModel";
import { fromZoned, toZoned, viewerZone } from "./zonedTime";
import { t } from "../../i18n";

export type WorkSessionDraft = {
  day: string;
  startTime: string;
  endTime: string;
  allDay: boolean;
};

/** Convert a wall-clock value in an IANA zone to an instant without quantizing its minutes. */
export const zonedInstant = fromZoned;

/** The editor shows times in the viewer's zone, where the grid draws them. */
export function workSessionDraft(session: PlannerWorkSession, zone: string = viewerZone()): WorkSessionDraft {
  if (session.all_day) return { day: session.start_value, startTime: "09:00", endTime: "10:00", allDay: true };
  const start = toZoned(session.start_value, zone);
  return { day: start.day, startTime: start.time, endTime: toZoned(session.end_value, zone).time, allDay: false };
}

export function workSessionError(draft: WorkSessionDraft, timezone: string): string | null {
  if (!draft.day) return t("Choose a day.");
  if (draft.allDay) return null;
  if (!draft.startTime || !draft.endTime) return t("Enter a start and end time.");
  if (
    Date.parse(fromZoned(draft.day, draft.endTime, timezone)) <=
    Date.parse(fromZoned(draft.day, draft.startTime, timezone))
  )
    return t("End time must be after start time.");
  return null;
}

export function workSessionUpdate(
  session: PlannerWorkSession,
  draft: WorkSessionDraft,
  zone: string = viewerZone(),
): UpdatePlannerWorkSession {
  // The editor only picks a start day: an all-day session that stays all-day keeps its length in days.
  const days = session.all_day
    ? Math.max(
        1,
        Math.round(
          (Date.parse(`${session.end_value}T00:00:00Z`) - Date.parse(`${session.start_value}T00:00:00Z`)) / 86400000,
        ),
      )
    : 1;
  return {
    expected_revision: session.revision,
    all_day: draft.allDay,
    start_value: draft.allDay ? draft.day : fromZoned(draft.day, draft.startTime, zone),
    end_value: draft.allDay
      ? isoDay(addDays(new Date(`${draft.day}T12:00:00`), days))
      : fromZoned(draft.day, draft.endTime, zone),
    timezone: session.timezone,
  };
}
