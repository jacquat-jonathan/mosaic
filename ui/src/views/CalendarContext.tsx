import { useCallback, useEffect, useRef, useState } from "react";
import { Button, Notice } from "../design-system/components";
import { api } from "../ipc/api";
import { errorMessage, type PlannerTask } from "../ipc/types";
import { useVault } from "../state/vault";
import { usePlanning } from "../state/planning";
import { onPlannerReload } from "../state/plannerChanges";
import { openBoardTask } from "../state/boardTask";
import { dayStamp } from "../daily";
import { useVaultPreferences } from "../state/vaultPreferences";
import { openDailyNote } from "../actions";
import { taskLifecycles } from "./planner/plannerModel";
import { isOverdue } from "./planner/timelineModel";
import { dueLabel } from "./planner/todoModel";
import { DesignSystemScope } from "./DesignSystemScope";
import "./calendarContext.css";
import { t } from "../i18n";

function TaskLinks({ tasks, current, late = false }: { tasks: PlannerTask[]; current(): boolean; late?: boolean }) {
  return (
    <ul className="calendar-tasks">
      {tasks.map((task) => (
        <li key={task.id}>
          <Button
            className="calendar-task-link"
            onClick={() => {
              if (current()) openBoardTask(task.id);
            }}
          >
            <span data-user-content>{task.title}</span>
            {late && task.due_date && (
              <span className="calendar-task-due">{dueLabel(task.due_date, new Date()).text}</span>
            )}
          </Button>
        </li>
      ))}
    </ul>
  );
}

/** The selected day's daily note, and the Board tasks due that day or overdue. Checkboxes in notes
 *  aren't tasks, so they never show here. */
export function CalendarContext() {
  const dailyNotes = useVaultPreferences((s) => s.value.daily_notes_enabled);
  const root = useVault((state) => state.vault?.root),
    day = usePlanning((state) => state.selectedDay);
  const [open, setOpen] = useState<PlannerTask[] | null>(null),
    [error, setError] = useState<string | null>(null);
  const live = useRef(true),
    version = useRef(0),
    focusAfter = useRef(false),
    retry = useRef<HTMLButtonElement>(null),
    heading = useRef<HTMLHeadingElement>(null);
  const current = useCallback(() => live.current && root === useVault.getState().vault?.root, [root]);
  const load = useCallback(async () => {
    const request = ++version.current;
    const latest = () => current() && request === version.current;
    try {
      const [tasks, epics] = await Promise.all([api.plannerTasks(true, true), api.plannerEpics(true, true)]);
      if (!latest()) return;
      const lifecycles = taskLifecycles(tasks, epics);
      setOpen(
        tasks
          .filter((task) => task.due_date && task.status !== "done" && lifecycles.get(task.id) === "active")
          .sort((a, b) => a.due_date!.localeCompare(b.due_date!)),
      );
      setError(null);
    } catch (reason) {
      if (latest()) setError(errorMessage(reason));
    }
  }, [current]);
  useEffect(() => {
    live.current = true;
    void load();
    const subscription = root ? onPlannerReload(root, () => void load()) : null;
    return () => {
      live.current = false;
      subscription?.stop();
    };
  }, [load, root]);
  useEffect(() => {
    if (!focusAfter.current || (!open && !error)) return;
    (error ? retry.current : heading.current)?.focus();
    focusAfter.current = false;
  }, [open, error]);
  const due = open?.filter((task) => task.due_date === day) ?? [];
  const overdue = open?.filter((task) => task.due_date !== day && isOverdue(task, dayStamp())) ?? [];
  return (
    <DesignSystemScope className="calendar-context" role="group" aria-label={t("Calendar details")}>
      <h3>{day}</h3>
      {dailyNotes && (
        <Button
          variant="secondary"
          onClick={() => {
            if (current()) void openDailyNote(new Date(`${day}T12:00`), { newTab: true });
          }}
        >
          {t("Open daily note")}
        </Button>
      )}
      {error && (
        <Notice tone="error">
          {error}
          <Button
            ref={retry}
            onClick={() => {
              focusAfter.current = true;
              setError(null);
              void load();
            }}
          >
            {t("Retry calendar details")}
          </Button>
        </Notice>
      )}
      {!open && !error && (
        <p className="mds-hint" role="status">
          {t("Loading calendar details…")}
        </p>
      )}
      {open && (
        <>
          <h3 ref={heading} tabIndex={-1}>
            {t("Tasks due this day")}
          </h3>
          <TaskLinks tasks={due} current={current} />
          {!due.length && <p className="mds-hint">{t("No tasks due this day.")}</p>}
          <h3>{t("Overdue")}</h3>
          <TaskLinks tasks={overdue} current={current} late />
          {!overdue.length && <p className="mds-hint">{t("No overdue tasks.")}</p>}
        </>
      )}
    </DesignSystemScope>
  );
}
