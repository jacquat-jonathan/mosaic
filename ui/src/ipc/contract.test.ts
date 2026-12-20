// @vitest-environment jsdom
// Both runners consume every scenario, including errors and post-failure state assertions.
import { expect, test } from "vitest";
import shared from "../../../fixtures/contract.json";
import uncovered from "../../../fixtures/contract-uncovered.json";
import type { ErrorCode } from "./bindings";
import { commands } from "./bindings";
import {
  bindingCall,
  mockCommandTable,
  mockInvoke,
  mockPropose,
  mockAgentInvoke,
  mockExternalDelete,
  mockExternalDirectory,
  mockHiddenFile,
  resetMock,
} from "./mock";

type Step = {
  cmd?: string;
  args?: Record<string, unknown>;
  expect?: unknown;
  result?: unknown;
  error?: string;
  save?: string;
  actor?: string;
  external_directory?: string;
  external_delete?: string;
  agent_proposes?: { path: string; content: string };
};
function lookup(value: unknown, path: string): unknown {
  return path.split(".").reduce<unknown>((v, key) => {
    if (v === null || typeof v !== "object" || !(key in v)) throw new Error(`unknown fixture reference: ${path}`);
    return (v as Record<string, unknown>)[key];
  }, value);
}
function resolve(value: unknown, last: unknown, proposal: number | null, saved: Record<string, unknown>): unknown {
  if (value === "$proposal") {
    if (proposal === null) throw new Error("no proposal yet");
    return proposal;
  }
  if (typeof value === "string" && value.startsWith("$last.")) return lookup(last, value.slice(6));
  if (typeof value === "string" && value.startsWith("$saved.")) return lookup(saved, value.slice(7));
  if (Array.isArray(value)) return value.map((v) => resolve(v, last, proposal, saved));
  if (value && typeof value === "object")
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, resolve(v, last, proposal, saved)]));
  return value;
}
for (const scenario of shared.scenarios) {
  test(`mock: ${scenario.name}`, async () => {
    resetMock();
    // The core runner writes these straight to disk; the mock keeps hidden files (`.claude/…`) apart.
    for (const [path, content] of Object.entries(scenario.files))
      if (path.split("/").some((part) => part.startsWith("."))) mockHiddenFile(path, content);
      else await mockInvoke("create_file", { path, content, root: null });
    // Files too large to spell out: this many bytes of "x".
    for (const [path, size] of Object.entries((scenario as { large_files?: Record<string, number> }).large_files ?? {}))
      await mockInvoke("create_file", { path, content: "x".repeat(size), root: null });
    if ("rules" in scenario) await mockInvoke("set_agent_rules", { rules: scenario.rules });
    let last: unknown = null;
    let proposal: number | null = null;
    const saved: Record<string, unknown> = {};
    for (const [i, step] of (scenario.steps as Step[]).entries()) {
      const at = `${scenario.name}, step ${i + 1}`;
      if (step.agent_proposes) {
        proposal = mockPropose(step.agent_proposes.path, step.agent_proposes.content);
        continue;
      }
      if (step.external_delete) {
        mockExternalDelete(step.external_delete);
        continue;
      }
      if (step.external_directory) {
        mockExternalDirectory(step.external_directory);
        continue;
      }
      const args = resolve(step.args ?? {}, last, proposal, saved) as Record<string, unknown>;
      const run = (step.actor === "agent" ? mockAgentInvoke : mockInvoke)(step.cmd!, args);
      if (step.error) {
        await expect(run, at).rejects.toMatchObject({ code: step.error });
        continue;
      }
      const value = await run;
      if (step.expect) expect(value, at).toMatchObject(resolve(step.expect, last, proposal, saved) as object);
      if ("result" in step) expect(value, at).toEqual(resolve(step.result, last, proposal, saved));
      if (step.save) saved[step.save] = structuredClone(value);
      last = value;
    }
  });
}

// Every command the app has is either checked against the core by a scenario above or listed in
// fixtures/contract-uncovered.json with the reason it isn't, so a new command can't skip the question.
/** Commands the UI invokes directly with a raw body, outside bindings.ts. */
const RAW = ["import_file"];
test("every command is contracted or listed as uncovered", () => {
  const all = [...mockCommandTable().keys()].sort();
  const used = new Set(shared.scenarios.flatMap((s) => (s.steps as Step[]).flatMap((step) => step.cmd ?? [])));
  const host = Object.keys(uncovered.host_only);
  const todo = Object.keys(uncovered.not_contracted);
  const fix = (c: string) =>
    `${c} has no scenario in fixtures/contract.json and no entry in fixtures/contract-uncovered.json. ` +
    `Add a scenario that calls it (and its case in crates/mosaic-core/tests/contract.rs), or add it to ` +
    `fixtures/contract-uncovered.json under "host_only" (nothing in the core to compare) or "not_contracted" ` +
    `(core behaviour the mock re-implements), with the reason as its value, for example ` +
    `"${c}": "Window plumbing in src-tauri; no core behaviour to compare."`;
  const problems = [
    ...all.filter((c) => !used.has(c) && !host.includes(c) && !todo.includes(c)).map(fix),
    ...[...used, ...host, ...todo]
      .filter((c) => !all.includes(c) && !RAW.includes(c))
      .map((c) => `${c} is not a command in ui/src/ipc/bindings.ts any more: remove it from the fixture or the list`),
    ...host
      .filter((c) => todo.includes(c))
      .map((c) => `${c} is under both "host_only" and "not_contracted" in fixtures/contract-uncovered.json: keep one`),
    ...[...host, ...todo]
      .filter((c) => used.has(c))
      .map((c) => `${c} now has a scenario: remove it from fixtures/contract-uncovered.json`),
  ];
  expect(problems).toEqual([]);
});

test("the mock reads every binding's command name and argument order from bindings.ts", () => {
  const table = mockCommandTable();
  expect(table.size).toBe(Object.keys(commands).length);
  for (const [cmd, [name, params]] of table) {
    expect(cmd).toMatch(/^[a-z][a-z0-9]*(_[a-z0-9]+)*$/);
    expect(commands[name].length, cmd).toBe(params.length);
  }
  expect(table.get("planner_complete_task")).toEqual([
    "plannerCompleteTask",
    ["id", "expectedRevision", "allowIncompleteSubtasks", "futureSessions", "generation"],
  ]);
  expect(table.get("carry_over")).toEqual(["carryOver", ["day", "path", "newNote", "generation"]]);
  expect(table.get("planner_summary")).toEqual(["plannerSummary", ["generation"]]);
});

test("bindings are read as written and as a minifier writes them", () => {
  // biome-ignore lint/suspicious/noExplicitAny: stand-ins for generated bindings
  const invoke = (..._: any[]) => null;
  expect(bindingCall((path: string, line: number) => invoke("set_task", { path, line }))).toEqual({
    cmd: "set_task",
    params: ["path", "line"],
  });
  expect(bindingCall(new Function("i", 'return (a,b)=>i("move_todo",{beforeId:b,id:a})')(invoke))).toEqual({
    cmd: "move_todo",
    params: ["id", "beforeId"],
  });
  expect(bindingCall(new Function("i", 'return a=>i("read_file",{path:a})')(invoke))).toEqual({
    cmd: "read_file",
    params: ["path"],
  });
  // A generator change (e.g. Result-wrapped bindings) must fail here, not in the dev server.
  expect(() => bindingCall(async () => ({ status: "ok", data: await invoke("x") }))).toThrow();
  expect(() => bindingCall((path: string, extra: number) => invoke("read_file", { path, extra: extra + 1 }))).toThrow();
});

test("the error codes the UI can compare against are exactly the core's", () => {
  // Fails to compile when the core adds or removes a code (`ErrorCode` comes from the bindings).
  const codes: Record<ErrorCode, true> = {
    not_found: true,
    already_exists: true,
    conflict: true,
    invalid_path: true,
    not_text: true,
    invalid: true,
    denied: true,
    stale_session: true,
    no_vault: true,
    unavailable: true,
    io: true,
    planner_corrupt: true,
    planner_newer_schema: true,
    planner_unavailable: true,
    vault_changed: true,
  };
  expect(Object.keys(codes)).toEqual(shared.error_codes);
  const expected = shared.scenarios.flatMap((s) => (s.steps as Step[]).flatMap((step) => step.error ?? []));
  for (const code of expected) expect(shared.error_codes).toContain(code);
});
