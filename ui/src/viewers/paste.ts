// Images pasted from the clipboard (a screenshot, an image copied in another app), for notes and canvases,
// and audio and video files pasted into notes.

import { api } from "../ipc/api";
import { kindOf, MEDIA } from "../ipc/kinds";
import { parentOf } from "../paths";
import { vaultPrefs } from "../state/vaultPreferences";

const isMediaType = (type: string) => type.startsWith("audio/") || type.startsWith("video/");

/** The extension for a pasted audio or video file: its own when Mosaic plays that, else its type's. */
function mediaExtension(file: { type: string; name?: string }): string {
  const own = kindOf(file.name ?? "");
  if (own === "audio" || own === "video") return file.name!.slice(file.name!.lastIndexOf(".") + 1).toLowerCase();
  const type = file.type.split(";")[0].trim().toLowerCase();
  const known = Object.entries(MEDIA).find(([, [, mime]]) => mime === type)?.[0];
  if (known) return known;
  const sub = type.split("/")[1]?.replace(/^x-/, "") ?? "";
  return sub === "mpeg" ? "mp3" : sub === "quicktime" ? "mov" : /^[a-z0-9]+$/.test(sub) ? sub : "bin";
}

/** "Pasted image 2026-10-02 143005.png" (a second image in one paste gets " 2"), "Pasted video ….mov". */
export function pastedName(file: { type: string; name?: string }, index: number, now = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  const suffix = index ? ` ${index + 1}` : "";
  if (isMediaType(file.type))
    return `Pasted ${file.type.startsWith("audio/") ? "audio" : "video"} ${stamp}${suffix}.${mediaExtension(file)}`;
  const sub = file.type.split("/")[1]?.split("+")[0] ?? "png";
  const ext = sub === "jpeg" ? "jpg" : sub === "svg" ? "svg" : /^[a-z0-9]+$/.test(sub) ? sub : "png";
  return `Pasted image ${stamp}${suffix}.${ext}`;
}

/** The image files on a clipboard (or a drag), in order. */
export const pastedImages = (dt: Pick<DataTransfer, "files"> | null): File[] =>
  dt ? [...dt.files].filter((f) => f.type.startsWith("image/")) : [];

/** The image, audio and video files on a clipboard, in order: what a note embeds when pasted. */
export const pastedMedia = (dt: Pick<DataTransfer, "files"> | null): File[] =>
  dt ? [...dt.files].filter((f) => f.type.startsWith("image/") || isMediaType(f.type)) : [];

/** Where files pasted or dropped into `path` go: the attachments folder, or next to it. */
export const attachmentDir = (path: string): string =>
  vaultPrefs().attachment_location === "folder" ? vaultPrefs().attachment_folder : parentOf(path);

/** Saves pasted images (or audio and video) into `dir` under dated names; returns their vault paths (a taken name gets " 1"). */
export function importPastedImages(images: File[], dir: string): Promise<string[]> {
  return Promise.all(
    images.map(
      async (f, i) =>
        (
          await api.importFile(
            dir ? `${dir}/${pastedName(f, i)}` : pastedName(f, i),
            new Uint8Array(await f.arrayBuffer()),
          )
        ).path,
    ),
  );
}
