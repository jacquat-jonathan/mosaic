import { expect, test } from "vitest";
import {
  workflowContent,
  pendingForRun,
  workflowDeleteTarget,
  workflowTrigger,
  eventFolder,
  matchesEventFolder,
} from "./Workflows";
import { latestRun } from "./workflowPresentation";
import { parse as parseYaml } from "yaml";
import type { Agent, AgentRun, Proposal } from "../ipc/types";

test("workflow editing preserves unrelated frontmatter and the source body", () => {
  const source =
    "---\nname: weekly-review\ncustom: keep me\nmay_change: [Old]\nschedule: daily 08:00\n---\n\n# Instructions\nKeep this.\n";
  const edited = workflowContent(source, "fri 17:00", ["created in Daily/", "created in Projects/"], "sonnet", [
    "Daily",
    "Reviews",
  ]);
  expect(edited).toContain("custom: keep me");
  expect(edited).toContain("name: weekly-review");
  expect(edited).toContain("schedule: fri 17:00");
  expect(edited).toContain("on:");
  expect(edited).toContain("model: sonnet");
  expect(edited).not.toContain("may_change");
  expect(edited).toContain("may-change:");
  expect(edited).toContain("# Instructions\nKeep this.\n");
  const manual = workflowContent(edited, null, [], null, []);
  expect(manual).not.toContain("schedule:");
  expect(manual).not.toContain("on:");
  expect(manual).not.toContain("model:");
  expect(manual).toContain("may-change: []");
});
test("web access is written only when the workflow opts in", () => {
  const on = workflowContent("---\nname: research\n---\nBody\n", null, [], null, [], undefined, true);
  expect(on).toContain("web: true");
  expect(workflowContent(on, null, [], null, [], undefined, false)).not.toContain("web:");
  expect(workflowContent("---\nname: x\n---\nBody\n", null, [], null, [])).not.toContain("web:");
});
test("shell commands are written as shell: on only when the workflow opts in", () => {
  const src = "---\nname: serve\nschedule: daily 08:00\n---\nBody\n";
  const on = workflowContent(src, "daily 08:00", [], null, [], undefined, false, undefined, true);
  expect(on).toContain("shell: on\n");
  expect(parseYaml(on.split("---")[1]).shell).toBe("on");
  // Kept as written when it already says so; removed when switched off, whatever it said.
  expect(workflowContent(on, "daily 08:00", [], null, [], undefined, false, undefined, true)).toBe(on);
  const yes = "---\nname: serve\nshell: yes\n---\nBody\n";
  expect(workflowContent(yes, null, [], null, [], undefined, false, undefined, true)).toContain("shell: yes");
  expect(workflowContent(on, "daily 08:00", [], null, [])).not.toContain("shell:");
  expect(workflowContent("---\nname: x\nshell: off\n---\nB\n", null, [], null, [])).not.toContain("shell:");
  expect(workflowContent(src, "daily 08:00", [], null, [])).not.toContain("shell:");
});
test("invalid YAML fails rather than silently replacing the agent", () => {
  expect(() => workflowContent("---\nfield: [broken\n---\nBody", null, [], null, [])).toThrow();
});
test("existing custom schedules, events, models and exact instruction whitespace survive", () => {
  const source = "---\nname: identity\nretry: {future: true}\n# retain this comment\n---\n\n  Instructions\n\n";
  const edited = workflowContent(source, "0 9 * * 1", ["tagged #ready", "created in Retro/"], "custom-model", [
    "Retro",
  ]);
  expect(edited).toContain("retry: {future: true}");
  expect(edited).toContain("# retain this comment");
  expect(edited).toContain("name: identity");
  expect(edited).toContain("custom-model");
  expect(edited).toContain("tagged #ready");
  expect(edited.slice(edited.indexOf("\n---") + 4)).toBe("\n\n  Instructions\n\n");
});
test("event trigger helpers handle root and recursive folders", () => {
  expect(eventFolder("created in Daily/")).toBe("Daily");
  expect(eventFolder("created in /")).toBe("");
  expect(eventFolder("tagged #inbox")).toBeNull();
  expect(matchesEventFolder("Daily/2026-10-07.md", "Daily")).toBe(true);
  expect(matchesEventFolder("Daily/Archive/old.md", "Daily")).toBe(true);
  expect(matchesEventFolder("Other/note.md", "Daily")).toBe(false);
  expect(matchesEventFolder("Daily/image.png", "Daily")).toBe(false);
  expect(workflowTrigger({ schedule: "daily 08:00", on: ["created in Daily/"] } as Agent)).toBe(
    "daily 08:00 · created in Daily/",
  );
});
test("review state is tied to exact run proposal IDs", () => {
  const run = { proposal_ids: [2, 3] } as AgentRun;
  const pending = [{ id: 1 }, { id: 2 }, { id: 4 }] as Proposal[];
  expect(pendingForRun(run, pending).map((p) => p.id)).toEqual([2]);
  expect(pendingForRun({} as AgentRun, pending)).toEqual([]);
});
test("deleting a workflow targets a note or the whole skill folder", () => {
  expect(workflowDeleteTarget({ path: "Agents/Weekly review.md", skill_folder: false } as Agent)).toBe(
    "Agents/Weekly review.md",
  );
  expect(workflowDeleteTarget({ path: "Agents/Inbox triage/SKILL.md", skill_folder: true } as Agent)).toBe(
    "Agents/Inbox triage",
  );
});
test("a manual workflow whose frontmatter is empty or null saves without a YAML error", () => {
  // Hand-made manual workflows often start as `---` fences with nothing (or only `~`) between them.
  for (const source of ["---\n~\n---\nBody\n", "---\nnull\n---\nBody\n", "---\n---\nBody\n", "---\n\n---\nBody\n"]) {
    const saved = workflowContent(source, null, [], null, []);
    // Nothing to write: no `may-change: []` added, and no `{}`.
    expect(saved, JSON.stringify(source)).toBe("---\n---\nBody\n");
  }
});
test("frontmatter that is not a mapping is rejected with a readable message", () => {
  for (const source of ["---\njust text\n---\nB", "---\n- a\n---\nB"])
    expect(() => workflowContent(source, null, [], null, [])).toThrow(/mapping/);
});
test("the menu writes run-on as a list and ask as text, in a fixed order", () => {
  const src = "---\nname: x\nrun_on: [task]\n---\nBody\n";
  const out = workflowContent(src, null, [], null, [], undefined, false, {
    runOn: ["selection", "folder", "note", "folder"],
    ask: "  Which language?  ",
  });
  expect(out).not.toContain("run_on");
  const props = parseYaml(/^---\n([\s\S]*?)\n---/.exec(out)![1]);
  expect(props["run-on"]).toEqual(["note", "selection", "folder"]);
  expect(props.ask).toBe("Which language?");
  const cleared = workflowContent(out, null, [], null, [], undefined, false, { runOn: [], ask: "   " });
  expect(cleared).not.toContain("run-on");
  expect(cleared).not.toContain("ask");
});
test("without a menu, run-on and ask are left as they are", () => {
  const src = "---\nname: x\nrun_on: [task]\nask: Why?\n---\nBody\n";
  const out = workflowContent(src, null, [], null, []);
  const props = parseYaml(/^---\n([\s\S]*?)\n---/.exec(out)![1]);
  expect(props.run_on).toEqual(["task"]);
  expect(props.ask).toBe("Why?");
  expect(props["run-on"]).toBeUndefined();
});
test("a question reads back exactly as typed", () => {
  for (const ask of [
    "Language: which?",
    "yes",
    "No",
    "on",
    "null",
    "true",
    "#tag",
    'say "hi"',
    "it's",
    "42",
    "- a",
    "a # b",
    "~",
  ]) {
    const out = workflowContent("---\nname: x\n---\nB\n", null, [], null, [], undefined, false, { runOn: [], ask });
    expect(parseYaml(/^---\n([\s\S]*?)\n---/.exec(out)![1]).ask, ask).toBe(ask);
  }
});
test("the question is always written double-quoted, on one line, so Rust reads it back as text", () => {
  const long = `${"word ".repeat(30)}end`;
  for (const ask of ["0b101", "0o7", "yes", "Language: which?", 'say "hi" \\ back', long]) {
    const out = workflowContent("---\nname: x\n---\nB\n", null, [], null, [], undefined, false, { runOn: [], ask });
    const lines = out.split("\n").filter((l) => l.startsWith("ask:") || /^\s/.test(l));
    expect(lines, ask).toHaveLength(1);
    expect(lines[0], ask).toMatch(/^ask: ".*"$/);
    expect(parseYaml(/^---\n([\s\S]*?)\n---/.exec(out)![1]).ask, ask).toBe(ask);
  }
});

test.each<[string, [id: number, status: string][], number | undefined]>([
  [
    "a failure before a cancelled run",
    [
      [2, "cancelled"],
      [1, "failed"],
    ],
    1,
  ],
  [
    "the running one while another waits",
    [
      [2, "queued"],
      [1, "running"],
    ],
    1,
  ],
  [
    "the newest of several results, in any order",
    [
      [1, "done"],
      [3, "skipped"],
      [2, "failed"],
    ],
    3,
  ],
  [
    "the newest waiting run if nothing ran",
    [
      [1, "queued"],
      [2, "queued"],
      [3, "cancelled"],
    ],
    2,
  ],
  [
    "nothing if every run was cancelled",
    [
      [2, "cancelled"],
      [1, "cancelled"],
    ],
    undefined,
  ],
])("a workflow's latest run is %s", (_, runs, expected) => {
  const run = (id: number, status: string, agent = "a") => ({ id, agent, status, started: 100 + id }) as AgentRun;
  const all = [run(9, "failed", "other"), ...runs.map(([id, status]) => run(id, status))];
  expect(latestRun(all, "a")?.id).toBe(expected);
});

test("the higher id is the latest of two runs that started together", () => {
  const run = (id: number) => ({ id, agent: "a", status: "done", started: 100 }) as AgentRun;
  expect(latestRun([run(1), run(2)], "a")?.id).toBe(2);
});
test("saving only the schedule rewrites nothing else in the frontmatter", () => {
  const description = `Sums up the week, ${"what happened, what was decided and what is still open ".repeat(3).trim()}`;
  const source = [
    "---",
    "name: weekly-review",
    `description: ${description}`,
    "allowed-tools: [Read, Grep]",
    "schedule: daily 08:00",
    "---",
    "",
    "Sum up the week.",
    "",
  ].join("\r\n");
  const saved = workflowContent(source, "fri 17:00", [], null, []);
  expect(saved).toContain(`description: ${description}\r\n`);
  expect(saved).toContain("allowed-tools: [Read, Grep]\r\n");
  expect(saved).toContain("schedule: fri 17:00\r\n");
  expect(saved).not.toContain("may-change");
  // The line endings the file had, everywhere.
  expect(saved.replace(/\r\n/g, "")).not.toContain("\n");
  expect(saved.endsWith("\r\nSum up the week.\r\n")).toBe(true);
  // Saved again with nothing changed: the file stays exactly as it is.
  expect(workflowContent(saved, "fri 17:00", [], null, [])).toBe(saved);
});
