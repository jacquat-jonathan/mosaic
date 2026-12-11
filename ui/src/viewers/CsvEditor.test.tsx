// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { useWorkspace, type Buffer } from "../state/workspace";
import { CsvEditor } from "./CsvEditor";

const original = useWorkspace.getState().edit;
afterEach(() => {
  cleanup();
  useWorkspace.setState({ edit: original });
});

function buffer(content: string, path = "data.csv"): Buffer {
  return {
    path,
    kind: "csv",
    content,
    baseHash: "h",
    dirty: false,
    conflict: null,
    deleted: false,
    error: null,
    version: 0,
  } as Buffer;
}

test("an empty CSV starts a header from + Row or + Column", () => {
  const edit = vi.fn();
  useWorkspace.setState({ edit });
  render(<CsvEditor buffer={buffer("")} />);
  fireEvent.click(screen.getByRole("button", { name: "Row" }));
  expect(edit).toHaveBeenLastCalledWith("data.csv", "column 1\n\n");
  fireEvent.click(screen.getByRole("button", { name: "Column" }));
  expect(edit).toHaveBeenLastCalledWith("data.csv", "column 1\n");
});

test("a cell edit leaves the other rows as written", () => {
  const edit = vi.fn();
  useWorkspace.setState({ edit });
  render(<CsvEditor buffer={buffer('"a","b"\n"1","2"\n"3","4"\n')} />);
  const cell = screen.getByRole("textbox", { name: "Row 2, column 2" });
  Object.assign(cell, { innerText: "40" });
  fireEvent.blur(cell);
  expect(edit).toHaveBeenCalledWith("data.csv", '"a","b"\n"1","2"\n"3","40"\n');
});

test("wide and long tables show a bounded number of cells", () => {
  const header = Array.from({ length: 150 }, (_, c) => `h${c}`).join(",");
  const row = Array.from({ length: 150 }, () => "x").join(",");
  const text = `${header}\n${Array.from({ length: 250 }, () => row).join("\n")}\n`;
  const { container } = render(<CsvEditor buffer={buffer(text)} />);
  expect(screen.getByText(/Showing the first 100 of 150 columns/)).toBeTruthy();
  // A selector, not a role query: computing every cell's accessible name is slow in jsdom.
  expect(container.querySelector('[aria-label="Row 1, column 100"]')).not.toBeNull();
  expect(container.querySelector('[aria-label="Row 1, column 101"]')).toBeNull();
  // 100 columns × 200 rows reaches the cell budget.
  expect(screen.getAllByRole("row")).toHaveLength(200);
  expect(screen.getByText(/Showing the first 200 of 251 rows/)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Show more rows" }));
  expect(screen.getAllByRole("row")).toHaveLength(251);
  expect(screen.queryByRole("button", { name: "Show more rows" })).toBeNull();
});

test("long tables show more rows a batch at a time", () => {
  // One column: batches stop at 2000 rows rather than at the cell budget.
  const rows = `h\n${Array.from({ length: 4500 }, (_, i) => `r${i}`).join("\n")}\n`;
  render(<CsvEditor buffer={buffer(rows)} />);
  expect(screen.getAllByRole("row")).toHaveLength(2000);
  expect(screen.getByText(/Showing the first 2000 of 4501 rows/)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Show more rows" }));
  expect(screen.getAllByRole("row")).toHaveLength(4000);
  fireEvent.click(screen.getByRole("button", { name: "Show more rows" }));
  expect(screen.getAllByRole("row")).toHaveLength(4501);
  expect(screen.queryByRole("button", { name: "Show more rows" })).toBeNull();
});

test("another file in the same editor starts with one batch of rows again", () => {
  const rows = `h\n${Array.from({ length: 2500 }, (_, i) => `r${i}`).join("\n")}\n`;
  const view = render(<CsvEditor buffer={buffer(rows, "a.csv")} />);
  fireEvent.click(screen.getByRole("button", { name: "Show more rows" }));
  expect(screen.getAllByRole("row")).toHaveLength(2501);
  view.rerender(<CsvEditor buffer={buffer(rows, "b.csv")} />);
  expect(screen.getAllByRole("row")).toHaveLength(2000);
});
