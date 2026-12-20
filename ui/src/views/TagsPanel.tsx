import { useEffect, useRef, useState } from "react";
import { Pencil } from "lucide-react";
import { api } from "../ipc/api";
import { errorMessage, type TagCount } from "../ipc/types";
import { useVault } from "../state/vault";
import { useSettledRevision } from "../state/settledRevision";
import { useUi } from "../state/ui";
import { Badge, Button, IconButton, Notice } from "../design-system/components";
import { requestTagRename, useTagRename } from "../state/tagRename";
import { DesignSystemScope } from "./DesignSystemScope";
import "./tagsPanel.css";
import { t, tn } from "../i18n";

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
  const list = useRef<HTMLDivElement>(null);
  // After a rename the row that had focus is gone: focus goes to the tag's row under its new name,
  // once the list has been fetched again and the rename's dialog has closed, whichever comes last.
  const renamed = useTagRename((s) => s.done);
  const renaming = useTagRename((s) => s.request !== null);
  const arrived = useRef(0);
  const refocus = useRef<{ to: string; after: number } | null>(null);
  useEffect(() => {
    refocus.current = renamed && { to: renamed.to.toLowerCase(), after: arrived.current };
  }, [renamed]);
  useEffect(() => {
    const pending = refocus.current;
    if (!pending || renaming || arrived.current === pending.after) return;
    refocus.current = null;
    // Only when focus is nowhere, or still in the list: the person may have moved on.
    const active = document.activeElement;
    if (active && active !== document.body && !list.current?.contains(active)) return;
    const row = [...(list.current?.querySelectorAll<HTMLElement>("[data-tag]") ?? [])].find(
      (node) => node.dataset.tag?.toLowerCase() === pending.to,
    );
    (row ?? summary.current)?.focus({ preventScroll: true });
  }, [tags, renaming]);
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
          arrived.current++;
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
    <DesignSystemScope className="tags-panel" role="group" aria-label={t("Tags")} aria-busy={loading}>
      {/* A refetch keeps the list that is there: only the first load has nothing to show. */}
      {loading && !tags ? (
        <p className="mds-hint" role="status">
          {t("Loading tags…")}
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
            {t("Retry tags")}
          </Button>
        </Notice>
      ) : (
        <>
          <p ref={summary} tabIndex={-1} className="mds-hint" role="status">
            {shown.length
              ? `${shown.length} ${shown.length === 1 ? "tag" : "tags"}`
              : t("No tags yet. Add #tags to your notes.")}
          </p>
          <div ref={list} className="tags-list" role="list" aria-label={t("Note tags")}>
            {shown.map((tag, index) => (
              <div key={tag.tag} role="listitem" className="tag-item">
                <Button
                  ref={index === 0 ? first : undefined}
                  className="tag-row"
                  data-tag={tag.tag}
                  aria-label={tn(tag.count, "Search #{tag} · {count} note", "Search #{tag} · {count} notes", {
                    tag: tag.tag,
                  })}
                  aria-keyshortcuts="F2"
                  onClick={() => useUi.getState().showSearch(`tag:${tag.tag}`)}
                  onKeyDown={(event) => {
                    if (event.key !== "F2") return;
                    event.preventDefault();
                    requestTagRename(tag.tag, event.currentTarget);
                  }}
                  onContextMenu={(event) => {
                    event.preventDefault();
                    const row = event.currentTarget;
                    // From the keyboard the event has no place: the menu opens under the row.
                    const bounds = row.getBoundingClientRect();
                    const [x, y] =
                      event.clientX || event.clientY ? [event.clientX, event.clientY] : [bounds.left, bounds.bottom];
                    useUi.getState().showMenu(x, y, [
                      {
                        label: t("Search #{tag}", { tag: tag.tag }),
                        action: () => useUi.getState().showSearch(`tag:${tag.tag}`),
                      },
                      { label: t("Rename…"), shortcut: "F2", action: () => requestTagRename(tag.tag, row) },
                    ]);
                  }}
                >
                  <span className="tag-name">#{tag.tag}</span>
                  <Badge aria-hidden="true">{tag.count}</Badge>
                </Button>
                <IconButton
                  className="tag-rename"
                  label={t("Rename tag {tag}…", { tag: tag.tag })}
                  onClick={(event) => requestTagRename(tag.tag, event.currentTarget)}
                >
                  <Pencil aria-hidden="true" />
                </IconButton>
              </div>
            ))}
          </div>
        </>
      )}
    </DesignSystemScope>
  );
}
