import { RunsTable, type RunSummary } from "../design-system/patterns";
import type { AgentRun, Proposal } from "../ipc/types";
import { useUi } from "../state/ui";
import { dayAndTime } from "../time";
import { CancelRun } from "./CancelRun";
import { StopRun } from "./StopRun";
import { pendingForRun, workflowRunState, runDuration } from "./workflowPresentation";
import "../design-system/patterns.css";
import "./workflowStatus.css";
import { t, tc, tn } from "../i18n";

export function RunsLedger({
  runs,
  pending,
  newFailures,
}: {
  runs: AgentRun[];
  pending: Proposal[];
  newFailures?: ReadonlySet<number>;
}) {
  const rows: RunSummary[] = [...runs]
    .sort((a, b) => b.started - a.started || b.id - a.id)
    .map((run) => {
      const reviews = pendingForRun(run, pending).length;
      // Counted by the backend: the status carries no transcripts.
      const warnings = run.warnings ?? 0;
      const started = new Date(run.started * 1000);
      return {
        id: String(run.id),
        title: run.title,
        newFailure: run.status === "failed" && newFailures?.has(run.id),
        state: workflowRunState(run, reviews > 0),
        trigger: run.trigger || tc("run trigger", "Manual"),
        model: run.model || t("Default model"),
        started: dayAndTime(started.getTime()),
        dateTime: started.toISOString(),
        duration: runDuration(run),
        note: [
          reviews ? tn(reviews, "{count} pending change", "{count} pending changes") : "",
          warnings ? tn(warnings, "{count} tool warning", "{count} tool warnings") : "",
          run.error,
        ]
          .filter(Boolean)
          .join(" · "),
        action:
          run.status === "queued" ? (
            <CancelRun
              run={run}
              focusAfter={(button) => button.closest("tr")?.querySelector<HTMLElement>(".mds-text-action")}
            />
          ) : (
            run.status === "running" && <StopRun run={run} />
          ),
      };
    });
  return <RunsTable label={t("Workflow runs")} runs={rows} onOpenRun={(id) => useUi.getState().openView("run", id)} />;
}
