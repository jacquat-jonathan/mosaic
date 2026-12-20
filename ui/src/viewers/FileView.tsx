import { lazy, Suspense, useEffect, useState } from "react";
import { useWorkspace } from "../state/workspace";
import type { Buffer } from "../state/buffers";
import { MarkdownEditor } from "./MarkdownEditor";
import { CodeEditor } from "./CodeEditor";
import { ImageViewer } from "./ImageViewer";
import { HtmlViewer } from "./HtmlViewer";
import { PdfViewer } from "./PdfViewer";
import { CsvEditor } from "./CsvEditor";
import { ConflictBar } from "../views/ConflictBar";
import { ExcalidrawEditor } from "./ExcalidrawEditor";
import { RenderedSourceViewer } from "./RenderedSourceViewer";
import { renderChart, renderGraphviz } from "./visuals";
import { isSpecialTab } from "../views/specialTabs";
import { UnsupportedFile as Unsupported } from "./UnsupportedFile";
import { Button, Notice } from "../design-system/components";
import { ErrorBoundary } from "../views/ErrorBoundary";
import { DesignSystemScope } from "../views/DesignSystemScope";
import "./documentStates.css";
import { SpecialView } from "../views/SpecialView";
import { ViewLoading } from "../views/ViewLoading";
import { isNoteWindow } from "../noteWindow";
import { t, tx } from "../i18n";

// The canvas editor and its diagram libraries are fetched when the first canvas is opened.
const CanvasEditor = lazy(() => import("./canvas/CanvasEditor").then((m) => ({ default: m.CanvasEditor })));
// The media viewer, when the first audio or video file is opened.
const MediaViewer = lazy(() => import("./MediaViewer").then((m) => ({ default: m.MediaViewer })));

/** Picks the viewer or editor for a file by its kind. */
export function FileView({ path, paneId }: { path: string; paneId?: string }) {
  const buffer = useWorkspace((s) => s.buffers[path]);
  // Restored tabs (only the active one per pane is read at startup) load when first shown.
  useEffect(() => {
    if (!buffer) void useWorkspace.getState().ensure(path);
  }, [buffer, path]);
  if (isSpecialTab(path)) return <SpecialView path={path} />;
  if (!buffer)
    return (
      <DesignSystemScope className="document-state">
        <Notice>{t("Loading file…")}</Notice>
      </DesignSystemScope>
    );
  return (
    <div className="file-view">
      <ConflictBar buffer={buffer} />
      {buffer.deleted && buffer.content === null ? (
        <MissingFile path={path} paneId={paneId} />
      ) : buffer.error && !buffer.deleted && buffer.content === null && buffer.kind === "other" ? (
        <Unsupported path={path} message={buffer.error} />
      ) : (
        <ViewerBoundary buffer={buffer} paneId={paneId} />
      )}
    </div>
  );
}

/** A note in a window of its own has no tab: closing it closes the window. */
const closeLabel = () => (isNoteWindow() ? t("Close window") : t("Close tab"));

/** Closes `path`'s tab in `paneId`, or in the first pane showing it. */
function closeTabOf(path: string, paneId?: string) {
  const ws = useWorkspace.getState();
  const pane = ws.panes.find((p) => p.id === paneId) ?? ws.panes.find((p) => p.tabs.includes(path));
  if (pane) ws.closeTab(pane.id, path);
}

/** A tab whose file isn't there any more (deleted or moved outside Mosaic while it wasn't shown). */
function MissingFile({ path, paneId }: { path: string; paneId?: string }) {
  return (
    <DesignSystemScope className="document-state">
      <Notice>
        {tx(
          "<strong>This file no longer exists.</strong> “{pop}” was deleted or moved outside Mosaic.",
          { strong: (text) => <strong>{text}</strong> },
          { pop: path.split("/").pop() },
        )}
      </Notice>
      <div className="document-state-actions">
        <Button variant="secondary" onClick={() => closeTabOf(path, paneId)}>
          {closeLabel()}
        </Button>
      </div>
    </DesignSystemScope>
  );
}

/**
 * A viewer that throws while rendering (a malformed file, a bug) shows what went wrong here instead of
 * taking the whole window down; the file can still be opened as text or its tab closed. A new version
 * of the file (fixed on disk or in Source) tries the viewer again.
 */
function ViewerBoundary({ buffer, paneId }: { buffer: Buffer; paneId?: string }) {
  const [asSource, setAsSource] = useState(false);
  if (asSource && buffer.content !== null)
    return <CodeEditor buffer={buffer} wrap={buffer.kind === "text" || buffer.kind === "markdown"} />;
  return (
    <ErrorBoundary
      logName={`viewer for ${buffer.path}`}
      resetKey={`${buffer.path}\n${buffer.version}`}
      fallback={(error) => (
        <DesignSystemScope className="document-state">
          <Notice tone="error">
            {tx(
              "<strong>This file couldn't be shown.</strong> {message}",
              { strong: (text) => <strong>{text}</strong> },
              { message: error.message },
            )}
          </Notice>
          <div className="document-state-actions">
            {buffer.content !== null && (
              <Button variant="secondary" onClick={() => setAsSource(true)}>
                {t("Open as text")}
              </Button>
            )}
            <Button variant="secondary" onClick={() => closeTabOf(buffer.path, paneId)}>
              {closeLabel()}
            </Button>
          </div>
        </DesignSystemScope>
      )}
    >
      <Suspense fallback={<ViewLoading />}>
        <Viewer buffer={buffer} />
      </Suspense>
    </ErrorBoundary>
  );
}

function Viewer({ buffer }: { buffer: Buffer }) {
  // Hidden files (see hidden.ts) are shown as plain source, view-only, whatever their kind.
  if (buffer.readOnly) {
    if (buffer.content === null)
      return <Unsupported path={buffer.path} message={t("Mosaic shows hidden files only when they are text.")} />;
    return <CodeEditor buffer={buffer} wrap={buffer.kind === "text" || buffer.kind === "markdown"} readOnly />;
  }
  switch (buffer.kind) {
    case "markdown":
      return <MarkdownEditor buffer={buffer} />;
    case "canvas":
      return <CanvasEditor buffer={buffer} />;
    case "excalidraw":
      return <ExcalidrawEditor buffer={buffer} />;
    case "graphviz":
      return <RenderedSourceViewer buffer={buffer} label={t("Graph")} render={renderGraphviz} />;
    case "json":
      if (buffer.path.toLowerCase().endsWith(".vl.json")) {
        return (
          <RenderedSourceViewer
            buffer={buffer}
            label={t("Chart")}
            render={(src, el) => renderChart(src, el, buffer.path)}
          />
        );
      }
      return <CodeEditor buffer={buffer} />;
    case "html":
      return <HtmlViewer buffer={buffer} />;
    case "csv":
      return <CsvEditor buffer={buffer} />;
    case "text":
      return <CodeEditor buffer={buffer} wrap />;
    case "image":
      return <ImageViewer path={buffer.path} />;
    case "pdf":
      return <PdfViewer path={buffer.path} />;
    case "audio":
    case "video":
      return <MediaViewer path={buffer.path} kind={buffer.kind} />;
    case "other":
      return <Unsupported path={buffer.path} message={t("Mosaic has no viewer for this file type.")} />;
    default:
      return <CodeEditor buffer={buffer} />;
  }
}
