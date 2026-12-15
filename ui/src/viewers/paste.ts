// Images pasted from the clipboard (a screenshot, an image copied in another app), for notes and canvases.

import { api } from "../ipc/api";
import { parentOf } from "../state/vault";
import { vaultPrefs } from "../state/vaultPreferences";

/** "Pasted image 2026-10-02 143005.png" (a second image in one paste gets " 2"). */
export function pastedName(file: { type: string }, index: number, now = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  const sub = file.type.split("/")[1]?.split("+")[0] ?? "png";
  const ext = sub === "jpeg" ? "jpg" : sub === "svg" ? "svg" : /^[a-z0-9]+$/.test(sub) ? sub : "png";
  return `Pasted image ${stamp}${index ? ` ${index + 1}` : ""}.${ext}`;
}

/** The image files on a clipboard (or a drag), in order. */
export const pastedImages = (dt: Pick<DataTransfer, "files"> | null): File[] =>
  dt ? [...dt.files].filter((f) => f.type.startsWith("image/")) : [];

/** Where files pasted or dropped into `path` go: the attachments folder, or next to it. */
export const attachmentDir = (path: string): string =>
  vaultPrefs().attachment_location === "folder" ? vaultPrefs().attachment_folder : parentOf(path);

/** Saves pasted images into `dir` under dated names; returns their vault paths (a taken name gets " 1"). */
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
