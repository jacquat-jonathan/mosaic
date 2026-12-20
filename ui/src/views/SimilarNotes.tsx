import { useEffect, useRef, useState } from "react";
import { create } from "zustand";
import { api } from "../ipc/api";
import { errorMessage, type SimilarNote } from "../ipc/types";
import { useVault } from "../state/vault";
import { useWorkspace } from "../state/workspace";
import { Badge, Button, Notice } from "../design-system/components";
import { t, tc } from "../i18n";

/** A request from the "Find similar notes" command: the next Similar notes section shown opens and
 * takes focus. */
const useSimilarRequest = create<{ pending: boolean }>(() => ({ pending: false }));

export function requestSimilarNotes() {
  useSimilarRequest.setState({ pending: true });
}

/** Notes related to `path` (links, co-citation, tags, folder, shared words), for the note's details.
 * Loaded when opened, like Unlinked mentions: the ranking reads the whole link graph. */
export function SimilarNotes({ path, root, revision }: { path: string; root: string | undefined; revision: number }) {
  const [open, setOpen] = useState(false),
    [notes, setNotes] = useState<SimilarNote[] | null>(null);
  const [problem, setProblem] = useState<string | null>(null),
    [loading, setLoading] = useState(false),
    [tick, setTick] = useState(0);
  const toggle = useRef<HTMLButtonElement>(null);
  const mounted = useRef(true);
  const pending = useSimilarRequest((s) => s.pending);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    if (!pending) return;
    useSimilarRequest.setState({ pending: false });
    setOpen(true);
    requestAnimationFrame(() => {
      toggle.current?.scrollIntoView?.({ block: "nearest" });
      toggle.current?.focus({ preventScroll: true });
    });
  }, [pending]);
  useEffect(() => {
    if (!open) return;
    let live = true;
    setLoading(true);
    setProblem(null);
    api
      .similarNotes(path, 10)
      .then(
        (value) => {
          if (live) setNotes(value);
        },
        (cause) => {
          if (live) setProblem(errorMessage(cause));
        },
      )
      .finally(() => {
        if (live) setLoading(false);
      });
    return () => {
      live = false;
    };
  }, [open, path, root, revision, tick]);
  const current = () => mounted.current && useVault.getState().vault?.root === root;
  return (
    <section aria-label={t("Similar notes")} aria-busy={loading}>
      <h3>
        <Button ref={toggle} className="section-toggle" aria-expanded={open} onClick={() => setOpen((value) => !value)}>
          {open ? "▾" : "▸"} {t("Similar notes")} {notes && open && <Badge>{notes.length}</Badge>}
        </Button>
      </h3>
      {open && loading && !notes && (
        <p className="mds-hint" role="status">
          {t("Finding similar notes…")}
        </p>
      )}
      {open && !loading && notes?.length === 0 && (
        <p className="mds-hint">{t("No related notes found by links, tags, folder or shared words.")}</p>
      )}
      {open &&
        notes?.map((note) => (
          <div key={note.path} className="backlink similar-note">
            <Button
              className="detail-link backlink-source"
              data-user-label
              title={note.path}
              onClick={(event) =>
                void useWorkspace
                  .getState()
                  .open(note.path, { newTab: event.metaKey })
                  .catch((cause) => current() && setProblem(errorMessage(cause)))
              }
            >
              <span data-user-content>{note.title}</span>
              {note.linked && (
                <>
                  {" "}
                  <Badge className="similar-linked">{tc("similar note badge", "linked")}</Badge>
                </>
              )}
            </Button>
            {note.excerpt && <p className="backlink-context">{note.excerpt}</p>}
            <p className="mds-hint similar-reasons">{note.reasons.join(" · ")}</p>
          </div>
        ))}
      {open && problem && (
        <Notice tone="error">
          {problem}
          <Button
            variant="secondary"
            disabled={loading}
            onClick={() => {
              toggle.current?.focus();
              setTick((value) => value + 1);
            }}
          >
            {t("Retry similar notes")}
          </Button>
        </Notice>
      )}
    </section>
  );
}
