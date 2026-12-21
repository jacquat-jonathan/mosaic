// Audio and video files, played by WebKit's own <audio>/<video> controls. Loaded only when such a
// file is opened. The file is streamed through the asset protocol in ranges, never read into memory.

import { ExternalLink, FolderOpen } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Button, Notice } from "../design-system/components";
import { fileUrl, openInDefaultApp, revealInFinder } from "../ipc/api";
import { mediaType } from "../ipc/kinds";
import { errorMessage } from "../ipc/types";
import { useVault } from "../state/vault";
import { DesignSystemScope } from "../views/DesignSystemScope";
import { keepMediaKeys, playOneAtATime, releaseMedia } from "./mediaPlayback";
import "./documentStates.css";
import "./MediaViewer.css";
import { t, tx } from "../i18n";

/** Why WebKit stopped, in words, from a MediaError code. */
function mediaProblem(element: HTMLMediaElement | null): string {
  switch (element?.error?.code) {
    case 1:
      return t("Loading was stopped.");
    case 2:
      return t("The file couldn't be read.");
    case 3:
      return t("Its contents couldn't be decoded.");
    default:
      return t("macOS can't play this format or codec.");
  }
}

/** Focus goes to the player unless the person is typing or working in a dialog. */
function focusIsFree(): boolean {
  const active = document.activeElement;
  return !active?.closest(
    'input, textarea, select, [contenteditable]:not([contenteditable="false"]), dialog, [role="dialog"]',
  );
}

export function MediaViewer({ path, kind }: { path: string; kind: "audio" | "video" }) {
  const root = useVault((s) => s.vault?.root);
  const name = path.split("/").pop() ?? path;
  const [url, setUrl] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [retry, setRetry] = useState(0);
  const [refused, setRefused] = useState<string | null>(null);
  const player = useRef<HTMLMediaElement | null>(null);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let live = true;
    setUrl(null);
    setFailure(null);
    const type = mediaType(path);
    // A type WebKit says outright it can't play isn't fetched at all.
    if (type && document.createElement(kind).canPlayType(type) === "") {
      setFailure(t("macOS can't play this format."));
      return;
    }
    void fileUrl(path).then(
      (value) => {
        if (live && useVault.getState().vault?.root === root) setUrl(value);
      },
      (cause) => {
        if (live && useVault.getState().vault?.root === root) setFailure(errorMessage(cause));
      },
    );
    return () => {
      live = false;
    };
  }, [path, kind, root, retry]);
  // The tab shows only while it is the pane's active one: switching tabs or closing this one
  // unmounts the player, which stops playback and lets go of the file.
  useEffect(() => {
    const element = player.current;
    if (!url || !element) return;
    if (focusIsFree()) element.focus({ preventScroll: true });
    return () => releaseMedia(element);
  }, [url]);
  useEffect(() => {
    playOneAtATime();
    return box.current ? keepMediaKeys(box.current) : undefined;
  }, []);
  const act = (run: (path: string) => Promise<void>) => {
    setRefused(null);
    void run(path).catch((cause) => setRefused(errorMessage(cause)));
  };
  const label = kind === "audio" ? t("Audio: {name}", { name }) : t("Video: {name}", { name });
  return (
    <DesignSystemScope
      className={`media-viewer media-viewer--${kind}`}
      role="region"
      aria-label={t("Media file: {name}", { name })}
    >
      <div className="media-viewer-stage" ref={box}>
        <h2 className="media-viewer-name">{name}</h2>
        {failure ? (
          <>
            <Notice tone="error">
              {tx(
                "<strong>Mosaic can't play “{name}”.</strong> {failure}",
                { strong: (text) => <strong>{text}</strong> },
                { name, failure },
              )}
            </Notice>
            <div className="document-state-actions">
              <Button variant="secondary" onClick={() => act(openInDefaultApp)}>
                <ExternalLink size={14} />
                {t("Open in default app")}
              </Button>
              <Button variant="secondary" onClick={() => act(revealInFinder)}>
                <FolderOpen size={14} />
                {t("Show in Finder")}
              </Button>
              <Button variant="quiet" onClick={() => setRetry((n) => n + 1)}>
                {t("Try again")}
              </Button>
            </div>
            {refused && <Notice tone="error">{refused}</Notice>}
          </>
        ) : !url ? (
          <Notice>{t("Loading…")}</Notice>
        ) : kind === "audio" ? (
          // biome-ignore lint/a11y/useMediaCaption: a11y permanent: the person's own media file; there is no caption track to attach.
          <audio
            key={`${root}:${path}:${retry}`}
            ref={(el) => {
              player.current = el;
            }}
            className="media-viewer-player"
            data-mosaic-player=""
            src={url}
            controls
            // Focusable in WebKit too, where Tab skips media elements by default.
            tabIndex={0}
            preload="metadata"
            aria-label={label}
            onError={() => setFailure(mediaProblem(player.current))}
          />
        ) : (
          // biome-ignore lint/a11y/useMediaCaption: a11y permanent: the person's own media file; there is no caption track to attach.
          <video
            key={`${root}:${path}:${retry}`}
            ref={(el) => {
              player.current = el;
            }}
            className="media-viewer-player"
            data-mosaic-player=""
            src={url}
            controls
            // Focusable in WebKit too, where Tab skips media elements by default.
            tabIndex={0}
            preload="metadata"
            playsInline
            aria-label={label}
            onError={() => setFailure(mediaProblem(player.current))}
          />
        )}
      </div>
    </DesignSystemScope>
  );
}
