import { useEffect, useRef, useState, type RefObject } from "react";
import { Button, Dialog, Notice, TextField } from "../../design-system/components";
import { api } from "../../ipc/api";
import { errorMessage, type PlannerTask } from "../../ipc/types";
import { useVault } from "../../state/vault";
import { sessionGeneration } from "../../state/vaultSession";
import { DesignSystemScope } from "../DesignSystemScope";
import { isoDay, sessionHours } from "./calendarModel";
import { spokenWhen, taskSessionInput, unschedulable } from "./calendarKeys";
import { viewerZone } from "./zonedTime";
import "./scheduleTaskDialog.css";
import { t, tn } from "../../i18n";

/**
 * "Schedule…": what dragging a task into the calendar does, from the keyboard. Asks for the day
 * and the time, then adds the same work session a drop there makes: as long as the task's
 * estimate, or all day.
 */
export function ScheduleTaskDialog({
  task,
  initialDay,
  returnFocusRef,
  onClose,
  onScheduled,
}: {
  task: Pick<PlannerTask, "id" | "title" | "status" | "estimate_minutes">;
  /** The day offered first; today when left out. */
  initialDay?: string;
  returnFocusRef?: RefObject<HTMLElement | null>;
  onClose(): void;
  /** The session was added: `when` says for when, in words. The dialog is still open. */
  onScheduled(when: string): void;
}) {
  /** The vault activation this dialog opened in: its change is refused once another one is active. */
  const [generation] = useState(sessionGeneration);
  const root = useVault((state) => state.vault?.root),
    live = useRef(true),
    first = useRef<HTMLInputElement>(null);
  const current = () => live.current && root === useVault.getState().vault?.root;
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);
  const [day, setDay] = useState(() => initialDay ?? isoDay(new Date())),
    [time, setTime] = useState("09:00"),
    [allDay, setAllDay] = useState(false),
    [busy, setBusy] = useState(false),
    [error, setError] = useState<string | null>(null);
  const refusal = unschedulable(task),
    invalid = !day || (!allDay && !time),
    hours = sessionHours(task.estimate_minutes),
    length =
      hours === 1
        ? t("1 hour")
        : hours < 1
          ? tn(Math.round(hours * 60), "{count} minutes", "{count} minutes")
          : t("{hours} hours", { hours });
  const schedule = async () => {
    if (busy || invalid || refusal || !current()) return;
    const [hour, minute] = time.split(":").map(Number),
      input = taskSessionInput(task, day, allDay ? null : hour + minute / 60, viewerZone());
    setBusy(true);
    setError(null);
    try {
      await api.createPlannerWorkSession(input, generation);
      if (current()) onScheduled(spokenWhen(input));
    } catch (reason) {
      if (current()) setError(errorMessage(reason));
    } finally {
      if (current()) setBusy(false);
    }
  };
  return (
    <DesignSystemScope className="schedule-task-scope">
      <Dialog
        open
        title={t("Schedule “{title}”", { title: task.title })}
        description={
          task.estimate_minutes
            ? t("Adds a work session to the calendar, {length} long like the task's estimate.", { length })
            : t("Adds a one-hour work session to the calendar.")
        }
        onClose={onClose}
        dismissible={!busy}
        returnFocusRef={returnFocusRef}
        initialFocusRef={first}
        actions={
          <>
            <Button variant="secondary" disabled={busy} onClick={onClose}>
              {t("Cancel")}
            </Button>
            <Button variant="primary" disabled={busy || invalid || !!refusal} onClick={() => void schedule()}>
              {busy ? t("Scheduling…") : t("Schedule")}
            </Button>
          </>
        }
      >
        <form
          className="schedule-task-form"
          onSubmit={(event) => {
            event.preventDefault();
            void schedule();
          }}
        >
          {(refusal ?? error) && <Notice tone="error">{refusal ?? error}</Notice>}
          <TextField
            ref={first}
            label={t("Day")}
            type="date"
            value={day}
            disabled={busy}
            error={day ? undefined : t("Choose a day.")}
            onChange={(event) => setDay(event.target.value)}
          />
          <label className="schedule-task-all-day">
            <input
              type="checkbox"
              checked={allDay}
              disabled={busy}
              onChange={(event) => setAllDay(event.target.checked)}
            />
            {t("All day")}
          </label>
          {!allDay && (
            <TextField
              label={t("Start time")}
              type="time"
              step="60"
              value={time}
              disabled={busy}
              error={time ? undefined : t("Enter a start time.")}
              hint={t("Times in {viewerZone}", { viewerZone: viewerZone() })}
              onChange={(event) => setTime(event.target.value)}
            />
          )}
          {/* Enter in a field schedules, as the button does. */}
          <button type="submit" hidden disabled={busy || invalid || !!refusal} />
        </form>
      </Dialog>
    </DesignSystemScope>
  );
}
