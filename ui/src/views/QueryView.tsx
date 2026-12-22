import { useCallback, useEffect, useRef, useState } from "react";
import { Button, Notice } from "../design-system/components";
import { cell } from "../editor/queryBlock";
import { api } from "../ipc/api";
import { errorMessage, type QueryResult } from "../ipc/types";
import { useVault } from "../state/vault";
import { useWorkspace } from "../state/workspace";
import { DesignSystemScope } from "./DesignSystemScope";
import "./queryView.css";
import { t, tn } from "../i18n";

/** The notes a query finds, as a tab (a bookmarked query opens here). */
export function QueryView({ query }: { query: string }) {
  const root = useVault((s) => s.vault?.root);
  const revision = useVault((s) => s.revision);
  const [result, setResult] = useState<QueryResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const live = useRef(true),
    focusAfter = useRef(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const retry = useRef<HTMLButtonElement>(null);
  const current = useCallback(() => live.current && useVault.getState().vault?.root === root, [root]);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);
  useEffect(() => {
    let active = true;
    setResult(null);
    setError(null);
    if (query)
      void api.query(query).then(
        (next) => {
          if (active && current()) setResult(next);
        },
        (reason) => {
          if (active && current()) setError(errorMessage(reason));
        },
      );
    return () => {
      active = false;
    };
  }, [query, revision, tick, current]);
  useEffect(() => {
    if (!focusAfter.current || (!result && !error)) return;
    focusAfter.current = false;
    (error ? retry.current : heading.current)?.focus();
  }, [result, error]);
  return (
    <DesignSystemScope as="main" className="query-view" aria-label={t("Query")}>
      <h1 ref={heading} tabIndex={-1}>
        {t("Query")}
      </h1>
      {query && (
        <p className="query-expression">
          <code>{query}</code>
        </p>
      )}
      {error && (
        <Notice tone="error" role="alert">
          <strong>{t("Could not load this view")}</strong>
          <p>{error}</p>
          <Button
            ref={retry}
            variant="secondary"
            onClick={() => {
              focusAfter.current = true;
              setTick((value) => value + 1);
            }}
          >
            {t("Retry")}
          </Button>
        </Notice>
      )}
      {!query ? (
        <Notice>{t("This saved view is unavailable.")}</Notice>
      ) : (
        !result &&
        !error && (
          <p className="mds-hint" role="status">
            {t("Loading results…")}
          </p>
        )
      )}
      {result && (
        <>
          <p className="mds-hint" role="status">
            {result.total > result.rows.length
              ? tn(result.total, "{count} results · showing {shown}", "{count} results · showing {shown}", {
                  shown: result.rows.length,
                })
              : tn(result.total, "{count} results", "{count} results")}
          </p>
          <ul className="query-results" aria-label={t("Query results")}>
            {result.rows.map((row) => (
              <li key={row.path} className="query-row">
                <Button
                  onClick={() => {
                    if (current()) void useWorkspace.getState().open(row.path, { newTab: true });
                  }}
                >
                  {row.title}
                </Button>
                <div className="query-meta">
                  {result.columns.map((column) => (
                    <span key={column}>
                      {column}: {cell(row, column)}
                    </span>
                  ))}
                </div>
              </li>
            ))}
          </ul>
          {result.total === 0 && <p className="mds-hint">{t("No notes match this view.")}</p>}
        </>
      )}
    </DesignSystemScope>
  );
}
