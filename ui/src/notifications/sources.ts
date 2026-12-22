import { dayStamp } from "../daily";
import { registerNotificationSource, type Notification, type NotificationSource } from "./registry";
import { deriveReminders, REMINDER_KIND } from "./reminders";
import { msg, t, tn, type MessageKey } from "../i18n";
import { time as formatTime } from "../i18n/format";

/** Finished runs older than this stop being news. */
export const RECENT_RUN_SECONDS = 7 * 86_400;
/** A task is "close to its end date" when it is due within this many days (or already overdue). */
export const DUE_SOON_DAYS = 2;

const noteName = (path: string) => (path.split("/").pop() ?? path).replace(/\.md$/, "");

/** What a proposal does to its note, as a whole sentence per action. */
const REVIEW_DETAILS: Record<string, MessageKey> = {
  created: msg("{actor} created this note."),
  edited: msg("{actor} edited this note."),
  deleted: msg("{actor} deleted this note."),
  renamed: msg("{actor} renamed this note."),
};

const reviewNeeded: NotificationSource = {
  kind: "review-needed",
  label: msg("Needs review"),
  derive: ({ proposals }) =>
    proposals
      .filter((p) => p.status === "pending")
      .map(
        (p): Notification => ({
          id: `review-needed:${p.id}:${p.updated}`,
          kind: "review-needed",
          severity: "warning",
          title: t("{noteName} needs review", { noteName: noteName(p.path) }),
          detail: REVIEW_DETAILS[p.action]
            ? t(REVIEW_DETAILS[p.action], { actor: p.actor ?? t("An agent") })
            : t("{actor} {action} this note.", { actor: p.actor ?? t("An agent"), action: p.action }),
          at: p.updated,
          target: { view: "activity" },
        }),
      ),
};

const workflowFinished: NotificationSource = {
  kind: "workflow-finished",
  label: msg("Workflow finished"),
  derive: ({ runs, now }) =>
    runs
      .filter(
        (r) => r.status === "done" && r.finished != null && now.getTime() / 1000 - r.finished <= RECENT_RUN_SECONDS,
      )
      .map(
        (r): Notification => ({
          id: `workflow-finished:${r.id}`,
          kind: "workflow-finished",
          severity: "info",
          title: t("{value} finished", { value: r.title || r.agent }),
          detail: r.proposals ? tn(r.proposals, "1 change proposed.", "{count} changes proposed.") : undefined,
          at: (r.finished ?? r.started) * 1000,
          target: { view: "run", id: String(r.id) },
        }),
      ),
};

const workflowFailed: NotificationSource = {
  kind: "workflow-failed",
  label: msg("Workflow failed"),
  derive: ({ runs, now }) =>
    runs
      .filter((r) => r.status === "failed" && now.getTime() / 1000 - (r.finished ?? r.started) <= RECENT_RUN_SECONDS)
      .map(
        (r): Notification => ({
          id: `workflow-failed:${r.id}`,
          kind: "workflow-failed",
          severity: "error",
          title: t("{value} failed", { value: r.title || r.agent }),
          detail: r.error ?? undefined,
          at: (r.finished ?? r.started) * 1000,
          target: { view: "run", id: String(r.id) },
        }),
      ),
};

const taskDueSoon: NotificationSource = {
  kind: "task-due-soon",
  label: msg("Task due soon"),
  derive: ({ tasks, now }) => {
    const limit = dayStamp(new Date(now.getFullYear(), now.getMonth(), now.getDate() + DUE_SOON_DAYS));
    const today = dayStamp(now);
    return tasks
      .filter((t) => t.due_date && t.status !== "done" && !t.archived_at && !t.trashed_at && t.due_date <= limit)
      .map((task): Notification => {
        const due = task.due_date as string;
        const overdue = due < today;
        return {
          id: `task-due-soon:${task.id}:${due}`,
          kind: "task-due-soon",
          severity: overdue ? "error" : "warning",
          title: overdue
            ? t("{title} is overdue", { title: task.title })
            : due === today
              ? t("{title} is due today", { title: task.title })
              : t("{title} is due {due}", { title: task.title, due }),
          detail: overdue ? t("Was due {due}.", { due }) : undefined,
          // Deadlines have no event time; order by the due date so the most urgent sorts first.
          at: new Date(`${due}T00:00:00`).getTime(),
          target: { view: "board", id: task.id },
        };
      });
  },
};

/** An event or work session is "starting soon" this many minutes before it starts. */
export const STARTING_SOON_MINUTES = 10;

const time = (ms: number) => formatTime(new Date(ms), { hour: "numeric", minute: "2-digit" }, []);
const startingSoon: NotificationSource = {
  kind: "starting-soon",
  label: msg("Starting soon"),
  derive: ({ upcoming = [], now }) =>
    upcoming
      .filter((u) => u.start > now.getTime() && u.start - now.getTime() <= STARTING_SOON_MINUTES * 60_000)
      .map(
        (u): Notification => ({
          // The start is part of the id, so a rescheduled event or session is announced again.
          id: `starting-soon:${u.kind}:${u.id}:${u.start}`,
          kind: "starting-soon",
          severity: "info",
          title:
            u.kind === "session"
              ? t("Work on {title} at {time}", { title: u.title, time: time(u.start) })
              : t("{title} starts at {time}", { title: u.title, time: time(u.start) }),
          detail: u.kind === "session" ? t("A planned work session starts soon.") : undefined,
          at: u.start,
          target: { view: "calendar" },
        }),
      ),
};

/** Reminders the person set on to-dos and Board tasks, once their time has passed. */
const reminder: NotificationSource = {
  kind: REMINDER_KIND,
  label: msg("Reminder"),
  derive: ({ tasks, todos = [], now }) => deriveReminders(tasks, todos, now),
};

/** Registers the built-in sources. Idempotent. */
export function registerBuiltInSources() {
  for (const source of [reviewNeeded, workflowFinished, workflowFailed, taskDueSoon, startingSoon, reminder])
    registerNotificationSource(source);
}
