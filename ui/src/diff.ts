export type DiffLine = { op: "same" | "add" | "del"; text: string };
export type ReviewDiffLine = DiffLine & { hunk: number | null };

/** Lines compare without a trailing `\r`, so a CRLF file and its LF rewrite differ only where
 * their text does (`lineEndingChange` reports the line endings). Unchanged lines keep `a`'s text. */
const same = (x: string, y: string) =>
  x === y || (x.endsWith("\r") ? x.slice(0, -1) : x) === (y.endsWith("\r") ? y.slice(0, -1) : y);

/** Line diff: the common start and end, then an LCS of what's left between them. Falls back to a
 * whole replace of that middle part only when it is very large. */
export function diffLines(a: string, b: string): DiffLine[] {
  const x = a.split("\n");
  const y = b.split("\n");
  let start = 0;
  while (start < x.length && start < y.length && same(x[start], y[start])) start++;
  let endX = x.length;
  let endY = y.length;
  while (endX > start && endY > start && same(x[endX - 1], y[endY - 1])) {
    endX--;
    endY--;
  }
  const kept = (lines: string[]) => lines.map((text) => ({ op: "same" as const, text }));
  return [
    ...kept(x.slice(0, start)),
    ...middleDiff(x.slice(start, endX), y.slice(start, endY)),
    ...kept(x.slice(endX)),
  ];
}

/** Most edit steps `middleDiff` looks for; beyond them it shows a whole replace. Memory grows
 * with their square, time with them times the length. */
const MAX_EDITS = 2_000;

/** Myers' O(ND) diff: fast when few lines change, however long the note. */
function middleDiff(x: string[], y: string[]): DiffLine[] {
  const n = x.length;
  const m = y.length;
  const replace = () => [
    ...x.map((text) => ({ op: "del" as const, text })),
    ...y.map((text) => ({ op: "add" as const, text })),
  ];
  if (n === 0 || m === 0) return replace();
  const max = n + m;
  const off = max + 1;
  const v = new Int32Array(2 * max + 3);
  // trace[d] is `v` before step d, for k in [-d-1, d+1]: index k + d + 1.
  const trace: Int32Array[] = [];
  let steps = -1;
  for (let d = 0; d <= max && steps < 0; d++) {
    if (d > MAX_EDITS) return replace();
    trace.push(v.slice(off - d - 1, off + d + 2));
    for (let k = -d; k <= d; k += 2) {
      let i = k === -d || (k !== d && v[off + k - 1] < v[off + k + 1]) ? v[off + k + 1] : v[off + k - 1] + 1;
      let j = i - k;
      while (i < n && j < m && same(x[i], y[j])) {
        i++;
        j++;
      }
      v[off + k] = i;
      if (i >= n && j >= m) {
        steps = d;
        break;
      }
    }
  }
  const out: DiffLine[] = [];
  let i = n;
  let j = m;
  for (let d = steps; d > 0; d--) {
    const t = trace[d];
    const at = (k: number) => t[k + d + 1];
    const k = i - j;
    const prevK = k === -d || (k !== d && at(k - 1) < at(k + 1)) ? k + 1 : k - 1;
    const prevI = at(prevK);
    const prevJ = prevI - prevK;
    while (i > prevI && j > prevJ) {
      out.push({ op: "same", text: x[--i] });
      j--;
    }
    if (i === prevI) out.push({ op: "add", text: y[--j] });
    else out.push({ op: "del", text: x[--i] });
  }
  while (i > 0 && j > 0) {
    out.push({ op: "same", text: x[--i] });
    j--;
  }
  return out.reverse();
}

/** How the line endings change from `a` to `b`, if they do: "CRLF → LF" or "LF → CRLF". */
export function lineEndingChange(a: string, b: string): string | null {
  const crlf = (text: string) => text.includes("\r\n");
  if (!a.includes("\n") || !b.includes("\n") || crlf(a) === crlf(b)) return null;
  return crlf(a) ? "CRLF → LF" : "LF → CRLF";
}

/** Labels each contiguous changed region so review can accept changes hunk by hunk. */
export function reviewHunks(a: string, b: string): ReviewDiffLine[] {
  return labelHunks(diffLines(a, b));
}

/** `reviewHunks` for a diff already computed. */
export function labelHunks(lines: readonly DiffLine[]): ReviewDiffLine[] {
  let hunk = -1;
  let changing = false;
  return lines.map((line) => {
    if (line.op === "same") {
      changing = false;
      return { ...line, hunk: null };
    }
    if (!changing) hunk++;
    changing = true;
    return { ...line, hunk };
  });
}

/** Applies only the selected proposed hunks; unselected hunks keep the current text. With every
 * hunk selected that is the proposed text exactly; otherwise added lines take the current file's
 * line endings, so a partly accepted CRLF file stays CRLF. */
export function acceptHunks(current: string, proposed: string, selected: Set<number>): string {
  const lines = reviewHunks(current, proposed);
  const hunks = new Set(lines.flatMap((line) => (line.hunk == null ? [] : [line.hunk])));
  if (hunks.size > 0 && [...hunks].every((hunk) => selected.has(hunk))) return proposed;
  const crlf = current.includes("\r\n");
  const ending = (text: string) =>
    crlf ? (text.endsWith("\r") ? text : `${text}\r`) : text.endsWith("\r") ? text.slice(0, -1) : text;
  const out: string[] = [];
  lines.forEach((line, index) => {
    if (line.op === "same" || (line.op === "del" && !selected.has(line.hunk!))) out.push(line.text);
    else if (line.op === "add" && selected.has(line.hunk!))
      // The last piece follows the final line break (or is a last line without one): kept as is.
      out.push(index === lines.length - 1 || !current.includes("\n") ? line.text : ending(line.text));
  });
  return out.join("\n");
}

/** A row of a folded diff: line `index` of the diff, or `count` hidden lines from `start`. */
export type FoldedRow =
  | { kind: "line"; index: number }
  | { kind: "gap"; start: number; count: number; changed: boolean };

/** Folds a diff for reading: unchanged lines further than `context` from a change collapse into a
 * gap, and a run of more than `maxRun` lines shows its first `maxRun` and a gap for the rest. A
 * gap whose `start` is in `expanded` shows its lines. Gaps of fewer than 3 lines are shown. */
export function foldDiff(
  lines: readonly DiffLine[],
  expanded: ReadonlySet<number>,
  context = 3,
  maxRun = 400,
): FoldedRow[] {
  const n = lines.length;
  const near = new Uint8Array(n);
  lines.forEach((line, index) => {
    if (line.op === "same") return;
    for (let k = Math.max(0, index - context); k <= Math.min(n - 1, index + context); k++) near[k] = 1;
  });
  const rows: FoldedRow[] = [];
  const show = (from: number, to: number) => {
    for (let index = from; index < to; index++) rows.push({ kind: "line", index });
  };
  let i = 0;
  while (i < n) {
    const kind = near[i];
    let j = i;
    while (j < n && near[j] === kind) j++;
    if (!kind) {
      if (j - i < 3 || expanded.has(i)) show(i, j);
      else rows.push({ kind: "gap", start: i, count: j - i, changed: false });
    } else if (j - i > maxRun && !expanded.has(i + maxRun)) {
      show(i, i + maxRun);
      rows.push({ kind: "gap", start: i + maxRun, count: j - i - maxRun, changed: true });
    } else show(i, j);
    i = j;
  }
  return rows;
}
