import { useEffect, useRef, useState } from "react";
import { Excalidraw, serializeAsJSON } from "@excalidraw/excalidraw";
import "@excalidraw/excalidraw/index.css";
import { useDark } from "../theme";
import { openExternal } from "../ipc/api";
import { registerDraft } from "../state/drafts";
import { saveQueue } from "./excalidrawSave";
import { activeLanguage } from "../i18n";

/** Excalidraw's own text follows the interface language; it has no pseudo locale, so that shows English. */
const EXCALIDRAW_LANGS: Readonly<Record<string, string>> = { fr: "fr-FR", de: "de-DE", it: "it-IT" };

type Scene = {
  elements: readonly { version: number }[];
  appState?: Record<string, unknown>;
  files?: Record<string, unknown>;
};

/** Loaded lazily: Excalidraw is large. Saves only when the drawing itself changes, not on selection/scroll. */
export default function ExcalidrawCanvas({
  path,
  initial,
  onSave,
}: {
  /** The drawing's file: leaving it (or quitting) writes a change that is still waiting. */
  path: string;
  initial: Scene;
  onSave(json: string): void;
}) {
  const lastVersion = useRef<number | null>(null);
  const dark = useDark();
  const save = useRef(onSave);
  save.current = onSave;
  const pathRef = useRef(path);
  pathRef.current = path;
  const release = useRef<(() => void) | null>(null);
  type Parts = Parameters<typeof serializeAsJSON>;
  // Serialised only when a stroke ends or after a short pause, not on every pointer move. While a
  // change waits, leaving the file, switching vaults or quitting writes it first (see drafts.ts).
  const [queue] = useState(() => {
    const q = saveQueue((p: Parts) => save.current(serializeAsJSON(p[0], p[1], p[2], "local")), {
      onWaiting: (waiting) => {
        release.current?.();
        release.current = waiting
          ? registerDraft(pathRef.current, async () => {
              q.flush();
              return true;
            })
          : null;
      },
    });
    return q;
  });
  useEffect(() => {
    // The pointer can come up outside the drawing, or not at all (a cancelled touch, the window
    // losing focus): each of these ends the stroke. A page being unloaded writes what waits.
    const up = () => queue.pointerUp();
    const flush = () => queue.flush();
    window.addEventListener("pointerup", up, true);
    window.addEventListener("pointercancel", up, true);
    window.addEventListener("blur", up);
    window.addEventListener("pagehide", flush);
    return () => {
      window.removeEventListener("pointerup", up, true);
      window.removeEventListener("pointercancel", up, true);
      window.removeEventListener("blur", up);
      window.removeEventListener("pagehide", flush);
      // Closing the drawing writes what is still waiting.
      queue.flush();
      release.current?.();
    };
  }, [queue]);
  return (
    <div className="excalidraw-host">
      <Excalidraw
        initialData={{
          elements: initial.elements as never,
          appState: { ...(initial.appState ?? {}), collaborators: new Map() } as never,
          files: (initial.files ?? {}) as never,
          scrollToContent: true,
        }}
        theme={dark ? "dark" : "light"}
        langCode={EXCALIDRAW_LANGS[activeLanguage()] ?? "en"}
        // Excalidraw opens a link by navigating a window, which here is the app itself: web links go
        // to the browser instead, and nothing else navigates.
        onLinkOpen={(element, event) => {
          event.preventDefault();
          if (element.link && /^(https?|mailto):/i.test(element.link)) void openExternal(element.link);
        }}
        UIOptions={{ canvasActions: { loadScene: false, saveToActiveFile: false, export: false, saveAsImage: true } }}
        onChange={(elements, appState, files) => {
          const version = elements.reduce((n, e) => n + e.version, 0) + Object.keys(files).length;
          if (lastVersion.current === null) {
            lastVersion.current = version;
            return;
          }
          if (version === lastVersion.current) return;
          lastVersion.current = version;
          queue.change([elements, appState, files, "local"]);
        }}
        onPointerDown={() => queue.pointerDown()}
      />
    </div>
  );
}
