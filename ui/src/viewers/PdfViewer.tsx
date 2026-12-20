import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { pdfjs } from "./pdfEngine";
import { loadPdfjs, openPdf, PdfStale, renderPdfPage } from "./pdfRender";
import { Button, Notice } from "../design-system/components";
import { DesignSystemScope } from "../views/DesignSystemScope";
import { useVault } from "../state/vault";
import { useWorkspace } from "../state/workspace";
import { api } from "../ipc/api";
import "./documentStates.css";
import "./pdfViewer.css";
import { errorMessage } from "../ipc/types";
import { addHighlight, highlightRanges, highlightsPathFor, markTextLayer, parseHighlights } from "./pdfHighlights";
import { clearPdfJump, usePdfJumps } from "./pdfJump";
import { t, tn } from "../i18n";

const NO_QUOTES: string[] = [];

/** The text of `pdf`'s highlights note (see pdfHighlights.ts): its open buffer, else the file; null if none. */
function useHighlightsNote(pdf: string, on: boolean): string | null {
  const note = highlightsPathFor(pdf);
  const buffered = useWorkspace((s) => (on ? (s.buffers[note]?.content ?? null) : null));
  const exists = useVault((s) => on && s.entries.some((e) => !e.is_dir && e.path === note));
  const revision = useVault((s) => s.revision);
  const [disk, setDisk] = useState<string | null>(null);
  const inBuffer = buffered !== null;
  // `revision` re-reads the note when the vault changes.
  useEffect(() => {
    if (!on || inBuffer || !exists) {
      setDisk(null);
      return;
    }
    let live = true;
    api.read(note).then(
      (file) => live && setDisk(file.content ?? ""),
      () => live && setDisk(null),
    );
    return () => {
      live = false;
    };
  }, [on, note, inBuffer, exists, revision]);
  return buffered ?? disk;
}

/** Text selected on a page, and where to show the Highlight button (in the viewer's scrolled box). */
interface Selected {
  page: number;
  text: string;
  x: number;
  y: number;
}

/**
 * Renders every page to a canvas, lazily as pages scroll into view. The full viewer (not `compact`)
 * has a text layer to select from; selected text can be added to the PDF's highlights note, whose
 * quotes are marked on their pages. A `[[file.pdf#page=N]]` link scrolls it to page N. `startPage`
 * (an embed's `![[file.pdf#page=N]]`) shows pages from N, `maxPages` of them.
 */
export function PdfViewer({
  path,
  maxPages,
  compact,
  startPage,
}: {
  path: string;
  maxPages?: number;
  compact?: boolean;
  startPage?: number;
}) {
  const root = useVault((s) => s.vault?.root);
  const [retry, setRetry] = useState(0);
  const [doc, setDoc] = useState<pdfjs.PDFDocumentProxy | null>(null);
  const [error, setError] = useState<string | null>(null);
  const viewer = useRef<HTMLDivElement>(null);
  const full = !compact;

  const noteText = useHighlightsNote(path, full);
  const highlights = useMemo(() => (noteText ? parseHighlights(noteText) : []), [noteText]);
  const quotesByPage = useMemo(() => {
    const out = new Map<number, string[]>();
    for (const h of highlights) out.set(h.page, [...(out.get(h.page) ?? []), h.text]);
    return out;
  }, [highlights]);

  // A link to a page: scroll there once the document is in, and again as pages above it take their
  // real height (each starts with a guess) for a moment after.
  const jump = usePdfJumps((s) => (full ? s.jumps[path] : undefined));
  const target = useRef<{ page: number; until: number } | null>(null);
  const scrollToPage = useCallback((page: number) => {
    const box = viewer.current;
    const el = box?.querySelector<HTMLElement>(`.pdf-page[data-page="${page}"]`);
    if (!box || !el) return;
    box.scrollTop += el.getBoundingClientRect().top - box.getBoundingClientRect().top - 12;
  }, []);
  useEffect(() => {
    if (!doc || !jump) return;
    const { first, last } = shownPages(doc.numPages, startPage, maxPages);
    const page = Math.min(Math.max(first, jump.page), last);
    target.current = { page, until: Date.now() + 1500 };
    scrollToPage(page);
    clearPdfJump(path, jump.seq);
  }, [doc, jump, path, startPage, maxPages, scrollToPage]);
  const onPageLayout = useCallback(() => {
    const t = target.current;
    if (t && Date.now() < t.until) scrollToPage(t.page);
  }, [scrollToPage]);

  const [selected, setSelected] = useState<Selected | null>(null);
  useEffect(() => {
    if (!full || !doc) return;
    const onChange = () => {
      const box = viewer.current;
      const selection = document.getSelection();
      if (!box || !selection || selection.isCollapsed || !selection.rangeCount) return setSelected(null);
      const range = selection.getRangeAt(0);
      if (!box.contains(range.commonAncestorContainer)) return setSelected(null);
      const start = range.startContainer;
      const page = (start instanceof Element ? start : start.parentElement)?.closest<HTMLElement>(".pdf-page");
      const text = selection.toString();
      if (!page?.dataset.page || !text.trim()) return setSelected(null);
      const r = range.getBoundingClientRect();
      const b = box.getBoundingClientRect();
      setSelected({
        page: Number(page.dataset.page),
        text,
        x: r.left + r.width / 2 - b.left + box.scrollLeft,
        y: r.bottom - b.top + box.scrollTop + 6,
      });
    };
    document.addEventListener("selectionchange", onChange);
    return () => document.removeEventListener("selectionchange", onChange);
  }, [full, doc]);
  const saveHighlight = async (pick: Selected) => {
    setSelected(null);
    try {
      await addHighlight(path, pick.page, pick.text);
      document.getSelection()?.removeAllRanges();
    } catch (e) {
      useVault.getState().setError(t("Couldn't save the highlight: {error}", { error: errorMessage(e) }));
    }
  };

  useEffect(() => {
    let live = true;
    setDoc(null);
    setError(null);
    const pdf = openPdf(path, String(retry));
    pdf.promise.then(
      (loaded) => {
        if (live) setDoc(loaded);
      },
      (e) => {
        if (live && !(e instanceof PdfStale)) setError(errorMessage(e));
      },
    );
    return () => {
      live = false;
      pdf.release();
    };
  }, [path, root, retry]);

  if (error)
    return (
      <DesignSystemScope className="document-state">
        <Notice tone="error">{t("Couldn't open this PDF: {error}", { error })}</Notice>
        <div>
          <Button variant="secondary" onClick={() => setRetry((n) => n + 1)}>
            {t("Retry PDF")}
          </Button>
        </div>
      </DesignSystemScope>
    );
  if (!doc)
    return (
      <DesignSystemScope className="document-state">
        <Notice>{t("Loading PDF…")}</Notice>
      </DesignSystemScope>
    );
  const { first, last } = shownPages(doc.numPages, startPage, maxPages);
  return (
    <div
      ref={viewer}
      className={compact ? "pdf-viewer compact" : "pdf-viewer"}
      role="region"
      aria-label={t("PDF preview: {path}", { path })}
      // biome-ignore lint/a11y/noNoninteractiveTabindex: a11y baseline
      tabIndex={0}
    >
      {!compact && (
        <DesignSystemScope className="pdf-details" role="group" aria-label={t("PDF details")}>
          {tn(doc.numPages, "{count} page", "{count} pages")}
        </DesignSystemScope>
      )}
      {full && highlights.length > 0 && (
        <DesignSystemScope className="pdf-details pdf-highlights-bar" role="group" aria-label={t("PDF highlights")}>
          {tn(highlights.length, "{count} highlight", "{count} highlights")} ·
          <Button
            onClick={() =>
              void useWorkspace
                .getState()
                .open(highlightsPathFor(path), { newTab: true })
                .catch((e) => useVault.getState().setError(errorMessage(e)))
            }
          >
            {t("Open note")}
          </Button>
        </DesignSystemScope>
      )}
      {first > 1 && (
        <DesignSystemScope className="pdf-details">
          {t("From page {first} of {numPages}", { first, numPages: doc.numPages })}
        </DesignSystemScope>
      )}
      {Array.from({ length: last - first + 1 }, (_, i) => (
        <PdfPage
          key={first + i}
          doc={doc}
          number={first + i}
          textLayer={full}
          quotes={quotesByPage.get(first + i) ?? NO_QUOTES}
          onLayout={onPageLayout}
        />
      ))}
      {selected && (
        <DesignSystemScope className="pdf-highlight-button" style={{ left: selected.x, top: selected.y }}>
          <Button
            variant="primary"
            // Keep the selection: the click saves what is selected.
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => void saveHighlight(selected)}
          >
            {t("Highlight")}
          </Button>
        </DesignSystemScope>
      )}
      {last < doc.numPages && (
        <DesignSystemScope className="pdf-details">
          {tn(doc.numPages - last, "… {count} more pages", "… {count} more pages")}
        </DesignSystemScope>
      )}
    </div>
  );
}

/** The pages shown (from 1, inclusive): from `startPage`, at most `maxPages` of them, within the document. */
function shownPages(numPages: number, startPage = 1, maxPages = numPages) {
  const first = Math.min(Math.max(1, Math.floor(startPage) || 1), Math.max(1, numPages));
  return { first, last: Math.min(numPages, first + Math.max(1, maxPages) - 1) };
}

function PdfPage({
  doc,
  number,
  textLayer = false,
  quotes = NO_QUOTES,
  onLayout,
}: {
  doc: pdfjs.PDFDocumentProxy;
  number: number;
  /** Lay the page's text over it, selectable, and mark `quotes` in it. */
  textLayer?: boolean;
  quotes?: string[];
  /** Called when the page is drawn (it takes its real height). */
  onLayout?: () => void;
}) {
  const holder = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const layer = useRef<HTMLDivElement>(null);
  const [text, setText] = useState<{ spans: HTMLElement[]; items: string[] } | null>(null);
  const [rendered, setRendered] = useState(false);
  const [width, setWidth] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [retry, setRetry] = useState(0);
  const [visible, setVisible] = useState(number <= 2);
  const drawn = useRef(false);
  // Height a page holds while it has no bitmap: a guess until it is first drawn, then its size.
  const [space, setSpace] = useState(600);

  useEffect(() => {
    const el = holder.current;
    if (!el) return;
    const measure = () => setWidth(el.clientWidth);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    const el = holder.current;
    if (!el) return;
    // Render a page as it comes within 600px of the viewport and drop its bitmap once it is
    // more than 2400px away, so a long PDF holds a few canvases rather than one per page. The gap
    // keeps a page near the edge from being redrawn on every small scroll.
    const near = new IntersectionObserver((es) => es.some((e) => e.isIntersecting) && setVisible(true), {
      rootMargin: "600px",
    });
    const far = new IntersectionObserver((es) => es.every((e) => !e.isIntersecting) && setVisible(false), {
      rootMargin: "2400px",
    });
    near.observe(el);
    far.observe(el);
    return () => {
      near.disconnect();
      far.disconnect();
    };
  }, []);
  useEffect(() => {
    if (visible) return;
    const c = canvas.current;
    if (!c || !drawn.current) return;
    drawn.current = false;
    // Free the backing store; the holder keeps the page's height so the scroll position stays put.
    setSpace(c.getBoundingClientRect().height || 600);
    c.width = 0;
    c.height = 0;
    setRendered(false);
    void doc.getPage(number).then(
      (page) => page.cleanup(),
      () => {},
    );
  }, [doc, number, visible]);

  useEffect(() => {
    if (!visible || width < 1) return;
    setError(null);
    setRendered(false);
    let live = true;
    const job = renderPdfPage(
      doc,
      number,
      () => (live && holder.current ? canvas.current : null),
      Math.min(width, 900),
      () => {
        drawn.current = true;
      },
    );
    job.done.then(
      (drew) => {
        if (live && drew) setRendered(true);
      },
      (cause) => {
        if (live) setError(errorMessage(cause));
      },
    );
    return () => {
      live = false;
      job.cancel();
    };
  }, [doc, number, visible, width, retry]);

  useEffect(() => {
    if (rendered) onLayout?.();
  }, [rendered, onLayout]);

  // The text layer: pdf.js lays each run of text, transparent, over where the canvas drew it.
  useEffect(() => {
    const el = layer.current;
    if (!el) return;
    el.replaceChildren();
    setText(null);
    if (!textLayer || !rendered || width < 1) return;
    let live = true;
    let task: pdfjs.TextLayer | null = null;
    // The engine is loaded by now (it opened `doc`), so this adds no wait.
    void Promise.all([loadPdfjs(), doc.getPage(number)])
      .then(([lib, page]) => {
        if (!live || typeof lib.TextLayer !== "function") return;
        const fit = Math.min(width, 900) / page.getViewport({ scale: 1 }).width;
        el.style.setProperty("--total-scale-factor", String(fit));
        const made = new lib.TextLayer({
          textContentSource: page.streamTextContent(),
          container: el,
          viewport: page.getViewport({ scale: fit }),
        });
        task = made;
        return made.render().then(() => {
          if (live) setText({ spans: made.textDivs, items: made.textContentItemsStr });
        });
      })
      // No text layer (a scan, a damaged font): the page still shows, it just can't be selected.
      .catch(() => {});
    return () => {
      live = false;
      task?.cancel();
    };
  }, [doc, number, textLayer, rendered, width]);

  useEffect(() => {
    if (text) markTextLayer(text.spans, text.items, highlightRanges(text.items, quotes));
  }, [text, quotes]);

  return (
    <div
      ref={holder}
      className="pdf-page"
      data-page={number}
      aria-busy={(visible && !rendered && !error) || undefined}
      style={rendered || error ? undefined : { minHeight: space }}
    >
      {error && (
        <DesignSystemScope className="document-state">
          <Notice tone="error">{t("Page {number}: {error}", { number, error })}</Notice>
          <Button onClick={() => setRetry((n) => n + 1)}>{t("Retry page {number}", { number })}</Button>
        </DesignSystemScope>
      )}
      <canvas ref={canvas} hidden={!!error} role="img" aria-label={t("Page {number}", { number })} />
      {textLayer && <div ref={layer} className="pdf-text-layer" hidden={!rendered || !!error} />}
    </div>
  );
}
