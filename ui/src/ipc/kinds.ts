import type { FileKind } from "./types";

/** The audio and video Mosaic plays, by extension, with the type they are served with: mosaic-core's
 *  `kind::MEDIA`, repeated here (kinds.test.ts checks they match). */
export const MEDIA: Readonly<Record<string, readonly ["audio" | "video", string]>> = {
  mp3: ["audio", "audio/mpeg"],
  m4a: ["audio", "audio/mp4"],
  aac: ["audio", "audio/aac"],
  wav: ["audio", "audio/wav"],
  aif: ["audio", "audio/aiff"],
  aiff: ["audio", "audio/aiff"],
  flac: ["audio", "audio/flac"],
  ogg: ["audio", "audio/ogg"],
  oga: ["audio", "audio/ogg"],
  opus: ["audio", "audio/ogg"],
  mp4: ["video", "video/mp4"],
  m4v: ["video", "video/x-m4v"],
  mov: ["video", "video/quicktime"],
  webm: ["video", "video/webm"],
};

/** The lowercase extension of the file name `path` ends with ("" when it has none). */
const extensionOf = (path: string) => {
  const name = path.slice(path.lastIndexOf("/") + 1).toLowerCase();
  return name.includes(".") ? name.slice(name.lastIndexOf(".") + 1) : "";
};

/** The `Content-Type` of an audio or video file Mosaic plays (`kind::media_type`). */
export const mediaType = (path: string): string | null => MEDIA[extensionOf(path)]?.[1] ?? null;

/** Same rules as mosaic-core `FileKind::of`. */
export function kindOf(path: string): FileKind {
  const name = path.toLowerCase();
  if (name.endsWith(".vl.json")) return "json";
  const ext = name.includes(".") ? name.slice(name.lastIndexOf(".") + 1) : "";
  const media = MEDIA[extensionOf(path)];
  if (media) return media[0];
  const map: Record<string, FileKind> = {
    md: "markdown",
    markdown: "markdown",
    canvas: "canvas",
    excalidraw: "excalidraw",
    html: "html",
    htm: "html",
    png: "image",
    jpg: "image",
    jpeg: "image",
    gif: "image",
    webp: "image",
    svg: "image",
    pdf: "pdf",
    csv: "csv",
    tsv: "csv",
    json: "json",
    yaml: "yaml",
    yml: "yaml",
    dot: "graphviz",
    gv: "graphviz",
    txt: "text",
    js: "code",
    ts: "code",
    tsx: "code",
    py: "code",
    rs: "code",
    swift: "code",
    kt: "code",
    css: "code",
    sh: "code",
    sql: "code",
    toml: "code",
    xml: "code",
  };
  return map[ext] ?? "other";
}

export const isMediaKind = (k: FileKind | null): k is "audio" | "video" => k === "audio" || k === "video";
export const isTextKind = (k: FileKind) => !["image", "pdf", "other"].includes(k) && !isMediaKind(k);

/** Display name: Markdown notes are shown without their extension, like Obsidian. */
export function displayName(e: { name: string; kind: FileKind | null }) {
  return e.kind === "markdown" ? e.name.replace(/\.(md|markdown)$/i, "") : e.name;
}
