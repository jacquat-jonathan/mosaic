import { useEffect, useRef, useState } from "react";
import { Button, Notice } from "../../design-system/components";
import { api } from "../../ipc/api";
import { errorMessage, type PlannerActivityEntry } from "../../ipc/types";
import { activeLanguage, t, tx } from "../../i18n";
import { dateTime } from "../../i18n/format";
import { activityLine, activitySource } from "./activityLines";

export function ActivityTimeline({
  kind,
  id,
  revision,
  defaultOpen = false,
  designSystem = false,
}: {
  kind: "epic" | "task" | "event";
  id: string;
  revision: number;
  defaultOpen?: boolean;
  designSystem?: boolean;
}) {
  const [entries, setEntries] = useState<PlannerActivityEntry[]>([]),
    [error, setError] = useState<string | null>(null);
  const summary = useRef<HTMLElement>(null),
    retryFocus = useRef(false);
  const [loading, setLoading] = useState(true),
    [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!loading && retryFocus.current) {
      summary.current?.focus();
      retryFocus.current = false;
    }
  }, [loading]);
  useEffect(() => {
    setLoading(true);
    setEntries([]);
    setError(null);
    let current = true;
    void api.plannerActivity(kind, id).then(
      (value) => {
        if (current) {
          setEntries(value);
          setError(null);
          setLoading(false);
        }
      },
      (reason) => {
        if (current) {
          setError(errorMessage(reason));
          setLoading(false);
        }
      },
    );
    return () => {
      current = false;
    };
  }, [kind, id, revision, attempt]);
  return (
    <details className="planner-activity" open={defaultOpen || undefined}>
      <summary ref={summary}>
        {tx("Activity <span>{count}</span>", { span: (text) => <span>{text}</span> }, { count: entries.length })}
      </summary>
      {error ? (
        designSystem ? (
          <Notice tone="error">
            {error}
            <Button
              onClick={() => {
                retryFocus.current = true;
                setAttempt((value) => value + 1);
              }}
            >
              {t("Retry activity")}
            </Button>
          </Notice>
        ) : (
          <p className="error-text">{error}</p>
        )
      ) : designSystem && loading ? (
        <p className="mds-hint" role="status">
          {t("Loading activity…")}
        </p>
      ) : designSystem && !entries.length ? (
        <p className="mds-hint">{t("No activity yet.")}</p>
      ) : (
        <ol>
          {[...entries].reverse().map((entry) => {
            // English shows the core's summary. Another language shows the line built from the
            // entry's data, and the summary in English under it where it says more; an entry with
            // no such line shows the summary alone.
            const line = activeLanguage() === "en" ? undefined : activityLine(entry);
            const source = entry.source && activitySource(entry.source);
            return (
              <li key={entry.id}>
                <span>
                  {line === undefined ? (
                    entry.summary
                  ) : line === null ? (
                    <span lang="en" data-untranslated>
                      {entry.summary}
                    </span>
                  ) : (
                    line.text
                  )}
                  {source ? (
                    <small className="planner-activity-actor">
                      {" "}
                      · {entry.actor ? `${source}: ${entry.actor}` : source}
                    </small>
                  ) : null}
                </span>
                {line && line.english !== entry.summary ? (
                  <small lang="en" data-untranslated>
                    {entry.summary}
                  </small>
                ) : null}
                <time dateTime={entry.occurred_at}>{dateTime(new Date(entry.occurred_at))}</time>
              </li>
            );
          })}
        </ol>
      )}
    </details>
  );
}
