import type { RunState } from "../design-system/patterns";
import type { Agent, AgentRun, Proposal } from "../ipc/types";
import { parentOf } from "../state/vault";

export function pendingForRun(run: AgentRun | undefined, pending: Proposal[]) {
  if (!run) return [];
  return pending.filter((p) => run.proposal_ids?.includes(p.id));
}
export function runState(run: AgentRun, needsReview = false) {
  return run.status === "running"
    ? "Running"
    : run.status === "failed"
      ? "Failed"
      : run.status === "skipped"
        ? "Skipped"
        : needsReview
          ? "Needs review"
          : "Completed";
}
export function runDuration(run: AgentRun) {
  if (run.status === "running") return "In progress";
  if (run.finished === null) return "—";
  const seconds = Math.max(0, Math.round(run.finished - run.started));
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
  return `${Math.floor(seconds / 3600)}h ${Math.floor((seconds % 3600) / 60)}m`;
}

export const eventFolder = (event: string) =>
  /^created in\s+(.+)$/i.exec(event.trim())?.[1].replace(/^\/+|\/+$/g, "") ?? null;
export const matchesEventFolder = (path: string, folder: string) =>
  path.toLowerCase().endsWith(".md") && (!folder || path.startsWith(`${folder}/`));
export function workflowTrigger(agent: Agent) {
  const triggers = [...(agent.schedule ? [agent.schedule] : []), ...(agent.on ?? [])];
  return triggers.length ? triggers.join(" · ") : "Manual";
}
export const workflowDeleteTarget = (agent: Agent) => (agent.skill_folder ? parentOf(agent.path) : agent.path);

export function workflowRunState(run: AgentRun, needsReview = false): RunState {
  if (
    run.status === "ready" ||
    run.status === "needs-review" ||
    run.status === "running" ||
    run.status === "queued" ||
    run.status === "paused" ||
    run.status === "failed" ||
    run.status === "skipped"
  )
    return run.status;
  return needsReview ? "needs-review" : "completed";
}

/** The `may-change` scope that lets a scheduled agent change the planner (Board and calendar). */
export const PLANNER_SCOPE = "planner:";

/** A `may-change` entry naming app data (`planner:`) rather than a folder. */
export function isScopeEntry(entry: string): boolean {
  return entry.trim().endsWith(":");
}

/** The folders an agent may change without review (its `may-change` minus app-data scopes). */
export function allowedFolders(agent: Pick<Agent, "may_change">): string[] {
  return agent.may_change.filter((entry) => !isScopeEntry(entry));
}

/** Whether a scheduled agent may change the planner directly (`planner:` in `may-change`). */
export function canChangePlanner(agent: Pick<Agent, "may_change">): boolean {
  return agent.may_change.some((entry) => entry.trim().toLowerCase() === PLANNER_SCOPE);
}

/** The kinds a person can run a workflow on, in the order `run-on` is written. */
export const RUN_ON_KINDS = ["note", "selection", "task"] as const;

/** A warning for `run-on` values Mosaic doesn't know. It never stops a workflow from running. */
export function unknownRunOnMessage(values: string[]): string {
  return `Unknown "run-on" ${values.length === 1 ? "value" : "values"}: ${values.join(", ")}. The rest of this workflow still works.`;
}
