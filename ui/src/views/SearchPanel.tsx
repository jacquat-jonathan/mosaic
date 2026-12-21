import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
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
import { focusRow, nearEnd, rowFor, rowsOf } from "./longList";
import "./searchPanel.css";
import { t, tc, tn } from "../i18n";
import { number as formatNumber } from "../i18n/format";

/** Renders the core's match markers (U+E000 opens, U+E001 closes) as highlighted text; a `**`
 * written in the note stays plain text. */
export function Snippet({ text }: { text: string }) {
  const parts = text.split(/[\uE000\uE001]/);
  return <>{parts.map((p, i) => (i % 2 === 1 ? <mark key={i}>{p}</mark> : <span key={i}>{p}</span>))}</>;
}

/** Hits asked for at a time; scrolling near the end of the list, or past its last row, asks for more. */
const SEARCH_PAGE = 100;
/** How far the core pages a search (`SEARCH_OFFSET_MAX`): past it, a narrower search is the answer. */
const SEARCH_CAP = 10_000;
const RESULT = ".search-result";
const number = (n: number) => formatNumber(n, undefined, "en-US");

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
  /** Whether the last page was full, so there may be more. */
  const [more, setMore] = useState(false);
  /** What the finished search found, said once: pages added later don't change it. */
  const [counted, setCounted] = useState({ hits: 0, more: false });
  const [paging, setPaging] = useState(false),
    [pageProblem, setPageProblem] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  /** Bumped by every search and refresh, so a page that comes back for an older one is dropped. */
  const generation = useRef(0);
  const pageBusy = useRef(false);
  const latest = useRef({ query, loaded: 0, more: false });
  latest.current = { query, loaded: hits.length, more };
  /** The row to focus once the page asked for by moving past the last row is in. */
  const pendingFocus = useRef<number | null>(null);
  /** The focused result's path, so a refresh that drops it can focus its neighbour. */
  const focused = useRef<string | null>(null);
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
    generation.current += 1;
    pageBusy.current = false;
    pendingFocus.current = null;
    setPaging(false);
    const search = JSON.stringify([query, root, attempt, replacing]);
    // Only a new search empties the list; a note saved or changed elsewhere (`revision`) keeps the
    // results, the scroll position and clicks working while they are fetched again.
    const refetch = shown.current === search;
    shown.current = search;
    // A refresh asks again for every hit on screen, in one request, so the rows and scroll stay.
    const want = refetch ? Math.min(Math.max(SEARCH_PAGE, latest.current.loaded), SEARCH_CAP) : SEARCH_PAGE;
    if (!refetch) {
      setHits([]);
      setMore(false);
      setPageProblem(null);
      setTook(null);
      setProblem(null);
      setActionProblem(null);
      setLoading(!!query.trim() && !replacing);
    }
    if (!query.trim() || replacing) return;
    const timer = setTimeout(async () => {
      const start = performance.now();
      try {
        const result = await api.search(query, want);
        if (live) {
          setHits((before) => (JSON.stringify(before) === JSON.stringify(result) ? before : result));
          const full = result.length === want && want < SEARCH_CAP;
          setMore(full);
          setCounted((was) =>
            was.hits === result.length && was.more === full ? was : { hits: result.length, more: full },
          );
          setPageProblem(null);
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
  /** Appends the next page; a page for an older search or refresh is dropped when it arrives. */
  const loadMore = useCallback(async () => {
    const { query: asked, loaded, more: left } = latest.current;
    if (pageBusy.current || !left) return;
    const mine = generation.current;
    pageBusy.current = true;
    setPaging(true);
    setPageProblem(null);
    try {
      const page = await api.search(asked, SEARCH_PAGE, loaded);
      if (mine !== generation.current) return;
      // A note changed between pages can move a hit across the page edge: it is listed once.
      setHits((before) => {
        const seen = new Set(before.map((hit) => hit.path));
        return before.concat(page.filter((hit) => !seen.has(hit.path)));
      });
      setMore(page.length === SEARCH_PAGE && loaded + page.length < SEARCH_CAP);
    } catch (cause) {
      if (mine === generation.current) {
        pendingFocus.current = null;
        setPageProblem(errorMessage(cause));
      }
    } finally {
      if (mine === generation.current) {
        pageBusy.current = false;
        setPaging(false);
      }
    }
  }, []);
  /** The hits as last drawn, to find where a focused hit that a refresh dropped was. */
  const drawn = useRef<SearchHit[]>([]);
  useLayoutEffect(() => {
    const before = drawn.current;
    drawn.current = hits;
    const want = pendingFocus.current,
      was = focused.current;
    const lost = was !== null && (document.activeElement === document.body || !document.activeElement);
    if (!list.current || (want === null && !lost)) return;
    const { rows } = rowsOf(list.current, null);
    if (want !== null && (want < rows.length || !more)) {
      pendingFocus.current = null;
      focusRow(rows[Math.min(want, rows.length - 1)], RESULT);
    } else if (lost && rows.length) {
      // The focused hit left the list in a refresh: the row now in its place takes focus, not the page.
      const at = before.findIndex((hit) => hit.path === was);
      focusRow(rows[Math.min(Math.max(at, 0), rows.length - 1)], RESULT);
    }
  }, [hits, more]);
  const openRef = useRef<(path: string, newTab: boolean, page?: number | null) => Promise<void>>(async () => {});
  const onOpen = useCallback((path: string, newTab: boolean, page?: number | null) => {
    void openRef.current(path, newTab, page);
  }, []);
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
  openRef.current = open;
  const capped = !more && hits.length >= SEARCH_CAP;
  return (
    <DesignSystemScope className="search-panel" role="group" aria-label={t("Note search")} aria-busy={loading}>
      <div className="search-controls">
        <TextField
          label={t("Search notes")}
          ref={input}
          placeholder={t("Search notes…")}
          hint={
            !replacing
              ? t("Use tag:x, path:folder, or an “exact phrase”.")
              : pattern
                ? t("A regular expression; ^ and $ are line ends. tag:x and path:folder narrow it.")
                : t("Finds this exact text, in any case. tag:x and path:folder narrow it.")
          }
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.nativeEvent.isComposing && hits[0]) {
              event.preventDefault();
              void open(hits[0].path, event.metaKey, hits[0].pdf ? null : hits[0].page);
            }
            if (event.key === "Escape") setQuery("");
            if (event.key === "ArrowDown" && list.current && hits.length) {
              event.preventDefault();
              focusRow(rowsOf(list.current, null).rows[0], RESULT);
            }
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
        {t("Replace")}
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
            {t("Retry search")}
          </Button>
        </Notice>
      )}
      {actionProblem && (
        <Notice tone="error">
          {actionProblem}
          <Button onClick={() => setActionProblem(null)}>{t("Dismiss")}</Button>
        </Notice>
      )}
      {!replacing && (
        <>
          <p className="search-summary mds-hint" role="status">
            {indexing
              ? t("Indexing {done} / {total}…", { done: indexing.done, total: indexing.total })
              : loading
                ? t("Searching…")
                : query.trim() && took !== null
                  ? // Said once when a search finishes; later pages don't change it.
                    counted.more
                    ? tn(counted.hits, "{number}+ results · {ms} ms", "{number}+ results · {ms} ms", {
                        number: number(counted.hits),
                        ms: Math.round(took),
                      })
                    : tn(counted.hits, "{number} result · {ms} ms", "{number} results · {ms} ms", {
                        number: number(counted.hits),
                        ms: Math.round(took),
                      })
                  : query.trim()
                    ? ""
                    : t("Search note text, tags, or paths.")}
          </p>
          {/** biome-ignore lint/a11y/noNoninteractiveElementInteractions: a11y baseline */}
          <div
            ref={list}
            className="search-results"
            role="list"
            aria-label={t("Search results")}
            onScroll={(event) => {
              if (more && !pageProblem && nearEnd(event.currentTarget)) void loadMore();
            }}
            onFocus={(event) => {
              const { at } = rowsOf(event.currentTarget, event.target);
              focused.current = hits[at]?.path ?? null;
            }}
            onBlur={(event) => {
              const next = event.relatedTarget;
              if (!(next instanceof Node && event.currentTarget.contains(next)) && event.target.isConnected)
                focused.current = null;
            }}
            onKeyDown={(event) => {
              const { rows, at } = rowsOf(event.currentTarget, event.target);
              if (at < 0 || event.metaKey || event.ctrlKey || event.altKey) return;
              const next = rowFor(event.key, at, rows.length);
              if (next === null) {
                // Typing on a result refines the search: the key lands in the field.
                if (event.key.length === 1 && event.key !== " ") input.current?.focus();
                return;
              }
              event.preventDefault();
              if (next < 0) input.current?.focus();
              else if (next < rows.length) focusRow(rows[next], RESULT);
              else if (more) {
                pendingFocus.current = next;
                void loadMore();
              }
            }}
          >
            {!loading && !problem && query.trim() && took !== null && !hits.length && (
              <p className="mds-hint">{t("No notes match this search.")}</p>
            )}
            {hits.map((hit, index) => (
              <SearchRow key={hit.path} hit={hit} position={index + 1} size={more ? -1 : hits.length} onOpen={onOpen} />
            ))}
          </div>
          {hits.length > 0 && (more || pageProblem || hits.length >= SEARCH_PAGE) && (
            <div className="search-more">
              {pageProblem ? (
                <Notice tone="error">
                  {t("Couldn’t load more results: {pageProblem}", { pageProblem })}
                  <Button variant="secondary" onClick={() => void loadMore()}>
                    {t("Try again")}
                  </Button>
                </Notice>
              ) : more ? (
                <>
                  <span className="mds-hint">
                    {t("Showing the first {number} results.", { number: number(hits.length) })}
                  </span>
                  <Button variant="secondary" disabled={paging} onClick={() => void loadMore()}>
                    {paging ? t("Loading more…") : t("Show more results")}
                  </Button>
                </>
              ) : (
                <span className="mds-hint">
                  {capped
                    ? t("Showing the first {number} results. Narrow the search to see the rest.", {
                        number: number(SEARCH_CAP),
                      })
                    : t("All {number} results shown.", { number: number(hits.length) })}
                </span>
              )}
            </div>
          )}
        </>
      )}
    </DesignSystemScope>
  );
}

/** One hit; `position` of `size` (-1 while more may come) is what a screen reader says. */
const SearchRow = memo(function SearchRow({
  hit,
  position,
  size,
  onOpen,
}: {
  hit: SearchHit;
  position: number;
  size: number;
  onOpen: (path: string, newTab: boolean, page?: number | null) => void;
}) {
  return (
    <div role="listitem" className="search-result-item" aria-posinset={position} aria-setsize={size}>
      <Button
        className="search-result"
        // A tooltip that is only the path is the person's.
        data-user-label={!(hit.page && !hit.pdf) || undefined}
        onClick={(event) => onOpen(hit.path, event.metaKey, hit.pdf ? null : hit.page)}
        title={hit.page && !hit.pdf ? t("{path}, page {page}", { path: hit.path, page: hit.page }) : hit.path}
      >
        <span className="search-result-title">
          <span data-user-content>{hit.title}</span>
          {hit.page && !hit.pdf && (
            <>
              {" "}
              <Badge className="search-result-page">{tc("page number", "p. {page}", { page: hit.page })}</Badge>
            </>
          )}
        </span>
        {hit.path.includes("/") && (
          <span className="search-result-path" data-user-content>
            {hit.path}
          </span>
        )}
        {hit.snippet && (
          <span className="search-result-snippet" data-user-content>
            <Snippet text={hit.snippet} />
          </span>
        )}
      </Button>
      {hit.pdf && hit.page && (
        <Button
          variant="secondary"
          className="search-result-pdf"
          title={t("{pdf}, page {page}", { pdf: hit.pdf, page: hit.page })}
          onClick={(event) => onOpen(hit.pdf!, event.metaKey, hit.page)}
        >
          {t("Open {pop} at p. {page}", { pop: hit.pdf.split("/").pop(), page: hit.page })}
        </Button>
      )}
    </div>
  );
});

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
        setProblem(t("Could not save search “{query}”: {error}", { query, error: errorMessage(cause) }));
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
        label={saved ? t("Remove this search from Bookmarks") : t("Bookmark this search")}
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
