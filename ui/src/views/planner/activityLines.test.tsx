// @vitest-environment jsdom
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import fixture from "../../../../fixtures/planner-activity.json";
import { install } from "../../i18n";
import { api } from "../../ipc/api";
import type { PlannerActivityEntry } from "../../ipc/types";
import { ActivityTimeline } from "./ActivityTimeline";
import { activityLine, activitySource } from "./activityLines";

// The core's entries, one of every kind the history shows (crates/mosaic-core/src/planner/
// activity_golden.rs writes the file and pins it byte for byte).
const ENTRIES = fixture as PlannerActivityEntry[];
const SHOWN = ENTRIES.filter((entry) => ["task", "epic", "event"].includes(entry.entity_kind));
const entry = (id: number) => ENTRIES.find((item) => item.id === id) as PlannerActivityEntry;

afterEach(() => {
  install({ language: "en" });
  cleanup();
  vi.restoreAllMocks();
});

test("every kind of entry the history shows has a line built from its data", () => {
  expect(SHOWN.length).toBeGreaterThan(40);
  for (const item of SHOWN) {
    const line = activityLine(item);
    expect(line, `${item.id} ${item.action}: ${item.summary}`).not.toBeNull();
    expect(line?.text).not.toMatch(/[{}]/);
    expect(line?.english).toBe(line?.text);
  }
});

test("where the English line is the core's summary, the summary adds nothing", () => {
  const same = SHOWN.filter((item) => activityLine(item)?.english === item.summary).map((item) => item.id);
  // Lines that say less than the summary (fields, reasons, occurrence dates, a title the core
  // escapes) keep it as a detail.
  expect(same).toEqual([1, 2, 3, 4, 5, 6, 13, 14, 15, 16, 17, 18, 20, 26, 28, 30, 35, 36, 40, 47]);
  expect(activityLine(entry(12))?.english).toBe('Moved task "Write the "final" report" from New to In progress');
  expect(activityLine(entry(10))?.english).toBe('Set a reminder on task "Write the "final" report"');
  expect(activityLine(entry(11))?.english).toBe('Removed the reminder from task "Write the "final" report"');
  expect(activityLine(entry(22))?.english).toBe('Moved task "Plan" from Blocked to New');
  expect(activityLine(entry(37))?.english).toBe('Created the next repeat of task "Water the plants"');
  expect(activityLine(entry(38))?.english).toBe('Created a sub-task of the next repeat of task "Fill the can"');
  expect(activityLine(entry(48))?.english).toBe("Archived event");
});

test("an entry without what its line needs, or of a kind the app doesn't know, has no line", () => {
  const moved = entry(12);
  expect(activityLine({ ...moved, changes: [] })).toBeNull();
  expect(activityLine({ ...entry(22), changes: [] })).toBeNull();
  expect(activityLine({ ...moved, changes: [{ field: "status", from: "new", to: "elsewhere" }] })).toBeNull();
  expect(activityLine({ ...moved, before: null, after: null })).toBeNull();
  expect(activityLine({ ...moved, after: { title: 3 }, before: null })).toBeNull();
  expect(activityLine({ ...moved, action: "repeat-skipped" })).toBeNull();
  expect(activityLine({ ...entry(1), action: "merged" })).toBeNull();
  expect(activityLine({ ...entry(40), action: "merged" })).toBeNull();
  expect(activityLine(entry(25))).toBeNull();
  // The title comes from the record before the change when there is no record after it.
  expect(activityLine({ ...entry(31), after: null })?.english).toBe('Archived task "Write the "final" report"');
  expect(activityLine({ ...entry(9), changes: [] })?.english).toBe('Updated task "Write the "final" report"');
});

test("who made a change is said in the interface's language; an unknown source as it is", () => {
  expect(["app", "cli", "agent", "external", "robot"].map(activitySource)).toEqual([
    "app",
    "cli",
    "agent",
    "external",
    "robot",
  ]);
  install({
    language: "fr",
    translate: (key) => (key === "who made a planner change\u0004agent" ? "agent IA" : undefined),
  });
  expect(activitySource("agent")).toBe("agent IA");
});

function history(entries: PlannerActivityEntry[]) {
  vi.spyOn(api, "plannerActivity").mockResolvedValue(entries);
  render(<ActivityTimeline kind="task" id="t" revision={1} defaultOpen />);
}

test("English shows the core's summaries as they are", async () => {
  history([entry(12), { ...entry(13), source: "agent", actor: "claude-code" }]);
  const items = await screen.findAllByRole("listitem");
  expect(items.map((item) => item.firstChild?.textContent)).toEqual([
    'Created task "Plan" · agent: claude-code',
    'Moved task "Write the \\"final\\" report" from New to In progress · app',
  ]);
  expect(document.querySelector("[data-untranslated]")).toBeNull();
});

test("another language shows the translated line, with the English summary where it says more", async () => {
  const french: Record<string, string> = {
    'Created task "{title}"': "Tâche « {title} » créée",
    'Moved task "{title}" from {from} to {to}': "Tâche « {title} » déplacée de {from} à {to}",
    "task status\u0004New": "Nouvelle",
    "task status\u0004In progress": "En cours",
    "who made a planner change\u0004app": "app",
  };
  install({ language: "fr", translate: (key) => french[key] });
  history([entry(12), entry(13), { ...entry(13), id: 99, action: "merged", summary: "Merged two tasks" }]);
  const [unknown, created, moved] = await screen.findAllByRole("listitem");
  expect(created.firstChild?.textContent).toBe("Tâche « Plan » créée · app");
  expect(created.querySelector("[data-untranslated]")).toBeNull();
  expect(moved.firstChild?.textContent).toBe(
    'Tâche « Write the "final" report » déplacée de Nouvelle à En cours · app',
  );
  const detail = within(moved).getByText('Moved task "Write the \\"final\\" report" from New to In progress');
  expect([detail.getAttribute("lang"), detail.hasAttribute("data-untranslated")]).toEqual(["en", true]);
  const alone = within(unknown).getByText("Merged two tasks");
  expect([alone.getAttribute("lang"), alone.hasAttribute("data-untranslated")]).toEqual(["en", true]);
});
