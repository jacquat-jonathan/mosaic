import { useEffect, useRef, useState } from "react";
import { ChevronRight, Star } from "lucide-react";
import { api } from "../ipc/api";
import { errorMessage, type SearchHit } from "../ipc/types";
import { useVault } from "../state/vault";
import { useWorkspace } from "../state/workspace";
import { useUi } from "../state/ui";
import { useReplace } from "../state/replace";
import { Badge, Button, IconButton, Notice, TextField } from "../design-system/components";
import { DesignSystemScope } from "./DesignSystemScope";
import { jumpToPdfPage } from "../viewers/pdfJump";
import { ReplacePanel } from "./ReplacePanel";
import "./searchPanel.css";

/** Renders the core's match markers (U+E000 opens, U+E001 closes) as highlighted text; a `**`
 * written in the note stays plain text. */
export function Snippet({ text }: { text: string }) {
  const parts = text.split(/[\uE000\uE001]/);
  return <>{parts.map((p, i) => (i % 2 === 1 ? <mark key={i}>{p}</mark> : <span key={i}>{p}</span>))}</>;
}

export function SearchPanel() {
  const query = useUi((s) => s.searchQuery),
    setQuery = useUi((s) => s.setSearchQuery);
  const focusTick = useUi((s) => s.searchFocus);
  const root = useVault((s) => s.vault?.root);
  const revision = useVault((s) => s.revision),
    indexing = useVault((s) => s.indexing);
  /** With the replace part open, the list is what a replace would change, not the search's hits. */
  const replacing = useReplace((s) => s.open),
    pattern = useReplace((s) => s.regex);
  const [hits, setHits] = useState<SearchHit[]>([]);
  const [took, setTook] = useState<number | null>(null);
  const [loading, setLoading] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [actionProblem, setActionProblem] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const mounted = useRef(true);
  const opening = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    input.current?.focus();
    input.current?.select();
  }, [focusTick]);
  /** The search the shown results answer: a change in the vault refreshes them in place. */
  const shown = useRef<string | null>(null);
  useEffect(() => {
    let live = true;
    const search = JSON.stringify([query, root, attempt, replacing]);
    // Only a new search empties the list; a note saved or changed elsewhere (`revision`) keeps the
    // results, the scroll position and clicks working while they are fetched again.
    const refetch = shown.current === search;
    shown.current = search;
    if (!refetch) {
      setHits([]);
      setTook(null);
      setProblem(null);
      setActionProblem(null);
      setLoading(!!query.trim() && !replacing);
    }
    if (!query.trim() || replacing) return;
    const timer = setTimeout(async () => {
      const start = performance.now();
      try {
        const result = await api.search(query, 100);
        if (live) {
          setHits((before) => (JSON.stringify(before) === JSON.stringify(result) ? before : result));
          setTook(performance.now() - start);
          setProblem(null);
        }
      } catch (cause) {
        if (live) setProblem(errorMessage(cause));
      } finally {
        if (live) setLoading(false);
      }
    }, 120);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [query, root, revision, attempt, replacing]);
  /** Opens `path`; a PDF at `page` when the match is on one. */
  const open = async (path: string, newTab: boolean, page?: number | null) => {
    if (opening.current || loading || useVault.getState().vault?.root !== root) return;
    opening.current = true;
    setActionProblem(null);
    try {
      await useWorkspace.getState().open(path, { newTab });
      if (page) jumpToPdfPage(path, page);
    } catch (cause) {
      if (mounted.current && useVault.getState().vault?.root === root) setActionProblem(errorMessage(cause));
    } finally {
      opening.current = false;
    }
  };
  return (
    <DesignSystemScope className="search-panel" role="group" aria-label="Note search" aria-busy={loading}>
      <div className="search-controls">
        <TextField
          label="Search notes"
          ref={input}
          placeholder="Search notes…"
          hint={
            !replacing
              ? "Use tag:x, path:folder, or an “exact phrase”."
              : pattern
                ? "A regular expression; ^ and $ are line ends. tag:x and path:folder narrow it."
                : "Finds this exact text, in any case. tag:x and path:folder narrow it."
          }
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.nativeEvent.isComposing && hits[0]) {
              event.preventDefault();
              void open(hits[0].path, event.metaKey, hits[0].pdf ? null : hits[0].page);
            }
            if (event.key === "Escape") setQuery("");
          }}
        />
        {query.trim() && !replacing && <BookmarkSearch key={root} query={query.trim()} root={root} />}
      </div>
      <Button
        className="search-replace-toggle"
        aria-expanded={replacing}
        onClick={() => useReplace.setState({ open: !replacing })}
      >
        <ChevronRight aria-hidden="true" />
        Replace
      </Button>
      {replacing && <ReplacePanel key={root} query={query} root={root} />}
      {problem && (
        <Notice tone="error">
          {problem}
          <Button
            variant="secondary"
            onClick={() => {
              input.current?.focus();
              setAttempt((value) => value + 1);
            }}
          >
            Retry search
          </Button>
        </Notice>
      )}
      {actionProblem && (
        <Notice tone="error">
          {actionProblem}
          <Button onClick={() => setActionProblem(null)}>Dismiss</Button>
        </Notice>
      )}
      {!replacing && (
        <>
          <p className="search-summary mds-hint" role="status">
            {indexing
              ? `Indexing ${indexing.done} / ${indexing.total}…`
              : loading
                ? "Searching…"
                : query.trim() && took !== null
                  ? `${hits.length} result${hits.length === 1 ? "" : "s"} · ${Math.round(took)} ms`
                  : query.trim()
                    ? ""
                    : "Search note text, tags, or paths."}
          </p>
          <div className="search-results" role="list" aria-label="Search results">
            {!loading && !problem && query.trim() && took !== null && !hits.length && (
              <p className="mds-hint">No notes match this search.</p>
            )}
            {hits.map((hit) => (
              <div role="listitem" key={hit.path} className="search-result-item">
                <Button
                  className="search-result"
                  onClick={(event) => void open(hit.path, event.metaKey, hit.pdf ? null : hit.page)}
                  title={hit.page && !hit.pdf ? `${hit.path}, page ${hit.page}` : hit.path}
                >
                  <span className="search-result-title">
                    {hit.title}
                    {hit.page && !hit.pdf && (
                      <>
                        {" "}
                        <Badge className="search-result-page">p. {hit.page}</Badge>
                      </>
                    )}
                  </span>
                  {hit.path.includes("/") && <span className="search-result-path">{hit.path}</span>}
                  {hit.snippet && (
                    <span className="search-result-snippet">
                      <Snippet text={hit.snippet} />
                    </span>
                  )}
                </Button>
                {hit.pdf && hit.page && (
                  <Button
                    variant="secondary"
                    className="search-result-pdf"
                    title={`${hit.pdf}, page ${hit.page}`}
                    onClick={(event) => void open(hit.pdf!, event.metaKey, hit.page)}
                  >
                    Open {hit.pdf.split("/").pop()} at p. {hit.page}
                  </Button>
                )}
              </div>
            ))}
          </div>
        </>
      )}
    </DesignSystemScope>
  );
}

function BookmarkSearch({ query, root }: { query: string; root: string | undefined }) {
  const key = `search:${query}`;
  const saved = useVault((s) => s.bookmarks.includes(key));
  const [busy, setBusy] = useState(false),
    [problem, setProblem] = useState<string | null>(null);
  const mounted = useRef(true),
    lock = useRef(false);
  const button = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const toggle = async () => {
    if (lock.current || useVault.getState().vault?.root !== root) return;
    lock.current = true;
    setBusy(true);
    setProblem(null);
    try {
      const next = await api.toggleBookmarks([key]);
      if (useVault.getState().vault?.root === root) useVault.setState({ bookmarks: next });
    } catch (cause) {
      if (mounted.current && useVault.getState().vault?.root === root)
        setProblem(`Could not save search “${query}”: ${errorMessage(cause)}`);
    } finally {
      lock.current = false;
      if (mounted.current && useVault.getState().vault?.root === root) {
        setBusy(false);
        requestAnimationFrame(() => {
          if (document.activeElement === document.body || document.activeElement === button.current)
            button.current?.focus({ preventScroll: true });
        });
      }
    }
  };
  return (
    <div className="search-save">
      <IconButton
        ref={button}
        label={saved ? "Remove this search from Bookmarks" : "Bookmark this search"}
        aria-pressed={saved}
        disabled={busy}
        onClick={() => void toggle()}
      >
        <Star aria-hidden="true" fill={saved ? "currentColor" : "none"} />
      </IconButton>
      {problem && <Notice tone="error">{problem}</Notice>}
    </div>
  );
}
