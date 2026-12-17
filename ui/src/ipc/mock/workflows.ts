// Agents and workflows: proposals, workflow definitions and approvals, the run queue, and the
// helpers agent fixtures and browser testing use.

import type { Agent, AgentRun, CoreError, Proposal, RunSubject } from "../types";
import type { PendingWorkflow } from "../bindings";
import { kindOf } from "../kinds";
import { parse as parseYaml } from "yaml";
import { M } from "./state";
import { mockSession, emit } from "./events";
import { files, err, norm, hash, exists } from "./files";
import { mockInvoke } from "./invoke";
import { mockTaskHidden } from "./planner";

/** Browser testing: what an agent's change in a folder under review leaves behind. */
export function mockPropose(path: string, content: string | null, actor = "claude-code"): number {
  const now = Date.now();
  const existing = files.get(path);
  // Like the core: a later change updates the pending proposal, and `updated` always moves on.
  const pending = M.proposals.find((x) => x.path === path && x.status === "pending");
  if (pending) {
    Object.assign(pending, {
      action: content === null ? "deleted" : pending.base_hash === null ? "created" : "edited",
      content,
      hash: content === null ? null : hash(content),
      updated: Math.max(now, pending.updated + 1),
    });
    emit("history-changed", mockSession());
    return pending.id;
  }
  const p = {
    id: M.proposals.length + 1,
    path,
    action: (content === null ? "deleted" : existing ? "edited" : "created") as Proposal["action"],
    status: "pending" as const,
    source: "agent",
    actor,
    created: now,
    updated: now,
    decided: null,
    reason: null,
    base_hash: existing ? hash(existing.content) : null,
    hash: content === null ? null : hash(content),
    stale: false,
    overwrote: false,
    binary: false,
    to_path: null,
    update_links: true,
    content,
    // Like the core keeping the file as the agent saw it, for the review's "changed since" diff.
    base: existing ? existing.content : null,
  };
  M.proposals.push(p);
  // Like an agent's MCP server writing the history database.
  emit("history-changed", mockSession());
  return p.id;
}
// Reachable from the browser console (a module imported by URL can be a separate copy after a hot reload).
(globalThis as { mosaicMock?: object }).mosaicMock = { propose: mockPropose };

export function pendingWorkflows(): PendingWorkflow[] {
  const agents = mockAgents();
  if (M.approveExistingWorkflows) {
    for (const a of agents) M.workflowApprovals.set(a.path, hash(files.get(a.path)?.content ?? ""));
    M.approveExistingWorkflows = false;
  }
  return agents.flatMap((a) => {
    const f = files.get(a.path);
    if (!f || M.workflowApprovals.get(a.path) === hash(f.content)) return [];
    const { name, title, path, schedule, on, web, shell, may_change } = a;
    return [{ name, title, path, hash: hash(f.content), schedule, on, web, shell, may_change }];
  });
}

export function mockAgents(): Agent[] {
  const folder = String(M.vaultPreferences.get(M.mockRoot)?.agents_folder ?? "Agents");
  return [...files.entries()]
    .filter(
      ([p]) =>
        p.startsWith(`${folder}/`) &&
        // As `agents::agent_file`: the person's own ready-made workflows are never agents.
        !p
          .slice(folder.length + 1)
          .toLowerCase()
          .startsWith("workflow templates/") &&
        (/^[^/]+\.md$/i.test(p.slice(folder.length + 1)) || /^[^/]+\/SKILL\.md$/i.test(p.slice(folder.length + 1))),
    )
    .map(([path, f]) => {
      const skill = /\/SKILL\.md$/i.test(path);
      const title = skill ? path.slice(folder.length + 1).split("/")[0] : path.split("/").pop()!.replace(/\.md$/i, "");
      const fm = /^---\r?\n(?:([\s\S]*?)\r?\n)??---/.exec(f.content);
      let props: Record<string, unknown> = {};
      try {
        props = parseYaml(fm?.[1] ?? "") ?? {};
      } catch {
        /* Invalid frontmatter. */
      }
      const body = f.content.slice(fm?.[0].length ?? 0).trim();
      const allowed = props["may-change"] ?? props.may_change;
      const events = props.on;
      const runOn = props["run-on"] ?? props.run_on;
      const kinds = (Array.isArray(runOn) ? runOn : runOn == null ? [] : [runOn])
        .filter((v): v is string => typeof v === "string")
        .map((v) => v.trim())
        .filter(Boolean);
      const known = ["note", "selection", "task"] as const;
      const ask = typeof props.ask === "string" ? props.ask.trim() : "";
      const on = Array.isArray(events) ? events.map(String) : typeof events === "string" ? [events] : [];
      // As `agents::parse_agent`: a new note must never steer shell commands.
      const shell = props.shell === true || ["true", "yes", "on"].includes(String(props.shell).trim().toLowerCase());
      const definitionError =
        shell && on.length
          ? "This workflow's settings have a mistake: `shell` can't be on in a workflow with `on` events, since a new note would steer its commands; run it on a schedule or start it yourself instead."
          : undefined;
      return {
        name: String(props.name ?? title)
          .toLowerCase()
          .replace(/[^\p{L}\p{N}]+/gu, "-")
          .replace(/^-|-$/g, ""),
        title,
        path,
        skill_folder: skill,
        description: String(props.description ?? body.split("\n").find((l) => l.trim()) ?? title),
        schedule: typeof props.schedule === "string" ? props.schedule : null,
        on,
        model: typeof props.model === "string" ? props.model : null,
        may_change: Array.isArray(allowed) ? allowed.map(String) : typeof allowed === "string" ? [allowed] : [],
        web: props.web === true || ["true", "yes", "on"].includes(String(props.web).toLowerCase()),
        shell,
        run_on: known.filter((k) => kinds.some((v) => v.toLowerCase() === k)),
        run_on_unknown: [...new Set(kinds.filter((v) => !known.some((k) => k === v.toLowerCase())))],
        ask: ask || null,
        instructions: body,
        ...(definitionError ? { definition_error: definitionError } : {}),
      };
    });
}

/** Source boundary used by agent fixtures; ordinary UI commands intentionally bypass agent rules. */
export async function mockAgentInvoke(cmd: string, args: Record<string, unknown>) {
  if (cmd !== "read_file" && cmd !== "write_file") throw err("invalid", "Agent fixture supports read/write only");
  const path = norm(args.path);
  const access = M.agentRules
    .filter((r) => path === r.path || path.startsWith(`${r.path}/`))
    .sort((a, b) => b.path.length - a.path.length)[0]?.access;
  if (access === "hidden") throw err(cmd === "read_file" ? "not_found" : "denied", "Unavailable path");
  if (access === "read-only" && cmd !== "read_file") throw err("denied", "Read-only path");
  return mockInvoke(cmd, args);
}

/** Like `settings::access_for`: folder rules ignore case and Unicode form. */
function hiddenFromAgents(path: string) {
  const key = (p: string) => p.normalize("NFC").toLowerCase().normalize("NFC");
  return M.agentRules.some(
    (r) => r.access === "hidden" && (!r.path || key(path) === key(r.path) || key(path).startsWith(`${key(r.path)}/`)),
  );
}

export function checkRunOn(agent: Agent, subject: RunSubject) {
  if (!agent.run_on.includes(subject.kind)) throw err("invalid", `${agent.title} isn't set up to run on this`);
}

/** Like `tessera::check_subject`: throws why a workflow can't run on this, or returns it as it is now. */
export function checkSubject(subject: RunSubject): RunSubject {
  if (subject.kind === "task") {
    const task = M.plannerTasks.find((t) => t.id === subject.id);
    if (!task || mockTaskHidden(task.id)) throw err("invalid", "This task is no longer on the Board.");
    return { kind: "task", id: task.id, title: task.title };
  }
  if (hiddenFromAgents(subject.path)) throw err("invalid", "This is hidden from AI, so workflows can't use it.");
  if (!exists(subject.path)) throw err("invalid", "This note no longer exists.");
  if (!files.has(subject.path) || kindOf(subject.path) !== "markdown")
    throw err("invalid", "Workflows can only run on notes.");
  if (subject.kind === "selection") {
    if (!subject.text.trim()) throw err("invalid", "Select some text first.");
    if ([...subject.text].length > 20_000)
      throw err("invalid", "Select at most 20,000 characters, or run the workflow on the whole note.");
  }
  return subject;
}

export const nowSeconds = () => Math.floor(Date.now() / 1000);
export const workflowRunning = (agent: string) =>
  M.tesseraRuns.some((r) => r.agent === agent && r.status === "running");

/** Takes a run out of the waiting ones and makes it the newest, as `tessera::leave_queue` does. */
export function leaveQueue(run: AgentRun, change: Partial<AgentRun>) {
  M.waitingSubjects.delete(run.id);
  M.tesseraRuns.splice(M.tesseraRuns.indexOf(run), 1);
  M.tesseraRuns.unshift(Object.assign(run, change));
}

/** Starts the workflow's oldest waiting run if it is free; one that can't start is skipped. */
export function startWaiting(agent: string) {
  while (!workflowRunning(agent)) {
    const run = M.tesseraRuns.filter((r) => r.agent === agent && r.status === "queued").pop();
    if (!run) return;
    try {
      const workflow = mockAgents().find((a) => a.name === agent);
      if (!workflow) throw err("invalid", "This workflow was deleted.");
      const subject = M.waitingSubjects.get(run.id)!;
      checkRunOn(workflow, subject);
      checkSubject(subject);
      leaveQueue(run, { status: "running", started: nowSeconds(), attempts: 1 });
    } catch (e) {
      leaveQueue(run, { status: "skipped", finished: nowSeconds(), error: (e as CoreError).message });
    }
  }
}

/** Ends a run started with `tesseraRunOn`, which otherwise stays "running", and starts the next one. */
export function finishMockRun(
  id: number,
  { status, proposal_ids = [], error = null }: Partial<Pick<AgentRun, "status" | "proposal_ids" | "error">> = {},
) {
  const run = M.tesseraRuns.find((r) => r.id === id && r.status === "running");
  if (!run) throw err("invalid", `mock: run ${id} isn't running`);
  Object.assign(run, {
    status: status ?? (error ? "failed" : "done"),
    finished: nowSeconds(),
    answer: error ? "" : "Mock run completed.",
    error,
    proposals: proposal_ids.length,
    proposal_ids,
  });
  startWaiting(run.agent);
  emit("tessera-changed", {});
}

/** Like the core: an unknown proposal is not found, a decided one can't be decided again. */
function pendingProposal(id: number) {
  const p = M.proposals.find((x) => x.id === id);
  if (!p) throw err("not_found", `proposal ${id}`);
  if (p.status !== "pending") throw err("invalid", `proposal ${id} is already ${p.status}`);
  return p;
}

/** Like the core: deciding on a version of the proposal the person didn't see is a conflict. */
export function seenProposal(id: number, seen: number | null | undefined) {
  const p = pendingProposal(id);
  if (seen != null && seen !== p.updated) throw err("conflict", `proposal ${id} changed since it was reviewed`);
  return p;
}
