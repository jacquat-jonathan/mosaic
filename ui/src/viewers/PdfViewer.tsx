import { useEffect, useRef, useState } from "react";
import type { pdfjs } from "./pdfEngine";
import { openPdf, PdfStale, renderPdfPage } from "./pdfRender";
import { Button, Notice } from "../design-system/components";
import { DesignSystemScope } from "../views/DesignSystemScope";
import { useVault } from "../state/vault";
import "./documentStates.css";
import { errorMessage } from "../ipc/types";

/** Renders every page to a canvas, lazily as pages scroll into view. */
export function PdfViewer({ path, maxPages, compact }: { path: string; maxPages?: number; compact?: boolean }) {
  const root = useVault((s) => s.vault?.root);
  const [retry, setRetry] = useState(0);
  const [doc, setDoc] = useState<pdfjs.PDFDocumentProxy | null>(null);
  const [error, setError] = useState<string | null>(null);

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
        <Notice tone="error">Couldn't open this PDF: {error}</Notice>
        <div>
          <Button variant="secondary" onClick={() => setRetry((n) => n + 1)}>
            Retry PDF
          </Button>
        </div>
      </DesignSystemScope>
    );
  if (!doc)
    return (
      <DesignSystemScope className="document-state">
        <Notice>Loading PDF…</Notice>
      </DesignSystemScope>
    );
  const count = Math.min(doc.numPages, maxPages ?? doc.numPages);
  return (
    <div
      className={compact ? "pdf-viewer compact" : "pdf-viewer"}
      role="region"
      aria-label={`PDF preview: ${path}`}
      tabIndex={0}
    >
      {!compact && (
        <DesignSystemScope className="pdf-details" role="group" aria-label="PDF details">
          {doc.numPages} page{doc.numPages === 1 ? "" : "s"}
        </DesignSystemScope>
      )}
      {Array.from({ length: count }, (_, i) => (
        <PdfPage key={i} doc={doc} number={i + 1} />
      ))}
      {count < doc.numPages && (
        <DesignSystemScope className="pdf-details">… {doc.numPages - count} more pages</DesignSystemScope>
      )}
    </div>
  );
}

function PdfPage({ doc, number }: { doc: pdfjs.PDFDocumentProxy; number: number }) {
  const holder = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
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

  return (
    <div
      ref={holder}
      className="pdf-page"
      aria-busy={(visible && !rendered && !error) || undefined}
      style={rendered || error ? undefined : { minHeight: space }}
    >
      {error && (
        <DesignSystemScope className="document-state">
          <Notice tone="error">
            Page {number}: {error}
          </Notice>
          <Button onClick={() => setRetry((n) => n + 1)}>Retry page {number}</Button>
        </DesignSystemScope>
      )}
      <canvas ref={canvas} hidden={!!error} role="img" aria-label={`Page ${number}`} />
    </div>
  );
}
