import { useEffect, useRef, useState } from "react";
import { api } from "../ipc/api";
import { errorMessage, type TagCount } from "../ipc/types";
import { useVault } from "../state/vault";
import { useSettledRevision } from "../state/settledRevision";
import { useUi } from "../state/ui";
import { Badge, Button, Notice } from "../design-system/components";
import { DesignSystemScope } from "./DesignSystemScope";
import "./tagsPanel.css";

export function TagsPanel() {
  const root = useVault((s) => s.vault?.root);
  // One refetch per burst of saves, and none behind a hidden window (see useSettledRevision).
  const revision = useSettledRevision();
  const [tags, setTags] = useState<TagCount[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [problem, setProblem] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [retryFocus, setRetryFocus] = useState(false);
  const first = useRef<HTMLButtonElement>(null);
  const retry = useRef<HTMLButtonElement>(null);
  const summary = useRef<HTMLParagraphElement>(null);
  const loadedRoot = useRef(root);
  useEffect(() => {
    if (!loading && retryFocus) {
      (problem ? retry.current : (first.current ?? summary.current))?.focus({ preventScroll: true });
      setRetryFocus(false);
    }
  }, [loading, problem, retryFocus]);
  useEffect(() => {
    let live = true;
    // Another vault's tags are not this vault's: they go at once, not when the new ones arrive.
    if (loadedRoot.current !== root) {
      loadedRoot.current = root;
      setTags(null);
    }
    setLoading(true);
    setProblem(null);
    api.tags().then(
      (value) => {
        if (live) {
          setTags(value);
          setLoading(false);
        }
      },
      (cause) => {
        if (live) {
          // The list on screen may be wrong by now: the problem replaces it.
          setTags(null);
          setProblem(errorMessage(cause));
          setLoading(false);
        }
      },
    );
    return () => {
      live = false;
    };
  }, [root, revision, attempt]);
  const shown = tags ?? [];
  return (
    <DesignSystemScope className="tags-panel" role="group" aria-label="Tags" aria-busy={loading}>
      {/* A refetch keeps the list that is there: only the first load has nothing to show. */}
      {loading && !tags ? (
        <p className="mds-hint" role="status">
          Loading tags…
        </p>
      ) : problem ? (
        <Notice tone="error">
          {problem}
          <Button
            ref={retry}
            variant="secondary"
            onClick={() => {
              // State, not a ref: the failed load's pending effect must not consume this request,
              // and loading must be true in the same commit so this load's failure can't either.
              setRetryFocus(true);
              setLoading(true);
              setAttempt((value) => value + 1);
            }}
          >
            Retry tags
          </Button>
        </Notice>
      ) : (
        <>
          <p ref={summary} tabIndex={-1} className="mds-hint" role="status">
            {shown.length
              ? `${shown.length} ${shown.length === 1 ? "tag" : "tags"}`
              : "No tags yet. Add #tags to your notes."}
          </p>
          <div className="tags-list" role="list" aria-label="Note tags">
            {shown.map((tag, index) => (
              <div key={tag.tag} role="listitem">
                <Button
                  ref={index === 0 ? first : undefined}
                  className="tag-row"
                  aria-label={`Search #${tag.tag} · ${tag.count} ${tag.count === 1 ? "note" : "notes"}`}
                  onClick={() => useUi.getState().showSearch(`tag:${tag.tag}`)}
                >
                  <span className="tag-name">#{tag.tag}</span>
                  <Badge aria-hidden="true">{tag.count}</Badge>
                </Button>
              </div>
            ))}
          </div>
        </>
      )}
    </DesignSystemScope>
  );
}
