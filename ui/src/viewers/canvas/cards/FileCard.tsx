// File cards (a note, an image or a page of a PDF) and link cards.

import { useContext, useEffect, useRef, useState, type RefObject } from "react";
import { useViewportStore } from "@xyflow/react";
import { ExternalLink } from "lucide-react";
import { useWorkspace } from "../../../state/workspace";
import { useVault } from "../../../state/vault";
import { api, fileUrl, openExternal } from "../../../ipc/api";
import { kindOf } from "../../../ipc/kinds";
import { errorMessage, type FileKind } from "../../../ipc/types";
import { renderMarkdown } from "../../../markdown";
import type { pdfjs } from "../../pdfEngine";
import { openPdf, PdfStale, renderPdfPage } from "../../pdfRender";
import { cardDrawZoom } from "../../pdfScale";
import { fileStamp } from "../canvasModel";
import { CardActions } from "./CardActions";
import { useLinkClicks, useRenderedBlocks } from "./TextCard";
import { type MessageKey, msgc, t, tc } from "../../../i18n";

/** What a file card says in place of a preview, by the file's kind. */
const KIND_FILE: Record<FileKind, MessageKey> = {
  markdown: msgc("a file card without a preview", "markdown file"),
  canvas: msgc("a file card without a preview", "canvas file"),
  excalidraw: msgc("a file card without a preview", "excalidraw file"),
  html: msgc("a file card without a preview", "html file"),
  image: msgc("a file card without a preview", "image file"),
  pdf: msgc("a file card without a preview", "pdf file"),
  audio: msgc("a file card without a preview", "audio file"),
  video: msgc("a file card without a preview", "video file"),
  csv: msgc("a file card without a preview", "csv file"),
  json: msgc("a file card without a preview", "json file"),
  yaml: msgc("a file card without a preview", "yaml file"),
  graphviz: msgc("a file card without a preview", "graphviz file"),
  code: msgc("a file card without a preview", "code file"),
  text: msgc("a file card without a preview", "text file"),
  other: msgc("a file card without a preview", "other file"),
};

export function FileCard({
  id,
  file,
  subpath,
  page,
  selected,
}: {
  id: string;
  file: string;
  subpath?: string;
  /** The page a PDF shows (see `pageOf`). */
  page: number;
  selected: boolean;
}) {
  const kind = kindOf(file);
  // Read again only when this file changes (its time or size), not on every change in the vault,
  // such as the canvas's own autosave.
  const stamp = useVault((s) => fileStamp(s.entries, file));
  const exists = stamp !== null;
  const [preview, setPreview] = useState<{ html?: string; img?: string } | null>(null);
  useEffect(() => {
    let live = true;
    if (!exists) return;
    if (kind === "image") void fileUrl(file).then((img) => live && setPreview({ img }));
    else if (kind === "markdown")
      void api.read(file).then(
        (f) =>
          live &&
          setPreview({
            html: renderMarkdown((f.content ?? "").replace(/^---\r?\n(?:[\s\S]*?\r?\n)??---\r?\n?/, "").slice(0, 4000)),
          }),
      );
    return () => {
      live = false;
    };
  }, [file, kind, exists, stamp]);
  const name = file.split("/").pop()!.replace(/\.md$/, "");
  const body = useRenderedBlocks(preview?.html ?? "", file);
  const onClick = useLinkClicks(file);
  return (
    <div className="canvas-file">
      <button
        type="button"
        className="canvas-file-title nodrag"
        data-user-content
        onClick={(e) => void useWorkspace.getState().open(file, { newTab: e.metaKey })}
        title={file}
      >
        {name}
        {subpath ? ` ${subpath}` : ""}
      </button>
      {/** biome-ignore lint/a11y/noNoninteractiveElementInteractions: a11y baseline */}
      {/** biome-ignore lint/a11y/noStaticElementInteractions: a11y baseline */}
      {/** biome-ignore lint/a11y/useKeyWithClickEvents: a11y baseline */}
      <div className="canvas-file-body nowheel" onClick={onClick}>
        {!exists && <span className="canvas-placeholder">{t("File not found: {file}", { file })}</span>}
        {preview?.img && <img src={preview.img} alt={file} />}
        {preview?.html && (
          <div
            key={body.key}
            ref={body.ref}
            className="md-render"
            // biome-ignore lint/security/noDangerouslySetInnerHtml: renderMarkdown output, sanitized by DOMPurify
            dangerouslySetInnerHTML={{ __html: preview.html }}
          />
        )}
        {exists && kind === "pdf" && (
          <PdfCardPage id={id} file={file} version={stamp ?? ""} page={page} selected={selected} />
        )}
        {exists && !preview && kind !== "image" && kind !== "markdown" && kind !== "pdf" && (
          <span className="canvas-placeholder">{t(KIND_FILE[kind])}</span>
        )}
      </div>
    </div>
  );
}

/** How long the canvas's zoom stays on a new step before PDF cards redraw for it, in ms. */
const PDF_REDRAW_DELAY = 150;

/**
 * Whether the element is in the canvas's view (`null` until first known): in once it comes within
 * 10% of the view's size of the canvas's edge, out once it is more than 50% away, so a card at the
 * edge isn't redrawn on every small pan. Always in where IntersectionObserver is missing.
 */
function useInCanvasView(ref: RefObject<HTMLElement | null>): boolean | null {
  const [inView, setInView] = useState<boolean | null>(() =>
    typeof IntersectionObserver === "undefined" ? true : null,
  );
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof IntersectionObserver === "undefined") return;
    const root = el.closest<HTMLElement>(".react-flow");
    // A card between the two bounds when first seen counts as out of view.
    const near = new IntersectionObserver(
      (es) => setInView((was) => (es.some((e) => e.isIntersecting) ? true : (was ?? false))),
      { root, rootMargin: "10%" },
    );
    const far = new IntersectionObserver((es) => es.every((e) => !e.isIntersecting) && setInView(false), {
      root,
      rootMargin: "50%",
    });
    near.observe(el);
    far.observe(el);
    return () => {
      near.disconnect();
      far.disconnect();
    };
  }, [ref]);
  return inView;
}

/**
 * One page of a PDF, fitted to the card's width. The selected card shows ‹ › and "p. N / M" to turn
 * pages; each turn is one step, saved as the card's `page`. A page past the end shows the last one.
 */
function PdfCardPage({
  id,
  file,
  version,
  page,
  selected,
}: {
  id: string;
  file: string;
  /** The file's time and size: the PDF loads again when it changes. */
  version: string;
  page: number;
  selected: boolean;
}) {
  const actions = useContext(CardActions);
  const holder = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const [doc, setDoc] = useState<pdfjs.PDFDocumentProxy | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [width, setWidth] = useState(0);
  const [drawn, setDrawn] = useState(0);
  useEffect(() => {
    let live = true;
    setDoc(null);
    setError(null);
    const pdf = openPdf(file, version);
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
  }, [file, version]);
  useEffect(() => {
    const el = holder.current;
    if (!el) return;
    const measure = () => setWidth(el.clientWidth);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  // Drawn for the canvas's zoom so the page stays sharp zoomed in: redrawn only when the zoom crosses
  // a step, once it has settled there for a moment, not on every frame of a zoom. Only a card in view
  // is drawn finer; one out of view is drawn (or drops back) at 100%, so a canvas of PDFs doesn't
  // hold a large bitmap for each. Nothing is drawn until it is known whether the card is in view.
  const inView = useInCanvasView(holder);
  const step = useViewportStore((s) => (inView === null ? null : cardDrawZoom(s.transform[2], inView)));
  const [zoom, setZoom] = useState<number | null>(step);
  useEffect(() => {
    if (step === zoom || step === null) return;
    if (zoom === null) {
      setZoom(step);
      return;
    }
    const timer = setTimeout(() => setZoom(step), PDF_REDRAW_DELAY);
    return () => clearTimeout(timer);
  }, [step, zoom]);
  const count = doc?.numPages ?? 0;
  const shown = count ? Math.min(page, count) : page;
  useEffect(() => {
    if (!doc || width < 1 || zoom === null) return;
    let live = true;
    setError(null);
    const job = renderPdfPage(doc, shown, () => (live ? canvas.current : null), width, undefined, {
      zoom,
      offscreen: true,
    });
    job.done.then(
      (drew) => {
        if (live && drew) setDrawn(shown);
      },
      (cause) => {
        if (live) setError(errorMessage(cause));
      },
    );
    return () => {
      live = false;
      job.cancel();
    };
  }, [doc, shown, width, zoom]);
  const turn = (to: number) => {
    if (to >= 1 && to <= count && to !== shown) actions?.setPage(id, to);
  };
  return (
    <div ref={holder} className="canvas-pdf" data-page={drawn || undefined}>
      {error ? (
        <span className="canvas-placeholder">{t("Couldn't show this PDF: {error}", { error })}</span>
      ) : (
        !doc && <span className="canvas-placeholder">{t("Loading PDF…")}</span>
      )}
      <canvas
        ref={canvas}
        hidden={!!error || !doc}
        role="img"
        aria-label={t("{file}, page {shown}", { file, shown })}
      />
      {selected && count > 0 && !error && (
        <div className="canvas-pdf-pager nodrag" role="group" aria-label={t("Page")}>
          <button
            type="button"
            className="nodrag"
            aria-label={t("Previous page")}
            disabled={shown <= 1}
            onClick={(e) => {
              e.stopPropagation();
              turn(shown - 1);
            }}
          >
            ‹
          </button>
          <span aria-live="polite">{tc("PDF page of pages", "p. {shown} / {count}", { shown, count })}</span>
          <button
            type="button"
            className="nodrag"
            aria-label={t("Next page")}
            disabled={shown >= count}
            onClick={(e) => {
              e.stopPropagation();
              turn(shown + 1);
            }}
          >
            ›
          </button>
        </div>
      )}
    </div>
  );
}

export function LinkCard({ url }: { url: string }) {
  return (
    <div className="canvas-link" data-user-content>
      <ExternalLink size={16} />
      <button type="button" className="nodrag" onClick={() => void openExternal(url)} title={t("Open in browser")}>
        {url}
      </button>
    </div>
  );
}
