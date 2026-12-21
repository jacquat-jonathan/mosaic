// The player of an audio or video file embedded in a note (`MediaWidget`), loaded with the first one
// that comes near the screen. WebKit's own controls; the file is streamed through the asset protocol.

import type { EditorContext } from "./context";
import { editorButton, editorScope } from "./designSystemDom";
import { keepMediaKeys, PLAYER_ATTR, playOneAtATime, releaseMedia } from "../viewers/mediaPlayback";
import "./mediaEmbed.css";
import { t } from "../i18n";

export interface MediaEmbed {
  path: string;
  name: string;
  kind: "audio" | "video";
  /** `![[clip.mp4|400]]`: the player's width in pixels (never wider than the note). */
  width: number | null;
  ctx: Pick<EditorContext, "fileUrl" | "openFile">;
}

/** Turns the placeholder `el` into a player; returns what stops it when the embed goes away. */
export function mountMediaEmbed(el: HTMLElement, { path, name, kind, width, ctx }: MediaEmbed): () => void {
  playOneAtATime();
  editorScope(el);
  el.style.minHeight = "";
  el.textContent = "";
  const player = document.createElement(kind);
  player.controls = true;
  // Focusable in WebKit too, where Tab skips media elements by default.
  player.tabIndex = 0;
  player.preload = "metadata";
  player.setAttribute(PLAYER_ATTR, "");
  player.setAttribute("aria-label", kind === "audio" ? t("Audio: {name}", { name }) : t("Video: {name}", { name }));
  player.className = "cm-embed-media-player";
  if (player instanceof HTMLVideoElement) player.playsInline = true;
  if (width) el.style.width = `${width}px`;
  const caption = document.createElement("div");
  caption.className = "cm-embed-media-name";
  caption.textContent = name;
  el.append(player, caption);
  let live = true;
  const fail = () => {
    if (!live) return;
    releaseMedia(player);
    el.textContent = "";
    el.classList.add("cm-embed-media--failed");
    const message = document.createElement("span");
    message.textContent = t("Mosaic can't play “{name}”: macOS can't play this format or codec.", { name });
    el.append(message);
    if (ctx.openFile) {
      const open = editorButton(document.createElement("button"));
      open.textContent = t("Open file");
      open.addEventListener("click", () => ctx.openFile?.(path));
      el.append(open);
    }
  };
  // Only a load that was started fails: letting go of the file (no `src`) isn't a failure.
  player.addEventListener("error", () => player.getAttribute("src") && fail());
  void ctx.fileUrl(path).then((url) => {
    if (live) player.src = url;
  }, fail);
  const keys = keepMediaKeys(el);
  return () => {
    live = false;
    keys();
    releaseMedia(player);
  };
}
