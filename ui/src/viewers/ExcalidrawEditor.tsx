import { lazy, Suspense, useEffect, useMemo, useRef, useState } from "react";
import { useWorkspace } from "../state/workspace";
import type { Buffer } from "../state/buffers";
import { CodeEditor } from "./CodeEditor";
import { DocumentToolbar } from "./Toolbar";
import { Notice, SegmentedControl } from "../design-system/components";
import { DesignSystemScope } from "../views/DesignSystemScope";
import { t } from "../i18n";

// Fonts are served from the app bundle (see vite.config.ts), never from Excalidraw's CDN.
(window as unknown as { EXCALIDRAW_ASSET_PATH: string }).EXCALIDRAW_ASSET_PATH = "/excalidraw-assets/";

const ExcalidrawCanvas = lazy(() => import("./ExcalidrawCanvas"));

export const EMPTY_DRAWING = JSON.stringify(
  {
    type: "excalidraw",
    version: 2,
    source: "mosaic",
    elements: [],
    appState: { gridSize: null, viewBackgroundColor: "#ffffff" },
    files: {},
  },
  null,
  2,
);

export function ExcalidrawEditor({ buffer }: { buffer: Buffer }) {
  const [mode, setMode] = useState<"draw" | "source">("draw");
  // biome-ignore lint/correctness/useExhaustiveDependencies: external reloads and view changes re-seed the drawing; canvas edits live in Excalidraw's state
  const parsed = useMemo(() => {
    try {
      const text = buffer.content?.trim() ? buffer.content : EMPTY_DRAWING;
      const data = JSON.parse(text);
      if (!Array.isArray(data.elements)) throw new Error("missing elements array");
      return { data, error: null };
    } catch (e) {
      return { data: null, error: (e as Error).message };
    }
  }, [buffer.version, buffer.path, mode]);
  useEffect(() => {
    if (parsed.error && mode === "draw") setMode("source");
  }, [parsed.error, mode]);
  const lastWritten = useRef(buffer.content);
  const showSource = mode === "source" || !parsed.data;

  return (
    <div className="viewer">
      <DocumentToolbar label={t("Drawing controls")}>
        <SegmentedControl<"draw" | "source">
          label={t("Drawing view")}
          value={showSource ? "source" : "draw"}
          onChange={setMode}
          options={[
            { value: "draw", label: t("Drawing") },
            { value: "source", label: t("Source") },
          ]}
        />
        {parsed.error && (
          <Notice tone="error">
            {t("Can't open this drawing: {error}. The file is left untouched.", { error: parsed.error })}
          </Notice>
        )}
      </DocumentToolbar>
      {showSource ? (
        <CodeEditor buffer={buffer} />
      ) : (
        <Suspense
          fallback={
            <DesignSystemScope>
              <Notice>{t("Loading drawing tools…")}</Notice>
            </DesignSystemScope>
          }
        >
          <ExcalidrawCanvas
            key={buffer.version}
            path={buffer.path}
            initial={parsed.data}
            onSave={(json) => {
              if (json === lastWritten.current) return;
              // Reloaded from disk since this drawing opened (it is being replaced): a change it
              // still held must not overwrite what was just loaded.
              if (useWorkspace.getState().buffers[buffer.path]?.version !== buffer.version) return;
              lastWritten.current = json;
              useWorkspace.getState().edit(buffer.path, json);
            }}
          />
        </Suspense>
      )}
    </div>
  );
}
