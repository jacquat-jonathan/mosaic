// Planner history lines in the interface's language. The core writes each entry's `summary` in
// English, and the CLI, MCP and agents read it as it is, so the core never changes it. The UI
// builds the line again from what the entry says in data: its `action`, the fields in `changes`
// (the status ids, mapped through PLANNER_STATUSES) and the title in the `after` or `before`
// record. English shows the `summary` itself; see docs/TRANSLATION.md.

import type { PlannerActivityEntry } from "../../ipc/types";
import { englishOf, interpolate, msg, t, tc, type MessageKey, type Values } from "../../i18n";
import { PLANNER_STATUSES } from "./plannerModel";

/** A history line: in the interface's language, and the same line in English. */
export interface ActivityLine {
  text: string;
  /** The line as English would show it. Where it is the core's `summary`, the summary adds nothing. */
  english: string;
}

// Translator: the quotes are the core's own, written around the title in English; use your
// language's quotation marks.
const TASK = {
  created: msg('Created task "{title}"'),
  repeatCreated: msg('Created the next repeat of task "{title}"'),
  repeatSubCreated: msg('Created a sub-task of the next repeat of task "{title}"'),
  updated: msg('Updated task "{title}"'),
  reminderSet: msg('Set a reminder on task "{title}"'),
  reminderRemoved: msg('Removed the reminder from task "{title}"'),
  moved: msg('Moved task "{title}" from {from} to {to}'),
  movedEpic: msg('Moved task "{title}" to another epic'),
  movedParent: msg('Changed the parent of task "{title}"'),
  reordered: msg('Reordered task "{title}" within its column'),
  completed: msg('Completed task "{title}"'),
  reopened: msg('Reopened task "{title}"'),
  archived: msg('Archived task "{title}"'),
  restored: msg('Restored task "{title}"'),
  trashed: msg('Moved task "{title}" to the Trash'),
  waits: msg('Task "{title}" now waits on another task'),
  waitsNoLonger: msg('Task "{title}" no longer waits on another task'),
  sessionCreated: msg("Added a work session"),
  sessionRescheduled: msg("Moved or resized a work session"),
  sessionCancelled: msg("Cancelled a work session"),
} as const;

const EPIC: Record<string, MessageKey> = {
  created: msg("Created epic"),
  updated: msg("Updated epic"),
  archived: msg("Archived epic"),
  restored: msg("Restored epic"),
  trashed: msg("Moved epic to the Trash"),
};

const EVENT: Record<string, MessageKey> = {
  created: msg("Created event"),
  updated: msg("Updated event"),
  imported: msg("Imported event"),
  moved: msg("Moved event to a synced calendar"),
  archived: msg("Archived event"),
  restored: msg("Restored event"),
  trashed: msg("Moved event to the Trash"),
  "occurrence-cancelled": msg("Cancelled one occurrence"),
  "occurrence-restored": msg("Restored one occurrence"),
  "occurrence-replaced": msg("Edited one occurrence"),
  "following-cancelled": msg("Cancelled one occurrence and every later one"),
  "following-replaced": msg("Edited one occurrence and every later one"),
};

const SIMPLE_TASK: Record<string, MessageKey> = {
  completed: TASK.completed,
  reopened: TASK.reopened,
  archived: TASK.archived,
  restored: TASK.restored,
  trashed: TASK.trashed,
  "dependency-added": TASK.waits,
  "dependency-removed": TASK.waitsNoLonger,
};

const SESSION: Record<string, MessageKey> = {
  "session-created": TASK.sessionCreated,
  "session-rescheduled": TASK.sessionRescheduled,
  "session-cancelled": TASK.sessionCancelled,
};

const line = (key: MessageKey, values?: Values, english: Values | undefined = values): ActivityLine => ({
  text: values ? t(key, values) : t(key),
  english: english ? interpolate(englishOf(key), english) : englishOf(key),
});

/** A field of the `after` record, else of the `before` one (a string, or undefined). */
function field(entry: PlannerActivityEntry, name: string): string | undefined {
  for (const record of [entry.after, entry.before]) {
    const value = record && typeof record === "object" ? (record as Record<string, unknown>)[name] : undefined;
    if (typeof value === "string") return value;
  }
  return undefined;
}

const changed = (entry: PlannerActivityEntry, name: string) => entry.changes.find((change) => change.field === name);

/** A status id's title, in the interface's language and in English; undefined for an unknown id. */
function status(id: unknown): { shown: string; english: string } | undefined {
  const found = PLANNER_STATUSES.find((item) => item.id === id);
  return found && { shown: t(found.title), english: englishOf(found.title) };
}

function taskLine(entry: PlannerActivityEntry, title: string): ActivityLine | null {
  const values = { title };
  const simple = SIMPLE_TASK[entry.action];
  if (simple) return line(simple, values);
  switch (entry.action) {
    case "created":
      if (!entry.reason) return line(TASK.created, values);
      return line(field(entry, "parent_id") ? TASK.repeatSubCreated : TASK.repeatCreated, values);
    case "updated": {
      const reminder = changed(entry, "remind_at");
      if (reminder && entry.changes.length === 1)
        return line(reminder.to == null ? TASK.reminderRemoved : TASK.reminderSet, values);
      return line(TASK.updated, values);
    }
    case "moved":
    case "unblocked": {
      const move = changed(entry, "status");
      const from = status(move?.from),
        to = status(move?.to);
      if (from && to)
        return line(
          TASK.moved,
          { title, from: from.shown, to: to.shown },
          { title, from: from.english, to: to.english },
        );
      if (entry.action === "unblocked") return null;
      if (changed(entry, "epic_id")) return line(TASK.movedEpic, values);
      if (changed(entry, "parent_id")) return line(TASK.movedParent, values);
      if (changed(entry, "position")) return line(TASK.reordered, values);
      return null;
    }
    default:
      return null;
  }
}

/**
 * The entry's line in the interface's language, built from its data. Null when the entry's kind is
 * unknown or it lacks what the line needs (no title, no status change where one is expected): the
 * English `summary` is shown then.
 */
export function activityLine(entry: PlannerActivityEntry): ActivityLine | null {
  switch (entry.entity_kind) {
    case "epic": {
      const key = EPIC[entry.action];
      return key ? line(key) : null;
    }
    case "event": {
      const key = EVENT[entry.action];
      return key ? line(key) : null;
    }
    case "task": {
      const session = SESSION[entry.action];
      if (session) return line(session);
      const title = field(entry, "title");
      return title === undefined ? null : taskLine(entry, title);
    }
    default:
      return null;
  }
}

const SOURCES: Record<string, () => string> = {
  app: () => tc("who made a planner change", "app"),
  cli: () => tc("who made a planner change", "cli"),
  agent: () => tc("who made a planner change", "agent"),
  external: () => tc("who made a planner change", "external"),
};

/** Who made the change, as the history shows it after the line; an unknown source as it is. */
export function activitySource(source: string): string {
  return SOURCES[source]?.() ?? source;
}
