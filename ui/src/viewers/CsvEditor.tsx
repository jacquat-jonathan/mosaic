import { memo, useLayoutEffect, useMemo, useRef, useState } from "react";
import Papa from "papaparse";
import { Plus } from "lucide-react";
import { useWorkspace } from "../state/workspace";
import type { Buffer } from "../state/buffers";
import { useUi } from "../state/ui";
import { CodeEditor } from "./CodeEditor";
import { DocumentToolbar } from "./Toolbar";
import { Button, SegmentedControl } from "../design-system/components";
import { t, tc, tn } from "../i18n";

/**
 * How much of a table is drawn at once. Each cell is an editable element with handlers, so a batch
 * of rows holds at most `cells` cells (and at most `rows` rows), and only the first `columns`
 * columns are shown. Tests lower `cells` to check the batching without drawing thousands of cells.
 */
export const CSV_LIMITS = { rows: 2000, columns: 100, cells: 20_000 };

export interface CsvDoc {
  rows: string[][];
  delimiter: string;
  newline: "\n" | "\r\n" | "\r";
  bom: boolean;
  trailingNewline: boolean;
  /** Each parsed row's text as written (without its line break), reused for rows an edit leaves alone. */
  source?: WeakMap<string[], string>;
  /** Every field in the file is quoted, so rows Mosaic writes are quoted too. */
  quoted?: boolean;
}

/** Counts of each candidate delimiter outside quotes, per line, for the first lines. */
export function detectDelimiter(text: string): string {
  const candidates = [",", ";", "\t", "|"];
  const lines: Record<string, number>[] = [];
  let counts: Record<string, number> = {};
  let quoted = false;
  for (let i = 0; i < text.length && lines.length < 20; i++) {
    const ch = text[i];
    if (ch === '"') quoted = !quoted;
    else if (!quoted && ch === "\n") {
      lines.push(counts);
      counts = {};
    } else if (!quoted && candidates.includes(ch)) counts[ch] = (counts[ch] ?? 0) + 1;
  }
  if (Object.keys(counts).length) lines.push(counts);
  let best = ",";
  let bestScore = 0;
  for (const d of candidates) {
    const first = lines[0]?.[d] ?? 0;
    if (!first) continue;
    const consistent = lines.filter((l) => (l[d] ?? 0) === first).length;
    const score = consistent * 100 + first;
    if (score > bestScore) {
      best = d;
      bestScore = score;
    }
  }
  return best;
}

export function parseCsv(text: string, path: string): CsvDoc {
  const bom = text.startsWith("﻿");
  const body = bom ? text.slice(1) : text;
  const rows: string[][] = [];
  const source = new WeakMap<string[], string>();
  let delimiter = path.toLowerCase().endsWith(".tsv") ? "\t" : detectDelimiter(body);
  let newline: CsvDoc["newline"] = "\n";
  let start = 0;
  // Papa detects the line break itself, ignoring breaks inside quoted cells, so a file whose rows end
  // in LF (or CR) still splits into rows when one cell holds a CRLF.
  Papa.parse<string[]>(body, {
    delimiter,
    skipEmptyLines: false,
    step: (result) => {
      const { cursor, linebreak } = result.meta;
      let raw = body.slice(start, cursor);
      if (linebreak && raw.endsWith(linebreak)) raw = raw.slice(0, -linebreak.length);
      start = cursor;
      rows.push(result.data);
      source.set(result.data, raw);
      newline = linebreak as CsvDoc["newline"];
      delimiter = result.meta.delimiter || delimiter;
    },
  });
  const trailingNewline = /[\r\n]$/.test(body);
  if (trailingNewline && rows.length && rows[rows.length - 1].length === 1 && rows[rows.length - 1][0] === "")
    rows.pop();
  const sample = rows.filter((row) => row.some((cell) => cell !== "")).slice(0, 20);
  const quoted =
    sample.length > 0 && sample.every((row) => Papa.unparse([row], { delimiter, quotes: true }) === source.get(row));
  return { rows, delimiter, newline, bom, trailingNewline, source, quoted };
}

/** Rows an edit left alone keep their exact text; changed and new rows are written in the file's style. */
export function serializeCsv(doc: CsvDoc): string {
  const encode = (row: string[]) =>
    doc.source?.get(row) ?? Papa.unparse([row], { delimiter: doc.delimiter, newline: doc.newline, quotes: doc.quoted });
  const text = doc.rows.map(encode).join(doc.newline);
  return (doc.bom ? "﻿" : "") + text + (doc.trailingNewline ? doc.newline : "");
}

/** Editable table. The file is only rewritten when a cell actually changes. */
export function CsvEditor({ buffer }: { buffer: Buffer }) {
  const [mode, setMode] = useState<"table" | "source">("table");
  const doc = useMemo(() => parseCsv(buffer.content ?? "", buffer.path), [buffer.content, buffer.path]);
  const width = Math.max(1, ...doc.rows.map((r) => r.length));

  const commit = (rows: string[][], seeded = false) =>
    useWorkspace
      .getState()
      .edit(buffer.path, serializeCsv({ ...doc, rows, trailingNewline: doc.trailingNewline || seeded }));
  // Only the edited row gets a new array, so every other row keeps its text exactly as written.
  const setCell = (r: number, c: number, value: string) => {
    if ((doc.rows[r]?.[c] ?? "") === value) return;
    const rows = [...doc.rows];
    const row = [...rows[r]];
    while (row.length <= c) row.push("");
    row[c] = value;
    rows[r] = row;
    commit(rows);
  };
  // An empty file has no header to extend, so the first row or column starts one.
  const addRow = (at: number) => {
    if (!doc.rows.length) return commit([["column 1"], [""]], true);
    const rows = [...doc.rows];
    rows.splice(at, 0, Array(width).fill(""));
    commit(rows);
  };
  const addColumn = () => {
    if (!doc.rows.length) return commit([["column 1"]], true);
    commit(
      doc.rows.map((row, i) => [...row, ...Array(width - row.length).fill(""), i === 0 ? `column ${width + 1}` : ""]),
    );
  };
  const deleteRow = (r: number) => commit(doc.rows.filter((_, i) => i !== r));
  const deleteColumn = (c: number) => commit(doc.rows.map((row) => row.filter((_, i) => i !== c)));

  const rowMenu = (x: number, y: number, r: number, c: number) => {
    useUi.getState().showMenu(x, y, [
      { label: t("Insert row above"), action: () => addRow(r) },
      { label: t("Insert row below"), action: () => addRow(r + 1) },
      { label: "", separator: true },
      { label: t("Delete row"), danger: true, action: () => deleteRow(r) },
      { label: t("Delete column"), danger: true, action: () => deleteColumn(c) },
    ]);
  };

  // Rows get stable handlers that call the latest ones, so a row re-renders only when its own cells
  // change: "Show more rows" draws the new rows without redrawing the ones already shown.
  const latest = useRef({ setCell, rowMenu });
  useLayoutEffect(() => {
    latest.current = { setCell, rowMenu };
  });
  const actions = useMemo<RowActions>(
    () => ({
      setCell: (r, c, value) => latest.current.setCell(r, c, value),
      rowMenu: (x, y, r, c) => latest.current.rowMenu(x, y, r, c),
    }),
    [],
  );

  const columns = Math.min(width, CSV_LIMITS.columns);
  const batch = Math.max(1, Math.min(CSV_LIMITS.rows, Math.floor(CSV_LIMITS.cells / columns)));
  // Rows revealed with "Show more rows", for this file only: another file starts at one batch.
  const [more, setMore] = useState({ path: buffer.path, batches: 1 });
  const batches = more.path === buffer.path ? more.batches : 1;
  const shown = doc.rows.slice(0, batch * batches);
  return (
    <div className="viewer">
      <DocumentToolbar label={t("Table controls")}>
        <SegmentedControl<"table" | "source">
          label={t("Table view")}
          value={mode}
          onChange={setMode}
          options={[
            { value: "table", label: t("Table") },
            { value: "source", label: t("Source") },
          ]}
        />
        <span className="toolbar-meta">
          {t("{rows} rows · {columns} columns · delimiter “{delimiter}”", {
            rows: Math.max(0, doc.rows.length - 1),
            columns: width,
            delimiter: doc.delimiter === "\t" ? tc("delimiter", "tab") : doc.delimiter,
          })}
        </span>
        <span className="spacer" />
        {mode === "table" && (
          <>
            <Button onClick={() => addRow(doc.rows.length)}>
              <Plus size={14} /> {t("Row")}
            </Button>
            <Button onClick={addColumn}>
              <Plus size={14} /> {t("Column")}
            </Button>
          </>
        )}
      </DocumentToolbar>
      {mode === "source" ? (
        <CodeEditor buffer={buffer} />
      ) : (
        <div className="csv-scroll">
          <table className="csv">
            <tbody>
              {shown.map((row, r) => (
                <CsvRow key={r} row={row} r={r} columns={columns} actions={actions} />
              ))}
            </tbody>
          </table>
          {width > columns && (
            <p className="panel-meta">
              {t("Showing the first {columns} of {width} columns. Use Source to see everything.", { columns, width })}
            </p>
          )}
          {doc.rows.length > shown.length && (
            <p className="panel-meta">
              {tn(
                doc.rows.length,
                "Showing the first {shown} of {count} rows.",
                "Showing the first {shown} of {count} rows.",
                { shown: shown.length },
              )}{" "}
              <Button variant="secondary" onClick={() => setMore({ path: buffer.path, batches: batches + 1 })}>
                {t("Show more rows")}
              </Button>
            </p>
          )}
        </div>
      )}
    </div>
  );
}

interface RowActions {
  setCell: (r: number, c: number, value: string) => void;
  rowMenu: (x: number, y: number, r: number, c: number) => void;
}

/** One table row of editable cells; `row` is the parsed row, unchanged until the file changes. */
const CsvRow = memo(function CsvRow({
  row,
  r,
  columns,
  actions,
}: {
  row: string[];
  r: number;
  columns: number;
  actions: RowActions;
}) {
  const { setCell, rowMenu } = actions;
  return (
    <tr className={r === 0 ? "csv-head" : undefined}>
      <td className="csv-rownum">{r === 0 ? "" : r}</td>
      {Array.from({ length: columns }, (_, c) => (
        // biome-ignore lint/a11y/noNoninteractiveElementInteractions: a11y baseline
        <td
          key={c}
          onContextMenu={(e) => {
            e.preventDefault();
            rowMenu(e.clientX, e.clientY, r, c);
          }}
        >
          <div
            className="csv-cell"
            role="textbox"
            aria-label={
              r === 0
                ? t("Column {number} header", { number: c + 1 })
                : t("Row {r}, column {number}", { r, number: c + 1 })
            }
            aria-multiline="true"
            // Already in the tab order through contentEditable; stated so the textbox role is focusable.
            tabIndex={0}
            contentEditable
            suppressContentEditableWarning
            spellCheck={false}
            onBlur={(e) => setCell(r, c, e.currentTarget.innerText.replace(/\n$/, ""))}
            onKeyDown={(e) => {
              if (e.key === "ContextMenu" || (e.shiftKey && e.key === "F10")) {
                e.preventDefault();
                const box = e.currentTarget.getBoundingClientRect();
                rowMenu(box.left, box.bottom, r, c);
                return;
              }
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                (e.currentTarget as HTMLElement).blur();
              }
              if (e.key === "Escape") {
                e.currentTarget.innerText = row[c] ?? "";
                (e.currentTarget as HTMLElement).blur();
              }
            }}
          >
            {row[c] ?? ""}
          </div>
        </td>
      ))}
    </tr>
  );
});
