// Reminders on to-dos and Board tasks: when they are due, how their time reads, the quick choices
// the picker offers, and which ones were already announced.

import type { PlannerTask, PlannerTodo } from "../ipc/types";
import type { Notification } from "./registry";
import { vaultStorageKey } from "../state/vaultStorage";
import { t, tc } from "../i18n";
import { date as formatDate, time as formatTime } from "../i18n/format";

export const REMINDER_KIND = "reminder";

/** What a reminder is about, kept on its notification so it can be opened and snoozed. */
export interface ReminderSubject {
  kind: "task" | "todo";
  id: string;
  /** The reminder time as stored (UTC RFC 3339). */
  remindAt: string;
}

const startOfDay = (date: Date) => new Date(date.getFullYear(), date.getMonth(), date.getDate());
const dayDifference = (from: Date, to: Date) =>
  Math.round((startOfDay(to).getTime() - startOfDay(from).getTime()) / 86_400_000);

export const reminderClock = (date: Date) => formatTime(date, { hour: "numeric", minute: "2-digit" }, []);

/** "Today 18:00", "Tomorrow 9:00", "Mon 9:00", "15 Dec 9:00" or "15 Dec 2027 9:00", in local time. */
export function formatReminder(value: string | Date, now = new Date()): string {
  const date = typeof value === "string" ? new Date(value) : value;
  if (Number.isNaN(date.getTime())) return "";
  const days = dayDifference(now, date);
  const time = reminderClock(date);
  if (days === 0) return t("Today {time}", { time });
  if (days === 1) return t("Tomorrow {time}", { time });
  if (days === -1) return t("Yesterday {time}", { time });
  const day =
    days > 1 && days < 7
      ? formatDate(date, { weekday: "short" }, [])
      : formatDate(
          date,
          date.getFullYear() === now.getFullYear()
            ? { day: "numeric", month: "short" }
            : { day: "numeric", month: "short", year: "numeric" },
          [],
        );
  return tc("reminder day and time", "{day} {time}", { day, time });
}

/** Whether a stored reminder time has passed. */
export const reminderDue = (value: string | null, now = new Date()) =>
  !!value && !Number.isNaN(Date.parse(value)) && Date.parse(value) <= now.getTime();

export interface ReminderPreset {
  id: string;
  label: string;
  at: Date;
}

/** The picker's quick choices, in local time. "This evening" is offered only before 18:00. */
export function reminderPresets(now = new Date()): ReminderPreset[] {
  const at = (days: number, hours: number) =>
    new Date(now.getFullYear(), now.getMonth(), now.getDate() + days, hours, 0, 0, 0);
  const inAnHour = new Date(now.getTime() + 60 * 60_000);
  inAnHour.setSeconds(0, 0);
  const evening = at(0, 18);
  // Monday after today: a week from now when today is Monday.
  const untilMonday = (1 - now.getDay() + 7) % 7 || 7;
  return [
    { id: "hour", label: t("In 1 hour"), at: inAnHour },
    ...(evening.getTime() > now.getTime() ? [{ id: "evening", label: t("This evening"), at: evening }] : []),
    { id: "tomorrow", label: t("Tomorrow morning"), at: at(1, 9) },
    { id: "monday", label: t("Next Monday"), at: at(untilMonday, 9) },
  ];
}

/** `<input type="datetime-local">` value for a date, in local time. */
export function localInputValue(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** The stored form (UTC RFC 3339, to the second) of a local `datetime-local` value or a date. */
export function storedReminder(value: string | Date): string | null {
  const date = typeof value === "string" ? new Date(value) : value;
  if (Number.isNaN(date.getTime())) return null;
  return date.toISOString().replace(/\.\d{3}Z$/, "Z");
}

/**
 * Reminders whose time has passed, as notifications: Board tasks that aren't done, archived or
 * trashed (`tasks` holds active tasks only), and to-dos that aren't ticked. A to-do for a Board task
 * shows the task's title, and stays quiet once that task is done or no longer on the Board.
 */
export function deriveReminders(tasks: PlannerTask[], todos: PlannerTodo[], now: Date): Notification[] {
  const active = new Map(tasks.map((task) => [task.id, task]));
  const out: Notification[] = [];
  const add = (subject: ReminderSubject, title: string, detail: string, target: Notification["target"]) =>
    out.push({
      id: `${REMINDER_KIND}:${subject.kind}:${subject.id}:${subject.remindAt}`,
      kind: REMINDER_KIND,
      severity: "info",
      title,
      detail,
      at: Date.parse(subject.remindAt),
      target,
      reminder: subject,
    });
  for (const task of tasks) {
    if (!task.remind_at || !reminderDue(task.remind_at, now)) continue;
    if (task.status === "done" || task.archived_at || task.trashed_at) continue;
    add(
      { kind: "task", id: task.id, remindAt: task.remind_at },
      task.title,
      t("Board task · {when}", { when: formatReminder(task.remind_at, now) }),
      { view: "board", id: task.id },
    );
  }
  for (const todo of todos) {
    if (!todo.remind_at || todo.completed_at || !reminderDue(todo.remind_at, now)) continue;
    const task = todo.task_id ? active.get(todo.task_id) : undefined;
    if (todo.task_id && (!task || task.status === "done")) continue;
    add(
      { kind: "todo", id: todo.id, remindAt: todo.remind_at },
      task?.title ?? todo.title,
      t("To-do · {when}", { when: formatReminder(todo.remind_at, now) }),
      { view: "todo" },
    );
  }
  return out;
}

/** Which item's reminder time was announced, per vault: `task:<id>` or `todo:<id>` → `remind_at`. */
const firedKey = (root: string) => vaultStorageKey("reminders-fired", root);
const MAX_FIRED = 500;
export const subjectKey = (subject: Pick<ReminderSubject, "kind" | "id">) => `${subject.kind}:${subject.id}`;

export function loadFiredReminders(root: string): Map<string, string> {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(firedKey(root)) ?? "{}");
    if (!value || typeof value !== "object" || Array.isArray(value)) return new Map();
    return new Map(
      Object.entries(value as Record<string, unknown>).filter((entry): entry is [string, string] => {
        return typeof entry[1] === "string";
      }),
    );
  } catch {
    return new Map();
  }
}

export function saveFiredReminders(root: string, fired: Map<string, string>) {
  // One entry per item, newest last: changing an item's time moves it to the end.
  const entries = [...fired].slice(-MAX_FIRED);
  try {
    localStorage.setItem(firedKey(root), JSON.stringify(Object.fromEntries(entries)));
  } catch {
    /* Still remembered for this session. */
  }
}

/** Notes these reminders as announced; a later time for the same item announces again. */
export function recordFired(fired: Map<string, string>, subjects: ReminderSubject[]): boolean {
  let changed = false;
  for (const subject of subjects) {
    const key = subjectKey(subject);
    if (fired.get(key) === subject.remindAt) continue;
    fired.delete(key);
    fired.set(key, subject.remindAt);
    changed = true;
  }
  return changed;
}

export const alreadyFired = (fired: ReadonlyMap<string, string>, subject: ReminderSubject) =>
  fired.get(subjectKey(subject)) === subject.remindAt;
