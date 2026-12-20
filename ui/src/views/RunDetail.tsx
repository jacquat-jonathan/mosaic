import { useEffect, useMemo, useRef, useState } from "react";
import { TriangleAlert } from "lucide-react";
import { Button, Notice } from "../design-system/components";
import { RunPanel } from "../design-system/patterns";
import { api, onTesseraTranscript } from "../ipc/api";
import { errorMessage, type RunTranscript, type SubjectRecord } from "../ipc/types";
import { useAttention } from "../state/attention";
import { openBoardTask } from "../state/boardTask";
import type { ChatItem } from "../state/chatTypes";
import { useReview } from "../state/review";
import { appendTranscriptEvent } from "../state/transcript";
import { useUi } from "../state/ui";
import { useVault } from "../state/vault";
import { sessionGeneration } from "../state/vaultSession";
import { useWorkspace } from "../state/workspace";
import { CancelRun } from "./CancelRun";
import { StopRun } from "./StopRun";
import { DesignSystemScope } from "./DesignSystemScope";
import { TranscriptItem, openTranscriptLink } from "./Transcript";
import { pendingForRun, runResult, workflowRunState } from "./workflowPresentation";
import "../design-system/patterns.css";
import "./workflowStatus.css";
import "./runDetail.css";
import { t, tc, tn } from "../i18n";
import { dateTime } from "../i18n/format";

/**
 * A run's transcript, fetched for this run alone: again when its state changes and when the backend
 * says it grew. One request at a time; a change during one asks once more after it.
 */
function useRunTranscript(id: number | undefined, version: string) {
  const [transcript, setTranscript] = useState<RunTranscript | null>(null);
  // The activation this view opened in (it is remade for another vault).
  const [generation] = useState(sessionGeneration);
  useEffect(() => {
    if (id === undefined) return;
    let live = true;
    let loading = false;
    let again = false;
    const load = async () => {
      if (loading) {
        again = true;
        return;
      }
      loading = true;
      try {
        do {
          again = false;
          const next = await api.tesseraTranscript(id, generation);
          if (live) setTranscript(next);
        } while (again && live);
      } catch {
        // What is shown stays; the next change asks again.
      } finally {
        loading = false;
      }
    };
    void load();
    let off: (() => void) | null = null;
    void onTesseraTranscript((run) => {
      if (run === id) void load();
    }).then((unlisten) => (live ? (off = unlisten) : unlisten()));
    return () => {
      live = false;
      off?.();
    };
  }, [id, version, generation]);
  return transcript;
}

export function RunDetail({ id, compact = false }: { id: string; compact?: boolean }) {
  const root = useVault((state) => state.vault?.root);
  return <RunView key={`${root}:${id}`} id={id} compact={compact} root={root} />;
}
function RunView({ id, compact, root }: { id: string; compact: boolean; root?: string }) {
  const run = useAttention((state) => state.status?.runs.find((entry) => String(entry.id) === id));
  const pending = useReview((state) => state.pending);
  const [error, setError] = useState<string | null>(null);
  const log = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const transcript = useRunTranscript(run?.id, run ? `${run.status}:${run.finished}:${run.attempts}` : "");
  const events = transcript?.events;
  useEffect(() => {
    if (follow.current && log.current) log.current.scrollTop = log.current.scrollHeight;
  }, [events]);
  const recordError = (cause: unknown) => {
    if (useVault.getState().vault?.root === root) setError(errorMessage(cause));
  };
  const openFile = (path: string) => {
    if (useVault.getState().vault?.root !== root) return;
    setError(null);
    void useWorkspace.getState().open(path, { newTab: true }).catch(recordError);
  };
  const openSubject = ({ path, task_id }: SubjectRecord) => {
    if (useVault.getState().vault?.root !== root) return;
    if (task_id) openBoardTask(task_id);
    else if (path) openFile(path);
  };
  const unread = useAttention((state) => !!run && state.unreadResultIds.includes(run.id));
  // Seeing a run's result here reads it, as in All runs › Latest results.
  useEffect(() => {
    if (unread && run) useAttention.getState().markResultsRead([run.id]);
  }, [unread, run]);
  const neverStarted = run?.status === "queued" || run?.status === "cancelled";
  const proposals = pendingForRun(run, pending);
  const items = useMemo(() => (events ?? []).reduce<ChatItem[]>(appendTranscriptEvent, []), [events]);
  const warnings = items.filter((item) => item.kind === "tool" && item.error).length;
  return (
    <DesignSystemScope
      className={`${compact ? "context-content" : "workspace-page"} run-detail workflow-status-scope`}
      role="group"
      aria-label={t("Workflow run")}
    >
      {!run ? (
        <Notice>{t("This run is unavailable.")}</Notice>
      ) : (
        <RunPanel
          title={run.title}
          titleAs={compact ? "h2" : "h1"}
          state={workflowRunState(run, proposals.length > 0)}
          metadata={
            <>
              <time dateTime={new Date(run.started * 1000).toISOString()}>
                {dateTime(new Date(run.started * 1000), {
                  month: "short",
                  day: "numeric",
                  hour: "2-digit",
                  minute: "2-digit",
                })}
              </time>
              <span>{run.trigger || t("Manual run")}</span>
              <span>{run.model || t("Default model")}</span>
              {run.late && <span>{t("Started late")}</span>}
            </>
          }
          details={
            <details className="run-details">
              <summary>{t("Run details")}</summary>
              <dl className="mds-metadata">
                {run.subject && (
                  <div>
                    <dt>{t("Subject")}</dt>
                    <dd>
                      <Button variant="secondary" onClick={() => openSubject(run.subject!)}>
                        {run.subject.title}
                      </Button>
                    </dd>
                  </div>
                )}
                {typeof run.reply === "string" && (
                  <div>
                    <dt>{t("Answer")}</dt>
                    <dd>{run.reply || t("Left blank")}</dd>
                  </div>
                )}
                {[
                  [t("Trigger"), run.trigger || tc("run trigger", "Manual")],
                  [t("Model"), run.model || t("Claude Code default")],
                  [neverStarted ? t("Added") : t("Started"), dateTime(new Date(run.started * 1000))],
                  ...(run.finished ? [[t("Finished"), dateTime(new Date(run.finished * 1000))]] : []),
                  [t("Attempts"), String(run.attempts ?? 1)],
                  ...(run.chain_id
                    ? [
                        [
                          t("Workflow chain"),
                          t("Depth {value} · {chain_id}", { value: run.chain_depth ?? 0, chain_id: run.chain_id }),
                        ],
                      ]
                    : []),
                  ...(warnings ? [[t("Tool calls"), tn(warnings, "{count} failed call", "{count} failed calls")]] : []),
                ].map(([label, value], index) => (
                  <div key={index}>
                    <dt>{label}</dt>
                    <dd>{value}</dd>
                  </div>
                ))}
              </dl>
            </details>
          }
          logTitle={items.length ? t("Run log") : t("Result")}
          transcriptProps={{
            className: "run-transcript",
            "aria-label": t("Run log"),
            role: "region",
            tabIndex: 0,
            ref: log,
            onClick: (event) => {
              if (useVault.getState().vault?.root === root) openTranscriptLink(event, recordError);
            },
            onScroll: () => {
              const el = log.current;
              if (el) follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
            },
          }}
          outcome={
            <>
              {!!warnings && (
                <span className="run-warning">
                  <TriangleAlert size={15} aria-hidden="true" />
                  {tn(warnings, "{count} tool warning", "{count} tool warnings")}
                </span>
              )}
              <span>{tn(run.changed_paths?.length ?? 0, "{count} files changed", "{count} files changed")}</span>
              <span>
                {proposals.length
                  ? tn(proposals.length, "{count} pending reviews", "{count} pending reviews")
                  : t("No pending reviews")}
              </span>
              {!!run.changed_paths?.length && (
                <details className="run-details run-files">
                  <summary>{t("Changed files")}</summary>
                  <div>
                    {run.changed_paths.map((path) => (
                      <Button variant="secondary" key={path} onClick={() => openFile(path)}>
                        {path}
                      </Button>
                    ))}
                  </div>
                </details>
              )}
              {!!run.changes?.length && !events?.length && (
                <details className="run-details run-files">
                  <summary>{t("Tool activity")}</summary>
                  <ul>
                    {run.changes.map((change, index) => (
                      <li key={index}>{change}</li>
                    ))}
                  </ul>
                </details>
              )}
              {run.status === "queued" && <CancelRun run={run} focusAfter={() => log.current} />}
              {run.status === "running" && <StopRun run={run} />}
              <Button
                variant="secondary"
                onClick={() => {
                  if (useVault.getState().vault?.root === root) useUi.getState().openView("activity");
                }}
              >
                {t("Open activity and reviews")}
              </Button>
              {error && <Notice tone="error">{error}</Notice>}
            </>
          }
        >
          {transcript?.truncated && <Notice>{t("Only the latest activity is shown; this log was shortened.")}</Notice>}
          {items.length ? (
            items.map((item, index) => <TranscriptItem key={index} item={item} />)
          ) : (
            <TranscriptItem
              item={{
                kind: run.error ? "error" : "text",
                text: runResult(run, t("No output recorded.")),
              }}
            />
          )}
          {run.status === "running" && items.length > 0 && (
            <p className="mds-hint" role="status">
              {t("Working…")}
            </p>
          )}
        </RunPanel>
      )}
    </DesignSystemScope>
  );
}
