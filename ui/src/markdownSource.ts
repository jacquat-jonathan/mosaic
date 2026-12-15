// Small readers of Markdown source shared by the editor, previews and exports, so they all agree.
// Both mirror crates/mosaic-core/src/parse.rs (`FRONTMATTER`/`frontmatter_span` and `percent_decode`).

/** YAML frontmatter at the top of a note: `---` lines around it; the block may be empty (`---\n---`). */
export const FRONTMATTER_RE = /^---[ \t]*\r?\n(?:([\s\S]*?)\r?\n)??---[ \t]*(?=\r?\n|$)/;

export interface Frontmatter {
  /** The YAML between the fences ("" for an empty block). */
  yaml: string;
  /** The text after the block and the line break that ends it. */
  body: string;
  /** Offset just after the closing `---` line's text (before its line break). */
  fenceEnd: number;
  /** Offset where the body starts: after the closing line's line break, like Rust's `frontmatter_span`. */
  end: number;
}

/** The note's frontmatter block, or null when it doesn't start with one. */
export function splitFrontmatter(text: string): Frontmatter | null {
  const m = FRONTMATTER_RE.exec(text);
  if (!m) return null;
  const fenceEnd = m[0].length;
  const end = text.startsWith("\r\n", fenceEnd)
    ? fenceEnd + 2
    : text.startsWith("\n", fenceEnd)
      ? fenceEnd + 1
      : fenceEnd;
  return { yaml: m[1] ?? "", body: text.slice(end), fenceEnd, end };
}

const isHex = (b: number | undefined) =>
  b !== undefined && ((b >= 48 && b <= 57) || (b >= 65 && b <= 70) || (b >= 97 && b <= 102));
const utf8 = new TextDecoder("utf-8", { fatal: true });

/**
 * A Markdown link URL as the vault path it names: every `%XX` escape decoded (reserved characters such
 * as `%23` and `%26` too, which `decodeURI` leaves encoded). A lone `%` stays as written and never
 * throws; escapes that don't form valid UTF-8 leave the whole text unchanged, as in Rust.
 */
export function decodeLinkUrl(url: string): string {
  if (!url.includes("%")) return url;
  const bytes = new TextEncoder().encode(url);
  const out = new Uint8Array(bytes.length);
  let n = 0;
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] === 37 /* % */ && isHex(bytes[i + 1]) && isHex(bytes[i + 2])) {
      out[n++] = Number.parseInt(String.fromCharCode(bytes[i + 1], bytes[i + 2]), 16);
      i += 2;
    } else out[n++] = bytes[i];
  }
  try {
    return utf8.decode(out.subarray(0, n));
  } catch {
    return url;
  }
}

/** The vault path a local Markdown link URL points at: `<…>` removed, `#heading` dropped, then decoded. */
export const markdownLinkPath = (url: string) => decodeLinkUrl(url.replace(/^<|>$/g, "").split("#")[0]);

/** What follows `#` in a local Markdown link URL (`page=2` in `doc.pdf#page=2`), decoded; null if none. */
export function markdownLinkSubpath(url: string): string | null {
  const bare = url.replace(/^<|>$/g, "");
  const hash = bare.indexOf("#");
  return hash >= 0 ? decodeLinkUrl(bare.slice(hash + 1)) || null : null;
}
