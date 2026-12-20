import { Badge, Button, Notice } from "../design-system/components";
import { StatusLabel } from "../design-system/patterns";
import type { AgentRun, Proposal } from "../ipc/types";
import { isRunResult, useAttention } from "../state/attention";
import { useUi } from "../state/ui";
import { useWorkspace } from "../state/workspace";
import { dayAndTime } from "../time";
import { pendingForRun, runResult, workflowRunState } from "./workflowPresentation";
import "./runResults.css";
import { t, tc, tn } from "../i18n";

/** How many results the list shows; the ledger below has every run. */
export const RESULTS_SHOWN = 30;

function when(run: AgentRun) {
  const at = new Date((run.finished ?? run.started) * 1000);
  return {
    label: dayAndTime(at.getTime()),
    iso: at.toISOString(),
  };
}

const noteName = (path: string) => path.slice(path.lastIndexOf("/") + 1).replace(/\.md$/i, "");

/** The latest results of workflow runs, newest first: each run's reply or error, the notes it wrote and
 * the changes it left for review, with an unread state the sidebar's "All runs" badge counts. */
export function RunResults({ runs, pending }: { runs: AgentRun[]; pending: Proposal[] }) {
  const unread = useAttention((state) => state.unreadResultIds);
  const unreadSet = new Set(unread);
  const results = runs
    .filter(isRunResult)
    .sort((a, b) => (b.finished ?? b.started) - (a.finished ?? a.started) || b.id - a.id)
    .slice(0, RESULTS_SHOWN);
  const read = (ids: number[]) => useAttention.getState().markResultsRead(ids);
  return (
    <section className="run-results" aria-labelledby="run-results-heading">
      <header className="run-results-heading">
        <h2 id="run-results-heading">
          {t("Latest results")}
          {!!unread.length && (
            <Badge className="run-results-count">{t("{count} unread", { count: unread.length })}</Badge>
          )}
        </h2>
        <Button variant="secondary" disabled={!unread.length} onClick={() => read(unread)}>
          {t("Mark all as read")}
        </Button>
      </header>
      {!results.length ? (
        <Notice>{t("No results yet. When a workflow run ends, its reply and the notes it wrote appear here.")}</Notice>
      ) : (
        <ol className="run-results-list">
          {results.map((run) => {
            const reviews = pendingForRun(run, pending);
            const isUnread = unreadSet.has(run.id);
            const at = when(run);
            const text = runResult(run, "").replace(/\s+/g, " ").trim();
            return (
              <li key={run.id} className="run-result" data-unread={isUnread || undefined}>
                <article
                  aria-label={
                    isUnread
                      ? t("{title}, {when}, unread", { title: run.title, when: at.label })
                      : `${run.title}, ${at.label}`
                  }
                >
                  <header className="run-result-header">
                    {isUnread && (
                      <span
                        className="run-result-dot"
                        role="img"
                        aria-label={tc("an unread run result", "Unread")}
                        title={tc("an unread run result", "Unread")}
                      />
                    )}
                    <h3>{run.title}</h3>
                    <StatusLabel state={workflowRunState(run, reviews.length > 0)} />
                    <time dateTime={at.iso} className="mds-hint">
                      {at.label}
                    </time>
                  </header>
                  {text && <p className="run-result-text">{text.length > 400 ? `${text.slice(0, 400)}…` : text}</p>}
                  {!!run.changed_paths?.length && (
                    <div className="run-result-files">
                      <span className="mds-hint">{t("Wrote")}</span>
                      <ul>
                        {run.changed_paths.map((path) => (
                          <li key={path}>
                            <Button
                              className="mds-text-action"
                              title={path}
                              onClick={() => {
                                read([run.id]);
                                void useWorkspace.getState().open(path, { newTab: true });
                              }}
                            >
                              {noteName(path)}
                            </Button>
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                  {!!reviews.length && (
                    <div className="run-result-files">
                      <span className="mds-hint">
                        {tn(
                          reviews.length,
                          "Waiting for your review: {count} change",
                          "Waiting for your review: {count} changes",
                        )}
                      </span>
                      <ul>
                        {reviews.map((proposal) => (
                          <li key={proposal.id} title={proposal.path}>
                            {noteName(proposal.path)}
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                  <div className="run-result-actions">
                    {!!reviews.length && (
                      <Button
                        variant="secondary"
                        onClick={() => {
                          read([run.id]);
                          useUi.getState().openView("activity");
                        }}
                      >
                        {t("Review changes")}
                      </Button>
                    )}
                    <Button
                      onClick={() => {
                        read([run.id]);
                        useUi.getState().openView("run", String(run.id));
                      }}
                    >
                      {t("Open run log")}
                    </Button>
                    {isUnread && <Button onClick={() => read([run.id])}>{t("Mark as read")}</Button>}
                  </div>
                </article>
              </li>
            );
          })}
        </ol>
      )}
    </section>
  );
}
