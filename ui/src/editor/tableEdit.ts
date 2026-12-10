// Markdown (GFM) tables as a small model the table editor changes: cells, column alignment, rows and
// columns added or removed. Written back with aligned pipes so the source stays readable.

export type Align = "left" | "center" | "right" | null;

export interface TableModel {
  header: string[];
  align: Align[];
  rows: string[][];
}

/** Splits a GFM table row into trimmed cells, honouring escaped pipes. */
export function splitRow(line: string): string[] {
  let l = line.trim();
  if (l.startsWith("|")) l = l.slice(1);
  if (l.endsWith("|") && !l.endsWith("\\|")) l = l.slice(0, -1);
  const out: string[] = [];
  let cur = "";
  for (let i = 0; i < l.length; i++) {
    if (l[i] === "\\" && l[i + 1] === "|") {
      cur += "|";
      i++;
    } else if (l[i] === "|") {
      out.push(cur.trim());
      cur = "";
    } else cur += l[i];
  }
  out.push(cur.trim());
  return out;
}

const alignOf = (c: string): Align => {
  const s = c.trim();
  const l = s.startsWith(":");
  const r = s.endsWith(":");
  return l && r ? "center" : r ? "right" : l ? "left" : null;
};

/**
 * The container markup before a table row: quote markers and indentation, plus a list marker on the
 * table's first line (`- | a | b |`). Rows keep it when they are rewritten.
 */
export function rowPrefix(line: string, first: boolean): string {
  return (first ? /^(?:[ \t>]|(?:[-+*]|\d{1,9}[.)])[ \t])*/ : /^[ \t>]*/).exec(line)![0];
}

/** The table's non-blank lines with their container prefixes split off. */
const tableLines = (source: string) =>
  source
    .split("\n")
    .filter((l) => l.trim())
    .map((line, i) => {
      const prefix = rowPrefix(line, i === 0);
      return { prefix, body: line.slice(prefix.length) };
    });

export function parseTable(source: string): TableModel {
  const lines = tableLines(source).map((l) => l.body);
  const header = splitRow(lines[0] ?? "");
  const width = header.length;
  const fitWidth = (cells: string[]) => [
    ...cells.slice(0, width),
    ...Array(Math.max(0, width - cells.length)).fill(""),
  ];
  const rule = splitRow(lines[1] ?? "");
  return {
    header,
    align: header.map((_, i) => alignOf(rule[i] ?? "")),
    rows: lines.slice(2).map((l) => fitWidth(splitRow(l))),
  };
}

/** A cell's text as Markdown: pipes escaped, line breaks turned into spaces. */
export const cellSource = (s: string) => s.replace(/\r?\n/g, " ").replace(/\|/g, "\\|").trim();

export function formatTable(t: TableModel): string {
  const cols = t.header.length;
  const all = [t.header, ...t.rows].map((r) => r.map(cellSource));
  const widths = Array.from({ length: cols }, (_, c) => Math.max(3, ...all.map((r) => [...(r[c] ?? "")].length)));
  const pad = (s: string, c: number) => {
    const extra = widths[c] - [...s].length;
    if (t.align[c] === "right") return " ".repeat(extra) + s;
    if (t.align[c] === "center") return " ".repeat(Math.floor(extra / 2)) + s + " ".repeat(Math.ceil(extra / 2));
    return s + " ".repeat(extra);
  };
  const row = (r: string[]) => `| ${r.map((s, c) => pad(s, c)).join(" | ")} |`;
  const rule = widths.map((w, c) => {
    const a = t.align[c];
    const dashes = "-".repeat(w);
    if (a === "center") return `:${dashes.slice(2)}:`;
    if (a === "right") return `${dashes.slice(1)}:`;
    if (a === "left") return `:${dashes.slice(1)}`;
    return dashes;
  });
  return [row(all[0]), `| ${rule.join(" | ")} |`, ...all.slice(1).map(row)].join("\n");
}

const ruleCell = (align: Align, width: number) => {
  const dashes = "-".repeat(Math.max(3, width));
  if (align === "center") return `:${dashes.slice(2)}:`;
  if (align === "right") return `${dashes.slice(1)}:`;
  if (align === "left") return `:${dashes.slice(1)}`;
  return dashes;
};

/**
 * Writes `next` back over the table `source` while keeping every line whose cells didn't change
 * byte for byte (moved rows included), so an edit changes only the lines it touched instead of
 * re-padding the whole table. In a changed row only the changed cells are rewritten, keeping the
 * column's width where its padding allows; new rows are padded to the column widths of the rule
 * line. Each line keeps its quote or list prefix. A change in the number of columns rewrites the
 * table with `formatTable`.
 */
export function updateTable(source: string, next: TableModel): string {
  const trailing = /\n*$/.exec(source)?.[0] ?? "";
  const parts = tableLines(source);
  const lines = parts.map((l) => l.body);
  // New rows go inside the same quote or list as the rows above them.
  const rest = parts.at(-1)?.prefix ?? "";
  const prev = parseTable(source);
  const cols = next.header.length;
  if (cols !== prev.header.length || lines.length < 2)
    return (
      formatTable(next)
        .split("\n")
        .map((line, i) => (i === 0 ? (parts[0]?.prefix ?? "") : rest) + line)
        .join("\n") + trailing
    );
  const ruleCells = splitRow(lines[1]);
  const widths = Array.from({ length: cols }, (_, c) => Math.max(3, (ruleCells[c] ?? "").length));
  const pad = (s: string, c: number) => {
    const extra = widths[c] - [...s].length;
    if (extra <= 0) return s;
    if (next.align[c] === "right") return " ".repeat(extra) + s;
    if (next.align[c] === "center") return " ".repeat(Math.floor(extra / 2)) + s + " ".repeat(Math.ceil(extra / 2));
    return s + " ".repeat(extra);
  };
  const write = (cells: string[]) => `| ${cells.map((s, c) => pad(cellSource(s), c)).join(" | ")} |`;
  const same = (a: string[], b: string[]) => a.length === b.length && a.every((v, i) => v === b[i]);
  /** Line `i` with only the cells that changed rewritten, or a fresh row when its cells can't be found. */
  const edit = (i: number, before: string[], cells: string[]) => {
    const spans = cellSpans(lines[i]);
    // Extra cells the table doesn't show (text after the last pipe) are kept as written.
    if (spans.length < cols) return parts[i].prefix + write(cells);
    let line = lines[i];
    for (let c = cols - 1; c >= 0; c--) {
      if (before[c] === cells[c]) continue;
      const { from, to } = spans[c];
      const old = line.slice(from, to);
      const [, lead, content, trail] = /^(\s*)([\s\S]*?)(\s*)$/.exec(old)!;
      const value = cellSource(cells[c]);
      // Keep the column's width where its padding allows, so aligned tables stay aligned.
      const room = old.length - lead.length - [...value].length - trail.length;
      const right = next.align[c] === "right" && content.length > 0;
      const fill = (space: string) =>
        room >= 0 ? space + " ".repeat(room) : " ".repeat(Math.max(space ? 1 : 0, space.length + room));
      line = line.slice(0, from) + (right ? fill(lead) + value + trail : lead + value + fill(trail)) + line.slice(to);
    }
    return parts[i].prefix + line;
  };
  const header = same(prev.header, next.header) ? parts[0].prefix + lines[0] : edit(0, prev.header, next.header);
  const rule =
    prev.align.every((a, c) => a === next.align[c]) && ruleCells.length === cols
      ? parts[1].prefix + lines[1]
      : `${parts[1].prefix}| ${widths.map((w, c) => ruleCell(next.align[c], w)).join(" | ")} |`;
  const used = new Set<number>();
  const take = (i: number) => (used.add(i), parts[i + 2].prefix + lines[i + 2]);
  const kept = next.rows.map((cells, i) => {
    if (i < prev.rows.length && !used.has(i) && same(prev.rows[i], cells)) return take(i);
    const match = prev.rows.findIndex((r, j) => !used.has(j) && same(r, cells));
    return match >= 0 ? take(match) : null;
  });
  // With the same number of rows, a changed row is an edit of the line in its place.
  const rows = kept.map((line, i) => {
    if (line !== null) return line;
    if (next.rows.length === prev.rows.length && !used.has(i)) return edit(i + 2, prev.rows[i], next.rows[i]);
    return rest + write(next.rows[i]);
  });
  return [header, rule, ...rows].join("\n") + trailing;
}

/** Where each cell of a row sits between its pipes (escaped pipes stay inside a cell). */
function cellSpans(line: string): { from: number; to: number }[] {
  const pipes: number[] = [];
  for (let i = 0; i < line.length; i++) {
    if (line[i] === "\\" && line[i + 1] === "|") i++;
    else if (line[i] === "|") pipes.push(i);
  }
  const lead = line.trimStart().startsWith("|");
  const tail = line.trimEnd().endsWith("|") && pipes.at(-1) === line.trimEnd().length - 1;
  const bounds = [
    lead ? pipes[0] : -1,
    ...pipes.slice(lead ? 1 : 0, tail ? -1 : undefined),
    tail ? pipes.at(-1)! : line.length,
  ];
  return bounds.slice(1).map((to, i) => ({ from: bounds[i] + 1, to }));
}

const clone = (t: TableModel): TableModel => ({
  header: [...t.header],
  align: [...t.align],
  rows: t.rows.map((r) => [...r]),
});

/** Inserts an empty body row at `at` (0 = first body row). */
export function insertRow(t: TableModel, at: number): TableModel {
  const n = clone(t);
  n.rows.splice(Math.max(0, Math.min(at, n.rows.length)), 0, Array(n.header.length).fill(""));
  return n;
}

export function deleteRow(t: TableModel, at: number): TableModel {
  const n = clone(t);
  n.rows.splice(at, 1);
  return n;
}

/** Inserts an empty column at `at`. */
export function insertColumn(t: TableModel, at: number): TableModel {
  const n = clone(t);
  const i = Math.max(0, Math.min(at, n.header.length));
  n.header.splice(i, 0, "");
  n.align.splice(i, 0, null);
  n.rows.forEach((r) => r.splice(i, 0, ""));
  return n;
}

/** Removes a column; the last one stays (a table needs one). */
export function deleteColumn(t: TableModel, at: number): TableModel {
  if (t.header.length <= 1) return t;
  const n = clone(t);
  n.header.splice(at, 1);
  n.align.splice(at, 1);
  n.rows.forEach((r) => r.splice(at, 1));
  return n;
}

export function setAlign(t: TableModel, col: number, align: Align): TableModel {
  const n = clone(t);
  n.align[col] = align;
  return n;
}

/** Sets one cell; row -1 is the header. */
export function setCell(t: TableModel, row: number, col: number, text: string): TableModel {
  const n = clone(t);
  if (row < 0) n.header[col] = text;
  else n.rows[row][col] = text;
  return n;
}

/** Paste a spreadsheet rectangle starting at a cell, growing the table as needed. */
export function pasteCells(t: TableModel, row: number, col: number, text: string): TableModel {
  const lines = text
    .replace(/\r\n?/g, "\n")
    .replace(/\n$/, "")
    .split("\n")
    .map((line) => line.split("\t"));
  const next = clone(t);
  const width = Math.max(next.header.length, col + Math.max(...lines.map((line) => line.length)));
  while (next.header.length < width) {
    next.header.push("");
    next.align.push(null);
  }
  for (const cells of next.rows) while (cells.length < width) cells.push("");
  while (next.rows.length < row + lines.length) next.rows.push(Array(width).fill(""));
  lines.forEach((line, r) =>
    line.forEach((value, c) => {
      (row + r < 0 ? next.header : next.rows[row + r])[col + c] = value;
    }),
  );
  return next;
}

/** Move a body row to an insertion boundary; the header is never a body row. */
export function moveRow(t: TableModel, from: number, to: number): TableModel {
  if (from < 0 || from >= t.rows.length) return t;
  const n = clone(t);
  const at = Math.max(0, Math.min(to, n.rows.length));
  const [row] = n.rows.splice(from, 1);
  n.rows.splice(at > from ? at - 1 : at, 0, row);
  return n;
}

export function moveColumn(t: TableModel, from: number, to: number): TableModel {
  if (from < 0 || from >= t.header.length) return t;
  const n = clone(t);
  const at = Math.max(0, Math.min(to, n.header.length));
  for (const cells of [n.header, n.align, ...n.rows]) {
    const [value] = cells.splice(from, 1);
    cells.splice(at > from ? at - 1 : at, 0, value as never);
  }
  return n;
}
