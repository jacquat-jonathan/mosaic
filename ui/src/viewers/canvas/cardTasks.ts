// Turning a text card into a Board task: its first line becomes the title (without the Markdown
// around it), the rest the description. Also the reading order cards are visited in.

const MAX_TITLE = 200;

/** `[[target|alias]]` → alias, `[[target]]` → target, `[text](url)` → text. */
function linkText(s: string): string {
  return s
    .replace(/\[\[([^\]|]*)\|([^\]]*)\]\]/g, "$2")
    .replace(/\[\[([^\]]*)\]\]/g, "$1")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1");
}

/** Strips `**…**`, `__…__`, `*…*`, `_…_` and `` `…` `` wrapping the whole title, repeatedly. */
function unwrap(s: string): string {
  for (;;) {
    const marker = ["**", "__", "*", "_", "`"].find((m) => s.length > 2 * m.length && s.startsWith(m) && s.endsWith(m));
    if (!marker) return s;
    s = s.slice(marker.length, -marker.length).trim();
  }
}

/** A plain-text title from a line of Markdown. */
function plainTitle(line: string): string {
  let s = line.trim();
  s = s.replace(/^#+\s*/, "");
  s = s.replace(/^(?:[-*+]|\d+[.)])\s+/, "");
  s = s.replace(/^\[[ xX]\]\s+/, "");
  s = unwrap(linkText(s).trim());
  return s.slice(0, MAX_TITLE).trim();
}

/**
 * The title and description of a task made from a card's text: the first non-empty line, with its
 * Markdown removed, and the lines after it. `null` when the text is blank.
 */
export function cardTaskFields(text: string): { title: string; description: string } | null {
  const lines = text.split(/\r?\n/);
  const at = lines.findIndex((l) => l.trim() !== "");
  if (at < 0) return null;
  return {
    title: plainTitle(lines[at]),
    description: lines
      .slice(at + 1)
      .join("\n")
      .trim(),
  };
}

/** Top to bottom, then left to right (then by id, so ties are stable). Returns a new array. */
export function readingOrder<T extends { x: number; y: number; id: string }>(items: T[]): T[] {
  return [...items].sort((a, b) => a.y - b.y || a.x - b.x || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}
