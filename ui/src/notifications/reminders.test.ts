// @vitest-environment jsdom
import { beforeEach, describe, expect, test } from "vitest";
import type { PlannerTask, PlannerTodo } from "../ipc/types";
import { pickBanners } from "./deliver";
import { deriveNotifications } from "./registry";
import {
  alreadyFired,
  deriveReminders,
  formatReminder,
  loadFiredReminders,
  localInputValue,
  recordFired,
  reminderDue,
  reminderPresets,
  saveFiredReminders,
  storedReminder,
} from "./reminders";
import { registerBuiltInSources } from "./sources";

registerBuiltInSources();
// Thursday 10 December 2026, 10:20 local time.
const now = new Date(2026, 11, 10, 10, 20);
const iso = (date: Date) => storedReminder(date) as string;
const earlier = iso(new Date(2026, 11, 10, 9, 0));
const later = iso(new Date(2026, 11, 10, 18, 0));

const task = (o: Partial<PlannerTask>): PlannerTask => ({
  id: "t1",
  epic_id: null,
  parent_id: null,
  title: "Write report",
  description: "",
  status: "new",
  due_date: null,
  estimate_minutes: null,
  position: 0,
  revision: 1,
  created_at: "",
  updated_at: "",
  completed_at: null,
  archived_at: null,
  trashed_at: null,
  remind_at: null,
  blocked_by: [],
  recurrence_rule: null,
  repeated_as: null,
  ...o,
});
const todo = (o: Partial<PlannerTodo>): PlannerTodo => ({
  id: "d1",
  title: "Buy milk",
  task_id: null,
  position: 1024,
  revision: 1,
  created_at: "",
  updated_at: "",
  completed_at: null,
  remind_at: null,
  section_id: null,
  ...o,
});

describe("reminder times", () => {
  test("read as today, tomorrow, a weekday or a date", () => {
    const at = (days: number, hours = 9) => new Date(2026, 11, 10 + days, hours, 0);
    expect(formatReminder(at(0, 18), now)).toMatch(/^Today /);
    expect(formatReminder(at(1), now)).toMatch(/^Tomorrow /);
    expect(formatReminder(at(-1), now)).toMatch(/^Yesterday /);
    expect(formatReminder(at(4), now)).toMatch(/^Mon /);
    expect(formatReminder(at(10), now)).toMatch(/^20 Dec|^Dec 20/);
    expect(formatReminder(new Date(2027, 0, 20, 9), now)).toMatch(/2027/);
    expect(formatReminder("not a time", now)).toBe("");
  });

  test("presets are in an hour, this evening, tomorrow at 9 and next Monday at 9", () => {
    const presets = reminderPresets(now);
    expect(presets.map((p) => p.id)).toEqual(["hour", "evening", "tomorrow", "monday"]);
    expect(presets[0].at).toEqual(new Date(2026, 11, 10, 11, 20));
    expect(presets[1].at).toEqual(new Date(2026, 11, 10, 18, 0));
    expect(presets[2].at).toEqual(new Date(2026, 11, 11, 9, 0));
    expect(presets[3].at).toEqual(new Date(2026, 11, 14, 9, 0));
    // After 18:00 there's no "this evening"; on a Monday "next Monday" is a week later.
    expect(reminderPresets(new Date(2026, 11, 10, 19)).map((p) => p.id)).not.toContain("evening");
    expect(reminderPresets(new Date(2026, 11, 14, 8)).find((p) => p.id === "monday")?.at).toEqual(
      new Date(2026, 11, 21, 9, 0),
    );
  });

  test("round-trip between the date input and the stored UTC form", () => {
    const local = new Date(2026, 11, 24, 8, 30);
    expect(localInputValue(local)).toBe("2026-12-24T08:30");
    expect(storedReminder("2026-12-24T08:30")).toBe(local.toISOString().replace(".000Z", "Z"));
    expect(storedReminder("")).toBeNull();
    expect(reminderDue(earlier, now)).toBe(true);
    expect(reminderDue(later, now)).toBe(false);
    expect(reminderDue(null, now)).toBe(false);
  });
});

describe("the reminder source", () => {
  test("notifies for passed reminders on open tasks and unticked to-dos only", () => {
    const tasks = [
      task({ id: "due", title: "Due task", remind_at: earlier }),
      task({ id: "future", remind_at: later }),
      task({ id: "done", status: "done", remind_at: earlier }),
      task({ id: "archived", archived_at: "x", remind_at: earlier }),
      task({ id: "trashed", trashed_at: "x", remind_at: earlier }),
      task({ id: "linked", title: "Linked task" }),
    ];
    const todos = [
      todo({ id: "free", remind_at: earlier }),
      todo({ id: "ticked", completed_at: "x", remind_at: earlier }),
      todo({ id: "for-task", title: "", task_id: "linked", remind_at: earlier }),
      todo({ id: "gone", title: "", task_id: "missing", remind_at: earlier }),
    ];
    const out = deriveNotifications({ now, proposals: [], runs: [], tasks, todos });
    expect(out.map((n) => n.id).sort()).toEqual(
      [`reminder:task:due:${earlier}`, `reminder:todo:free:${earlier}`, `reminder:todo:for-task:${earlier}`].sort(),
    );
    const byId = new Map(out.map((n) => [n.id, n]));
    const forTask = byId.get(`reminder:todo:for-task:${earlier}`)!;
    expect(forTask.title).toBe("Linked task");
    expect(forTask.target).toEqual({ view: "todo" });
    const due = byId.get(`reminder:task:due:${earlier}`)!;
    expect(due.target).toEqual({ view: "board", id: "due" });
    expect(due.reminder).toEqual({ kind: "task", id: "due", remindAt: earlier });
    expect(due.at).toBe(Date.parse(earlier));
  });

  test("a new time is a new notification", () => {
    const first = deriveReminders([], [todo({ remind_at: earlier })], now);
    const moved = deriveReminders([], [todo({ remind_at: iso(new Date(2026, 11, 10, 10, 0)) })], now);
    expect(first[0].id).not.toBe(moved[0].id);
  });

  test("shows a native banner even while Mosaic is in front", () => {
    const [n] = deriveReminders([], [todo({ remind_at: earlier })], now);
    // An hour overdue still shows: reminders aren't limited to fresh items.
    const picked = pickBanners([n], new Set(), new Set(), { now: now.getTime(), focused: true });
    expect(picked.banners).toEqual([{ title: "Buy milk", body: n.detail }]);
  });
});

describe("fired reminders", () => {
  beforeEach(() => localStorage.clear());

  test("are kept per vault and item, and re-armed by a new time", () => {
    const fired = loadFiredReminders("/v");
    const subject = { kind: "todo" as const, id: "d1", remindAt: earlier };
    expect(alreadyFired(fired, subject)).toBe(false);
    expect(recordFired(fired, [subject])).toBe(true);
    expect(recordFired(fired, [subject])).toBe(false);
    saveFiredReminders("/v", fired);
    const reloaded = loadFiredReminders("/v");
    expect(alreadyFired(reloaded, subject)).toBe(true);
    expect(alreadyFired(reloaded, { ...subject, remindAt: later })).toBe(false);
    expect(alreadyFired(loadFiredReminders("/other"), subject)).toBe(false);
    localStorage.setItem("mosaic:reminders-fired:/v", "[1,2]");
    expect(loadFiredReminders("/v").size).toBe(0);
    localStorage.setItem("mosaic:reminders-fired:/v", "{broken");
    expect(loadFiredReminders("/v").size).toBe(0);
  });
});
