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
      aria-label="Workflow run"
    >
      {!run ? (
        <Notice>This run is unavailable.</Notice>
      ) : (
        <RunPanel
          title={run.title}
          titleAs={compact ? "h2" : "h1"}
          state={workflowRunState(run, proposals.length > 0)}
          metadata={
            <>
              <time dateTime={new Date(run.started * 1000).toISOString()}>
                {new Date(run.started * 1000).toLocaleString(undefined, {
                  month: "short",
                  day: "numeric",
                  hour: "2-digit",
                  minute: "2-digit",
                })}
              </time>
              <span>{run.trigger || "Manual run"}</span>
              <span>{run.model || "Default model"}</span>
              {run.late && <span>Started late</span>}
            </>
          }
          details={
            <details className="run-details">
              <summary>Run details</summary>
              <dl className="mds-metadata">
                {run.subject && (
                  <div>
                    <dt>Subject</dt>
                    <dd>
                      <Button variant="secondary" onClick={() => openSubject(run.subject!)}>
                        {run.subject.title}
                      </Button>
                    </dd>
                  </div>
                )}
                {typeof run.reply === "string" && (
                  <div>
                    <dt>Answer</dt>
                    <dd>{run.reply || "Left blank"}</dd>
                  </div>
                )}
                {[
                  ["Trigger", run.trigger || "Manual"],
                  ["Model", run.model || "Claude Code default"],
                  [neverStarted ? "Added" : "Started", new Date(run.started * 1000).toLocaleString()],
                  ...(run.finished ? [["Finished", new Date(run.finished * 1000).toLocaleString()]] : []),
                  ["Attempts", String(run.attempts ?? 1)],
                  ...(run.chain_id ? [["Workflow chain", `Depth ${run.chain_depth ?? 0} · ${run.chain_id}`]] : []),
                  ...(warnings ? [["Tool calls", `${warnings} failed ${warnings === 1 ? "call" : "calls"}`]] : []),
                ].map(([label, value], index) => (
                  <div key={index}>
                    <dt>{label}</dt>
                    <dd>{value}</dd>
                  </div>
                ))}
              </dl>
            </details>
          }
          logTitle={items.length ? "Run log" : "Result"}
          transcriptProps={{
            className: "run-transcript",
            "aria-label": "Run log",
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
                  {warnings} tool {warnings === 1 ? "warning" : "warnings"}
                </span>
              )}
              <span>{run.changed_paths?.length ?? 0} files changed</span>
              <span>{proposals.length ? `${proposals.length} pending reviews` : "No pending reviews"}</span>
              {!!run.changed_paths?.length && (
                <details className="run-details run-files">
                  <summary>Changed files</summary>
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
                  <summary>Tool activity</summary>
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
                Open activity and reviews
              </Button>
              {error && <Notice tone="error">{error}</Notice>}
            </>
          }
        >
          {transcript?.truncated && <Notice>Only the latest activity is shown; this log was shortened.</Notice>}
          {items.length ? (
            items.map((item, index) => <TranscriptItem key={index} item={item} />)
          ) : (
            <TranscriptItem
              item={{
                kind: run.error ? "error" : "text",
                text: runResult(run, "No output recorded."),
              }}
            />
          )}
          {run.status === "running" && items.length > 0 && (
            <p className="mds-hint" role="status">
              Working…
            </p>
          )}
        </RunPanel>
      )}
    </DesignSystemScope>
  );
}
