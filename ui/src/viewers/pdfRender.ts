// Loading PDFs and drawing their pages, shared by the PDF viewer and the canvas's PDF cards.

import { pdfjs } from "./pdfEngine";
import { pdfDataOptions } from "./pdfData";
import { fileUrl } from "../ipc/api";
import { useVault } from "../state/vault";

/** The vault changed while the PDF was being fetched: nothing was loaded. */
export class PdfStale extends Error {}

/** Starts loading `path` of the vault at `root`; the task can be destroyed to stop it or free the document. */
function load(path: string, root: string | undefined) {
  let task: pdfjs.PDFDocumentLoadingTask | null = null;
  let destroyed = false;
  const promise = (async () => {
    const url = await fileUrl(path);
    if (destroyed || useVault.getState().vault?.root !== root) throw new PdfStale("The vault changed.");
    const data = url.startsWith("data:") ? Uint8Array.from(atob(url.split(",")[1]), (c) => c.charCodeAt(0)) : undefined;
    // Without these, scans (CCITT fax, JBIG2), JPEG 2000 images and CJK text render blank.
    task = pdfjs.getDocument({ ...(data ? { data } : { url }), ...pdfDataOptions(document.baseURI) });
    return task.promise;
  })();
  return {
    promise,
    destroy() {
      destroyed = true;
      void task?.destroy();
    },
  };
}

type Entry = { load: ReturnType<typeof load>; users: number };
const docs = new Map<string, Entry>();

/**
 * The PDF at `path`, shared by everyone showing the same `version` of it (the file's time and size,
 * or a retry count): its pages turn without loading it again. Call `release` when done; the document
 * is freed once nobody uses it. A load that fails is forgotten, so the next open tries again.
 */
export function openPdf(path: string, version = ""): { promise: Promise<pdfjs.PDFDocumentProxy>; release(): void } {
  const root = useVault.getState().vault?.root;
  const key = JSON.stringify([root, path, version]);
  let entry = docs.get(key);
  if (!entry) {
    const created: Entry = { load: load(path, root), users: 0 };
    entry = created;
    docs.set(key, created);
    created.load.promise.catch(() => {
      if (docs.get(key) === created) docs.delete(key);
    });
  }
  const mine = entry;
  mine.users += 1;
  let released = false;
  return {
    promise: mine.load.promise,
    release() {
      if (released) return;
      released = true;
      mine.users -= 1;
      if (mine.users > 0) return;
      if (docs.get(key) === mine) docs.delete(key);
      mine.load.destroy();
    },
  };
}

/**
 * Draws page `number` (from 1) of `doc` into the canvas `target()` gives once the page is ready
 * (none: nothing is drawn), `cssWidth` pixels wide at the screen's resolution. `onDraw` runs as the
 * canvas takes the page's size. `done` says whether the page was drawn; `cancel` stops it.
 */
export function renderPdfPage(
  doc: pdfjs.PDFDocumentProxy,
  number: number,
  target: () => HTMLCanvasElement | null,
  cssWidth: number,
  onDraw?: () => void,
): { done: Promise<boolean>; cancel(): void } {
  let task: pdfjs.RenderTask | null = null;
  let cancelled = false;
  const done = doc.getPage(number).then((page) => {
    const c = target();
    if (cancelled || !c) return false;
    const base = page.getViewport({ scale: 1 });
    const scale = (cssWidth / base.width) * (window.devicePixelRatio || 1);
    const viewport = page.getViewport({ scale });
    onDraw?.();
    c.width = viewport.width;
    c.height = viewport.height;
    c.style.width = `${cssWidth}px`;
    c.style.height = `${(cssWidth / base.width) * base.height}px`;
    task = page.render({ canvas: c, canvasContext: c.getContext("2d")!, viewport });
    return task.promise.then(() => true);
  });
  return {
    done,
    cancel() {
      cancelled = true;
      task?.cancel();
    },
  };
}
