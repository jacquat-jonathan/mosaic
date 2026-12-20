import type { RunState } from "../design-system/patterns";
import type { Agent, AgentRun, Proposal } from "../ipc/types";
import { parentOf } from "../paths";
import { t, tc, tn } from "../i18n";

export function pendingForRun(run: AgentRun | undefined, pending: Proposal[]) {
  if (!run) return [];
  return pending.filter((p) => run.proposal_ids?.includes(p.id));
}
/**
 * The run that tells how a workflow is doing. A run that waits or was cancelled has a later time than the
 * run it waited for, so it never hides that one; waiting runs count only if there is nothing else.
 */
export function latestRun(runs: AgentRun[], agent: string): AgentRun | undefined {
  const newest = runs.filter((run) => run.agent === agent).sort((a, b) => b.started - a.started || b.id - a.id);
  return (
    newest.find((run) => run.status !== "queued" && run.status !== "cancelled") ??
    newest.find((run) => run.status === "queued")
  );
}
export function runState(run: AgentRun, needsReview = false) {
  switch (run.status) {
    case "queued":
      return tc("workflow run status", "Waiting");
    case "running":
      return tc("workflow run status", "Running");
    case "failed":
      return tc("workflow run status", "Failed");
    case "skipped":
      return tc("workflow run status", "Skipped");
    case "cancelled":
      return tc("workflow run status", "Cancelled");
    case "stopped":
      return tc("workflow run status", "Stopped");
    case "interrupted":
      return tc("workflow run status", "Interrupted");
    default:
      return needsReview ? t("Needs review") : tc("workflow run status", "Completed");
  }
}
export function runDuration(run: AgentRun) {
  if (run.status === "running") return t("In progress");
  if (run.status === "queued") return tc("workflow run status", "Waiting");
  // A cancelled run never ran: its times only tell how long it waited.
  if (run.status === "cancelled" || run.finished === null) return "—";
  const seconds = Math.max(0, Math.round(run.finished - run.started));
  if (seconds < 60) return tc("duration", "{seconds}s", { seconds });
  if (seconds < 3600)
    return tc("duration", "{minutes}m {seconds}s", { minutes: Math.floor(seconds / 60), seconds: seconds % 60 });
  return tc("duration", "{hours}h {minutes}m", {
    hours: Math.floor(seconds / 3600),
    minutes: Math.floor((seconds % 3600) / 60),
  });
}
/** The run's error or output, or what its state says when it has neither. */
export function runResult(run: AgentRun, otherwise: string) {
  if (run.error || run.answer) return run.error || run.answer;
  if (run.status === "queued") return t("Waiting to start…");
  if (run.status === "running") return t("Waiting for output…");
  if (run.status === "cancelled") return t("Cancelled before it started.");
  return otherwise;
}

export const eventFolder = (event: string) =>
  /^created in\s+(.+)$/i.exec(event.trim())?.[1].replace(/^\/+|\/+$/g, "") ?? null;
export const matchesEventFolder = (path: string, folder: string) =>
  path.toLowerCase().endsWith(".md") && (!folder || path.startsWith(`${folder}/`));
export function workflowTrigger(agent: Agent) {
  const triggers = [...(agent.schedule ? [agent.schedule] : []), ...(agent.on ?? [])];
  return triggers.length ? triggers.join(" · ") : tc("run trigger", "Manual");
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
    run.status === "skipped" ||
    run.status === "cancelled" ||
    run.status === "stopped" ||
    run.status === "interrupted"
  )
    return run.status;
  return needsReview ? "needs-review" : "completed";
}

/**
 * The name a workflow titled `title` gets, as the backend makes it (`agents::slug`): lowercase letters
 * and digits joined by single hyphens, at most 64 characters. Empty when it has no letter or digit.
 */
export function agentName(title: string): string {
  let out = "";
  for (const c of title.trim().toLowerCase()) {
    if (/[\p{L}\p{N}]/u.test(c)) out += c;
    else if (out && !out.endsWith("-")) out += "-";
  }
  return [...out.replace(/-+$/, "")].slice(0, 64).join("");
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
  return tn(
    values.length,
    'Unknown "run-on" value: {values}. The rest of this workflow still works.',
    'Unknown "run-on" values: {values}. The rest of this workflow still works.',
    { values: values.join(", ") },
  );
}
