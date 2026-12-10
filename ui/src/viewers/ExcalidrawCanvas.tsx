import { useEffect, useRef, useState } from "react";
import { Excalidraw, serializeAsJSON } from "@excalidraw/excalidraw";
import "@excalidraw/excalidraw/index.css";
import { useDark } from "../theme";
import { openExternal } from "../ipc/api";
import { saveQueue } from "./excalidrawSave";

type Scene = {
  elements: readonly { version: number }[];
  appState?: Record<string, unknown>;
  files?: Record<string, unknown>;
};

/** Loaded lazily: Excalidraw is large. Saves only when the drawing itself changes, not on selection/scroll. */
export default function ExcalidrawCanvas({ initial, onSave }: { initial: Scene; onSave(json: string): void }) {
  const lastVersion = useRef<number | null>(null);
  const dark = useDark();
  const save = useRef(onSave);
  save.current = onSave;
  type Parts = Parameters<typeof serializeAsJSON>;
  // Serialised only when a stroke ends or after a short pause, not on every pointer move.
  const [queue] = useState(() => saveQueue((p: Parts) => save.current(serializeAsJSON(p[0], p[1], p[2], "local"))));
  // Closing the drawing writes what is still waiting.
  useEffect(() => () => queue.flush(), [queue]);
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
        onPointerUp={() => queue.pointerUp()}
      />
    </div>
  );
}
