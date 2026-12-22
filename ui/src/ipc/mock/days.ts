// Daily notes and their tasks: the checkbox parser, carry-over and the days view.

import type { Day, DayTask } from "../bindings";
import { taskLabel, type WorkflowState, WORKFLOW_STATES } from "../../views/taskBoardModel";
import { dailyDate, dailyPath } from "../../daily";
import { parseTaskLine, taskStatus } from "../../taskMarks";
import { M } from "./state";
import { files, err, norm, write } from "./files";
import { track, keepBefore } from "./history";

export const mockDay = (d: Date) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

/** Checkbox tasks of a note, like the core's parser (crates/mosaic-core/src/parse.rs), simplified: no fences. */
export function mockTasks(path: string, content: string) {
  const out: {
    path: string;
    line: number;
    mark: string;
    text: string;
    depth: number;
    parent: number | null;
    due: string | null;
  }[] = [];
  const stack: { indent: number; line: number }[] = [];
  content.split("\n").forEach((l, i) => {
    const m = parseTaskLine(l);
    if (!m) return;
    const indent = m.indent.replace(/\t/g, "    ").length;
    while (stack.length && stack[stack.length - 1].indent >= indent) stack.pop();
    const text = m.text;
    out.push({
      path,
      line: i + 1,
      mark: m.mark,
      text,
      depth: stack.length,
      parent: stack[stack.length - 1]?.line ?? null,
      due: /📅\s*(\d{4}-\d{2}-\d{2})/.exec(text)?.[1] ?? null,
    });
    stack.push({ indent, line: i + 1 });
  });
  return out;
}

export const mockWorkflow = (text: string, mark: string): WorkflowState => {
  if (mark === "x" || mark === "X") return "done";
  const annotation = /<!--\s*mosaic:state=([\w-]+)\s*-->/.exec(text)?.[1];
  return WORKFLOW_STATES.some((s) => s.id === annotation && s.id !== "done") ? (annotation as WorkflowState) : "new";
};

/** Like `VaultPreferences::daily_date`: the day a note's file name stands for, if any. */
function dailyOf(p: string) {
  const format = M.vaultPreferences.get(M.mockRoot)?.daily_format;
  return dailyDate(p, typeof format === "string" ? format : undefined);
}

/** Like core's `carry_over` (days.rs): open tasks of the latest earlier daily note move to the day's
 *  note (created if missing), keeping their nesting under moved tasks, and are marked `[>]` there. */
export function mockCarryOver(day: string, path: string | null, newNote: string | null) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || mockDay(new Date(`${day}T12:00`)) !== day)
    throw err("invalid", `${day} isn't a date like 2026-03-02`);
  const notes = new Map<string, string>();
  for (const p of files.keys()) {
    const date = p.endsWith(".md") ? dailyOf(p) : null;
    if (!date) continue;
    if (notes.has(date)) throw err("invalid", `Two daily notes represent ${date}: ${notes.get(date)} and ${p}.`);
    notes.set(date, p);
  }
  const prevDay = [...notes.keys()]
    .filter((d) => d < day)
    .sort()
    .pop();
  const from = prevDay ? notes.get(prevDay)! : null;
  const existing = notes.get(day);
  if (path && existing && path !== existing)
    throw err("invalid", `The daily note for ${day} already exists at ${existing}`);
  const prefs = { daily_folder: "Daily", daily_format: "YYYY-MM-DD", ...M.vaultPreferences.get(M.mockRoot) } as {
    daily_folder: string;
    daily_format: string;
  };
  const to = path
    ? norm(path)
    : (existing ?? dailyPath(prefs.daily_folder, new Date(`${day}T12:00`), prefs.daily_format));
  const nothing = { from, to, moved: 0, created: false };
  if (!from || from === to) return nothing;
  const oldText = files.get(from)!.content;
  const tasks = mockTasks(from, oldText);
  const moving = new Set(tasks.filter((t) => taskStatus(t.mark) === "open").map((t) => t.line));
  if (!moving.size) return nothing;
  const parentOf = new Map(tasks.map((t) => [t.line, t.parent]));
  const oldLines = oldText.split("\n");
  const unit = tasks.some((t) => oldLines[t.line - 1]?.startsWith("\t")) ? "\t" : "    ";
  const block = tasks
    .filter((t) => moving.has(t.line))
    .map((t) => {
      let depth = 0;
      for (let up = t.parent; up !== null; up = parentOf.get(up) ?? null) if (moving.has(up)) depth++;
      return `${unit.repeat(depth)}- [${t.mark}]${t.text ? ` ${t.text}` : ""}`;
    })
    .join("\n");
  const target = files.get(to);
  let text: string;
  if (target) {
    text = target.content;
    if (text && !text.endsWith("\n")) text += "\n";
    if (text && !text.endsWith("\n\n")) text += "\n";
  } else {
    text = newNote ?? `# ${day}\n\n`;
    if (text && !text.endsWith("\n")) text += "\n";
  }
  text += `${block}\n`;
  if (target) keepBefore(to);
  write(to, text);
  track(to, target ? "edited" : "created", text);
  for (const t of tasks)
    if (moving.has(t.line)) oldLines[t.line - 1] = oldLines[t.line - 1].replace(/^(\s*[-*+] \[)(.)\]/, "$1>]");
  keepBefore(from);
  write(from, oldLines.join("\n"));
  track(from, "edited", oldLines.join("\n"));
  return { from, to, moved: moving.size, created: !target };
}

/** The day's daily note, like core: the one in the daily folder, else the shortest path. */
export function mockDailyNote(day: string): string | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || mockDay(new Date(`${day}T12:00`)) !== day)
    throw err("invalid", `${day} isn't a date like 2026-10-04`);
  const folder = String(M.vaultPreferences.get(M.mockRoot)?.daily_folder ?? "Daily").replace(/^\/+|\/+$/g, "");
  const rank = (p: string) => (p.slice(0, Math.max(p.lastIndexOf("/"), 0)) === folder ? 0 : 1);
  return (
    [...files.keys()]
      .filter((p) => dailyOf(p) === day)
      .sort((a, b) => rank(a) - rank(b) || a.length - b.length || (a < b ? -1 : a > b ? 1 : 0))[0] ?? null
  );
}

export function mockDays(from: string, to: string, today: string) {
  const days: Day[] = [];
  for (let d = new Date(`${from}T12:00`); mockDay(d) <= to; d.setDate(d.getDate() + 1)) {
    const date = mockDay(d);
    days.push({ date, note: mockDailyNote(date), tasks: [] });
  }
  const overdue: DayTask[] = [];
  for (const [path, f] of [...files.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    if (!path.endsWith(".md")) continue;
    for (const t of mockTasks(path, f.content)) {
      const daily = dailyOf(path);
      const task: DayTask = { ...t, text: taskLabel(t.text), status: taskStatus(t.mark), daily: !!daily };
      const on = daily ?? t.due;
      if (!daily && t.due && task.status === "open" && t.due < today) overdue.push(task);
      days.find((x) => x.date === on)?.tasks.push(task);
    }
  }
  return { days, overdue };
}
