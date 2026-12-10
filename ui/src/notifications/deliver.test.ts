import { expect, test } from "vitest";
import type { AgentRun } from "../ipc/types";
import { FRESH_MS, MAX_BANNERS, pickBanners } from "./deliver";
import type { Notification } from "./registry";
import { deriveNotifications } from "./registry";
import { registerBuiltInSources, STARTING_SOON_MINUTES } from "./sources";

const now = Date.UTC(2026, 11, 7, 12, 0, 0);
const note = (o: Partial<Notification>): Notification => ({
  id: "workflow-finished:1",
  kind: "workflow-finished",
  severity: "info",
  title: "Digest finished",
  at: now - 60_000,
  target: { view: "run", id: "1" },
  ...o,
});
const none = new Set<string>();

test("a fresh result shows a banner in the background, once", () => {
  const first = pickBanners([note({})], none, none, { now, focused: false });
  expect(first.banners).toEqual([{ title: "Digest finished", body: undefined }]);
  const again = pickBanners([note({})], new Set(first.handled), none, { now, focused: false });
  expect(again.banners).toEqual([]);
});

test("while Mosaic is in front only reminders show, and the rest is still marked handled", () => {
  const items = [
    note({}),
    note({ id: "starting-soon:event:e1", kind: "starting-soon", title: "Standup starts at 12:05" }),
  ];
  const picked = pickBanners(items, none, none, { now, focused: true });
  expect(picked.banners.map((b) => b.title)).toEqual(["Standup starts at 12:05"]);
  expect(picked.handled).toHaveLength(2);
});

test("old runs, read items and kinds without banners stay quiet", () => {
  const items = [
    note({ id: "workflow-finished:old", at: now - FRESH_MS - 1 }),
    note({ id: "workflow-failed:2", kind: "workflow-failed" }),
    note({ id: "other:1", kind: "other" }),
  ];
  const picked = pickBanners(items, none, new Set(["workflow-failed:2"]), { now, focused: false });
  expect(picked.banners).toEqual([]);
  expect(picked.handled).toEqual(["workflow-finished:old"]);
});

test("a burst becomes one summary banner", () => {
  const items = Array.from({ length: MAX_BANNERS + 2 }, (_, i) =>
    note({ id: `task-due-soon:${i}`, kind: "task-due-soon", title: `Task ${i} is due today`, at: 0 }),
  );
  const picked = pickBanners(items, none, none, { now, focused: false });
  expect(picked.banners).toHaveLength(1);
  expect(picked.banners[0].title).toBe(`${MAX_BANNERS + 2} new notifications in Mosaic`);
});

test("events and work sessions starting soon become reminders", () => {
  registerBuiltInSources();
  const at = new Date(now);
  const derived = deriveNotifications({
    now: at,
    proposals: [],
    runs: [],
    tasks: [],
    upcoming: [
      { id: "e1:k", kind: "event", title: "Standup", start: now + 5 * 60_000 },
      { id: "s1", kind: "session", title: "Write report", start: now + STARTING_SOON_MINUTES * 60_000 },
      { id: "e2:k", kind: "event", title: "Later", start: now + (STARTING_SOON_MINUTES + 1) * 60_000 },
      { id: "e3:k", kind: "event", title: "Started", start: now - 60_000 },
    ],
  });
  expect(derived.map((n) => n.id)).toEqual(
    [
      `starting-soon:event:e1:k:${now + 5 * 60_000}`,
      `starting-soon:session:s1:${now + STARTING_SOON_MINUTES * 60_000}`,
    ].reverse(),
  );
  expect(derived.every((n) => n.target.view === "calendar")).toBe(true);
});

test("a session moved to a later time is announced again", () => {
  registerBuiltInSources();
  const soon = (start: number) =>
    deriveNotifications({
      now: new Date(start - 5 * 60_000),
      proposals: [],
      runs: [],
      tasks: [],
      upcoming: [{ id: "s1", kind: "session", title: "Write report", start }],
    })[0].id;
  // Dismissed or handled at 09:55 for 10:00; the same session moved to 14:00 is a new reminder.
  expect(soon(now)).not.toBe(soon(now + 4 * 3_600_000));
});

test("a run on a note shows a banner only once it ends, without the note or the person's answer", () => {
  registerBuiltInSources();
  const run = (id: number, status: string, patch: Partial<AgentRun> = {}): AgentRun => ({
    id,
    agent: "translate",
    title: "Translate",
    started: now / 1000 - 120,
    finished: now / 1000 - 60,
    late: false,
    status,
    trigger: "On Salary talk",
    answer: "Bonjour",
    error: null,
    proposals: 0,
    subject: { kind: "note", path: "Private/Salary talk.md", task_id: null, title: "Salary talk" },
    reply: "French",
    ...patch,
  });
  const all = deriveNotifications({
    now: new Date(now),
    proposals: [],
    tasks: [],
    runs: [
      run(1, "queued", { finished: null }),
      run(2, "running", { finished: null }),
      run(3, "cancelled"),
      run(4, "skipped", { error: "This note no longer exists." }),
      run(5, "done"),
      run(6, "failed", { error: "Claude Code stopped (error)", finished: now / 1000 - 90 }),
    ],
  });
  expect(pickBanners(all, none, none, { now, focused: false }).banners).toEqual([
    { title: "Translate finished", body: undefined },
    { title: "Translate failed", body: "Claude Code stopped (error)" },
  ]);
});
