import { useEffect, useRef, useState } from "react";
import { useWorkspace } from "../state/workspace";
import type { Buffer } from "../state/buffers";
import { jumpToPdfSubpath } from "./pdfJump";
import { useVault } from "../state/vault";
import { handleRenderedLinkClick } from "../markdown";
import { offerIfAmbiguous } from "../linkChoices";
import { resolveLink } from "../links";
import { useVisualTheme } from "../theme";
import { CodeEditor } from "./CodeEditor";
import { Notice, SegmentedControl } from "../design-system/components";
import { DocumentToolbar } from "./Toolbar";
import { errorMessage } from "../ipc/types";
import { t } from "../i18n";

/** A text file shown rendered (chart, graph…) with a Source tab; render errors appear inline. */
export function RenderedSourceViewer({
  buffer,
  render,
  label,
}: {
  buffer: Buffer;
  render(source: string, el: HTMLElement): Promise<void>;
  label: string;
}) {
  const [mode, setMode] = useState<"view" | "source">("view");
  const [rendering, setRendering] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const host = useRef<HTMLDivElement>(null);
  const visual = useVisualTheme();

  useEffect(() => {
    if (mode !== "view" || !host.current) return;
    let live = true;
    setRendering(true);
    const t = setTimeout(() => {
      render(buffer.content ?? "", host.current!).then(
        () => {
          if (live) {
            setError(null);
            setRendering(false);
          }
        },
        (e) => {
          if (live) {
            setError(errorMessage(e));
            setRendering(false);
          }
        },
      );
    }, 150);
    return () => {
      live = false;
      clearTimeout(t);
    };
    // `visual`: charts and graphs bake the theme into their SVG, so they redraw when it changes.
  }, [buffer.content, mode, render, visual]);

  const options = [
    { value: "view" as const, label },
    { value: "source" as const, label: t("Source") },
  ];
  return (
    <div className="viewer">
      <DocumentToolbar label={t("{label} controls", { label })}>
        <SegmentedControl<"view" | "source">
          label={t("{label} view", { label })}
          value={mode}
          onChange={setMode}
          options={options}
        />
        {rendering && mode === "view" && <Notice>{t("Rendering {label}…", { label: label.toLowerCase() })}</Notice>}
        {error && mode === "view" && <Notice tone="error">{error}</Notice>}
      </DocumentToolbar>
      {mode === "source" ? (
        <CodeEditor buffer={buffer} />
      ) : (
        <div
          className="rendered-scroll"
          aria-busy={rendering || undefined}
          role="region"
          aria-label={t("{label} preview", { label })}
          // biome-ignore lint/a11y/noNoninteractiveTabindex: a11y baseline
          tabIndex={0}
        >
          {/* Links drawn by the renderer (DOT `URL` attributes) open the browser or the note, never in the window. */}
          {/** biome-ignore lint/a11y/noNoninteractiveElementInteractions: a11y baseline */}
          {/** biome-ignore lint/a11y/noStaticElementInteractions: a11y baseline */}
          {/** biome-ignore lint/a11y/useKeyWithClickEvents: a11y baseline */}
          <div
            ref={host}
            className={error ? "rendered-host stale" : "rendered-host"}
            onClick={(event) =>
              handleRenderedLinkClick(event, {
                resolve: (target, markdown) =>
                  resolveLink(target, useVault.getState().entries, buffer.path, [], markdown),
                openNote: (path, newTab, subpath) =>
                  useWorkspace
                    .getState()
                    .open(path, { newTab })
                    .then(() => jumpToPdfSubpath(path, subpath)),
                onOpen: (target, markdown, path, newTab) =>
                  offerIfAmbiguous(target, markdown, buffer.path, path, newTab),
                onError: (cause) => setError(errorMessage(cause)),
              })
            }
          />
        </div>
      )}
    </div>
  );
}
